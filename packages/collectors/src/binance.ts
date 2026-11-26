import { randomUUID } from 'node:crypto';
import type { Leader, Position, TraderProfile } from '@copy-ai/core';
import type { CollectorConfig, SignalSourceAdapter } from './types.js';
import { pick, toFloat } from './normalize.js';
import { ProxyAgent } from 'undici';

/**
 * Binance 币安跟单（Lead Trader）公开数据采集器
 *
 * 数据来源（浏览器抓包实测 + 开源生态交叉验证，匿名可访问、无需登录）：
 *   - 持仓: GET /bapi/futures/v1/friendly/future/copy-trade/lead-data/positions?portfolioId={id}
 *           → { code:'000000', data: BinanceRawPosition[], success: true }
 *   - 画像: GET /bapi/futures/v1/friendly/future/copy-trade/lead-portfolio/detail?portfolioId={id}
 *
 * 鉴权：受 AWS WAF 保护——首次访问返回 202 + x-amzn-waf-action:challenge，
 * 浏览器内 challenge.js 解题后种 awswaf cookie。直连模式遇到 challenge 时
 * （auto 模式）自动降级浏览器抓取；浏览器会话跨请求复用（WAF cookie 保活）。
 *
 * 榜单：币安无公开榜单接口，fetchLeaders 返回空数组——portfolioId 由后台
 * signal_sources 池人工配置（ADDED 池）。
 *
 * 网络语义（防误报）：网络失败 / WAF 拦截 / code!=000000 一律抛错，绝不返回空列表；
 * code=000000 + data=[] 是合法"空仓"状态。
 *
 * 本机直连 binance.com 需代理（BINANCE_PROXY）；默认 auto 模式下直连不通自动走浏览器。
 */

const BASE = 'https://www.binance.com';
const POSITIONS_PATH = '/bapi/futures/v1/friendly/future/copy-trade/lead-data/positions';
const DETAIL_PATH = '/bapi/futures/v1/friendly/future/copy-trade/lead-portfolio/detail';
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

/** 零仓清洗阈值：|positionAmount| < 1e-9 视为已平仓（防浮点残差产生加/减仓抖动信号） */
export const BINANCE_SIZE_EPSILON = 1e-9;

/** 匿名请求 csrftoken 占位（页面匿名请求同款，md5('')） */
const CSRF_PLACEHOLDER = 'd41d8cd98f00b204e9800998ecf8427e';

/** 健康探测成功后的缓存时长（浏览器模式探测=整页加载，避免每轮重复付费） */
const HEALTH_CACHE_MS = 5 * 60 * 1000;

/** 请求最小间隔：实测 <2s 会触发限流 code=11012005 */
export const MIN_REQUEST_GAP_MS = 2000;

const ORDER_HISTORY_PATH = '/bapi/futures/v1/friendly/future/copy-trade/lead-portfolio/order-history';
const POSITION_HISTORY_PATH = '/bapi/futures/v1/friendly/future/copy-trade/lead-portfolio/position-history';

/** 操作记录单笔成交（order-history，2026-11 实测字段） */
export interface BinanceRawOrder {
  symbol: string;
  baseAsset?: string;
  quoteAsset?: string;
  side: 'BUY' | 'SELL';
  type?: string;
  positionSide: 'LONG' | 'SHORT' | 'BOTH';
  executedQty: number;
  avgPrice: number;
  totalPnl?: number;
  orderTime: number;        // 成交时间（毫秒）
  orderUpdateTime?: number;
}

/** 开平仓历史单条（position-history，含完整生命周期） */
export interface BinanceRawClosedPosition {
  id: number;
  positionId: string;
  symbol: string;
  type?: string;
  opened: number;           // 开仓时间（毫秒）
  closed: number;           // 平仓时间（毫秒）；未平仓为 0
  avgCost: number;
  avgClosePrice: number;
  closingPnl: number;
  maxOpenInterest: number;
  closedVolume: number;
  isolated?: string;
  side: 'Long' | 'Short';
  status: string;           // All Closed / ...
  updateTime: number;
  leverage: string;
  roi: string;
}

