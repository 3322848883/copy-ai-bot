import type { Leader, Position, TraderProfile } from '@copy-ai/core';
import type { CollectorConfig, SignalSourceAdapter } from './types.js';
import { extractList, normalizeSymbol, toFloat } from './normalize.js';

/**
 * Bitget 跟单公开 API v2 适配器
 * 端点：/api/v2/copytrading/public/leader-list、current-position、leader-total-profit
 */

const BASE = 'https://api.bitget.com/api/v2/copytrading/public';

interface BitgetResp<T> {
  code: string;
  msg: string;
  data?: T[] | T;
}

async function get<T>(path: string, params: Record<string, unknown>): Promise<T[]> {
  const u = new URL(BASE + path);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, String(v));
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 15000);
  try {
    const res = await fetch(u.toString(), {
      signal: ctrl.signal,
      headers: { Accept: 'application/json' },
    });
    if (!res.ok) return [];
    const body = (await res.json()) as BitgetResp<T>;
    if (body.code !== '00000') return [];
    if (Array.isArray(body.data)) return body.data;
    return body.data ? [body.data] : [];
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

export class BitgetCollectorAdapter implements SignalSourceAdapter {
  readonly exchange = 'BITGET' as const;
  private lastError?: string;

  constructor(private cfg: CollectorConfig = {}) {}

  async init(): Promise<void> {
    // 公开 API 无需初始化
  }

  async fetchLeaders(limit = 50): Promise<Leader[]> {
    const rows = await get<Record<string, unknown>>('/leader-list', {
      bizType: 'perpetual',
      pageNo: 1,
      pageSize: Math.min(limit, 100),
    });
    this.lastError = rows.length ? undefined : 'Bitget 榜单为空或接口不可用';
    return rows.map((r) => ({
      leaderId: String(r.leaderId ?? r.uid ?? ''),
      nickname: String(r.nickName ?? r.leaderName ?? ''),
      roi: toFloat(r.roi ?? r.returnRate),
      pnl: toFloat(r.pnl ?? r.totalProfit),
      winRate: toFloat(r.winRate ?? r.winRatio),
      followers: Math.round(toFloat(r.followerCount ?? r.copyNum)),
      aum: toFloat(r.aum ?? r.totalAssets),
      sharpe: toFloat(r.sharpe ?? r.sharpRatio),
      maxDrawdown: toFloat(r.maxDrawdown ?? r.maxDrawDown),
      tierLevel: String(r.tier ?? ''),
      tradingTags: String(r.tags ?? ''),
      raw: r,
    })).slice(0, limit);
  }

  async fetchPositions(leaderId: string): Promise<Position[]> {
    const rows = await get<Record<string, unknown>>('/current-position', {
      leaderId,
      bizType: 'perpetual',
    });
    return rows.map((p) => ({
      symbol: normalizeSymbol(String(p.symbol ?? p.instId ?? '')),
      side: String(p.positionSide ?? p.side ?? 'long').toUpperCase() === 'SHORT' ? 'SHORT' : 'LONG',
      size: toFloat(p.totalPos ?? p.positionSize ?? p.size),
      entryPrice: toFloat(p.openPrice ?? p.avgPrice ?? p.entryPrice),
      leverage: Math.round(toFloat(p.leverage ?? p.lever, 1)),
      markPrice: toFloat(p.markPrice),
      margin: toFloat(p.positionMargin ?? p.margin),
      pnl: toFloat(p.unrealizedProfit ?? p.upl),
      raw: p,
    }));
  }

  async fetchProfile(leaderId: string): Promise<TraderProfile> {
    const [total, history] = await Promise.all([
      get<Record<string, unknown>>('/leader-total-profit', { leaderId, bizType: 'perpetual' }),
      get<Record<string, unknown>>('/leader-history-profit', { leaderId, bizType: 'perpetual', pageNo: 1, pageSize: 30 }),
    ]);
    const t = total[0] ?? {};
    return {
      sourceId: leaderId,
      date: new Date().toISOString().slice(0, 10),
      pnl: toFloat(t.totalProfit ?? 0),
      winRate: toFloat(t.winRate ?? 0) / 100,
      maxDrawdown: toFloat(t.maxDrawdown ?? 0) / 100,
      aum: toFloat(t.aum ?? 0),
      sharpe: toFloat(t.sharpe ?? 0),
      pnlSeries: history.map((h) => ({ date: String(h.date ?? ''), pnl: toFloat(h.profit ?? h.pnl) })),
      snapshotJson: { total: t, history },
    };
  }

  subscribe(): void {
    // 预留：模式 B
  }

  async health(): Promise<{ ok: boolean; latencyMs: number; lastError?: string }> {
    const started = Date.now();
    const rows = await get<Record<string, unknown>>('/leader-list', { bizType: 'perpetual', pageNo: 1, pageSize: 1 });
    const ok = rows.length > 0;
    this.lastError = ok ? undefined : this.lastError ?? 'Bitget 接口不可用';
    return { ok, latencyMs: Date.now() - started, lastError: this.lastError };
  }
}
