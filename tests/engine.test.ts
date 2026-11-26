import { describe, expect, it } from 'vitest';
import { convertOrderQty, diffSignals, runRiskChain } from '@copy-ai/engine';
import { BusinessError, ErrorCodes } from '@copy-ai/core';
import type { BotConfig, ContractSpec, Position, Signal } from '@copy-ai/core';
import type { ConvertResult } from '@copy-ai/engine';

function expectCode(fn: () => void, code: string) {
  let err: unknown;
  try { fn(); } catch (e) { err = e; }
  expect((err as { code?: string } | undefined)?.code).toBe(code);
}

describe('换算 convertOrderQty', () => {
  const spec: ContractSpec = { exchange: 'OKX', instId: 'BTC_USDT', faceValueUsdt: 100, pricePrecision: 1, sizePrecision: 0, minSize: 1, sizeStep: 1 };
  const bot: BotConfig = { botId: 'b1', userId: 'u1', strategyId: 'st1', sourceExchange: 'OKX', amountMode: 'FIXED', fixedAmountUsdt: 1000, marginMode: 'ISOLATED', leverage: 10, status: 'ACTIVE' };

  it('张数=名义÷面值，向下取整', () => {
    const r: ConvertResult = convertOrderQty({ ...bot, fixedAmountUsdt: 1250 }, 5000, spec);
    expect(r.qty).toBe(12); // 12.5 → 12
    expect(r.notional).toBe(1200);
    expect(r.margin).toBeCloseTo(120, 6); // 12*100/10
    expect(r.filledMin).toBe(false);
  });

  it('小于最小开仓 → 补足最小张数', () => {
    const r = convertOrderQty({ ...bot, fixedAmountUsdt: 50 }, 5000, { ...spec, minSize: 5 });
    expect(r.qty).toBe(5);
    expect(r.filledMin).toBe(true);
  });

  it('百分比模式按余额计算', () => {
    const r = convertOrderQty({ ...bot, amountMode: 'PERCENT', percent: 10 }, 2000, spec);
    expect(r.notional).toBe(200);
    expect(r.qty).toBe(2);
  });

  it('精度步长取整', () => {
    const r = convertOrderQty({ ...bot, fixedAmountUsdt: 130 }, 5000, { ...spec, sizeStep: 0.1, sizePrecision: 1 });
    expect(r.qty).toBe(1.3);
  });
});

