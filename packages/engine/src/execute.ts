import { and, eq, sql } from 'drizzle-orm';
import {
  BusinessError, ErrorCodes, uuid, SIGNAL_TTL_MODE_A_SEC, SIGNAL_TTL_MODE_B_SEC,
} from '@copy-ai/core';
import type { BotConfig, Exchange, OrderResult, OrderStatus, Signal } from '@copy-ai/core';
import type { DB } from '@copy-ai/db';
import {
  botPositions, bots, orders, signalEvents, signalSources, strategies, subscriptions, users,
} from '@copy-ai/db';
import type { ExchangeExecutor, PlaceOrderRequest } from '@copy-ai/exchanges';
import { convertOrderQty, type ConvertResult } from './convert.js';
import { runRiskChain } from './risk.js';
import { checkTtl } from './ttl.js';

/** 执行依赖（便于 mock 集成测试） */
export interface EngineDeps {
  db: DB;
  getExecutor(userId: string, exchange: Exchange): Promise<ExchangeExecutor>;
  traceId?: string;
}

export interface BotExecuteOutcome {
  botId: string;
  status: OrderStatus;
  failReason?: string;
  orderId?: string;
  clientOrderId?: string;
}

export interface ExecuteSignalResult {
  signalId: string;
  matchedBots: number;
  results: BotExecuteOutcome[];
}

export function signalTtlSec(mode: 'A' | 'B'): number {
  return mode === 'A' ? SIGNAL_TTL_MODE_A_SEC : SIGNAL_TTL_MODE_B_SEC;
}

/** 校验用户当前是否有有效订阅（或平台主号免订阅） */
export async function hasActiveSubscription(db: DB, userId: string): Promise<boolean> {
  const u = await db.select({ isPlatformFree: users.isPlatformFree }).from(users).where(eq(users.id, userId)).limit(1);
  if (u[0]?.isPlatformFree) return true;
  const sub = await db.select({ expireAt: subscriptions.expireAt }).from(subscriptions)
    .where(and(eq(subscriptions.userId, userId), eq(subscriptions.status, 'ACTIVE')))
    .orderBy(sql`expire_at desc`).limit(1);
  return !!sub[0] && sub[0].expireAt.getTime() > Date.now();
}

/** 主执行入口：信号 → 匹配 bots → 幂等下单 → 虚拟账本 */
export async function executeSignal(deps: EngineDeps, signal: Signal): Promise<ExecuteSignalResult> {
  const { db } = deps;
  const ttl = checkTtl(signal);
  if (!ttl.ok) {
    await db.update(signalEvents).set({ status: 'DROPPED', dropReason: ttl.reason }).where(eq(signalEvents.signalId, signal.signalId));
    return { signalId: signal.signalId, matchedBots: 0, results: [] };
  }

  // 信号 → 来源 → 策略
  const src = await db.select({ id: signalSources.id }).from(signalSources)
    .where(and(eq(signalSources.exchange, signal.source), eq(signalSources.leaderId, signal.leaderId)))
    .limit(1);
  if (!src[0]) return { signalId: signal.signalId, matchedBots: 0, results: [] };

  const strategy = await db.select({ id: strategies.id }).from(strategies)
    .where(eq(strategies.sourceId, src[0].id)).limit(1);
  if (!strategy[0]) return { signalId: signal.signalId, matchedBots: 0, results: [] };

  const activeBots = await db.select().from(bots)
    .where(and(eq(bots.strategyId, strategy[0].id), eq(bots.status, 'ACTIVE')));

  const results: BotExecuteOutcome[] = [];
  for (const botRow of activeBots) {
    const outcome = await executeForBot(deps, botRow, signal, strategy[0].id);
    results.push(outcome);
  }

  const matched = results.filter((r) => r.status === 'SUBMITTED' || r.status === 'FILLED').length;
  await db.update(signalEvents).set({ status: 'MATCHED', matchedBots: matched }).where(eq(signalEvents.signalId, signal.signalId));
  return { signalId: signal.signalId, matchedBots: matched, results };
}

