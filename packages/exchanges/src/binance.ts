import type { ContractSpec, Exchange, OrderResult, Side } from '@copy-ai/core';
import type { ExchangeCredential, ExchangeExecutor, PermissionSnapshot, PlaceOrderRequest, PositionView } from './types.js';
import { hmacSha256, httpJson, qs, toExchangeSymbol } from './sign.js';

/**
 * Binance USDT-M 合约执行器（fapi）
 * 文档：https://developers.binance.com/docs/derivatives/usds-margined-futures
 */

const BASE = 'https://fapi.binance.com';

interface BinanceResp<T> { code?: number; msg?: string; data?: T; }

export class BinanceExecutor implements ExchangeExecutor {
  readonly exchange = 'BINANCE' as const;

  constructor(private cred: ExchangeCredential) {}

  private headers(): Record<string, string> {
    return { 'X-MBX-APIKEY': this.cred.apiKey, 'Content-Type': 'application/json' };
  }

  private async req<T>(method: 'GET' | 'POST', path: string, query: Record<string, unknown> = {}, body?: unknown): Promise<T> {
    const ts = Date.now().toString();
    const q = { timestamp: ts, recvWindow: '20000', ...query };
    const qString = qs(q);
    const signedQs = `${qString}&signature=${hmacSha256(this.cred.apiSecret, qString)}`;
    const { data } = await httpJson<BinanceResp<T>>(`${BASE}${path}${method === 'GET' ? `?${signedQs}` : ''}`, {
      method,
      body: method === 'POST' ? signedQs : undefined,
      headers: { ...this.headers(), ...(method === 'POST' ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}) },
    });
    if (data && typeof data === 'object' && 'code' in data && data.code !== undefined && data.code !== 200) {
      throw new Error(`Binance ${data.code}: ${data.msg}`);
    }
    return data as T;
  }

  async testConnection(): Promise<{ ok: boolean; error?: string }> {
    try { await this.req('GET', '/fapi/v2/balance'); return { ok: true }; }
    catch (e) { return { ok: false, error: String(e) }; }
  }

  async getPermissionSnapshot(): Promise<PermissionSnapshot> {
    const r = await this.req<{ permissions: string[] }>('GET', '/fapi/v1/apiTradingStatus');
    const perms = r?.permissions ?? [];
    const canTrade = perms.includes('TRADE');
    const canWithdraw = false; // fapi key 无法提现（提现走 spot key，独立隔离）
    return { canTrade, canWithdraw, perms };
  }

  async getBalance(): Promise<number> {
    const list = await this.req<{ asset: string; availableBalance: string }[]>('GET', '/fapi/v2/balance');
    const usdt = (list ?? []).find((b) => b.asset === 'USDT');
    return parseFloat(usdt?.availableBalance ?? '0') || 0;
  }

  async getContractSpec(instId: string): Promise<ContractSpec> {
    const symbol = toExchangeSymbol('BINANCE', instId);
    const info = await this.req<{ symbols: { symbol: string; filters: { filterType: string; minQty?: string; stepSize?: string; tickSize?: string }[] }[] }>('GET', '/fapi/v1/exchangeInfo');
    const s = info.symbols.find((x) => x.symbol === symbol);
    if (!s) throw new Error(`Binance 合约规格缺失: ${symbol}`);
    const lot = s.filters.find((f) => f.filterType === 'LOT_SIZE');
    const price = s.filters.find((f) => f.filterType === 'PRICE_FILTER');
    const step = parseFloat(lot?.stepSize ?? '1') || 1;
    return {
      exchange: 'BINANCE', instId,
      faceValueUsdt: 1, // Binance USDT-M 1 张 = 1 USDT（BTC 等）；部分币种有 contractSize，此处按 1 处理
      pricePrecision: String(price?.tickSize ?? '0.1').split('.')[1]?.length ?? 1,
      sizePrecision: Math.max(0, String(step).split('.')[1]?.length ?? 0),
      minSize: parseFloat(lot?.minQty ?? '1') || step,
      sizeStep: step,
    };
  }

  async setLeverage(instId: string, leverage: number): Promise<void> {
    await this.req('POST', '/fapi/v1/leverage', { symbol: toExchangeSymbol('BINANCE', instId), leverage: String(leverage) });
  }

  async placeOrder(req: PlaceOrderRequest): Promise<OrderResult> {
    try { await this.setLeverage(req.instId, req.leverage); } catch { /* ignore */ }
    try {
      const r = await this.req<{ orderId: number; price: string }>('POST', '/fapi/v1/order', {
        symbol: toExchangeSymbol('BINANCE', req.instId),
        side: req.side === 'LONG' ? 'BUY' : 'SELL',
        type: req.price ? 'LIMIT' : 'MARKET',
        quantity: String(req.qty),
        newClientOrderId: req.clientOrderId.slice(0, 36),
        ...(req.price ? { price: String(req.price), timeInForce: 'IOC' } : {}),
        ...(req.reduceOnly ? { reduceOnly: 'true' } : {}),
      });
      return { exchange: 'BINANCE', clientOrderId: req.clientOrderId, instId: req.instId, side: req.side, action: req.reduceOnly ? 'CLOSE' : 'OPEN', qty: req.qty, price: req.price ?? (parseFloat(r.price) || undefined), status: 'SUBMITTED', exOrderId: String(r.orderId) };
    } catch (e) {
      return { exchange: 'BINANCE', clientOrderId: req.clientOrderId, instId: req.instId, side: req.side, action: 'OPEN', qty: req.qty, status: 'FAILED', failReason: String(e).slice(0, 200) };
    }
  }

  async closePosition(req: { instId: string; side: Side; qty: number; leverage: number; clientOrderId: string }): Promise<OrderResult> {
    return this.placeOrder({ instId: req.instId, side: req.side, qty: req.qty, leverage: req.leverage, marginMode: 'CROSS', clientOrderId: req.clientOrderId, reduceOnly: true });
  }

  async getPosition(instId: string): Promise<PositionView | null> {
    const r = await this.req<{ symbol: string; positionAmt: string; entryPrice: string; markPrice: string }[]>('GET', '/fapi/v2/positionRisk', { symbol: toExchangeSymbol('BINANCE', instId) });
    const p = r?.[0];
    if (!p || parseFloat(p.positionAmt) === 0) return null;
    return { instId, side: parseFloat(p.positionAmt) > 0 ? 'LONG' : 'SHORT', size: Math.abs(parseFloat(p.positionAmt)), entryPrice: parseFloat(p.entryPrice), markPrice: parseFloat(p.markPrice) || undefined };
  }

  async placeTpSl(req: { instId: string; side: Side; qty: number; tpPrice?: number; slPrice?: number; clientOrderId: string }): Promise<void> {
    await this.req('POST', '/fapi/v1/order', {
      symbol: toExchangeSymbol('BINANCE', req.instId),
      side: req.side === 'LONG' ? 'SELL' : 'BUY',
      type: 'TAKE_PROFIT_MARKET', quantity: String(req.qty),
      stopPrice: String(req.tpPrice ?? req.slPrice ?? 0),
      newClientOrderId: req.clientOrderId.slice(0, 36),
      workingType: 'MARK_PRICE',
    }).catch(() => undefined);
  }
}
