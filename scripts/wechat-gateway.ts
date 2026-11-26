/**
 * 微信 iLink 长轮询网关
 *
 * 职责：
 *   1. 保持 bot 在线、接收私信、记录每个对话方的 context_token
 *   2. 自助绑定：收到 6 位绑定码 → 核销并写入 user_notify_channels
 *
 * 用法：
 *   npm run wechat:gateway
 *
 * 注意：同一 bot token 同时只允许一个轮询器，否则会互相抢占同步游标。
 */
import fs from 'node:fs';
import path from 'node:path';
import { and, eq, gt, isNull } from 'drizzle-orm';
import {
  extractBindCode, getUpdates, loadStore, saveStore, sendWechatText,
  type IlinkAuth, type WeixinMessage,
} from '../packages/notify/src/index.js';
import { loadConfig, uuid } from '../packages/core/src/index.js';
import { createDb, userNotifyChannels, wechatBindCodes, type DB } from '../packages/db/src/index.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const fmt = () => new Date().toLocaleString('zh-CN', { hour12: false });

function parseEnv(file: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!fs.existsSync(file)) return out;
  for (const raw of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const idx = line.indexOf('=');
    if (idx < 0) continue;
    out[line.slice(0, idx).trim()] = line.slice(idx + 1).trim().replace(/^"(.*)"$/, '$1').replace(/^'(.*)'$/, '$1');
  }
  return out;
}

function extractText(msg: WeixinMessage): string {
  const items = msg.item_list ?? [];
  return items.map((it) => it.text_item?.text ?? '').filter(Boolean).join('\n');
}

const GUIDE = '你好，这里是交易信号推送号。\n如需绑定账号：在平台「通知设置」生成 6 位绑定码，然后发给我。';

/** 处理一条私信：能绑定就绑定，否则只在首次引导 */
async function handleMessage(
  db: DB | null, auth: IlinkAuth, from: string, text: string, contextToken: string | undefined, isFirst: boolean,
): Promise<void> {
  const code = extractBindCode(text);
  if (!code) {
    if (isFirst) await sendWechatText(auth, from, GUIDE, contextToken);
    return;
  }
  if (!db) {
    await sendWechatText(auth, from, '服务暂时不可用，请稍后再试。', contextToken);
    return;
  }

  const rows = await db.select().from(wechatBindCodes)
    .where(and(
      eq(wechatBindCodes.code, code),
      isNull(wechatBindCodes.usedAt),
      gt(wechatBindCodes.expiresAt, new Date()),
    ))
    .limit(1);
  const row = rows[0];
  if (!row) {
    await sendWechatText(auth, from, '绑定码无效或已过期，请回平台重新生成。', contextToken);
    return;
  }

  // 一个微信只绑一个平台账号：先清掉该 peer 的旧绑定
  await db.delete(userNotifyChannels)
    .where(and(eq(userNotifyChannels.channel, 'WECHAT_ILINK'), eq(userNotifyChannels.endpoint, from)));
  await db.insert(userNotifyChannels).values({
    id: uuid(),
    userId: row.userId,
    channel: 'WECHAT_ILINK',
    endpoint: from,
    label: '微信',
    enabled: true,
  });
  await db.update(wechatBindCodes).set({ usedAt: new Date(), peerId: from }).where(eq(wechatBindCodes.id, row.id));
  await sendWechatText(auth, from, '✅ 绑定成功，之后信号会实时推送到这里。', contextToken);
  console.log(`[${fmt()}] 绑定成功 userId=${row.userId} peer=${from}`);
}

async function main(): Promise<void> {
  process.env = { ...parseEnv(path.resolve(process.cwd(), '.env')), ...process.env };

  const store = loadStore();
  if (!store.auth?.token) {
    console.error('未登录。请先运行：npm run wechat:login');
    process.exitCode = 1;
    return;
  }

  // DB 不可用时仍保留收消息与 context_token 记录，只是无法自助绑定
  let db: DB | null = null;
  try {
    db = createDb(loadConfig());
  } catch (e) {
    console.error(`[${fmt()}] 数据库初始化失败，绑定功能不可用：${String(e).slice(0, 120)}`);
  }

  console.log(`[${fmt()}] 网关启动 bot=${store.auth.botId}${db ? '' : '（无数据库，仅记录消息）'}`);
  console.log('等待私信…（Ctrl+C 退出）');

  let stop = false;
  let failures = 0;
  process.on('SIGINT', () => {
    stop = true;
    console.log(`\n[${fmt()}] 收到中断，保存状态后退出`);
  });

  while (!stop) {
    try {
      const resp = await getUpdates(store.auth, store.buf);
      failures = 0;

      if (resp.errcode === -14) {
        console.error(`[${fmt()}] 会话已过期（errcode=-14），请重新运行 npm run wechat:login`);
        break;
      }
      if (resp.get_updates_buf) store.buf = resp.get_updates_buf;

      for (const msg of resp.msgs ?? []) {
        const from = msg.from_user_id ?? '';
        if (!from) continue;
        const text = extractText(msg);
        const prev = store.peers[from];
        const isFirst = !prev;

        store.peers[from] = {
          ...(prev ?? { lastSeenAt: 0 }),
          contextToken: msg.context_token ?? prev?.contextToken,
          lastSeenAt: Date.now(),
          lastText: text.slice(0, 120),
        };

        console.log(`\n[${fmt()}] 新消息 from=${from}${msg.context_token ? ' (含 context_token)' : ''}`);
        if (text) console.log(`  内容：${text.slice(0, 200)}`);

        try {
          await handleMessage(db, store.auth, from, text, msg.context_token, isFirst);
        } catch (e) {
          console.error(`  处理失败：${String(e).slice(0, 160)}`);
        }
        saveStore(store);
      }

      saveStore(store);
    } catch (e) {
      failures += 1;
      console.error(`[${fmt()}] 轮询失败（连续 ${failures} 次）：${String(e).slice(0, 160)}`);
      if (failures >= 3) await sleep(30_000);
      else await sleep(2000);
    }
  }

  saveStore(store);
  console.log(`[${fmt()}] 网关退出，已记录 ${Object.keys(store.peers).length} 个对话方`);
}

main().catch((e) => {
  console.error('网关异常退出:', e);
  process.exitCode = 1;
});
