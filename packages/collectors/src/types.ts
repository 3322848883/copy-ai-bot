import type { Exchange, Leader, Position, Signal, TraderProfile } from '@copy-ai/core';

/**
 * 统一信号源适配器接口（需求 2.1/2.2）
 *
 * 每种交易所一个独立实现；采集运行在 worker 中，每所独立子进程，互不影响。
 * 模式 A=公开页面/公开接口采集；模式 B=小号 WebSocket（subscribe 预留）。
 */
export interface SignalSourceAdapter {
  readonly exchange: Exchange;
  /** 启动前置（浏览器拉起、代理连通等）；失败时采集任务降级并记录告警 */
  init(): Promise<void>;
  /** 拉取带单员榜单（分页取前 limit 名） */
  fetchLeaders(limit?: number): Promise<Leader[]>;
  /** 拉取某带单员实时持仓（差分检测数据源） */
  fetchPositions(leaderId: string): Promise<Position[]>;
  /** 拉取某带单员画像（收益曲线/胜率/回撤等） */
  fetchProfile(leaderId: string): Promise<TraderProfile>;
  /** 模式 B 预留：长连接订阅实时信号 */
  subscribe(cb: (s: Signal) => void): void;
  /** 健康检查（无代理/无浏览器时 ok=false 并给出原因） */
  health(): Promise<{ ok: boolean; latencyMs: number; lastError?: string }>;
}

/** 采集配置（来自环境变量，由 worker 组装） */
export interface CollectorConfig {
  proxy?: string;
  timeoutMs?: number;
  /** 采集模式：auto=直连优先(浏览器兜底) / browser=浏览器拦截 / direct=仅直连 */
  collectMode?: 'auto' | 'browser' | 'direct';
  /** 页面语言（中国适配默认 zh-CN） */
  locale?: string;
  /** 浏览器可执行文件路径（playwright-core 不自带浏览器时可指向系统 Chrome） */
  browserExecutablePath?: string;
  /** Binance 健康探测用 portfolioId */
  probeLeaderId?: string;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
