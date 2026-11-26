import mysql from 'mysql2/promise';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function parseEnv(file) {
  const out = {};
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

const env = { ...process.env, ...parseEnv(path.join(root, '.env')) };
const email = process.argv[2];
if (!email) {
  console.error('用法: node scripts/create-admin.mjs <email>');
  process.exit(1);
}

const conn = await mysql.createConnection({
  host: env.DB_HOST ?? '127.0.0.1',
  port: Number(env.DB_PORT ?? 3306),
  user: env.DB_USER ?? 'copyai',
  password: env.DB_PASSWORD ?? 'copyai_pass',
  database: env.DB_NAME ?? 'copy_ai',
});

const [rows] = await conn.execute('SELECT id FROM users WHERE email = ?', [email.toLowerCase()]);
if (!rows[0]) {
  console.error(`用户不存在: ${email}（请先注册）`);
  await conn.end();
  process.exit(1);
}
const [existing] = await conn.execute('SELECT id FROM admin_users WHERE user_id = ?', [rows[0].id]);
if (existing[0]) {
  console.log(`已是后台账号: ${email}`);
} else {
  await conn.execute('INSERT INTO admin_users (id, user_id, role) VALUES (?, ?, ?)', [
    crypto.randomUUID(), rows[0].id, 'OPERATOR',
  ]);
  console.log(`已授予后台权限: ${email}`);
}
await conn.end();
