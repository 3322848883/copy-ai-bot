import type { ContractSpec, Exchange, OrderResult, Side } from '@copy-ai/core';
import type { ExchangeCredential, ExchangeExecutor, PermissionSnapshot, PlaceOrderRequest, PositionView } from './types.js';
import { hmacSha256, httpJson, qs, toExchangeSymbol } from './sign.js';

/**
 * Bitget 混合合约执行器 V2 API（USDT-FUTURES）
 * 文档：https://bitgetlimited.github.io/apidoc/en/mix/
 */

const BASE = 'https://api.bitget.com';

interface BitgetResp<T> { code: string; msg: string; data?: T[] | T; }

export class BitgetExecutor implements ExchangeExecutor {
  readonly exchange = 'BITGET' as const;

  constructor(private cred: ExchangeCredential) {}

  private headers(method: string, path: string, body = ''): Record<string, string> {
    const timestamp = new Date().toISOString();
    const sign = hmacSha256(this.cred.apiSecret, `${timestamp}${method}${path}${body}`);
    return {
      'ACCESS-KEY': this.cred.apiKey,
      'ACCESS-SIGN': sign,
      'ACCESS-TIMESTAMP': timestamp,
      'ACCESS-PASSPHRASE': this.cred.passphrase ?? '',
      'Content-Type': 'application/json',
    };
  }

  private async req<T>(method: 'GET' | 'POST', path: string, query: Record<string, unknown> = {}, body?: unknown): Promise<{ code: string; msg: string; data: T[] }> {
    const q = qs(query);
    const fullPath = `${path}${q ? `?${q}` : ''}`;
    const { data } = await httpJson<BitgetResp<T>>(`${BASE}${fullPath}`, {
      method, body, headers: this.headers(method, path, body !== undefined ? JSON.stringify(body) : ''),
    });
    if (data.code !== '00000') throw new Error(`Bitget ${data.code}: ${data.msg}`);
    const list = Array.isArray(data.data) ? data.data : data.data ? [data.data] : [];
    return { code: data.code, msg: data.msg, data: list };
  }

  async testConnection(): Promise<{ ok: boolean; error?: string }> {
    try { await this.req('GET', '/api/v2/account/funding-assets', { coin: 'USDT' }); return { ok: true }; }
    catch (e) { return { ok: false, error: String(e) }; }
  }

  async getPermissionSnapshot(): Promise<PermissionSnapshot> {
    const r = await this.req<{ account: { permission: string[] } }>('GET', '/api/v2/account/account');
    const perms = r.data[0]?.account?.permission ?? [];
    const canTrade = perms.includes('trade') || perms.includes('1');
    const canWithdraw = perms.includes('withdraw');
    return { canTrade, canWithdraw, perms };
  }

  async getBalance(): Promise<number> {
    const r = await this.req<{ available: string }>('GET', '/api/v2/account/funding-assets', { coin: 'USDT' });
    const first = r.data[0];
    return parseFloat(first?.available ?? '0') || 0;
  }

  async getContractSpec(instId: string): Promise<ContractSpec> {
    const symbol = toExchangeSymbol('BITGET', instId);
    const r = await this.req<{ symbol: string; sizeMultiplier: string; minTradeNum: string; priceEndStep: string }>(
      'GET', '/api/v2/mix/market/contracts', { productType: 'USDT-FUTURES' },
    );
    const s = r.data.find((c) => c.symbol === symbol);
    if (!s) throw new Error(`Bitget 合约规格缺失: ${symbol}`);
    const step = parseFloat(s.sizeMultiplier) || 1;
    return {
      exchange: 'BITGET', instId,
      faceValueUsdt: 1, // Bitget USDT 本位 1 张 = 1 USDT 名义
      pricePrecision: String(s.priceEndStep).split('.')[1]?.length ?? 1,
      sizePrecision: Math.max(0, String(step).split('.')[1]?.length ?? 0),
      minSize: parseFloat(s.minTradeNum) || step,
      sizeStep: step,
    };
  }

