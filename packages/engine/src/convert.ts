import type { BotConfig, ContractSpec } from '@copy-ai/core';

/**
 * USDT 名义价值 → 张数（精度向下取整，最小开仓补足）
 *
 * 流程（需求 4.2）：
 *   1. 名义价值 = 固定额 或 余额×%
 *   2. 张数 = floor(名义 ÷ 面值 ÷ 精度步长) × 步长
 *   3. 若 < 最小开仓 → 补足到最小开仓张数（记录 filledMin）
 *   4. 保证金 = 张数 × 面值 ÷ 杠杆
 */
export interface ConvertResult {
  qty: number;             // 张数/数量
  margin: number;          // 占用保证金 USDT
  notional: number;        // 实际名义价值 USDT
  filledMin: boolean;      // 是否按最小开仓补足
}

export function roundDownQty(rawQty: number, step: number): number {
  if (step <= 0) return rawQty;
  const decimals = Math.max(0, String(step).split('.')[1]?.length ?? 0);
  const factor = 10 ** decimals;
  return Math.floor((rawQty * factor) / Math.round(step * factor)) * Math.round(step * factor) / factor;
}

export function convertOrderQty(
  bot: Pick<BotConfig, 'amountMode' | 'fixedAmountUsdt' | 'percent' | 'leverage'>,
  balanceUsdt: number,
  spec: ContractSpec,
): ConvertResult {
  let notional: number;
  if (bot.amountMode === 'FIXED') {
    notional = bot.fixedAmountUsdt ?? 0;
  } else {
    notional = balanceUsdt * ((bot.percent ?? 0) / 100);
  }
  if (notional <= 0) throw new Error('BOT_NOTIONAL_ZERO');

  const rawQty = notional / spec.faceValueUsdt;
  let qty = roundDownQty(rawQty, spec.sizeStep ?? 1 / 10 ** spec.sizePrecision);
  let filledMin = false;
  if (qty < spec.minSize) {
    qty = spec.minSize;
    filledMin = true;
  }
  const margin = (qty * spec.faceValueUsdt) / bot.leverage;
  return { qty, margin, notional: qty * spec.faceValueUsdt, filledMin };
}
