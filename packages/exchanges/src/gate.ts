import type { ContractSpec, Exchange, OrderResult, Side } from '@copy-ai/core';
import type { ExchangeCredential, ExchangeExecutor, PermissionSnapshot, PlaceOrderRequest, PositionView } from './types.js';
import { httpJson, qs, sha512Hex, toExchangeSymbol } from './sign.js';

/**
 * Gate 合约（USDT 本位永续）执行器 v4 API
 * 文档：https://www.gate.io/docs/developers/apiv4/
 */

const BASE = 'https://api.gateio.ws/api/v4';

export class GateExecutor implements ExchangeExecutor {
  readonly exchange = 'GATE' as const;

  constructor(private cred: ExchangeCredential) {}

  private headers(queryString = '', body = ''): Record<string, string> {
    const timestamp = String(Math.floor(Date.now() / 1000));
    const sign = sha512Hex(`${timestamp}\n${queryString}\n${body}`);
    return {
      KEY: this.cred.apiKey,
      Timestamp: timestamp,
      SIGN: sign,
      'Content-Type': 'application/json',
    };
  }

  private async get<T>(path: string, query: Record<string, unknown> = {}): Promise<T> {
    const q = qs(query);
    const { data } = await httpJson<T>(`${BASE}${path}${q ? `?${q}` : ''}`, { headers: this.headers(q) });
    return data;
  }

  private async post<T>(path: string, body: unknown): Promise<T> {
    const { data } = await httpJson<T>(`${BASE}${path}`, {
      method: 'POST',
      body,
      headers: this.headers('', JSON.stringify(body)),
    });
    return data;
  }

  async testConnection(): Promise<{ ok: boolean; error?: string }> {
    try {
      await this.get('/futures/usdt/accounts');
      return { ok: true };
    } catch (e) {
      return { ok: false, error: String(e) };
    }
  }

  async getPermissionSnapshot(): Promise<PermissionSnapshot> {
    const accounts = await this.get<{ total: string }[]>('/futures/usdt/accounts');
    if (!Array.isArray(accounts)) {
      return { canTrade: false, canWithdraw: false, perms: [] };
    }
    // Gate 合约 API Key 无法通过该接口读提现权限；提现权限需在官网核验（无 withdraw 相关接口即视为无提现能力）
    return { canTrade: true, canWithdraw: false, perms: ['futures-trade'] };
  }

  async getBalance(): Promise<number> {
    const accounts = await this.get<{ available: string }[]>('/futures/usdt/accounts');
    return parseFloat(accounts?.[0]?.available ?? '0') || 0;
  }

  async getContractSpec(instId: string): Promise<ContractSpec> {
    const contract = toExchangeSymbol('GATE', instId);
    const c = await this.get<{
      order_size_min: string; order_price_round: string; order_size_round: string;
      quanto_multiplier?: string; mark_price?: string;
    }>(`/futures/usdt/contracts/${contract}`);
    const faceValue = parseFloat(c.quanto_multiplier ?? '1') || 1;
    return {
      exchange: 'GATE',
      instId,
      faceValueUsdt: faceValue,
      pricePrecision: String(c.order_price_round ?? '0.1').split('.')[1]?.length ?? 1,
      sizePrecision: String(c.order_size_round ?? '1').split('.')[1]?.length ?? 0,
      minSize: parseFloat(c.order_size_min ?? '1') || 1,
      sizeStep: parseFloat(c.order_size_round ?? '1') || 1,
      quantoMultiplier: faceValue,
    };
  }

  async setLeverage(instId: string, leverage: number): Promise<void> {
    await this.post(`/futures/usdt/positions/${toExchangeSymbol('GATE', instId)}/leverage`, { leverage: String(leverage) });
  }

  private async place(instId: string, side: Side, qty: number, opts: { clientOrderId: string; leverage: number; reduceOnly?: boolean }): Promise<OrderResult> {
    const signedSize = side === 'LONG' ? qty : -qty;
    try {
      await this.setLeverage(instId, opts.leverage);
    } catch { /* 杠杆设置失败不阻断市价单（部分场景已设置过） */ }
    try {
      const body: Record<string, unknown> = {
        contract: toExchangeSymbol('GATE', instId),
        size: signedSize,
        tif: 'ioc',
        client_id: opts.clientOrderId.slice(0, 64),
      };
      if (opts.reduceOnly) body['reduce_only'] = true;
      const order = await this.post<{ id: string; status: string; price: string; size: string }>('/futures/usdt/orders', body);
      const ok = order.status === 'finished' || order.status === 'open' || order.status === 'closed';
      return {
        exchange: 'GATE', clientOrderId: opts.clientOrderId, instId, side,
        action: opts.reduceOnly ? 'CLOSE' : 'OPEN', qty, price: parseFloat(order.price) || undefined,
        status: ok ? 'SUBMITTED' : 'FAILED', exOrderId: String(order.id),
      };
    } catch (e) {
      return { exchange: 'GATE', clientOrderId: opts.clientOrderId, instId, side, action: 'OPEN', qty, status: 'FAILED', failReason: String(e).slice(0, 200) };
    }
  }

  async placeOrder(req: PlaceOrderRequest): Promise<OrderResult> {
    return this.place(req.instId, req.side, req.qty, { clientOrderId: req.clientOrderId, leverage: req.leverage, reduceOnly: req.reduceOnly });
  }

  async closePosition(req: { instId: string; side: Side; qty: number; leverage: number; clientOrderId: string }): Promise<OrderResult> {
    return this.place(req.instId, req.side, req.qty, { clientOrderId: req.clientOrderId, leverage: req.leverage, reduceOnly: true });
  }

  async getPosition(instId: string): Promise<PositionView | null> {
    try {
      const p = await this.get<{ size: string; entry_price: string; mark_price?: string; leverage?: string }>(
        `/futures/usdt/positions/${toExchangeSymbol('GATE', instId)}`,
      );
      const size = parseFloat(p.size ?? '0') || 0;
      if (size === 0) return null;
      return { instId, side: size > 0 ? 'LONG' : 'SHORT', size: Math.abs(size), entryPrice: parseFloat(p.entry_price ?? '0'), markPrice: parseFloat(p.mark_price ?? '0') || undefined };
    } catch {
      return null;
    }
  }

  async placeTpSl(req: { instId: string; side: Side; qty: number; tpPrice?: number; slPrice?: number; clientOrderId: string }): Promise<void> {
    const contract = toExchangeSymbol('GATE', req.instId);
    const offset = req.side === 'LONG' ? -1 : 1;
    if (req.tpPrice) {
      await this.post('/futures/usdt/price_orders', {
        contract, initial: Math.abs(req.tpPrice), trigger: { price: String(req.tpPrice), rule: offset > 0 ? 2 : 1 },
        size: offset * req.qty, price_type: 0, tif: 'ioc',
      }).catch(() => undefined);
    }
    if (req.slPrice) {
      await this.post('/futures/usdt/price_orders', {
        contract, initial: Math.abs(req.slPrice), trigger: { price: String(req.slPrice), rule: offset > 0 ? 1 : 2 },
        size: offset * req.qty, price_type: 0, tif: 'ioc',
      }).catch(() => undefined);
    }
  }
}
