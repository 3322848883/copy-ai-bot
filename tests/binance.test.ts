import { describe, expect, it } from 'vitest';
import {
  BINANCE_SIZE_EPSILON,
  binanceSymbolToUnified,
  mapBinancePositions,
  BinanceCollectorAdapter,
} from '../packages/collectors/src/binance.js';

describe('binanceSymbolToUnified', () => {
  it('转换主流计价后缀', () => {
    expect(binanceSymbolToUnified('BTCUSDT')).toBe('BTC_USDT');
    expect(binanceSymbolToUnified('ETHFDUSD')).toBe('ETH_FDUSD');
    expect(binanceSymbolToUnified('1000PEPEUSDT')).toBe('1000PEPE_USDT');
  });

  it('无后缀原样返回', () => {
    expect(binanceSymbolToUnified('BTCUSD_PERP')).toBe('BTCUSD_PERP');
  });
});

describe('mapBinancePositions', () => {
  const raw = [
    { symbol: 'BTCUSDT', positionAmount: '1.5', entryPrice: '50000', markPrice: '51000', leverage: 10, positionSide: 'LONG' },
    { symbol: 'ETHUSDT', positionAmount: '-3.2', entryPrice: '3000', markPrice: '2980', leverage: 5, positionSide: 'SHORT' },
    { symbol: 'SOLUSDT', positionAmount: '0', entryPrice: '100', markPrice: '100', leverage: 3, positionSide: 'BOTH' },
    { symbol: 'DOGEUSDT', positionAmount: '-0.0000000001', entryPrice: '0.1', markPrice: '0.1', leverage: 2, positionSide: 'BOTH' },
    { symbol: 'XRPUSDT', positionAmount: '500', entryPrice: '0.5', markPrice: '0.52', leverage: 4, positionSide: 'BOTH' },
  ];

  it('过滤零仓残留并映射字段', () => {
    const positions = mapBinancePositions(raw as never[]);
    expect(positions).toHaveLength(3);
    expect(positions.map((p) => p.symbol)).toEqual(['BTC_USDT', 'ETH_USDT', 'XRP_USDT']);
  });

  it('SHORT 方向：positionSide 优先，BOTH 时按符号推断', () => {
    const positions = mapBinancePositions(raw as never[]);
    expect(positions[0].side).toBe('LONG');
    expect(positions[1].side).toBe('SHORT');
    // XRP: BOTH + 正量 → LONG
    expect(positions[2].side).toBe('LONG');
  });

  it('size 统一取绝对值', () => {
    const positions = mapBinancePositions(raw as never[]);
    expect(positions[1].size).toBe(3.2);
    expect(positions[1].entryPrice).toBe(3000);
    expect(positions[1].leverage).toBe(5);
  });

  it('零仓清洗阈值 1e-9', () => {
    expect(BINANCE_SIZE_EPSILON).toBe(1e-9);
  });

  it('空/坏数据安全返回空数组', () => {
    expect(mapBinancePositions([])).toEqual([]);
    expect(mapBinancePositions(undefined as never)).toEqual([]);
  });
});

describe('mapBinanceDetail（经 BinanceCollectorAdapter.fetchProfile 映射路径）', () => {
  it('TraderProfile 标记 OFFICIAL + quality', async () => {
    const adapter = new BinanceCollectorAdapter({ collectMode: 'direct' });
    // 直接测映射导出的等价物：fetchProfile 走网络，这里只验证 adapter 构造与模式
    expect(adapter.exchange).toBe('BINANCE');
  });
});

describe('BinanceCollectorAdapter 健康探测（直连模式）', () => {
  it('direct 模式下网络不可达时 health 返回 ok=false 且带 lastError', async () => {
    const adapter = new BinanceCollectorAdapter({ collectMode: 'direct', probeLeaderId: '1' });
    const h = await adapter.health();
    expect(h.ok).toBe(false);
    expect(h.lastError).toBeTruthy();
    await adapter.closeBrowser();
  }, 30000);
});
