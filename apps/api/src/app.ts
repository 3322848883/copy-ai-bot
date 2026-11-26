import crypto from 'node:crypto';
import express from 'express';
import type { NextFunction, Request, Response } from 'express';
import cookieParser from 'cookie-parser';
import cors from 'cors';
import { TRPCError } from '@trpc/server';
import { createExpressMiddleware } from '@trpc/server/adapters/express';
import { ZodError } from 'zod';
import { BusinessError, isBusinessError } from '@copy-ai/core';
import type { AppConfig } from '@copy-ai/core';
import type { DB } from '@copy-ai/db';
import { createContextFactory } from './context.js';
import { appRouter } from './router/index.js';
import { mountV1 } from './compat/v1.js';
import type { Mailer } from './mailer.js';
import { createSseHandler } from './sse.js';
import type { Redis } from 'ioredis';

export interface AppDeps {
  db: DB;
  cfg: AppConfig;
  mailer: Mailer;
  redis: Redis;
}

export function createApp(deps: AppDeps): express.Express {
  const app = express();
  app.use(cors({
    origin: deps.cfg.API_PUBLIC_URL,
    credentials: true,
  }));
  app.use(express.json({ limit: '1mb' }));
  app.use(cookieParser());

  // requestId + 结构化日志
  app.use((req: Request, res: Response, next: NextFunction) => {
    const requestId = (req.headers['x-request-id'] as string) || crypto.randomUUID();
    res.setHeader('x-request-id', requestId);
    (req as Request & { requestId?: string }).requestId = requestId;
    next();
  });

  app.get('/healthz', (_req, res) => {
    res.json({ ok: true, service: 'copy-ai-api', time: new Date().toISOString() });
  });

  // 实时推送（SSE）：信号产生后由 worker publish，这里转发给在线用户
  app.get('/api/events', createSseHandler(deps.cfg, deps.redis));

  app.use('/trpc', createExpressMiddleware({
    router: appRouter,
    createContext: createContextFactory(deps),
  }));

  // 前台 REST 兼容层（apps/web 使用 /v1/* 契约）
  mountV1(app, deps);

  // 统一错误中间件：业务错误码 + 用户可读中文 + requestId
  app.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
    const requestId = (req as Request & { requestId?: string }).requestId ?? 'unknown';
    if (err instanceof TRPCError) {
      return res.status(err.code === 'UNAUTHORIZED' ? 401 : err.code === 'FORBIDDEN' ? 403 : 400).json({
        error: { code: err.code, message: err.message, requestId },
      });
    }
    if (err instanceof ZodError) {
      return res.status(400).json({
        error: { code: 'VALIDATION_FAILED', message: '参数校验失败', details: err.issues, requestId },
      });
    }
    if (isBusinessError(err)) {
      const be = err as BusinessError;
      return res.status(be.status).json({ error: { code: be.code, message: be.message, details: be.details, requestId } });
    }
    console.error(`[api] unhandled error requestId=${requestId}`, err);
    return res.status(500).json({ error: { code: 'INTERNAL', message: '服务器内部错误', requestId } });
  });

  return app;
}
