/**
 * SHA3-256 hashing (NIST FIPS 202), with domain separation.
 *
 * We use exactly one hash function everywhere: SHA3-256 from @noble/hashes.
 * Every hash is "tagged": a short, unique label is mixed in first, so a hash made
 * for one purpose (say a transaction id) can never be mistaken for a hash made for
 * another purpose (say a vote). This is standard practice and matters for security.
 */

import { sha3_256 } from '@noble/hashes/sha3.js';
import { ByteWriter, concatBytes, fromHex, toHex, utf8, type Bytes } from './bytes.ts';

export const HASH_BYTES = 32;
export const ZERO_HASH = '00'.repeat(HASH_BYTES);

/** Plain SHA3-256 over the concatenation of the parts. */
export function sha3(...parts: Bytes[]): Bytes {
  return sha3_256(concatBytes(...parts));
}

/**
 * Domain-separated hash: SHA3-256( len(tag) || tag || parts... ).
 * The length prefix removes any ambiguity between different tags.
 */
export function taggedHash(tag: string, ...parts: Bytes[]): Bytes {
  const label = utf8(tag);
  const prefix = new ByteWriter().u8(label.length).bytes(label).finish();
  return sha3_256(concatBytes(prefix, ...parts));
}

export function taggedHashHex(tag: string, ...parts: Bytes[]): string {
  return toHex(taggedHash(tag, ...parts));
}

export function hashHex(bytes: Bytes): string {
  return toHex(sha3_256(bytes));
}

/** True when the string is a 32-byte hex hash. */
export function isHashHex(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
}

export function hashFromHex(hex: string): Bytes {
  const bytes = fromHex(hex);
  if (bytes.length !== HASH_BYTES) throw new Error(`expected a ${HASH_BYTES}-byte hash, got ${bytes.length} bytes`);
  return bytes;
}
