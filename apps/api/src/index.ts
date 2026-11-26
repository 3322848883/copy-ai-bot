import { Redis } from 'ioredis';
import { loadConfig } from '@copy-ai/core';
import { createDb } from '@copy-ai/db';
import { createApp } from './app.js';
import { createMailer } from './mailer.js';

const cfg = loadConfig();
const db = createDb(cfg);
const mailer = createMailer(cfg);

// SSE 推送依赖 Redis pub/sub；连不上时降级为「仅站内轮询」，不影响主服务
const redis = new Redis({
  host: cfg.REDIS_HOST,
  port: cfg.REDIS_PORT,
  lazyConnect: true,
  enableOfflineQueue: false,
  maxRetriesPerRequest: 1,
});
redis.on('error', (e: Error) => console.error('[api] redis 错误:', e.message));
void redis.connect().catch(() => console.error('[api] redis 未连接，SSE 推送不可用'));

const app = createApp({ db, cfg, mailer, redis });

app.listen(cfg.PORT, () => {
  console.log(`[api] 启动完成 http://0.0.0.0:${cfg.PORT} (env=${cfg.NODE_ENV})`);
});
