import { createHash } from 'node:crypto';
import { Redis } from 'ioredis';
import { eq } from 'drizzle-orm';
import { decrypt, mergeCmsConfigs, uuid, type AppConfig } from '@copy-ai/core';
import { cmsConfigs, notifyLogs, userNotifyChannels, type DB } from '@copy-ai/db';
import {
  loadStore, renderText, sendToTarget,
  type ChannelTarget, type IlinkAuth, type NotifyMessage, type SmtpOptions,
} from '@copy-ai/notify';

/** 用户级 SSE 频道；API 侧订阅同名频道 */
export const userEventChannel = (userId: string): string => `notify:user:${userId}`;

const ACTION_CN: Record<string, string> = { OPEN: '开仓', ADD: '加仓', REDUCE: '减仓', CLOSE: '平仓' };

export interface SignalNotifyInput {
  signalId: string;
  leaderName: string;
  instId: string;
  side: string;
  action: string;
  size: string;
  entryPrice: string;
  leverage: number;
  /** 交易所成交时间（毫秒） */
  sourceTime: number;
  userIds: string[];
}

export interface OperatorNotifyInput {
  type: string;
  level: string;
  message: string;
  target?: string;
}

export interface NotifyService {
  notifySignal(input: SignalNotifyInput): Promise<void>;
  notifyOperator(input: OperatorNotifyInput): Promise<void>;
  close(): Promise<void>;
}

function str(obj: unknown, key: string): string {
  const v = obj != null && typeof obj === 'object' ? (obj as Record<string, unknown>)[key] : undefined;
  return typeof v === 'string' ? v : '';
}

function strArray(obj: unknown, key: string): string[] {
  const v = obj != null && typeof obj === 'object' ? (obj as Record<string, unknown>)[key] : undefined;
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.length > 0) : [];
}

/**
 * 通知服务：用户信号 + 运营告警。
 * 所有投递均 best-effort —— 失败只落 notify_logs，绝不影响主业务链路。
 */
