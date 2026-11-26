import { describe, expect, it } from 'vitest';
import { getTableName } from 'drizzle-orm';
import type { DB } from '@copy-ai/db';
import { executeSignal } from '@copy-ai/engine';
import type { ExchangeExecutor } from '@copy-ai/exchanges';
import type { Signal } from '@copy-ai/core';

interface Cond { column: string; value: unknown }

/** 从 drizzle SQL 条件提取 (column, value) 对（支持 eq/and 嵌套） */
function extractConditions(cond: unknown): Cond[] {
  const out: Cond[] = [];
  const walk = (node: unknown) => {
    if (!node || typeof node !== 'object') return;
    const obj = node as { queryChunks?: unknown[] };
    if (!Array.isArray(obj.queryChunks)) return;
    let pendingCol: string | null = null;
    for (const chunk of obj.queryChunks) {
      if (!chunk || typeof chunk !== 'object') continue;
      const c = chunk as { queryChunks?: unknown[]; columnType?: string; name?: string; value?: unknown };
      if (Array.isArray(c.queryChunks)) { walk(chunk); continue; }
      if (c.columnType && typeof c.name === 'string') { pendingCol = c.name; continue; }
      if ('value' in c && !Array.isArray(c.value)) {
        if (pendingCol) { out.push({ column: pendingCol, value: c.value }); pendingCol = null; }
      }
    }
  };
  walk(cond);
  return out;
}

function camel(s: string): string {
  return s.replace(/_([a-z])/g, (_, ch: string) => ch.toUpperCase());
}

function matches(conds: Cond[], row: Record<string, unknown>): boolean {
  return conds.every((c) => {
    const v = row[c.column] ?? row[camel(c.column)];
    return v !== undefined && String(v) === String(c.value);
  });
}

/** 极简 FakeDb：按表存行，支持 select/insert/update/delete/transaction 与 eq 过滤 */
class FakeDb {
  data: Record<string, Record<string, unknown>[]> = {};

  tableRows(table: unknown): Record<string, unknown>[] {
    const name = getTableName(table as never);
    if (!this.data[name]) this.data[name] = [];
    return this.data[name];
  }

  select() {
    return {
      from: (table: unknown) => {
        const rows = this.tableRows(table);
        const chain = {
          _conds: [] as Cond[],
          where: (cond: unknown) => { chain._conds = extractConditions(cond); return chain; },
          orderBy: () => chain,
          limit: () => chain,
          offset: () => chain,
          then: (resolve: (v: unknown) => void) => {
            const filtered = chain._conds.length ? rows.filter((r) => matches(chain._conds, r)) : rows.slice();
            resolve(filtered.slice());
          },
        };
        return chain;
      },
    };
  }

  insert(table: unknown) {
    const rows = this.tableRows(table);
    return {
      values: (v: Record<string, unknown>) => {
        rows.push(v);
        return { onDuplicateKeyUpdate: () => Promise.resolve(), $returningId: () => Promise.resolve() };
      },
    };
  }

  update(table: unknown) {
    const rows = this.tableRows(table);
    return {
      set: (patch: Record<string, unknown>) => ({
        where: (cond: unknown) => {
          const conds = extractConditions(cond);
          const row = rows.find((r) => matches(conds, r));
          if (row) Object.assign(row, patch);
          return Promise.resolve();
        },
      }),
    };
  }

  delete(table: unknown) {
    const rows = this.tableRows(table);
    return {
      where: (cond: unknown) => {
        const conds = extractConditions(cond);
        for (let i = rows.length - 1; i >= 0; i--) {
          if (matches(conds, rows[i])) rows.splice(i, 1);
        }
        return Promise.resolve();
      },
    };
  }

  transaction<T>(fn: (tx: FakeDb) => Promise<T>): Promise<T> {
    return fn(this);
  }
}

function buildSignal(): Signal {
  return {
    signalId: 'sig1', source: 'OKX', mode: 'A', leaderId: 'L1', leaderName: 'trader',
    instId: 'BTC_USDT', side: 'LONG', action: 'OPEN', size: 1, entryPrice: 100,
    leverage: 10, ts: new Date().toISOString(), ttlSec: 10, dedupeKey: 'OKX:L1:BTC_USDT:OPEN:t',
  };
}

