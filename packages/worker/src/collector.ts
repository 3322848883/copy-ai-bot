import { and, eq } from 'drizzle-orm';
import { QUEUE_NAMES, uuid } from '@copy-ai/core';
import type { AppConfig, Exchange, Leader, Position, Signal } from '@copy-ai/core';
import type { DB } from '@copy-ai/db';
import { signalEvents, signalSources } from '@copy-ai/db';
import { createCollector, type BinanceRawOrder, type SignalSourceAdapter } from '@copy-ai/collectors';
import {
  diffSignals, signalTtlSec, createCursor, primeCursor, extractNewTrades, applyTrade,
  bookToPositions, binanceToRawTrades, effectsToSignals,
  type DerivedPosition, type TradeCursor,
} from '@copy-ai/engine';
import type { QueueMap } from './queues.js';
import { createAlert } from './services/alerts.js';

/**
 * 采集 worker：每所一个队列（独立子进程语义），
 * 轮询榜单 → 维护两级池 → 差分 → 发布信号到 signal.pipeline。
 * 启动/重连先 initialSync 收满快照，防存量仓误报。
 */

const ENABLE_KEY: Record<Exchange, keyof AppConfig> = {
  GATE: 'COLLECTOR_GATE_ENABLED',
  OKX: 'COLLECTOR_OKX_ENABLED',
  BITGET: 'COLLECTOR_BITGET_ENABLED',
  BYBIT: 'COLLECTOR_BYBIT_ENABLED',
  BINANCE: 'COLLECTOR_BINANCE_ENABLED',
};

const POLL_INTERVAL_MS: Record<Exchange, number> = {
  GATE: 8000,
  OKX: 5000,
  BITGET: 5000,
  BYBIT: 10000,
  BINANCE: 10000,
};

/** 基线快照新鲜窗口：重启后基线在该窗口内可直接恢复差分（过期则重建） */
const BASELINE_FRESH_MS = 5 * 60 * 1000;

export class CollectorRunner {
  private adapters = new Map<Exchange, SignalSourceAdapter>();
  /** leaderId → 上一轮持仓快照 */
  private snapshots = new Map<string, Map<string, Position>>();
  /** 成交驱动：leaderId → 成交游标（已处理到的成交时间） */
  private tradeCursors = new Map<string, TradeCursor>();
  /** 成交驱动：leaderId → 由成交流水推导的持仓簿 */
  private orderBooks = new Map<string, Map<string, DerivedPosition>>();

  constructor(
    private cfg: AppConfig,
    private db: DB,
    private queues: QueueMap,
  ) {}

  private adapter(exchange: Exchange): SignalSourceAdapter {
    let a = this.adapters.get(exchange);
    if (!a) {
      const common = { proxy: this.cfg.GATE_PROXY, collectMode: this.cfg.GATE_COLLECT_MODE, locale: this.cfg.GATE_LOCALE };
      const c = exchange === 'BINANCE'
        ? { proxy: this.cfg.BINANCE_PROXY, collectMode: this.cfg.BINANCE_COLLECT_MODE, locale: this.cfg.BINANCE_LOCALE, browserExecutablePath: this.cfg.BINANCE_BROWSER_PATH, probeLeaderId: this.cfg.BINANCE_PROBE_LEADER_ID }
        : common;
      a = createCollector(exchange, c);
      this.adapters.set(exchange, a);
    }
    return a;
  }

  private enabled(exchange: Exchange): boolean {
    return Boolean(this.cfg[ENABLE_KEY[exchange]]);
  }

