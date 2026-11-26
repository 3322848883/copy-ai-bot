import { and, eq, sql } from 'drizzle-orm';
import { BusinessError, ErrorCodes, REWARD_RATE, REWARD_VERIFY_HOURS, TRIAL_LIMIT_PER_USER, uuid } from '@copy-ai/core';
import type { DB } from '@copy-ai/db';
import { balanceLedger, inviteRelations, payments, rewardRecords, subscriptions, users } from '@copy-ai/db';

/**
 * 支付确认（worker 链上核实通过 / 管理员强制开通共用）：
 * 事务内 支付→CONFIRMED + 订阅激活（30 天）+ 邀请奖励记录（核实中 24h）。
 */
export interface ConfirmPaymentOptions {
  verifyJson?: unknown;
  manual?: boolean;
}

export async function confirmPayment(db: DB, paymentId: string, opts: ConfirmPaymentOptions = {}): Promise<{ subscriptionId: string; rewardId?: string }> {
  const paymentRows = await db.select().from(payments).where(eq(payments.id, paymentId)).limit(1);
  const payment = paymentRows[0];
  if (!payment) throw new BusinessError(ErrorCodes.PAY_ORDER_NOT_FOUND, '支付订单不存在');
  if (payment.status === 'CONFIRMED') throw new BusinessError(ErrorCodes.PAY_ALREADY_CONFIRMED, '支付已确认');

  const plan = payment.plan as 'TRIAL' | 'PRO';

  return db.transaction(async (txn) => {
    await txn.update(payments).set({
      status: 'CONFIRMED',
      verifyJson: opts.verifyJson ? JSON.stringify(opts.verifyJson) : undefined,
    }).where(eq(payments.id, paymentId));

    // 订阅激活：延续现有订阅到期时间
    const now = new Date();
    const existing = await txn.select({ expireAt: subscriptions.expireAt }).from(subscriptions)
      .where(and(eq(subscriptions.userId, payment.userId), eq(subscriptions.status, 'ACTIVE')))
      .orderBy(sql`expire_at desc`).limit(1);
    const base = existing[0] && existing[0].expireAt.getTime() > now.getTime() ? existing[0].expireAt : now;
    const expireAt = new Date(base.getTime() + 30 * 24 * 3600 * 1000);
    const subscriptionId = uuid();
    await txn.insert(subscriptions).values({
      id: subscriptionId, userId: payment.userId, plan, status: 'ACTIVE', expireAt, source: paymentId,
    });

    // 邀请奖励：被邀请人首次付费 → 10% 现金（核实中 24h）
    const invite = await txn.select({ referrerId: inviteRelations.referrerId }).from(inviteRelations)
      .where(eq(inviteRelations.inviteeId, payment.userId)).limit(1);
    let rewardId: string | undefined;
    if (invite[0]) {
      const inviter = await txn.select({ isPlatformFree: users.isPlatformFree }).from(users).where(eq(users.id, invite[0].referrerId)).limit(1);
      // 防刷单基础规则：平台主号下级不参与奖励；邀请人不可为本人
      if (inviter[0] && !inviter[0].isPlatformFree && invite[0].referrerId !== payment.userId) {
        const trialCount = await txn.select({ id: subscriptions.id }).from(subscriptions)
          .where(and(eq(subscriptions.userId, payment.userId), eq(subscriptions.plan, 'TRIAL')))
          .limit(TRIAL_LIMIT_PER_USER + 1);
        if (!(plan === 'TRIAL' && trialCount.length > TRIAL_LIMIT_PER_USER)) {
          const amount = Math.round(parseFloat(payment.amount) * REWARD_RATE * 1e8) / 1e8;
          const verifyAt = new Date(now.getTime() + REWARD_VERIFY_HOURS * 3600 * 1000);
          rewardId = uuid();
          await txn.insert(rewardRecords).values({
            id: rewardId, userId: invite[0].referrerId, inviteeId: payment.userId,
            amount: String(amount), status: 'VERIFYING', verifyAt,
            sourcePaymentId: paymentId, ip: payment.ip ?? null, fingerprint: payment.fingerprint ?? null,
          });
        }
      }
    }
    return { subscriptionId, rewardId };
  });
}

/** 可提现余额 = SUM(REWARD_CREDIT + REWARD_RELEASE + REWARD_ROLLBACK)，冻结 = |SUM(REWARD_FREEZE)| */
export async function getWithdrawableBalance(db: DB, userId: string): Promise<{ withdrawable: number; frozen: number }> {
  const rows = await db.select({ type: balanceLedger.type, delta: balanceLedger.delta }).from(balanceLedger).where(eq(balanceLedger.userId, userId));
  let withdrawable = 0;
  let frozen = 0;
  for (const r of rows) {
    const d = parseFloat(r.delta);
    if (r.type === 'REWARD_CREDIT' || r.type === 'REWARD_RELEASE' || r.type === 'REWARD_ROLLBACK' || r.type === 'WITHDRAW_RELEASE') withdrawable += d;
    if (r.type === 'REWARD_FREEZE' || r.type === 'WITHDRAW_HOLD') frozen += d;
  }
  return { withdrawable, frozen };
}
