import { z } from 'zod';

/** 环境变量校验（缺失必填项直接抛错，避免带病启动） */
const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().default(3000),
  API_PUBLIC_URL: z.string().default('http://localhost:3000'),
  JWT_SECRET: z.string().min(16),
  JWT_ACCESS_TTL: z.string().default('2h'),
  JWT_REFRESH_TTL: z.string().default('7d'),
  DB_HOST: z.string().default('127.0.0.1'),
  DB_PORT: z.coerce.number().default(3306),
  DB_USER: z.string().default('copyai'),
  DB_PASSWORD: z.string().default('copyai_pass'),
  DB_NAME: z.string().default('copy_ai'),
  REDIS_HOST: z.string().default('127.0.0.1'),
  REDIS_PORT: z.coerce.number().default(6379),
  SMTP_HOST: z.string().optional(),
  SMTP_PORT: z.coerce.number().optional(),
  SMTP_USER: z.string().optional(),
  SMTP_PASS: z.string().optional(),
  MAIL_FROM: z.string().default('noreply@copy-ai.local'),
  ENC_MASTER_SECRET: z.string().min(16),
  HD_WALLET_SEED: z.string().min(16),
  GATE_PROXY: z.string().optional(),
  GATE_COLLECT_MODE: z.enum(['auto', 'browser', 'direct']).default('auto'),
  GATE_LOCALE: z.string().default('zh-CN'),
  BINANCE_PROXY: z.string().optional(),
  BINANCE_COLLECT_MODE: z.enum(['auto', 'browser', 'direct']).default('auto'),
  BINANCE_LOCALE: z.string().default('zh-CN'),
  BINANCE_BROWSER_PATH: z.string().optional(),
  BINANCE_PROBE_LEADER_ID: z.string().default('5075281354358777856'),
  COLLECTOR_OKX_ENABLED: z.string().default('true').transform((v) => v === 'true'),
  COLLECTOR_GATE_ENABLED: z.string().default('true').transform((v) => v === 'true'),
  COLLECTOR_BITGET_ENABLED: z.string().default('true').transform((v) => v === 'true'),
  COLLECTOR_BYBIT_ENABLED: z.string().default('false').transform((v) => v === 'true'),
  COLLECTOR_BINANCE_ENABLED: z.string().default('false').transform((v) => v === 'true'),
  TRONGRID_API_KEY: z.string().optional(),
  BSCSCAN_API_KEY: z.string().optional(),
  ETHERSCAN_API_KEY: z.string().optional(),
  PLATFORM_WALLET_TRC20: z.string().optional(),
  PLATFORM_WALLET_BEP20: z.string().optional(),
});

export type AppConfig = z.infer<typeof envSchema>;

let cached: AppConfig | null = null;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  if (cached) return cached;
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    const missing = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`配置校验失败: ${missing}`);
  }
  cached = parsed.data;
  return cached;
}

export function resetConfig(): void {
  cached = null;
}
