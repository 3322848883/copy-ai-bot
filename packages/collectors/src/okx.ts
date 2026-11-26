import type { Leader, Position, TraderProfile } from '@copy-ai/core';
import type { CollectorConfig, SignalSourceAdapter } from './types.js';
import { extractList, normalizeSymbol, toFloat } from './normalize.js';

/**
 * OKX 跟单公开 API 适配器（实测可用：榜单 / 实时持仓 / 周收益）
 * 端点：/api/v5/copytrading/public-lead-traders、public-current-subpositions、public-weekly-pnl
 */

const BASE = 'https://www.okx.com/api/v5/copytrading';

interface OkxResp<T> {
  code: string;
  msg: string;
  data?: T[];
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
    const body = (await res.json()) as OkxResp<T>;
    if (body.code !== '0') return [];
    return body.data ?? [];
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

export class OkxCollectorAdapter implements SignalSourceAdapter {
  readonly exchange = 'OKX' as const;
  private lastError?: string;

  constructor(private cfg: CollectorConfig = {}) {}

  async init(): Promise<void> {
    // 公开 API 无需初始化
  }

  async fetchLeaders(limit = 50): Promise<Leader[]> {
    const rows = await get<Record<string, unknown>>('/public-lead-traders', {
      stateType: 1,
      sortType: 1,
      page: 1,
      limit: Math.min(limit, 100),
    });
    this.lastError = rows.length ? undefined : 'OKX 榜单为空或接口不可用';
    return rows.map((r) => ({
      leaderId: String(r.uniqueCode ?? r.nickName ?? ''),
      nickname: String(r.nickName ?? ''),
      roi: toFloat(r.pnlRatio ?? r.roi),
      pnl: toFloat(r.pnl),
      winRate: toFloat(r.winRatio ?? r.winRate),
      followers: Math.round(toFloat(r.followerCount ?? r.copyCount)),
      aum: toFloat(r.assets ?? r.aum),
      sharpe: toFloat(r.sharpRatio ?? r.sharpe),
      maxDrawdown: toFloat(r.maxDrawDown ?? r.maxDrawdown),
      tierLevel: String(r.tier ?? ''),
      tradingTags: String(r.tags ?? ''),
      raw: r,
    })).slice(0, limit);
  }

  async fetchPositions(leaderId: string): Promise<Position[]> {
    const rows = await get<Record<string, unknown>>('/public-current-subpositions', { uniqueCode: leaderId });
    return rows.map((p) => {
      const rawInst = String(p.instId ?? '');
      // OKX 隐藏部分持仓 instId（信号源 visibility=hidden）
      const visible = !rawInst.includes('***');
      return {
        symbol: visible ? normalizeSymbol(rawInst) : 'HIDDEN',
        side: String(p.posSide ?? 'long').toUpperCase() === 'SHORT' ? 'SHORT' : 'LONG',
        size: toFloat(p.pos),
        entryPrice: toFloat(p.avgPx),
        leverage: Math.round(toFloat(p.lever, 1)),
        markPrice: toFloat(p.markPx),
        margin: toFloat(p.margin),
        pnl: toFloat(p.upl),
        raw: p,
      };
    });
  }

  async fetchProfile(leaderId: string): Promise<TraderProfile> {
    const [weeks, leaders] = await Promise.all([
      get<Record<string, unknown>>('/public-weekly-pnl', { uniqueCode: leaderId }),
      get<Record<string, unknown>>('/public-lead-traders', { stateType: 1, sortType: 1, page: 1, limit: 100 }),
    ]);
    const leader = leaders.find((l) => String(l.uniqueCode) === leaderId);
    const pnlSeries = weeks
      .slice()
      .sort((a, b) => String(a.begin).localeCompare(String(b.begin)))
      .map((w) => ({ date: String(w.begin ?? ''), pnl: toFloat(w.pnl) }));
    return {
      sourceId: leaderId,
      date: new Date().toISOString().slice(0, 10),
      pnl: toFloat(leader?.pnl ?? 0),
      winRate: toFloat(leader?.winRatio ?? 0) / 100,
      maxDrawdown: toFloat(leader?.maxDrawDown ?? 0) / 100,
      aum: toFloat(leader?.assets ?? 0),
      sharpe: toFloat(leader?.sharpRatio ?? 0),
      pnlSeries,
      snapshotJson: { weekly: weeks },
    };
  }

  subscribe(): void {
    // 预留：模式 B（OKX WebSocket 公共频道后续接入）
  }

  async health(): Promise<{ ok: boolean; latencyMs: number; lastError?: string }> {
    const started = Date.now();
    const rows = await get<Record<string, unknown>>('/public-lead-traders', { stateType: 1, sortType: 1, page: 1, limit: 1 });
    const ok = rows.length > 0;
    this.lastError = ok ? undefined : this.lastError ?? 'OKX 接口不可用';
    return { ok, latencyMs: Date.now() - started, lastError: this.lastError };
  }
}
