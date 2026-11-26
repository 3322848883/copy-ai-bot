/**
 * 多源实时监控 · 成交驱动（不依赖 DB/Redis）
 *
 * 持仓由「操作记录（order-history）」逐笔重放得出：拿到毫秒级成交时间（sourceTime），
 * 不漏两次轮询之间的瞬时开平；positions 快照仅用于校准兜底。
 *
 * 用法：
 *   npm run monitor:leader -- --id=5075281354358777856
 *   npm run monitor:leader -- --id=5075281354358777856,1234567890 --name=熬鹰资本,另一位
 *   npm run monitor:leader -- --id=xxx --interval=2 --rounds=100 --out=D:/logs/leader.jsonl
 *
 * 实测约束：order-history 只能取最新 50 笔（pageSize≤50、仅第 1 页），
 * 且相邻请求必须间隔 ≥2s（否则 code=11012005）。多带单员时一轮耗时
 * ≈ 人数 × 2s，因此 --interval 是「轮与轮之间的额外等待」，不是每人刷新周期。
 */
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig, type Position } from '../packages/core/src/index.js';
import { BinanceCollectorAdapter, binanceSymbolToUnified } from '../packages/collectors/src/index.js';
import {
  createCursor, primeCursor, extractNewTrades, applyTrade, reconcileBook,
  type DerivedPosition, type TradeCursor,
} from '../packages/engine/src/index.js';

const root = path.resolve(__dirname, '..');

function parseEnv(file: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!fs.existsSync(file)) return out;
  for (const raw of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const idx = line.indexOf('=');
    if (idx < 0) continue;
    out[line.slice(0, idx).trim()] = line.slice(idx + 1).trim().replace(/^"(.*)"$/, '$1').replace(/^'(.*)'$/, '$1');
  }
  return out;
}

function arg(name: string, fallback: string): string {
  const hit = process.argv.slice(2).find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
}

const LEADER_IDS = arg('id', '5075281354358777856')
  .split(',').map((s) => s.trim()).filter(Boolean);
const NAMES = arg('name', '').split(',').map((s) => s.trim());
/** 2s 是服务端限流下限，低于此值必然失败 */
const INTERVAL_SEC = Math.max(2, Number(arg('interval', '2')) || 2);
const ROUNDS = Math.max(0, Number(arg('rounds', '0')) || 0);
const OUT = arg('out', '');
const RECONCILE_EVERY = 10;
/** 推导有仓但快照没有时，超过该时长无新成交才认定已平（快照对部分标的存在盲区） */
const STALE_NO_TRADE_MS = 30 * 60 * 1000;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const now = () => new Date().toLocaleString('zh-CN', { hour12: false });
const fmtTime = (ms: number) => new Date(ms).toLocaleString('zh-CN', { hour12: false });

function log(line: string): void {
  console.log(`[${now()}] ${line}`);
  if (OUT) fs.appendFileSync(OUT, `${JSON.stringify({ at: new Date().toISOString(), line })}\n`);
}

const ACTION_ICON: Record<string, string> = {
  OPEN: '🟢 开仓', ADD: '➕ 加仓', REDUCE: '➖ 减仓', CLOSE: '🔴 平仓',
};

interface LeaderState {
  id: string;
  label: string;
  book: Map<string, DerivedPosition>;
  cursor: TradeCursor;
  bootstrapped: boolean;
  failures: number;
}

function printBook(st: LeaderState): void {
  if (st.book.size === 0) { log(`  ${st.label} 推导持仓：空仓`); return; }
  log(`  ${st.label} 推导持仓 ${st.book.size} 个:`);
  for (const p of st.book.values()) {
    console.log(`      ${p.instId.padEnd(14)} ${p.side.padEnd(5)} size=${String(p.size).padEnd(14)} avgCost=${p.avgCost} 最近成交=${fmtTime(p.lastTradeAt)}`);
  }
}