function botFromRow(row: typeof bots.$inferSelect): BotConfig {
  return {
    botId: row.id,
    userId: row.userId,
    strategyId: row.strategyId,
    sourceExchange: row.sourceExchange as BotConfig['sourceExchange'],
    amountMode: row.amountMode as BotConfig['amountMode'],
    fixedAmountUsdt: row.fixedAmountUsdt ? parseFloat(row.fixedAmountUsdt) : undefined,
    percent: row.percent ?? undefined,
    marginMode: row.marginMode as BotConfig['marginMode'],
    leverage: row.leverage,
    maxTotalPositionUsdt: row.maxTotalPositionUsdt ? parseFloat(row.maxTotalPositionUsdt) : undefined,
    dailyMaxLossUsdt: row.dailyMaxLossUsdt ? parseFloat(row.dailyMaxLossUsdt) : undefined,
    tpPct: row.tpPct ? parseFloat(row.tpPct) : undefined,
    slPct: row.slPct ? parseFloat(row.slPct) : undefined,
    status: row.status as BotConfig['status'],
  };
}

async function executeForBot(
  deps: EngineDeps,
  botRow: typeof bots.$inferSelect,
  signal: Signal,
  strategyId: string,
): Promise<BotExecuteOutcome> {
  const { db } = deps;
  const bot = botFromRow(botRow);
  const clientOrderId = `${signal.signalId}:${bot.botId}:${signal.instId}:${signal.action}`.slice(0, 128);

  // 幂等：同 clientOrderId 已存在则跳过
  const existing = await db.select({ id: orders.id }).from(orders).where(eq(orders.clientOrderId, clientOrderId)).limit(1);
  if (existing[0]) return { botId: bot.botId, status: 'CANCELLED', failReason: 'IDEMPOTENT_SKIP' };

  // 订阅校验
  if (!(await hasActiveSubscription(db, bot.userId))) {
    return fail(db, bot, signal, clientOrderId, deps.traceId, 'PAY_REQUIRED', '订阅已过期');
  }

  let executor: ExchangeExecutor;
  try {
    executor = await deps.getExecutor(bot.userId, signal.source);
  } catch (e) {
    return fail(db, bot, signal, clientOrderId, deps.traceId, 'CRED_NOT_FOUND', `凭证不可用: ${String(e).slice(0, 80)}`);
  }

  // 持仓快照与今日已实现盈亏
  const positions = await db.select().from(botPositions).where(eq(botPositions.botId, bot.botId));
  const occupiedMarginUsdt = positions.reduce((s, p) => s + parseFloat(p.occupiedMargin), 0);
  const todayStart = new Date(); todayStart.setHours(0, 0, 0, 0);
  const todayOrders = await db.select({ realizedPnl: orders.realizedPnl }).from(orders)
    .where(and(eq(orders.botId, bot.botId), sql`${orders.createdAt} >= ${todayStart}`));
  const dailyRealizedPnl = todayOrders.reduce((s, o) => s + (o.realizedPnl ? parseFloat(o.realizedPnl) : 0), 0);

  try {
    const spec = await executor.getContractSpec(signal.instId);
    const balanceUsdt = await executor.getBalance('USDT');
    const markPrice = signal.action === 'OPEN' || signal.action === 'ADD'
      ? (await executor.getPosition(signal.instId).catch(() => null))?.markPrice ?? signal.entryPrice
      : signal.entryPrice;

    const convert: ConvertResult = convertOrderQty(bot, balanceUsdt, spec);

    // 平仓/减仓：必须存在对应虚拟持仓，且不超过持仓量
    let closeQty = 0;
    if (signal.action === 'CLOSE' || signal.action === 'REDUCE') {
      const pos = positions.find((p) => p.instId === signal.instId && p.side === signal.side);
      if (!pos) {
        return fail(db, bot, signal, clientOrderId, deps.traceId, 'BOT_COIN_MISMATCH', `无 ${signal.instId} 虚拟持仓`);
      }
      closeQty = Math.min(convert.qty, parseFloat(pos.size));
      if (closeQty <= 0) {
        return fail(db, bot, signal, clientOrderId, deps.traceId, 'BOT_COIN_MISMATCH', '平仓数量为 0');
      }
      convert.qty = closeQty;
      convert.margin = (closeQty * spec.faceValueUsdt) / bot.leverage;
    }

    runRiskChain({ bot, signal, balanceUsdt, convert, occupiedMarginUsdt, dailyRealizedPnl, markPrice });

    let orderResult: OrderResult;
    if (signal.action === 'CLOSE' || signal.action === 'REDUCE') {
      orderResult = await executor.closePosition({
        instId: signal.instId, side: signal.side, qty: closeQty, leverage: bot.leverage, clientOrderId,
      });
    } else {
      const req: PlaceOrderRequest = {
        instId: signal.instId, side: signal.side, qty: convert.qty, leverage: bot.leverage,
        marginMode: bot.marginMode, clientOrderId,
      };
      orderResult = await executor.placeOrder(req);
    }

    // 已实现盈亏（平仓/减仓按信号价格估算）
    let realizedPnl: number | null = null;
    if (signal.action === 'CLOSE' || signal.action === 'REDUCE') {
      const pos = positions.find((p) => p.instId === signal.instId && p.side === signal.side);
      const direction = signal.side === 'LONG' ? 1 : -1;
      realizedPnl = direction * (signal.entryPrice - parseFloat(pos?.entryPrice ?? '0')) * closeQty;
    }

    await db.insert(orders).values({
      id: uuid(), clientOrderId, botId: bot.botId, signalId: signal.signalId,
      exchange: signal.source, instId: signal.instId, side: signal.side, action: signal.action,
      qty: String(convert.qty), price: orderResult.price ? String(orderResult.price) : null,
      margin: String(convert.margin), status: orderResult.status, failReason: orderResult.failReason,
      exOrderId: orderResult.exOrderId, realizedPnl: realizedPnl !== null ? String(realizedPnl) : null,
      traceId: deps.traceId,
    });

    // 虚拟账本更新
    await updateVirtualLedger(db, bot.botId, signal, convert.qty, convert.margin, signal.entryPrice);

    // TP/SL（仅开仓）
    if (signal.action === 'OPEN' && (bot.tpPct || bot.slPct) && orderResult.status === 'SUBMITTED') {
      const tp = bot.tpPct ? signal.entryPrice * (1 + (signal.side === 'LONG' ? bot.tpPct : -bot.tpPct)) : undefined;
      const sl = bot.slPct ? signal.entryPrice * (1 - (signal.side === 'LONG' ? bot.slPct : -bot.slPct)) : undefined;
      await executor.placeTpSl({ instId: signal.instId, side: signal.side, qty: convert.qty, tpPrice: tp, slPrice: sl, clientOrderId: `${clientOrderId}:tpsl` }).catch(() => undefined);
    }

    return { botId: bot.botId, status: orderResult.status, orderId: orderResult.exOrderId, clientOrderId, failReason: orderResult.failReason };
  } catch (e) {
    const code = e instanceof BusinessError ? e.code : 'BOT_EXECUTE_FAILED';
    return fail(db, bot, signal, clientOrderId, deps.traceId, code, String(e instanceof Error ? e.message : e).slice(0, 200));
  }
}

