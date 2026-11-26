import type { Leader, Position, TraderProfile } from '@copy-ai/core';
import type { CollectorConfig, SignalSourceAdapter } from './types.js';
import { extractList, normalizeSymbol, pick, toFloat } from './normalize.js';
import { ProxyAgent } from 'undici';

/**
 * Gate 公开页面无头抓取器（模式一：带单广场公开数据 → 信号池）
 *
 * 数据来源优先级：
 *   A. 浏览器内拦截内部接口 /api/v1/copytrade/getFuturesLeaderList 等
 *   B. 解析页面 SSR 数据（__NEXT_DATA__）
 *   C. 直连 GET 内部接口（无浏览器时降级，支持 GATE_PROXY 住宅代理）
 *
 * 中国适配（2026-08）：
 *   - 默认语言 zh-CN：请求带 Accept-Language: zh-CN，页面走 /zh/copytrading
 *   - 域名轮换含 gate.com / gateio.io / gate.io（国内网络可达性各不相同）
 *   - health() 先实测直连：国内住宅 IP 直连可过 Akamai 时无需代理；
 *     仅当 403/530/连接失败 才提示配置 GATE_PROXY 住宅代理
 *
 * 已知限制：Gate 网页由 Akamai 防护，数据中心 IP 直连返回 403。
 * 生产推荐配置 GATE_PROXY 住宅代理；GATE_COLLECT_MODE=browser 可启用浏览器拦截策略。
 */

const DOMAINS = ['https://www.gate.com', 'https://www.gateio.io', 'https://www.gate.io'];
/** 页面路径（先中文后默认，浏览器/SSR/Referer 用） */
const PAGE_PATHS = ['/zh/copytrading', '/copytrading'];
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

const LEADER_LIST_PATHS = [
  '/api/v1/copytrade/getFuturesLeaderList',
  '/apiw/v2/copy_trading/leader/list',
  '/api/v1/copytrade/getFuturesStarLeaders',
];
const LEADER_POS_PATHS = [
  '/api/v1/copytrade/getFuturesLeaderPositions',
  '/apiw/v2/copy_trading/leader/positions',
];

let _agent: ProxyAgent | null = null;

/** 被墙主机负缓存：403/530/连接失败后跳过一段时间，避免慢超时拖垮采集周期 */
const BLOCKED_COOLDOWN_MS = 5 * 60 * 1000;
const blockedHosts = new Map<string, number>();

function isHostBlocked(domain: string): boolean {
  const until = blockedHosts.get(domain);
  return until !== undefined && until > Date.now();
}

function markHostBlocked(domain: string, status: number): void {
  if (status === 0 || status === 403 || status === 530) {
    blockedHosts.set(domain, Date.now() + BLOCKED_COOLDOWN_MS);
  }
}

function buildUrl(domain: string, apiPath: string, params: Record<string, unknown>): string {
  const u = new URL(domain + apiPath);
  for (const [k, v] of Object.entries(params ?? {})) u.searchParams.set(k, String(v));
  return u.toString();
}

interface HttpResult {
  ok: boolean;
  status: number;
  data: unknown;
  error?: string;
}

async function httpGetJson(url: string, proxy?: string, locale = 'zh-CN'): Promise<HttpResult> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 20000);
  const headers: Record<string, string> = {
    'User-Agent': UA,
    Accept: 'application/json, text/plain, */*',
    'Accept-Language': `${locale},zh;q=0.9,en;q=0.8`,
    Referer: `${DOMAINS[0]}${PAGE_PATHS[0]}`,
  };
  try {
    if (proxy) {
      if (!_agent) _agent = new ProxyAgent(proxy);
      const { request } = await import('undici');
      const res = await request(url, {
        method: 'GET',
        headers,
        signal: ctrl.signal,
        dispatcher: _agent,
      });
      const body = await res.body.json();
      return { ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, data: body };
    }
    const res = await fetch(url, { signal: ctrl.signal, headers });
    if (!res.ok) return { ok: false, status: res.status, data: null };
    return { ok: true, status: res.status, data: await res.json() };
  } catch (e) {
    return { ok: false, status: 0, data: null, error: String(e).slice(0, 160) };
  } finally {
    clearTimeout(timer);
  }
}

