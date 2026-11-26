import { mysqlTable, varchar, int, boolean, datetime, decimal, index, uniqueIndex, json, text } from 'drizzle-orm/mysql-core';
import { sql } from 'drizzle-orm';

/** 用户 */
export const users = mysqlTable('users', {
  id: varchar('id', { length: 36 }).primaryKey(),
  email: varchar('email', { length: 128 }).notNull().unique(),
  passwordHash: varchar('password_hash', { length: 200 }).notNull(),
  role: varchar('role', { length: 16 }).notNull().default('USER'),
  inviteCode: varchar('invite_code', { length: 16 }).notNull().unique(),
  inviterId: varchar('inviter_id', { length: 36 }),
  isPlatformFree: boolean('is_platform_free').notNull().default(false),
  verifiedAt: datetime('verified_at'),
  withdrawFrozen: boolean('withdraw_frozen').notNull().default(false),
  copyFrozen: boolean('copy_frozen').notNull().default(false),
  createdAt: datetime('created_at').notNull().default(sql`CURRENT_TIMESTAMP`),
  updatedAt: datetime('updated_at').notNull().default(sql`CURRENT_TIMESTAMP`),
});

export const inviteRelations = mysqlTable('invite_relations', {
  id: varchar('id', { length: 36 }).primaryKey(),
  referrerId: varchar('referrer_id', { length: 36 }).notNull(),
  inviteeId: varchar('invitee_id', { length: 36 }).notNull().unique(),
  inviteeIp: varchar('invitee_ip', { length: 64 }),
  inviteeFingerprint: varchar('invitee_fingerprint', { length: 128 }),
  createdAt: datetime('created_at').notNull().default(sql`CURRENT_TIMESTAMP`),
}, (t) => ({
  idx0: index('idx_invite_referrer').on(t.referrerId)
}));

export const refreshTokens = mysqlTable('refresh_tokens', {
  jti: varchar('jti', { length: 64 }).primaryKey(),
  userId: varchar('user_id', { length: 36 }).notNull(),
  expiresAt: datetime('expires_at').notNull(),
  rotated: boolean('rotated').notNull().default(false),
  createdAt: datetime('created_at').notNull().default(sql`CURRENT_TIMESTAMP`),
}, (t) => ({
  idx0: index('idx_refresh_user').on(t.userId)
}));

export const otpCodes = mysqlTable('otp_codes', {
  id: varchar('id', { length: 36 }).primaryKey(),
  email: varchar('email', { length: 128 }).notNull(),
  codeHash: varchar('code_hash', { length: 200 }).notNull(),
  purpose: varchar('purpose', { length: 16 }).notNull().default('REGISTER'),
  expiresAt: datetime('expires_at').notNull(),
  attempts: int('attempts').notNull().default(0),
  usedAt: datetime('used_at'),
  createdAt: datetime('created_at').notNull().default(sql`CURRENT_TIMESTAMP`),
}, (t) => ({
  idx0: index('idx_otp_email').on(t.email)
}));

/** 交易所 API 凭证（AES-256-GCM 加密） */
export const exchangeCredentials = mysqlTable('exchange_credentials', {
  id: varchar('id', { length: 36 }).primaryKey(),
  userId: varchar('user_id', { length: 36 }).notNull(),
  exchange: varchar('exchange', { length: 16 }).notNull(),
  apiKeyEnc: text('api_key_enc').notNull(),
  apiSecretEnc: text('api_secret_enc').notNull(),
  passphraseEnc: text('passphrase_enc'),
  perms: json('perms'),
  status: varchar('status', { length: 16 }).notNull().default('VALID'),
  checkedAt: datetime('checked_at'),
  createdAt: datetime('created_at').notNull().default(sql`CURRENT_TIMESTAMP`),
}, (t) => ({
  idx0: uniqueIndex('uniq_user_exchange').on(t.userId, t.exchange)
}));

