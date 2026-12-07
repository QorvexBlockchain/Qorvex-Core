/**
 * Signature schemes.
 *
 * QORVEX never invents cryptography. All schemes below are NIST standards
 * implemented by @noble/post-quantum (a maintained, auditable, zero-dependency
 * TypeScript library). This module is a thin, strict wrapper whose only job is to
 * expose a uniform interface and enforce exact key/signature sizes.
 *
 *   - "ml-dsa-65"          NIST FIPS 204 (ML-DSA / Dilithium3), default scheme.
 *                          Public key 1952 B, signature 3309 B.
 *   - "slh-dsa-sha2-128s"  NIST FIPS 205 (SLH-DSA / SPHINCS+), hash-based fallback.
 *                          Kept for "multiple signature schemes" experiments; signing
 *                          is much slower (milliseconds vs. sub-millisecond).
 *
 * The `index` value is what goes on the wire, so the mapping is permanent:
 * adding a scheme must never renumber an existing one.
 */

import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import { slh_dsa_sha2_128s } from '@noble/post-quantum/slh-dsa.js';
import { randomBytes, utf8 } from '../core/bytes.ts';

export type SchemeId = 'ml-dsa-65' | 'slh-dsa-sha2-128s';

export interface KeyPair {
  publicKey: Uint8Array;
  secretKey: Uint8Array;
}

export interface SignatureScheme {
  id: SchemeId;
  /** Stable on-chain identifier. Never renumber. */
  index: number;
  seedLength: number;
  publicKeyLength: number;
  secretKeyLength: number;
  signatureLength: number;
  keygen(seed: Uint8Array): KeyPair;
  sign(message: Uint8Array, secretKey: Uint8Array): Uint8Array;
  verify(signature: Uint8Array, message: Uint8Array, publicKey: Uint8Array): boolean;
}

interface ExpectedSizes {
  seed: number;
  publicKey: number;
  secretKey: number;
  signature: number;
}

function wrap(
  id: SchemeId,
  index: number,
  impl: { keygen(seed: Uint8Array): KeyPair; sign(m: Uint8Array, sk: Uint8Array): Uint8Array; verify(s: Uint8Array, m: Uint8Array, pk: Uint8Array): boolean; lengths: Record<string, number | undefined> },
  expected: ExpectedSizes,
): SignatureScheme {
  for (const [name, value] of Object.entries(expected)) {
    const actual = impl.lengths[name];
    if (actual !== value) {
      throw new Error(
        `@noble/post-quantum size for ${id}.${name} is ${String(actual)} but QORVEX expects ${value}. ` +
          'Refusing to start: a silent size change would break consensus.',
      );
    }
  }
  return {
    id,
    index,
    seedLength: expected.seed,
    publicKeyLength: expected.publicKey,
    secretKeyLength: expected.secretKey,
    signatureLength: expected.signature,
    keygen(seed) {
      if (seed.length !== this.seedLength) throw new Error(`${id}: seed must be ${this.seedLength} bytes`);
      const kp = impl.keygen(seed);
      return { publicKey: new Uint8Array(kp.publicKey), secretKey: new Uint8Array(kp.secretKey) };
    },
    sign(message, secretKey) {
      if (secretKey.length !== this.secretKeyLength) throw new Error(`${id}: secret key must be ${this.secretKeyLength} bytes`);
      return new Uint8Array(impl.sign(message, secretKey));
    },
    verify(signature, message, publicKey) {
      // Never let a malformed input crash a node: an invalid signature is just false.
      try {
        if (publicKey.length !== this.publicKeyLength) return false;
        if (signature.length !== this.signatureLength) return false;
        return impl.verify(signature, message, publicKey) === true;
      } catch {
        return false;
      }
    },
  };
}

// Sizes from FIPS 204 Table 2 and FIPS 205 Table 2. If a dependency ever changes
// one of these, QORVEX refuses to start rather than silently accept new signatures.
export const SCHEMES: Record<SchemeId, SignatureScheme> = {
  'ml-dsa-65': wrap('ml-dsa-65', 1, ml_dsa65 as never, { seed: 32, publicKey: 1952, secretKey: 4032, signature: 3309 }),
  'slh-dsa-sha2-128s': wrap('slh-dsa-sha2-128s', 2, slh_dsa_sha2_128s as never, {
    seed: 48,
    publicKey: 32,
    secretKey: 64,
    signature: 7856,
  }),
};

export const DEFAULT_SCHEME: SchemeId = 'ml-dsa-65';

export function getScheme(id: string): SignatureScheme {
  const scheme = (SCHEMES as Record<string, SignatureScheme | undefined>)[id];
  if (!scheme) throw new Error(`unknown signature scheme "${id}" (known: ${Object.keys(SCHEMES).join(', ')})`);
  return scheme;
}

export function schemeById(index: number): SignatureScheme {
  const scheme = Object.values(SCHEMES).find((s) => s.index === index);
  if (!scheme) throw new Error(`unknown signature scheme index ${index}`);
  return scheme;
}

export function isSchemeId(value: unknown): value is SchemeId {
  return typeof value === 'string' && Object.hasOwn(SCHEMES, value);
}

export function randomSeed(schemeId: SchemeId = DEFAULT_SCHEME): Uint8Array {
  return randomBytes(getScheme(schemeId).seedLength);
}

/** Signs a short, human-readable label. Used by tests and by the CLI's sanity check. */
export function selfTest(): boolean {
  for (const scheme of Object.values(SCHEMES)) {
    const keys = scheme.keygen(randomSeed(scheme.id));
    const message = utf8(`qorvex self test ${scheme.id}`);
    const signature = scheme.sign(message, keys.secretKey);
    if (!scheme.verify(signature, message, keys.publicKey)) return false;
    const tampered = new Uint8Array(message);
    tampered[0] = (tampered[0] as number) ^ 1;
    if (scheme.verify(signature, tampered, keys.publicKey)) return false;
  }
  return true;
}
