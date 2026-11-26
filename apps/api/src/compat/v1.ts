import { randomUUID } from 'node:crypto';
import express from 'express';
import type { NextFunction, Request, Response, Router } from 'express';
import { desc, eq, inArray } from 'drizzle-orm';
import {
  PAYMENT_TIMEOUT_MIN, PLAN_PRICE, PLAN_DURATION_DAYS, REWARD_RATE, REWARD_VERIFY_HOURS,
  WITHDRAW_MIN_USDT, type Leader,
} from '@copy-ai/core';
import {
  botPositions, inviteRelations, orders, rewardRecords,
  signalSources, strategies, traderProfiles, users, withdrawals,
} from '@copy-ai/db';
import { createContextFactory } from '../context.js';
import { appRouter } from '../router/index.js';
import type { AppDeps } from '../app.js';

/**
 * REST 兼容层（/v1/*）：把既有 tRPC 能力以原前端（FastAPI 时代）的 snake_case 契约下发，
 * 使 apps/web 的 46 个页面组件零改动接入本地后端。
 *
 * 设计要点：
 * - 每个请求现建 tRPC caller（复用 createContextFactory，鉴权/日志/错误语义完全一致）；
 * - 错误直接 next(err)，交给 app.ts 的统一错误中间件输出 { error: { code, message } }；
 * - 字段一律显式映射（不做自动 camel→snake），避免语义错位；
 * - 本地确实没有的能力（改密、所属交易所、站内信已读）显式降级或不支持，不伪造数据。
 */

type Caller = ReturnType<typeof appRouter.createCaller>;

const NETWORK_TO_CHAIN: Record<string, 'TRC20' | 'BEP20' | 'ERC20'> = {
  trc20: 'TRC20', bep20: 'BEP20', erc20: 'ERC20',
};
const PLAN_TO_ID: Record<string, string> = { TRIAL: 'trial_5u', PRO: 'monthly_19_9u' };
const ID_TO_PLAN: Record<string, 'TRIAL' | 'PRO'> = { trial_5u: 'TRIAL', monthly_19_9u: 'PRO' };

const WITHDRAW_STATUS: Record<string, string> = {
  PENDING: 'pending_review', APPROVED: 'approved', PAYING: 'processing',
  PAID: 'paid', REJECTED: 'rejected', FAILED: 'canceled', REFUNDED: 'canceled',
};
const REWARD_STATUS: Record<string, string> = {
  VERIFYING: 'verifying', WITHDRAWABLE: 'available', WITHDRAWING: 'withdrawing',
  PAID: 'paid', FROZEN: 'frozen', CANCELLED: 'canceled', PAY_FAILED: 'paid_failed',
  ROLLED_BACK: 'rolled_back',
};
const ORDER_STATUS: Record<string, string> = {
  PENDING: 'pending', SUBMITTED: 'verifying', FILLED: 'filled', FAILED: 'failed', CANCELLED: 'canceled',
};

function lower(v: string | null | undefined): string {
  return (v ?? '').toLowerCase();
}

function riskRating(level: string | null): 'low' | 'mid' | 'high' {
  if (level === 'STABLE') return 'low';
  if (level === 'AGGRESSIVE') return 'high';
  return 'mid';
}

function num(v: string | number | null | undefined): number {
  if (v == null) return 0;
  const n = typeof v === 'number' ? v : parseFloat(v);
  return Number.isFinite(n) ? n : 0;
}

function round(v: number, digits = 2): number {
  const p = 10 ** digits;
  return Math.round(v * p) / p;
}

interface ProfileLike { date: string; pnl: string; winRate: string; maxDd: string; aum: string }

/**
 * 日收益 → 百分比口径：日 ROI = 当日 pnl / 当日 AUM * 100，累加为区间收益。
 * 画像表只存 USDT 绝对值，前端契约要求百分数，这里做显式换算（不引入假数据）。
 */
function buildSeries(rows: ProfileLike[]): { date: string; day: number; value: number }[] {
  let cum = 0;
  return rows.map((r) => {
    const aum = num(r.aum);
    const day = aum > 0 ? (num(r.pnl) / aum) * 100 : 0;
    cum += day;
    return { date: r.date, day, value: round(cum, 2) };
  });
}

function sumWindow(series: { date: string; day: number }[], days: number): number {
  if (series.length === 0) return 0;
  const from = new Date(Date.now() - days * 24 * 3600 * 1000).toISOString().slice(0, 10);
  return round(series.filter((p) => p.date >= from).reduce((s, p) => s + p.day, 0), 2);
}