export function createNotifyService(cfg: AppConfig, db: DB): NotifyService {
  let redis: Redis | null = null;
  let connecting: Promise<void> | null = null;
  const smtp: SmtpOptions = {
    host: cfg.SMTP_HOST, port: cfg.SMTP_PORT, user: cfg.SMTP_USER, pass: cfg.SMTP_PASS, from: cfg.MAIL_FROM,
  };

  async function publish(userId: string, msg: NotifyMessage): Promise<void> {
    try {
      if (!redis) redis = new Redis({ host: cfg.REDIS_HOST, port: cfg.REDIS_PORT, lazyConnect: true, maxRetriesPerRequest: 1 });
      if (redis.status !== 'ready') {
        // 并发信号复用同一个连接 promise，避免 "already connecting"
        if (!connecting) {
          connecting = redis.connect().catch(() => undefined).finally(() => { connecting = null; });
        }
        await connecting;
      }
      if (redis.status === 'ready') await redis.publish(userEventChannel(userId), JSON.stringify(msg));
    } catch {
      // SSE 属增强能力，Redis 不可用不影响站内数据
    }
  }

  /** 落日志（dedupe 唯一键）+ 发送 + 回写状态 */
  async function deliver(target: ChannelTarget, msg: NotifyMessage, userId: string | null): Promise<void> {
    const dedupeKey = `h:${createHash('sha256')
      .update(`${msg.dedupeKey}|${userId ?? 'op'}|${target.channel}|${target.endpoint}`)
      .digest('hex')}`;
    const id = uuid();
    try {
      await db.insert(notifyLogs).values({
        id, dedupeKey, userId, channel: target.channel, type: msg.type,
        target: target.endpoint.slice(0, 256), title: msg.title.slice(0, 200),
        body: renderText(msg).slice(0, 4000), status: 'PENDING',
      });
    } catch {
      return; // 唯一键冲突 = 已投递过
    }
    // 微信 iLink：bot 凭据与对端 context_token 由 wechat-gateway 写入本地存储
    const wechatStore = target.channel === 'WECHAT_ILINK' ? loadStore() : null;
    const wechatAuth: IlinkAuth | undefined = wechatStore?.auth?.token ? wechatStore.auth : undefined;
    const res = await sendToTarget(target, msg, smtp, wechatAuth);
    try {
      await db.update(notifyLogs).set({
        status: res.skipped ? 'SKIPPED' : res.ok ? 'SENT' : 'FAILED',
        attempts: 1,
        lastError: res.error?.slice(0, 300) ?? null,
        sentAt: res.ok ? new Date() : null,
      }).where(eq(notifyLogs.id, id));
    } catch {
      // 状态回写失败不影响业务
    }
  }

  /** 读取用户已绑定且启用的渠道 */
  async function loadUserTargets(userId: string): Promise<ChannelTarget[]> {
    const rows = await db.select().from(userNotifyChannels)
      .where(eq(userNotifyChannels.userId, userId));
    const out: ChannelTarget[] = [];
    const wechatPeers = rows.some((r) => r.channel === 'WECHAT_ILINK') ? loadStore().peers : {};
    for (const r of rows) {
      if (!r.enabled) continue;
      let secret: string | undefined;
      if (r.secretEnc) {
        try { secret = decrypt(r.secretEnc, cfg.ENC_MASTER_SECRET); } catch { secret = undefined; }
      }
      out.push({
        channel: r.channel as ChannelTarget['channel'],
        endpoint: r.endpoint,
        secret,
        ...(r.channel === 'WECHAT_ILINK' ? { contextToken: wechatPeers[r.endpoint]?.contextToken } : {}),
      });
    }
    return out;
  }

  async function notifySignal(input: SignalNotifyInput): Promise<void> {
    if (input.userIds.length === 0) return;
    const action = ACTION_CN[input.action] ?? input.action;
    const msg: NotifyMessage = {
      type: 'SIGNAL',
      title: `${action} ${input.instId} ${input.side === 'LONG' ? '多' : '空'}`,
      lines: [
        `带单员：${input.leaderName}`,
        `价格：${input.entryPrice}`,
        `数量：${input.size}`,
        `杠杆：${input.leverage}x`,
        `成交时间：${new Date(input.sourceTime).toLocaleString('zh-CN', { hour12: false })}`,
      ],
      url: `${cfg.API_PUBLIC_URL}/signals`,
      ts: Date.now(),
      dedupeKey: `signal:${input.signalId}`,
    };

    // 去重同一用户（多机器人同策略）
    for (const userId of [...new Set(input.userIds)]) {
      await publish(userId, msg);
      const targets = await loadUserTargets(userId);
      for (const t of targets) await deliver(t, msg, userId);
    }
  }

  async function notifyOperator(input: OperatorNotifyInput): Promise<void> {
    let targets: ChannelTarget[] = [];
    try {
      const rows = await db.select({ key: cmsConfigs.key, valueJson: cmsConfigs.valueJson })
        .from(cmsConfigs).where(eq(cmsConfigs.key, 'notifyOperator'));
      const op = mergeCmsConfigs(rows).notifyOperator as Record<string, unknown>;
      const feishuObj = op.feishu;
      const wecomObj = op.wecom;
      const tgObj = op.telegram;
      const emailObj = op.email;

      const feishuWebhook = str(feishuObj, 'webhook');
      if (feishuWebhook) targets.push({ channel: 'FEISHU', endpoint: feishuWebhook, secret: str(feishuObj, 'secret') || undefined });

      const wecomWebhook = str(wecomObj, 'webhook');
      if (wecomWebhook) targets.push({ channel: 'WECOM', endpoint: wecomWebhook });

      const botToken = str(tgObj, 'botToken');
      const chatId = str(tgObj, 'chatId');
      if (botToken && chatId) targets.push({ channel: 'TELEGRAM', endpoint: chatId, secret: botToken });

      for (const to of strArray(emailObj, 'to')) targets.push({ channel: 'EMAIL', endpoint: to });
    } catch {
      return;
    }
    if (targets.length === 0) return;

    const msg: NotifyMessage = {
      type: 'ALERT',
      title: `[${input.level}] ${input.type}`,
      lines: [input.message, ...(input.target ? [`对象：${input.target}`] : [])],
      url: cfg.API_PUBLIC_URL,
      ts: Date.now(),
      dedupeKey: `alert:${input.type}:${input.target ?? ''}:${input.message.slice(0, 60)}`,
    };
    for (const t of targets) await deliver(t, msg, null);
  }

  return {
    notifySignal,
    notifyOperator,
    close: async () => {
      if (redis) await redis.quit().catch(() => undefined);
    },
  };
}
