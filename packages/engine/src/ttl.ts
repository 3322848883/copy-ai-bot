import type { Signal } from '@copy-ai/core';

/** 模式 A 超 10s、模式 B 超 5s 丢弃（常量在 core/enums） */
export function checkTtl(signal: Signal, nowMs = Date.now()): { ok: boolean; reason?: string } {
  const ts = Date.parse(signal.ts);
  if (Number.isNaN(ts)) return { ok: false, reason: 'INVALID_TS' };
  const ageMs = nowMs - ts;
  if (ageMs > signal.ttlSec * 1000) {
    return { ok: false, reason: `TTL_EXPIRED:${Math.floor(ageMs / 1000)}s>${signal.ttlSec}s` };
  }
  return { ok: true };
}