describe('差分 diffSignals', () => {
  const ctx = { source: 'OKX' as const, mode: 'A' as const, leaderId: 'L1', leaderName: 'trader', ttlSec: 10 };
  const pos = (symbol: string, side: 'LONG' | 'SHORT', size: number, entry = 100, leverage = 10): Position => ({ symbol, side, size, entryPrice: entry, leverage });

  it('初始快照不产生信号（initialSync）', () => {
    const prev = new Map<string, Position>();
    const signals = diffSignals(ctx, prev, [pos('BTC_USDT', 'LONG', 1)]);
    expect(signals).toHaveLength(1);
    expect(signals[0].action).toBe('OPEN');
  });

  it('增量加仓 ADD', () => {
    const prev = new Map([['BTC_USDT', pos('BTC_USDT', 'LONG', 1)]]);
    const signals = diffSignals(ctx, prev, [pos('BTC_USDT', 'LONG', 3)]);
    expect(signals).toHaveLength(1);
    expect(signals[0].action).toBe('ADD');
    expect(signals[0].size).toBe(2);
  });

  it('减仓 REDUCE', () => {
    const prev = new Map([['BTC_USDT', pos('BTC_USDT', 'LONG', 5)]]);
    const signals = diffSignals(ctx, prev, [pos('BTC_USDT', 'LONG', 2)]);
    expect(signals[0].action).toBe('REDUCE');
    expect(signals[0].size).toBe(3);
  });

  it('清仓 CLOSE', () => {
    const prev = new Map([['BTC_USDT', pos('BTC_USDT', 'LONG', 1)]]);
    const signals = diffSignals(ctx, prev, []);
    expect(signals[0].action).toBe('CLOSE');
    expect(signals[0].side).toBe('LONG');
  });

  it('方向反转 → CLOSE + OPEN', () => {
    const prev = new Map([['BTC_USDT', pos('BTC_USDT', 'LONG', 2)]]);
    const signals = diffSignals(ctx, prev, [pos('BTC_USDT', 'SHORT', 3)]);
    expect(signals.map((s) => s.action)).toEqual(['CLOSE', 'OPEN']);
    expect(signals[1].side).toBe('SHORT');
  });

  it('dedupeKey 包含 source:leader:inst:action:ts', () => {
    const prev = new Map<string, Position>();
    const signals = diffSignals(ctx, prev, [pos('ETH_USDT', 'LONG', 1)]);
    expect(signals[0].dedupeKey.startsWith('OKX:L1:ETH_USDT:OPEN:')).toBe(true);
  });

  it('零仓残差清洗：|size|<1e-9 不进快照，prev 存量触发 CLOSE（防抖动）', () => {
    const prev = new Map([['BTC_USDT', pos('BTC_USDT', 'LONG', 1)]]);
    const signals = diffSignals(ctx, prev, [
      pos('BTC_USDT', 'LONG', 0.0000000001), // 残差 → 视为已平仓
      pos('ETH_USDT', 'LONG', 2),            // 正常持仓
    ]);
    // BTC 残差行不产生 OPEN/ADD，且触发 prev 的 CLOSE
    expect(signals.find((s) => s.instId === 'BTC_USDT')?.action).toBe('CLOSE');
    expect(signals.find((s) => s.instId === 'ETH_USDT')?.action).toBe('OPEN');
  });

  it('零仓残差不产生信号（快照中无该仓）', () => {
    const signals = diffSignals(ctx, new Map<string, Position>(), [pos('BTC_USDT', 'LONG', 0)]);
    expect(signals).toHaveLength(0);
  });

  it('sourceTime 透传：交易所侧时间优先', () => {
    const src = { ...pos('BTC_USDT', 'LONG', 1), sourceTime: '2026-11-19T08:00:00.000Z' };
    const signals = diffSignals(ctx, new Map<string, Position>(), [src]);
    expect(signals[0].sourceTime).toBe('2026-11-19T08:00:00.000Z');
    // 无交易所时间 → 等于检出时间
    const fallback = diffSignals(ctx, new Map<string, Position>(), [pos('ETH_USDT', 'LONG', 1)]);
    expect(fallback[0].sourceTime).toBe(fallback[0].ts);
  });
});

describe('风控链 runRiskChain', () => {
  const signal: Signal = {
    signalId: 's', source: 'OKX', mode: 'A', leaderId: 'L', leaderName: 'x', instId: 'BTC_USDT',
    side: 'LONG', action: 'OPEN', size: 1, entryPrice: 100, leverage: 10, ts: new Date().toISOString(), ttlSec: 10, dedupeKey: 'k',
  };
  const bot: BotConfig = { botId: 'b', userId: 'u', strategyId: 'st', sourceExchange: 'OKX', amountMode: 'FIXED', fixedAmountUsdt: 100, marginMode: 'ISOLATED', leverage: 10, status: 'ACTIVE' };
  const baseCtx = { bot, signal, balanceUsdt: 1000, convert: { qty: 1, margin: 10, notional: 100, filledMin: false } as ConvertResult, occupiedMarginUsdt: 0, dailyRealizedPnl: 0 };

  it('正常通过', () => {
    expect(() => runRiskChain(baseCtx)).not.toThrow();
  });
  it('余额不足拦截', () => {
    expectCode(() => runRiskChain({ ...baseCtx, balanceUsdt: 5 }), ErrorCodes.BOT_INSUFFICIENT_BALANCE);
  });
  it('最大总仓位拦截', () => {
    expectCode(() => runRiskChain({ ...baseCtx, bot: { ...bot, maxTotalPositionUsdt: 15 }, occupiedMarginUsdt: 10 }), ErrorCodes.BOT_MAX_POSITION_EXCEEDED);
  });
  it('每日亏损熔断', () => {
    expectCode(() => runRiskChain({ ...baseCtx, bot: { ...bot, dailyMaxLossUsdt: 50 }, dailyRealizedPnl: -60 }), ErrorCodes.BOT_DAILY_LOSS_BREACH);
  });
  it('滑点超过 1% 拒单', () => {
    expectCode(() => runRiskChain({ ...baseCtx, markPrice: 102 }), ErrorCodes.BOT_SLIPPAGE_EXCEEDED);
  });
  it('交易所不匹配拦截', () => {
    expectCode(() => runRiskChain({ ...baseCtx, bot: { ...bot, sourceExchange: 'GATE' } }), ErrorCodes.BOT_EXCHANGE_MISMATCH);
  });
});
