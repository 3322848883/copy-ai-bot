import { and, desc, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { BusinessError, ErrorCodes, sanitizeLeaderMetrics, type Leader } from '@copy-ai/core';
import { authedProcedure, publicProcedure, router } from '../context.js';
import { exchangeCredentials, signalEvents, signalSources, strategies, traderProfiles, users } from '@copy-ai/db';
import { hasActiveSubscription } from '@copy-ai/engine';

export const strategiesRouter = router({
  /** 策略广场列表：仅已添加池（品牌化字段 + 实时跟单人数/近 7 日收益排序） */
  list: publicProcedure.input(z.object({ sort: z.enum(['FOLLOWERS', 'PNL_7D']).default('FOLLOWERS'), exchange: z.enum(['GATE', 'OKX', 'BYBIT', 'BITGET', 'BINANCE']).optional() }).optional()).query(async ({ ctx, input }) => {
    const conds = [
      eq(signalSources.pool, 'ADDED'),
      eq(signalSources.status, 'ACTIVE'),
      eq(signalSources.visibility, 'VISIBLE'),
    ];
    if (input?.exchange) conds.push(eq(signalSources.exchange, input.exchange));
    const rows = await ctx.db.select({
      id: strategies.id, sourceId: signalSources.id, exchange: signalSources.exchange,
      displayName: strategies.displayName, style: strategies.style, riskLevel: strategies.riskLevel,
      sortFollowers: strategies.sortFollowers, sort7dPnl: strategies.sort7dPnl,
      leaderName: signalSources.leaderName, metrics: signalSources.metricsJson,
      metricsUpdatedAt: signalSources.updatedAt,
      createdAt: strategies.createdAt,
    }).from(strategies)
      .leftJoin(signalSources, eq(signalSources.id, strategies.sourceId))
      .where(and(...conds))
      .orderBy(input?.sort === 'PNL_7D' ? desc(strategies.sort7dPnl) : desc(strategies.sortFollowers));
    // 画像过期清洗：超时数据省略 marginBalance/leverage 等字段而非塞旧值（911quant 借鉴 ④）
    return rows.map((r) => {
      const rawMetrics = r.metrics ? (JSON.parse(r.metrics as string) as Leader) : null;
      const { metrics, equityStale } = sanitizeLeaderMetrics(
        rawMetrics,
        r.metricsUpdatedAt ? r.metricsUpdatedAt.getTime() : null,
      );
      return {
        id: r.id, sourceId: r.sourceId, exchange: r.exchange, displayName: r.displayName,
        style: r.style, riskLevel: r.riskLevel, sortFollowers: r.sortFollowers, sort7dPnl: parseFloat(r.sort7dPnl),
        leaderName: r.leaderName, metrics, equityStale,
      };
    });
  }),

  /** 详情：实时持仓快照(最近信号) + 7/30 日收益曲线 + 最近 50 笔历史 */
  detail: publicProcedure.input(z.object({ sourceId: z.string() })).query(async ({ ctx, input }) => {
    const srcRows = await ctx.db.select().from(signalSources).where(eq(signalSources.id, input.sourceId)).limit(1);
    const source = srcRows[0];
    if (!source) throw new BusinessError(ErrorCodes.SOURCE_NOT_FOUND, '信号源不存在');
    const strategy = await ctx.db.select().from(strategies).where(eq(strategies.sourceId, source.id)).limit(1);

    const profiles = await ctx.db.select().from(traderProfiles).where(eq(traderProfiles.sourceId, source.id))
      .orderBy(desc(traderProfiles.date)).limit(30);
    const history = await ctx.db.select().from(signalEvents).where(eq(signalEvents.leaderId, source.leaderId))
      .orderBy(desc(signalEvents.ts)).limit(50);

    const now = new Date();
    const day7 = new Date(now.getTime() - 7 * 24 * 3600 * 1000).toISOString().slice(0, 10);
    const day30 = new Date(now.getTime() - 30 * 24 * 3600 * 1000).toISOString().slice(0, 10);
    const pnl7d = profiles.filter((p) => p.date >= day7).reduce((s, p) => s + parseFloat(p.pnl), 0);
    const pnl30d = profiles.filter((p) => p.date >= day30).reduce((s, p) => s + parseFloat(p.pnl), 0);

    const sanitized = sanitizeLeaderMetrics(
      source.metricsJson ? (JSON.parse(source.metricsJson as string) as Leader) : null,
      source.updatedAt.getTime(),
    );
    return {
      source: {
        id: source.id, exchange: source.exchange, leaderId: source.leaderId, leaderName: source.leaderName,
        metrics: sanitized.metrics, equityStale: sanitized.equityStale,
        updatedAt: source.updatedAt.toISOString(),
      },
      strategy: strategy[0] ? {
        id: strategy[0].id, displayName: strategy[0].displayName, style: strategy[0].style,
        riskLevel: strategy[0].riskLevel, sortFollowers: strategy[0].sortFollowers, sort7dPnl: parseFloat(strategy[0].sort7dPnl),
      } : null,
      pnl: { pnl7d, pnl30d, series: profiles.slice().reverse().map((p) => ({ date: p.date, pnl: parseFloat(p.pnl) })) },
      recentHistory: history.map((h) => ({
        signalId: h.signalId, instId: h.instId, side: h.side, action: h.action,
        size: parseFloat(h.size), entryPrice: parseFloat(h.entryPrice), leverage: h.leverage,
        ts: h.ts.toISOString(), sourceTime: h.sourceTime?.toISOString() ?? null, status: h.status,
      })),
    };
  }),

  /** 跟单资格：前端置灰依据（是否绑匹配所 API + 是否已订阅 + 是否被冻结） */
  followEligibility: authedProcedure.input(z.object({ sourceId: z.string() })).query(async ({ ctx, input }) => {
    const srcRows = await ctx.db.select().from(signalSources).where(eq(signalSources.id, input.sourceId)).limit(1);
    const source = srcRows[0];
    if (!source) throw new BusinessError(ErrorCodes.SOURCE_NOT_FOUND, '信号源不存在');

    const reasons: string[] = [];
    const cred = await ctx.db.select({ status: exchangeCredentials.status }).from(exchangeCredentials)
      .where(and(eq(exchangeCredentials.userId, ctx.user!.id), eq(exchangeCredentials.exchange, source.exchange)))
      .limit(1);
    const apiBound = !!cred[0] && cred[0].status === 'VALID';
    if (!apiBound) reasons.push(`未绑定有效的 ${source.exchange} API Key`);

    const me = await ctx.db.select().from(users).where(eq(users.id, ctx.user!.id)).limit(1);
    const subscribed = !!me[0]?.isPlatformFree || await hasActiveSubscription(ctx.db, ctx.user!.id);
    if (!subscribed) reasons.push('订阅已过期或未开通');
    if (me[0]?.copyFrozen) reasons.push('跟单已被冻结');

    return { canFollow: apiBound && subscribed && !me[0]?.copyFrozen, reasons };
  }),
});