/** positions 接口原始 item 字段（2026-11 实测 + 第三方开源一致） */
export interface BinanceRawPosition {
  id?: string;
  symbol: string;
  collateral?: string;
  positionAmount: string;   // SHORT 为负数；零仓残留为 "0"/"-0.00000..."
  entryPrice: string;
  markPrice: string;
  leverage: number;
  isolated?: boolean;
  positionSide: 'LONG' | 'SHORT' | 'BOTH';
  unrealizedProfit?: string;
  cumRealized?: string;
  notionalValue?: string;
  breakEvenPrice?: string;
  adl?: number;
}

/** BTCUSDT → BTC_USDT（统一符号契约） */
export function binanceSymbolToUnified(symbol: string): string {
  const m = symbol.match(/^(.+?)(USDT|BUSD|USDC|FDUSD|USD)$/);
  return m ? `${m[1]}_${m[2]}` : symbol;
}

/**
 * positions item → Position[]：
 *  - 过滤 |positionAmount| < 1e-9 的零仓残留行（视为已平仓，由差分层产生 CLOSE）
 *  - positionSide BOTH 时按 positionAmount 符号判方向（负=SHORT）
 *  - size 统一取绝对值；sourceTime：快照接口无逐仓时间戳，省略
 */
export function mapBinancePositions(items: BinanceRawPosition[]): Position[] {
  const out: Position[] = [];
  for (const p of items ?? []) {
    const amount = toFloat(p?.positionAmount);
    if (!p?.symbol || Math.abs(amount) < BINANCE_SIZE_EPSILON) continue;
    const positionSide = String(p.positionSide ?? 'BOTH').toUpperCase();
    const side = positionSide === 'LONG' || positionSide === 'SHORT'
      ? (positionSide as 'LONG' | 'SHORT')
      : amount < 0 ? 'SHORT' : 'LONG';
    out.push({
      symbol: binanceSymbolToUnified(p.symbol),
      side,
      size: Math.abs(amount),
      entryPrice: toFloat(p.entryPrice),
      leverage: Math.max(1, Math.round(toFloat(p.leverage, 1))),
      markPrice: toFloat(p.markPrice),
      pnl: toFloat(p.unrealizedProfit),
      raw: p,
    });
  }
  return out;
}

/** detail 接口 → TraderProfile（官方口径 OFFICIAL；fundingFee 单列可选） */
export function mapBinanceDetail(portfolioId: string, d: Record<string, unknown>): TraderProfile {
  return {
    sourceId: portfolioId,
    date: new Date().toISOString().slice(0, 10),
    pnl: toFloat(pick(d, ['pnl', 'totalPnl', 'realizedProfit', 'profit'])),
    winRate: toFloat(pick(d, ['winRate', 'win_rate'])) / 100,
    maxDrawdown: toFloat(pick(d, ['maxDrawdown', 'max_drawdown', 'maxRelDrawdown'])),
    aum: toFloat(pick(d, ['aumAmount', 'aum', 'marginBalance'])),
    sharpe: toFloat(pick(d, ['sharpe', 'sharpeRatio'])),
    pnlKind: 'OFFICIAL',
    quality: '币安 lead-portfolio 官方口径',
    snapshotJson: d,
  };
}

interface DirectResult {
  status: number;
  contentType: string;
  body: string;
}

let _directAgent: ProxyAgent | null = null;

export class BinanceCollectorAdapter implements SignalSourceAdapter {
  readonly exchange = 'BINANCE' as const;
  private proxy?: string;
  private locale: string;
  private collectMode: 'auto' | 'browser' | 'direct';
  private browserPath?: string;
  private probeLeaderId: string;
  private lastError?: string;
  private lastHealthyAt?: number;
  private wafReady = false;
  private lastRequestAt = 0;
  private bncUuid = randomUUID();