  /** 单轮采集（BullMQ repeatable job 调用） */
  async runCycle(exchange: Exchange): Promise<void> {
    if (!this.enabled(exchange)) return;
    const adapter = this.adapter(exchange);
    try {
      await adapter.init();
    } catch (e) {
      await createAlert(this.db, 'COLLECTOR_DOWN', `[${exchange}] 初始化失败: ${String(e).slice(0, 120)}`, `collector.${exchange}`, 'ERROR');
      return;
    }
    const health = await adapter.health();
    if (!health.ok) {
      await createAlert(this.db, 'COLLECTOR_DOWN', `[${exchange}] ${health.lastError ?? 'health 不可用'}`, `collector.${exchange}`, 'WARN');
      return;
    }

    // 1) 榜单 → 两级池 PENDING 池 upsert
    const leaders = await adapter.fetchLeaders(200);
    for (const leader of leaders) {
      if (!leader.leaderId || !leader.nickname) continue;
      await this.upsertSource(exchange, leader);
    }

    // 2) 已添加池 → 拉持仓 → 差分
    const added = await this.db.select().from(signalSources)
      .where(and(eq(signalSources.exchange, exchange), eq(signalSources.pool, 'ADDED'), eq(signalSources.status, 'ACTIVE')));
    for (const source of added) {
      if (source.visibility === 'HIDDEN') continue; // 仅画像不可跟单
      // 币安：成交驱动（操作记录 → 持仓推导）
      if (exchange === 'BINANCE') {
        try {
          await this.runOrderDriven(adapter, source);
        } catch {
          // 单源失败不影响其他
        }
        continue;
      }
      let positions: Position[] = [];
      try {
        positions = await adapter.fetchPositions(source.leaderId);
      } catch {
        continue; // 单源失败不影响其他
      }
      const visible = positions.filter((p) => p.symbol && p.symbol !== 'HIDDEN');
      const prev = this.snapshots.get(source.leaderId)
        ?? this.hydrateBaseline(source); // DB 基线新鲜则恢复，重启零误报窗口
      if (!prev) {
        // initialSync：仅建快照不发信号（防存量仓误报 OPEN），并持久化基线
        const fresh = new Map(visible.map((p) => [p.symbol, p]));
        this.snapshots.set(source.leaderId, fresh);
        await this.persistBaseline(source.id, fresh);
        continue;
      }
      const signals = diffSignals(
        {
          source: exchange,
          mode: 'A',
          leaderId: source.leaderId,
          leaderName: source.leaderName,
          ttlSec: signalTtlSec('A'),
        },
        prev,
        visible,
      );
      this.snapshots.set(source.leaderId, new Map(visible.map((p) => [p.symbol, p])));
      await this.persistBaseline(source.id, this.snapshots.get(source.leaderId) as Map<string, Position>);
      for (const sig of signals) {
        await this.publish(exchange, source.leaderId, source.leaderName, sig);
      }
    }
  }

  /**
   * 币安成交驱动采集：以「操作记录（order-history）」逐笔成交推导持仓并产出信号。
   * 相比快照 diff 的优势：毫秒级 sourceTime、不漏两次轮询之间的瞬时开平。
   * 冷启动以 positions 快照建持仓底并定位游标，不发历史信号。
   */
  private async runOrderDriven(adapter: SignalSourceAdapter, source: typeof signalSources.$inferSelect): Promise<void> {
    const binance = adapter as unknown as {
      fetchOrderHistory: (id: string, size?: number) => Promise<BinanceRawOrder[]>;
      fetchPositions: (id: string) => Promise<Position[]>;
    };
    let book = this.orderBooks.get(source.leaderId);
    let cursor = this.tradeCursors.get(source.leaderId);

    if (!book || !cursor) {
      // 冷启动：快照建底 + 游标定位到最新成交
      const [orders, positions] = await Promise.all([
        binance.fetchOrderHistory(source.leaderId, 50),
        binance.fetchPositions(source.leaderId),
      ]);
      book = new Map();
      cursor = createCursor();
      primeCursor(binanceToRawTrades(orders), cursor);
      for (const p of positions) {
        book.set(p.symbol, {
          instId: p.symbol, side: p.side, size: p.size, avgCost: p.entryPrice, lastTradeAt: cursor.lastOrderTime || Date.now(),
        });
      }
      this.orderBooks.set(source.leaderId, book);
      this.tradeCursors.set(source.leaderId, cursor);
      await this.persistBaseline(source.id, bookToPositions(book));
      return;
    }

    const orders = await binance.fetchOrderHistory(source.leaderId, 50);
    const fresh = extractNewTrades(binanceToRawTrades(orders), cursor);
    if (fresh.length > 0) {
      const effects = fresh.flatMap((t) => applyTrade(book as Map<string, DerivedPosition>, t).effects);
      const signals = effectsToSignals(
        { source: 'BINANCE', mode: 'A', leaderId: source.leaderId, leaderName: source.leaderName, ttlSec: signalTtlSec('A') },
        effects,
      );
      for (const sig of signals) await this.publish('BINANCE', source.leaderId, source.leaderName, sig);
      await this.persistBaseline(source.id, bookToPositions(book));
    }

    // 校准：快照有仓的标的以快照为准（快照对部分标的可能盲区，故不删除推导仓）
    const snapshot = await binance.fetchPositions(source.leaderId);
    for (const p of snapshot) {
      const cur = book.get(p.symbol);
      if (!cur || Math.abs(cur.size - p.size) > 1e-6 || cur.side !== p.side) {
        book.set(p.symbol, { instId: p.symbol, side: p.side, size: p.size, avgCost: cur?.avgCost ?? p.entryPrice, lastTradeAt: Date.now() });
      }
    }
    if (snapshot.length === 0 && book.size > 0) {
      for (const [instId, p] of book) {
        if (Date.now() - p.lastTradeAt > 30 * 60 * 1000) book.delete(instId);
      }
    }
  }

