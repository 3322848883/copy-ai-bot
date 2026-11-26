import { drizzle } from 'drizzle-orm/mysql2';
import mysql from 'mysql2/promise';
import type { AppConfig } from '@copy-ai/core';
import * as schema from './schema.js';

export * from './schema.js';

export type DB = ReturnType<typeof createDb>;

export function createDb(cfg: Pick<AppConfig, 'DB_HOST' | 'DB_PORT' | 'DB_USER' | 'DB_PASSWORD' | 'DB_NAME'>) {
  const pool = mysql.createPool({
    host: cfg.DB_HOST,
    port: cfg.DB_PORT,
    user: cfg.DB_USER,
    password: cfg.DB_PASSWORD,
    database: cfg.DB_NAME,
    charset: 'utf8mb4',
    waitForConnections: true,
    connectionLimit: 10,
    timezone: 'Z',
  });
  return drizzle(pool, { schema, mode: 'default' });
}
