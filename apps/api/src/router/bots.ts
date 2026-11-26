import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { BusinessError, ErrorCodes, uuid } from '@copy-ai/core';
import { createBotInput, updateBotInput } from '@copy-ai/core';
import type { Exchange } from '@copy-ai/core';
import { bots, exchangeCredentials, signalSources, strategies, users } from '@copy-ai/db';
import { hasActiveSubscription } from '@copy-ai/engine';
import { authedProcedure, router } from '../context.js';

export const botsRouter = router({
  create: authedProcedure.input(createBotInput).mutation(async ({ ctx, input }) => {
    const userId = ctx.user!.id;
    const strategy = await ctx.db.select().from(strategies).where(eq(strategies.id, input.strategyId)).limit(1);
    if (!strategy[0]) throw new BusinessError(ErrorCodes.NOT_FOUND, '策略不存在');
    const source = await ctx.db.select().from(signalSources).where(eq(signalSources.id, strategy[0].sourceId)).limit(1);
    if (!source[0] || source[0].pool !== 'ADDED') throw new BusinessError(ErrorCodes.SOURCE_NOT_ADDED, '信号源未上架');

    const me = await ctx.db.select().from(users).where(eq(users.id, userId)).limit(1);
    if (!me[0]) throw new BusinessError(ErrorCodes.AUTH_UNAUTHORIZED, '用户不存在', 401);
    if (!me[0].isPlatformFree && !(await hasActiveSubscription(ctx.db, userId))) {
      throw new BusinessError(ErrorCodes.PAY_REQUIRED, '请先开通订阅', 402);
    }
    if (me[0].copyFrozen) throw new BusinessError(ErrorCodes.AUTH_FORBIDDEN, '跟单已被冻结', 403);

    const exchange = source[0].exchange as Exchange;
    const cred = await ctx.db.select({ status: exchangeCredentials.status }).from(exchangeCredentials)
      .where(and(eq(exchangeCredentials.userId, userId), eq(exchangeCredentials.exchange, exchange)))
      .limit(1);
    if (!cred[0] || cred[0].status !== 'VALID') {
      throw new BusinessError(ErrorCodes.BOT_EXCHANGE_MISMATCH, `请先绑定有效的 ${exchange} API Key（有交易、无提现）`);
    }

    if (input.amountMode === 'FIXED' && !input.fixedAmountUsdt) {
      throw new BusinessError(ErrorCodes.VALIDATION_FAILED, '固定金额模式需要 fixedAmountUsdt');
    }
    if (input.amountMode === 'PERCENT' && !input.percent) {
      throw new BusinessError(ErrorCodes.VALIDATION_FAILED, '百分比模式需要 percent');
    }

    const botId = uuid();
    await ctx.db.insert(bots).values({
      id: botId, userId, strategyId: strategy[0].id,
      sourceExchange: exchange,
      amountMode: input.amountMode,
      fixedAmountUsdt: input.fixedAmountUsdt ? String(input.fixedAmountUsdt) : null,
      percent: input.percent ?? null,
      marginMode: input.marginMode,
      leverage: input.leverage,
      maxTotalPositionUsdt: input.maxTotalPositionUsdt ? String(input.maxTotalPositionUsdt) : null,
      dailyMaxLossUsdt: input.dailyMaxLossUsdt ? String(input.dailyMaxLossUsdt) : null,
      tpPct: input.tpPct ? String(input.tpPct) : null,
      slPct: input.slPct ? String(input.slPct) : null,
      status: 'ACTIVE',
    });
    return { ok: true, botId };
  }),

  list: authedProcedure.query(async ({ ctx }) => {
    const rows = await ctx.db.select().from(bots).where(eq(bots.userId, ctx.user!.id));
    const strategiesMap = new Map<string, typeof strategies.$inferSelect>();
    for (const b of rows) {
      if (!strategiesMap.has(b.strategyId)) {
        const s = await ctx.db.select().from(strategies).where(eq(strategies.id, b.strategyId)).limit(1);
        if (s[0]) strategiesMap.set(b.strategyId, s[0]);
      }
    }
    return rows.map((b) => ({
      id: b.id, strategyId: b.strategyId,
      strategyName: strategiesMap.get(b.strategyId)?.displayName ?? null,
      sourceExchange: b.sourceExchange, amountMode: b.amountMode,
      fixedAmountUsdt: b.fixedAmountUsdt ? parseFloat(b.fixedAmountUsdt) : null,
      percent: b.percent, marginMode: b.marginMode, leverage: b.leverage,
      maxTotalPositionUsdt: b.maxTotalPositionUsdt ? parseFloat(b.maxTotalPositionUsdt) : null,
      dailyMaxLossUsdt: b.dailyMaxLossUsdt ? parseFloat(b.dailyMaxLossUsdt) : null,
      tpPct: b.tpPct ? parseFloat(b.tpPct) : null,
      slPct: b.slPct ? parseFloat(b.slPct) : null,
      status: b.status, createdAt: b.createdAt.toISOString(),
    }));
  }),

  update: authedProcedure.input(z.object({ botId: z.string(), patch: updateBotInput })).mutation(async ({ ctx, input }) => {
    const row = await ctx.db.select().from(bots).where(and(eq(bots.id, input.botId), eq(bots.userId, ctx.user!.id))).limit(1);
    if (!row[0]) throw new BusinessError(ErrorCodes.BOT_NOT_FOUND, '机器人不存在');
    const p = input.patch;
    await ctx.db.update(bots).set({
      ...(p.amountMode ? { amountMode: p.amountMode } : {}),
      ...(p.fixedAmountUsdt !== undefined ? { fixedAmountUsdt: String(p.fixedAmountUsdt) } : {}),
      ...(p.percent !== undefined ? { percent: p.percent } : {}),
      ...(p.marginMode ? { marginMode: p.marginMode } : {}),
      ...(p.leverage ? { leverage: p.leverage } : {}),
      ...(p.maxTotalPositionUsdt !== undefined ? { maxTotalPositionUsdt: p.maxTotalPositionUsdt ? String(p.maxTotalPositionUsdt) : null } : {}),
      ...(p.dailyMaxLossUsdt !== undefined ? { dailyMaxLossUsdt: p.dailyMaxLossUsdt ? String(p.dailyMaxLossUsdt) : null } : {}),
      ...(p.tpPct !== undefined ? { tpPct: p.tpPct ? String(p.tpPct) : null } : {}),
      ...(p.slPct !== undefined ? { slPct: p.slPct ? String(p.slPct) : null } : {}),
    }).where(eq(bots.id, input.botId));
    return { ok: true };
  }),

  pause: authedProcedure.input(z.object({ botId: z.string() })).mutation(async ({ ctx, input }) => {
    const row = await ctx.db.select({ id: bots.id }).from(bots).where(and(eq(bots.id, input.botId), eq(bots.userId, ctx.user!.id))).limit(1);
    if (!row[0]) throw new BusinessError(ErrorCodes.BOT_NOT_FOUND, '机器人不存在');
    await ctx.db.update(bots).set({ status: 'PAUSED' }).where(eq(bots.id, input.botId));
    return { ok: true };
  }),

  resume: authedProcedure.input(z.object({ botId: z.string() })).mutation(async ({ ctx, input }) => {
    const row = await ctx.db.select().from(bots).where(and(eq(bots.id, input.botId), eq(bots.userId, ctx.user!.id))).limit(1);
    if (!row[0]) throw new BusinessError(ErrorCodes.BOT_NOT_FOUND, '机器人不存在');
    const me = await ctx.db.select().from(users).where(eq(users.id, ctx.user!.id)).limit(1);
    if (!me[0]?.isPlatformFree && !(await hasActiveSubscription(ctx.db, ctx.user!.id))) {
      throw new BusinessError(ErrorCodes.PAY_REQUIRED, '订阅已过期，无法恢复跟单', 402);
    }
    await ctx.db.update(bots).set({ status: 'ACTIVE' }).where(eq(bots.id, input.botId));
    return { ok: true };
  }),

  delete: authedProcedure.input(z.object({ botId: z.string() })).mutation(async ({ ctx, input }) => {
    const row = await ctx.db.select({ id: bots.id }).from(bots).where(and(eq(bots.id, input.botId), eq(bots.userId, ctx.user!.id))).limit(1);
    if (!row[0]) throw new BusinessError(ErrorCodes.BOT_NOT_FOUND, '机器人不存在');
    await ctx.db.update(bots).set({ status: 'DISABLED' }).where(eq(bots.id, input.botId));
    return { ok: true };
  }),
});
