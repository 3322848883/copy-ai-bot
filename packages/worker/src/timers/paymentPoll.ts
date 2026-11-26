import { and, eq, sql } from 'drizzle-orm';
import { PAYMENT_TIMEOUT_MIN } from '@copy-ai/core';
import type { AppConfig } from '@copy-ai/core';
import type { DB } from '@copy-ai/db';
import { payments } from '@copy-ai/db';
import { verifyChainTx } from '@copy-ai/chain';
import { confirmPayment } from '@copy-ai/engine';
import { createAlert } from '../services/alerts.js';

/**
 * 支付轮询（60s）：核实链上交易 → 确认支付 + 激活订阅 + 邀请奖励。
 * 超时 30min → timeout 进异常池，管理员可"强制确认开通"。
 */
export async function runPaymentPoll(db: DB, cfg: AppConfig): Promise<void> {
  const pending = await db.select().from(payments)
    .where(and(eq(payments.status, 'PENDING'), sql`created_at < NOW()`))
    .limit(200);

  for (const p of pending) {
    const ageMin = (Date.now() - p.createdAt.getTime()) / 60000;
    if (ageMin > PAYMENT_TIMEOUT_MIN) {
      await db.update(payments).set({ status: 'TIMEOUT' }).where(eq(payments.id, p.id));
      await createAlert(db, 'PAY_TIMEOUT', `支付单 ${p.id.slice(0, 8)} 超时未到账（${Math.round(ageMin)}min）`, p.id, 'WARN');
      continue;
    }
    if (!p.txHash) continue;
    const res = await verifyChainTx(p.chain as never, p.txHash, p.toAddress, parseFloat(p.amount), {
      tron: cfg.TRONGRID_API_KEY, bsc: cfg.BSCSCAN_API_KEY, eth: cfg.ETHERSCAN_API_KEY,
    });
    if (res.ok && res.matched) {
      try {
        await confirmPayment(db, p.id, { verifyJson: res.detail });
      } catch (e) {
        await createAlert(db, 'PAY_VERIFY_FAILED', `确认支付 ${p.id.slice(0, 8)} 失败: ${String(e).slice(0, 120)}`, p.id, 'ERROR');
      }
    } else if (res.ok) {
      await createAlert(db, 'PAY_VERIFY_FAILED', `支付 ${p.id.slice(0, 8)} 地址/金额不匹配`, p.id, 'WARN');
    }
  }
}