  async setLeverage(instId: string, leverage: number): Promise<void> {
    await this.req('POST', '/api/v2/mix/account/set-leverage', {}, {
      symbol: toExchangeSymbol('BITGET', instId), productType: 'USDT-FUTURES',
      marginCoin: 'USDT', leverage: String(leverage), holdSide: 'all',
    });
  }

  async placeOrder(req: PlaceOrderRequest): Promise<OrderResult> {
    try { await this.setLeverage(req.instId, req.leverage); } catch { /* ignore */ }
    try {
      const r = await this.req<{ orderId: string }>('POST', '/api/v2/mix/order/place-order', {}, {
        symbol: toExchangeSymbol('BITGET', req.instId), productType: 'USDT-FUTURES',
        marginMode: req.marginMode === 'ISOLATED' ? 'isolated' : 'crossed', marginCoin: 'USDT',
        side: req.side === 'LONG' ? 'buy' : 'sell', orderType: req.price ? 'limit' : 'market',
        size: String(req.qty), clientOid: req.clientOrderId.slice(0, 40), leverage: String(req.leverage),
        ...(req.price ? { price: String(req.price) } : {}),
        ...(req.reduceOnly ? { reduceOnly: true } : {}),
      });
      const first = Array.isArray(r.data) ? r.data[0] : r.data;
      return { exchange: 'BITGET', clientOrderId: req.clientOrderId, instId: req.instId, side: req.side, action: req.reduceOnly ? 'CLOSE' : 'OPEN', qty: req.qty, price: req.price, status: 'SUBMITTED', exOrderId: (first as { orderId?: string } | undefined)?.orderId };
    } catch (e) {
      return { exchange: 'BITGET', clientOrderId: req.clientOrderId, instId: req.instId, side: req.side, action: 'OPEN', qty: req.qty, status: 'FAILED', failReason: String(e).slice(0, 200) };
    }
  }

  async closePosition(req: { instId: string; side: Side; qty: number; leverage: number; clientOrderId: string }): Promise<OrderResult> {
    return this.placeOrder({ instId: req.instId, side: req.side, qty: req.qty, leverage: req.leverage, marginMode: 'CROSS', clientOrderId: req.clientOrderId, reduceOnly: true });
  }

  async getPosition(instId: string): Promise<PositionView | null> {
    const r = await this.req<{ holdSide: string; total: string; openPriceAvg: string; markPrice?: string }>('GET', '/api/v2/mix/position/single-position', {
      symbol: toExchangeSymbol('BITGET', instId), productType: 'USDT-FUTURES', marginCoin: 'USDT',
    });
    const p = r.data.find((x) => parseFloat(x.total) !== 0);
    if (!p) return null;
    return { instId, side: p.holdSide === 'short' ? 'SHORT' : 'LONG', size: Math.abs(parseFloat(p.total)), entryPrice: parseFloat(p.openPriceAvg), markPrice: parseFloat(p.markPrice ?? '0') || undefined };
  }

  async placeTpSl(req: { instId: string; side: Side; qty: number; tpPrice?: number; slPrice?: number; clientOrderId: string }): Promise<void> {
    await this.req('POST', '/api/v2/mix/order/place-tpsl-order', {}, {
      symbol: toExchangeSymbol('BITGET', req.instId), productType: 'USDT-FUTURES', marginCoin: 'USDT',
      planType: 'amount', holdSide: req.side === 'LONG' ? 'long' : 'short',
      size: String(req.qty), triggerPrice: String(req.tpPrice ?? req.slPrice ?? 0),
      executePrice: String(req.tpPrice ?? req.slPrice ?? 0), triggerType: 'mark_price',
      ...(req.tpPrice ? { tpslType: 'tp' } : { tpslType: 'sl' }),
    }).catch(() => undefined);
  }
}
