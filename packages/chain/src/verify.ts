import { tronHex41ToBase58 } from './hd.js';

/**
 * 链上交易核实（公开浏览器 API，不跑全节点）
 * TRC-20: TronGrid；BEP-20/ERC-20: BscScan/Etherscan（tokentx）
 */

export interface VerifyResult {
  ok: boolean;            // 接口可查且交易存在
  matched: boolean;       // 收款地址 + 金额 ≥ 均匹配
  reason?: string;
  detail?: unknown;
}

async function getJson(url: string, headers: Record<string, string> = {}): Promise<unknown> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 15000);
  try {
    const res = await fetch(url, { signal: ctrl.signal, headers });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** TRC-20 USDT：/v1/transactions/{hash} → parameter.value {to_address(hex41), amount(sun)} */
export async function verifyTronTx(
  txHash: string, expectedTo: string, expectedAmountUsdt: number, apiKey?: string,
): Promise<VerifyResult> {
  const url = `https://api.trongrid.io/v1/transactions/${txHash}`;
  const headers: Record<string, string> = apiKey ? { 'TRON-PRO-API-KEY': apiKey } : {};
  const body = await getJson(url, headers) as { data?: { raw_data?: { contract?: { parameter?: { value?: { to_address?: string; amount?: string | number } } }[] } }[] } | null;
  const tx = body?.data?.[0];
  if (!tx) return { ok: false, matched: false, reason: 'TX_NOT_FOUND' };
  const value = tx.raw_data?.contract?.[0]?.parameter?.value;
  if (!value) return { ok: false, matched: false, reason: 'NO_TRANSFER', detail: body };
  const toBase58 = value.to_address ? tronHex41ToBase58(value.to_address) : '';
  const amountSun = typeof value.amount === 'string' ? parseFloat(value.amount) : Number(value.amount ?? 0);
  const amountUsdt = amountSun / 1e6;
  const toMatched = toBase58.toLowerCase() === expectedTo.toLowerCase();
  const amountMatched = amountUsdt + 1e-6 >= expectedAmountUsdt;
  return { ok: true, matched: toMatched && amountMatched, reason: toMatched && amountMatched ? undefined : 'ADDRESS_OR_AMOUNT_MISMATCH', detail: { toBase58, amountUsdt } };
}

/** BEP-20 / ERC-20 USDT：module=account&action=tokentx&txhash= */
export async function verifyEvmTx(
  chain: 'BEP20' | 'ERC20', txHash: string, expectedTo: string, expectedAmountUsdt: number, apiKey?: string,
): Promise<VerifyResult> {
  const base = chain === 'BEP20' ? 'https://api.bscscan.com/api' : 'https://api.etherscan.io/api';
  const url = `${base}?module=account&action=tokentx&txhash=${txHash}${apiKey ? `&apikey=${apiKey}` : ''}`;
  const body = await getJson(url) as { status?: string; message?: string; result?: { tokenSymbol?: string; to?: string; value?: string; contractAddress?: string }[] | string };
  if (body?.status !== '1' || !Array.isArray(body.result)) {
    return { ok: false, matched: false, reason: 'TX_NOT_FOUND', detail: body };
  }
  const tx = body.result.find((r) => r.tokenSymbol?.toUpperCase() === 'USDT' && r.to?.toLowerCase() === expectedTo.toLowerCase());
  if (!tx) return { ok: false, matched: false, reason: 'NO_USDT_TRANSFER_TO_EXPECTED' };
  const amountWei = BigInt(tx.value ?? '0');
  const expectedWei = BigInt(Math.round(expectedAmountUsdt * 1e18));
  const matched = amountWei >= expectedWei;
  return { ok: true, matched, reason: matched ? undefined : 'AMOUNT_LOW', detail: { amountUsdt: Number(amountWei) / 1e18 } };
}

export async function verifyChainTx(
  chain: 'TRC20' | 'BEP20' | 'ERC20', txHash: string, expectedTo: string, expectedAmountUsdt: number, apiKeys: { tron?: string; bsc?: string; eth?: string },
): Promise<VerifyResult> {
  if (chain === 'TRC20') return verifyTronTx(txHash, expectedTo, expectedAmountUsdt, apiKeys.tron);
  return verifyEvmTx(chain, txHash, expectedTo, expectedAmountUsdt, chain === 'BEP20' ? apiKeys.bsc : apiKeys.eth);
}
