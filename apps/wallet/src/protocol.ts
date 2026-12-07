/**
 * QORVEX wallet protocol module.
 *
 * This is the small, auditable part of the wallet that MUST match the node
 * byte-for-byte: address derivation, transaction encoding, transaction ids and
 * signing. It uses the same NIST standards and the same noble libraries as the node.
 *
 * A parity test in the core repository signs the same transaction with this module and
 * with the core module and asserts identical bytes, so the two cannot silently drift.
 *
 * Rules this file follows:
 *  - amounts are bigint base units, never floating point;
 *  - every hash is domain separated with the same tags the node uses;
 *  - nothing here ever touches the network or storage.
 */

import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import { sha3_256 } from '@noble/hashes/sha3.js';

export const ADDRESS_PREFIX = 'qvx1';
export const SCHEME = 'ml-dsa-65';
export const SCHEME_INDEX = 1;
export const SEED_BYTES = 32;
export const PUBLIC_KEY_BYTES = 1952;
export const SECRET_KEY_BYTES = 4032;
export const SIGNATURE_BYTES = 3309;
export const MIN_FEE = 1_000n;
export const MAX_MEMO_BYTES = 128;
export const UNITS_PER_QVX = 1_000_000n;

export function utf8(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

export function toHex(bytes: Uint8Array): string {
  let out = '';
  for (const byte of bytes) out += byte.toString(16).padStart(2, '0');
  return out;
}

export function fromHex(hex: string): Uint8Array {
  if (hex.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(hex)) throw new Error('invalid hex string');
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export function randomBytes(length: number): Uint8Array {
  const out = new Uint8Array(length);
  crypto.getRandomValues(out);
  return out;
}

class ByteWriter {
  private parts: Uint8Array[] = [];

  u8(value: number): this {
    this.parts.push(Uint8Array.of(value & 0xff));
    return this;
  }

  u32(value: number): this {
    const buffer = new Uint8Array(4);
    new DataView(buffer.buffer).setUint32(0, value, false);
    this.parts.push(buffer);
    return this;
  }

  u64(value: bigint): this {
    if (value < 0n || value > 0xffffffffffffffffn) throw new Error('value does not fit in u64');
    const buffer = new Uint8Array(8);
    new DataView(buffer.buffer).setBigUint64(0, value, false);
    this.parts.push(buffer);
    return this;
  }

  bytes(value: Uint8Array): this {
    this.u32(value.length);
    this.parts.push(value);
    return this;
  }

  str(value: string): this {
    return this.bytes(utf8(value));
  }

  finish(): Uint8Array {
    let total = 0;
    for (const part of this.parts) total += part.length;
    const out = new Uint8Array(total);
    let offset = 0;
    for (const part of this.parts) {
      out.set(part, offset);
      offset += part.length;
    }
    return out;
  }
}

function concat(...parts: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const part of parts) total += part.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function taggedHash(tag: string, ...parts: Uint8Array[]): Uint8Array {
  const label = utf8(tag);
  const prefix = new ByteWriter().u8(label.length).bytes(label).finish();
  return sha3_256(concat(prefix, ...parts));
}

export interface KeyPair {
  seed: string;
  publicKey: string;
  secretKey: string;
  address: string;
  createdAt: string;
}

export function keyPairFromSeed(seed: Uint8Array): KeyPair {
  if (seed.length !== SEED_BYTES) throw new Error(`seed must be ${SEED_BYTES} bytes`);
  const keys = ml_dsa65.keygen(seed);
  const address = `qvx1${toHex(taggedHash('qorvex/address/v1', new ByteWriter().u8(SCHEME_INDEX).bytes(keys.publicKey).finish()))}`;
  return {
    seed: toHex(seed),
    publicKey: toHex(keys.publicKey),
    secretKey: toHex(keys.secretKey),
    address,
    createdAt: new Date().toISOString(),
  };
}

export function createKeyPair(): KeyPair {
  return keyPairFromSeed(randomBytes(SEED_BYTES));
}

export function isAddress(value: string): boolean {
  return /^qvx1[0-9a-f]{64}$/.test(value);
}

export function addressFromPublicKey(publicKeyHex: string): string {
  const publicKey = fromHex(publicKeyHex);
  if (publicKey.length !== PUBLIC_KEY_BYTES) throw new Error('invalid public key length');
  return `qvx1${toHex(taggedHash('qorvex/address/v1', new ByteWriter().u8(SCHEME_INDEX).bytes(publicKey).finish()))}`;
}

export interface TxFields {
  version: number;
  chainId: string;
  scheme: string;
  nonce: number;
  from: string;
  to: string;
  amount: bigint;
  fee: bigint;
  publicKey: Uint8Array;
  memo: string;
}

export interface Transaction extends TxFields {
  id: string;
  signature: Uint8Array;
}

export interface TxJSON {
  version: number;
  chainId: string;
  scheme: string;
  nonce: number;
  from: string;
  to: string;
  amount: string;
  fee: string;
  publicKey: string;
  memo: string;
  id: string;
  signature: string;
}

export function encodeTxBody(fields: TxFields): Uint8Array {
  return new ByteWriter()
    .u8(fields.version)
    .str(fields.chainId)
    .u8(SCHEME_INDEX)
    .u32(fields.nonce)
    .str(fields.from)
    .str(fields.to)
    .u64(fields.amount)
    .u64(fields.fee)
    .bytes(fields.publicKey)
    .str(fields.memo)
    .finish();
}

export function txId(fields: TxFields): string {
  return toHex(taggedHash('qorvex/tx/v1', encodeTxBody(fields)));
}

export function txSigningDigest(fields: TxFields): Uint8Array {
  return taggedHash('qorvex/tx-sign/v1', encodeTxBody(fields));
}

export interface SendParams {
  chainId: string;
  nonce: number;
  to: string;
  amount: bigint;
  fee?: bigint;
  memo?: string;
}

export function signTransaction(keyPair: KeyPair, params: SendParams): Transaction {
  if (!isAddress(params.to)) throw new Error('recipient address is not a valid QORVEX address');
  if (params.to === keyPair.address) throw new Error('sender and recipient are the same address');
  if (params.amount <= 0n) throw new Error('amount must be greater than zero');
  if (new TextEncoder().encode(params.memo ?? '').length > MAX_MEMO_BYTES) {
    throw new Error(`memo must be at most ${MAX_MEMO_BYTES} bytes`);
  }
  const fields: TxFields = {
    version: 1,
    chainId: params.chainId,
    scheme: SCHEME,
    nonce: params.nonce,
    from: keyPair.address,
    to: params.to,
    amount: params.amount,
    fee: params.fee ?? MIN_FEE,
    publicKey: fromHex(keyPair.publicKey),
    memo: params.memo ?? '',
  };
  const digest = txSigningDigest(fields);
  const signature = ml_dsa65.sign(digest, fromHex(keyPair.secretKey));
  return { ...fields, id: txId(fields), signature };
}

export function verifyTransaction(tx: Transaction): { ok: boolean; error?: string } {
  if (tx.publicKey.length !== PUBLIC_KEY_BYTES) return { ok: false, error: 'invalid public key length' };
  if (tx.signature.length !== SIGNATURE_BYTES) return { ok: false, error: 'invalid signature length' };
  if (addressFromPublicKey(toHex(tx.publicKey)) !== tx.from) return { ok: false, error: 'public key does not match sender' };
  if (txId(tx) !== tx.id) return { ok: false, error: 'transaction id does not match contents' };
  try {
    if (!ml_dsa65.verify(tx.signature, txSigningDigest(tx), tx.publicKey)) return { ok: false, error: 'invalid signature' };
  } catch (error) {
    return { ok: false, error: (error as Error).message };
  }
  return { ok: true };
}

export function txToJSON(tx: Transaction): TxJSON {
  return {
    version: tx.version,
    chainId: tx.chainId,
    scheme: tx.scheme,
    nonce: tx.nonce,
    from: tx.from,
    to: tx.to,
    amount: tx.amount.toString(),
    fee: tx.fee.toString(),
    publicKey: toHex(tx.publicKey),
    memo: tx.memo,
    id: tx.id,
    signature: toHex(tx.signature),
  };
}

export function parseQvx(text: string): bigint {
  const trimmed = text.trim();
  if (!/^\d+(\.\d{1,6})?$/.test(trimmed)) throw new Error('use a positive amount with at most 6 decimals');
  const [whole, fraction = ''] = trimmed.split('.');
  const units = BigInt(whole ?? '0') * UNITS_PER_QVX + BigInt(fraction.padEnd(6, '0'));
  if (units <= 0n) throw new Error('amount must be greater than zero');
  return units;
}

export function formatQvx(units: bigint | string): string {
  const value = typeof units === 'string' ? BigInt(units) : units;
  const whole = value / UNITS_PER_QVX;
  const fraction = (value % UNITS_PER_QVX).toString().padStart(6, '0').replace(/0+$/, '');
  return fraction ? `${whole}.${fraction}` : `${whole}`;
}
