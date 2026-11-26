import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  escapeHtml, renderEmailHtml, renderMarkdown, renderTelegramHtml, renderText, signFeishu,
  sendFeishu, sendToTarget, sendWecom,
  buildTextMessage, sendWechatText, splitForWechat, loadStore, saveStore, extractBindCode,
  type NotifyMessage,
} from '@copy-ai/notify';

const msg: NotifyMessage = {
  type: 'SIGNAL',
  title: '开仓 BTC_USDT 多',
  lines: ['带单员：熬鹰资本', '价格：95000'],
  url: 'https://example.com/signals',
  ts: 1700000000000,
  dedupeKey: 'signal:abc',
};

/** 起一个本地假 webhook，返回收到的请求体 */
async function withFakeWebhook(
  reply: unknown,
  fn: (endpoint: string, getBody: () => unknown) => Promise<void>,
): Promise<void> {
  let received: unknown = null;
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      received = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(reply));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;
  try {
    await fn(`http://127.0.0.1:${port}/hook`, () => received);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
}

describe('通知渲染', () => {
  it('纯文本含标题、正文与详情链接', () => {
    const text = renderText(msg);
    expect(text).toContain('开仓 BTC_USDT 多');
    expect(text).toContain('带单员：熬鹰资本');
    expect(text).toContain('https://example.com/signals');
  });

  it('markdown 用引用块与链接语法', () => {
    const md = renderMarkdown(msg);
    expect(md).toContain('**开仓 BTC_USDT 多**');
    expect(md).toContain('> 价格：95000');
    expect(md).toContain('[查看详情](https://example.com/signals)');
  });

  it('Telegram HTML 转义尖括号，避免 parse_mode 报错', () => {
    const html = renderTelegramHtml({ ...msg, title: '<script>x</script>', lines: ['a & b'] });
    expect(html).toContain('&lt;script&gt;x&lt;/script&gt;');
    expect(html).toContain('a &amp; b');
    expect(html).not.toContain('<script>');
  });

  it('邮件 HTML 转义正文且含链接', () => {
    const html = renderEmailHtml({ ...msg, lines: ['<b>加粗</b>'] });
    expect(html).toContain('&lt;b&gt;加粗&lt;/b&gt;');
    expect(html).toContain('href="https://example.com/signals"');
  });

  it('escapeHtml 覆盖四个敏感字符', () => {
    expect(escapeHtml('<a href="x">&</a>')).toBe('&lt;a href=&quot;x&quot;&gt;&amp;&lt;/a&gt;');
  });
});

describe('飞书签名', () => {
  it('以 timestamp\\nsecret 为 key 生成 44 位 base64', () => {
    const sign = signFeishu('1599360473', 'demo-secret');
    expect(sign).toMatch(/^[A-Za-z0-9+/]{43}=$/);
  });

  it('timestamp 或 secret 变化即签名变化（防 key 顺序写错）', () => {
    const a = signFeishu('1599360473', 's1');
    const b = signFeishu('1599360474', 's1');
    const c = signFeishu('1599360473', 's2');
    expect(a).not.toBe(b);
    expect(a).not.toBe(c);
  });
});

describe('渠道投递', () => {
  it('企微请求体为 markdown 消息', async () => {
    await withFakeWebhook({ errcode: 0, errmsg: 'ok' }, async (endpoint, getBody) => {
      const res = await sendWecom({ channel: 'WECOM', endpoint }, msg);
      expect(res.ok).toBe(true);
      const body = getBody() as { msgtype: string; markdown: { content: string } };
      expect(body.msgtype).toBe('markdown');
      expect(body.markdown.content).toContain('带单员：熬鹰资本');
    });
  });

  it('企微 errcode 非 0 视为失败并带回原因', async () => {
    await withFakeWebhook({ errcode: 93000, errmsg: 'invalid webhook url' }, async (endpoint) => {
      const res = await sendWecom({ channel: 'WECOM', endpoint }, msg);
      expect(res.ok).toBe(false);
      expect(res.error).toContain('93000');
    });
  });

  it('飞书 text 消息在配置密钥时附带签名', async () => {
    await withFakeWebhook({ code: 0, msg: 'success' }, async (endpoint, getBody) => {
      const res = await sendFeishu({ channel: 'FEISHU', endpoint, secret: 'sign-key' }, msg);
      expect(res.ok).toBe(true);
      const body = getBody() as { msg_type: string; timestamp: string; sign: string; content: { text: string } };
      expect(body.msg_type).toBe('text');
      expect(body.timestamp).toMatch(/^\d{10}$/);
      expect(body.sign).toHaveLength(44);
      expect(body.content.text).toContain('开仓 BTC_USDT 多');
    });
  });

  it('飞书未配密钥时不带签名字段', async () => {
    await withFakeWebhook({ code: 0 }, async (endpoint, getBody) => {
      await sendFeishu({ channel: 'FEISHU', endpoint }, msg);
      const body = getBody() as Record<string, unknown>;
      expect(body.sign).toBeUndefined();
    });
  });

  it('空 endpoint 一律跳过（不发起请求）', async () => {
    expect((await sendWecom({ channel: 'WECOM', endpoint: '' }, msg)).skipped).toBe(true);
    expect((await sendFeishu({ channel: 'FEISHU', endpoint: '' }, msg)).skipped).toBe(true);
  });

  it('SSE / 未知渠道由 sendToTarget 跳过（推送走 Redis 通道）', async () => {
    expect((await sendToTarget({ channel: 'SSE', endpoint: 'x' }, msg)).skipped).toBe(true);
  });

  it('SMTP 未配置时邮件跳过而非失败', async () => {
    const res = await sendToTarget({ channel: 'EMAIL', endpoint: 'u@example.com' }, msg, {});
    expect(res.ok).toBe(true);
    expect(res.skipped).toBe(true);
  });
});

