import { secp256k1 } from '@noble/curves/secp256k1';
import { hmac } from '@noble/hashes/hmac';
import { sha256 } from '@noble/hashes/sha256';
import { sha512 } from '@noble/hashes/sha512';
import { keccak_256 } from '@noble/hashes/sha3';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils';

/**
 * HD 钱包：BIP32 主种子派生 → BIP44 路径 m/44'/coin'/0'/0/index
 * coin: TRON=195, ETH/BSC=60
 * 主种子来自环境变量 HD_WALLET_SEED（生产放 KMS）
 */

export type Chain = 'TRC20' | 'BEP20' | 'ERC20';

const BIP32_KEY = new TextEncoder().encode('Bitcoin seed');
const HARDENED = 0x80000000;

export interface HdKey {
  privateKey: Uint8Array;
  chainCode: Uint8Array;
  depth: number;
  index: number;
}

export function hdMasterFromSeed(seed: string | Uint8Array): HdKey {
  const seedBytes = typeof seed === 'string' ? new TextEncoder().encode(seed) : seed;
  const I = hmac(sha512, BIP32_KEY, seedBytes);
  return { privateKey: I.slice(0, 32), chainCode: I.slice(32, 64), depth: 0, index: 0 };
}

export function hdDerive(parent: HdKey, index: number): HdKey {
  const hardened = index >= HARDENED;
  const data = new Uint8Array(hardened ? 37 : 33);
  if (hardened) {
    data[0] = 0;
    data.set(parent.privateKey, 1);
  } else {
    data.set(secp256k1.getPublicKey(parent.privateKey, true), 0);
  }
  new DataView(data.buffer).setUint32(data.length - 4, hardened ? index : index & 0x7fffffff);
  const I = hmac(sha512, parent.chainCode, data);
  const IL = I.slice(0, 32);
  const IR = I.slice(32, 64);
  const tweak = BigInt('0x' + bytesToHex(IL));
  const kpar = BigInt('0x' + bytesToHex(parent.privateKey));
  const n = secp256k1.CURVE.n;
  const childPriv = (tweak + kpar) % n;
  const privateKey = new Uint8Array(32);
  const hex = childPriv.toString(16).padStart(64, '0');
  privateKey.set(hexToBytes(hex));
  return { privateKey, chainCode: IR, depth: parent.depth + 1, index };
}

export function hdDerivePath(master: HdKey, path: number[]): HdKey {
  return path.reduce((key, i) => hdDerive(key, i), master);
}

/** BIP44 地址索引派生：m/44'/coin'/0'/0/{index} */
export function deriveBip44(master: HdKey, coin: number, index: number): HdKey {
  return hdDerivePath(master, [44 + HARDENED, coin + HARDENED, HARDENED, 0, index]);
}

function keccakLast20(pubUncompressed: Uint8Array): Uint8Array {
  const hash = keccak_256(pubUncompressed.slice(1));
  return hash.slice(-20);
}

/** EVM 地址（ETH/BSC/BASE…） */
export function toEvmAddress(publicKeyUncompressed: Uint8Array): string {
  return `0x${bytesToHex(keccakLast20(publicKeyUncompressed))}`;
}

/** TRON 地址（base58check，0x41 前缀） */
export function toTronAddress(publicKeyUncompressed: Uint8Array): string {
  const addr = new Uint8Array(21);
  addr[0] = 0x41;
  addr.set(keccakLast20(publicKeyUncompressed), 1);
  const checksum = sha256(sha256(addr)).slice(0, 4);
  const full = new Uint8Array(25);
  full.set(addr, 0);
  full.set(checksum, 21);
  return base58Encode(full);
}

export function base58Encode(input: Uint8Array): string {
  const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  const digits = [0];
  for (const byte of input) {
    let carry = byte;
    for (let j = 0; j < digits.length; j++) {
      carry += digits[j] << 8;
      digits[j] = carry % 58;
      carry = (carry / 58) | 0;
    }
    while (carry > 0) {
      digits.push(carry % 58);
      carry = (carry / 58) | 0;
    }
  }
  let result = '';
  for (const d of digits.reverse()) result += ALPHABET[d];
  for (let i = 0; i < input.length && input[i] === 0; i++) result = '1' + result;
  return result;
}

/** hex41... → TRON base58 地址 */
export function tronHex41ToBase58(hex41: string): string {
  const hex = hex41.startsWith('0x') ? hex41.slice(2) : hex41;
  const bytes = hexToBytes(hex);
  const checksum = sha256(sha256(bytes)).slice(0, 4);
  const full = new Uint8Array(bytes.length + 4);
  full.set(bytes, 0);
  full.set(checksum, bytes.length);
  return base58Encode(full);
}

export function derivePaymentAddress(master: HdKey, chain: Chain, index: number): string {
  const coin = chain === 'TRC20' ? 195 : 60;
  const key = deriveBip44(master, coin, index);
  const pub = secp256k1.getPublicKey(key.privateKey, false);
  if (chain === 'TRC20') return toTronAddress(pub);
  return toEvmAddress(pub);
}

/** 按链校验地址格式 */
export function isValidChainAddress(chain: Chain, address: string): boolean {
  if (chain === 'TRC20') return /^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(address);
  return /^0x[0-9a-fA-F]{40}$/.test(address);
}

export function createMasterFromSeed(seed: string): HdKey {
  return hdMasterFromSeed(seed);
}
