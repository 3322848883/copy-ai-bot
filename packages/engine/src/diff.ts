import type { Action, Exchange, Position, Side, Signal, SignalMode } from '@copy-ai/core';
import { uuid } from '@copy-ai/core';
import { normalizeSymbol } from '@copy-ai/collectors';

/**
 * 差分检测：对每 leader 维护 Map<instId, Position> 快照，
 * 对比最新持仓生成 8 种动作（OPEN/ADD/REDUCE/CLOSE × LONG/SHORT）。
 * 启动/重连先 initialSync 收满快照再差分，防存量仓误报。
 */

const EPSILON = 1e-12;
/** 零仓清洗阈值：|size| < 1e-9 视为已平仓（防浮点残差产生加/减仓抖动信号） */
export const SIZE_EPSILON = 1e-9;

function sameSide(a: Side, b: Side): boolean { return a === b; }

export interface DiffContext {
  source: Exchange;
  mode: SignalMode;
  leaderId: string;
  leaderName: string;
  ttlSec: number;
  now?: number;
}

/** 生成标准化信号；entryPrice 取当前持仓均价（差分时该次动作的价格） */
export function buildSignal(
  ctx: DiffContext,
  instId: string,
  action: Action,
  side: Side,
  size: number,
  entryPrice: number,
  leverage: number,
  sourceTime?: string,
): Signal {
  const ts = new Date(ctx.now ?? Date.now()).toISOString();
  const symbol = normalizeSymbol(instId);
  return {
    signalId: uuid(),
    source: ctx.source,
    mode: ctx.mode,
    leaderId: ctx.leaderId,
    leaderName: ctx.leaderName,
    instId: symbol,
    side,
    action,
    size: Math.abs(size),
    entryPrice: entryPrice || 0,
    leverage: leverage || 1,
    ts,
    sourceTime: sourceTime ?? ts, // 交易所侧时间缺省时等于检出时间
    ttlSec: ctx.ttlSec,
    dedupeKey: `${ctx.source}:${ctx.leaderId}:${symbol}:${action}:${ts}`,
  };
}

/**
 * 差分核心：返回新增/变化信号数组。
 * @param prev 上一轮快照（initialSync 后填充）
 * @param curr 最新持仓列表（可能包含 HIDDEN 符号）
 */
export function diffSignals(ctx: DiffContext, prev: Map<string, Position>, curr: Position[]): Signal[] {
  const next = new Map<string, Position>();
  const signals: Signal[] = [];

  for (const p of curr) {
    const symbol = normalizeSymbol(p.symbol);
    if (!symbol || symbol === 'HIDDEN') continue;
    // 零仓清洗：|size| < 1e-9 视为已平仓——不进 next（prev 中存在的会走 CLOSE 分支）
    if (Math.abs(p.size) < SIZE_EPSILON) continue;
    const normalized: Position = { ...p, symbol, side: p.side, size: Math.abs(p.size) };
    next.set(symbol, normalized);
  }

  for (const [symbol, pos] of next) {
    const old = prev.get(symbol);
    if (!old) {
      // 新开仓（含方向反转后重新开仓）
      signals.push(buildSignal(ctx, symbol, 'OPEN', pos.side, pos.size, pos.entryPrice, pos.leverage ?? 1, pos.sourceTime));
    } else if (!sameSide(old.side, pos.side)) {
      // 方向反转：先平旧仓，再开新仓
      signals.push(buildSignal(ctx, symbol, 'CLOSE', old.side, old.size, old.entryPrice, old.leverage ?? 1, pos.sourceTime));
      signals.push(buildSignal(ctx, symbol, 'OPEN', pos.side, pos.size, pos.entryPrice, pos.leverage ?? 1, pos.sourceTime));
    } else {
      const delta = pos.size - old.size;
      if (Math.abs(delta) > EPSILON) {
        signals.push(buildSignal(ctx, symbol, delta > 0 ? 'ADD' : 'REDUCE', pos.side, Math.abs(delta), pos.entryPrice, pos.leverage ?? 1, pos.sourceTime));
      }
    }
  }

  // 已消失的持仓 → 平仓
  for (const [symbol, old] of prev) {
    if (!next.has(symbol)) {
      signals.push(buildSignal(ctx, symbol, 'CLOSE', old.side, old.size, old.entryPrice, old.leverage ?? 1, old.sourceTime));
    }
  }

  return signals;
}