function openRouter(deps: AppDeps): Router {
  const router = express.Router();
  const makeCtx = createContextFactory(deps);

  /** tRPC 上下文只用到 req/res，info 为适配器内部字段，这里透传占位 */
  const callerOf = (req: Request, res: Response): Caller =>
    appRouter.createCaller(makeCtx({ req, res } as never));
  const dbOf = (): AppDeps['db'] => deps.db;

  /** 统一包装：同步/异步异常都交给 app.ts 的错误中间件 */
  const h = (fn: (req: Request, res: Response) => Promise<void>) =>
    (req: Request, res: Response, next: NextFunction): void => {
      fn(req, res).catch(next);
    };

  // ───────────────────────── 配置 / 公告 ─────────────────────────

  router.get('/config', h(async (_req, res) => {
    res.json({
      referral: {
        reward_pct: Math.round(REWARD_RATE * 100),
        verify_hours: REWARD_VERIFY_HOURS,
        abuse_verify_hours: REWARD_VERIFY_HOURS * 2,
      },
      chain_confirmations: { trc20: 12, bep20: 15, erc20: 32, aptos: 20 },
      payment: { order_ttl_min: PAYMENT_TIMEOUT_MIN, fee_tolerance_usdt: 2 },
      withdraw: { min_withdrawal_usdt: WITHDRAW_MIN_USDT, fee_usdt: 1 },
      support: { email: '', telegram: '' },
    });
  }));

  router.get('/announcements', h(async (req, res) => {
    const cms = await callerOf(req, res).cms.get();
    const raw = (cms.announcements as { items?: unknown[] } | undefined)?.items ?? [];
    const limit = Math.min(Math.max(Number(req.query.limit) || 20, 1), 50);
    const items = raw
      .filter((x): x is Record<string, unknown> => x != null && typeof x === 'object')
      .map((x, i) => ({
        id: typeof x.id === 'number' ? x.id : i + 1,
        title: String(x.title ?? ''),
        body: x.body != null ? String(x.body) : null,
        level: String(x.level ?? 'info'),
        pinned: Boolean(x.pinned),
        published_at: x.publishedAt != null ? String(x.publishedAt) : null,
      }))
      .filter((x) => x.title.length > 0)
      .slice(0, limit);
    res.json({ items });
  }));

  // ───────────────────────── 认证 ─────────────────────────

  router.post('/auth/register', h(async (req, res) => {
    const body = req.body ?? {};
    // 本地是邮箱验证码模型：password 仅用于落库占位，缺省时生成随机口令
    const password = typeof body.password === 'string' && body.password.length >= 8
      ? body.password
      : `otp-${Math.random().toString(36).slice(2)}-${Date.now()}`;
    const out = await callerOf(req, res).auth.register({
      email: String(body.email ?? ''),
      password,
      inviteCode: body.invite_code ?? body.inviteCode ?? undefined,
    });
    res.json(out);
  }));

  router.post('/auth/verify-email', h(async (req, res) => {
    const body = req.body ?? {};
    const out = await callerOf(req, res).auth.verify({
      email: String(body.email ?? ''),
      code: String(body.code ?? ''),
      purpose: 'REGISTER',
    });
    res.json(out);
  }));

  /** 第一步：发登录验证码（本地无密码，password 字段忽略） */
  router.post('/auth/login', h(async (req, res) => {
    const body = req.body ?? {};
    const out = await callerOf(req, res).auth.login({ email: String(body.email ?? '') });
    res.json({ ...out, otp_required: true });
  }));

  /** 第二步：验证码换 token（同时写 httpOnly cookie） */
  router.post('/auth/login/verify', h(async (req, res) => {
    const body = req.body ?? {};
    const out = await callerOf(req, res).auth.verify({
      email: String(body.email ?? ''),
      code: String(body.code ?? ''),
      purpose: 'LOGIN',
    });
    res.json(out);
  }));

  router.post('/auth/refresh', h(async (req, res) => {
    // 前端 dev 场景把 refresh 放 body；后端读 cookie → 先补齐
    const body = req.body ?? {};
    const cookies = (req as Request & { cookies?: Record<string, string> }).cookies ?? {};
    if (!cookies.refresh_token && body.refresh_token) {
      (req as Request & { cookies?: Record<string, string> }).cookies = {
        ...cookies, refresh_token: String(body.refresh_token),
      };
    }
    const out = await callerOf(req, res).auth.refresh();
    res.json(out);
  }));

  router.post('/auth/logout', h(async (req, res) => {
    res.json(await callerOf(req, res).auth.logout());
  }));

  router.get('/auth/me', h(async (req, res) => {
    res.json(await callerOf(req, res).user.me());
  }));

  /** 风险揭示：本地无落库字段，前端以 localStorage 记忆；此处仅确认收到 */
  router.post('/auth/accept-risk-disclosure', h(async (_req, res) => {
    res.json({ ok: true, accepted: true });
  }));

  router.post('/auth/change-password', h(async (_req, res) => {
    res.status(400).json({
      error: { code: 'NOT_SUPPORTED', message: '本平台使用邮箱验证码登录，无需密码，因此不提供改密' },
    });
  }));

  // ───────────────────────── 策略广场 ─────────────────────────

  router.get('/strategies', h(async (req, res) => {
    const caller = callerOf(req, res);
    const db = dbOf();
    const q = req.query;
    const page = Math.max(Number(q.page) || 1, 1);
    const size = Math.min(Math.max(Number(q.size) || 12, 1), 60);
    const sortKey = String(q.sort ?? 'followers');
    const style = String(q.style ?? '');
    const risk = String(q.risk_rating ?? '');

    const rows = await caller.strategies.list({
      sort: sortKey === 'roi_7d' ? 'PNL_7D' : 'FOLLOWERS',
    });
    const sourceIds = rows.map((r) => r.sourceId).filter((x): x is string => Boolean(x));
    const profiles = sourceIds.length > 0
      ? await db.select().from(traderProfiles)
        .where(inArray(traderProfiles.sourceId, sourceIds))
        .orderBy(traderProfiles.date)
      : [];

    const bySource = new Map<string, ProfileLike[]>();
    for (const p of profiles) {
      const list = bySource.get(p.sourceId) ?? [];
      list.push(p);
      bySource.set(p.sourceId, list);
    }

    const items = rows.map((r) => {
      const series = buildSeries(bySource.get(r.sourceId ?? '') ?? []);
      const latest = (bySource.get(r.sourceId ?? '') ?? []).slice(-1)[0];
      const metrics = r.metrics as Leader | null;
      const roiAll = series.length > 0 ? series[series.length - 1].value : round(num(metrics?.roi), 2);
      const winRate = latest ? num(latest.winRate) * 100 : num(metrics?.winRate) * 100;
      const maxDd = latest ? num(latest.maxDd) * 100 : num(metrics?.maxDrawdown) * 100;
      return {
        id: r.id,
        exchange: lower(r.exchange),
        display_name: r.displayName ?? r.leaderName ?? '未命名策略',
        style: lower(r.style) || 'trend',
        risk_rating: riskRating(r.riskLevel),
        status: 'listed',
        roi_7d: sumWindow(series, 7),
        roi_30d: sumWindow(series, 30),
        roi_90d: sumWindow(series, 90),
        roi_all: roiAll,
        sparkline: series.map((s) => ({ date: s.date, value: s.value })),
        roi_source: series.length >= 2 ? 'profit_chart' : 'none',
        win_rate_all: round(winRate, 1),
        max_drawdown: round(maxDd, 1),
        trading_days: series.length,
        followers: r.sortFollowers ?? 0,
        source: 'A',
        hide_position: null,
        follow_enabled: true,
      };
    });

    let filtered = items;
    if (style) filtered = filtered.filter((s) => s.style === style);
    if (risk) filtered = filtered.filter((s) => s.risk_rating === risk);
    const SORTERS: Record<string, (a: typeof items[number], b: typeof items[number]) => number> = {
      followers: (a, b) => b.followers - a.followers,
      roi_7d: (a, b) => b.roi_7d - a.roi_7d,
      roi_30d: (a, b) => b.roi_30d - a.roi_30d,
      roi_all: (a, b) => b.roi_all - a.roi_all,
      win_rate_all: (a, b) => b.win_rate_all - a.win_rate_all,
    };
    const sorter = SORTERS[sortKey];
    if (sorter) filtered = [...filtered].sort(sorter);

    const start = (page - 1) * size;
    res.json({ items: filtered.slice(start, start + size), total: filtered.length });
  }));

  router.get('/strategies/:id', h(async (req, res) => {
    const caller = callerOf(req, res);
    const db = dbOf();
    const strategyId = req.params.id;
    const strategyRow = (await db.select().from(strategies).where(eq(strategies.id, strategyId)).limit(1))[0];
    if (!strategyRow) {
      res.status(404).json({ error: { code: 'NOT_FOUND', message: '策略不存在' } });
      return;
    }
    const detail = await caller.strategies.detail({ sourceId: strategyRow.sourceId });
    const profiles = await db.select().from(traderProfiles)
      .where(eq(traderProfiles.sourceId, strategyRow.sourceId))
      .orderBy(desc(traderProfiles.date)).limit(90);
    const asc = profiles.slice().reverse();
    const series = buildSeries(asc);
    const latest = profiles[0];
    const metrics = detail.source.metrics as Leader | null;

    const positions = mapBaselinePositions(
      (await db.select({ baselineJson: signalSources.baselineJson, baselineReady: signalSources.baselineReady })
        .from(signalSources).where(eq(signalSources.id, strategyRow.sourceId)).limit(1))[0],
    );

    const history = detail.recentHistory;
    const recentOrders = history.map((o, i) => ({
      id: i + 1,
      action: lower(o.action),
      qty: o.size,
      status: lower(o.status),
      executed_at: o.ts,
      symbol: o.instId,
      side: lower(o.side),
      price: o.entryPrice,
      pnl: null,
    }));
    const closedTrades = history
      .filter((o) => o.action.toUpperCase() === 'CLOSE')
      .map((o, i) => ({
        id: i + 1,
        symbol: o.instId,
        side: lower(o.side),
        action: 'close',
        qty: o.size,
        entry_price: null,
        close_price: o.entryPrice,
        price: o.entryPrice,
        pnl: null,
        profit_rate: null,
        leverage: o.leverage,
        opened_at: null,
        executed_at: o.ts,
      }));

    const roiAll = series.length > 0 ? series[series.length - 1].value : round(num(metrics?.roi), 2);
    res.json({
      id: strategyRow.id,
      exchange: lower(detail.source.exchange),
      display_name: strategyRow.displayName,
      style: lower(strategyRow.style) || 'trend',
      risk_rating: riskRating(strategyRow.riskLevel),
      status: 'listed',
      roi_7d: sumWindow(series, 7),
      roi_30d: sumWindow(series, 30),
      roi_90d: sumWindow(series, 90),
      roi_all: roiAll,
      sparkline: series.map((s) => ({ date: s.date, value: s.value })),
      roi_source: series.length >= 2 ? 'profit_chart' : 'none',
      win_rate_all: round(latest ? num(latest.winRate) * 100 : num(metrics?.winRate) * 100, 1),
      max_drawdown: round(latest ? num(latest.maxDd) * 100 : num(metrics?.maxDrawdown) * 100, 1),
      trading_days: series.length,
      followers: strategyRow.sortFollowers,
      profile_state: { is_stale: detail.source.equityStale, placeholder: series.length === 0 },
      positions,
      positions_source: positions.length > 0 ? 'baseline' : 'replay',
      recent_orders: recentOrders,
      closed_trades: closedTrades,
      source: 'A',
      hide_position: null,
      follow_enabled: true,
      description: null,
    });
  }));

  router.get('/strategies/:id/equity', h(async (req, res) => {
    const db = dbOf();
    const strategyRow = (await db.select().from(strategies).where(eq(strategies.id, req.params.id)).limit(1))[0];
    if (!strategyRow) {
      res.json({ points: [], ranges: { '7d': [], '30d': [], '90d': [], all: [] }, total_points: 0 });
      return;
    }
    const profiles = await db.select().from(traderProfiles)
      .where(eq(traderProfiles.sourceId, strategyRow.sourceId))
      .orderBy(desc(traderProfiles.date)).limit(90);
    const series = buildSeries(profiles.slice().reverse());
    const take = (days: number) => {
      const from = new Date(Date.now() - days * 24 * 3600 * 1000).toISOString().slice(0, 10);
      return series.filter((p) => p.date >= from).map((p) => ({ date: p.date, value: p.value }));
    };
    res.json({
      points: series.map((p) => ({ date: p.date, value: p.value })),
      ranges: { '7d': take(7), '30d': take(30), '90d': take(90), all: series.map((p) => ({ date: p.date, value: p.value })) },
      total_points: series.length,
    });
  }));

  // ───────────────────────── 我的机器人 ─────────────────────────

  router.get('/bots', h(async (req, res) => {
    const caller = callerOf(req, res);
    const rows = await caller.bots.list();
    res.json({ items: await decorateBots(rows) });
  }));

  router.post('/bots', h(async (req, res) => {
    const body = req.body ?? {};
    const out = await callerOf(req, res).bots.create({
      strategyId: String(body.strategy_id ?? ''),
      amountMode: lower(body.amount_mode) === 'fixed' ? 'FIXED' : 'PERCENT',
      fixedAmountUsdt: body.fixed_amount_usdt != null ? Number(body.fixed_amount_usdt) : undefined,
      percent: body.percent != null ? Number(body.percent) : undefined,
      marginMode: lower(body.margin_mode) === 'cross' ? 'CROSS' : 'ISOLATED',
      leverage: Number(body.leverage) || 10,
      maxTotalPositionUsdt: body.max_total_position_usdt != null ? Number(body.max_total_position_usdt) : undefined,
    });
    res.json({ id: out.botId, ok: true });
  }));

  router.patch('/bots/:id/status', h(async (req, res) => {
    const caller = callerOf(req, res);
    const status = lower((req.body ?? {}).status);
    const out = status === 'paused'
      ? await caller.bots.pause({ botId: req.params.id })
      : await caller.bots.resume({ botId: req.params.id });
    res.json(out);
  }));

  router.patch('/bots/:id', h(async (req, res) => {
    const body = req.body ?? {};
    const patch: Record<string, unknown> = {};
    if (body.amount_mode != null) patch.amountMode = lower(body.amount_mode) === 'fixed' ? 'FIXED' : 'PERCENT';
    if (body.percent !== undefined) patch.percent = body.percent == null ? undefined : Number(body.percent);
    if (body.fixed_amount_usdt !== undefined) {
      patch.fixedAmountUsdt = body.fixed_amount_usdt == null ? undefined : Number(body.fixed_amount_usdt);
    }
    if (body.leverage != null) patch.leverage = Number(body.leverage);
    if (body.margin_mode != null) patch.marginMode = lower(body.margin_mode) === 'cross' ? 'CROSS' : 'ISOLATED';
    if (body.max_total_position_usdt !== undefined) {
      patch.maxTotalPositionUsdt = body.max_total_position_usdt == null ? undefined : Number(body.max_total_position_usdt);
    }
    const out = await callerOf(req, res).bots.update({ botId: req.params.id, patch: patch as never });
    res.json(out);
  }));

  router.delete('/bots/:id', h(async (req, res) => {
    res.json(await callerOf(req, res).bots.delete({ botId: req.params.id }));
  }));

  router.get('/bots/:id/positions', h(async (req, res) => {
    const db = dbOf();
    const rows = await db.select().from(botPositions).where(eq(botPositions.botId, req.params.id));
    res.json({
      items: rows.map((p) => ({
        symbol: p.instId,
        side: lower(p.side),
        qty: num(p.size),
        entry_price: num(p.entryPrice),
        // 本地不落标记价，未实现盈亏无法计算 → 显式 null（前端展示 “—”）
        mark_price: null,
        unrealized_pnl: null,
        margin_usdt: num(p.occupiedMargin),
      })),
    });
  }));

  router.get('/bots/:id/orders', h(async (req, res) => {
    const db = dbOf();
    const rows = await db.select().from(orders)
      .where(eq(orders.botId, req.params.id))
      .orderBy(desc(orders.createdAt)).limit(100);
    res.json({
      items: rows.map((o, i) => ({
        id: i + 1,
        action: lower(o.action),
        qty: num(o.qty),
        status: lower(o.status),
        failure_category: o.failReason ? 'EXEC_FAILED' : null,
        fail_reason: o.failReason,
        latency_ms: null,
        created_at: o.createdAt.toISOString(),
        executed_at: null,
      })),
    });
  }));

  // ───────────────────────── 交易所 API Key ─────────────────────────

  router.get('/apikeys', h(async (req, res) => {
    const rows = await callerOf(req, res).credentials.list();
    const bound = rows.filter((r) => r.bound);
    res.json({
      items: bound.map((r, i) => ({
        id: i + 1,
        exchange: lower(r.exchange),
        bound_at: r.checkedAt ?? null,
        last_checked_at: r.checkedAt ?? null,
      })),
    });
  }));

  router.post('/apikeys', h(async (req, res) => {
    const body = req.body ?? {};
    const out = await callerOf(req, res).credentials.bind({
      exchange: String(body.exchange ?? '').toUpperCase() as never,
      apiKey: String(body.api_key ?? ''),
      apiSecret: String(body.api_secret ?? ''),
      passphrase: body.passphrase ?? undefined,
    });
    res.json({ message: `已绑定 ${out.exchange} API Key`, exchange: lower(out.exchange) });
  }));

  router.delete('/apikeys/:exchange', h(async (req, res) => {
    const exchange = req.params.exchange.toUpperCase();
    await callerOf(req, res).credentials.unbind({ exchange: exchange as never });
    res.json({ message: `已解绑 ${req.params.exchange} API` });
  }));

  // ───────────────────────── 身份（降级实现） ─────────────────────────

  /** 本地无“所属交易所/交易所邀请码”字段：所属所由已绑定凭证推导，邀请码相关显式不支持 */
  router.get('/identity/me', h(async (req, res) => {
    const caller = callerOf(req, res);
    const me = await caller.user.me();
    const bound = me.credentials.filter((c) => c.status === 'VALID');
    res.json({
      exchange: bound[0] ? lower(bound[0].exchange) : null,
      identity_type: me.inviterId ? 'invited' : 'normal',
      exchange_invite_bound: false,
      exchange_invite_code: null,
      exchange_invite_status: null,
    });
  }));

  /** 好友邀请码：注册 24 小时内可补绑（与注册时邀请码同一套表） */
  router.post('/identity/bind-invite', h(async (req, res) => {
    const caller = callerOf(req, res);
    const db = dbOf();
    const me = await caller.user.me();
    if (me.inviterId) {
      res.status(400).json({ error: { code: 'ALREADY_BOUND', message: '已绑定邀请人，无法更改' } });
      return;
    }
    if (Date.now() - new Date(me.createdAt).getTime() > 24 * 3600 * 1000) {
      res.status(400).json({ error: { code: 'BIND_WINDOW_CLOSED', message: '已超过注册后 24 小时绑定窗口' } });
      return;
    }
    const code = String((req.body ?? {}).code ?? '').trim();
    const inviter = (await db.select({ id: users.id }).from(users).where(eq(users.inviteCode, code)).limit(1))[0];
    if (!inviter) {
      res.status(400).json({ error: { code: 'VALIDATION_FAILED', message: '邀请码无效' } });
      return;
    }
    if (inviter.id === me.id) {
      res.status(400).json({ error: { code: 'VALIDATION_FAILED', message: '不能绑定自己的邀请码' } });
      return;
    }
    await db.update(users).set({ inviterId: inviter.id }).where(eq(users.id, me.id));
    await db.insert(inviteRelations).values({
      id: cryptoRandomId(), referrerId: inviter.id, inviteeId: me.id,
    });
    res.json({ invite_code: code, identity_type: 'invited' });
  }));

  router.post('/identity/choose-exchange', h(async (_req, res) => {
    res.status(400).json({
      error: { code: 'NOT_SUPPORTED', message: '平台支持跨所跟单，无需选择所属交易所；直接绑定 API Key 即可' },
    });
  }));

  router.post('/identity/bind-exchange-invite', h(async (_req, res) => {
    res.status(400).json({ error: { code: 'NOT_SUPPORTED', message: '交易所邀请码合作归属暂未开放' } });
  }));

  // ───────────────────────── 订阅 / 支付 ─────────────────────────

  router.get('/subscriptions/plans', h(async (_req, res) => {
    res.json({
      plans: [
        { plan_id: PLAN_TO_ID.TRIAL, name: '试用套餐', price_usdt: PLAN_PRICE.TRIAL, duration_days: PLAN_DURATION_DAYS, trial: true },
        { plan_id: PLAN_TO_ID.PRO, name: '正式版 · 月度', price_usdt: PLAN_PRICE.PRO, duration_days: PLAN_DURATION_DAYS, trial: false },
      ],
    });
  }));

  router.get('/subscriptions/me', h(async (req, res) => {
    const me = await callerOf(req, res).user.me();
    const sub = me.subscription;
    if (!sub) {
      res.json({
        active: Boolean(me.isPlatformFree),
        exempt: Boolean(me.isPlatformFree),
        exempt_reason: me.isPlatformFree ? '平台免费名额' : null,
        plan_id: undefined,
        expires_at: undefined,
        days_left: undefined,
      });
      return;
    }
    const daysLeft = Math.max(0, Math.ceil((new Date(sub.expireAt).getTime() - Date.now()) / 86400000));
    res.json({
      active: sub.status === 'ACTIVE' && daysLeft > 0,
      plan_id: PLAN_TO_ID[sub.plan] ?? sub.plan,
      expires_at: sub.expireAt,
      days_left: daysLeft,
      exempt: Boolean(me.isPlatformFree),
      exempt_reason: null,
    });
  }));

  router.post('/payments', h(async (req, res) => {
    const body = req.body ?? {};
    const plan = ID_TO_PLAN[String(body.plan_id ?? '')] ?? 'PRO';
    const chain = NETWORK_TO_CHAIN[lower(body.network)];
    if (!chain) {
      res.status(400).json({ error: { code: 'VALIDATION_FAILED', message: '暂不支持该网络（可选 trc20 / bep20 / erc20）' } });
      return;
    }
    const out = await callerOf(req, res).payments.create({ plan, chain });
    res.json(mapOrder(out));
  }));

  router.get('/payments/orders', h(async (req, res) => {
    const rows = await callerOf(req, res).payments.list();
    res.json({ orders: rows.map(mapOrder) });
  }));

  router.get('/payments/:id', h(async (req, res) => {
    const rows = await callerOf(req, res).payments.list();
    const found = rows.find((p) => p.id === req.params.id);
    if (!found) {
      res.status(404).json({ error: { code: 'PAY_ORDER_NOT_FOUND', message: '支付订单不存在' } });
      return;
    }
    res.json(mapOrder(found));
  }));

  router.post('/payments/:id/tx', h(async (req, res) => {
    const caller = callerOf(req, res);
    const txHash = String((req.body ?? {}).tx_hash ?? '');
    await caller.payments.submitTx({ paymentId: req.params.id, txHash });
    const rows = await caller.payments.list();
    const found = rows.find((p) => p.id === req.params.id);
    res.json(found ? mapOrder(found) : { order_id: req.params.id, status: 'verifying' });
  }));

  // ───────────────────────── 奖励 / 提现 ─────────────────────────

  router.get('/rewards/balance', h(async (req, res) => {
    const me = await callerOf(req, res).user.me();
    const db = dbOf();
    const rewardRows = await db.select({ amount: rewardRecords.amount, status: rewardRecords.status })
      .from(rewardRecords).where(eq(rewardRecords.userId, me.id));
    const total = rewardRows
      .filter((r) => r.status !== 'CANCELLED' && r.status !== 'ROLLED_BACK')
      .reduce((s, r) => s + num(r.amount), 0);

    const wdRows = await db.select({ amount: withdrawals.amount, status: withdrawals.status })
      .from(withdrawals).where(eq(withdrawals.userId, me.id));
    const sumBy = (statuses: string[]) => wdRows
      .filter((w) => statuses.includes(w.status)).reduce((s, w) => s + num(w.amount), 0);

    res.json({
      total_usdt: round(total),
      available_usdt: round(me.withdrawableBalance),
      withdrawing_usdt: round(sumBy(['PENDING', 'APPROVED', 'PAYING'])),
      paid_usdt: round(sumBy(['PAID'])),
      frozen_usdt: round(me.frozenBalance),
      withdraw_params: { min_withdrawal_usdt: WITHDRAW_MIN_USDT, fee_usdt: 1 },
    });
  }));

  router.get('/rewards/ledger', h(async (req, res) => {
    const me = await callerOf(req, res).user.me();
    const db = dbOf();
    const rows = await db.select().from(rewardRecords)
      .where(eq(rewardRecords.userId, me.id))
      .orderBy(desc(rewardRecords.createdAt)).limit(200);
    const inviteeIds = [...new Set(rows.map((r) => r.inviteeId))];
    const invitees = inviteeIds.length > 0
      ? await db.select({ id: users.id, email: users.email }).from(users).where(inArray(users.id, inviteeIds))
      : [];
    const emailMap = new Map(invitees.map((u) => [u.id, u.email]));
    res.json({
      items: rows.map((r, i) => ({
        id: i + 1,
        amount_usdt: num(r.amount),
        status: REWARD_STATUS[r.status] ?? lower(r.status),
        source_user_id: i + 1,
        source_email: emailMap.get(r.inviteeId) ?? null,
        verifying_ends_at: r.verifyAt ? r.verifyAt.toISOString() : null,
        created_at: r.createdAt.toISOString(),
      })),
    });
  }));

  router.get('/withdrawals', h(async (req, res) => {
    const rows = await callerOf(req, res).withdrawals.list();
    res.json({
      items: rows.map((w, i) => ({
        id: i + 1,
        amount_usdt: w.amount,
        fee_usdt: 1,
        network: lower(w.chain),
        address: w.address,
        status: WITHDRAW_STATUS[w.status] ?? lower(w.status),
        tx_hash: w.txHash,
        reject_reason: w.auditNote,
        created_at: w.createdAt,
      })),
    });
  }));

  router.post('/withdrawals', h(async (req, res) => {
    const body = req.body ?? {};
    const chain = NETWORK_TO_CHAIN[lower(body.network)];
    if (!chain) {
      res.status(400).json({ error: { code: 'VALIDATION_FAILED', message: 'V1 仅支持 TRC-20 / BEP-20 提现' } });
      return;
    }
    const amount = Number(body.amount_usdt);
    const out = await callerOf(req, res).withdrawals.request({
      amount,
      chain,
      address: String(body.address ?? ''),
    });
    res.json({ id: out.withdrawalId, amount_usdt: amount, fee_usdt: 1, status: 'pending_review' });
  }));

  // ───────────────────────── 邀请中心 ─────────────────────────

  router.get('/referrals/code', h(async (req, res) => {
    const me = await callerOf(req, res).user.me();
    res.json({ code: me.inviteCode });
  }));

  router.get('/referrals/invites', h(async (req, res) => {
    const me = await callerOf(req, res).user.me();
    const db = dbOf();
    const rels = await db.select().from(inviteRelations)
      .where(eq(inviteRelations.referrerId, me.id))
      .orderBy(desc(inviteRelations.createdAt)).limit(200);
    const inviteeIds = rels.map((r) => r.inviteeId);
    const invitees = inviteeIds.length > 0
      ? await db.select({ id: users.id, email: users.email }).from(users).where(inArray(users.id, inviteeIds))
      : [];
    const emailMap = new Map(invitees.map((u) => [u.id, u.email]));
    const rewards = inviteeIds.length > 0
      ? await db.select().from(rewardRecords).where(eq(rewardRecords.userId, me.id))
      : [];
    const rewardMap = new Map(rewards.map((r) => [r.inviteeId, r]));
    res.json({
      items: rels.map((rel) => {
        const rw = rewardMap.get(rel.inviteeId);
        return {
          invitee_email: emailMap.get(rel.inviteeId) ?? '—',
          bound_at: rel.createdAt.toISOString(),
          reward_usdt: rw ? num(rw.amount) : 0,
          reward_status: rw ? (REWARD_STATUS[rw.status] ?? lower(rw.status)) : 'none',
          verifying_ends_at: rw?.verifyAt ? rw.verifyAt.toISOString() : null,
        };
      }),
    });
  }));

  router.get('/referrals/risk', h(async (req, res) => {
    const me = await callerOf(req, res).user.me();
    res.json({ risk_flag: Boolean(me.withdrawFrozen) });
  }));

  router.get('/referrals/stats', h(async (req, res) => {
    const me = await callerOf(req, res).user.me();
    const db = dbOf();
    const rels = await db.select({ id: inviteRelations.id }).from(inviteRelations)
      .where(eq(inviteRelations.referrerId, me.id));
    const rewards = await db.select().from(rewardRecords).where(eq(rewardRecords.userId, me.id));
    const sumOf = (statuses: string[]) => round(rewards
      .filter((r) => statuses.includes(r.status)).reduce((s, r) => s + num(r.amount), 0));
    res.json({
      total_invitees: rels.length,
      total_reward: round(rewards.reduce((s, r) => s + num(r.amount), 0)),
      verifying_reward: sumOf(['VERIFYING']),
      frozen_reward: sumOf(['FROZEN']),
      available_reward: sumOf(['WITHDRAWABLE']),
      withdrawn_reward: sumOf(['PAID']),
    });
  }));

  // ───────────────────────── 首页看板 ─────────────────────────

  router.get('/dashboard', h(async (req, res) => {
    const caller = callerOf(req, res);
    const db = dbOf();
    const me = await caller.user.me();
    const botRows = await caller.bots.list();
    const decorated = await decorateBots(botRows);

    const rewardRows = await db.select({ amount: rewardRecords.amount, status: rewardRecords.status })
      .from(rewardRecords).where(eq(rewardRecords.userId, me.id));
    const totalReward = round(rewardRows
      .filter((r) => r.status !== 'CANCELLED' && r.status !== 'ROLLED_BACK')
      .reduce((s, r) => s + num(r.amount), 0));

    const botIds = botRows.map((b) => b.id);
    const recent = botIds.length > 0
      ? await db.select().from(orders).where(inArray(orders.botId, botIds))
        .orderBy(desc(orders.createdAt)).limit(10)
      : [];
    const strategyIds = [...new Set(botRows.map((b) => b.strategyId))];
    const strategyRows = strategyIds.length > 0
      ? await db.select({ id: strategies.id, displayName: strategies.displayName }).from(strategies)
        .where(inArray(strategies.id, strategyIds))
      : [];
    const nameMap = new Map(strategyRows.map((s) => [s.id, s.displayName]));
    const botStrategy = new Map(botRows.map((b) => [b.id, b.strategyId]));

    const sub = me.subscription;
    const daysLeft = sub ? Math.max(0, Math.ceil((new Date(sub.expireAt).getTime() - Date.now()) / 86400000)) : 0;
    const running = decorated.filter((b) => b.status === 'active').length;
    const hasApi = me.credentials.some((c) => c.status === 'VALID');

    res.json({
      metrics: {
        available_usdt: round(me.withdrawableBalance),
        total_reward_usdt: totalReward,
        running_bots: running,
        total_bots: decorated.length,
        total_pnl_usdt: round(decorated.reduce((s, b) => s + b.pnl.unrealized_pnl_usdt, 0)),
        subscription: {
          active: Boolean(me.isPlatformFree) || Boolean(sub && daysLeft > 0),
          plan_id: sub ? PLAN_TO_ID[sub.plan] ?? sub.plan : undefined,
          expires_at: sub?.expireAt,
          days_left: daysLeft,
        },
      },
      onboarding: {
        has_api: hasApi,
        has_bot: decorated.length > 0,
        step: hasApi ? (decorated.length > 0 ? 3 : 2) : 1,
      },
      bots: decorated,
      recent_orders: recent.map((o, i) => ({
        id: i + 1,
        bot_id: o.botId,
        strategy_name: nameMap.get(botStrategy.get(o.botId) ?? '') ?? null,
        action: lower(o.action),
        qty: num(o.qty),
        status: lower(o.status),
        failure_category: o.failReason ? 'EXEC_FAILED' : null,
        fail_reason: o.failReason,
        latency_ms: null,
        created_at: o.createdAt.toISOString(),
        executed_at: null,
      })),
      // 本地 API 无行情源 → 空数组，前端会自动隐藏行情区（不展示假数据）
      tickers: [],
    });
  }));

  // ───────────────────────── 站内消息 ─────────────────────────

  /**
   * 本地未建设站内信表（推送走 SSE + 外部渠道，日志在 notify_logs 且不含已读态）。
   * 这里返回空列表 + 未读 0，实时信号由 SSE 的 notification.new 通道增量下发。
   */
  router.get('/notifications', h(async (_req, res) => {
    res.json({ items: [], unread_count: 0 });
  }));

  router.patch('/notifications/:id/read', h(async (_req, res) => {
    res.json({ ok: true });
  }));

  router.post('/notifications/read-all', h(async (_req, res) => {
    res.json({ ok: true });
  }));

  // ───────────────────────── 推送渠道 / 微信绑定 ─────────────────────────

  router.get('/notify/channels', h(async (req, res) => {
    res.json(await callerOf(req, res).notifications.listChannels());
  }));

  router.post('/notify/channels', h(async (req, res) => {
    const body = req.body ?? {};
    const out = await callerOf(req, res).notifications.upsertChannel({
      id: body.id ?? undefined,
      channel: String(body.channel ?? '') as never,
      endpoint: String(body.endpoint ?? ''),
      secret: body.secret ?? undefined,
      label: body.label ?? undefined,
      enabled: body.enabled ?? undefined,
    });
    res.json(out);
  }));

  router.delete('/notify/channels/:id', h(async (req, res) => {
    res.json(await callerOf(req, res).notifications.removeChannel({ id: req.params.id }));
  }));

  router.post('/notify/channels/:id/test', h(async (req, res) => {
    res.json(await callerOf(req, res).notifications.test({ id: req.params.id }));
  }));

  router.post('/notify/wechat/bind-code', h(async (req, res) => {
    res.json(await callerOf(req, res).notifications.createWechatBindCode());
  }));

  router.get('/notify/logs', h(async (req, res) => {
    const limit = Math.min(Math.max(Number(req.query.limit) || 20, 1), 50);
    res.json({ items: await callerOf(req, res).notifications.logs({ limit }) });
  }));

  /** 机器人列表补充本地虚拟账本/订单聚合（前端契约要求 pnl / virtual_locked_usdt） */
  async function decorateBots(rows: Awaited<ReturnType<Caller['bots']['list']>>) {
    const db = dbOf();
    const ids = rows.map((b) => b.id);
    const posRows = ids.length > 0
      ? await db.select().from(botPositions).where(inArray(botPositions.botId, ids))
      : [];
    const orderRows = ids.length > 0
      ? await db.select({
        botId: orders.botId, qty: orders.qty, price: orders.price, realizedPnl: orders.realizedPnl,
      }).from(orders).where(inArray(orders.botId, ids))
      : [];
    return rows.map((b) => {
      const pos = posRows.filter((p) => p.botId === b.id);
      const ords = orderRows.filter((o) => o.botId === b.id);
      return {
        id: b.id,
        strategy_id: b.strategyId,
        strategy_name: b.strategyName ?? '未命名策略',
        exchange: lower(b.sourceExchange),
        amount_mode: lower(b.amountMode),
        fixed_amount_usdt: b.fixedAmountUsdt,
        percent: b.percent,
        leverage: b.leverage,
        margin_mode: lower(b.marginMode),
        max_total_position_usdt: b.maxTotalPositionUsdt ?? 0,
        virtual_locked_usdt: round(pos.reduce((s, p) => s + num(p.occupiedMargin), 0)),
        status: lower(b.status),
        paper: false,
        pnl: {
          open_positions: pos.length,
          total_notional_usdt: round(pos.reduce((s, p) => s + num(p.size) * num(p.entryPrice), 0)),
          // 本地无逐笔盯市，未实现盈亏无法计算 → 0（不是伪造收益，前端按 0 展示）
          unrealized_pnl_usdt: 0,
          realized_pnl_usdt: round(ords.reduce((s, o) => s + num(o.realizedPnl), 0)),
        },
      };
    });
  }

  return router;
}

