import type { ContractSpec, Exchange, OrderResult, Side } from '@copy-ai/core';

/** 解密后的交易所 API 凭证 */
export interface ExchangeCredential {
  apiKey: string;
  apiSecret: string;
  passphrase?: string;
}

export interface PlaceOrderRequest {
  instId: string;                                  // 统一 instId（BTC_USDT）
  side: Side;
  qty: number;                                     // 已按面值换算的张数/数量
  price?: number;                                  // 缺省 = 市价
  leverage: number;
  marginMode: 'ISOLATED' | 'CROSS';
  clientOrderId: string;
  reduceOnly?: boolean;
}

export interface PositionView {
  instId: string;
  side: Side;
  size: number;
  entryPrice: number;
  markPrice?: number;
}

export interface PermissionSnapshot {
  canTrade: boolean;
  canWithdraw: boolean;
  perms: string[];
}

/**
 * 五所统一下单执行器。
 * 业务红线：凭证绑定强校验 "有交易、无提现"，因此本接口不提供任何提现能力。
 */
export interface ExchangeExecutor {
  readonly exchange: Exchange;
  /** 网络连通 + 认证 200 */
  testConnection(): Promise<{ ok: boolean; error?: string }>;
  /** 权限快照：确认有交易权限且无提现权限 */
  getPermissionSnapshot(): Promise<PermissionSnapshot>;
  /** USDT 可用余额 */
  getBalance(asset?: string): Promise<number>;
  /** 合约规格（面值/精度/最小开仓） */
  getContractSpec(instId: string): Promise<ContractSpec>;
  setLeverage(instId: string, leverage: number): Promise<void>;
  placeOrder(req: PlaceOrderRequest): Promise<OrderResult>;
  closePosition(req: { instId: string; side: Side; qty: number; leverage: number; clientOrderId: string }): Promise<OrderResult>;
  getPosition(instId: string): Promise<PositionView | null>;
  placeTpSl(req: { instId: string; side: Side; qty: number; tpPrice?: number; slPrice?: number; clientOrderId: string }): Promise<void>;
}

export function orderResultFrom(res: {
  exchange: Exchange; clientOrderId: string; instId: string; side: Side; qty: number;
  price?: number; ok: boolean; exOrderId?: string; failReason?: string; margin?: number;
}): OrderResult {
  return {
    exchange: res.exchange,
    clientOrderId: res.clientOrderId,
    instId: res.instId,
    side: res.side,
    action: 'OPEN' as never, // 由调用方覆盖
    qty: res.qty,
    price: res.price,
    status: res.ok ? 'SUBMITTED' : 'FAILED',
    exOrderId: res.exOrderId,
    failReason: res.ok ? undefined : res.failReason,
    margin: res.margin,
  };
}
