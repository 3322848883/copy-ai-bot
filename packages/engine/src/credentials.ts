import { and, eq } from 'drizzle-orm';
import { BusinessError, ErrorCodes, decrypt } from '@copy-ai/core';
import type { Exchange } from '@copy-ai/core';
import type { DB } from '@copy-ai/db';
import { exchangeCredentials } from '@copy-ai/db';
import { createExecutor } from '@copy-ai/exchanges';
import type { ExchangeExecutor } from '@copy-ai/exchanges';

/**
 * 凭证解析：DB 密文 → 解密 → 创建交易所执行器。
 * api（test 接口）与 worker（引擎）共用。
 */
export function createCredentialResolver(db: DB, masterSecret: string) {
  return async (userId: string, exchange: Exchange): Promise<ExchangeExecutor> => {
    const rows = await db.select().from(exchangeCredentials)
      .where(and(eq(exchangeCredentials.userId, userId), eq(exchangeCredentials.exchange, exchange)))
      .limit(1);
    const row = rows[0];
    if (!row) {
      throw new BusinessError(ErrorCodes.CRED_NOT_FOUND, `未绑定 ${exchange} API 凭证`);
    }
    return createExecutor(exchange, {
      apiKey: decrypt(row.apiKeyEnc, masterSecret),
      apiSecret: decrypt(row.apiSecretEnc, masterSecret),
      passphrase: row.passphraseEnc ? decrypt(row.passphraseEnc, masterSecret) : undefined,
    });
  };
}

export type CredentialResolver = ReturnType<typeof createCredentialResolver>;