/** 信号源（后台两级池） */
export const signalSources = mysqlTable('signal_sources', {
  id: varchar('id', { length: 36 }).primaryKey(),
  exchange: varchar('exchange', { length: 16 }).notNull(),
  leaderId: varchar('leader_id', { length: 128 }).notNull(),
  leaderName: varchar('leader_name', { length: 128 }).notNull(),
  pool: varchar('pool', { length: 16 }).notNull().default('PENDING'),
  status: varchar('status', { length: 16 }).notNull().default('ACTIVE'),
  visibility: varchar('visibility', { length: 16 }).notNull().default('VISIBLE'),
  metricsJson: json('metrics_json'),
  displayName: varchar('display_name', { length: 64 }),
  style: varchar('style', { length: 32 }),
  riskLevel: varchar('risk_level', { length: 16 }),
  sortFollowers: int('sort_followers').notNull().default(0),
  sort7dPnl: decimal('sort_7d_pnl', { precision: 20, scale: 8 }).notNull().default('0'),
  baselineJson: json('baseline_json'),
  baselineAt: datetime('baseline_at'),
  baselineReady: boolean('baseline_ready').notNull().default(false),
  createdAt: datetime('created_at').notNull().default(sql`CURRENT_TIMESTAMP`),
  updatedAt: datetime('updated_at').notNull().default(sql`CURRENT_TIMESTAMP`),
}, (t) => ({
  idx0: uniqueIndex('uniq_exchange_leader').on(t.exchange, t.leaderId),
  idx1: index('idx_source_pool').on(t.pool)
}));

/** 前台策略（品牌化包装） */
export const strategies = mysqlTable('strategies', {
  id: varchar('id', { length: 36 }).primaryKey(),
  sourceId: varchar('source_id', { length: 36 }).notNull().unique(),
  displayName: varchar('display_name', { length: 64 }).notNull(),
  style: varchar('style', { length: 32 }),
  riskLevel: varchar('risk_level', { length: 16 }),
  sortFollowers: int('sort_followers').notNull().default(0),
  sort7dPnl: decimal('sort_7d_pnl', { precision: 20, scale: 8 }).notNull().default('0'),
  createdAt: datetime('created_at').notNull().default(sql`CURRENT_TIMESTAMP`),
});

/** 信号流水（幂等） */
export const signalEvents = mysqlTable('signal_events', {
  id: varchar('id', { length: 36 }).primaryKey(),
  signalId: varchar('signal_id', { length: 36 }).notNull(),
  dedupeKey: varchar('dedupe_key', { length: 200 }).notNull().unique(),
  source: varchar('source', { length: 16 }).notNull(),
  mode: varchar('mode', { length: 4 }).notNull().default('A'),
  leaderId: varchar('leader_id', { length: 128 }).notNull(),
  instId: varchar('inst_id', { length: 64 }).notNull(),
  side: varchar('side', { length: 8 }).notNull(),
  action: varchar('action', { length: 8 }).notNull(),
  size: decimal('size', { precision: 30, scale: 12 }).notNull().default('0'),
  entryPrice: decimal('entry_price', { precision: 30, scale: 12 }).notNull().default('0'),
  leverage: int('leverage').notNull().default(1),
  ts: datetime('ts').notNull(),
  sourceTime: datetime('source_time'),
  ttlSec: int('ttl_sec').notNull(),
  status: varchar('status', { length: 16 }).notNull().default('RECEIVED'),
  dropReason: varchar('drop_reason', { length: 200 }),
  matchedBots: int('matched_bots').notNull().default(0),
  createdAt: datetime('created_at').notNull().default(sql`CURRENT_TIMESTAMP`),
}, (t) => ({
  idx0: index('idx_signal_source_ts').on(t.source, t.ts),
  idx1: index('idx_signal_status').on(t.status)
}));

/** 用户跟单机器人 */
export const bots = mysqlTable('bots', {
  id: varchar('id', { length: 36 }).primaryKey(),
  userId: varchar('user_id', { length: 36 }).notNull(),
  strategyId: varchar('strategy_id', { length: 36 }).notNull(),
  sourceExchange: varchar('source_exchange', { length: 16 }).notNull(),
  amountMode: varchar('amount_mode', { length: 8 }).notNull(),
  fixedAmountUsdt: decimal('fixed_amount_usdt', { precision: 20, scale: 8 }),
  percent: int('percent'),
  marginMode: varchar('margin_mode', { length: 8 }).notNull(),
  leverage: int('leverage').notNull().default(10),
  maxTotalPositionUsdt: decimal('max_total_position_usdt', { precision: 20, scale: 8 }),
  dailyMaxLossUsdt: decimal('daily_max_loss_usdt', { precision: 20, scale: 8 }),
  tpPct: decimal('tp_pct', { precision: 8, scale: 4 }),
  slPct: decimal('sl_pct', { precision: 8, scale: 4 }),
  status: varchar('status', { length: 16 }).notNull().default('ACTIVE'),
  createdAt: datetime('created_at').notNull().default(sql`CURRENT_TIMESTAMP`),
  updatedAt: datetime('updated_at').notNull().default(sql`CURRENT_TIMESTAMP`),
}, (t) => ({
  idx0: index('idx_bot_user').on(t.userId),
  idx1: index('idx_bot_strategy').on(t.strategyId)
}));

