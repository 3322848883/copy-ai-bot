import { Worker } from 'bullmq';
import { loadConfig, QUEUE_NAMES } from '@copy-ai/core';
import type { Exchange } from '@copy-ai/core';
import { createDb } from '@copy-ai/db';
import { createCredentialResolver } from '@copy-ai/engine';
import { createQueues, queueNamesForCollector, type QueueMap } from './queues.js';
import { CollectorRunner } from './collector.js';
import { handlePipelineJob } from './signalPipeline.js';
import { createNotifyService } from './services/notifyFanout.js';
import { setAlertNotifier } from './services/alerts.js';
import { handleEngineExecuteJob } from './engineExecute.js';
import { runPaymentPoll } from './timers/paymentPoll.js';
import { runRewardVerify } from './timers/rewardVerify.js';
import { runSubscriptionExpiry } from './timers/subscriptionExpiry.js';
import { runProfileDaily } from './timers/profileDaily.js';
import { runWithdrawVerify } from './timers/withdrawVerify.js';
import { runSourceMonitor } from './timers/sourceMonitor.js';

function exchangeFromQueue(name: string): Exchange {
  return name.replace('collector.', '').toUpperCase() as Exchange;
}

const COLLECTOR_INTERVAL_MS: Record<string, number> = {
  [QUEUE_NAMES.COLLECTOR_GATE]: 8000,
  [QUEUE_NAMES.COLLECTOR_OKX]: 5000,
  [QUEUE_NAMES.COLLECTOR_BITGET]: 5000,
  [QUEUE_NAMES.COLLECTOR_BYBIT]: 10000,
  // 币安走「页面内 fetch」通道，单请求 ~200ms，但服务端限流要求相邻请求间隔 ≥2s
  [QUEUE_NAMES.COLLECTOR_BINANCE]: 8000,
};

export async function startWorker(): Promise<{ shutdown: () => Promise<void> }> {
  const cfg = loadConfig();
  const db = createDb(cfg);
  const queues = createQueues(cfg);
  const connection = { host: cfg.REDIS_HOST, port: cfg.REDIS_PORT };
  const resolver = createCredentialResolver(db, cfg.ENC_MASTER_SECRET);
  const engineDeps = { db, getExecutor: resolver };
  const collector = new CollectorRunner(cfg, db, queues);
  const notify = createNotifyService(cfg, db);
  setAlertNotifier((input) => notify.notifyOperator(input));

  const workers: Worker[] = [];

  // 各所采集（独立队列 ≈ 独立子进程语义）
  for (const name of queueNamesForCollector()) {
    const w = new Worker(name, async () => collector.runCycle(exchangeFromQueue(name)), {
      connection, concurrency: 1,
    });
    w.on('failed', (job, err) => console.error(`[worker] ${name} 失败:`, err.message));
    workers.push(w);
  }

  // 信号管线 + 跟单执行
  const pipelineWorker = new Worker(QUEUE_NAMES.SIGNAL_PIPELINE, (job) => handlePipelineJob(db, queues, job, notify), { connection, concurrency: 5 });
  const executeWorker = new Worker(QUEUE_NAMES.ENGINE_EXECUTE, (job) => handleEngineExecuteJob(engineDeps, job), { connection, concurrency: 5 });
  workers.push(pipelineWorker, executeWorker);

  // 定时任务（repeatable job 幂等）
  const repeats: { queue: string; name: string; opts: { every?: number; pattern?: string } }[] = [
    ...queueNamesForCollector().map((name) => ({ queue: name, name: 'tick', opts: { every: COLLECTOR_INTERVAL_MS[name] ?? 5000 } })),
    { queue: QUEUE_NAMES.TIMER_PAYMENT_POLL, name: 'tick', opts: { every: 60000 } },
    { queue: QUEUE_NAMES.TIMER_REWARD_VERIFY, name: 'tick', opts: { every: 60000 } },
    { queue: QUEUE_NAMES.TIMER_WITHDRAW_VERIFY, name: 'tick', opts: { every: 60000 } },
    { queue: QUEUE_NAMES.TIMER_SUBSCRIPTION_EXPIRY, name: 'tick', opts: { every: 3600000 } },
    { queue: QUEUE_NAMES.TIMER_SOURCE_MONITOR, name: 'tick', opts: { every: 3600000 } },
    { queue: QUEUE_NAMES.TIMER_PROFILE_DAILY, name: 'tick', opts: { pattern: '0 0 * * *' } },
  ];
  for (const r of repeats) {
    await queues[r.queue].add(r.name, {}, { repeat: r.opts, removeOnComplete: 100, removeOnFail: 100 });
  }

  const timerWorkers: Worker[] = [];
  const timers: Record<string, () => Promise<void>> = {
    [QUEUE_NAMES.TIMER_PAYMENT_POLL]: () => runPaymentPoll(db, cfg),
    [QUEUE_NAMES.TIMER_REWARD_VERIFY]: () => runRewardVerify(db),
    [QUEUE_NAMES.TIMER_SUBSCRIPTION_EXPIRY]: () => runSubscriptionExpiry(db),
    [QUEUE_NAMES.TIMER_PROFILE_DAILY]: () => runProfileDaily(db, cfg),
    [QUEUE_NAMES.TIMER_WITHDRAW_VERIFY]: () => runWithdrawVerify(db, cfg),
    [QUEUE_NAMES.TIMER_SOURCE_MONITOR]: () => runSourceMonitor(db, cfg),
  };
  for (const [name, fn] of Object.entries(timers)) {
    const w = new Worker(name, async () => fn(), { connection, concurrency: 1 });
    w.on('failed', (job, err) => console.error(`[worker] ${name} 失败:`, err.message));
    timerWorkers.push(w);
  }

  console.log(`[worker] 启动完成：${workers.length} 个消费者 + ${timerWorkers.length} 个定时任务`);

  return {
    shutdown: async () => {
      await Promise.all([...workers, ...timerWorkers].map((w) => w.close()));
      await Promise.all(queueNamesForCollector().map((n) => queues[n].close()));
      await notify.close();
      await db.$client.end();
    },
  };
}

// 直接运行
if (import.meta.url === `file://${process.argv[1]?.replace(/\\/g, '/')}` || process.env.WORKER_MAIN === '1') {
  startWorker().catch((e) => {
    console.error('[worker] 启动失败:', e);
    process.exit(1);
  });
}
