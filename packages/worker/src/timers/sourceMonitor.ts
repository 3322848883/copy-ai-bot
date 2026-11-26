import type { AppConfig, Exchange } from '@copy-ai/core';
import type { DB } from '@copy-ai/db';
import { createCollector } from '@copy-ai/collectors';
import { createAlert, hasUnresolvedAlert } from '../services/alerts.js';

const ENABLE_KEY: Record<Exchange, keyof AppConfig> = {
  GATE: 'COLLECTOR_GATE_ENABLED', OKX: 'COLLECTOR_OKX_ENABLED', BITGET: 'COLLECTOR_BITGET_ENABLED',
  BYBIT: 'COLLECTOR_BYBIT_ENABLED', BINANCE: 'COLLECTOR_BINANCE_ENABLED',
};

/**
 * 采集健康监控（每小时）：health 不可用 → 告警（每天去重）。
 */
export async function runSourceMonitor(db: DB, cfg: AppConfig): Promise<void> {
  const exchanges: Exchange[] = ['GATE', 'OKX', 'BITGET', 'BYBIT', 'BINANCE'];
  for (const exchange of exchanges) {
    if (!cfg[ENABLE_KEY[exchange]]) continue;
    const adapter = createCollector(exchange, { proxy: cfg.GATE_PROXY, collectMode: cfg.GATE_COLLECT_MODE, locale: cfg.GATE_LOCALE });
    const health = await adapter.health();
    if (!health.ok) {
      const target = `collector.${exchange}`;
      if (!(await hasUnresolvedAlert(db, 'COLLECTOR_DOWN', target))) {
        await createAlert(db, 'COLLECTOR_DOWN', `[${exchange}] ${health.lastError ?? '不可用'}`, target, 'WARN');
      }
    }
  }
}
