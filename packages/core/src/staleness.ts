import type { Leader } from './types.js';

/**
 * 画像数据过期阈值（默认 10 分钟）。
 * 超过该时长未刷新的画像，服务端下发时必须省略时效性敏感字段而非塞旧值。
 */
export const EQUITY_STALE_MS = 10 * 60 * 1000;

/** 画像过期后必须省略的字段（时效性敏感，旧值会误导风控与展示） */
const STALE_OMIT_FIELDS = ['marginBalance', 'effectiveLeverage'] as const;

/**
 * 字段缺失语义（911quant 借鉴 ④）：
 * 画像数据超过 staleMs 未更新时，省略 marginBalance/effectiveLeverage 等字段
 * 而非下发旧值，并置 equityStale=true，让前端按"数据过期"渲染。
 *
 * @param metrics  原始画像（可为 null）
 * @param fetchedAtMs 画像抓取时间（毫秒）；未知时视为过期（宁缺勿错）
 * @param nowMs     当前时间（毫秒）
 */
export function sanitizeLeaderMetrics(
  metrics: Leader | null,
  fetchedAtMs: number | null | undefined,
  nowMs: number = Date.now(),
  staleMs: number = EQUITY_STALE_MS,
): { metrics: Leader | null; equityStale: boolean } {
  if (!metrics) return { metrics: null, equityStale: false };
  const stale = typeof fetchedAtMs !== 'number' || nowMs - fetchedAtMs > staleMs;
  if (!stale) {
    return {
      metrics: metrics.fetchedAt ? metrics : { ...metrics, fetchedAt: new Date(fetchedAtMs as number).toISOString() },
      equityStale: false,
    };
  }
  const cleaned: Leader = { ...metrics };
  for (const f of STALE_OMIT_FIELDS) delete cleaned[f];
  return { metrics: cleaned, equityStale: true };
}