/** 机器人虚拟账本占用（隔离） */
export const botPositions = mysqlTable('bot_positions', {
  id: varchar('id', { length: 36 }).primaryKey(),
  botId: varchar('bot_id', { length: 36 }).notNull(),
  instId: varchar('inst_id', { length: 64 }).notNull(),
  side: varchar('side', { length: 8 }).notNull(),
  size: decimal('size', { precision: 30, scale: 12 }).notNull().default('0'),
  occupiedMargin: decimal('occupied_margin', { precision: 20, scale: 8 }).notNull().default('0'),
  entryPrice: decimal('entry_price', { precision: 30, scale: 12 }).notNull().default('0'),
  openTime: datetime('open_time').notNull().default(sql`CURRENT_TIMESTAMP`),
}, (t) => ({
  idx0: uniqueIndex('uniq_bot_inst_side').on(t.botId, t.instId, t.side)
}));

/** 执行订单（幂等 clientOrderId） */
export const orders = mysqlTable('orders', {
  id: varchar('id', { length: 36 }).primaryKey(),
  clientOrderId: varchar('client_order_id', { length: 128 }).notNull().unique(),
  botId: varchar('bot_id', { length: 36 }).notNull(),
  signalId: varchar('signal_id', { length: 36 }).notNull(),
  exchange: varchar('exchange', { length: 16 }).notNull(),
  instId: varchar('inst_id', { length: 64 }).notNull(),
  side: varchar('side', { length: 8 }).notNull(),
  action: varchar('action', { length: 8 }).notNull(),
  qty: decimal('qty', { precision: 30, scale: 12 }).notNull().default('0'),
  price: decimal('price', { precision: 30, scale: 12 }),
  margin: decimal('margin', { precision: 20, scale: 8 }),
  status: varchar('status', { length: 16 }).notNull().default('PENDING'),
  failReason: varchar('fail_reason', { length: 200 }),
  exOrderId: varchar('ex_order_id', { length: 128 }),
  realizedPnl: decimal('realized_pnl', { precision: 20, scale: 8 }),
  traceId: varchar('trace_id', { length: 64 }),
  createdAt: datetime('created_at').notNull().default(sql`CURRENT_TIMESTAMP`),
}, (t) => ({
  idx0: index('idx_order_bot').on(t.botId),
  idx1: index('idx_order_status').on(t.status)
}));

/** 订阅 */
export const subscriptions = mysqlTable('subscriptions', {
  id: varchar('id', { length: 36 }).primaryKey(),
  userId: varchar('user_id', { length: 36 }).notNull(),
  plan: varchar('plan', { length: 8 }).notNull(),
  status: varchar('status', { length: 16 }).notNull().default('ACTIVE'),
  expireAt: datetime('expire_at').notNull(),
  source: varchar('source', { length: 36 }),
  createdAt: datetime('created_at').notNull().default(sql`CURRENT_TIMESTAMP`),
}, (t) => ({
  idx0: index('idx_sub_user').on(t.userId),
  idx1: index('idx_sub_status_expire').on(t.status, t.expireAt)
}));

/** 支付订单（txHash 唯一防重复确认） */
export const payments = mysqlTable('payments', {
  id: varchar('id', { length: 36 }).primaryKey(),
  userId: varchar('user_id', { length: 36 }).notNull(),
  plan: varchar('plan', { length: 8 }).notNull().default('PRO'),
  chain: varchar('chain', { length: 8 }).notNull(),
  txHash: varchar('tx_hash', { length: 128 }),
  toAddress: varchar('to_address', { length: 128 }).notNull(),
  amount: decimal('amount', { precision: 20, scale: 8 }).notNull(),
  status: varchar('status', { length: 16 }).notNull().default('PENDING'),
  verifyJson: json('verify_json'),
  ip: varchar('ip', { length: 64 }),
  fingerprint: varchar('fingerprint', { length: 128 }),
  createdAt: datetime('created_at').notNull().default(sql`CURRENT_TIMESTAMP`),
}, (t) => ({
  idx0: index('idx_pay_user').on(t.userId),
  idx1: index('idx_pay_status').on(t.status),
  idx2: uniqueIndex('uniq_pay_txhash').on(t.txHash)
}));

