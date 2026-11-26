import { REWARD_STATUSES } from './enums.js';
import type { RewardStatus } from './enums.js';
import { BusinessError } from './errors.js';
import { ErrorCodes } from './enums.js';

/** 奖励记录 8 态合法迁移表（需求 7.2） */
export const REWARD_TRANSITIONS: Record<RewardStatus, RewardStatus[]> = {
  VERIFYING: ['WITHDRAWABLE', 'CANCELLED', 'FROZEN'],
  WITHDRAWABLE: ['WITHDRAWING', 'FROZEN'],
  WITHDRAWING: ['PAID', 'PAY_FAILED', 'FROZEN'],
  PAID: ['ROLLED_BACK'],
  FROZEN: ['WITHDRAWABLE', 'ROLLED_BACK', 'CANCELLED'],
  CANCELLED: [],
  PAY_FAILED: ['WITHDRAWING', 'WITHDRAWABLE'],
  ROLLED_BACK: [],
};

export function assertRewardTransition(from: RewardStatus, to: RewardStatus): void {
  if (from === to) return;
  if (!REWARD_TRANSITIONS[from]?.includes(to)) {
    throw new BusinessError(ErrorCodes.REWARD_ILLEGAL_TRANSITION, `奖励状态非法迁移: ${from} -> ${to}`);
  }
}

export function isRewardStatus(v: unknown): v is RewardStatus {
  return typeof v === 'string' && (REWARD_STATUSES as readonly string[]).includes(v);
}