async function fail(
  db: DB, bot: BotConfig, signal: Signal, clientOrderId: string, traceId: string | undefined,
  code: string, reason: string,
): Promise<BotExecuteOutcome> {
  try {
    await db.insert(orders).values({
      id: uuid(), clientOrderId, botId: bot.botId, signalId: signal.signalId,
      exchange: signal.source, instId: signal.instId, side: signal.side, action: signal.action,
      qty: '0', status: 'FAILED', failReason: `${code}:${reason}`.slice(0, 200), traceId,
    });
  } catch { /* 幂等冲突忽略 */ }
  return { botId: bot.botId, status: 'FAILED', failReason: `${code}:${reason}`, clientOrderId };
}

/** 虚拟账本：OPEN/ADD 增持，REDUCE/CLOSE 减持/清仓 */
async function updateVirtualLedger(
  db: DB, botId: string, signal: Signal, qty: number, margin: number, entryPrice: number,
): Promise<void> {
  const existing = await db.select().from(botPositions)
    .where(and(eq(botPositions.botId, botId), eq(botPositions.instId, signal.instId), eq(botPositions.side, signal.side)))
    .limit(1);

  if (signal.action === 'OPEN' || signal.action === 'ADD') {
    if (existing[0]) {
      const newSize = parseFloat(existing[0].size) + qty;
      const newMargin = parseFloat(existing[0].occupiedMargin) + margin;
      await db.update(botPositions).set({ size: String(newSize), occupiedMargin: String(newMargin), entryPrice: String(entryPrice) })
        .where(eq(botPositions.id, existing[0].id));
    } else {
      await db.insert(botPositions).values({
        id: uuid(), botId, instId: signal.instId, side: signal.side,
        size: String(qty), occupiedMargin: String(margin), entryPrice: String(entryPrice),
      });
    }
  } else if (existing[0]) {
    const newSize = parseFloat(existing[0].size) - qty;
    if (newSize <= 1e-12) {
      await db.delete(botPositions).where(eq(botPositions.id, existing[0].id));
    } else {
      const newMargin = Math.max(0, parseFloat(existing[0].occupiedMargin) - margin);
      await db.update(botPositions).set({ size: String(newSize), occupiedMargin: String(newMargin) })
        .where(eq(botPositions.id, existing[0].id));
    }
  }
}
