/**
 * 微信 iLink Bot 扫码登录（一次性）
 *
 * 用法：
 *   npx tsx scripts/wechat-login.ts           # 已登录则直接显示当前 bot
 *   npx tsx scripts/wechat-login.ts --force   # 强制重新扫码
 *
 * 扫码成功后把 { token, botId, baseUrl } 写入 ~/.copy-ai/wechat/wechat-ilink.json，
 * worker 与网关都从这里读取，无需环境变量。
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  ILINK_DEFAULT_BASE_URL, getBotQrCode, loadStore, pollQrCodeStatus, saveStore,
} from '../packages/notify/src/index.js';

const force = process.argv.includes('--force');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function writeQrPage(content: string): string {
  const isUrl = /^https?:/.test(content);
  const src = isUrl ? content : `data:image/png;base64,${content}`;
  const file = path.resolve(process.cwd(), 'wechat-qr.html');
  // 图片加载失败时给出直链，用手机微信打开也能完成扫码
  fs.writeFileSync(file, `<!doctype html><meta charset="utf-8">
<title>微信扫码登录</title>
<body style="font-family:-apple-system,sans-serif;text-align:center;padding:40px">
<h3>用微信扫描二维码登录 iLink Bot</h3>
<img src="${src}" style="width:260px;height:260px;border:1px solid #eee;border-radius:8px"
     onerror="this.style.display='none';document.getElementById('fb').style.display='block'">
<div id="fb" style="display:none;color:#c00;font-size:13px">
  图片未能直接显示，请用手机微信打开：<br><a href="${src}">${src}</a>
</div>
<p style="color:#888;font-size:12px;margin-top:16px">二维码过期可重新运行本脚本</p>
</body>`, 'utf8');
  return file;
}

async function main(): Promise<void> {
  const store = loadStore();
  if (store.auth?.token && !force) {
    console.log(`已登录：bot=${store.auth.botId}`);
    console.log('如需更换账号请加 --force');
    return;
  }

  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const { qrcode, qrcodeImgContent } = await getBotQrCode();
    if (!qrcode) throw new Error('未取到二维码，请检查网络能否访问 ilinkai.weixin.qq.com');

    const page = writeQrPage(qrcodeImgContent);
    console.log(`\n[第 ${attempt} 次] 二维码已生成`);
    console.log(`  页面：${page}`);
    console.log(`  原始内容：${qrcodeImgContent.slice(0, 120)}`);
    console.log('  请用手机微信扫码并在手机上确认登录…\n');

    const deadline = Date.now() + 120_000;
    while (Date.now() < deadline) {
      const st = await pollQrCodeStatus(qrcode);
      if (st.status === 'scaned') console.log('  已扫码，等待手机确认…');
      if (st.status === 'confirmed') {
        if (!st.bot_token || !st.ilink_bot_id) throw new Error('确认成功但未返回 token/bot_id');
        saveStore({
          ...store,
          auth: { token: st.bot_token, botId: st.ilink_bot_id, baseUrl: st.baseurl || ILINK_DEFAULT_BASE_URL },
        });
        console.log(`\n登录成功：bot=${st.ilink_bot_id}`);
        console.log(`扫码用户（可作为推送目标）：${st.ilink_user_id ?? '(未返回)'}`);
        console.log('凭据已保存，接下来运行：npm run wechat:gateway');
        return;
      }
      if (st.status === 'expired') {
        console.log('  二维码已过期，刷新中…');
        break;
      }
      await sleep(2000);
    }
  }
  throw new Error('二维码连续过期 3 次，请检查网络后重试');
}

main().catch((e) => {
  console.error('登录失败:', e instanceof Error ? e.message : e);
  process.exitCode = 1;
});