function normalizeLeader(t: Record<string, unknown>): Leader {
  return {
    leaderId: String(pick(t, ['leader_id', 'leaderId', 'uid', 'user_id', 'userId', 'id', 'trader_id'])),
    nickname: String(pick(t, ['nickname', 'nickName', 'name', 'display_name'])),
    roi: toFloat(pick(t, ['roi', 'return_rate', 'yield', 'profit_rate'])),
    pnl: toFloat(pick(t, ['pnl', 'total_profit', 'profit', 'follow_profit'])),
    winRate: toFloat(pick(t, ['win_rate', 'winRate', 'win_ratio'])),
    followers: Math.round(toFloat(pick(t, ['followers', 'follower_count', 'follow_count', 'copier_count']))),
    aum: toFloat(pick(t, ['aum', 'total_assets', 'assets'])),
    sharpe: toFloat(pick(t, ['sharp_ratio', 'sharpe_ratio', 'sharpe'])),
    maxDrawdown: toFloat(pick(t, ['max_drawdown', 'maxDrawdown'])),
    tierLevel: pick(t, ['tier_level', 'tierLevel']),
    tradingTags: pick(t, ['trading_tags', 'tradingTags']),
    pnlKind: 'ESTIMATED',
    quality: 'Gate 页面公开指标估算',
    fetchedAt: new Date().toISOString(),
    raw: t,
  };
}

function normalizePosition(p: Record<string, unknown>): Position {
  const side = String(pick(p, ['side', 'position_side', 'pos_side'])).toUpperCase().startsWith('S') ? 'SHORT' : 'LONG';
  return {
    symbol: normalizeSymbol(pick(p, ['contract', 'symbol', 'inst_id', 'instId', 'instrument'])),
    side,
    size: toFloat(pick(p, ['size', 'position', 'amount', 'position_size'])),
    entryPrice: toFloat(pick(p, ['entry_price', 'entryPrice', 'avg_entry_price', 'avg_price'])),
    leverage: Math.round(toFloat(pick(p, ['leverage', 'leverage_ratio', 'lever']), 1)),
    markPrice: toFloat(pick(p, ['mark_price', 'markPrice'])),
    margin: toFloat(pick(p, ['margin', 'position_margin'])),
    pnl: toFloat(pick(p, ['unrealized_pnl', 'pnl', 'unrealised_pnl'])),
    raw: p,
  };
}

export class GateCollectorAdapter implements SignalSourceAdapter {
  readonly exchange = 'GATE' as const;
  private proxy?: string;
  private locale: string;
  private collectMode: 'auto' | 'browser' | 'direct';
  private lastError?: string;
  private initialized = false;

  constructor(private cfg: CollectorConfig = {}) {
    this.proxy = cfg.proxy;
    this.locale = cfg.locale ?? 'zh-CN';
    this.collectMode = cfg.collectMode ?? 'auto';
  }

  async init(): Promise<void> {
    this.initialized = true;
  }

  /** 策略 C：直连/代理 GET 内部接口，域名 × 路径轮换 */
  private async fetchApi<T>(
    paths: string[],
    params: Record<string, unknown>,
    mapper: (t: Record<string, unknown>) => T,
  ): Promise<T[]> {
    for (const domain of DOMAINS) {
      if (isHostBlocked(domain)) continue;
      for (const apiPath of paths) {
        const r = await httpGetJson(buildUrl(domain, apiPath, params), this.proxy, this.locale);
        if (r.ok) {
          const list = extractList(r.data);
          if (list.length) return list.map(mapper);
        } else {
          markHostBlocked(domain, r.status);
          if (r.error) this.lastError = r.error;
        }
      }
    }
    return [];
  }

  /** 策略 A+B：无头浏览器打开 /zh/copytrading，拦截内部接口 + 解析 __NEXT_DATA__（中国适配 zh-CN） */
  private async fetchLeadersBrowser(limit: number): Promise<Leader[] | null> {
    let chromium: typeof import('playwright-core').chromium;
    try {
      ({ chromium } = await import('playwright-core'));
    } catch {
      return null; // 未安装 playwright → 降级直连
    }
    try {
      const browser = await chromium.launch({
        headless: true,
        proxy: this.proxy ? { server: this.proxy } : undefined,
        args: ['--disable-blink-features=AutomationControlled', '--no-sandbox'],
      });
      try {
        for (const domain of DOMAINS) {
          const ctx = await browser.newContext({
            userAgent: UA,
            locale: this.locale,
            viewport: { width: 1440, height: 900 },
            extraHTTPHeaders: { 'Accept-Language': `${this.locale},zh;q=0.9,en;q=0.8` },
          });
          const page = await ctx.newPage();
          const captured: { url: string; status: number; body: unknown }[] = [];
          page.on('response', async (resp) => {
            const u = resp.url();
            if (/copytrade|copy_trading|leader/i.test(u) && !/\.(js|css|png|jpg|woff|svg)/i.test(u)) {
              try {
                const ct = resp.headers()['content-type'] || '';
                if (ct.includes('json')) {
                  const body = await resp.json().catch(() => null);
                  if (body) captured.push({ url: u, status: resp.status(), body });
                }
              } catch { /* ignore */ }
            }
          });
          for (const pagePath of PAGE_PATHS) {
            try {
              await page.goto(domain + pagePath, { waitUntil: 'domcontentloaded', timeout: 45000 });
            } catch { /* continue */ }
            await page.waitForTimeout(4000);
            if (captured.length) {
              const list = extractList(captured[0].body);
              if (list.length) {
                await ctx.close();
                return list.map(normalizeLeader).slice(0, limit);
              }
            }
            const html = await page.content().catch(() => '');
            const m = html.match(/<script id="__NEXT_DATA__" type="application\/json"[^>]*>([\s\S]*?)<\/script>/);
            if (m) {
              try {
                const nd = JSON.parse(m[1]);
                const list = extractList(nd?.props?.pageProps?.leaderList || nd?.props?.pageProps?.traderList || nd?.props?.pageProps?.fallback || nd);
                if (list.length) {
                  await ctx.close();
                  return list.map(normalizeLeader).slice(0, limit);
                }
              } catch { /* ignore */ }
            }
          }
          await ctx.close();
        }
      } finally {
        await browser.close().catch(() => undefined);
      }
    } catch (e) {
      this.lastError = `Gate 浏览器策略失败: ${String(e).slice(0, 120)}`;
    }
    return null;
  }