/** 邀请奖励记录（8 态） */
export const rewardRecords = mysqlTable('reward_records', {
  id: varchar('id', { length: 36 }).primaryKey(),
  userId: varchar('user_id', { length: 36 }).notNull(),
  inviteeId: varchar('invitee_id', { length: 36 }).notNull(),
  amount: decimal('amount', { precision: 20, scale: 8 }).notNull(),
  status: varchar('status', { length: 16 }).notNull().default('VERIFYING'),
  verifyAt: datetime('verify_at'),
  sourcePaymentId: varchar('source_payment_id', { length: 36 }).notNull(),
  rollbackRef: varchar('rollback_ref', { length: 36 }),
  ip: varchar('ip', { length: 64 }),
  fingerprint: varchar('fingerprint', { length: 128 }),
  createdAt: datetime('created_at').notNull().default(sql`CURRENT_TIMESTAMP`),
}, (t) => ({
  idx0: index('idx_reward_user').on(t.userId),
  idx1: index('idx_reward_status').on(t.status)
}));

/** 流水账（只追加） */
export const balanceLedger = mysqlTable('balance_ledger', {
  id: varchar('id', { length: 36 }).primaryKey(),
  userId: varchar('user_id', { length: 36 }).notNull(),
  recordId: varchar('record_id', { length: 36 }).notNull(),
  delta: decimal('delta', { precision: 20, scale: 8 }).notNull(),
  type: varchar('type', { length: 24 }).notNull(),
  createdAt: datetime('created_at').notNull().default(sql`CURRENT_TIMESTAMP`),
}, (t) => ({
  idx0: index('idx_ledger_user').on(t.userId)
}));

/** 提现记录 */
export const withdrawals = mysqlTable('withdrawals', {
  id: varchar('id', { length: 36 }).primaryKey(),
  userId: varchar('user_id', { length: 36 }).notNull(),
  amount: decimal('amount', { precision: 20, scale: 8 }).notNull(),
  chain: varchar('chain', { length: 8 }).notNull(),
  address: varchar('address', { length: 128 }).notNull(),
  status: varchar('status', { length: 16 }).notNull().default('PENDING'),
  txHash: varchar('tx_hash', { length: 128 }),
  adminId: varchar('admin_id', { length: 36 }),
  auditNote: varchar('audit_note', { length: 200 }),
  createdAt: datetime('created_at').notNull().default(sql`CURRENT_TIMESTAMP`),
}, (t) => ({
  idx0: index('idx_wd_user').on(t.userId),
  idx1: index('idx_wd_status').on(t.status)
}));

/** 交易员画像（每日） */
export const traderProfiles = mysqlTable('trader_profiles', {
  id: varchar('id', { length: 36 }).primaryKey(),
  sourceId: varchar('source_id', { length: 36 }).notNull(),
  date: varchar('date', { length: 10 }).notNull(),
  pnl: decimal('pnl', { precision: 20, scale: 8 }).notNull().default('0'),
  winRate: decimal('win_rate', { precision: 8, scale: 6 }).notNull().default('0'),
  maxDd: decimal('max_dd', { precision: 8, scale: 6 }).notNull().default('0'),
  aum: decimal('aum', { precision: 20, scale: 8 }).notNull().default('0'),
  sharpe: decimal('sharpe', { precision: 12, scale: 6 }).notNull().default('0'),
  pnlKind: varchar('pnl_kind', { length: 16 }).notNull().default('ESTIMATED'),
  quality: varchar('quality', { length: 64 }),
  fundingFee: decimal('funding_fee', { precision: 20, scale: 8 }),
  pnlSeriesJson: json('pnl_series_json'),
  snapshotJson: json('snapshot_json'),
  createdAt: datetime('created_at').notNull().default(sql`CURRENT_TIMESTAMP`),
}, (t) => ({
  idx0: uniqueIndex('uniq_source_date').on(t.sourceId, t.date)
}));

/** CMS 运营配置（公告/友链/群入口，API 下发） */
export const cmsConfigs = mysqlTable('cms_configs', {
  key: varchar('key', { length: 64 }).primaryKey(),
  valueJson: json('value_json').notNull(),
  updatedAt: datetime('updated_at').notNull().default(sql`CURRENT_TIMESTAMP`),
});

/** 后台账号 */
export const adminUsers = mysqlTable('admin_users', {
  id: varchar('id', { length: 36 }).primaryKey(),
  userId: varchar('user_id', { length: 36 }).notNull().unique(),
  role: varchar('role', { length: 16 }).notNull().default('OPERATOR'),
  createdAt: datetime('created_at').notNull().default(sql`CURRENT_TIMESTAMP`),
});

