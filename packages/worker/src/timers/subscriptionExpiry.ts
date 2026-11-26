import { and, eq, sql } from 'drizzle-orm';
import type { DB } from '@copy-ai/db';
import { bots, subscriptions, users } from '@copy-ai/db';

/**
 * 订阅到期（每小时）：到期订阅 → EXPIRED；用户 bots 自动 paused。
 * 平台主号（is_platform_free）不受影响。
 */
export async function runSubscriptionExpiry(db: DB): Promise<void> {
  const expired = await db.select().from(subscriptions)
    .where(and(eq(subscriptions.status, 'ACTIVE'), sql`expire_at < NOW()`))
    .limit(500);

  for (const s of expired) {
    await db.transaction(async (txn) => {
      await txn.update(subscriptions).set({ status: 'EXPIRED' }).where(eq(subscriptions.id, s.id));
      const freeRows = await txn.select({ isPlatformFree: users.isPlatformFree }).from(users).where(eq(users.id, s.userId)).limit(1);
      if (freeRows[0]?.isPlatformFree) return;
      // 仅暂停未因其他原因禁用的机器人
      const userBots = await txn.select({ id: bots.id }).from(bots).where(eq(bots.userId, s.userId));
      for (const b of userBots) {
        await txn.update(bots).set({ status: 'PAUSED' }).where(eq(bots.id, b.id));
      }
    });
  }
}