  /** DB 基线恢复：baselineReady 且 baselineAt 在新鲜窗口内 → 还原快照（无则返回 null 走 initialSync） */
  private hydrateBaseline(source: typeof signalSources.$inferSelect): Map<string, Position> | null {
    if (!source.baselineReady || !source.baselineJson) return null;
    if (!source.baselineAt || Date.now() - source.baselineAt.getTime() > BASELINE_FRESH_MS) return null;
    try {
      const rows = source.baselineJson as { symbol: string; side: string; size: number; entryPrice: number; leverage?: number }[];
      if (!Array.isArray(rows)) return null;
      const map = new Map<string, Position>();
      for (const r of rows) {
        if (!r?.symbol) continue;
        map.set(r.symbol, {
          symbol: r.symbol,
          side: r.side === 'SHORT' ? 'SHORT' : 'LONG',
          size: Number(r.size) || 0,
          entryPrice: Number(r.entryPrice) || 0,
          leverage: r.leverage ?? 1,
        });
      }
      this.snapshots.set(source.leaderId, map);
      return map;
    } catch {
      return null;
    }
  }

  /** 基线持久化：signal_sources.baseline_json/at/ready（重启零误报窗口的关键） */
  private async persistBaseline(sourceId: string, snapshot: Map<string, Position> | Position[]): Promise<void> {
    try {
      const list = Array.isArray(snapshot) ? snapshot : [...snapshot.values()];
      const rows = list.map((p) => ({
        symbol: p.symbol,
        side: p.side,
        size: p.size,
        entryPrice: p.entryPrice,
        leverage: p.leverage ?? 1,
      }));
      await this.db.update(signalSources)
        .set({ baselineJson: rows, baselineAt: new Date(), baselineReady: true })
        .where(eq(signalSources.id, sourceId));
    } catch { /* 基线持久化失败不影响本轮采集 */ }
  }

  private async upsertSource(exchange: Exchange, leader: Leader): Promise<void> {
    const metricsJson = JSON.stringify(leader);
    try {
      await this.db.insert(signalSources).values({
        id: uuid(),
        exchange,
        leaderId: leader.leaderId,
        leaderName: leader.nickname,
        pool: 'PENDING',
        status: 'ACTIVE',
        visibility: 'VISIBLE',
        metricsJson,
        sortFollowers: leader.followers ?? 0,
        sort7dPnl: String(leader.pnl ?? 0),
      }).onDuplicateKeyUpdate({
        set: {
          leaderName: leader.nickname,
          metricsJson,
          sortFollowers: leader.followers ?? 0,
          sort7dPnl: String(leader.pnl ?? 0),
        },
      });
    } catch { /* 忽略并发冲突 */ }
  }

  private async publish(exchange: Exchange, leaderId: string, leaderName: string, sig: Signal): Promise<void> {
    try {
      await this.db.insert(signalEvents).values({
        id: uuid(),
        signalId: sig.signalId,
        dedupeKey: sig.dedupeKey,
        source: sig.source,
        mode: sig.mode,
        leaderId: sig.leaderId,
        instId: sig.instId,
        side: sig.side,
        action: sig.action,
        size: String(sig.size),
        entryPrice: String(sig.entryPrice),
        leverage: sig.leverage,
        ts: new Date(sig.ts),
        sourceTime: sig.sourceTime && sig.sourceTime !== sig.ts ? new Date(sig.sourceTime) : null,
        ttlSec: sig.ttlSec,
        status: 'RECEIVED',
      });
      await this.queues[QUEUE_NAMES.SIGNAL_PIPELINE].add('signal', { signalId: sig.signalId });
    } catch {
      // dedupe_key 唯一冲突 → 幂等跳过
    }
  }
}
