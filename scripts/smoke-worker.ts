import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from '../packages/core/src/index.js';
import { createDb } from '../packages/db/src/index.js';
import { alerts } from '../packages/db/src/schema.js';
import { eq } from 'drizzle-orm';

const root = path.resolve(__dirname, '..');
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
const env = { ...process.env, ...parseEnv(path.join(root, '.env')), NODE_ENV: 'development' };
process.env = env;
const cfg = loadConfig();
const db = createDb(cfg);

let buf = '';
const child = spawn(process.execPath, ['node_modules/tsx/dist/cli.mjs', 'packages/worker/src/main.ts'], {
  cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'],
});
child.stdout.on('data', (d) => { buf += d.toString(); });
child.stderr.on('data', (d) => { buf += d.toString(); });

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0;
const check = (name: string, ok: boolean, extra = '') => { if (ok) { pass++; console.log(`  ✅ ${name}`); } else { fail++; console.log(`  ❌ ${name} ${extra}`); } };

async function main() {
  await sleep(14000);
  check('worker 输出启动完成日志（7 消费者 + 6 定时任务）', /启动完成：7 个消费者/.test(buf), buf.slice(-1200));
  check('worker 未崩溃退出', child.exitCode === null, `exitCode=${child.exitCode}`);
  check('连接 Redis 无 ECONNREFUSED', !/ECONNREFUSED/.test(buf), buf.slice(-1200));

  const downAlerts = await db.select({ id: alerts.id, type: alerts.type, target: alerts.target, message: alerts.message })
    .from(alerts).where(eq(alerts.type, 'COLLECTOR_DOWN')).orderBy(alerts.createdAt).limit(10);
  check('采集不可用已写告警（COLLECTOR_DOWN）', downAlerts.length >= 1,
    `count=${downAlerts.length} samples=${downAlerts.map((a) => a.target).join(',')}`);
  for (const a of downAlerts.slice(0, 3)) console.log(`      [alert] ${a.target}: ${a.message}`);

  console.log(`\n[smoke-worker] 结果: ${pass} 通过, ${fail} 失败`);
  child.kill('SIGTERM');
  setTimeout(() => child.kill('SIGKILL'), 1500);
  await db.$client.end();
  process.exit(fail ? 1 : 0);
}
main();
