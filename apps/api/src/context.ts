import { initTRPC, TRPCError } from '@trpc/server';
import type { CreateExpressContextOptions } from '@trpc/server/adapters/express';
import type { AppConfig } from '@copy-ai/core';
import type { DB } from '@copy-ai/db';
import { adminUsers } from '@copy-ai/db';
import { eq } from 'drizzle-orm';
import { verifyAccessToken } from './jwt.js';
import type { Mailer } from './mailer.js';

export interface ApiContext {
  req: CreateExpressContextOptions['req'];
  res: CreateExpressContextOptions['res'];
  db: DB;
  cfg: AppConfig;
  mailer: Mailer;
  user?: { id: string; role: string };
  ip?: string;
  fingerprint?: string;
}

export function createContextFactory(deps: { db: DB; cfg: AppConfig; mailer: Mailer }) {
  return ({ req, res }: CreateExpressContextOptions): ApiContext => {
    const user = verifyAccessToken(req, deps.cfg.JWT_SECRET);
    const ip = (req.headers['x-forwarded-for'] as string | undefined)?.split(',')[0]?.trim()
      || req.socket?.remoteAddress
      || undefined;
    const fingerprint = (req.headers['x-device-fingerprint'] as string | undefined) || undefined;
    return { req, res, db: deps.db, cfg: deps.cfg, mailer: deps.mailer, user, ip, fingerprint };
  };
}

const t = initTRPC.context<ApiContext>().create();

export const router = t.router;
export const publicProcedure = t.procedure;

/** 需登录 */
export const authedProcedure = t.procedure.use(({ ctx, next }) => {
  if (!ctx.user) {
    throw new TRPCError({ code: 'UNAUTHORIZED', message: '请先登录' });
  }
  return next({ ctx: { ...ctx, user: ctx.user } });
});

/** 需后台身份（admin_users 或 role=ADMIN） */
export const adminProcedure = t.procedure.use(async ({ ctx, next }) => {
  if (!ctx.user) throw new TRPCError({ code: 'UNAUTHORIZED', message: '请先登录' });
  const rows = await ctx.db.select({ id: adminUsers.id }).from(adminUsers)
    .where(eq(adminUsers.userId, ctx.user.id)).limit(1);
  if (ctx.user.role !== 'ADMIN' && !rows[0]) {
    throw new TRPCError({ code: 'FORBIDDEN', message: '无后台权限' });
  }
  return next({ ctx });
});