async function main(): Promise<void> {
  process.env = { ...process.env, ...parseEnv(path.join(root, '.env')), NODE_ENV: 'development' };
  const cfg = loadConfig();

  const states: LeaderState[] = LEADER_IDS.map((id, i) => ({
    id,
    label: NAMES[i] || `带单员${id.slice(-4)}`,
    book: new Map(),
    cursor: createCursor(),
    bootstrapped: false,
    failures: 0,
  }));

  const adapter = new BinanceCollectorAdapter({
    proxy: cfg.BINANCE_PROXY,
    collectMode: cfg.BINANCE_COLLECT_MODE,
    locale: cfg.BINANCE_LOCALE,
    browserExecutablePath: cfg.BINANCE_BROWSER_PATH || process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe',
    probeLeaderId: states[0].id,
  });

  log(`开始监控 ${states.length} 个带单员 · 成交驱动 · 轮间等待 ${INTERVAL_SEC}s（请求限流下限 2s）`);
  for (const st of states) log(`  · ${st.label} (portfolioId=${st.id})`);
  if (OUT) log(`信号日志: ${OUT}`);

  let round = 0;
  let stop = false;
  process.on('SIGINT', () => { stop = true; log('收到中断，退出中…'); });

  try {
    while (!stop) {
      round += 1;

      for (const st of states) {
        if (stop) break;
        try {
          // 1) 首轮：快照建持仓底 + 游标定位到最新成交（不回放历史）
          if (!st.bootstrapped) {
            const [orders, positions] = await Promise.all([
              adapter.fetchOrderHistory(st.id, 50),
              adapter.fetchPositions(st.id),
            ]);
            primeCursor(orders.map(toTrade), st.cursor);
            for (const p of positions) {
              st.book.set(p.symbol, {
                instId: p.symbol, side: p.side, size: p.size, avgCost: p.entryPrice,
                lastTradeAt: orders[0]?.orderTime ?? Date.now(),
              });
            }
            st.bootstrapped = true;
            st.failures = 0;
            log(`[${st.label}] 基线就绪：快照 ${positions.length} 个持仓，游标 ${fmtTime(st.cursor.lastOrderTime)}（历史 50 笔不回放）`);
            if (orders[0]) {
              log(`[${st.label}] 最近成交：${fmtTime(orders[0].orderTime)} ${orders[0].symbol} ${orders[0].side}/${orders[0].positionSide} qty=${orders[0].executedQty}`);
            }
            continue;
          }

          // 2) 增量：只处理新成交
          const orders = await adapter.fetchOrderHistory(st.id, 50);
          const fresh = extractNewTrades(orders.map(toTrade), st.cursor);
          st.failures = 0;

          if (fresh.length === 0) {
            if (round % 30 === 0) log(`[${st.label}] 第 ${round} 轮：无新成交（游标 ${fmtTime(st.cursor.lastOrderTime)}）`);
          } else {
            log(`[${st.label}] 第 ${round} 轮：捕获 ${fresh.length} 笔新成交`);
            for (const t of fresh) {
              const instId = binanceSymbolToUnified(t.symbol);
              const before = st.book.get(instId)?.size ?? 0;
              const { effects } = applyTrade(st.book, t);
              for (const e of effects) {
                const pnl = e.realizedPnl != null ? ` 已实现盈亏=${e.realizedPnl.toFixed(2)}` : '';
                log(`  ${ACTION_ICON[e.action] ?? e.action}-${e.side} ${e.instId} size=${e.size} @ ${e.price} sourceTime=${e.sourceTime}${pnl}`);
                if (OUT) fs.appendFileSync(OUT, `${JSON.stringify({ at: new Date().toISOString(), leader: st.id, effect: { ...e, trade: undefined } })}\n`);
              }
              log(`    持仓变化：${instId} ${before} → ${st.book.get(instId)?.size ?? 0}`);
            }
            printBook(st);
          }

          // 3) 定期快照校准
          if (round % RECONCILE_EVERY === 0) {
            const snapshot: Position[] = await adapter.fetchPositions(st.id);
            const diffs = reconcileBook(st.book, snapshot);
            if (diffs.length === 0) {
              log(`[${st.label}] 校准通过（快照 ${snapshot.length} 个）`);
            } else {
              for (const d of diffs) {
                const cur = st.book.get(d.instId);
                const age = cur ? Date.now() - cur.lastTradeAt : Infinity;
                if (d.snapshot > 0 && d.side) {
                  log(`[${st.label}] 校准 ${d.instId} 推导=${d.derived} 快照=${d.snapshot} → 采用快照`);
                  st.book.set(d.instId, { instId: d.instId, side: d.side, size: d.snapshot, avgCost: cur?.avgCost ?? 0, lastTradeAt: Date.now() });
                } else if (age > STALE_NO_TRADE_MS) {
                  log(`[${st.label}] 校准 ${d.instId} 推导=${d.derived} 快照=0，${Math.round(age / 60000)} 分钟无成交 → 清零`);
                  st.book.delete(d.instId);
                } else {
                  log(`[${st.label}] 校准 ${d.instId} 推导=${d.derived} 快照=0，但最近有成交 → 保留（快照未覆盖该标的）`);
                }
              }
            }
          }
        } catch (e) {
          st.failures += 1;
          log(`[${st.label}] ⚠️ 第 ${round} 轮失败（连续 ${st.failures} 次）：${String(e).slice(0, 160)}`);
          if (st.failures >= 3) {
            log(`[${st.label}] 连续失败 3 次，重建浏览器会话（持仓簿与游标保留）`);
            await adapter.closeBrowser();
          }
        }
      }

      if (ROUNDS > 0 && round >= ROUNDS) break;
      await sleep(INTERVAL_SEC * 1000);
    }
  } finally {
    await adapter.closeBrowser();
    log(`监控结束，共 ${round} 轮`);
    for (const st of states) log(`  ${st.label} 最终推导持仓 ${st.book.size} 个`);
  }
}

/** 币安原始条目 → engine 的 RawTrade（字段同名，仅做类型收窄） */
function toTrade(o: { symbol: string; baseAsset?: string; quoteAsset?: string; side: 'BUY' | 'SELL'; type?: string; positionSide: 'LONG' | 'SHORT' | 'BOTH'; executedQty: number; avgPrice: number; totalPnl?: number; orderTime: number; orderUpdateTime?: number }) {
  return o;
}

void main().catch((e) => {
  console.error('监控异常退出:', e);
  process.exitCode = 1;
});
