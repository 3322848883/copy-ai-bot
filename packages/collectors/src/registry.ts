import type { Exchange } from '@copy-ai/core';
import type { CollectorConfig, SignalSourceAdapter } from './types.js';
import { GateCollectorAdapter } from './gate.js';
import { OkxCollectorAdapter } from './okx.js';
import { BitgetCollectorAdapter } from './bitget.js';
import { BybitCollectorAdapter } from './bybit.js';
import { BinanceCollectorAdapter } from './binance.js';

export type { SignalSourceAdapter, CollectorConfig } from './types.js';

/** 按所创建采集适配器（每所独立实例，worker 中每所独立子进程） */
export function createCollector(exchange: Exchange, cfg: CollectorConfig = {}): SignalSourceAdapter {
  switch (exchange) {
    case 'GATE': return new GateCollectorAdapter(cfg);
    case 'OKX': return new OkxCollectorAdapter(cfg);
    case 'BITGET': return new BitgetCollectorAdapter(cfg);
    case 'BYBIT': return new BybitCollectorAdapter(cfg);
    case 'BINANCE': return new BinanceCollectorAdapter(cfg);
  }
}
