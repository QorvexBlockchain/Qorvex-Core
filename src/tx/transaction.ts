/**
 * Transactions.
 *
 * A transaction is a signed statement: "move this many base units from me to that
 * address, and pay this fee". Every byte that matters is covered by the signature,
 * including the chain id, so a transaction signed for a test chain cannot be replayed
 * on another QORVEX chain.
 *
 * Model: ACCOUNT-BASED with sequential nonces (like Ethereum, not like Bitcoin).
 * The nonce stops replay and double-spending: if Alice signs "nonce 5" twice, the
 * second copy is invalid because her account nonce has already moved to 6.
 */

import { ByteWriter, fromHex, toHex, type Bytes } from '../core/bytes.ts';
import { taggedHash } from '../core/hash.ts';
import { MAX_AMOUNT } from '../core/amount.ts';
import { getScheme, isSchemeId, type SchemeId } from '../crypto/signature.ts';
import { assertAddress, isAddress, publicKeyToAddress, signWithWallet, type Wallet } from '../crypto/wallet.ts';

export const TX_VERSION = 1;
export const MAX_MEMO_BYTES = 128;
/** Minimum fee per transaction, in base units (0.001 QVX). Denominated to make spam costly. */
export const MIN_FEE = 1_000n;

export interface TxFields {
  version: number;
  chainId: string;
  scheme: SchemeId;
  nonce: number;
  from: string;
  to: string;
  amount: bigint;
  fee: bigint;
  publicKey: Bytes;
  /** Optional public note. Public means PUBLIC: never put personal data here. */
  memo: string;
}

export interface Transaction extends TxFields {
  /** SHA3-256 over the canonical body. Also the id used in the explorer. */
  id: string;
  signature: Bytes;
}

export interface TxJSON {
  version: number;
  chainId: string;
  scheme: SchemeId;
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

export type Check = { ok: true } | { ok: false; error: string };

/** Canonical byte encoding of everything the signature must cover. */
export function encodeTxBody(fields: TxFields): Bytes {
  return new ByteWriter()
    .u8(fields.version)
    .str(fields.chainId)
    .u8(getScheme(fields.scheme).index)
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

/** Domain-separated digest that is actually handed to the signature scheme. */
export function txSigningDigest(fields: TxFields): Bytes {
  return taggedHash('qorvex/tx-sign/v1', encodeTxBody(fields));
}

export interface SendParams {
  chainId: string;
  to: string;
  amount: bigint;
  fee?: bigint;
  nonce: number;
  memo?: string;
}

export function createTransaction(wallet: Wallet, params: SendParams): Transaction {
  const fields: TxFields = {
    version: TX_VERSION,
    chainId: params.chainId,
    scheme: wallet.schemeImpl.id,
    nonce: params.nonce,
    from: wallet.address,
    to: assertAddress(params.to),
    amount: params.amount,
    fee: params.fee ?? MIN_FEE,
    publicKey: fromHex(wallet.publicKey),
    memo: params.memo ?? '',
  };
  const signature = signWithWallet(wallet, txSigningDigest(fields));
  return { ...fields, id: txId(fields), signature };
}

/**
 * Structural and cryptographic checks that need no chain state.
 * Whether the sender can afford the transaction is checked by the ledger.
 */
export function verifyTransaction(tx: Transaction): Check {
  if (tx.version !== TX_VERSION) return { ok: false, error: `unsupported transaction version ${tx.version}` };
  if (typeof tx.chainId !== 'string' || tx.chainId.length === 0) return { ok: false, error: 'missing chain id' };
  if (!isSchemeId(tx.scheme)) return { ok: false, error: `unknown signature scheme "${String(tx.scheme)}"` };
  if (!Number.isInteger(tx.nonce) || tx.nonce < 0 || tx.nonce > 0xffffffff) return { ok: false, error: 'invalid nonce' };
  if (!isAddress(tx.from)) return { ok: false, error: 'invalid sender address' };
  if (!isAddress(tx.to)) return { ok: false, error: 'invalid recipient address' };
  if (tx.from === tx.to) return { ok: false, error: 'sender and recipient are the same address' };
  if (typeof tx.amount !== 'bigint' || tx.amount <= 0n) return { ok: false, error: 'amount must be greater than zero' };
  if (typeof tx.fee !== 'bigint' || tx.fee < 0n) return { ok: false, error: 'invalid fee' };
  if (tx.amount > MAX_AMOUNT || tx.fee > MAX_AMOUNT) return { ok: false, error: 'amount or fee exceeds u64 range' };
  if (tx.amount + tx.fee > MAX_AMOUNT) return { ok: false, error: 'amount plus fee exceeds u64 range' };
  if (new TextEncoder().encode(tx.memo).length > MAX_MEMO_BYTES) return { ok: false, error: `memo exceeds ${MAX_MEMO_BYTES} bytes` };
  if (tx.publicKey.length === 0) return { ok: false, error: 'missing public key' };

  const scheme = getScheme(tx.scheme);
  if (tx.publicKey.length !== scheme.publicKeyLength) {
    return { ok: false, error: `public key must be ${scheme.publicKeyLength} bytes for ${scheme.id}` };
  }
  if (tx.signature.length !== scheme.signatureLength) {
    return { ok: false, error: `signature must be ${scheme.signatureLength} bytes for ${scheme.id}` };
  }

  // The public key must hash to the claimed sender address, otherwise anyone could
  // sign with their own key and drain somebody else's account.
  const derived = publicKeyToAddress(tx.publicKey, scheme);
  if (derived !== tx.from) return { ok: false, error: 'public key does not match the sender address' };

  // Reject a transaction whose id was altered in transit.
  const expectedId = txId(tx);
  if (expectedId !== tx.id) return { ok: false, error: 'transaction id does not match its contents' };

  if (!scheme.verify(tx.signature, txSigningDigest(tx), tx.publicKey)) {
    return { ok: false, error: 'invalid signature' };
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

export function txFromJSON(input: unknown): Transaction {
  if (typeof input !== 'object' || input === null) throw new Error('transaction must be a JSON object');
  const raw = input as Record<string, unknown>;
  const needString = (key: string): string => {
    const value = raw[key];
    if (typeof value !== 'string') throw new Error(`transaction.${key} must be a string`);
    return value;
  };
  const needNumber = (key: string): number => {
    const value = raw[key];
    if (typeof value !== 'number' || !Number.isInteger(value)) throw new Error(`transaction.${key} must be an integer`);
    return value;
  };
  const parseBig = (key: string): bigint => {
    const value = needString(key);
    if (!/^\d+$/.test(value)) throw new Error(`transaction.${key} must be a non-negative integer string`);
    return BigInt(value);
  };
  const scheme = needString('scheme');
  if (!isSchemeId(scheme)) throw new Error(`transaction.scheme "${scheme}" is not supported`);
  return {
    version: needNumber('version'),
    chainId: needString('chainId'),
    scheme,
    nonce: needNumber('nonce'),
    from: needString('from'),
    to: needString('to'),
    amount: parseBig('amount'),
    fee: parseBig('fee'),
    publicKey: fromHex(needString('publicKey')),
    memo: needString('memo'),
    id: needString('id'),
    signature: fromHex(needString('signature')),
  };
}

export function transactionSize(tx: Transaction): number {
  return encodeTxBody(tx).length + tx.signature.length;
}

/** Cheap dedupe key: one transaction per (sender, nonce). */
export function txKey(tx: Transaction): string {
  return `${tx.from}:${tx.nonce}`;
}
