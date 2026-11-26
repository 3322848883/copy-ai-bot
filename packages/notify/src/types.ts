/**
 * 通知抽象：统一消息 → 各渠道渲染。
 * 设计原则：渠道失败绝不抛错（通知是旁路），统一返回 SendResult 由调用方记日志。
 */

export type NotifyChannel = 'FEISHU' | 'WECOM' | 'TELEGRAM' | 'EMAIL' | 'WECHAT_ILINK' | 'SSE';

export const NOTIFY_CHANNELS: readonly NotifyChannel[] = ['FEISHU', 'WECOM', 'TELEGRAM', 'EMAIL', 'WECHAT_ILINK', 'SSE'];

export type NotifyType = 'SIGNAL' | 'ALERT' | 'SYSTEM';

/** 统一消息体；各渠道自行渲染 */
export interface NotifyMessage {
  type: NotifyType;
  title: string;
  lines: string[];
  /** 点击跳转的前端地址 */
  url?: string;
  /** 毫秒时间戳 */
  ts: number;
  /** 幂等键：同键重复发送由 notify_logs 拦截 */
  dedupeKey: string;
}

/** 单个投递目标 */
export interface ChannelTarget {
  channel: NotifyChannel;
  /** webhook 地址 / chat_id / 邮箱 / 微信 ilink user_id */
  endpoint: string;
  /** 飞书签名密钥 / Telegram bot token */
  secret?: string;
  /** 微信 iLink：对端会话上下文 token（对方发过消息才有） */
  contextToken?: string;
}

export interface SendResult {
  ok: boolean;
  /** 渠道未配置或主动跳过（不算失败） */
  skipped?: boolean;
  error?: string;
}

export const SKIPPED: SendResult = { ok: true, skipped: true };
