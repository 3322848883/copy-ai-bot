export * from './types.js';
export {
  renderText, renderMarkdown, renderTelegramHtml, renderEmailHtml, escapeHtml, signFeishu,
  sendFeishu, sendWecom, sendTelegram, sendEmail,
} from './channels.js';
export type { SmtpOptions } from './channels.js';
export * from './wechat.js';

import type { ChannelTarget, NotifyMessage, SendResult } from './types.js';
import { SKIPPED } from './types.js';
import { renderText, sendFeishu, sendWecom, sendTelegram, sendEmail, type SmtpOptions } from './channels.js';
import { sendWechatText, splitForWechat, type IlinkAuth } from './wechat.js';

/**
 * 按目标渠道分发；未知渠道跳过。
 * @param wechat 微信 iLink 凭据（未传时 WECHAT_ILINK 视为未登录）
 */
export async function sendToTarget(
  target: ChannelTarget,
  msg: NotifyMessage,
  smtp: SmtpOptions = {},
  wechat?: IlinkAuth,
): Promise<SendResult> {
  switch (target.channel) {
    case 'FEISHU': return sendFeishu(target, msg);
    case 'WECOM': return sendWecom(target, msg);
    case 'TELEGRAM': return sendTelegram(target, msg);
    case 'EMAIL': return sendEmail(smtp, target.endpoint, msg);
    case 'WECHAT_ILINK': {
      if (!wechat) return { ok: true, skipped: true, error: '微信 iLink 未登录' };
      const parts = splitForWechat(renderText(msg));
      for (let i = 0; i < parts.length; i += 1) {
        if (i > 0) await new Promise((r) => setTimeout(r, 300));
        const res = await sendWechatText(wechat, target.endpoint, parts[i] ?? '', target.contextToken);
        if (!res.ok) return res;
      }
      return { ok: true };
    }
    case 'SSE': return SKIPPED;
    default: return SKIPPED;
  }
}
