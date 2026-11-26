import { and, eq, sql } from 'drizzle-orm';
import { assertRewardTransition } from '@copy-ai/core';
import type { DB } from '@copy-ai/db';
import { balanceLedger, payments, rewardRecords } from '@copy-ai/db';
import { uuid } from '@copy-ai/core';

/**
 * 奖励 24h 核实（每分钟扫到期）：
 * 无退款 → WITHDRAWABLE + 记账；退款/回滚 → CANCELLED。
 */
export async function runRewardVerify(db: DB): Promise<void> {
  const due = await db.select().from(rewardRecords)
    .where(and(eq(rewardRecords.status, 'VERIFYING'), sql`verify_at <= NOW()`))
    .limit(200);

  for (const r of due) {
    await db.transaction(async (txn) => {
      const payRows = await txn.select({ status: payments.status }).from(payments).where(eq(payments.id, r.sourcePaymentId)).limit(1);
      const payOk = payRows[0]?.status === 'CONFIRMED';
      const target = payOk ? 'WITHDRAWABLE' : 'CANCELLED';
      assertRewardTransition('VERIFYING', target);
      await txn.update(rewardRecords).set({ status: target }).where(eq(rewardRecords.id, r.id));
      if (target === 'WITHDRAWABLE') {
        await txn.insert(balanceLedger).values({
          id: uuid(), userId: r.userId, recordId: r.id, delta: r.amount, type: 'REWARD_CREDIT',
        });
      }
    });
  }
}
