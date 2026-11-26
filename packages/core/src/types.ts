import type {
  Exchange, Action, Side, SignalMode, SourcePool, SourceStatus, SourceVisibility,
  SignalStatus, BotStatus, AmountMode, MarginMode, OrderStatus, PlanType,
  SubscriptionStatus, PaymentChain, PaymentStatus, RewardStatus, WithdrawalStatus,
  UserRole, LedgerType, PnlKind,
} from './enums.js';

/** 标准化信号（统一入库与分发） */
export interface Signal {
  signalId: string;
  source: Exchange;
  mode: SignalMode;
  leaderId: string;
  leaderName: string;
  instId: string;            // 统一交易对 ID，如 BTC_USDT
  side: Side;
  action: Action;
  size: number;              // 基准币数量（或张数换算后的统一量）
  entryPrice: number;
  leverage: number;
  ts: string;                // ISO8601 检出时间（detectedAt，系统侧）
  sourceTime?: string;       // ISO8601 交易所侧成交/持仓时间；快照接口无此数据时省略
  ttlSec: number;
  dedupeKey: string;         // source:leaderId:instId:action:ts
}

/** 带单员（Leader）公开画像字段（兼容各所字段名） */
export interface Leader {
  leaderId: string;
  nickname: string;
  roi?: number;
  pnl?: number;
  winRate?: number;
  followers?: number;
  aum?: number;
  sharpe?: number;
  maxDrawdown?: number;
  marginBalance?: number;      // 保证金余额（币安官方口径；过期数据必须省略而非塞旧值）
  effectiveLeverage?: number;  // 有效杠杆（同上）
  pnlKind?: PnlKind;           // OFFICIAL=官方已实现盈亏 / ESTIMATED=估算（quality 必填）
  quality?: string;            // 估算口径说明，如 "页面估算 30D"
  fundingFee?: number;         // 资金费（可选单列，不计入 pnl）
  tierLevel?: string;
  tradingTags?: string;
  fetchedAt?: string;          // 画像数据抓取时间（ISO8601，staleness 判定依据）
  raw?: unknown;
}

/** 带单员实时持仓 */
export interface Position {
  symbol: string;
  side: Side;
  size: number;
  entryPrice: number;
  leverage?: number;
  markPrice?: number;
  margin?: number;
  pnl?: number;
  sourceTime?: string;         // 交易所侧持仓/成交时间（ISO8601）；无则省略
  raw?: unknown;
}

/** 交易员画像（每日批处理产物） */
export interface TraderProfile {
  sourceId: string;
  date: string;              // YYYY-MM-DD
  pnl: number;
  winRate: number;
  maxDrawdown: number;
  aum: number;
  sharpe: number;
  pnlKind?: PnlKind;         // OFFICIAL=官方 / ESTIMATED=估算
  quality?: string;          // 估算口径说明
  fundingFee?: number;       // 资金费（单列）
  pnlSeries?: { date: string; pnl: number }[];
  snapshotJson?: unknown;
}

/** 用户跟单机器人配置（需求 4.1） */
export interface BotConfig {
  botId: string;
  userId: string;
  strategyId: string;
  sourceExchange: Exchange;
  amountMode: AmountMode;
  fixedAmountUsdt?: number;
  percent?: number;
  marginMode: MarginMode;
  leverage: number;
  maxTotalPositionUsdt?: number;
  dailyMaxLossUsdt?: number;
  tpPct?: number;
  slPct?: number;
  status: BotStatus;
}

/** 下单结果 */
export interface OrderResult {
  clientOrderId: string;
  exchange: Exchange;
  instId: string;
  side: Side;
  action: Action;
  qty: number;
  price?: number;
  status: OrderStatus;
  exOrderId?: string;
  failReason?: string;
  margin?: number;
}

/** 各所合约规格（换算/精度依据） */
export interface ContractSpec {
  exchange: Exchange;
  instId: string;
  faceValueUsdt: number;     // 合约面值 USDT/张
  pricePrecision: number;    // 价格小数位
  sizePrecision: number;     // 数量/张数小数位
  minSize: number;           // 最小开仓量（张或币）
  sizeStep?: number;
  quantoMultiplier?: number; // Gate 动态换算
}

/** 订阅信息 */
export interface Subscription {
  id: string;
  userId: string;
  plan: PlanType;
  status: SubscriptionStatus;
  expireAt: string;
  source?: string;
}

/** 支付订单 */
export interface PaymentOrder {
  id: string;
  userId: string;
  chain: PaymentChain;
  toAddress: string;
  amount: number;
  status: PaymentStatus;
  txHash?: string;
  createdAt: string;
}

/** 奖励记录（8 态） */
export interface RewardRecord {
  id: string;
  userId: string;
  inviteeId: string;
  amount: number;
  status: RewardStatus;
  verifyAt?: string;
  sourcePaymentId: string;
  rollbackRef?: string;
}

/** 提现记录 */
export interface Withdrawal {
  id: string;
  userId: string;
  amount: number;
  chain: PaymentChain;
  address: string;
  status: WithdrawalStatus;
  txHash?: string;
  adminId?: string;
  auditNote?: string;
}

/** 用户视图（脱敏） */
export interface UserView {
  id: string;
  email: string;
  role: UserRole;
  inviteCode: string;
  inviterId?: string;
  isPlatformFree: boolean;
  createdAt: string;
}

/** 组合级风控快照（每日熔断用） */
export interface DailyLossState {
  date: string;
  realizedPnl: number;
  breached: boolean;
}

/** 信号源视图（后台两级池） */
export interface SignalSourceView {
  id: string;
  exchange: Exchange;
  leaderId: string;
  leaderName: string;
  pool: SourcePool;
  status: SourceStatus;
  visibility: SourceVisibility;
  metrics: Leader | null;
  displayName?: string;
  style?: string;
  riskLevel?: string;
  equityStale?: boolean;     // 画像数据过期：marginBalance/leverage 等字段已被省略
}

export type { LedgerType };
