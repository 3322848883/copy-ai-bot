import type { Leader, Position, TraderProfile } from '@copy-ai/core';
import type { CollectorConfig, SignalSourceAdapter } from './types.js';

/**
 * Bybit 采集适配器【骨架，inactive】
 *
 * 接入策略（文档化，待独立解决，不阻塞发布）：
 *   1. Bybit 跟单榜单/持仓无公开 REST 接口，官方私有接口需要登录态：
 *      - GET /v5/copy-trading/... 私有端点 + 登录 cookie
 *   2. 推荐方案：beehive（浏览器指纹/cookie 池）+ 住宅代理，
 *      模拟登录小号后拉取公开跟单页面数据（类似 Gate 模式一）
 *   3. 采集开关 COLLECTOR_BYBIT_ENABLED=false，默认不启动
 */
export class BybitCollectorAdapter implements SignalSourceAdapter {
  readonly exchange = 'BYBIT' as const;
  private reason = 'Bybit 采集为骨架实现：需 bee hive + cookie 池 + 住宅代理独立接入（COLLECTOR_BYBIT_ENABLED=false）';

  constructor(private cfg: CollectorConfig = {}) {}

  async init(): Promise<void> {
    throw new Error(this.reason);
  }
  async fetchLeaders(): Promise<Leader[]> {
    throw new Error(this.reason);
  }
  async fetchPositions(): Promise<Position[]> {
    throw new Error(this.reason);
  }
  async fetchProfile(): Promise<TraderProfile> {
    throw new Error(this.reason);
  }
  subscribe(): void {
    // 预留
  }
  async health(): Promise<{ ok: boolean; latencyMs: number; lastError?: string }> {
    return { ok: false, latencyMs: 0, lastError: this.reason };
  }
}
