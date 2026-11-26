import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { SendResult } from './types.js';

/**
 * 腾讯 iLink Bot API 客户端（个人微信，参考 Hermes Agent 的实现）。
 *
 * 端点（除二维码为 GET，其余均为 POST JSON）：
 *   ilink/bot/getupdates        长轮询收消息
 *   ilink/bot/sendmessage       发消息
 *   ilink/bot/get_bot_qrcode    扫码登录：取二维码
 *   ilink/bot/get_qrcode_status 扫码登录：轮询扫码结果
 *
 * 鉴权头：Authorization: Bearer <bot_token> + AuthorizationType: ilink_bot_token
 * 主动推送必须回传对端的 context_token（对方近期给 bot 发过消息才有；
 * 缺失时服务端通常仍可送达，但会话连续性依赖它）。
 */

export const ILINK_DEFAULT_BASE_URL = 'https://ilinkai.weixin.qq.com';
const BOT_TYPE = '3';
const CHANNEL_VERSION = 'standalone-0.1.0';
const API_TIMEOUT_MS = 15_000;
const LONG_POLL_TIMEOUT_MS = 35_000;

/** 消息内容类型 */
const ITEM_TEXT = 1;
const MSG_TYPE_BOT = 2;
const MSG_STATE_FINISH = 2;

export interface IlinkAuth {
  token: string;
  /** bot 账号 id，形如 a5ace6fd482e@im.bot */
  botId: string;
  baseUrl?: string;
}

export interface WeixinMessage {
  from_user_id?: string;
  to_user_id?: string;
  message_type?: number;
  message_state?: number;
  context_token?: string;
  item_list?: { type?: number; text_item?: { text?: string } }[];
}

export interface GetUpdatesResp {
  ret?: number;
  errcode?: number;
  errmsg?: string;
  msgs?: WeixinMessage[];
  get_updates_buf?: string;
  longpolling_timeout_ms?: number;
}

export interface QRCodeStatus {
  status: 'wait' | 'scaned' | 'confirmed' | 'expired';
  bot_token?: string;
  ilink_bot_id?: string;
  baseurl?: string;
  ilink_user_id?: string;
}

function buildHeaders(token?: string): Record<string, string> {
  const uin = crypto.randomBytes(4).readUInt32BE(0);
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    AuthorizationType: 'ilink_bot_token',
    'X-WECHAT-UIN': Buffer.from(String(uin), 'utf-8').toString('base64'),
  };
  if (token?.trim()) headers.Authorization = `Bearer ${token.trim()}`;
  return headers;
}

function normalizeBase(baseUrl?: string): string {
  const base = baseUrl ?? ILINK_DEFAULT_BASE_URL;
  return base.endsWith('/') ? base : `${base}/`;
}

