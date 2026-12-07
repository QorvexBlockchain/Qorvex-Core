/**
 * Wallets and addresses.
 *
 * A wallet is an ML-DSA-65 keypair. The secret key is derived from a 32-byte seed.
 * The public address is a SHA3-256 hash of (scheme, public key), so the on-chain
 * address reveals nothing about the key itself.
 *
 * SECURITY LIMITATION (read docs/SECURITY.md): this prototype stores secret keys in
 * plain JSON files on disk. That is fine for test coins on your own computer and is
 * NOT acceptable for real money. There is no hardware-wallet support, no encrypted
 * keystore and no memory zeroisation yet.
 */

import { ByteWriter, fromHex, randomBytes, toHex, utf8, type Bytes } from '../core/bytes.ts';
import { taggedHash } from '../core/hash.ts';
import { DEFAULT_SCHEME, getScheme, randomSeed, type KeyPair, type SchemeId, type SignatureScheme } from './signature.ts';

export const ADDRESS_PREFIX = 'qvx1';
export const ADDRESS_RE = /^qvx1[0-9a-f]{64}$/;

export interface WalletFile {
  version: 1;
  scheme: SchemeId;
  address: string;
  publicKey: string;
  secretKey: string;
  seed: string;
  createdAt: string;
}

export interface Wallet extends WalletFile {
  schemeImpl: SignatureScheme;
}

export function publicKeyToAddress(publicKey: Bytes, scheme: SignatureScheme): string {
  if (publicKey.length !== scheme.publicKeyLength) {
    throw new Error(`public key must be ${scheme.publicKeyLength} bytes for ${scheme.id}, got ${publicKey.length}`);
  }
  const digest = taggedHash(
    'qorvex/address/v1',
    new ByteWriter().u8(scheme.index).bytes(publicKey).finish(),
  );
  return ADDRESS_PREFIX + toHex(digest);
}

export function isAddress(value: unknown): value is string {
  return typeof value === 'string' && ADDRESS_RE.test(value);
}

export function assertAddress(value: string): string {
  if (!isAddress(value)) throw new Error(`invalid QORVEX address "${value}" (expected ${ADDRESS_PREFIX} + 64 hex characters)`);
  return value;
}

export function addressBytes(address: string): Bytes {
  assertAddress(address);
  return fromHex(address.slice(ADDRESS_PREFIX.length));
}

export function keyPairFromSeed(seed: Bytes, schemeId: SchemeId = DEFAULT_SCHEME): KeyPair {
  return getScheme(schemeId).keygen(seed);
}

export function createWallet(schemeId: SchemeId = DEFAULT_SCHEME): Wallet {
  return walletFromSeed(randomSeed(schemeId), schemeId);
}

export function walletFromSeed(seed: Bytes, schemeId: SchemeId = DEFAULT_SCHEME): Wallet {
  const schemeImpl = getScheme(schemeId);
  if (seed.length !== schemeImpl.seedLength) {
    throw new Error(`${schemeId} seeds must be ${schemeImpl.seedLength} bytes, got ${seed.length}`);
  }
  const keys = schemeImpl.keygen(seed);
  return {
    version: 1,
    scheme: schemeImpl.id,
    address: publicKeyToAddress(keys.publicKey, schemeImpl),
    publicKey: toHex(keys.publicKey),
    secretKey: toHex(keys.secretKey),
    seed: toHex(seed),
    createdAt: new Date().toISOString(),
    schemeImpl,
  };
}

export function walletFromFile(file: WalletFile): Wallet {
  const schemeImpl = getScheme(file.scheme);
  const publicKey = fromHex(file.publicKey);
  const address = publicKeyToAddress(publicKey, schemeImpl);
  if (address !== file.address) {
    throw new Error(`wallet file is corrupted: address ${file.address} does not match its public key (expected ${address})`);
  }
  if (fromHex(file.secretKey).length !== schemeImpl.secretKeyLength) {
    throw new Error(`wallet file is corrupted: secret key must be ${schemeImpl.secretKeyLength} bytes`);
  }
  return { ...file, schemeImpl };
}

/** Compact wallet JSON (secret key included) for saving to disk. */
export function walletToFile(wallet: Wallet): WalletFile {
  const { schemeImpl: _ignored, ...file } = wallet;
  return file;
}

export function signWithWallet(wallet: Wallet, message: Bytes): Bytes {
  return wallet.schemeImpl.sign(message, fromHex(wallet.secretKey));
}

export function verifyWithAddress(signature: Bytes, message: Bytes, publicKey: Bytes, schemeId: SchemeId): boolean {
  return getScheme(schemeId).verify(signature, message, publicKey);
}

/** 32 random bytes, e.g. for a memo salt or a test seed. */
export function randomSeedHex(): string {
  return toHex(randomBytes(32));
}

export function describeWallet(wallet: Wallet): string {
  return [
    `address:    ${wallet.address}`,
    `scheme:     ${wallet.scheme}`,
    `public key: ${wallet.publicKey.slice(0, 24)}... (${wallet.schemeImpl.publicKeyLength} bytes)`,
    `created:    ${wallet.createdAt}`,
  ].join('\n');
}

export const WALLET_FILE_VERSION = 1;

/** UTF-8 label used by the CLI to prove a key file works. */
export const PROBE_MESSAGE: Bytes = utf8('qorvex key probe v1');
