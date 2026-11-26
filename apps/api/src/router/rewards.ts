import { eq, sql } from 'drizzle-orm';
import { authedProcedure, router } from '../context.js';
import { rewardRecords } from '@copy-ai/db';
import { getWithdrawableBalance } from '@copy-ai/engine';

export const rewardsRouter = router({
  list: authedProcedure.query(async ({ ctx }) => {
    const rows = await ctx.db.select().from(rewardRecords).where(eq(rewardRecords.userId, ctx.user!.id))
      .orderBy(sql`created_at desc`).limit(100);
    const bal = await getWithdrawableBalance(ctx.db, ctx.user!.id);
    return {
      balance: bal,
      records: rows.map((r) => ({
        id: r.id, inviteeId: r.inviteeId, amount: parseFloat(r.amount), status: r.status,
        verifyAt: r.verifyAt?.toISOString() ?? null, sourcePaymentId: r.sourcePaymentId,
        rollbackRef: r.rollbackRef, createdAt: r.createdAt.toISOString(),
      })),
    };
  }),
});
