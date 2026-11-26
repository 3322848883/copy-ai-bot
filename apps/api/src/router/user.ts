import { eq, sql } from 'drizzle-orm';
import { authedProcedure, router } from '../context.js';
import { bots, exchangeCredentials, subscriptions, users } from '@copy-ai/db';
import { getWithdrawableBalance } from '@copy-ai/engine';
import type { ApiContext } from '../context.js';
import type { DB } from '@copy-ai/db';

async function mePayload(ctx: ApiContext) {
  const userId = ctx.user!.id;
  const [user, sub, bal, credRows, botCount] = await Promise.all([
    ctx.db.select().from(users).where(eq(users.id, userId)).limit(1),
    ctx.db.select().from(subscriptions)
      .where(sql`user_id = ${userId} AND status = 'ACTIVE' AND expire_at > NOW()`)
      .orderBy(sql`expire_at desc`).limit(1),
    getWithdrawableBalance(ctx.db, userId),
    ctx.db.select({ exchange: exchangeCredentials.exchange, status: exchangeCredentials.status }).from(exchangeCredentials).where(eq(exchangeCredentials.userId, userId)),
    ctx.db.select({ id: bots.id }).from(bots).where(eq(bots.userId, userId)),
  ]);
  const u = user[0]!;
  return {
    id: u.id,
    email: u.email,
    role: u.role,
    inviteCode: u.inviteCode,
    inviterId: u.inviterId,
    isPlatformFree: u.isPlatformFree,
    withdrawFrozen: u.withdrawFrozen,
    copyFrozen: u.copyFrozen,
    verified: !!u.verifiedAt,
    createdAt: u.createdAt.toISOString(),
    subscription: sub[0] ? {
      plan: sub[0].plan, status: sub[0].status, expireAt: sub[0].expireAt.toISOString(),
    } : null,
    withdrawableBalance: bal.withdrawable,
    frozenBalance: bal.frozen,
    credentials: credRows.map((c) => ({ exchange: c.exchange, status: c.status })),
    botCount: botCount.length,
  };
}

export const userRouter = router({
  me: authedProcedure.query(async ({ ctx }) => mePayload(ctx)),
});
