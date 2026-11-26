import { Queue } from 'bullmq';
import { QUEUE_NAMES } from '@copy-ai/core';
import type { AppConfig } from '@copy-ai/core';

export type QueueMap = Record<string, Queue>;

export function queueNames(): string[] {
  return Object.values(QUEUE_NAMES);
}

export function createQueues(cfg: Pick<AppConfig, 'REDIS_HOST' | 'REDIS_PORT'>): QueueMap {
  const connection = { host: cfg.REDIS_HOST, port: cfg.REDIS_PORT };
  const map = {} as QueueMap;
  for (const name of queueNames()) {
    map[name] = new Queue(name, { connection });
  }
  return map;
}

export function queueNamesForCollector(): string[] {
  return [
    QUEUE_NAMES.COLLECTOR_GATE,
    QUEUE_NAMES.COLLECTOR_OKX,
    QUEUE_NAMES.COLLECTOR_BITGET,
    QUEUE_NAMES.COLLECTOR_BYBIT,
    QUEUE_NAMES.COLLECTOR_BINANCE,
  ];
}
