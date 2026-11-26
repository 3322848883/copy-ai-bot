import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 3999;
const BASE = `http://127.0.0.1:${PORT}`;

function parseEnv(file) {
  const out = {};
  if (!fs.existsSync(file)) return out;
  for (const raw of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const idx = line.indexOf('=');
    if (idx < 0) continue;
    const k = line.slice(0, idx).trim();
    const v = line.slice(idx + 1).trim().replace(/^"(.*)"$/, '$1').replace(/^'(.*)'$/, '$1');
    if (k) out[k] = v;
  }
  return out;
}

const env = { ...process.env, ...parseEnv(path.join(root, '.env')), PORT: String(PORT), NODE_ENV: 'development' };

let stdoutBuf = '';
const child = spawn(process.execPath, ['node_modules/tsx/dist/cli.mjs', 'apps/api/src/index.ts'], {
  cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'],
});
child.stdout.on('data', (d) => { stdoutBuf += d.toString(); });
child.stderr.on('data', (d) => { stdoutBuf += d.toString(); });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitHealth(timeoutMs = 25000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try {
      const res = await fetch(`${BASE}/healthz`);
      if (res.ok) return await res.json();
    } catch { /* not up yet */ }
    await sleep(300);
  }
  throw new Error('API 未在超时时间内就绪\n' + stdoutBuf.slice(-2000));
}

const cookies = new Map();
function jar(res) {
  const set = res.headers.getSetCookie?.() ?? [];
  for (const c of set) {
    const [pair] = c.split(';');
    const idx = pair.indexOf('=');
    if (idx > 0) cookies.set(pair.slice(0, idx).trim(), pair.slice(idx + 1).trim());
  }
}
function cookieHeader() {
  return [...cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
}

async function rpc(method, pathName, input, opts = {}) {
  const isGet = method === 'GET';
  const url = isGet
    ? `${BASE}/trpc/${pathName}?input=${encodeURIComponent(JSON.stringify(input ?? {}))}`
    : `${BASE}/trpc/${pathName}`;
  const res = await fetch(url, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(cookies.size ? { cookie: cookieHeader() } : {}),
      ...(opts.headers ?? {}),
    },
    body: isGet ? undefined : JSON.stringify(input ?? {}),
    redirect: 'manual',
  });
  jar(res);
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch { body = text; }
  return { status: res.status, body, setCookie: res.headers.getSetCookie?.() ?? [] };
}

let pass = 0;
let fail = 0;
function check(name, ok, extra = '') {
  if (ok) { pass++; console.log(`  ✅ ${name}`); }
  else { fail++; console.log(`  ❌ ${name} ${extra}`); }
}

async function main() {
  console.log('[smoke] 启动 API 并等待健康检查...');
  await waitHealth();
  check('healthz 返回 ok', true);

  const email = `smoke+${Date.now()}@example.com`;
  const password = 'SmokePass123!';

  let r = await rpc('POST', 'auth.register', { email, password });
  check('auth.register 成功', r.status === 200 && r.body?.result?.data?.ok === true, JSON.stringify(r.body));

  const m = stdoutBuf.match(/code=(\d{6})/);
  check('dev 邮件打印验证码', !!m, 'stdout: ' + stdoutBuf.slice(-800));
  if (!m) throw new Error('未捕获验证码');

  r = await rpc('POST', 'auth.verify', { email, code: m[1], purpose: 'REGISTER' });
  check('auth.verify 激活并登录', r.status === 200 && r.body?.result?.data?.user?.email === email && cookies.has('access_token'), JSON.stringify(r.body));
  if (!cookies.has('access_token')) throw new Error('未获得 access_token cookie');

  r = await rpc('GET', 'user.me');
  check('user.me 返回用户', r.status === 200 && r.body?.result?.data?.email === email, JSON.stringify(r.body));

  r = await rpc('GET', 'credentials.list');
  const creds = r.body?.result?.data;
  check('credentials.list 五所占位', Array.isArray(creds) && creds.length === 5, JSON.stringify(r.body));

  r = await rpc('GET', 'strategies.list');
  check('strategies.list 公开可查', r.status === 200 && Array.isArray(r.body?.result?.data), JSON.stringify(r.body));

  r = await rpc('GET', 'admin.users.list', {});
  console.log('ADMIN STATUS=', r.status);
  check('admin 拒绝普通用户', r.status === 403 && (r.body?.error?.code === 'FORBIDDEN' || r.body?.error?.data?.code === 'FORBIDDEN'), 'status=' + r.status + ' body=' + JSON.stringify(r.body));

  r = await rpc('POST', 'auth.refresh', {});
  check('auth.refresh 旋转令牌', r.status === 200 && r.body?.result?.data?.ok === true, JSON.stringify(r.body));

  r = await rpc('POST', 'auth.logout', {});
  check('auth.logout 退出', r.status === 200 && r.body?.result?.data?.ok === true, JSON.stringify(r.body));

  console.log(`\n[smoke] 结果: ${pass} 通过, ${fail} 失败`);
  process.exitCode = fail ? 1 : 0;
}

main().catch((e) => {
  console.error('[smoke] 失败:', e.message);
  process.exitCode = 1;
}).finally(() => {
  setTimeout(() => child.kill('SIGTERM'), 300);
});