describe('微信 iLink（个人微信）', () => {
  it('文本消息体符合 iLink 协议', () => {
    const m = buildTextMessage({ token: 't', botId: 'bot@im.bot' }, 'user@im.wechat', '开仓 BTC', 'ctx-1');
    expect(m.from_user_id).toBe('bot@im.bot');
    expect(m.to_user_id).toBe('user@im.wechat');
    expect(m.message_type).toBe(2);
    expect(m.message_state).toBe(2);
    expect(m.context_token).toBe('ctx-1');
    expect(m.item_list).toEqual([{ type: 1, text_item: { text: '开仓 BTC' } }]);
  });

  it('无 context_token 时不带该字段（服务端仍可送达）', () => {
    const m = buildTextMessage({ token: 't', botId: 'b' }, 'u', 'x');
    expect('context_token' in m).toBe(false);
  });

  it('超长消息按段落切分且不超过 4000 字', () => {
    const long = Array.from({ length: 60 }, (_, i) => `第 ${i} 段` + 'x'.repeat(80)).join('\n\n');
    const parts = splitForWechat(long);
    expect(parts.length).toBeGreaterThan(1);
    for (const p of parts) expect(p.length).toBeLessThanOrEqual(4000);
    expect(parts.join('')).not.toMatch(/\s{10,}/);
  });

  it('发送时带 ilink 鉴权头为 Bearer token', async () => {
    let seenHeaders: Record<string, string | string[] | undefined> = {};
    let seenBody: { msg?: Record<string, unknown> } = {};
    const server = http.createServer((req, res) => {
      seenHeaders = req.headers;
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        seenBody = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ret: 0 }));
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as { port: number }).port;
    try {
      const res = await sendWechatText(
        { token: 'tok-1', botId: 'bot@im.bot', baseUrl: `http://127.0.0.1:${port}/` },
        'user@im.wechat', 'hello', 'ctx-9',
      );
      expect(res.ok).toBe(true);
      expect(seenHeaders.authorizationtype).toBe('ilink_bot_token');
      expect(seenHeaders.authorization).toBe('Bearer tok-1');
      expect(seenHeaders['x-wechat-uin']).toBeTruthy();
      expect(seenBody.msg?.to_user_id).toBe('user@im.wechat');
      expect(seenBody.msg?.context_token).toBe('ctx-9');
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it('未登录时 WECHAT_ILINK 渠道跳过而非失败', async () => {
    const res = await sendToTarget({ channel: 'WECHAT_ILINK', endpoint: 'u@im.wechat' }, msg);
    expect(res.ok).toBe(true);
    expect(res.skipped).toBe(true);
  });

  it('凭据与 context_token 可持久化并读回', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wechat-store-'));
    saveStore({
      auth: { token: 'tok', botId: 'bot@im.bot' },
      buf: 'cursor-1',
      peers: { 'user@im.wechat': { contextToken: 'ctx-1', lastSeenAt: 1700000000000, lastText: 'hi' } },
    }, dir);
    const store = loadStore(dir);
    expect(store.auth?.token).toBe('tok');
    expect(store.buf).toBe('cursor-1');
    expect(store.peers['user@im.wechat']?.contextToken).toBe('ctx-1');
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('存储文件缺失时返回空初始值', () => {
    const dir = path.join(os.tmpdir(), `wechat-missing-${Date.now()}`);
    const store = loadStore(dir);
    expect(store.buf).toBe('');
    expect(store.auth).toBeUndefined();
    expect(Object.keys(store.peers)).toHaveLength(0);
  });
});

describe('微信自助绑定码', () => {
  it('纯数字消息即绑定码', () => {
    expect(extractBindCode('123456')).toBe('123456');
  });

  it('容忍空格与中文标点', () => {
    expect(extractBindCode('  绑定码：654321 ')).toBe('654321');
    expect(extractBindCode('我的码是123456，谢谢')).toBe('123456');
  });

  it('7 位及以上不误匹配', () => {
    expect(extractBindCode('1234567')).toBeNull();
    expect(extractBindCode('订单 20241126001')).toBeNull();
  });

  it('无数字返回 null', () => {
    expect(extractBindCode('你好')).toBeNull();
    expect(extractBindCode('')).toBeNull();
  });
});
