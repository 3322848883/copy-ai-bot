import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { BusinessError, ErrorCodes, decrypt, encrypt, maskKey, uuid } from '@copy-ai/core';
import { bindCredentialInput } from '@copy-ai/core';
import type { Exchange } from '@copy-ai/core';
import { exchangeCredentials } from '@copy-ai/db';
import { createExecutor } from '@copy-ai/exchanges';
import { authedProcedure, router } from '../context.js';

const PASSPHRASE_EXCHANGES: Exchange[] = ['OKX', 'BITGET'];

async function validateCredential(
  exchange: Exchange, apiKey: string, apiSecret: string, passphrase: string | undefined,
): Promise<{ ok: boolean; perms: string[]; canTrade: boolean; canWithdraw: boolean; error?: string }> {
  try {
    const executor = createExecutor(exchange, { apiKey, apiSecret, passphrase });
    const conn = await executor.testConnection();
    if (!conn.ok) return { ok: false, perms: [], canTrade: false, canWithdraw: false, error: conn.error ?? '连接失败' };
    const perm = await executor.getPermissionSnapshot();
    if (!perm.canTrade) {
      return { ok: false, perms: perm.perms, canTrade: false, canWithdraw: perm.canWithdraw, error: 'API Key 缺少交易权限' };
    }
    if (perm.canWithdraw) {
      return { ok: false, perms: perm.perms, canTrade: true, canWithdraw: true, error: '安全红线：禁止绑定含提现权限的 API Key' };
    }
    return { ok: true, perms: perm.perms, canTrade: true, canWithdraw: false };
  } catch (e) {
    return { ok: false, perms: [], canTrade: false, canWithdraw: false, error: String(e).slice(0, 160) };
  }
}

export const credentialsRouter = router({
  /** 绑定：实时强校验（连通 + 认证 + 有交易无提现）→ AES-256-GCM 加密入库 */
  bind: authedProcedure.input(bindCredentialInput).mutation(async ({ ctx, input }) => {
    const userId = ctx.user!.id;
    if (PASSPHRASE_EXCHANGES.includes(input.exchange) && !input.passphrase) {
      throw new BusinessError(ErrorCodes.VALIDATION_FAILED, `${input.exchange} 需要 passphrase`);
    }
    const existing = await ctx.db.select({ id: exchangeCredentials.id }).from(exchangeCredentials)
      .where(and(eq(exchangeCredentials.userId, userId), eq(exchangeCredentials.exchange, input.exchange)))
      .limit(1);

    const result = await validateCredential(input.exchange, input.apiKey, input.apiSecret, input.passphrase);
    if (!result.ok) {
      throw new BusinessError(ErrorCodes.CRED_VALIDATION_FAILED, `凭证校验失败：${result.error}`, 400, { perms: result.perms });
    }
    if (result.canWithdraw) {
      throw new BusinessError(ErrorCodes.CRED_WITHDRAW_PERM_DENIED, '安全红线：禁止绑定含提现权限的 API Key', 400);
    }

    const values = {
      userId,
      exchange: input.exchange,
      apiKeyEnc: encrypt(input.apiKey, ctx.cfg.ENC_MASTER_SECRET),
      apiSecretEnc: encrypt(input.apiSecret, ctx.cfg.ENC_MASTER_SECRET),
      passphraseEnc: input.passphrase ? encrypt(input.passphrase, ctx.cfg.ENC_MASTER_SECRET) : null,
      perms: JSON.stringify(result.perms),
      status: 'VALID',
      checkedAt: new Date(),
    };

    if (existing[0]) {
      await ctx.db.update(exchangeCredentials).set(values).where(eq(exchangeCredentials.id, existing[0].id));
    } else {
      await ctx.db.insert(exchangeCredentials).values({ id: uuid(), ...values });
    }
    return { ok: true, exchange: input.exchange, maskedKey: maskKey(input.apiKey), perms: result.perms };
  }),

  /** 列表：脱敏（前 4 后 4）+ 每所状态 */
  list: authedProcedure.query(async ({ ctx }) => {
    const rows = await ctx.db.select().from(exchangeCredentials).where(eq(exchangeCredentials.userId, ctx.user!.id));
    const exchanges: Exchange[] = ['GATE', 'OKX', 'BITGET', 'BYBIT', 'BINANCE'];
    const map = new Map(rows.map((r) => [r.exchange, r]));
    return exchanges.map((exchange) => {
      const row = map.get(exchange);
      if (!row) return { exchange, bound: false };
      return {
        exchange, bound: true,
        maskedKey: maskKey(decrypt(row.apiKeyEnc, ctx.cfg.ENC_MASTER_SECRET)),
        status: row.status, perms: row.perms as string[] | null,
        checkedAt: row.checkedAt?.toISOString() ?? null,
      };
    });
  }),

  /** 重新校验并更新状态 */
  test: authedProcedure.input(z.object({ exchange: z.enum(['GATE', 'OKX', 'BYBIT', 'BITGET', 'BINANCE']) })).mutation(async ({ ctx, input }) => {
    const rows = await ctx.db.select().from(exchangeCredentials)
      .where(and(eq(exchangeCredentials.userId, ctx.user!.id), eq(exchangeCredentials.exchange, input.exchange)))
      .limit(1);
    const row = rows[0];
    if (!row) throw new BusinessError(ErrorCodes.CRED_NOT_FOUND, '未绑定该所凭证');
    const apiKey = decrypt(row.apiKeyEnc, ctx.cfg.ENC_MASTER_SECRET);
    const apiSecret = decrypt(row.apiSecretEnc, ctx.cfg.ENC_MASTER_SECRET);
    const passphrase = row.passphraseEnc ? decrypt(row.passphraseEnc, ctx.cfg.ENC_MASTER_SECRET) : undefined;
    const result = await validateCredential(input.exchange, apiKey, apiSecret, passphrase);
    await ctx.db.update(exchangeCredentials).set({
      status: result.ok ? 'VALID' : 'INVALID',
      perms: JSON.stringify(result.perms),
      checkedAt: new Date(),
    }).where(eq(exchangeCredentials.id, row.id));
    if (!result.ok) {
      throw new BusinessError(ErrorCodes.CRED_TEST_FAILED, `校验失败：${result.error}`, 400, { perms: result.perms });
    }
    return { ok: true, exchange: input.exchange, perms: result.perms };
  }),

  /** 解绑 */
  unbind: authedProcedure.input(z.object({ exchange: z.enum(['GATE', 'OKX', 'BYBIT', 'BITGET', 'BINANCE']) })).mutation(async ({ ctx, input }) => {
    await ctx.db.delete(exchangeCredentials)
      .where(and(eq(exchangeCredentials.userId, ctx.user!.id), eq(exchangeCredentials.exchange, input.exchange)));
    return { ok: true };
  }),
});
