import type { Action, Position, Side, Signal } from '@copy-ai/core';
import { binanceSymbolToUnified, type BinanceRawOrder } from '@copy-ai/collectors';
import { buildSignal, type DiffContext } from './diff.js';

/**
 * 成交驱动持仓推导（911quant 借鉴 ① 的延伸）：
 * 快照接口 positions 只有「当前状态 + 无成交时间」，两次轮询之间的开平仓会被漏掉。
 * 用 order-history 的成交流水逐笔重放，可以得到：
 *   - 精确的 sourceTime（orderTime，毫秒级）
 *   - 瞬时开平（开完立刻平，快照看不到但流水在）
 *   - 每笔的成交价与已实现盈亏
 * 快照仅用于校准兜底（见 reconcileBook）。
 *
 * 币安 order-history 单笔字段（2026-11 实测）：
 *   { symbol, baseAsset, quoteAsset, side:BUY|SELL, type, positionSide:LONG|SHORT,
 *     executedQty, avgPrice, totalPnl, orderTime(ms), orderUpdateTime(ms) }
 */

/** 币安 order-history 单笔成交（原始字段） */
export interface RawTrade {
  symbol: string;
  baseAsset?: string;
  quoteAsset?: string;
  side: 'BUY' | 'SELL';
  type?: string;
  positionSide: 'LONG' | 'SHORT' | 'BOTH';
  executedQty: number | string;
  avgPrice: number | string;
  totalPnl?: number | string;
  orderTime: number;        // 成交时间（毫秒），即 sourceTime
  orderUpdateTime?: number;
}

/** 推导出的持仓（由成交流水重放得到） */
export interface DerivedPosition {
  instId: string;
  side: Side;
  size: number;
  avgCost: number;          // 开仓均价
  lastTradeAt: number;      // 最近成交时间（毫秒）
}

/** 单笔成交产生的仓位变动 */
export interface TradeEffect {
  instId: string;
  action: Action;
  side: Side;
  size: number;             // 本次变动的数量（正数）
  price: number;
  sourceTime: string;       // ISO8601，来自 orderTime
  realizedPnl?: number;     // 平仓单的已实现盈亏（币安 official 口径）
  trade: RawTrade;
}

/** 成交去重键：币安 order-history 无 orderId，用 时间+方向+数量+价格 组合 */
export function tradeKey(t: RawTrade): string {
  return `${t.symbol}|${t.orderTime}|${t.side}|${t.positionSide}|${t.executedQty}|${t.avgPrice}`;
}

/** 币安 order-history 原始条目 → RawTrade（字段同名，做数值归一） */
export function binanceToRawTrades(orders: BinanceRawOrder[]): RawTrade[] {
  return (orders ?? []).map((o) => ({
    symbol: o.symbol,
    baseAsset: o.baseAsset,
    quoteAsset: o.quoteAsset,
    side: o.side,
    type: o.type,
    positionSide: o.positionSide,
    executedQty: o.executedQty,
    avgPrice: o.avgPrice,
    totalPnl: o.totalPnl,
    orderTime: o.orderTime,
    orderUpdateTime: o.orderUpdateTime,
  }));
}

/** 成交游标：已处理到的成交时间 + 该毫秒内已处理的成交键 */
export interface TradeCursor {
  lastOrderTime: number;
  seen: Set<string>;
}

export function createCursor(): TradeCursor {
  return { lastOrderTime: 0, seen: new Set() };
}

/**
 * 冷启动：把游标定位到当前最新成交，返回时不产生任何历史信号。
 * 用于首次接入/重启后，避免把历史 50 笔当成新信号推出去。
 */
export function primeCursor(trades: RawTrade[], cursor: TradeCursor): void {
  const latest = trades.reduce((m, t) => Math.max(m, t.orderTime), 0);
  cursor.lastOrderTime = latest;
  cursor.seen.clear();
  for (const t of trades) if (t.orderTime === latest) cursor.seen.add(tradeKey(t));
}

/**
 * 取出比游标新的成交（按时间升序），并推进游标。
 * 只保留最后一毫秒的 seen，防止无限增长。
 */
export function extractNewTrades(trades: RawTrade[], cursor: TradeCursor): RawTrade[] {
  const fresh = trades
    .filter((t) => {
      if (t.orderTime > cursor.lastOrderTime) return true;
      if (t.orderTime === cursor.lastOrderTime) return !cursor.seen.has(tradeKey(t));
      return false;
    })
    .sort((a, b) => a.orderTime - b.orderTime);

  for (const t of fresh) {
    if (t.orderTime > cursor.lastOrderTime) {
      cursor.lastOrderTime = t.orderTime;
      cursor.seen.clear();
    }
    cursor.seen.add(tradeKey(t));
  }
  return fresh;
}

const EPS = 1e-9;
const num = (v: unknown): number => {
  const n = typeof v === 'number' ? v : parseFloat(String(v ?? '0'));
  return Number.isFinite(n) ? n : 0;
};

/**
 * 重放单笔成交，更新持仓簿并返回仓位变动。
 *
 * 方向语义（币安 positionSide 指该订单作用于哪个持仓方向）：
 *   positionSide=LONG  + BUY  → 开/加多
 *   positionSide=LONG  + SELL → 平/减多
 *   positionSide=SHORT + SELL → 开/加空
 *   positionSide=SHORT + BUY  → 平/减空
 *   positionSide=BOTH          → 按 side 推断（BUY 归多、SELL 归空）
 *
 * 超量反向（持多 1 张却卖出 1.5 张）拆成 CLOSE + 反向 OPEN，符合交易所实际行为。
 */
