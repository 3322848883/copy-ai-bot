import type { Exchange } from '@copy-ai/core';
import type { ExchangeCredential, ExchangeExecutor } from './types.js';
import { GateExecutor } from './gate.js';
import { OkxExecutor } from './okx.js';
import { BybitExecutor } from './bybit.js';
import { BitgetExecutor } from './bitget.js';
import { BinanceExecutor } from './binance.js';

export type { ExchangeCredential, ExchangeExecutor, PermissionSnapshot, PlaceOrderRequest, PositionView } from './types.js';

/** 按所创建执行器（凭证必须已解密） */
export function createExecutor(exchange: Exchange, cred: ExchangeCredential): ExchangeExecutor {
  switch (exchange) {
    case 'GATE': return new GateExecutor(cred);
    case 'OKX': return new OkxExecutor(cred);
    case 'BYBIT': return new BybitExecutor(cred);
    case 'BITGET': return new BitgetExecutor(cred);
    case 'BINANCE': return new BinanceExecutor(cred);
  }
}
