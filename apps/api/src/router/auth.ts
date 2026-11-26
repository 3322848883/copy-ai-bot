import crypto from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  BusinessError, ErrorCodes, generateInviteCode, generateOtp, hashPassword, uuid,
} from '@copy-ai/core';
import { registerInput } from '@copy-ai/core';
import type { DB } from '@copy-ai/db';
import { inviteRelations, otpCodes, refreshTokens, users } from '@copy-ai/db';
import { publicProcedure, router } from '../context.js';
import type { ApiContext } from '../context.js';
import { clearAuthCookies, setAuthCookies, signAccessToken } from '../jwt.js';
import type { Mailer } from '../mailer.js';

const OTP_TTL_MS = 5 * 60 * 1000;
const OTP_MAX_ATTEMPTS = 5;

function hashOtp(code: string): string {
  return crypto.createHash('sha256').update(`otp:${code}`).digest('hex');
}

interface Ctx { db: DB; cfg: ApiContext['cfg']; mailer: Mailer; ip?: string; fingerprint?: string; res: ApiContext['res'] }

async function sendOtp(ctx: Ctx, email: string, purpose: 'REGISTER' | 'LOGIN'): Promise<void> {
  const recent = await ctx.db.select({ id: otpCodes.id }).from(otpCodes)
    .where(and(eq(otpCodes.email, email), sql`created_at > DATE_SUB(NOW(), INTERVAL 60 SECOND)`))
    .limit(1);
  if (recent[0]) throw new BusinessError(ErrorCodes.AUTH_OTP_RATELIMIT, '验证码发送过于频繁，请 1 分钟后再试');
  const code = generateOtp();
  await ctx.db.insert(otpCodes).values({
    id: uuid(), email, codeHash: hashOtp(code), purpose,
    expiresAt: new Date(Date.now() + OTP_TTL_MS), attempts: 0,
  });
  await ctx.mailer.send(email, '信号源平台验证码', `<p>您的验证码是 <b style="font-size:20px">${code}</b>，5 分钟内有效。</p>`);
}

/** 签发 access + refresh；httpOnly cookie 与响应体双下发（REST 兼容层的前端需要 localStorage 兜底） */
async function issueTokens(ctx: Ctx, userId: string, role: string): Promise<{ access: string; refresh: string }> {
  const jti = uuid();
  await ctx.db.insert(refreshTokens).values({
    jti, userId, expiresAt: new Date(Date.now() + 7 * 24 * 3600 * 1000), rotated: false,
  });
  const access = signAccessToken(ctx.cfg, userId, role);
  setAuthCookies(ctx.res, ctx.cfg, access, jti);
  return { access, refresh: jti };
}