/** 支付单统一映射到前端 Order 契约 */
function mapOrder(p: { id: string; plan: string; chain: string; amount: number; status: string; toAddress: string; createdAt?: string }) {
  return {
    order_id: p.id,
    plan_id: PLAN_TO_ID[p.plan] ?? p.plan,
    amount_usdt: p.amount,
    network: lower(p.chain),
    status: ORDER_STATUS[p.status] ?? lower(p.status),
    platform_address: p.toAddress,
    required_confirmations: 12,
    required: 12,
    confirmations: 0,
    ttl_seconds: PAYMENT_TIMEOUT_MIN * 60,
    note: '',
  };
}

/** 后台基线快照 → 持仓卡片（结构不确定时返回空数组，由前端展示“同步中”） */
function mapBaselinePositions(row?: { baselineJson: unknown; baselineReady: boolean } | null) {
  if (!row?.baselineReady || row.baselineJson == null) return [];
  const raw = row.baselineJson as { positions?: unknown[] } | unknown[];
  const list = Array.isArray(raw) ? raw : Array.isArray((raw as { positions?: unknown[] }).positions)
    ? (raw as { positions: unknown[] }).positions
    : [];
  return list
    .filter((x): x is Record<string, unknown> => x != null && typeof x === 'object')
    .map((x) => ({
      symbol: String(x.symbol ?? x.instId ?? '—'),
      side: String(x.side ?? 'long').toLowerCase(),
      qty: x.qty != null ? Number(x.qty) : x.size != null ? Number(x.size) : null,
      entry_price: x.entryPrice != null ? Number(x.entryPrice) : null,
      mark_price: x.markPrice != null ? Number(x.markPrice) : null,
      unrealized_pnl: x.pnl != null ? Number(x.pnl) : null,
      notional_usdt: x.notional != null ? Number(x.notional) : null,
      leverage: x.leverage != null ? Number(x.leverage) : null,
      margin_usdt: x.margin != null ? Number(x.margin) : null,
    }));
}

/** invite_relations 主键 */
function cryptoRandomId(): string {
  return randomUUID();
}

export function mountV1(app: express.Express, deps: AppDeps): void {
  app.use('/v1', openRouter(deps));
}
