import { z } from 'zod';
import { EXCHANGES, PAYMENT_CHAINS, PLAN_TYPES } from './enums.js';

export const emailSchema = z.string().email().max(128).transform((v) => v.toLowerCase());

export const passwordSchema = z.string().min(8).max(72);

export const registerInput = z.object({
  email: emailSchema,
  password: passwordSchema,
  inviteCode: z.string().max(32).optional(),
});

export const otpInput = z.object({
  email: emailSchema,
  code: z.string().regex(/^\d{6}$/),
});

export const loginInput = otpInput;

export const bindCredentialInput = z.object({
  exchange: z.enum(EXCHANGES),
  apiKey: z.string().min(4).max(256),
  apiSecret: z.string().min(4).max(512),
  passphrase: z.string().max(128).optional(),
});

export const createBotInput = z.object({
  strategyId: z.string().min(1),
  amountMode: z.enum(['FIXED', 'PERCENT']),
  fixedAmountUsdt: z.number().positive().optional(),
  percent: z.number().int().min(1).max(100).optional(),
  marginMode: z.enum(['ISOLATED', 'CROSS']),
  leverage: z.number().int().min(1).max(200),
  maxTotalPositionUsdt: z.number().positive().optional(),
  dailyMaxLossUsdt: z.number().nonnegative().optional(),
  tpPct: z.number().positive().optional(),
  slPct: z.number().positive().optional(),
});

export const updateBotInput = createBotInput.partial();

export const createPaymentInput = z.object({
  plan: z.enum(PLAN_TYPES),
  chain: z.enum(PAYMENT_CHAINS),
});

export const applyWithdrawalInput = z.object({
  amount: z.number().positive(),
  chain: z.enum(PAYMENT_CHAINS),
  address: z.string().min(10).max(128),
});

export const adminConfirmPaymentInput = z.object({ paymentId: z.string().min(1) });

export const adminPromoteSourceInput = z.object({
  sourceId: z.string().min(1),
  displayName: z.string().min(1).max(40),
  style: z.string().max(20).optional(),
  riskLevel: z.enum(['STABLE', 'AGGRESSIVE']).optional(),
});

export const adminReviewWithdrawalInput = z.object({
  withdrawalId: z.string().min(1),
  action: z.enum(['APPROVE', 'REJECT', 'PAY', 'FAIL', 'REFUND']),
  txHash: z.string().optional(),
  note: z.string().max(200).optional(),
});

export const adminFreezeUserInput = z.object({
  userId: z.string().min(1),
  scope: z.enum(['WITHDRAW', 'COPY', 'ALL']),
  frozen: z.boolean(),
});
