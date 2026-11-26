import { and, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { BusinessError, ErrorCodes, WITHDRAW_MIN_USDT, uuid } from '@copy-ai/core';
import { applyWithdrawalInput } from '@copy-ai/core';
import type { PaymentChain } from '@copy-ai/core';
import { balanceLedger, users, withdrawals } from '@copy-ai/db';
import { isValidChainAddress } from '@copy-ai/chain';
import { getWithdrawableBalance } from '@copy-ai/engine';
import { authedProcedure, router } from '../context.js';

export const withdrawalsRouter = router({
  /** 申请提现：金额/链/地址校验 → 冻结可提现余额 */
  request: authedProcedure.input(applyWithdrawalInput).mutation(async ({ ctx, input }) => {
    const userId = ctx.user!.id;
    if (input.chain === 'ERC20') {
      throw new BusinessError(ErrorCodes.VALIDATION_FAILED, 'V1 仅支持 TRC-20 / BEP-20 提现');
    }
    if (!isValidChainAddress(input.chain as PaymentChain, input.address)) {
      throw new BusinessError(ErrorCodes.WITHDRAW_BAD_ADDRESS, '提现地址格式不正确');
    }
    if (input.amount < WITHDRAW_MIN_USDT) {
      throw new BusinessError(ErrorCodes.WITHDRAW_MIN_NOT_MET, `最低提现 ${WITHDRAW_MIN_USDT} USDT`);
    }

    const me = await ctx.db.select().from(users).where(eq(users.id, userId)).limit(1);
    if (!me[0]) throw new BusinessError(ErrorCodes.AUTH_UNAUTHORIZED, '用户不存在', 401);
    if (me[0].withdrawFrozen) throw new BusinessError(ErrorCodes.WITHDRAW_FROZEN, '提现已被冻结', 403);

    const bal = await getWithdrawableBalance(ctx.db, userId);
    if (input.amount > bal.withdrawable) {
      throw new BusinessError(ErrorCodes.WITHDRAW_INSUFFICIENT, `可提现余额不足（可提 ${bal.withdrawable.toFixed(4)} USDT）`);
    }

    const wdId = uuid();
    await ctx.db.transaction(async (txn) => {
      await txn.insert(withdrawals).values({
        id: wdId, userId, amount: String(input.amount), chain: input.chain, address: input.address, status: 'PENDING',
      });
      await txn.insert(balanceLedger).values({
        id: uuid(), userId, recordId: wdId, delta: String(-input.amount), type: 'REWARD_FREEZE',
      });
    });
    return { ok: true, withdrawalId: wdId };
  }),

  list: authedProcedure.query(async ({ ctx }) => {
    const rows = await ctx.db.select().from(withdrawals).where(eq(withdrawals.userId, ctx.user!.id))
      .orderBy(sql`created_at desc`).limit(100);
    return rows.map((w) => ({
      id: w.id, amount: parseFloat(w.amount), chain: w.chain, address: w.address,
      status: w.status, txHash: w.txHash, auditNote: w.auditNote, createdAt: w.createdAt.toISOString(),
    }));
  }),
});
