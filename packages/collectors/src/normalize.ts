/**
 * 各所字段标准化工具（原型来自 _research/gate_signal_scraper/lib/normalize.js）
 */

export function pick(obj: Record<string, unknown> | null | undefined, keys: string[], dflt = ''): string {
  if (!obj) return dflt;
  for (const k of keys) {
    const v = obj[k];
    if (v !== undefined && v !== null && v !== '') return String(v);
  }
  return dflt;
}

export function toFloat(v: unknown, d = 0): number {
  if (typeof v === 'number') return Number.isFinite(v) ? v : d;
  const n = parseFloat(String(v ?? '').replace(/,/g, ''));
  return Number.isFinite(n) ? n : d;
}

/** 从各所响应结构中抽取数组（data/result/list/items/records...） */
export function extractList(data: unknown): Record<string, unknown>[] {
  if (Array.isArray(data)) return data as Record<string, unknown>[];
  if (!data || typeof data !== 'object') return [];
  const obj = data as Record<string, unknown>;
  const topKeys = ['data', 'result', 'list', 'leaders', 'traders', 'rows', 'items', 'positions', 'records'];
  for (const k of topKeys) {
    const v = obj[k];
    if (Array.isArray(v)) return v as Record<string, unknown>[];
    if (v && typeof v === 'object') {
      for (const ik of ['list', 'rows', 'data', 'items', 'leaders', 'records']) {
        const inner = (v as Record<string, unknown>)[ik];
        if (Array.isArray(inner)) return inner as Record<string, unknown>[];
      }
    }
  }
  return [];
}

/** 统一交易对 ID：BTC_USDT / BTC_USDT_PERP → BTC_USDT */
export function normalizeSymbol(s: string): string {
  let sym = String(s || '').toUpperCase().trim();
  if (sym.endsWith('_PERP')) sym = sym.slice(0, -5);
  else if (sym.endsWith('USDT_PERPETUAL')) sym = sym.replace('USDT_PERPETUAL', 'USDT');
  else if (sym.endsWith('PERP')) sym = sym.slice(0, -4);
  return sym;
}
