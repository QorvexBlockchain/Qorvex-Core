/**
 * Privacy building blocks: Pedersen commitments on Ristretto255.
 *
 * READ THIS FIRST — what this file is and is not
 * -------------------------------------------------
 * This module implements a standard, well-understood primitive: a Pedersen
 * commitment C = v*G + r*H over the ristretto255 group (RFC 9496), using the
 * audited @noble/curves implementation. A commitment hides the amount `v`
 * (it is information-theoretically hiding, assuming `r` is unknown) and binds you
 * to it (you cannot open it to a different amount because that needs the discrete
 * log of H base G).
 *
 * It is NOT yet a confidential-transaction system, and QORVEX does NOT claim
 * private transactions today. Two things are missing before that is honest:
 *
 *  1. RANGE PROOFS. A commitment can hide "18446744073709551614", and sums of
 *     hidden values can wrap around. Without a proof that every amount is in
 *     [0, 2^64) and that inputs equal outputs, a private ledger is trivially
 *     inflatable. Bulletproofs (Bünz et al., 2018) or a zk-STARK range proof are
 *     the standard answers; neither is wired in here.
 *  2. MEMBERSHIP PROOFS. Spending a note requires proving "this note is in the
 *     chain's note set" without revealing which one (a Merkle or RSA accumulator
 *     membership proof inside a zero-knowledge proof).
 *
 * Until both exist AND the design has had an independent review, value on QORVEX
 * is fully public. These functions are exposed for experimentation and for the
 * shielded-pool milestone described in docs/PRIVACY.md.
 *
 * Also honest: hiding amounts changes consensus data availability. Validators must
 * still be able to check that no money was created, which is exactly what the range
 * and balance proofs provide. Hiding without proving is not privacy, it is a bug.
 */

import { ristretto255, ristretto255_hasher } from '@noble/curves/ed25519.js';
import { randomBytes, toHex, utf8, type Bytes } from '../core/bytes.ts';

export const COMMITMENT_BYTES = 32;
export const GROUP_ORDER: bigint = ristretto255.Point.Fn.ORDER;

/** Fixed generator G (the group base point). */
const G = ristretto255.Point.BASE;
/**
 * Independent generator H. Derived by hashing a fixed, domain-separated string to a
 * curve point (RFC 9380), so nobody knows log_G(H) — which is what makes the
 * commitment binding. This is the standard "nothing up my sleeve" construction.
 */
const H = ristretto255_hasher.hashToCurve(utf8('qorvex/pedersen/generator-h/v1'));

export class CommitmentError extends Error {}

export function mod(value: bigint): bigint {
  const result = value % GROUP_ORDER;
  return result < 0n ? result + GROUP_ORDER : result;
}

/** A uniformly random scalar in [1, ORDER-1]. `r` must never repeat or leak. */
export function randomScalar(): bigint {
  for (;;) {
    const bytes = randomBytes(32);
    let value = 0n;
    for (const byte of bytes) value = (value << 8n) | BigInt(byte);
    const scalar = mod(value);
    if (scalar !== 0n) return scalar;
  }
}

export function scalarToBytes(scalar: bigint): Bytes {
  const normalized = mod(scalar);
  const bytes = new Uint8Array(32);
  let value = normalized;
  for (let i = 31; i >= 0; i--) {
    bytes[i] = Number(value & 0xffn);
    value >>= 8n;
  }
  return bytes;
}

export function scalarFromBytes(bytes: Bytes): bigint {
  if (bytes.length !== 32) throw new CommitmentError('a scalar must be 32 bytes');
  let value = 0n;
  for (const byte of bytes) value = (value << 8n) | BigInt(byte);
  return mod(value);
}

function assertAmount(amount: bigint): void {
  if (typeof amount !== 'bigint') throw new CommitmentError('amounts are bigints (base units), never floats');
  if (amount < 0n) throw new CommitmentError('negative amounts are not representable');
  if (amount >= 1n << 64n) throw new CommitmentError('amount must fit in 64 bits');
}

/**
 * v*G + r*H, built additively.
 *
 * The library refuses a zero scalar (it treats it as a broken-key smell), but v = 0 and
 * r = 0 are completely normal in a commitment scheme: an output of 0, or the blinding
 * difference of two equal blindings. So zero terms are skipped instead of multiplied.
 */
