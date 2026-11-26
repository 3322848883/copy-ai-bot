import type { ContractSpec, Exchange, OrderResult, Side } from '@copy-ai/core';
import type { ExchangeCredential, ExchangeExecutor, PermissionSnapshot, PlaceOrderRequest, PositionView } from './types.js';
import { hmacSha256, httpJson, qs, toExchangeSymbol } from './sign.js';

/**
 * Bybit V5 统一交易账户执行器（线性永续）
 * 文档：https://bybit-exchange.github.io/docs/v5/intro
 */

const BASE = 'https://api.bybit.com';

interface BybitResp<T> { retCode: number; retMsg: string; result?: T; }

export class BybitExecutor implements ExchangeExecutor {
  readonly exchange = 'BYBIT' as const;

  constructor(private cred: ExchangeCredential) {}

  private headers(method: string, path: string, query: string, body = ''): Record<string, string> {
    const timestamp = Date.now().toString();
    const recvWindow = '20000';
    const payload = `${timestamp}${this.cred.apiKey}${recvWindow}${query}${body}`;
    return {
      'X-BAPI-API-KEY': this.cred.apiKey,
      'X-BAPI-TIMESTAMP': timestamp,
      'X-BAPI-RECV-WINDOW': recvWindow,
      'X-BAPI-SIGN': hmacSha256(this.cred.apiSecret, payload),
      'Content-Type': 'application/json',
    };
  }

  private async req<T>(method: 'GET' | 'POST', path: string, query: Record<string, unknown> = {}, body?: unknown): Promise<BybitResp<T>> {
    const q = qs(query);
    const { data } = await httpJson<BybitResp<T>>(`${BASE}${path}${q ? `?${q}` : ''}`, {
      method, body, headers: this.headers(method, path, q, body !== undefined ? JSON.stringify(body) : ''),
    });
    if (data.retCode !== 0) throw new Error(`Bybit ${data.retCode}: ${data.retMsg}`);
    return data;
  }

  async testConnection(): Promise<{ ok: boolean; error?: string }> {
    try { await this.req('GET', '/v5/account/wallet-balance', { accountType: 'UNIFIED' }); return { ok: true }; }
    catch (e) { return { ok: false, error: String(e) }; }
  }

  async getPermissionSnapshot(): Promise<PermissionSnapshot> {
    const r = await this.req<{ permissions?: { spot?: string[]; contractTrade?: string[] } }>('GET', '/v5/user/query-api');
    const perms = [
      ...(r.result?.permissions?.spot ?? []),
      ...(r.result?.permissions?.contractTrade ?? []),
    ];
    const canTrade = perms.some((p) => /Trade|Order|Position/i.test(p));
    const canWithdraw = perms.some((p) => /Withdraw/i.test(p));
    return { canTrade, canWithdraw, perms };
  }

  async getBalance(): Promise<number> {
    const r = await this.req<{ list?: { coin?: { coin: string; walletBalance: string }[] }[] }>('GET', '/v5/account/wallet-balance', { accountType: 'UNIFIED' });
    const coin = r.result?.list?.[0]?.coin?.find((c) => c.coin === 'USDT');
    return parseFloat(coin?.walletBalance ?? '0') || 0;
  }

  async getContractSpec(instId: string): Promise<ContractSpec> {
    const symbol = toExchangeSymbol('BYBIT', instId);
    const r = await this.req<{ list?: { lotSizeFilter: { minOrderQty: string; qtyStep: string }; priceFilter: { tickSize: string }; contractValue?: string }[] }>(
      'GET', '/v5/market/instruments-info', { category: 'linear', symbol },
    );
    const s = r.result?.list?.[0];
    if (!s) throw new Error(`Bybit 合约规格缺失: ${symbol}`);
    const step = parseFloat(s.lotSizeFilter.qtyStep) || 1;
    return {
      exchange: 'BYBIT', instId,
      faceValueUsdt: parseFloat(s.contractValue ?? '1') || 1,
      pricePrecision: String(s.priceFilter.tickSize).split('.')[1]?.length ?? 1,
      sizePrecision: Math.max(0, String(step).split('.')[1]?.length ?? 0),
      minSize: parseFloat(s.lotSizeFilter.minOrderQty) || step,
      sizeStep: step,
    };
  }

  async setLeverage(instId: string, leverage: number): Promise<void> {
    await this.req('POST', '/v5/position/set-leverage', {}, {
      category: 'linear', symbol: toExchangeSymbol('BYBIT', instId), buyLeverage: String(leverage), sellLeverage: String(leverage),
    });
  }

  async placeOrder(req: PlaceOrderRequest): Promise<OrderResult> {
    try {
      await this.setLeverage(req.instId, req.leverage);
    } catch { /* ignore */ }
    try {
      const r = await this.req<{ orderId: string }>('POST', '/v5/order/create', {}, {
        category: 'linear', symbol: toExchangeSymbol('BYBIT', req.instId),
        side: req.side === 'LONG' ? 'Buy' : 'Sell', orderType: req.price ? 'Limit' : 'Market',
        qty: String(req.qty), orderLinkId: req.clientOrderId.slice(0, 36),
        positionIdx: 0, isLeverage: 0, ...(req.price ? { price: String(req.price) } : {}),
        ...(req.reduceOnly ? { reduceOnly: true } : {}),
      });
      return { exchange: 'BYBIT', clientOrderId: req.clientOrderId, instId: req.instId, side: req.side, action: req.reduceOnly ? 'CLOSE' : 'OPEN', qty: req.qty, price: req.price, status: 'SUBMITTED', exOrderId: r.result?.orderId };
    } catch (e) {
      return { exchange: 'BYBIT', clientOrderId: req.clientOrderId, instId: req.instId, side: req.side, action: 'OPEN', qty: req.qty, status: 'FAILED', failReason: String(e).slice(0, 200) };
    }
  }

  async closePosition(req: { instId: string; side: Side; qty: number; leverage: number; clientOrderId: string }): Promise<OrderResult> {
    return this.placeOrder({ instId: req.instId, side: req.side, qty: req.qty, leverage: req.leverage, marginMode: 'CROSS', clientOrderId: req.clientOrderId, reduceOnly: true });
  }

  async getPosition(instId: string): Promise<PositionView | null> {
    const r = await this.req<{ list?: { side: string; size: string; avgPrice: string; markPrice?: string }[] }>('GET', '/v5/position/list', { category: 'linear', symbol: toExchangeSymbol('BYBIT', instId) });
    const p = r.result?.list?.[0];
    if (!p || parseFloat(p.size) === 0) return null;
    return { instId, side: p.side === 'Sell' ? 'SHORT' : 'LONG', size: Math.abs(parseFloat(p.size)), entryPrice: parseFloat(p.avgPrice), markPrice: parseFloat(p.markPrice ?? '0') || undefined };
  }

  async placeTpSl(req: { instId: string; side: Side; qty: number; tpPrice?: number; slPrice?: number; clientOrderId: string }): Promise<void> {
    await this.req('POST', '/v5/order/create', {}, {
      category: 'linear', symbol: toExchangeSymbol('BYBIT', req.instId),
      side: req.side === 'LONG' ? 'Sell' : 'Buy', orderType: 'Market', qty: String(req.qty),
      positionIdx: 0, isLeverage: 0,
      ...(req.tpPrice ? { takeProfit: String(req.tpPrice) } : {}),
      ...(req.slPrice ? { stopLoss: String(req.slPrice) } : {}),
      orderLinkId: req.clientOrderId.slice(0, 36),
    }).catch(() => undefined);
  }
}
