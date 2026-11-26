import type { Request, Response } from 'express';
import type { Redis } from 'ioredis';
import type { AppConfig } from '@copy-ai/core';
import { verifyAccessToken } from './jwt.js';

const HEARTBEAT_MS = 25000;

/**
 * SSE 推送端点：GET /api/events
 * 认证走 access_token（cookie 或 Bearer）；订阅 Redis 频道 notify:user:{userId}，
 * worker 产生信号后 publish，这里实时转发给在线前端。
 * 客户端可用 EventSource（带 cookie）或 fetch + ReadableStream（带 Bearer）。
 */
export function createSseHandler(cfg: AppConfig, redis: Redis) {
  return async (req: Request, res: Response): Promise<void> => {
    // EventSource 无法自定义请求头：允许 ?token= 注入（等价于 Bearer）
    const queryToken = typeof req.query.token === 'string' ? req.query.token : undefined;
    if (queryToken && !req.headers.authorization) {
      req.headers.authorization = `Bearer ${queryToken}`;
    }
    const user = verifyAccessToken(req, cfg.JWT_SECRET);
    if (!user) {
      res.status(401).json({ error: { code: 'UNAUTHORIZED', message: '请先登录' } });
      return;
    }

    const channel = `notify:user:${user.id}`;
    // 独立订阅连接（订阅模式下该连接不能执行其他命令）
    const sub = redis.duplicate({ maxRetriesPerRequest: 1 });
    // Redis 不可用时 subscribe 会长时间挂起，这里 3s 兜底
    const subscribed = await Promise.race([
      sub.subscribe(channel).then(() => true).catch(() => false),
      new Promise<boolean>((r) => setTimeout(() => r(false), 3000)),
    ]);
    if (!subscribed) {
      sub.disconnect();
      res.status(503).json({ error: { code: 'PUSH_UNAVAILABLE', message: '推送通道暂不可用' } });
      return;
    }

    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    res.write('retry: 3000\n\n');
    res.write('event: ready\ndata: {"ok":true}\n\n');

    sub.on('message', (_ch: string, payload: string) => {
      res.write(`event: notify\ndata: ${payload}\n\n`);
    });

    const heartbeat = setInterval(() => {
      res.write(': ping\n\n');
    }, HEARTBEAT_MS);

    req.on('close', () => {
      clearInterval(heartbeat);
      sub.unsubscribe(channel).catch(() => undefined);
      sub.quit().catch(() => undefined);
    });
  };
}
