import crypto from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { BusinessError, ErrorCodes, PLAN_PRICE, TRIAL_LIMIT_PER_USER, uuid } from '@copy-ai/core';
import { createPaymentInput } from '@copy-ai/core';
import type { PaymentChain } from '@copy-ai/core';
import { payments, subscriptions } from '@copy-ai/db';
import { derivePaymentAddress, createMasterFromSeed } from '@copy-ai/chain';
import { authedProcedure, router } from '../context.js';

function addressIndex(userId: string, chain: string): number {
  const hash = crypto.createHash('sha256').update(`${userId}:${chain}`).digest('hex');
  return parseInt(hash.slice(0, 8), 16) % 0x7fffffff;
}

export const paymentsRouter = router({
  /** 创建支付订单：HD 钱包派生每用户收款地址 */
  create: authedProcedure.input(createPaymentInput).mutation(async ({ ctx, input }) => {
    const userId = ctx.user!.id;
    const amount = PLAN_PRICE[input.plan];

    // 试用限 1 次
    if (input.plan === 'TRIAL') {
      const used = await ctx.db.select({ id: payments.id }).from(payments)
        .where(and(eq(payments.userId, userId), eq(payments.plan, 'TRIAL'), sql`status != 'TIMEOUT'`))
        .limit(TRIAL_LIMIT_PER_USER + 1);
      if (used.length >= TRIAL_LIMIT_PER_USER) {
        throw new BusinessError(ErrorCodes.PAY_TRIAL_USED, '试用套餐仅限开通一次');
      }
    }

    const master = createMasterFromSeed(ctx.cfg.HD_WALLET_SEED);
    const toAddress = derivePaymentAddress(master, input.chain as PaymentChain, addressIndex(userId, input.chain));

    const paymentId = uuid();
    await ctx.db.insert(payments).values({
      id: paymentId, userId, plan: input.plan, chain: input.chain, toAddress,
      amount: String(amount), status: 'PENDING',
      ip: ctx.ip ?? null, fingerprint: ctx.fingerprint ?? null,
    });
    return { id: paymentId, chain: input.chain, plan: input.plan, amount, toAddress, status: 'PENDING' };
  }),

  list: authedProcedure.query(async ({ ctx }) => {
    const rows = await ctx.db.select().from(payments).where(eq(payments.userId, ctx.user!.id)).orderBy(sql`created_at desc`).limit(50);
    return rows.map((p) => ({
      id: p.id, plan: p.plan, chain: p.chain, amount: parseFloat(p.amount), status: p.status,
      txHash: p.txHash, toAddress: p.toAddress, createdAt: p.createdAt.toISOString(),
    }));
  }),

  /** 轮询用：当前 PENDING 支付单（含 txHash 提交通道由前端链上操作后回调或管理员确认） */
  pending: authedProcedure.query(async ({ ctx }) => {
    const rows = await ctx.db.select().from(payments)
      .where(and(eq(payments.userId, ctx.user!.id), eq(payments.status, 'PENDING')))
      .orderBy(sql`created_at desc`).limit(1);
    const p = rows[0];
    return p ? { id: p.id, plan: p.plan, chain: p.chain, amount: parseFloat(p.amount), toAddress: p.toAddress, createdAt: p.createdAt.toISOString() } : null;
  }),

  /** 用户上报 txHash（链上核实由 worker 完成） */
  submitTx: authedProcedure.input(z.object({ paymentId: z.string(), txHash: z.string().min(10).max(128) })).mutation(async ({ ctx, input }) => {
    const rows = await ctx.db.select().from(payments)
      .where(and(eq(payments.id, input.paymentId), eq(payments.userId, ctx.user!.id)))
      .limit(1);
    const p = rows[0];
    if (!p) throw new BusinessError(ErrorCodes.PAY_ORDER_NOT_FOUND, '支付订单不存在');
    if (p.status !== 'PENDING') throw new BusinessError(ErrorCodes.PAY_ALREADY_CONFIRMED, '支付单已处理');
    await ctx.db.update(payments).set({ txHash: input.txHash }).where(eq(payments.id, p.id));
    return { ok: true };
  }),
});

export const subscriptionsRouter = router({
  my: authedProcedure.query(async ({ ctx }) => {
    const rows = await ctx.db.select().from(subscriptions)
      .where(and(eq(subscriptions.userId, ctx.user!.id), eq(subscriptions.status, 'ACTIVE')))
      .orderBy(sql`expire_at desc`).limit(1);
    const s = rows[0];
    return s ? { id: s.id, plan: s.plan, status: s.status, expireAt: s.expireAt.toISOString(), source: s.source } : null;
  }),
});
