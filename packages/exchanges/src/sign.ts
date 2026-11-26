import crypto from 'node:crypto';
import type { Exchange } from '@copy-ai/core';

/** 统一 instId（BTC_USDT）→ 各所交易对符号 */
export function toExchangeSymbol(exchange: Exchange, instId: string): string {
  const base = instId.replace(/_/g, '');
  switch (exchange) {
    case 'GATE': return instId;                    // BTC_USDT
    case 'OKX': return instId.replace('_', '-') + '-SWAP';
    case 'BYBIT':
    case 'BITGET':
    case 'BINANCE': return base;
  }
}

export function hmacSha256(secret: string, payload: string): string {
  return crypto.createHmac('sha256', secret).update(payload).digest('hex');
}

export function qs(params: Record<string, unknown>): string {
  return Object.entries(params).map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`).join('&');
}

export function sha512Hex(payload: string): string {
  return crypto.createHash('sha512').update(payload).digest('hex');
}

export function base64HmacSha256(secret: string, payload: string): string {
  return crypto.createHmac('sha256', secret).update(payload).digest('base64');
}

/** 通用 JSON 请求（带超时） */
export async function httpJson<T = unknown>(
  url: string,
  opts: { method?: string; body?: unknown; headers?: Record<string, string>; timeoutMs?: number },
): Promise<{ status: number; data: T }> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs ?? 15000);
  try {
    const res = await fetch(url, {
      method: opts.method ?? 'GET',
      headers: { 'Content-Type': 'application/json', ...opts.headers },
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      signal: ctrl.signal,
    });
    const text = await res.text();
    let data: T;
    try { data = JSON.parse(text) as T; } catch { data = text as unknown as T; }
    return { status: res.status, data };
  } finally {
    clearTimeout(timer);
  }
}
