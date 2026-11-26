import { describe, expect, it } from 'vitest';
import {
  applyTrade, createCursor, primeCursor, extractNewTrades, tradeKey,
  replayTrades, bookToPositions, reconcileBook,
  type RawTrade, type DerivedPosition,
} from '../packages/engine/src/orders.js';

const T = (over: Partial<RawTrade> = {}): RawTrade => ({
  symbol: 'BTCUSDT',
  side: 'BUY',
  positionSide: 'LONG',
  executedQty: 1,
  avgPrice: 50000,
  orderTime: 1_700_000_000_000,
  ...over,
});

describe('tradeKey', () => {
  it('同毫秒同方向不同数量可区分', () => {
    const a = T({ orderTime: 1, executedQty: 1 });
    const b = T({ orderTime: 1, executedQty: 2 });
    expect(tradeKey(a)).not.toBe(tradeKey(b));
  });

  it('完全相同则同键（用于去重）', () => {
    expect(tradeKey(T())).toBe(tradeKey(T()));
  });
});

describe('游标：冷启动不回放历史', () => {
  it('primeCursor 后 extractNewTrades 返回空', () => {
    const trades = [T({ orderTime: 100 }), T({ orderTime: 200 }), T({ orderTime: 300 })];
    const cursor = createCursor();
    primeCursor(trades, cursor);
    expect(cursor.lastOrderTime).toBe(300);
    expect(extractNewTrades(trades, cursor)).toHaveLength(0);
  });

  it('新成交按时间升序返回并推进游标', () => {
    const cursor = createCursor();
    primeCursor([T({ orderTime: 100 })], cursor);
    const fresh = extractNewTrades([T({ orderTime: 300 }), T({ orderTime: 200 }), T({ orderTime: 100 })], cursor);
    expect(fresh.map((t) => t.orderTime)).toEqual([200, 300]);
    expect(cursor.lastOrderTime).toBe(300);
  });

  it('同毫秒多笔不重复消费', () => {
    const cursor = createCursor();
    primeCursor([T({ orderTime: 100 })], cursor);
    const batch = [T({ orderTime: 100, executedQty: 5 }), T({ orderTime: 100, executedQty: 6 })];
    expect(extractNewTrades(batch, cursor)).toHaveLength(2);
    expect(extractNewTrades(batch, cursor)).toHaveLength(0);
  });
});

describe('applyTrade：开/加/减/平', () => {
  it('无仓 → OPEN-LONG', () => {
    const { book, effects } = applyTrade(new Map(), T({ executedQty: 2, avgPrice: 100 }));
    expect(effects).toHaveLength(1);
    expect(effects[0]).toMatchObject({ action: 'OPEN', side: 'LONG', size: 2, instId: 'BTC_USDT' });
    expect(book.get('BTC_USDT')).toMatchObject({ side: 'LONG', size: 2, avgCost: 100 });
  });

  it('同向加仓 → ADD 且均价加权', () => {
    const book = new Map<string, DerivedPosition>([['BTC_USDT', { instId: 'BTC_USDT', side: 'LONG', size: 1, avgCost: 100, lastTradeAt: 1 }]]);
    applyTrade(book, T({ executedQty: 1, avgPrice: 200, orderTime: 2 }));
    const p = book.get('BTC_USDT')!;
    expect(p.size).toBe(2);
    expect(p.avgCost).toBeCloseTo(150, 9);
  });

  it('部分平仓 → REDUCE，均价不变', () => {
    const book = new Map<string, DerivedPosition>([['BTC_USDT', { instId: 'BTC_USDT', side: 'LONG', size: 3, avgCost: 100, lastTradeAt: 1 }]]);
    const { effects } = applyTrade(book, T({ side: 'SELL', executedQty: 1, totalPnl: 12, orderTime: 2 }));
    expect(effects[0]).toMatchObject({ action: 'REDUCE', side: 'LONG', size: 1, realizedPnl: 12 });
    expect(book.get('BTC_USDT')!.size).toBe(2);
    expect(book.get('BTC_USDT')!.avgCost).toBe(100);
  });

  it('全部平仓 → CLOSE 并移出持仓簿', () => {
    const book = new Map<string, DerivedPosition>([['BTC_USDT', { instId: 'BTC_USDT', side: 'LONG', size: 3, avgCost: 100, lastTradeAt: 1 }]]);
    const { effects } = applyTrade(book, T({ side: 'SELL', executedQty: 3, orderTime: 2 }));
    expect(effects[0].action).toBe('CLOSE');
    expect(book.has('BTC_USDT')).toBe(false);
  });

  it('超量平仓（窗口外有仓位）→ 清零且绝不反向开仓', () => {
    // 回归：ZEC 真实案例，平空量 727.874 > 已知空仓 461.808，差额来自 50 笔窗口外
    const book = new Map<string, DerivedPosition>([['BTC_USDT', { instId: 'BTC_USDT', side: 'LONG', size: 1, avgCost: 100, lastTradeAt: 1 }]]);
    const { effects } = applyTrade(book, T({ side: 'SELL', executedQty: 1.5, orderTime: 2 }));
    expect(effects.map((e) => e.action)).toEqual(['CLOSE']);
    expect(book.has('BTC_USDT')).toBe(false);
  });

  it('空头：SELL/SHORT 开空，BUY/SHORT 平空', () => {
    const book = new Map<string, DerivedPosition>();
    applyTrade(book, T({ side: 'SELL', positionSide: 'SHORT', executedQty: 2, avgPrice: 50 }));
    expect(book.get('BTC_USDT')).toMatchObject({ side: 'SHORT', size: 2 });
    const { effects } = applyTrade(book, T({ side: 'BUY', positionSide: 'SHORT', executedQty: 2 }));
    expect(effects[0].action).toBe('CLOSE');
    expect(book.has('BTC_USDT')).toBe(false);
  });

  it('BOTH 模式按 side 推断方向', () => {
    const book = new Map<string, DerivedPosition>();
    applyTrade(book, T({ side: 'SELL', positionSide: 'BOTH', executedQty: 1 }));
    expect(book.get('BTC_USDT')).toMatchObject({ side: 'SHORT', size: 1 });
  });

  it('零成交量的脏数据被忽略', () => {
    const { effects } = applyTrade(new Map(), T({ executedQty: 0 }));
    expect(effects).toHaveLength(0);
  });
});

