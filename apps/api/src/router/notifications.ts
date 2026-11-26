import { z } from 'zod';
import { and, desc, eq, isNull } from 'drizzle-orm';
import { TRPCError } from '@trpc/server';
import { encrypt, decrypt, uuid } from '@copy-ai/core';
import { notifyLogs, userNotifyChannels, wechatBindCodes } from '@copy-ai/db';
import { sendToTarget, loadStore, type ChannelTarget, type NotifyMessage } from '@copy-ai/notify';
import { authedProcedure, router } from '../context.js';

const CHANNEL = z.enum(['FEISHU', 'WECOM', 'TELEGRAM', 'EMAIL', 'WECHAT_ILINK']);
const MAX_PER_CHANNEL = 3;

const upsertInput = z.object({
  id: z.string().length(36).optional(),
  channel: CHANNEL,
  endpoint: z.string().min(1).max(512),
  secret: z.string().max(512).optional(),
  label: z.string().max(64).optional(),
  enabled: z.boolean().optional(),
}).superRefine((v, ctx) => {
  if (v.channel === 'FEISHU' && !/^https:\/\/open\.feishu\.cn\//.test(v.endpoint)) {
    ctx.addIssue({ code: 'custom', path: ['endpoint'], message: '飞书请填 open.feishu.cn 的机器人 webhook' });
  }
  if (v.channel === 'WECOM' && !/^https:\/\/qyapi\.weixin\.qq\.com\//.test(v.endpoint)) {
    ctx.addIssue({ code: 'custom', path: ['endpoint'], message: '企微请填 qyapi.weixin.qq.com 的群机器人 webhook' });
  }
  if (v.channel === 'TELEGRAM' && !v.secret) {
    ctx.addIssue({ code: 'custom', path: ['secret'], message: 'Telegram 需要 bot token' });
  }
  if (v.channel === 'EMAIL' && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v.endpoint)) {
    ctx.addIssue({ code: 'custom', path: ['endpoint'], message: '邮箱格式不正确' });
  }
  if (v.channel === 'WECHAT_ILINK' && !/^[A-Za-z0-9._@-]{4,128}$/.test(v.endpoint)) {
    ctx.addIssue({ code: 'custom', path: ['endpoint'], message: '请填微信网关里显示的 user_id（形如 xxx@im.wechat）' });
  }
});

/** 脱敏：webhook 里的 token / access_token 参数遮蔽 */
function maskEndpoint(channel: string, endpoint: string): string {
  if (channel === 'EMAIL') {
    const at = endpoint.indexOf('@');
    return at > 0 ? `${endpoint.slice(0, 2)}***${endpoint.slice(at)}` : '***';
  }
  return endpoint.replace(/([?&](?:access_token|key|token|secret)=)[^&]+/gi, '$1***');
}