/** 后台操作审计 */
export const adminLogs = mysqlTable('admin_logs', {
  id: varchar('id', { length: 36 }).primaryKey(),
  adminId: varchar('admin_id', { length: 36 }).notNull(),
  action: varchar('action', { length: 64 }).notNull(),
  target: varchar('target', { length: 128 }),
  payloadJson: json('payload_json'),
  createdAt: datetime('created_at').notNull().default(sql`CURRENT_TIMESTAMP`),
}, (t) => ({
  idx0: index('idx_admin_logs_time').on(t.createdAt)
}));

/** 异常监控池（支付超时/画像同步失败等） */
export const alerts = mysqlTable('alerts', {
  id: varchar('id', { length: 36 }).primaryKey(),
  type: varchar('type', { length: 32 }).notNull(),
  level: varchar('level', { length: 8 }).notNull().default('WARN'),
  message: varchar('message', { length: 300 }).notNull(),
  target: varchar('target', { length: 128 }),
  resolved: boolean('resolved').notNull().default(false),
  createdAt: datetime('created_at').notNull().default(sql`CURRENT_TIMESTAMP`),
}, (t) => ({
  idx0: index('idx_alerts_resolved').on(t.resolved)
}));

/** 用户通知渠道绑定（信号推送到飞书/企微/Telegram/邮箱） */
export const userNotifyChannels = mysqlTable('user_notify_channels', {
  id: varchar('id', { length: 36 }).primaryKey(),
  userId: varchar('user_id', { length: 36 }).notNull(),
  /** FEISHU | WECOM | TELEGRAM | EMAIL */
  channel: varchar('channel', { length: 16 }).notNull(),
  /** webhook 地址 / chat_id / 邮箱地址 */
  endpoint: varchar('endpoint', { length: 512 }).notNull(),
  /** 飞书签名密钥、Telegram bot token（AES-GCM 加密后存） */
  secretEnc: varchar('secret_enc', { length: 512 }),
  label: varchar('label', { length: 64 }),
  enabled: boolean('enabled').notNull().default(true),
  verifiedAt: datetime('verified_at'),
  createdAt: datetime('created_at').notNull().default(sql`CURRENT_TIMESTAMP`),
}, (t) => ({
  idx0: index('idx_notify_channel_user').on(t.userId)
}));

/** 微信自助绑定码（用户页面生成 → 在微信里发给 bot → 网关核销） */
export const wechatBindCodes = mysqlTable('wechat_bind_codes', {
  id: varchar('id', { length: 36 }).primaryKey(),
  userId: varchar('user_id', { length: 36 }).notNull(),
  /** 6 位数字，全局唯一（同一时刻只能存在一个有效码） */
  code: varchar('code', { length: 8 }).notNull().unique(),
  expiresAt: datetime('expires_at').notNull(),
  usedAt: datetime('used_at'),
  /** 核销后写入的微信 user_id */
  peerId: varchar('peer_id', { length: 128 }),
  createdAt: datetime('created_at').notNull().default(sql`CURRENT_TIMESTAMP`),
}, (t) => ({
  idx0: index('idx_bind_code_user').on(t.userId)
}));

/** 通知发送日志（dedupe_key 幂等去重 + 失败重试 + 审计） */
export const notifyLogs = mysqlTable('notify_logs', {
  id: varchar('id', { length: 36 }).primaryKey(),
  dedupeKey: varchar('dedupe_key', { length: 160 }).notNull().unique(),
  /** 接收用户；运营告警为 null */
  userId: varchar('user_id', { length: 36 }),
  channel: varchar('channel', { length: 16 }).notNull(),
  /** SIGNAL | ALERT | SYSTEM */
  type: varchar('type', { length: 16 }).notNull(),
  target: varchar('target', { length: 256 }).notNull(),
  title: varchar('title', { length: 200 }).notNull(),
  body: text('body'),
  /** PENDING | SENT | FAILED | SKIPPED */
  status: varchar('status', { length: 12 }).notNull().default('PENDING'),
  attempts: int('attempts').notNull().default(0),
  lastError: varchar('last_error', { length: 300 }),
  createdAt: datetime('created_at').notNull().default(sql`CURRENT_TIMESTAMP`),
  sentAt: datetime('sent_at'),
}, (t) => ({
  idx0: index('idx_notify_logs_user').on(t.userId),
  idx1: index('idx_notify_logs_time').on(t.createdAt)
}));
