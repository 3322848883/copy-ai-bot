import { describe, expect, it } from 'vitest';
import { assertRewardTransition, decrypt, encrypt, maskKey, BusinessError, ErrorCodes } from '@copy-ai/core';

function expectCode(fn: () => void, code: string) {
  let err: unknown;
  try { fn(); } catch (e) { err = e; }
  expect((err as { code?: string } | undefined)?.code).toBe(code);
}
import { checkTtl } from '@copy-ai/engine';
import type { Signal } from '@copy-ai/core';

describe('crypto (AES-256-GCM)', () => {
  const secret = 'test-master-secret-32-chars-long!';
  it('加解密往返', () => {
    const enc = encrypt('api-secret-abc-123', secret);
    expect(enc.split(':')).toHaveLength(3);
    expect(decrypt(enc, secret)).toBe('api-secret-abc-123');
  });
  it('密钥错误解密失败', () => {
    const enc = encrypt('hello', secret);
    expect(() => decrypt(enc, 'wrong-secret-32-chars-long!!')).toThrow();
  });
  it('maskKey 前4后4', () => {
    expect(maskKey('1234567890abcdef')).toBe('1234****cdef');
    expect(maskKey('short')).toBe('****');
  });
});

describe('奖励 8 态状态机', () => {
  it('合法迁移', () => {
    expect(() => assertRewardTransition('VERIFYING', 'WITHDRAWABLE')).not.toThrow();
    expect(() => assertRewardTransition('WITHDRAWING', 'PAID')).not.toThrow();
    expect(() => assertRewardTransition('PAID', 'ROLLED_BACK')).not.toThrow();
  });
  it('非法迁移抛错', () => {
    expect(() => assertRewardTransition('VERIFYING', 'PAID')).toThrow(BusinessError);
    expectCode(() => assertRewardTransition('CANCELLED', 'WITHDRAWABLE'), ErrorCodes.REWARD_ILLEGAL_TRANSITION);
  });
});

describe('信号 TTL', () => {
  const base: Signal = {
    signalId: 's1', source: 'OKX', mode: 'A', leaderId: 'L1', leaderName: 'x',
    instId: 'BTC_USDT', side: 'LONG', action: 'OPEN', size: 1, entryPrice: 100,
    leverage: 10, ts: new Date().toISOString(), ttlSec: 10, dedupeKey: 'k',
  };
  it('10s 内通过', () => {
    const res = checkTtl(base, Date.now() + 3000);
    expect(res.ok).toBe(true);
  });
  it('超时丢弃', () => {
    const res = checkTtl(base, Date.now() + 11000);
    expect(res.ok).toBe(false);
    expect(res.reason).toContain('TTL_EXPIRED');
  });
});