export const notificationsRouter = router({
  /** 我的推送渠道（secret 不返回） */
  listChannels: authedProcedure.query(async ({ ctx }) => {
    const rows = await ctx.db.select().from(userNotifyChannels)
      .where(eq(userNotifyChannels.userId, ctx.user.id));
    return {
      sse: { channel: 'SSE' as const, available: true, note: '站内实时推送（打开页面即生效，无需配置）' },
      channels: rows.map((r) => ({
        id: r.id,
        channel: r.channel,
        endpoint: maskEndpoint(r.channel, r.endpoint),
        label: r.label,
        enabled: r.enabled,
        hasSecret: Boolean(r.secretEnc),
        verifiedAt: r.verifiedAt?.toISOString() ?? null,
        createdAt: r.createdAt.toISOString(),
      })),
    };
  }),

  /** 生成 6 位微信绑定码（10 分钟有效；重复生成会使旧码失效） */
  createWechatBindCode: authedProcedure.mutation(async ({ ctx }) => {
    const userId = ctx.user.id;
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000);

    await ctx.db.update(wechatBindCodes).set({ usedAt: new Date() })
      .where(and(eq(wechatBindCodes.userId, userId), isNull(wechatBindCodes.usedAt)));

    for (let i = 0; i < 5; i += 1) {
      const code = String(Math.floor(100000 + Math.random() * 900000));
      try {
        await ctx.db.insert(wechatBindCodes).values({ id: uuid(), userId, code, expiresAt });
        return { code, expiresAt: expiresAt.toISOString(), expireSeconds: 600 };
      } catch {
        // code 唯一索引冲突，换一个重试
      }
    }
    throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: '生成绑定码失败，请重试' });
  }),

  /** 新增 / 修改绑定 */
  upsertChannel: authedProcedure.input(upsertInput).mutation(async ({ ctx, input }) => {
    const secretEnc = input.secret ? encrypt(input.secret, ctx.cfg.ENC_MASTER_SECRET) : undefined;

    if (input.id) {
      const rows = await ctx.db.select({ id: userNotifyChannels.id }).from(userNotifyChannels)
        .where(and(eq(userNotifyChannels.id, input.id), eq(userNotifyChannels.userId, ctx.user.id))).limit(1);
      if (!rows[0]) throw new TRPCError({ code: 'NOT_FOUND', message: '渠道不存在' });
      await ctx.db.update(userNotifyChannels).set({
        channel: input.channel,
        endpoint: input.endpoint,
        label: input.label ?? null,
        enabled: input.enabled ?? true,
        ...(secretEnc ? { secretEnc } : {}),
      }).where(eq(userNotifyChannels.id, input.id));
      return { id: input.id };
    }

    const existing = await ctx.db.select({ id: userNotifyChannels.id }).from(userNotifyChannels)
      .where(and(eq(userNotifyChannels.userId, ctx.user.id), eq(userNotifyChannels.channel, input.channel)));
    if (existing.length >= MAX_PER_CHANNEL) {
      throw new TRPCError({ code: 'BAD_REQUEST', message: `${input.channel} 最多绑定 ${MAX_PER_CHANNEL} 个` });
    }
    const id = uuid();
    await ctx.db.insert(userNotifyChannels).values({
      id,
      userId: ctx.user.id,
      channel: input.channel,
      endpoint: input.endpoint,
      secretEnc: secretEnc ?? null,
      label: input.label ?? null,
      enabled: input.enabled ?? true,
    });
    return { id };
  }),

  removeChannel: authedProcedure.input(z.object({ id: z.string().length(36) })).mutation(async ({ ctx, input }) => {
    await ctx.db.delete(userNotifyChannels)
      .where(and(eq(userNotifyChannels.id, input.id), eq(userNotifyChannels.userId, ctx.user.id)));
    return { ok: true };
  }),

  /** 发一条测试消息；成功则记录 verifiedAt */
  test: authedProcedure.input(z.object({ id: z.string().length(36) })).mutation(async ({ ctx, input }) => {
    const rows = await ctx.db.select().from(userNotifyChannels)
      .where(and(eq(userNotifyChannels.id, input.id), eq(userNotifyChannels.userId, ctx.user.id))).limit(1);
    const row = rows[0];
    if (!row) throw new TRPCError({ code: 'NOT_FOUND', message: '渠道不存在' });

    const target: ChannelTarget = {
      channel: row.channel as ChannelTarget['channel'],
      endpoint: row.endpoint,
      secret: row.secretEnc ? decrypt(row.secretEnc, ctx.cfg.ENC_MASTER_SECRET) : undefined,
    };
    const msg: NotifyMessage = {
      type: 'SYSTEM',
      title: '通知测试',
      lines: ['这是一条来自信号源平台的测试消息', `渠道：${row.channel}`],
      ts: Date.now(),
      dedupeKey: `test:${row.id}:${Date.now()}`,
    };
    const res = await sendToTarget(target, msg, {
      host: ctx.cfg.SMTP_HOST, port: ctx.cfg.SMTP_PORT,
      user: ctx.cfg.SMTP_USER, pass: ctx.cfg.SMTP_PASS, from: ctx.cfg.MAIL_FROM,
    }, row.channel === 'WECHAT_ILINK' ? loadStore().auth : undefined);
    if (res.ok && !res.skipped) {
      await ctx.db.update(userNotifyChannels).set({ verifiedAt: new Date() }).where(eq(userNotifyChannels.id, row.id));
    }
    return { ok: res.ok && !res.skipped, error: res.error ?? null };
  }),

  /** 最近发送记录（排查用） */
  logs: authedProcedure.input(z.object({ limit: z.number().int().min(1).max(50).optional() }).optional())
    .query(async ({ ctx, input }) => {
      const rows = await ctx.db.select({
        id: notifyLogs.id, channel: notifyLogs.channel, type: notifyLogs.type,
        title: notifyLogs.title, status: notifyLogs.status, lastError: notifyLogs.lastError,
        createdAt: notifyLogs.createdAt, sentAt: notifyLogs.sentAt,
      }).from(notifyLogs)
        .where(eq(notifyLogs.userId, ctx.user.id))
        .orderBy(desc(notifyLogs.createdAt))
        .limit(input?.limit ?? 20);
      return rows.map((r) => ({
        ...r,
        createdAt: r.createdAt.toISOString(),
        sentAt: r.sentAt?.toISOString() ?? null,
      }));
    }),
});