function buildExecutor(): ExchangeExecutor {
  return {
    exchange: 'OKX',
    testConnection: async () => ({ ok: true }),
    getPermissionSnapshot: async () => ({ canTrade: true, canWithdraw: false, perms: ['trade'] }),
    getBalance: async () => 1000,
    getContractSpec: async () => ({ exchange: 'OKX', instId: 'BTC_USDT', faceValueUsdt: 100, pricePrecision: 1, sizePrecision: 0, minSize: 1, sizeStep: 1 }),
    setLeverage: async () => {},
    placeOrder: async (req) => ({ exchange: 'OKX', clientOrderId: req.clientOrderId, instId: req.instId, side: req.side, action: req.reduceOnly ? 'CLOSE' : 'OPEN', qty: req.qty, status: 'SUBMITTED', exOrderId: 'EX-1' }),
    closePosition: async (req) => ({ exchange: 'OKX', clientOrderId: req.clientOrderId, instId: req.instId, side: req.side, action: 'CLOSE', qty: req.qty, status: 'SUBMITTED', exOrderId: 'EX-2' }),
    getPosition: async () => null,
    placeTpSl: async () => {},
  };
}

function seedDb(): FakeDb {
  const db = new FakeDb();
  db.data['users'] = [{ id: 'u1', isPlatformFree: false }];
  db.data['subscriptions'] = [{ id: 'sub1', userId: 'u1', status: 'ACTIVE', expireAt: new Date(Date.now() + 3600_000) }];
  db.data['signal_sources'] = [{ id: 'src1', exchange: 'OKX', leaderId: 'L1', leaderName: 'trader' }];
  db.data['strategies'] = [{ id: 'st1', sourceId: 'src1', displayName: 'X' }];
  db.data['bots'] = [{
    id: 'b1', userId: 'u1', strategyId: 'st1', sourceExchange: 'OKX', amountMode: 'FIXED',
    fixedAmountUsdt: '1000', percent: null, marginMode: 'ISOLATED', leverage: 10,
    maxTotalPositionUsdt: null, dailyMaxLossUsdt: null, tpPct: null, slPct: null, status: 'ACTIVE',
  }];
  db.data['signal_events'] = [{ signalId: 'sig1', status: 'RECEIVED', matchedBots: 0 }];
  db.data['orders'] = [];
  db.data['bot_positions'] = [];
  return db;
}

describe('executeSignal 幂等执行（信号→订单→虚拟账本）', () => {
  it('首次执行下单成功并更新虚拟账本', async () => {
    const db = seedDb();
    const deps = { db: db as unknown as DB, getExecutor: async () => buildExecutor() };
    const res = await executeSignal(deps, buildSignal());
    expect(res.matchedBots).toBe(1);
    expect(res.results[0].status).toBe('SUBMITTED');
    expect(db.data['orders']).toHaveLength(1);
    expect(db.data['orders'][0].clientOrderId).toBe('sig1:b1:BTC_USDT:OPEN');
    expect(db.data['bot_positions']).toHaveLength(1);
    expect(parseFloat(db.data['bot_positions'][0].occupiedMargin as string)).toBeCloseTo(100, 6);
    expect(db.data['signal_events'][0].status).toBe('MATCHED');
  });

  it('同信号重复执行 → 幂等跳过（不重复下单）', async () => {
    const db = seedDb();
    const deps = { db: db as unknown as DB, getExecutor: async () => buildExecutor() };
    await executeSignal(deps, buildSignal());
    const second = await executeSignal(deps, buildSignal());
    expect(second.results[0].status).toBe('CANCELLED');
    expect(second.results[0].failReason).toContain('IDEMPOTENT_SKIP');
    expect(db.data['orders']).toHaveLength(1);
  });

  it('机器人 A 失败不影响机器人 B（隔离）', async () => {
    const db = seedDb();
    db.data['bots'].push({
      id: 'b2', userId: 'u1', strategyId: 'st1', sourceExchange: 'OKX', amountMode: 'FIXED',
      fixedAmountUsdt: '100', percent: null, marginMode: 'ISOLATED', leverage: 10,
      maxTotalPositionUsdt: null, dailyMaxLossUsdt: null, tpPct: null, slPct: null, status: 'ACTIVE',
    });
    let call = 0;
    const deps = {
      db: db as unknown as DB,
      getExecutor: async () => {
        call++;
        const exec = buildExecutor();
        // 第一次解析（b1）余额不足；第二次（b2）正常
        return { ...exec, getBalance: async () => (call === 1 ? 5 : 1000) };
      },
    };
    const res = await executeSignal(deps, buildSignal());
    const b1 = res.results.find((r) => r.botId === 'b1');
    const b2 = res.results.find((r) => r.botId === 'b2');
    expect(b1?.status).toBe('FAILED');
    expect(b2?.status).toBe('SUBMITTED');
    expect(db.data['orders']).toHaveLength(2); // 1 失败记录 + 1 成功
  });
});
