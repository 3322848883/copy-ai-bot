import type { ContractSpec, Exchange, OrderResult, Side } from '@copy-ai/core';
import type { ExchangeCredential, ExchangeExecutor, PermissionSnapshot, PlaceOrderRequest, PositionView } from './types.js';
import { base64HmacSha256, httpJson, qs, toExchangeSymbol } from './sign.js';

/**
 * OKX 统一账户执行器 v5 API（USDT 本位永续）
 * 文档：https://www.okx.com/docs-v5/
 */

const BASE = 'https://www.okx.com/api/v5';

interface OkxResp<T> { code: string; msg: string; data?: T[]; }

export class OkxExecutor implements ExchangeExecutor {
  readonly exchange = 'OKX' as const;

  constructor(private cred: ExchangeCredential) {}

  private headers(method: string, path: string, body = ''): Record<string, string> {
    const timestamp = new Date().toISOString();
    const sign = base64HmacSha256(this.cred.apiSecret, `${timestamp}${method}${path}${body}`);
    return {
      'OK-ACCESS-KEY': this.cred.apiKey,
      'OK-ACCESS-SIGN': sign,
      'OK-ACCESS-TIMESTAMP': timestamp,
      'OK-ACCESS-PASSPHRASE': this.cred.passphrase ?? '',
      'Content-Type': 'application/json',
    };
  }

  private async req<T>(method: 'GET' | 'POST', path: string, query: Record<string, unknown> = {}, body?: unknown): Promise<OkxResp<T>> {
    const q = qs(query);
    const fullPath = `${path}${q ? `?${q}` : ''}`;
    const { data } = await httpJson<OkxResp<T>>(`${BASE}${fullPath}`, {
      method, body, headers: this.headers(method, path, body !== undefined ? JSON.stringify(body) : ''),
    });
    if (data.code !== '0') throw new Error(`OKX ${data.code}: ${data.msg}`);
    return data;
  }

  async testConnection(): Promise<{ ok: boolean; error?: string }> {
    try {
      await this.req('GET', '/api/v5/account/balance');
      return { ok: true };
    } catch (e) {
      return { ok: false, error: String(e) };
    }
  }

  async getPermissionSnapshot(): Promise<PermissionSnapshot> {
    const cfg = await this.req<{ perm: string[] }>('GET', '/api/v5/account/config');
    const perms = cfg.data?.[0]?.perm ?? [];
    const canTrade = perms.includes('trade') || perms.includes('spot_trade') || perms.includes('futures_trade');
    const canWithdraw = perms.includes('withdraw');
    return { canTrade, canWithdraw, perms };
  }

  async getBalance(): Promise<number> {
    const bal = await this.req<{ details: { ccy: string; availBal: string; eq: string }[] }>('GET', '/api/v5/account/balance');
    const usdt = bal.data?.[0]?.details?.find((d) => d.ccy === 'USDT');
    return parseFloat(usdt?.availBal ?? usdt?.eq ?? '0') || 0;
  }

  async getContractSpec(instId: string): Promise<ContractSpec> {
    const inst = toExchangeSymbol('OKX', instId);
    const res = await this.req<{ ctVal: string; lotSz: string; minSz: string; tickSz: string }>(
      'GET', '/api/v5/public/instruments', { instType: 'SWAP', instId: inst },
    );
    const r = res.data?.[0];
    if (!r) throw new Error(`OKX 合约规格缺失: ${inst}`);
    return {
      exchange: 'OKX', instId,
      faceValueUsdt: parseFloat(r.ctVal) || 1,
      pricePrecision: String(r.tickSz).split('.')[1]?.length ?? 1,
      sizePrecision: String(r.lotSz).split('.')[1]?.length ?? 0,
      minSize: parseFloat(r.minSz) || 1,
      sizeStep: parseFloat(r.lotSz) || 1,
    };
  }

  async setLeverage(instId: string, leverage: number): Promise<void> {
    await this.req('POST', '/api/v5/account/set-leverage', {}, {
      instId: toExchangeSymbol('OKX', instId), lever: String(leverage), mgnMode: 'cross',
    });
  }

  async placeOrder(req: PlaceOrderRequest): Promise<OrderResult> {
    const body = {
      instId: toExchangeSymbol('OKX', req.instId),
      tdMode: req.marginMode === 'ISOLATED' ? 'isolated' : 'cross',
      side: req.side === 'LONG' ? 'buy' : 'sell',
      ordType: req.price ? 'limit' : 'market',
      sz: String(req.qty),
      ...(req.price ? { px: String(req.price) } : {}),
      clOrdId: req.clientOrderId.slice(0, 32),
      ...(req.reduceOnly ? { reduceOnly: true } : {}),
    };
    try {
      const res = await this.req<{ ordId: string; sCode: string; sMsg: string }>('POST', '/api/v5/trade/order', {}, body);
      const ord = res.data?.[0];
      const ok = ord?.sCode === '0';
      return {
        exchange: 'OKX', clientOrderId: req.clientOrderId, instId: req.instId, side: req.side,
        action: req.reduceOnly ? 'CLOSE' : 'OPEN', qty: req.qty, price: req.price,
        status: ok ? 'SUBMITTED' : 'FAILED', exOrderId: ord?.ordId, failReason: ok ? undefined : ord?.sMsg,
      };
    } catch (e) {
      return { exchange: 'OKX', clientOrderId: req.clientOrderId, instId: req.instId, side: req.side, action: 'OPEN', qty: req.qty, status: 'FAILED', failReason: String(e).slice(0, 200) };
    }
  }

  async closePosition(req: { instId: string; side: Side; qty: number; leverage: number; clientOrderId: string }): Promise<OrderResult> {
    return this.placeOrder({ instId: req.instId, side: req.side, qty: req.qty, leverage: req.leverage, marginMode: 'CROSS', clientOrderId: req.clientOrderId, reduceOnly: true });
  }

  async getPosition(instId: string): Promise<PositionView | null> {
    const res = await this.req<{ pos: string; posSide: string; avgPx: string; markPx?: string }>(
      'GET', '/api/v5/account/positions', { instId: toExchangeSymbol('OKX', instId) },
    );
    const p = res.data?.[0];
    if (!p || parseFloat(p.pos) === 0) return null;
    const side = p.posSide === 'short' ? 'SHORT' : 'LONG';
    return { instId, side, size: Math.abs(parseFloat(p.pos)), entryPrice: parseFloat(p.avgPx), markPrice: parseFloat(p.markPx ?? '0') || undefined };
  }

  async placeTpSl(req: { instId: string; side: Side; qty: number; tpPrice?: number; slPrice?: number; clientOrderId: string }): Promise<void> {
    const algo = [] as unknown[];
    const base = {
      instId: toExchangeSymbol('OKX', req.instId),
      tdMode: 'cross', side: req.side === 'LONG' ? 'sell' : 'buy', sz: String(req.qty),
      ordType: 'conditional', clOrdId: req.clientOrderId.slice(0, 32),
    };
    if (req.tpPrice) algo.push({ ...base, tpTriggerPx: String(req.tpPrice), tpOrdPx: '-1' });
    if (req.slPrice) algo.push({ ...base, slTriggerPx: String(req.slPrice), slOrdPx: '-1' });
    for (const a of algo) {
      await this.req('POST', '/api/v5/trade/order-algo', {}, a).catch(() => undefined);
    }
  }
}