function scaledPoint(amount: bigint, blinding: bigint) {
  let point = ristretto255.Point.ZERO;
  const value = mod(amount);
  const blind = mod(blinding);
  if (value !== 0n) point = point.add(G.multiply(value));
  if (blind !== 0n) point = point.add(H.multiply(blind));
  return point;
}

/** The commitment as a 32-byte compressed ristretto255 point. */
export function commit(amount: bigint, blinding: bigint): Bytes {
  assertAmount(amount);
  return scaledPoint(amount, blinding).toBytes();
}

export function verifyOpening(commitment: Bytes, amount: bigint, blinding: bigint): boolean {
  try {
    if (commitment.length !== COMMITMENT_BYTES) return false;
    assertAmount(amount);
    return ristretto255.Point.fromBytes(commitment).equals(scaledPoint(amount, blinding));
  } catch {
    return false;
  }
}

function decode(commitment: Bytes) {
  if (commitment.length !== COMMITMENT_BYTES) throw new CommitmentError(`a commitment is ${COMMITMENT_BYTES} bytes`);
  return ristretto255.Point.fromBytes(commitment);
}

/** C1 + C2 + …: commitments are additively homomorphic. */
export function addCommitments(...commitments: Bytes[]): Bytes {
  if (commitments.length === 0) throw new CommitmentError('nothing to add');
  let sum = decode(commitments[0] as Bytes);
  for (const commitment of commitments.slice(1)) sum = sum.add(decode(commitment));
  return sum.toBytes();
}

export function subtractCommitments(left: Bytes, right: Bytes): Bytes {
  return decode(left).subtract(decode(right)).toBytes();
}

export function isIdentity(commitment: Bytes): boolean {
  try {
    return decode(commitment).is0();
  } catch {
    return false;
  }
}

export function commitmentToHex(commitment: Bytes): string {
  return toHex(commitment);
}

export interface NoteCommitment {
  /** 32-byte Pedersen commitment, hex encoded. */
  commitment: string;
  /** The blinding factor. SECRET: the note is worthless to anyone who knows it. */
  blinding: string;
  /** Public amount for the transparent phase; null in a future shielded pool. */
  amount: string;
}

/**
 * Create a note commitment. This is the data a future shielded pool would store
 * on-chain (instead of the amount). Keep the blinding factor in the wallet.
 */
export function createNote(amount: bigint, blinding: bigint = randomScalar()): NoteCommitment {
  return {
    commitment: toHex(commit(amount, blinding)),
    blinding: blinding.toString(16).padStart(64, '0'),
    amount: amount.toString(),
  };
}

export function openNote(note: NoteCommitment): boolean {
  try {
    return verifyOpening(fromHexSafe(note.commitment), BigInt(note.amount), BigInt(`0x${note.blinding}`));
  } catch {
    return false;
  }
}

function fromHexSafe(hex: string): Bytes {
  if (!/^[0-9a-f]{64}$/.test(hex)) throw new CommitmentError('a commitment must be 32 bytes of lowercase hex');
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i++) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

/**
 * Check that a set of input notes and output notes balances, given the claimed
 * excess blinding factor. This is ONLY the arithmetic half of a confidential
 * transaction: without range proofs a malicious sender can still hide a negative
 * amount inside the group order. Exposed so the missing proof can be added later
 * without redesigning the format.
 */
export function checkBalance(inputs: Bytes[], outputs: Bytes[], excessBlinding: bigint): boolean {
  if (inputs.length === 0) return false;
  try {
    const left = addCommitments(...inputs);
    const right = addCommitments(...outputs, commit(0n, excessBlinding));
    return decode(left).equals(decode(right));
  } catch {
    return false;
  }
}

export const PRIVACY_STATUS = {
  implemented: ['SHA3-256 hashing', 'Pedersen commitments (ristretto255)', 'additive homomorphism'],
  missing: ['range proofs', 'note membership proofs', 'nullifiers / double-spend tags', 'encrypted note transport', 'independent review'],
  claim: 'QORVEX transactions are currently PUBLIC. This module is a foundation, not a privacy guarantee.',
} as const;