  /** WARM 浏览器会话（WAF cookie 保活，跨 leader 复用同一 page） */
  private browser: import('playwright-core').Browser | null = null;
  private context: import('playwright-core').BrowserContext | null = null;
  private page: import('playwright-core').Page | null = null;
  private pageMutex: Promise<unknown> = Promise.resolve();

  constructor(private cfg: CollectorConfig = {}) {
    const c = cfg as CollectorConfig & { browserExecutablePath?: string; probeLeaderId?: string };
    this.proxy = c.proxy;
    this.locale = c.locale ?? 'zh-CN';
    this.collectMode = c.collectMode ?? 'auto';
    this.browserPath = c.browserExecutablePath;
    this.probeLeaderId = c.probeLeaderId ?? '5075281354358777856';
  }

  async init(): Promise<void> {
    // WAF/浏览器懒加载：首次 fetch 时按需拉起
  }

  // ───────────────────────── 直连策略 ─────────────────────────

  private directHeaders(portfolioId: string): Record<string, string> {
    return {
      'User-Agent': UA,
      Accept: 'application/json, text/plain, */*',
      'Accept-Language': `${this.locale},zh;q=0.9,en;q=0.8`,
      clienttype: 'web',
      csrftoken: CSRF_PLACEHOLDER,
      lang: this.locale,
      'bnc-uuid': this.bncUuid,
      Referer: `${BASE}/${this.locale}/copy-trading/lead-details/${portfolioId}`,
    };
  }

