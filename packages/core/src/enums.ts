/** 交易所枚举 */
export const EXCHANGES = ['BINANCE', 'OKX', 'BYBIT', 'GATE', 'BITGET'] as const;
export type Exchange = (typeof EXCHANGES)[number];

/** 信号动作（需求 2.4：开仓/加仓/减仓/平仓，方向由 side 表达） */
export const ACTIONS = ['OPEN', 'ADD', 'REDUCE', 'CLOSE'] as const;
export type Action = (typeof ACTIONS)[number];

export const SIDES = ['LONG', 'SHORT'] as const;
export type Side = (typeof SIDES)[number];

/** 信号采集模式：A=公开采集，B=小号 WebSocket（预留） */
export const SIGNAL_MODES = ['A', 'B'] as const;
export type SignalMode = (typeof SIGNAL_MODES)[number];

/** 后台两级信号池 */
export const SOURCE_POOLS = ['PENDING', 'ADDED'] as const;
export type SourcePool = (typeof SOURCE_POOLS)[number];

export const SOURCE_STATUSES = ['INACTIVE', 'ACTIVE', 'PAUSED'] as const;
export type SourceStatus = (typeof SOURCE_STATUSES)[number];

export const SOURCE_VISIBILITIES = ['VISIBLE', 'HIDDEN'] as const;
export type SourceVisibility = (typeof SOURCE_VISIBILITIES)[number];

export const SIGNAL_STATUSES = ['RECEIVED', 'DROPPED', 'MATCHED', 'EXECUTED', 'FAILED'] as const;
export type SignalStatus = (typeof SIGNAL_STATUSES)[number];

export const BOT_STATUSES = ['ACTIVE', 'PAUSED', 'DISABLED'] as const;
export type BotStatus = (typeof BOT_STATUSES)[number];

export const AMOUNT_MODES = ['FIXED', 'PERCENT'] as const;
export type AmountMode = (typeof AMOUNT_MODES)[number];

export const MARGIN_MODES = ['ISOLATED', 'CROSS'] as const;
export type MarginMode = (typeof MARGIN_MODES)[number];

export const ORDER_STATUSES = ['PENDING', 'SUBMITTED', 'FILLED', 'FAILED', 'CANCELLED'] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

export const PLAN_TYPES = ['TRIAL', 'PRO'] as const;
export type PlanType = (typeof PLAN_TYPES)[number];

export const SUBSCRIPTION_STATUSES = ['ACTIVE', 'EXPIRED', 'CANCELLED'] as const;
export type SubscriptionStatus = (typeof SUBSCRIPTION_STATUSES)[number];

export const PAYMENT_CHAINS = ['TRC20', 'BEP20', 'ERC20'] as const;
export type PaymentChain = (typeof PAYMENT_CHAINS)[number];

export const PAYMENT_STATUSES = ['PENDING', 'CONFIRMED', 'TIMEOUT', 'MANUAL'] as const;
export type PaymentStatus = (typeof PAYMENT_STATUSES)[number];

/** 奖励记录 8 态状态机（需求 7.2） */
export const REWARD_STATUSES = [
  'VERIFYING', 'WITHDRAWABLE', 'WITHDRAWING', 'PAID',
  'FROZEN', 'CANCELLED', 'PAY_FAILED', 'ROLLED_BACK',
] as const;
export type RewardStatus = (typeof REWARD_STATUSES)[number];

export const WITHDRAWAL_STATUSES = [
  'PENDING', 'APPROVED', 'PAYING', 'PAID', 'FAILED', 'REJECTED', 'REFUNDED',
] as const;
export type WithdrawalStatus = (typeof WITHDRAWAL_STATUSES)[number];

export const USER_ROLES = ['USER', 'ADMIN'] as const;
export type UserRole = (typeof USER_ROLES)[number];

/** 盈亏数据分级：OFFICIAL=交易所官方口径，ESTIMATED=页面估算（必须带 quality 说明） */
export const PNL_KINDS = ['OFFICIAL', 'ESTIMATED'] as const;
export type PnlKind = (typeof PNL_KINDS)[number];