export function applyTrade(
  book: Map<string, DerivedPosition>,
  trade: RawTrade,
): { book: Map<string, DerivedPosition>; effects: TradeEffect[] } {
  const instId = binanceSymbolToUnified(trade.symbol);
  const qty = Math.abs(num(trade.executedQty));
  const price = num(trade.avgPrice);
  const sourceTime = new Date(trade.orderTime).toISOString();
  const effects: TradeEffect[] = [];
  if (!instId || qty < EPS) return { book, effects };

  const targetSide: Side = trade.positionSide === 'SHORT'
    ? 'SHORT'
    : trade.positionSide === 'LONG'
      ? 'LONG'
      : (trade.side === 'BUY' ? 'LONG' : 'SHORT');
  const isOpen = trade.side === (targetSide === 'LONG' ? 'BUY' : 'SELL');
  const cur = book.get(instId);

  const push = (action: Action, side: Side, size: number, pnl?: number): void => {
    effects.push({ instId, action, side, size, price, sourceTime, realizedPnl: pnl, trade });
  };

  // 无持仓，或持仓方向与该单目标方向不同（反向开仓）
  if (!cur || cur.side !== targetSide) {
    if (cur) {
      // 反向：先把旧仓平掉
      book.delete(instId);
      push('CLOSE', cur.side, cur.size);
    }
    if (isOpen) {
      book.set(instId, { instId, side: targetSide, size: qty, avgCost: price, lastTradeAt: trade.orderTime });
      push('OPEN', targetSide, qty);
    } else {
      // 平一个不存在的仓：数据异常，记录为 CLOSE 便于排查
      push('CLOSE', targetSide, qty);
    }
    return { book, effects };
  }

  if (isOpen) {
    const newSize = cur.size + qty;
    const avgCost = newSize > EPS ? (cur.size * cur.avgCost + qty * price) / newSize : price;
    book.set(instId, { instId, side: cur.side, size: newSize, avgCost, lastTradeAt: trade.orderTime });
    push('ADD', cur.side, qty);
    return { book, effects };
  }

  // 平/减仓
  const pnl = num(trade.totalPnl);
  if (qty < cur.size - EPS) {
    book.set(instId, { ...cur, size: cur.size - qty, lastTradeAt: trade.orderTime });
    push('REDUCE', cur.side, qty, pnl || undefined);
  } else if (Math.abs(qty - cur.size) <= EPS) {
    book.delete(instId);
    push('CLOSE', cur.side, cur.size, pnl || undefined);
  } else {
    // 超量平仓：成交量大到超过我们跟踪的仓位，说明存在窗口外未跟踪的仓位
    // （order-history 只能取最新 50 笔）。此时按「全部平掉」处理并清零，
    // 绝不能把差额当成反向开仓——那会凭空造出一个不存在的仓位。
    book.delete(instId);
    push('CLOSE', cur.side, cur.size, pnl || undefined);
  }
  return { book, effects };
}

/** 批量重放（升序），返回全部变动 */
export function replayTrades(
  trades: RawTrade[],
  book: Map<string, DerivedPosition> = new Map(),
): { book: Map<string, DerivedPosition>; effects: TradeEffect[] } {
  let effects: TradeEffect[] = [];
  for (const t of [...trades].sort((a, b) => a.orderTime - b.orderTime)) {
    const r = applyTrade(book, t);
    effects = effects.concat(r.effects);
  }
  return { book, effects };
}

/** 持仓簿 → Position[]（与快照同构，便于复用 diffSignals / 入库） */
export function bookToPositions(book: Map<string, DerivedPosition>): Position[] {
  return [...book.values()]
    .filter((p) => p.size > EPS)
    .map((p) => ({
      symbol: p.instId,
      side: p.side,
      size: p.size,
      entryPrice: p.avgCost,
      leverage: 1,
      sourceTime: new Date(p.lastTradeAt).toISOString(),
    }));
}

/** 变动 → 标准信号（sourceTime 用成交时间，精确到毫秒） */
export function effectsToSignals(ctx: DiffContext, effects: TradeEffect[]): Signal[] {
  return effects.map((e) => buildSignal(ctx, e.instId, e.action, e.side, e.size, e.price, 1, e.sourceTime));
}

/**
 * 快照校准：成交推导的持仓与交易所快照比对，返回偏差。
 * 快照是权威当前状态；偏差通常意味着漏了成交（超出 50 笔窗口）或推导入账延迟。
 */
export function reconcileBook(
  book: Map<string, DerivedPosition>,
  snapshot: Position[],
): { instId: string; derived: number; snapshot: number; side: Side | null }[] {
  const snap = new Map(snapshot.map((p) => [p.symbol, p]));
  const diffs: { instId: string; derived: number; snapshot: number; side: Side | null }[] = [];
  const keys = new Set([...book.keys(), ...snap.keys()]);
  for (const k of keys) {
    const d = book.get(k);
    const s = snap.get(k);
    const dv = d?.size ?? 0;
    const sv = s?.size ?? 0;
    if (Math.abs(dv - sv) > 1e-6 || (d && s && d.side !== s.side)) {
      diffs.push({ instId: k, derived: dv, snapshot: sv, side: s?.side ?? d?.side ?? null });
    }
  }
  return diffs;
}
