import { and, eq } from 'drizzle-orm';
import { QUEUE_NAMES } from '@copy-ai/core';
import type { DB } from '@copy-ai/db';
import { bots, signalEvents, signalSources, strategies } from '@copy-ai/db';
import { checkTtl } from '@copy-ai/engine';
import type { QueueMap } from './queues.js';
import type { NotifyService } from './services/notifyFanout.js';

/**
 * signal.pipeline：TTL 校验 + 匹配策略机器人 → 投递 engine.execute
 * 命中后同时向该策略下所有启用机器人的用户推送信号（站内 SSE + 已绑定渠道）。
 */
export async function handlePipelineJob(
  db: DB,
  queues: QueueMap,
  job: { data: { signalId: string } },
  notify?: Pick<NotifyService, 'notifySignal'>,
): Promise<void> {
  const rows = await db.select().from(signalEvents).where(eq(signalEvents.signalId, job.data.signalId)).limit(1);
  const signal = rows[0];
  if (!signal) return;

  const ttl = checkTtl({
    signalId: signal.signalId, source: signal.source as never, mode: signal.mode as never,
    leaderId: signal.leaderId, leaderName: '', instId: signal.instId, side: signal.side as never,
    action: signal.action as never, size: parseFloat(signal.size), entryPrice: parseFloat(signal.entryPrice),
    leverage: signal.leverage, ts: signal.ts.toISOString(), ttlSec: signal.ttlSec,
    dedupeKey: signal.dedupeKey,
  });
  if (!ttl.ok) {
    await db.update(signalEvents).set({ status: 'DROPPED', dropReason: ttl.reason }).where(eq(signalEvents.signalId, signal.signalId));
    return;
  }

  // 匹配：信号源 → 策略 → 机器人（同时拿到订阅用户，用于推送）
  const src = await db.select({ id: signalSources.id, leaderName: signalSources.leaderName }).from(signalSources)
    .where(and(eq(signalSources.exchange, signal.source), eq(signalSources.leaderId, signal.leaderId)))
    .limit(1);
  if (!src[0]) return;
  const strategy = await db.select({ id: strategies.id }).from(strategies).where(eq(strategies.sourceId, src[0].id)).limit(1);
  if (!strategy[0]) return;

  const botRows = await db.select({ userId: bots.userId }).from(bots)
    .where(and(eq(bots.strategyId, strategy[0].id), eq(bots.status, 'ACTIVE')));
  const userIds = [...new Set(botRows.map((b) => b.userId))];

  await queues[QUEUE_NAMES.ENGINE_EXECUTE].add('execute', { signalId: signal.signalId });

  if (notify && userIds.length > 0) {
    const sourceTime = signal.sourceTime ? signal.sourceTime.getTime() : signal.ts.getTime();
    // 推送是旁路：不阻塞跟单执行，失败也不影响 job 结果
    void notify.notifySignal({
      signalId: signal.signalId,
      leaderName: src[0].leaderName,
      instId: signal.instId,
      side: signal.side,
      action: signal.action,
      size: signal.size,
      entryPrice: signal.entryPrice,
      leverage: signal.leverage,
      sourceTime,
      userIds,
    }).catch((e: unknown) => console.error('[pipeline] 信号推送失败:', e));
  }
}