/** CMS 运营配置键（公告/友链/群入口/通知渠道） */
export const CMS_CONFIG_KEYS = ['announcements', 'friendLinks', 'groupEntries', 'notifyOperator'] as const;
export type CmsConfigKey = (typeof CMS_CONFIG_KEYS)[number];

export const LEDGER_TYPES = ['REWARD_CREDIT', 'REWARD_VERIFY', 'REWARD_FREEZE', 'REWARD_RELEASE', 'REWARD_ROLLBACK', 'WITHDRAW_HOLD', 'WITHDRAW_RELEASE'] as const;
export type LedgerType = (typeof LEDGER_TYPES)[number];

/** 订阅价格（USDT） */
export const PLAN_PRICE: Record<PlanType, number> = { TRIAL: 5, PRO: 19.9 };
export const PLAN_DURATION_DAYS = 30;
export const TRIAL_LIMIT_PER_USER = 1;
export const WITHDRAW_MIN_USDT = 5;
export const REWARD_RATE = 0.1;
export const REWARD_VERIFY_HOURS = 24;
export const PAYMENT_TIMEOUT_MIN = 30;
export const SIGNAL_TTL_MODE_A_SEC = 10;
export const SIGNAL_TTL_MODE_B_SEC = 5;
export const MAX_SLIPPAGE = 0.01;
export const SIGNAL_MIN_WIN_RATE = 0.55;
export const SIGNAL_MAX_DRAWDOWN = 0.3;
export const SIGNAL_MIN_LEAD_DAYS = 30;

