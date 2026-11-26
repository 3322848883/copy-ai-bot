import crypto from 'node:crypto';
import nodemailer from 'nodemailer';
import type { ChannelTarget, NotifyMessage, SendResult } from './types.js';
import { SKIPPED } from './types.js';

const TIMEOUT_MS = 8000;

/** 纯文本渲染（飞书 text 消息） */
export function renderText(msg: NotifyMessage): string {
  const parts = [msg.title, ...msg.lines];
  if (msg.url) parts.push(`详情：${msg.url}`);
  return parts.join('\n');
}

/** Markdown 渲染（企微 markdown 消息） */
export function renderMarkdown(msg: NotifyMessage): string {
  const parts = [`**${msg.title}**`, ...msg.lines.map((l) => `> ${l}`)];
  if (msg.url) parts.push(`[查看详情](${msg.url})`);
  return parts.join('\n');
}

export function escapeHtml(input: string): string {
  return input.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** Telegram 受限 HTML（仅 b/i/a/code/pre） */
export function renderTelegramHtml(msg: NotifyMessage): string {
  const parts = [`<b>${escapeHtml(msg.title)}</b>`, ...msg.lines.map((l) => escapeHtml(l))];
  if (msg.url) parts.push(`<a href="${escapeHtml(msg.url)}">查看详情</a>`);
  return parts.join('\n');
}

/** 邮件 HTML */
export function renderEmailHtml(msg: NotifyMessage): string {
  const lines = msg.lines.map((l) => `<p style="margin:4px 0;color:#333">${escapeHtml(l)}</p>`).join('');
  const link = msg.url
    ? `<p style="margin-top:16px"><a href="${escapeHtml(msg.url)}" style="color:#2563eb">查看详情</a></p>`
    : '';
  return `<div style="font-family:-apple-system,Segoe UI,sans-serif;max-width:560px">
  <h3 style="margin:0 0 12px;font-size:16px;color:#111">${escapeHtml(msg.title)}</h3>
  ${lines}${link}
  <p style="margin-top:20px;font-size:12px;color:#999">${new Date(msg.ts).toLocaleString('zh-CN', { hour12: false })}</p>
</div>`;
}

/**
 * 飞书自定义机器人签名：以 `${timestamp}\n${secret}` 为 key，对空串做 HmacSHA256。
 * 文档：https://open.feishu.cn/document/client-docs/bot-v3/add-custom-bot
 */
export function signFeishu(timestamp: string, secret: string): string {
  return crypto.createHmac('sha256', `${timestamp}\n${secret}`).update('').digest('base64');
}

function pick(obj: unknown, key: string): unknown {
  return obj != null && typeof obj === 'object' ? (obj as Record<string, unknown>)[key] : undefined;
}

/** POST JSON，超时兜底；错误一律转 SendResult，不抛 */
async function postJson(
  url: string,
  body: unknown,
  judge: (parsed: unknown) => string | null,
): Promise<SendResult> {
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const text = await res.text();
    if (!res.ok) return { ok: false, error: `HTTP ${res.status} ${text.slice(0, 200)}` };
    let parsed: unknown = null;
    try { parsed = JSON.parse(text); } catch { /* 非 JSON 视为成功 */ }
    const problem = parsed == null ? null : judge(parsed);
    return problem ? { ok: false, error: problem.slice(0, 300) } : { ok: true };
  } catch (e) {
    return { ok: false, error: String(e).slice(0, 300) };
  }
}

export async function sendFeishu(target: ChannelTarget, msg: NotifyMessage): Promise<SendResult> {
  if (!target.endpoint) return SKIPPED;
  const body: Record<string, unknown> = { msg_type: 'text', content: { text: renderText(msg) } };
  if (target.secret) {
    const timestamp = Math.floor(Date.now() / 1000).toString();
    body.timestamp = timestamp;
    body.sign = signFeishu(timestamp, target.secret);
  }
  return postJson(target.endpoint, body, (parsed) => {
    const code = pick(parsed, 'code');
    if (code === 0 || code === undefined) return null;
    return `飞书 code=${String(code)} msg=${String(pick(parsed, 'msg') ?? '')}`;
  });
}

export async function sendWecom(target: ChannelTarget, msg: NotifyMessage): Promise<SendResult> {
  if (!target.endpoint) return SKIPPED;
  return postJson(target.endpoint, { msgtype: 'markdown', markdown: { content: renderMarkdown(msg) } }, (parsed) => {
    const errcode = pick(parsed, 'errcode');
    if (errcode === 0 || errcode === undefined) return null;
    return `企微 errcode=${String(errcode)} errmsg=${String(pick(parsed, 'errmsg') ?? '')}`;
  });
}

/** target.endpoint = chat_id，target.secret = bot token */
export async function sendTelegram(target: ChannelTarget, msg: NotifyMessage): Promise<SendResult> {
  if (!target.endpoint || !target.secret) return SKIPPED;
  const url = `https://api.telegram.org/bot${target.secret}/sendMessage`;
  return postJson(
    url,
    { chat_id: target.endpoint, text: renderTelegramHtml(msg), parse_mode: 'HTML', disable_web_page_preview: true },
    (parsed) => (pick(parsed, 'ok') === true ? null : `telegram ${String(pick(parsed, 'description') ?? 'failed')}`),
  );
}

export interface SmtpOptions {
  host?: string;
  port?: number | string;
  user?: string;
  pass?: string;
  from?: string;
}

let transporter: { key: string; t: nodemailer.Transporter } | null = null;

function getTransporter(smtp: SmtpOptions): nodemailer.Transporter {
  const key = `${smtp.host}:${smtp.port}:${smtp.user ?? ''}`;
  if (transporter?.key === key) return transporter.t;
  const t = nodemailer.createTransport({
    host: smtp.host,
    port: Number(smtp.port ?? 465),
    secure: Number(smtp.port ?? 465) === 465,
    auth: smtp.user ? { user: smtp.user, pass: smtp.pass ?? '' } : undefined,
  });
  transporter = { key, t };
  return t;
}

export async function sendEmail(smtp: SmtpOptions, to: string, msg: NotifyMessage): Promise<SendResult> {
  if (!to) return SKIPPED;
  if (!smtp.host) return { ok: true, skipped: true, error: 'SMTP 未配置' };
  try {
    await getTransporter(smtp).sendMail({
      from: smtp.from ?? smtp.user ?? 'noreply@localhost',
      to,
      subject: msg.title,
      html: renderEmailHtml(msg),
    });
    return { ok: true };
  } catch (e) {
    return { ok: false, error: String(e).slice(0, 300) };
  }
}