export const authRouter = router({
  register: publicProcedure.input(registerInput).mutation(async ({ ctx, input }) => {
    const db = ctx.db;
    const email = input.email.toLowerCase();
    const existing = await db.select({ id: users.id }).from(users).where(eq(users.email, email)).limit(1);
    if (existing[0]) throw new BusinessError(ErrorCodes.AUTH_EMAIL_TAKEN, '该邮箱已注册');

    let inviterId: string | undefined;
    if (input.inviteCode) {
      const inviter = await db.select({ id: users.id }).from(users).where(eq(users.inviteCode, input.inviteCode)).limit(1);
      if (!inviter[0]) throw new BusinessError(ErrorCodes.VALIDATION_FAILED, '邀请码无效');
      inviterId = inviter[0].id;
    }

    const userId = uuid();
    let inviteCode = generateInviteCode();
    let taken = await db.select({ id: users.id }).from(users).where(eq(users.inviteCode, inviteCode)).limit(1);
    if (taken[0]) inviteCode = generateInviteCode();

    await db.transaction(async (txn) => {
      await txn.insert(users).values({
        id: userId, email, passwordHash: hashPassword(input.password), role: 'USER',
        inviteCode, inviterId: inviterId ?? null, isPlatformFree: false,
      });
      if (inviterId) {
        await txn.insert(inviteRelations).values({
          id: uuid(), referrerId: inviterId, inviteeId: userId,
          inviteeIp: ctx.ip ?? null, inviteeFingerprint: ctx.fingerprint ?? null,
        });
      }
    });

    await sendOtp(ctx, email, 'REGISTER');
    return { ok: true, message: '注册成功，验证码已发送' };
  }),

  verify: publicProcedure.input(z.object({ email: z.string().email(), code: z.string().regex(/^\d{6}$/), purpose: z.enum(['REGISTER', 'LOGIN']).default('REGISTER') })).mutation(async ({ ctx, input }) => {
    const db = ctx.db;
    const email = input.email.toLowerCase();
    const rows = await db.select().from(otpCodes)
      .where(and(eq(otpCodes.email, email), eq(otpCodes.purpose, input.purpose), sql`used_at IS NULL`))
      .orderBy(sql`created_at desc`).limit(1);
    const otp = rows[0];
    if (!otp) throw new BusinessError(ErrorCodes.AUTH_INVALID_OTP, '验证码不存在或已使用');
    if (otp.expiresAt.getTime() < Date.now()) throw new BusinessError(ErrorCodes.AUTH_OTP_EXPIRED, '验证码已过期');
    if (otp.attempts >= OTP_MAX_ATTEMPTS) throw new BusinessError(ErrorCodes.AUTH_OTP_TOO_MANY, '尝试次数过多，请重新获取');

    await db.update(otpCodes).set({ attempts: otp.attempts + 1 }).where(eq(otpCodes.id, otp.id));
    if (hashOtp(input.code) !== otp.codeHash) {
      throw new BusinessError(ErrorCodes.AUTH_INVALID_OTP, '验证码错误');
    }
    await db.update(otpCodes).set({ usedAt: new Date() }).where(eq(otpCodes.id, otp.id));

    const user = await db.select().from(users).where(eq(users.email, email)).limit(1);
    if (!user[0]) throw new BusinessError(ErrorCodes.AUTH_BAD_CREDENTIALS, '用户不存在');

    if (input.purpose === 'REGISTER' && !user[0].verifiedAt) {
      await db.update(users).set({ verifiedAt: new Date() }).where(eq(users.id, user[0].id));
    }
    if (input.purpose === 'LOGIN' && !user[0].verifiedAt) {
      throw new BusinessError(ErrorCodes.AUTH_NOT_VERIFIED, '账号未激活，请先注册并完成邮箱验证');
    }
    const tokens = await issueTokens(ctx, user[0].id, user[0].role);
    return {
      ok: true,
      user: { id: user[0].id, email: user[0].email, role: user[0].role },
      access_token: tokens.access,
      refresh_token: tokens.refresh,
    };
  }),

  login: publicProcedure.input(z.object({ email: z.string().email() })).mutation(async ({ ctx, input }) => {
    const db = ctx.db;
    const email = input.email.toLowerCase();
    const user = await db.select().from(users).where(eq(users.email, email)).limit(1);
    if (!user[0]) throw new BusinessError(ErrorCodes.AUTH_BAD_CREDENTIALS, '该邮箱未注册');
    if (!user[0].verifiedAt) throw new BusinessError(ErrorCodes.AUTH_NOT_VERIFIED, '账号未激活');
    await sendOtp(ctx, email, 'LOGIN');
    return { ok: true, message: '验证码已发送' };
  }),

  refresh: publicProcedure.mutation(async ({ ctx }) => {
    const token = ctx.req.cookies?.refresh_token as string | undefined;
    if (!token) throw new BusinessError(ErrorCodes.AUTH_UNAUTHORIZED, '缺少刷新令牌', 401);
    const rows = await ctx.db.select().from(refreshTokens).where(eq(refreshTokens.jti, token)).limit(1);
    const rt = rows[0];
    if (!rt || rt.rotated || rt.expiresAt.getTime() < Date.now()) {
      throw new BusinessError(ErrorCodes.AUTH_UNAUTHORIZED, '刷新令牌无效或已过期', 401);
    }
    const user = await ctx.db.select().from(users).where(eq(users.id, rt.userId)).limit(1);
    if (!user[0]) throw new BusinessError(ErrorCodes.AUTH_UNAUTHORIZED, '用户不存在', 401);
    await ctx.db.update(refreshTokens).set({ rotated: true }).where(eq(refreshTokens.jti, token));
    const tokens = await issueTokens(ctx, user[0].id, user[0].role);
    return { ok: true, access_token: tokens.access, refresh_token: tokens.refresh };
  }),

  logout: publicProcedure.mutation(async ({ ctx }) => {
    const token = ctx.req.cookies?.refresh_token as string | undefined;
    if (token) {
      await ctx.db.update(refreshTokens).set({ rotated: true }).where(eq(refreshTokens.jti, token));
    }
    clearAuthCookies(ctx.res);
    return { ok: true };
  }),
});