/** 业务错误码（AUTH、CRED、SIGNAL、BOT、PAY、REWARD、WITHDRAW、ADMIN 前缀） */
export const ErrorCodes = {
  AUTH_EMAIL_TAKEN: 'AUTH_EMAIL_TAKEN',
  AUTH_INVALID_OTP: 'AUTH_INVALID_OTP',
  AUTH_OTP_EXPIRED: 'AUTH_OTP_EXPIRED',
  AUTH_OTP_TOO_MANY: 'AUTH_OTP_TOO_MANY',
  AUTH_UNAUTHORIZED: 'AUTH_UNAUTHORIZED',
  AUTH_FORBIDDEN: 'AUTH_FORBIDDEN',
  AUTH_BAD_CREDENTIALS: 'AUTH_BAD_CREDENTIALS',
  CRED_BAD_EXCHANGE: 'CRED_BAD_EXCHANGE',
  CRED_VALIDATION_FAILED: 'CRED_VALIDATION_FAILED',
  CRED_WITHDRAW_PERM_DENIED: 'CRED_WITHDRAW_PERM_DENIED',
  CRED_TRADE_PERM_REQUIRED: 'CRED_TRADE_PERM_REQUIRED',
  CRED_EXISTS: 'CRED_EXISTS',
  CRED_NOT_FOUND: 'CRED_NOT_FOUND',
  SIGNAL_NOT_FOUND: 'SIGNAL_NOT_FOUND',
  SOURCE_NOT_FOUND: 'SOURCE_NOT_FOUND',
  SOURCE_NOT_ADDED: 'SOURCE_NOT_ADDED',
  BOT_NOT_FOUND: 'BOT_NOT_FOUND',
  BOT_PAUSED: 'BOT_PAUSED',
  BOT_EXCHANGE_MISMATCH: 'BOT_EXCHANGE_MISMATCH',
  BOT_INSUFFICIENT_BALANCE: 'BOT_INSUFFICIENT_BALANCE',
  BOT_MAX_POSITION_EXCEEDED: 'BOT_MAX_POSITION_EXCEEDED',
  BOT_DAILY_LOSS_BREACH: 'BOT_DAILY_LOSS_BREACH',
  BOT_SLIPPAGE_EXCEEDED: 'BOT_SLIPPAGE_EXCEEDED',
  BOT_COIN_MISMATCH: 'BOT_COIN_MISMATCH',
  BOT_NOT_ACTIVE: 'BOT_NOT_ACTIVE',
  PAY_REQUIRED: 'PAY_REQUIRED',
  PAY_TRIAL_USED: 'PAY_TRIAL_USED',
  PAY_ORDER_NOT_FOUND: 'PAY_ORDER_NOT_FOUND',
  PAY_ALREADY_CONFIRMED: 'PAY_ALREADY_CONFIRMED',
  PAY_AMOUNT_TOO_LOW: 'PAY_AMOUNT_TOO_LOW',
  PAY_ADDRESS_MISMATCH: 'PAY_ADDRESS_MISMATCH',
  REWARD_NOT_FOUND: 'REWARD_NOT_FOUND',
  REWARD_ILLEGAL_TRANSITION: 'REWARD_ILLEGAL_TRANSITION',
  WITHDRAW_MIN_NOT_MET: 'WITHDRAW_MIN_NOT_MET',
  WITHDRAW_INSUFFICIENT: 'WITHDRAW_INSUFFICIENT',
  WITHDRAW_BAD_ADDRESS: 'WITHDRAW_BAD_ADDRESS',
  WITHDRAW_NOT_FOUND: 'WITHDRAW_NOT_FOUND',
  WITHDRAW_ILLEGAL_TRANSITION: 'WITHDRAW_ILLEGAL_TRANSITION',
  ADMIN_FORBIDDEN: 'ADMIN_FORBIDDEN',
  VALIDATION_FAILED: 'VALIDATION_FAILED',
  NOT_FOUND: 'NOT_FOUND',

  SOURCE_INACTIVE: 'SOURCE_INACTIVE',
  SOURCE_EXCHANGE_MISMATCH: 'SOURCE_EXCHANGE_MISMATCH',
  COLLECTOR_NOT_AVAILABLE: 'COLLECTOR_NOT_AVAILABLE',
  CRED_TEST_FAILED: 'CRED_TEST_FAILED',
  CRED_PERM_CHECK_FAILED: 'CRED_PERM_CHECK_FAILED',
  SUBSCRIPTION_NOT_FOUND: 'SUBSCRIPTION_NOT_FOUND',
  SUBSCRIPTION_EXPIRED: 'SUBSCRIPTION_EXPIRED',
  WITHDRAW_FROZEN: 'WITHDRAW_FROZEN',
  WITHDRAW_ALREADY_PROCESSED: 'WITHDRAW_ALREADY_PROCESSED',
  REWARD_ALREADY_EXISTS: 'REWARD_ALREADY_EXISTS',
  AUTH_NOT_VERIFIED: 'AUTH_NOT_VERIFIED',
  AUTH_OTP_RATELIMIT: 'AUTH_OTP_RATELIMIT',
  INTERNAL: 'INTERNAL',
} as const;
export type ErrorCode = (typeof ErrorCodes)[keyof typeof ErrorCodes];

/** BullMQ 队列名（api 与 worker 共享契约） */
export const QUEUE_NAMES = {
  COLLECTOR_GATE: 'collector.gate',
  COLLECTOR_OKX: 'collector.okx',
  COLLECTOR_BITGET: 'collector.bitget',
  COLLECTOR_BYBIT: 'collector.bybit',
  COLLECTOR_BINANCE: 'collector.binance',
  SIGNAL_PIPELINE: 'signal.pipeline',
  ENGINE_EXECUTE: 'engine.execute',
  TIMER_PAYMENT_POLL: 'timer.payment-poll',
  TIMER_REWARD_VERIFY: 'timer.reward-verify',
  TIMER_SUBSCRIPTION_EXPIRY: 'timer.subscription-expiry',
  TIMER_PROFILE_DAILY: 'timer.profile-daily',
  TIMER_WITHDRAW_VERIFY: 'timer.withdraw-verify',
  TIMER_SOURCE_MONITOR: 'timer.source-monitor',
} as const;
export type QueueName = (typeof QUEUE_NAMES)[keyof typeof QUEUE_NAMES];

