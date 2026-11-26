import { and, eq, sql } from 'drizzle-orm';
import type { AppConfig } from '@copy-ai/core';
import type { DB } from '@copy-ai/db';
import { withdrawals } from '@copy-ai/db';
import { verifyChainTx } from '@copy-ai/chain';
import { createAlert } from '../services/alerts.js';

/**
 * 提现发放后验 Hash（60s）：PAYING + 有 txHash → 链上核实 → PAID。
 */
export async function runWithdrawVerify(db: DB, cfg: AppConfig): Promise<void> {
  const paying = await db.select().from(withdrawals)
    .where(and(eq(withdrawals.status, 'PAYING'), sql`tx_hash IS NOT NULL`))
    .limit(100);

  for (const w of paying) {
    if (!w.txHash) continue;
    const res = await verifyChainTx(w.chain as never, w.txHash, w.address, parseFloat(w.amount), {
      tron: cfg.TRONGRID_API_KEY, bsc: cfg.BSCSCAN_API_KEY, eth: cfg.ETHERSCAN_API_KEY,
    });
    if (res.ok && res.matched) {
      await db.update(withdrawals).set({ status: 'PAID' }).where(eq(withdrawals.id, w.id));
    } else if (res.ok) {
      await createAlert(db, 'WITHDRAW_VERIFY_FAILED', `提现 ${w.id.slice(0, 8)} 链上地址/金额不匹配`, w.id, 'ERROR');
    }
  }
}
