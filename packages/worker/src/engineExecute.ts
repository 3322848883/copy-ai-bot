import { eq } from 'drizzle-orm';
import type { DB } from '@copy-ai/db';
import { signalEvents } from '@copy-ai/db';
import type { Signal } from '@copy-ai/core';
import { executeSignal, type EngineDeps } from '@copy-ai/engine';
import { createAlert } from './services/alerts.js';

/**
 * engine.execute：信号 → 换算 → 风控 → 下单 → 虚拟账本
 */
export async function handleEngineExecuteJob(deps: EngineDeps, job: { data: { signalId: string } }): Promise<void> {
  const rows = await deps.db.select().from(signalEvents).where(eq(signalEvents.signalId, job.data.signalId)).limit(1);
  const row = rows[0];
  if (!row) return;
  const signal: Signal = {
    signalId: row.signalId, source: row.source as never, mode: row.mode as never,
    leaderId: row.leaderId, leaderName: '', instId: row.instId, side: row.side as never,
    action: row.action as never, size: parseFloat(row.size), entryPrice: parseFloat(row.entryPrice),
    leverage: row.leverage, ts: row.ts.toISOString(), ttlSec: row.ttlSec, dedupeKey: row.dedupeKey,
  };
  try {
    await executeSignal(deps, signal);
  } catch (e) {
    await createAlert(deps.db, 'ENGINE_ERROR', `[${signal.source}] 执行异常: ${String(e).slice(0, 160)}`, signal.signalId, 'ERROR');
    throw e; // 进死信队列
  }
}