  async fetchLeaders(limit = 50): Promise<Leader[]> {
    if (this.collectMode === 'browser') {
      const fromBrowser = await this.fetchLeadersBrowser(limit);
      if (fromBrowser?.length) return fromBrowser;
    }
    const leaders = await this.fetchApi(LEADER_LIST_PATHS, { page: 1, limit }, normalizeLeader);
    if (!leaders.length && this.collectMode === 'auto') {
      const fromBrowser = await this.fetchLeadersBrowser(limit);
      if (fromBrowser?.length) {
        this.lastError = undefined;
        return fromBrowser;
      }
    }
    this.lastError = leaders.length ? undefined : 'Gate 榜单抓取失败（403/被墙/需住宅代理）';
    return leaders.slice(0, limit);
  }

  async fetchPositions(leaderId: string): Promise<Position[]> {
    return this.fetchApi(LEADER_POS_PATHS, { uid: leaderId, leader_id: leaderId, status: 'open', limit: 100 }, normalizePosition);
  }

  async fetchProfile(leaderId: string): Promise<TraderProfile> {
    const [leaders, positions] = await Promise.all([
      this.fetchLeaders(200),
      this.fetchPositions(leaderId),
    ]);
    const leader = leaders.find((l) => l.leaderId === leaderId);
    return {
      sourceId: leaderId,
      date: new Date().toISOString().slice(0, 10),
      pnl: leader?.pnl ?? 0,
      winRate: (leader?.winRate ?? 0) / 100,
      maxDrawdown: (leader?.maxDrawdown ?? 0) / 100,
      aum: leader?.aum ?? 0,
      sharpe: leader?.sharpe ?? 0,
      snapshotJson: { positions: positions.length, leader },
    };
  }

  /** 模式 B 预留：Gate 小号 WebSocket 跟单 */
  subscribe(): void {
    // 预留：模式 B（小号长连接），后续实现
  }

  /**
   * 中国适配：先实测直连（国内住宅 IP 可过 Akamai 时无需代理），
   * 仅 403/530/连接失败 且未配代理时提示配置 GATE_PROXY。
   */
  async health(): Promise<{ ok: boolean; latencyMs: number; lastError?: string }> {
    const started = Date.now();
    if (isHostBlocked(DOMAINS[0])) {
      return { ok: false, latencyMs: Date.now() - started, lastError: 'Gate 主机处于被墙冷却期（5 分钟后再试），需配置 GATE_PROXY 住宅代理或国内住宅 IP 直连' };
    }
    const r = await httpGetJson(buildUrl(DOMAINS[0], LEADER_LIST_PATHS[0], { page: 1, limit: 1 }), this.proxy, this.locale);
    if (r.ok && extractList(r.data).length) {
      return { ok: true, latencyMs: Date.now() - started };
    }
    markHostBlocked(DOMAINS[0], r.status);
    const blocked = r.status === 403 || r.status === 530 || r.status === 0;
    const reason = blocked && !this.proxy
      ? 'Gate 网页被 Akamai 拦截（403/530/连接失败），需配置 GATE_PROXY 住宅代理，或改用国内住宅 IP 直连'
      : r.error ?? 'Gate 接口不可用';
    return { ok: false, latencyMs: Date.now() - started, lastError: reason };
  }
}