  private async directGet(url: string, portfolioId: string): Promise<DirectResult> {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 20000);
    try {
      const res = await fetch(url, { signal: ctrl.signal, headers: this.directHeaders(portfolioId) });
      return { status: res.status, contentType: res.headers.get('content-type') ?? '', body: await res.text() };
    } finally {
      clearTimeout(timer);
    }
  }

  /** WAF challenge / 非 JSON 响应判定 */
  private isWafChallenge(r: DirectResult): boolean {
    return r.status === 202 || /text\/html/i.test(r.contentType) || /awswaf/i.test(r.body.slice(0, 4096));
  }

  private parseEnvelope<T>(r: DirectResult): { code: string; data: T } | null {
    try {
      const j = JSON.parse(r.body) as { code?: string; data?: T; success?: boolean };
      if (j.code !== '000000' || j.success === false) {
        this.lastError = `binance bapi code=${j.code ?? 'N/A'}`;
        return null;
      }
      return { code: j.code, data: j.data as T };
    } catch {
      return null;
    }
  }

  // ───────────────────────── 浏览器策略 ─────────────────────────

  private async ensurePage(): Promise<import('playwright-core').Page> {
    if (this.page && !this.page.isClosed()) return this.page;
    await this.closeBrowser();
    let chromium: typeof import('playwright-core').chromium;
    try {
      ({ chromium } = await import('playwright-core'));
    } catch {
      throw new Error('未安装 playwright-core，无法启用 Binance 浏览器采集');
    }
    this.browser = await chromium.launch({
      headless: true,
      executablePath: this.browserPath || undefined,
      proxy: this.proxy ? { server: this.proxy } : undefined,
      args: ['--disable-blink-features=AutomationControlled', '--no-sandbox'],
    });
    this.context = await this.browser.newContext({
      userAgent: UA,
      locale: this.locale,
      viewport: { width: 1440, height: 900 },
      extraHTTPHeaders: { 'Accept-Language': `${this.locale},zh;q=0.9,en;q=0.8` },
    });
    this.page = await this.context.newPage();
    return this.page;
  }

  async closeBrowser(): Promise<void> {
    this.page = null;
    this.context = null;
    this.wafReady = false;
    const b = this.browser;
    this.browser = null;
    await b?.close().catch(() => undefined);
  }

  /**
   * 页面内 fetch 通道：先过一次 WAF（导航 lead-details 页），
   * 之后所有 bapi 请求用 page.evaluate(fetch) 直接发——实测单次 ~200ms，
   * 而每次整页导航要 13~20s。WAF cookie 随会话复用。
   */
  private async bapiViaPage<T>(
    path: string,
    method: 'GET' | 'POST',
    body?: unknown,
    portfolioId = '',
  ): Promise<T> {
    const run = this.pageMutex.then(async () => {
      const page = await this.ensureWafPage(portfolioId);
      await this.throttle();
      const r = await page.evaluate(async (args: { url: string; method: string; body: unknown }) => {
        const init: RequestInit = { method: args.method, credentials: 'include' };
        if (args.method === 'POST') {
          init.headers = { 'content-type': 'application/json' };
          init.body = JSON.stringify(args.body);
        }
        const res = await fetch(args.url, init);
        const text = await res.text();
        let json: unknown = null;
        try { json = JSON.parse(text); } catch { /* 非 JSON（WAF 页） */ }
        return { status: res.status, json, text: text.slice(0, 200) };
      }, { url: path, method, body });

      if (!r.json) {
        // 被 WAF 拦成 HTML：标记会话失效，下次冷启动重建
        this.wafReady = false;
        throw new Error(`WAF 拦截（HTTP ${r.status}）: ${r.text.slice(0, 80)}`);
      }
      const j = r.json as { code?: string; data?: unknown; success?: boolean; message?: string };
      if (j.code !== '000000' || j.success === false) {
        throw new Error(`binance bapi code=${j.code ?? 'N/A'} ${j.message ?? ''}`.trim());
      }
      return j.data as T;
    });
    this.pageMutex = run.catch(() => undefined);
    try {
      return await run as T;
    } catch (e) {
      this.lastError = String(e).slice(0, 160);
      throw e;
    }
  }

  /** 确保页面已通过 WAF（首次导航一次，之后复用） */
  private async ensureWafPage(portfolioId: string): Promise<import('playwright-core').Page> {
    const page = await this.ensurePage();
    if (this.wafReady) return page;
    if (!page.url().includes('binance.com')) {
      const pid = portfolioId || this.probeLeaderId;
      await page.goto(`${BASE}/${this.locale}/copy-trading/lead-details/${pid}`, {
        waitUntil: 'domcontentloaded',
        timeout: 45000,
      });
    }
    this.wafReady = true;
    return page;
  }

  /** 请求节流：实测间隔 <2s 会被限流（code=11012005） */
  private async throttle(): Promise<void> {
    const wait = MIN_REQUEST_GAP_MS - (Date.now() - this.lastRequestAt);
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    this.lastRequestAt = Date.now();
  }

  // ───────────────────────── 统一取数 ─────────────────────────

  private async fetchEnvelope<T>(
    portfolioId: string,
    apiPath: string,
    timeoutMs = 30000,
  ): Promise<T> {
    const url = `${BASE}${apiPath}?portfolioId=${portfolioId}`;
    if (this.collectMode !== 'browser') {
      try {
        await this.throttle();
        let res: DirectResult;
        if (this.proxy) {
          if (!_directAgent) _directAgent = new ProxyAgent(this.proxy);
          const { request } = await import('undici');
          const r = await request(url, { headers: this.directHeaders(portfolioId), dispatcher: _directAgent });
          res = { status: r.statusCode, contentType: String(r.headers['content-type'] ?? ''), body: await r.body.text() };
        } else {
          res = await this.directGet(url, portfolioId);
        }
        if (!this.isWafChallenge(res)) {
          const env = this.parseEnvelope<T>(res);
          if (env) return env.data;
          throw new Error(this.lastError ?? 'binance bapi 响应异常');
        }
        this.lastError = `直连被 WAF challenge（HTTP ${res.status}）`;
      } catch (e) {
        this.lastError = `直连失败: ${String(e).slice(0, 120)}`;
      }
      if (this.collectMode === 'direct') throw new Error(this.lastError ?? 'direct 模式取数失败');
      // auto：直连不通 → 浏览器兜底
    }
    void timeoutMs;
    return this.bapiViaPage<T>(`${apiPath}?portfolioId=${portfolioId}`, 'GET', undefined, portfolioId);
  }

  // ───────────────────────── 接口实现 ─────────────────────────

  /** 币安无公开榜单接口：返回空数组，portfolioId 由后台 signal_sources 人工配置 */
  async fetchLeaders(_limit?: number): Promise<Leader[]> {
    return [];
  }

  async fetchPositions(leaderId: string): Promise<Position[]> {
    const data = await this.fetchEnvelope<BinanceRawPosition[]>(leaderId, POSITIONS_PATH);
    if (!Array.isArray(data)) throw new Error('positions 响应 data 非数组');
    return mapBinancePositions(data);
  }

  async fetchProfile(leaderId: string): Promise<TraderProfile> {
    const data = await this.fetchEnvelope<Record<string, unknown>>(leaderId, DETAIL_PATH);
    if (!data || typeof data !== 'object') throw new Error('detail 响应 data 缺失');
    return mapBinanceDetail(leaderId, data);
  }

  /**
   * 操作记录（成交流水）：POST order-history。
   * 限制（实测）：pageSize 上限 50，pageNumber 只能为 1 → 只能取最新 50 笔，
   * 必须靠高频轮询 + 游标增量才能不漏单。
   */
  async fetchOrderHistory(leaderId: string, pageSize = 50): Promise<BinanceRawOrder[]> {
    const size = Math.min(Math.max(1, pageSize), 50);
    const data = await this.bapiViaPage<{ total: number; list: BinanceRawOrder[] }>(
      ORDER_HISTORY_PATH,
      'POST',
      { portfolioId: leaderId, pageNumber: 1, pageSize: size },
      leaderId,
    );
    if (!data || !Array.isArray(data.list)) throw new Error('order-history 响应 list 缺失');
    return data.list;
  }

  /**
   * 开平仓历史：POST position-history。含 opened/closed 毫秒时间、avgCost、closingPnl、roi，
   * 用于补全已平仓的完整生命周期（order-history 只有逐笔成交）。
   */
  async fetchPositionHistory(leaderId: string, pageSize = 20): Promise<BinanceRawClosedPosition[]> {
    const size = Math.min(Math.max(1, pageSize), 50);
    const data = await this.bapiViaPage<{ total: number; list: BinanceRawClosedPosition[] }>(
      POSITION_HISTORY_PATH,
      'POST',
      { portfolioId: leaderId, pageNumber: 1, pageSize: size, sort: 'OPENING' },
      leaderId,
    );
    if (!data || !Array.isArray(data.list)) throw new Error('position-history 响应 list 缺失');
    return data.list;
  }

  /** 模式 B 预留：小号 WebSocket */
  subscribe(): void {
    // 预留
  }

  /** 健康探测：探测 probeLeaderId 的画像接口（真实请求，非假心跳） */
  async health(): Promise<{ ok: boolean; latencyMs: number; lastError?: string }> {
    // 浏览器模式下每次探测都是一次整页加载（~15s），成功结果缓存 5 分钟
    const now = Date.now();
    if (this.lastHealthyAt && now - this.lastHealthyAt < HEALTH_CACHE_MS) {
      return { ok: true, latencyMs: 0 };
    }
    const started = Date.now();
    try {
      await this.fetchEnvelope<Record<string, unknown>>(this.probeLeaderId, DETAIL_PATH, 25000);
      this.lastError = undefined;
      this.lastHealthyAt = Date.now();
      return { ok: true, latencyMs: this.lastHealthyAt - started };
    } catch (e) {
      return { ok: false, latencyMs: Date.now() - started, lastError: `Binance 探测失败: ${String(e).slice(0, 120)}` };
    }
  }
}
