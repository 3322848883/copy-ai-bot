import { Queue } from 'bullmq';
import type { AppConfig } from '@copy-ai/core';

/** api 侧队列工厂（发布采集/信号任务；消费在 worker） */
export function getQueue(name: string, cfg: AppConfig): Queue {
  return new Queue(name, { connection: { host: cfg.REDIS_HOST, port: cfg.REDIS_PORT } });
}
