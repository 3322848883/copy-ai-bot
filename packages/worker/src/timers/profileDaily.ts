import { and, eq, sql } from 'drizzle-orm';
import type { AppConfig, Exchange } from '@copy-ai/core';
import type { DB } from '@copy-ai/db';
import { signalSources, traderProfiles } from '@copy-ai/db';
import { createCollector } from '@copy-ai/collectors';
import { uuid } from '@copy-ai/core';
import { createAlert } from '../services/alerts.js';

const ENABLE_KEY: Record<Exchange, keyof AppConfig> = {
  GATE: 'COLLECTOR_GATE_ENABLED', OKX: 'COLLECTOR_OKX_ENABLED', BITGET: 'COLLECTOR_BITGET_ENABLED',
  BYBIT: 'COLLECTOR_BYBIT_ENABLED', BINANCE: 'COLLECTOR_BINANCE_ENABLED',
};

/**
 * 画像批处理（每日 00:00-05:00）：已添加池全量 fetchProfile → trader_profiles。
 * 单源连续 3 天失败 → 告警（检查近 3 天是否无画像）。
 */
export async function runProfileDaily(db: DB, cfg: AppConfig): Promise<void> {
  const date = new Date().toISOString().slice(0, 10);
  const added = await db.select().from(signalSources).where(eq(signalSources.pool, 'ADDED'));

  for (const source of added) {
    const exchange = source.exchange as Exchange;
    if (!cfg[ENABLE_KEY[exchange]]) continue;
    const perExchange = exchange === 'BINANCE'
      ? { proxy: cfg.BINANCE_PROXY, collectMode: cfg.BINANCE_COLLECT_MODE, locale: cfg.BINANCE_LOCALE, browserExecutablePath: cfg.BINANCE_BROWSER_PATH, probeLeaderId: cfg.BINANCE_PROBE_LEADER_ID }
      : { proxy: cfg.GATE_PROXY, collectMode: cfg.GATE_COLLECT_MODE, locale: cfg.GATE_LOCALE };
    try {
      const adapter = createCollector(exchange, perExchange);
      await adapter.init();
      const profile = await adapter.fetchProfile(source.leaderId);
      const pnlFields = {
        pnlKind: profile.pnlKind ?? 'ESTIMATED',
        quality: profile.quality,
        fundingFee: profile.fundingFee != null ? String(profile.fundingFee) : undefined,
      };
      await db.insert(traderProfiles).values({
        id: uuid(), sourceId: source.id, date,
        pnl: String(profile.pnl), winRate: String(profile.winRate), maxDd: String(profile.maxDrawdown),
        aum: String(profile.aum), sharpe: String(profile.sharpe),
        ...pnlFields,
        pnlSeriesJson: profile.pnlSeries ? JSON.stringify(profile.pnlSeries) : undefined,
        snapshotJson: profile.snapshotJson ? JSON.stringify(profile.snapshotJson) : undefined,
      }).onDuplicateKeyUpdate({ set: { pnl: String(profile.pnl), winRate: String(profile.winRate), maxDd: String(profile.maxDrawdown), aum: String(profile.aum), sharpe: String(profile.sharpe), ...pnlFields, pnlSeriesJson: profile.pnlSeries ? JSON.stringify(profile.pnlSeries) : undefined, snapshotJson: profile.snapshotJson ? JSON.stringify(profile.snapshotJson) : undefined } });
    } catch {
      // 单源失败：3 天检查在下方统一做
    }
  }

  // 连续 3 天无画像 → 告警
  const threeDaysAgo = new Date(Date.now() - 3 * 24 * 3600 * 1000).toISOString().slice(0, 10);
  for (const source of added) {
    const recent = await db.select({ id: traderProfiles.id }).from(traderProfiles)
      .where(and(eq(traderProfiles.sourceId, source.id), sql`date >= ${threeDaysAgo}`))
      .limit(1);
    if (!recent[0]) {
      await createAlert(db, 'PROFILE_SYNC_FAILED', `信号源 ${source.leaderName}(${source.exchange}) 已 3 天无画像数据`, source.id, 'WARN');
    }
  }
}
