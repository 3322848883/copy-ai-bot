import { describe, expect, it } from 'vitest';
import { sanitizeLeaderMetrics, EQUITY_STALE_MS } from '../packages/core/src/staleness.js';
import type { Leader } from '../packages/core/src/types.js';

const fresh = (msAgo = 0): number => Date.now() - msAgo;

describe('sanitizeLeaderMetrics（equityStale + 字段缺失语义）', () => {
  const metrics: Leader = {
    leaderId: 'l1',
    nickname: '熬鹰资本',
    marginBalance: 500.29,
    effectiveLeverage: 2.5,
    roi: 0.35,
  };

  it('新鲜数据：字段保留，equityStale=false', () => {
    const { metrics: m, equityStale } = sanitizeLeaderMetrics(metrics, fresh(1000));
    expect(equityStale).toBe(false);
    expect(m?.marginBalance).toBe(500.29);
    expect(m?.effectiveLeverage).toBe(2.5);
  });

  it('过期数据：省略 marginBalance/effectiveLeverage，保留非时效字段，equityStale=true', () => {
    const { metrics: m, equityStale } = sanitizeLeaderMetrics(metrics, fresh(EQUITY_STALE_MS + 1000));
    expect(equityStale).toBe(true);
    expect(m?.marginBalance).toBeUndefined();
    expect(m?.effectiveLeverage).toBeUndefined();
    expect(m?.roi).toBe(0.35);
    expect(m?.leaderId).toBe('l1');
  });

  it('fetchedAt 未知：视为过期（宁缺勿错）', () => {
    const { metrics: m, equityStale } = sanitizeLeaderMetrics(metrics, null);
    expect(equityStale).toBe(true);
    expect(m?.marginBalance).toBeUndefined();
  });

  it('null 画像：原样透传，equityStale=false', () => {
    const { metrics: m, equityStale } = sanitizeLeaderMetrics(null, null);
    expect(m).toBeNull();
    expect(equityStale).toBe(false);
  });

  it('新鲜但缺 fetchedAt：补写 fetchedAt 便于前端排序', () => {
    const at = fresh(500);
    const { metrics: m, equityStale } = sanitizeLeaderMetrics(metrics, at);
    expect(equityStale).toBe(false);
    expect(m?.fetchedAt).toBe(new Date(at).toISOString());
  });
});