async function postJson<T>(
  baseUrl: string | undefined,
  endpoint: string,
  body: unknown,
  token?: string,
  timeoutMs = API_TIMEOUT_MS,
): Promise<T> {
  const url = new URL(endpoint, normalizeBase(baseUrl));
  const res = await fetch(url.toString(), {
    method: 'POST',
    headers: buildHeaders(token),
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`iLink ${endpoint} HTTP ${res.status}: ${text.slice(0, 200)}`);
  return (text ? JSON.parse(text) : {}) as T;
}

/** 取二维码（扫码登录第一步） */
export async function getBotQrCode(baseUrl?: string): Promise<{ qrcode: string; qrcodeImgContent: string }> {
  const url = new URL(`ilink/bot/get_bot_qrcode?bot_type=${BOT_TYPE}`, normalizeBase(baseUrl));
  const res = await fetch(url.toString(), { signal: AbortSignal.timeout(API_TIMEOUT_MS) });
  const text = await res.text();
  if (!res.ok) throw new Error(`iLink get_bot_qrcode HTTP ${res.status}: ${text.slice(0, 200)}`);
  const parsed = JSON.parse(text) as { qrcode?: string; qrcode_img_content?: string };
  return { qrcode: parsed.qrcode ?? '', qrcodeImgContent: parsed.qrcode_img_content ?? '' };
}

/** 轮询扫码状态；客户端超时视为 wait */
export async function pollQrCodeStatus(qrcode: string, baseUrl?: string): Promise<QRCodeStatus> {
  const url = new URL(`ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(qrcode)}`, normalizeBase(baseUrl));
  try {
    const res = await fetch(url.toString(), {
      headers: { 'iLink-App-ClientVersion': '1' },
      signal: AbortSignal.timeout(LONG_POLL_TIMEOUT_MS),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`iLink get_qrcode_status HTTP ${res.status}: ${text.slice(0, 200)}`);
    return JSON.parse(text) as QRCodeStatus;
  } catch (e) {
    if (e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError')) return { status: 'wait' };
    throw e;
  }
}

/** 长轮询收消息；超时返回空批次（正常行为） */
export async function getUpdates(auth: IlinkAuth, buf: string): Promise<GetUpdatesResp> {
  try {
    return await postJson<GetUpdatesResp>(
      auth.baseUrl, 'ilink/bot/getupdates',
      { get_updates_buf: buf, base_info: { channel_version: CHANNEL_VERSION } },
      auth.token, LONG_POLL_TIMEOUT_MS,
    );
  } catch (e) {
    if (e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError')) {
      return { ret: 0, msgs: [], get_updates_buf: buf };
    }
    throw e;
  }
}

/** 构造一条文本消息 */
export function buildTextMessage(auth: IlinkAuth, toUserId: string, text: string, contextToken?: string): WeixinMessage {
  return {
    from_user_id: auth.botId,
    to_user_id: toUserId,
    message_type: MSG_TYPE_BOT,
    message_state: MSG_STATE_FINISH,
    ...(contextToken ? { context_token: contextToken } : {}),
    item_list: [{ type: ITEM_TEXT, text_item: { text } }],
  };
}

/** 发送文本；返回 SendResult（不抛错） */
export async function sendWechatText(
  auth: IlinkAuth, toUserId: string, text: string, contextToken?: string,
): Promise<SendResult> {
  if (!auth.token || !auth.botId || !toUserId) return { ok: true, skipped: true };
  try {
    const resp = await postJson<{ ret?: number; errmsg?: string }>(
      auth.baseUrl, 'ilink/bot/sendmessage',
      { msg: buildTextMessage(auth, toUserId, text, contextToken), base_info: { channel_version: CHANNEL_VERSION } },
      auth.token,
    );
    if (resp.ret === 0 || resp.ret === undefined) return { ok: true };
    return { ok: false, error: `iLink ret=${resp.ret} ${resp.errmsg ?? ''}`.slice(0, 300) };
  } catch (e) {
    return { ok: false, error: String(e).slice(0, 300) };
  }
}

/** 微信单条消息上限，超出按段落切分（间隔由调用方控制） */
export const WECHAT_MAX_CHARS = 4000;

/**
 * 从消息文本中提取 6 位自助绑定码。
 * 容忍前后空格与中文标点；不做 7 位及以上的误匹配。
 */
export function extractBindCode(text: string): string | null {
  const m = text.match(/(?<!\d)(\d{6})(?!\d)/);
  return m?.[1] ?? null;
}

export function splitForWechat(text: string): string[] {
  if (text.length <= WECHAT_MAX_CHARS) return [text];
  const chunks: string[] = [];
  let rest = text;
  while (rest.length > WECHAT_MAX_CHARS) {
    const slice = rest.slice(0, WECHAT_MAX_CHARS);
    const cut = Math.max(slice.lastIndexOf('\n\n'), slice.lastIndexOf('\n'));
    const at = cut > WECHAT_MAX_CHARS * 0.6 ? cut : WECHAT_MAX_CHARS;
    chunks.push(rest.slice(0, at));
    rest = rest.slice(at).replace(/^\n+/, '');
  }
  if (rest) chunks.push(rest);
  return chunks;
}

// ---------------------------------------------------------------------------
// 凭据与 context_token 持久化
// ---------------------------------------------------------------------------

export interface WechatPeer {
  contextToken?: string;
  lastSeenAt: number;
  lastText?: string;
  nickname?: string;
}

export interface WechatStoreData {
  auth?: IlinkAuth;
  buf: string;
  peers: Record<string, WechatPeer>;
}

const STORE_FILE = 'wechat-ilink.json';

export function defaultStoreDir(): string {
  return process.env.WECHAT_ILINK_STORE_DIR
    || path.join(process.env.USERPROFILE || process.env.HOME || '.', '.copy-ai', 'wechat');
}

export function loadStore(dir = defaultStoreDir()): WechatStoreData {
  const file = path.join(dir, STORE_FILE);
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<WechatStoreData>;
    return { auth: raw.auth, buf: raw.buf ?? '', peers: raw.peers ?? {} };
  } catch {
    return { buf: '', peers: {} };
  }
}

export function saveStore(data: WechatStoreData, dir = defaultStoreDir()): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, STORE_FILE), JSON.stringify(data, null, 2), 'utf8');
}
