import { BusinessError, ErrorCodes, MAX_SLIPPAGE } from '@copy-ai/core';
import type { BotConfig, Signal } from '@copy-ai/core';
import type { ConvertResult } from './convert.js';

/** 风控上下文（由执行器组装） */
export interface RiskContext {
  bot: BotConfig;
  signal: Signal;
  balanceUsdt: number;
  convert: ConvertResult;
  /** 已占用保证金（同 bot 全部虚拟仓位合计） */
  occupiedMarginUsdt: number;
  /** 今日已实现盈亏（负数为亏损） */
  dailyRealizedPnl: number;
  /** 当前市价（滑点估算，可为空跳过） */
  markPrice?: number;
}

/**
 * 风控链（需求 4.5，按序拦截，任一失败即拒单）：
 * ① 机器人状态 → ② 交易所匹配 → ③ 币种/持仓匹配 → ④ 余额
 * → ⑤ 最大总仓位 → ⑥ 每日亏损熔断 → ⑦ 滑点 > 1% 拒单
 */
export function runRiskChain(ctx: RiskContext): void {
  const { bot, signal, convert } = ctx;

  if (bot.status !== 'ACTIVE') {
    throw new BusinessError(ErrorCodes.BOT_NOT_ACTIVE, '机器人未启用');
  }
  if (bot.sourceExchange !== signal.source) {
    throw new BusinessError(ErrorCodes.BOT_EXCHANGE_MISMATCH, `策略来源(${signal.source})与机器人交易所(${bot.sourceExchange})不匹配`);
  }
  // 币种/持仓匹配：平仓/减仓必须已有对应虚拟持仓
  if (signal.action === 'CLOSE' || signal.action === 'REDUCE') {
    // 持仓存在性由 execute 层根据 bot_positions 校验（此处无法查库）
    // 虚拟账本占用必须覆盖本次平仓量（防超平）
    if (convert.margin > ctx.occupiedMarginUsdt + 1e-9) {
      throw new BusinessError(ErrorCodes.BOT_COIN_MISMATCH, `虚拟账本无足够 ${signal.instId} 持仓可平`);
    }
  }
  // 余额（仅开仓/加仓需要新增保证金）
  if (signal.action === 'OPEN' || signal.action === 'ADD') {
    if (ctx.balanceUsdt < convert.margin) {
      throw new BusinessError(ErrorCodes.BOT_INSUFFICIENT_BALANCE, `余额不足：需 ${convert.margin.toFixed(4)} USDT，可用 ${ctx.balanceUsdt.toFixed(4)} USDT`);
    }
    if (bot.maxTotalPositionUsdt && ctx.occupiedMarginUsdt + convert.margin > bot.maxTotalPositionUsdt) {
      throw new BusinessError(ErrorCodes.BOT_MAX_POSITION_EXCEEDED, `超过最大总仓位 ${bot.maxTotalPositionUsdt} USDT`);
    }
  }
  if (bot.dailyMaxLossUsdt && ctx.dailyRealizedPnl <= -bot.dailyMaxLossUsdt) {
    throw new BusinessError(ErrorCodes.BOT_DAILY_LOSS_BREACH, `今日亏损 ${Math.abs(ctx.dailyRealizedPnl).toFixed(4)} USDT 触发熔断`);
  }
  // 预期滑点 > 1% 拒单
  if (ctx.markPrice && signal.entryPrice > 0) {
    const slippage = Math.abs(ctx.markPrice - signal.entryPrice) / signal.entryPrice;
    if (slippage > MAX_SLIPPAGE) {
      throw new BusinessError(ErrorCodes.BOT_SLIPPAGE_EXCEEDED, `预期滑点 ${(slippage * 100).toFixed(2)}% 超过阈值`);
    }
  }
}
