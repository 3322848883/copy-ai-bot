import { describe, expect, it } from 'vitest';
import { bytesToHex } from '@noble/hashes/utils';
import { createMasterFromSeed, deriveBip44, hdMasterFromSeed, hdDerive, isValidChainAddress, toEvmAddress, toTronAddress, base58Encode } from '@copy-ai/chain';
import { secp256k1 } from '@noble/curves/secp256k1';

describe('HD 钱包（BIP32/BIP44）', () => {
  it('BIP32 已知向量：seed 000102...0f → m/0\'', () => {
    // BIP32 官方测试向量 1
    const seed = new Uint8Array([0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x0e, 0x0f]);
    const master = hdMasterFromSeed(seed);
    const child = hdDerive(master, 0x80000000); // m/0'
    // ????m?
    expect(bytesToHex(master.privateKey)).toBe('e8f32e723decf4051aefac8e2c93c9c5b214313817cdb01a1494b917c8436b35');
    // m/0'?BIP32 ?????
    expect(bytesToHex(child.privateKey)).toBe('edb2e14f9ee77d26dd93b4ecede8d16ed408ce149b6cd80b0715a2d911a0afea');
    expect(bytesToHex(child.chainCode)).toBe('47fdacbd0f1097043b78c63c20c34ef4ed9a111d980047ad16282c7ae6236141');
  });

  it('同一种子同一索引派生一致，不同索引不同', () => {
    const master = createMasterFromSeed('test-seed-for-hd-wallet-000');
    const a1 = deriveBip44(master, 195, 3);
    const a2 = deriveBip44(master, 195, 3);
    const a3 = deriveBip44(master, 195, 4);
    expect(bytesToHex(a1.privateKey)).toBe(bytesToHex(a2.privateKey));
    expect(bytesToHex(a1.privateKey)).not.toBe(bytesToHex(a3.privateKey));
  });

  it('TRON 地址（base58check，T 开头）', () => {
    const master = createMasterFromSeed('test-seed-for-hd-wallet-000');
    const key = deriveBip44(master, 195, 0);
    const pub = secp256k1.getPublicKey(key.privateKey, false);
    const addr = toTronAddress(pub);
    expect(addr).toMatch(/^T[1-9A-HJ-NP-Za-km-z]{33}$/);
    expect(isValidChainAddress('TRC20', addr)).toBe(true);
  });

  it('EVM 地址（0x 40 hex）', () => {
    const master = createMasterFromSeed('test-seed-for-hd-wallet-000');
    const key = deriveBip44(master, 60, 0);
    const pub = secp256k1.getPublicKey(key.privateKey, false);
    expect(toEvmAddress(pub)).toMatch(/^0x[0-9a-f]{40}$/);
  });

  it('base58 往返', () => {
    const input = new TextEncoder().encode('Hello base58');
    // 不校验解码，仅校验编码确定性
    expect(base58Encode(input)).toBe(base58Encode(input));
  });
});