describe('replayTrades / reconcileBook', () => {
  it('按时间升序重放，乱序输入结果一致', () => {
    const trades: RawTrade[] = [
      T({ orderTime: 2, side: 'SELL', executedQty: 1 }),
      T({ orderTime: 1, side: 'BUY', executedQty: 2, avgPrice: 100 }),
    ];
    const { book, effects } = replayTrades(trades);
    expect(effects.map((e) => e.action)).toEqual(['OPEN', 'REDUCE']);
    expect(book.get('BTC_USDT')!.size).toBe(1);
  });

  it('bookToPositions 过滤零仓并带 sourceTime', () => {
    const book = new Map<string, DerivedPosition>([
      ['BTC_USDT', { instId: 'BTC_USDT', side: 'LONG', size: 1, avgCost: 100, lastTradeAt: 1_700_000_000_000 }],
      ['ETH_USDT', { instId: 'ETH_USDT', side: 'LONG', size: 0, avgCost: 1, lastTradeAt: 1 }],
    ]);
    const positions = bookToPositions(book);
    expect(positions).toHaveLength(1);
    expect(positions[0].sourceTime).toBe(new Date(1_700_000_000_000).toISOString());
  });

  it('reconcileBook 检测数量与方向偏差', () => {
    const book = new Map<string, DerivedPosition>([
      ['BTC_USDT', { instId: 'BTC_USDT', side: 'LONG', size: 1, avgCost: 100, lastTradeAt: 1 }],
    ]);
    const diffs = reconcileBook(book, [
      { symbol: 'BTC_USDT', side: 'LONG', size: 2, entryPrice: 100 },
      { symbol: 'ETH_USDT', side: 'SHORT', size: 5, entryPrice: 10 },
    ]);
    expect(diffs).toHaveLength(2);
    expect(diffs.find((d) => d.instId === 'ETH_USDT')).toMatchObject({ derived: 0, snapshot: 5, side: 'SHORT' });
  });

  it('一致时无偏差', () => {
    const book = new Map<string, DerivedPosition>([
      ['BTC_USDT', { instId: 'BTC_USDT', side: 'LONG', size: 2, avgCost: 100, lastTradeAt: 1 }],
    ]);
    expect(reconcileBook(book, [{ symbol: 'BTC_USDT', side: 'LONG', size: 2, entryPrice: 100 }])).toHaveLength(0);
  });
});
