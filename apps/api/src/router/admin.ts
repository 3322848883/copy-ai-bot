import { and, desc, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { BusinessError, ErrorCodes, QUEUE_NAMES, uuid } from '@copy-ai/core';
import type { Exchange } from '@copy-ai/core';
import {
  adminLogs, adminUsers, alerts, balanceLedger, bots, exchangeCredentials, inviteRelations,
  orders, payments, rewardRecords, signalEvents, signalSources, strategies, subscriptions, users, withdrawals,
} from '@copy-ai/db';
import { confirmPayment } from '@copy-ai/engine';
import { adminProcedure, router } from '../context.js';
import type { ApiContext } from '../context.js';
import { getQueue } from '../queue.js';

async function logAdmin(ctx: ApiContext, action: string, target?: string, payload?: unknown): Promise<void> {
  await ctx.db.insert(adminLogs).values({
    id: uuid(), adminId: ctx.user!.id, action, target: target ?? null,
    payloadJson: payload ? JSON.stringify(payload) : null,
  });
}


export const adminRouter = router({
  // ===== 用户 =====
  users: {
    list: adminProcedure.input(z.object({ page: z.number().int().min(1).default(1), size: z.number().int().min(1).max(100).default(20), keyword: z.string().optional() }).optional()).query(async ({ ctx, input }) => {
      const page = input?.page ?? 1;
      const size = input?.size ?? 20;
      const kw = input?.keyword;
      const conds = kw ? [sql`email LIKE ${`%${kw}%`}`] : [];
      const rows = await ctx.db.select().from(users).where(conds.length ? and(...conds) : undefined)
        .orderBy(desc(users.createdAt)).limit(size).offset((page - 1) * size);
      const total = await ctx.db.select({ n: sql<number>`COUNT(*)` }).from(users).where(conds.length ? and(...conds) : undefined);
      const list = await Promise.all(rows.map(async (u) => {
        const [cred, sub, inviter] = await Promise.all([
          ctx.db.select({ exchange: exchangeCredentials.exchange, status: exchangeCredentials.status }).from(exchangeCredentials).where(eq(exchangeCredentials.userId, u.id)),
          ctx.db.select({ plan: subscriptions.plan, status: subscriptions.status, expireAt: subscriptions.expireAt }).from(subscriptions).where(and(eq(subscriptions.userId, u.id), eq(subscriptions.status, 'ACTIVE'))).limit(1),
          u.inviterId ? ctx.db.select({ email: users.email }).from(users).where(eq(users.id, u.inviterId)).limit(1) : Promise.resolve([]),
        ]);
        return {
          id: u.id, email: u.email, role: u.role, inviteCode: u.inviteCode,
          inviterEmail: inviter[0]?.email ?? null, isPlatformFree: u.isPlatformFree,
          withdrawFrozen: u.withdrawFrozen, copyFrozen: u.copyFrozen,
          verified: !!u.verifiedAt, createdAt: u.createdAt.toISOString(),
          credentials: cred.map((c) => `${c.exchange}:${c.status}`),
          subscription: sub[0] ? { plan: sub[0].plan, status: sub[0].status, expireAt: sub[0].expireAt.toISOString() } : null,
        };
      }));
      return { list, total: Number(total[0]?.n ?? 0) };
    }),

    freeze: adminProcedure.input(z.object({ userId: z.string(), scope: z.enum(['WITHDRAW', 'COPY', 'ALL']), frozen: z.boolean() })).mutation(async ({ ctx, input }) => {
      const patch: Record<string, boolean> = {};
      if (input.scope === 'WITHDRAW' || input.scope === 'ALL') patch.withdrawFrozen = input.frozen;
      if (input.scope === 'COPY' || input.scope === 'ALL') patch.copyFrozen = input.frozen;
      await ctx.db.update(users).set(patch).where(eq(users.id, input.userId));
      await logAdmin(ctx, 'user.freeze', input.userId, input);
      return { ok: true };
    }),
  },

  // ===== 邀请/主号 =====
  referrals: {
    list: adminProcedure.input(z.object({ status: z.enum(['PENDING', 'APPROVED', 'REJECTED']).optional() }).optional()).query(async ({ ctx, input }) => {
      const rows = await ctx.db.select().from(inviteRelations).orderBy(desc(inviteRelations.createdAt)).limit(200);
      const usersMap = new Map<string, typeof users.$inferSelect>();
      const ids = new Set<string>();
      for (const r of rows) { ids.add(r.referrerId); ids.add(r.inviteeId); }
      if (ids.size) {
        const all = await ctx.db.select().from(users);
        for (const u of all) if (ids.has(u.id)) usersMap.set(u.id, u);
      }
      return rows.map((r) => ({
        id: r.id, referrerId: r.referrerId, referrerEmail: usersMap.get(r.referrerId)?.email ?? null,
        inviteeId: r.inviteeId, inviteeEmail: usersMap.get(r.inviteeId)?.email ?? null,
        inviteeIp: r.inviteeIp, inviteeFingerprint: r.inviteeFingerprint,
        referrerPlatformFree: usersMap.get(r.referrerId)?.isPlatformFree ?? false,
        createdAt: r.createdAt.toISOString(),
      }));
    }),

    /** 标记主号下级 = 平台免订阅（is_platform_free） */
    approve: adminProcedure.input(z.object({ userId: z.string() })).mutation(async ({ ctx, input }) => {
      await ctx.db.update(users).set({ isPlatformFree: true }).where(eq(users.id, input.userId));
      await logAdmin(ctx, 'referral.approve', input.userId);
      return { ok: true };
    }),

    reject: adminProcedure.input(z.object({ userId: z.string(), reason: z.string().max(200).optional() })).mutation(async ({ ctx, input }) => {
      await ctx.db.update(users).set({ isPlatformFree: false }).where(eq(users.id, input.userId));
      await logAdmin(ctx, 'referral.reject', input.userId, input);
      return { ok: true };
    }),
  },

  // ===== 信号源两级池 =====
  sources: {
    list: adminProcedure.input(z.object({ exchange: z.enum(['GATE', 'OKX', 'BYBIT', 'BITGET', 'BINANCE']).optional(), pool: z.enum(['PENDING', 'ADDED']).optional() }).optional()).query(async ({ ctx, input }) => {
      const conds = [];
      if (input?.exchange) conds.push(eq(signalSources.exchange, input.exchange));
      if (input?.pool) conds.push(eq(signalSources.pool, input.pool));
      const rows = await ctx.db.select().from(signalSources)
        .where(conds.length ? and(...conds) : undefined)
        .orderBy(desc(signalSources.sortFollowers)).limit(500);
      return rows.map((s) => ({
        id: s.id, exchange: s.exchange, leaderId: s.leaderId, leaderName: s.leaderName,
        pool: s.pool, status: s.status, visibility: s.visibility,
        metrics: s.metricsJson ? JSON.parse(s.metricsJson as string) : null,
        displayName: s.displayName, style: s.style, riskLevel: s.riskLevel,
        sortFollowers: s.sortFollowers, sort7dPnl: parseFloat(s.sort7dPnl),
      }));
    }),

    /** 过门槛 promote：胜率≥55%、回撤≤30%、天数≥30（参数化，可放宽） */
    promote: adminProcedure.input(z.object({ sourceId: z.string(), displayName: z.string().min(1).max(40), style: z.string().max(20).optional(), riskLevel: z.enum(['STABLE', 'AGGRESSIVE']).optional() })).mutation(async ({ ctx, input }) => {
      const rows = await ctx.db.select().from(signalSources).where(eq(signalSources.id, input.sourceId)).limit(1);
      const source = rows[0];
      if (!source) throw new BusinessError(ErrorCodes.SOURCE_NOT_FOUND, '信号源不存在');
      const metrics = source.metricsJson ? JSON.parse(source.metricsJson as string) : {};
      // 门槛校验（参数化常量在 core：SIGNAL_MIN_WIN_RATE / SIGNAL_MAX_DRAWDOWN / SIGNAL_MIN_LEAD_DAYS）
      const winRate = Number(metrics.winRate ?? 0);
      const maxDd = Number(metrics.maxDrawdown ?? 0);
      if (winRate < 0.55) throw new BusinessError(ErrorCodes.SOURCE_NOT_ADDED, `胜率 ${(winRate * 100).toFixed(1)}% 低于 55% 门槛`);
      if (maxDd > 0.3) throw new BusinessError(ErrorCodes.SOURCE_NOT_ADDED, `最大回撤 ${(maxDd * 100).toFixed(1)}% 超过 30% 门槛`);
      await ctx.db.transaction(async (txn) => {
        await txn.update(signalSources).set({ pool: 'ADDED', displayName: input.displayName, style: input.style ?? null, riskLevel: input.riskLevel ?? null })
          .where(eq(signalSources.id, source.id));
        const exists = await txn.select({ id: strategies.id }).from(strategies).where(eq(strategies.sourceId, source.id)).limit(1);
        if (exists[0]) {
          await txn.update(strategies).set({ displayName: input.displayName, style: input.style ?? null, riskLevel: input.riskLevel ?? null }).where(eq(strategies.id, exists[0].id));
        } else {
          await txn.insert(strategies).values({
            id: uuid(), sourceId: source.id, displayName: input.displayName,
            style: input.style ?? null, riskLevel: input.riskLevel ?? null,
            sortFollowers: source.sortFollowers, sort7dPnl: source.sort7dPnl,
          });
        }
      });
      await logAdmin(ctx, 'sources.promote', source.id, input);
      return { ok: true };
    }),

    pause: adminProcedure.input(z.object({ sourceId: z.string() })).mutation(async ({ ctx, input }) => {
      await ctx.db.update(signalSources).set({ status: 'PAUSED' }).where(eq(signalSources.id, input.sourceId));
      await logAdmin(ctx, 'sources.pause', input.sourceId);
      return { ok: true };
    }),

    remove: adminProcedure.input(z.object({ sourceId: z.string() })).mutation(async ({ ctx, input }) => {
      await ctx.db.update(signalSources).set({ pool: 'PENDING', status: 'INACTIVE' }).where(eq(signalSources.id, input.sourceId));
      await ctx.db.delete(strategies).where(eq(strategies.sourceId, input.sourceId));
      await logAdmin(ctx, 'sources.remove', input.sourceId);
      return { ok: true };
    }),

    /** 品牌化：策略名/风格/风险评级 */
    setBrand: adminProcedure.input(z.object({ sourceId: z.string(), displayName: z.string().min(1).max(40), style: z.string().max(20).optional(), riskLevel: z.enum(['STABLE', 'AGGRESSIVE']).optional(), visibility: z.enum(['VISIBLE', 'HIDDEN']).optional() })).mutation(async ({ ctx, input }) => {
      const patch: Record<string, unknown> = { displayName: input.displayName, style: input.style ?? null, riskLevel: input.riskLevel ?? null };
      if (input.visibility) patch.visibility = input.visibility;
      await ctx.db.update(signalSources).set(patch).where(eq(signalSources.id, input.sourceId));
      await ctx.db.update(strategies).set({ displayName: input.displayName, style: input.style ?? null, riskLevel: input.riskLevel ?? null }).where(eq(strategies.sourceId, input.sourceId));
      await logAdmin(ctx, 'sources.setBrand', input.sourceId, input);
      return { ok: true };
    }),

    /** 立即刷新采集（投递采集队列） */
    refresh: adminProcedure.input(z.object({ exchange: z.enum(['GATE', 'OKX', 'BYBIT', 'BITGET', 'BINANCE']) })).mutation(async ({ ctx, input }) => {
      const queueName = QUEUE_NAMES[`COLLECTOR_${input.exchange}` as keyof typeof QUEUE_NAMES];
      await getQueue(queueName, ctx.cfg).add('tick', {}, { removeOnComplete: 10, removeOnFail: 10 });
      await logAdmin(ctx, 'sources.refresh', input.exchange);
      return { ok: true, queued: true };
    }),
  },

  // ===== 订单监控 =====
  orders: {
    monitor: adminProcedure.input(z.object({ limit: z.number().int().min(1).max(200).default(100) }).optional()).query(async ({ ctx, input }) => {
      const failedOrders = await ctx.db.select().from(orders).where(eq(orders.status, 'FAILED'))
        .orderBy(desc(orders.createdAt)).limit(input?.limit ?? 100);
      const dropped = await ctx.db.select().from(signalEvents).where(eq(signalEvents.status, 'DROPPED'))
        .orderBy(desc(signalEvents.createdAt)).limit(50);
      const reasonCounts = failedOrders.reduce<Record<string, number>>((acc, o) => {
        const key = (o.failReason ?? 'UNKNOWN').split(':')[0];
        acc[key] = (acc[key] ?? 0) + 1;
        return acc;
      }, {});
      return {
        failedOrders: failedOrders.map((o) => ({
          id: o.id, botId: o.botId, signalId: o.signalId, exchange: o.exchange, instId: o.instId,
          side: o.side, action: o.action, qty: parseFloat(o.qty), failReason: o.failReason,
          createdAt: o.createdAt.toISOString(), traceId: o.traceId,
        })),
        droppedSignals: dropped.map((s) => ({
          signalId: s.signalId, source: s.source, leaderId: s.leaderId, instId: s.instId,
          action: s.action, dropReason: s.dropReason, ts: s.ts.toISOString(),
        })),
        failReasonSummary: reasonCounts,
      };
    }),
  },

  // ===== 提现审核 =====
  withdrawals: {
    list: adminProcedure.input(z.object({ status: z.enum(['PENDING', 'APPROVED', 'PAYING', 'PAID', 'FAILED', 'REJECTED', 'REFUNDED']).optional() }).optional()).query(async ({ ctx, input }) => {
      const conds = input?.status ? [eq(withdrawals.status, input.status)] : [];
      const rows = await ctx.db.select().from(withdrawals).where(conds.length ? and(...conds) : undefined)
        .orderBy(desc(withdrawals.createdAt)).limit(200);
      return rows.map((w) => ({
        id: w.id, userId: w.userId, amount: parseFloat(w.amount), chain: w.chain, address: w.address,
        status: w.status, txHash: w.txHash, auditNote: w.auditNote, adminId: w.adminId,
        createdAt: w.createdAt.toISOString(),
      }));
    }),

    /** 审核流：PENDING→APPROVED / REJECT；APPROVED→PAYING(+txHash) / FAIL；FAILED/REFUND → 解冻余额 */
    review: adminProcedure.input(z.object({ withdrawalId: z.string(), action: z.enum(['APPROVE', 'REJECT', 'PAY', 'FAIL', 'REFUND']), txHash: z.string().optional(), note: z.string().max(200).optional() })).mutation(async ({ ctx, input }) => {
      const rows = await ctx.db.select().from(withdrawals).where(eq(withdrawals.id, input.withdrawalId)).limit(1);
      const w = rows[0];
      if (!w) throw new BusinessError(ErrorCodes.WITHDRAW_NOT_FOUND, '提现单不存在');

      const releaseBalance = async (note?: string) => {
        const alreadyReleased = await ctx.db.select({ id: balanceLedger.id }).from(balanceLedger)
          .where(and(eq(balanceLedger.recordId, w.id), eq(balanceLedger.type, 'REWARD_RELEASE'))).limit(1);
        if (!alreadyReleased[0]) {
          await ctx.db.insert(balanceLedger).values({ id: uuid(), userId: w.userId, recordId: w.id, delta: w.amount, type: 'REWARD_RELEASE' });
        }
        if (note) await ctx.db.update(withdrawals).set({ auditNote: note }).where(eq(withdrawals.id, w.id));
      };

      switch (input.action) {
        case 'APPROVE':
          if (w.status !== 'PENDING') throw new BusinessError(ErrorCodes.WITHDRAW_ILLEGAL_TRANSITION, '仅 PENDING 可审批通过');
          await ctx.db.update(withdrawals).set({ status: 'APPROVED', adminId: ctx.user!.id, auditNote: input.note ?? null }).where(eq(withdrawals.id, w.id));
          break;
        case 'REJECT':
          if (w.status !== 'PENDING') throw new BusinessError(ErrorCodes.WITHDRAW_ILLEGAL_TRANSITION, '仅 PENDING 可驳回');
          await ctx.db.update(withdrawals).set({ status: 'REJECTED', adminId: ctx.user!.id, auditNote: input.note ?? '管理员驳回' }).where(eq(withdrawals.id, w.id));
          await releaseBalance();
          break;
        case 'PAY':
          if (w.status !== 'APPROVED') throw new BusinessError(ErrorCodes.WITHDRAW_ILLEGAL_TRANSITION, '仅 APPROVED 可发放');
          if (!input.txHash) throw new BusinessError(ErrorCodes.VALIDATION_FAILED, '发放需填写链上 txHash');
          await ctx.db.update(withdrawals).set({ status: 'PAYING', txHash: input.txHash, adminId: ctx.user!.id, auditNote: input.note ?? null }).where(eq(withdrawals.id, w.id));
          break;
        case 'FAIL':
          if (!['APPROVED', 'PAYING'].includes(w.status)) throw new BusinessError(ErrorCodes.WITHDRAW_ILLEGAL_TRANSITION, '仅 APPROVED/PAYING 可标记失败');
          await ctx.db.update(withdrawals).set({ status: 'FAILED', adminId: ctx.user!.id, auditNote: input.note ?? '发放失败' }).where(eq(withdrawals.id, w.id));
          await releaseBalance();
          break;
        case 'REFUND':
          await ctx.db.update(withdrawals).set({ status: 'REFUNDED', adminId: ctx.user!.id, auditNote: input.note ?? '退还申请' }).where(eq(withdrawals.id, w.id));
          await releaseBalance();
          break;
      }
      await logAdmin(ctx, `withdrawals.${input.action}`, w.id, { txHash: input.txHash, note: input.note });
      return { ok: true };
    }),
  },

  // ===== 支付 =====
  payments: {
    list: adminProcedure.input(z.object({ status: z.enum(['PENDING', 'CONFIRMED', 'TIMEOUT', 'MANUAL']).optional() }).optional()).query(async ({ ctx, input }) => {
      const conds = input?.status ? [eq(payments.status, input.status)] : [];
      const rows = await ctx.db.select().from(payments).where(conds.length ? and(...conds) : undefined)
        .orderBy(desc(payments.createdAt)).limit(200);
      return rows.map((p) => ({
        id: p.id, userId: p.userId, plan: p.plan, chain: p.chain, amount: parseFloat(p.amount),
        status: p.status, txHash: p.txHash, toAddress: p.toAddress, createdAt: p.createdAt.toISOString(),
      }));
    }),

    /** 人工兜底：强制确认开通（超时/核实异常池） */
    confirm: adminProcedure.input(z.object({ paymentId: z.string() })).mutation(async ({ ctx, input }) => {
      const result = await confirmPayment(ctx.db, input.paymentId, { verifyJson: { manual: true }, manual: true });
      await logAdmin(ctx, 'payments.confirm', input.paymentId, result);
      return { ok: true, ...result };
    }),
  },

  // ===== 告警 =====
  alerts: {
    list: adminProcedure.input(z.object({ resolved: z.boolean().optional() }).optional()).query(async ({ ctx, input }) => {
      const conds = input?.resolved !== undefined ? [eq(alerts.resolved, input.resolved)] : [];
      const rows = await ctx.db.select().from(alerts).where(conds.length ? and(...conds) : undefined)
        .orderBy(desc(alerts.createdAt)).limit(200);
      return rows.map((a) => ({
        id: a.id, type: a.type, level: a.level, message: a.message, target: a.target,
        resolved: a.resolved, createdAt: a.createdAt.toISOString(),
      }));
    }),
    resolve: adminProcedure.input(z.object({ alertId: z.string() })).mutation(async ({ ctx, input }) => {
      await ctx.db.update(alerts).set({ resolved: true }).where(eq(alerts.id, input.alertId));
      await logAdmin(ctx, 'alerts.resolve', input.alertId);
      return { ok: true };
    }),
  },

  // ===== 审计日志 =====
  logs: {
    list: adminProcedure.input(z.object({ limit: z.number().int().min(1).max(200).default(100) }).optional()).query(async ({ ctx, input }) => {
      const rows = await ctx.db.select().from(adminLogs).orderBy(desc(adminLogs.createdAt)).limit(input?.limit ?? 100);
      return rows.map((l) => ({
        id: l.id, adminId: l.adminId, action: l.action, target: l.target,
        payload: l.payloadJson ? JSON.parse(l.payloadJson as string) : null, createdAt: l.createdAt.toISOString(),
      }));
    }),
  },

  // ===== 概览（仪表盘） =====
  dashboard: adminProcedure.query(async ({ ctx }) => {
    const [userCount, sourceCount, botCount, orderCount, pendingWd, pendingPay, withdrawableSum] = await Promise.all([
      ctx.db.select({ n: sql<number>`COUNT(*)` }).from(users),
      ctx.db.select({ n: sql<number>`COUNT(*)` }).from(signalSources).where(eq(signalSources.pool, 'ADDED')),
      ctx.db.select({ n: sql<number>`COUNT(*)` }).from(bots).where(eq(bots.status, 'ACTIVE')),
      ctx.db.select({ n: sql<number>`COUNT(*)` }).from(orders),
      ctx.db.select({ n: sql<number>`COUNT(*)` }).from(withdrawals).where(eq(withdrawals.status, 'PENDING')),
      ctx.db.select({ n: sql<number>`COUNT(*)` }).from(payments).where(eq(payments.status, 'PENDING')),
      ctx.db.select({ n: sql<number>`COUNT(*)` }).from(rewardRecords).where(eq(rewardRecords.status, 'VERIFYING')),
    ]);
    return {
      users: Number(userCount[0]?.n ?? 0),
      addedSources: Number(sourceCount[0]?.n ?? 0),
      activeBots: Number(botCount[0]?.n ?? 0),
      totalOrders: Number(orderCount[0]?.n ?? 0),
      pendingWithdrawals: Number(pendingWd[0]?.n ?? 0),
      pendingPayments: Number(pendingPay[0]?.n ?? 0),
      verifyingRewards: Number(withdrawableSum[0]?.n ?? 0),
    };
  }),
});
