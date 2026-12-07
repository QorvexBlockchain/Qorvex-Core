/**
 * Password-protected keystore for browser wallets.
 *
 * Construction (all standard, nothing invented):
 *   password --PBKDF2-HMAC-SHA256 (600,000 iterations, 16-byte salt)--> AES-256 key
 *   secret key --AES-256-GCM (12-byte IV, authenticated)--> ciphertext
 *
 * GCM authenticates, so a wrong password or a tampered keystore fails loudly instead
 * of decrypting to garbage that would sign nonsense. WebCrypto performs both steps,
 * so no third-party code sees the password or the key.
 *
 * Honest limitations: the decrypted secret key lives in page memory while the wallet is
 * unlocked; a compromised browser, malicious extension or XSS could read it. This is
 * why the wallet is explicitly for TEST COINS and should be served from a trusted,
 * locally built copy. There is no hardware wallet or passkey support yet.
 */

import { fromHex } from './protocol.ts';

const ITERATIONS = 600_000;
const SALT_BYTES = 16;
const IV_BYTES = 12;

export interface EncryptedKeystore {
  version: 1;
  address: string;
  scheme: 'ml-dsa-65';
  publicKey: string;
  kdf: 'PBKDF2-SHA-256';
  iterations: number;
  salt: string;
  iv: string;
  ciphertext: string;
  createdAt: string;
}

function toBase64(bytes: Uint8Array): string {
  let text = '';
  for (const byte of bytes) text += String.fromCharCode(byte);
  return btoa(text);
}

function fromBase64(text: string): Uint8Array {
  const binary = atob(text);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

async function deriveKey(password: string, salt: Uint8Array, iterations: number): Promise<CryptoKey> {
  const baseKey = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt: salt as BufferSource, iterations, hash: 'SHA-256' },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

export async function encryptSecretKey(params: {
  password: string;
  address: string;
  publicKey: string;
  secretKey: string;
}): Promise<EncryptedKeystore> {
  if (params.password.length < 8) throw new Error('use a password with at least 8 characters');
  const salt = crypto.getRandomValues(new Uint8Array(SALT_BYTES));
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const key = await deriveKey(params.password, salt, ITERATIONS);
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: iv as BufferSource },
    key,
    fromHex(params.secretKey) as BufferSource,
  );
  return {
    version: 1,
    address: params.address,
    scheme: 'ml-dsa-65',
    publicKey: params.publicKey,
    kdf: 'PBKDF2-SHA-256',
    iterations: ITERATIONS,
    salt: toBase64(salt),
    iv: toBase64(iv),
    ciphertext: toBase64(new Uint8Array(ciphertext)),
    createdAt: new Date().toISOString(),
  };
}

export async function decryptSecretKey(keystore: EncryptedKeystore, password: string): Promise<string> {
  try {
    const key = await deriveKey(password, fromBase64(keystore.salt), keystore.iterations);
    const plaintext = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: fromBase64(keystore.iv) as BufferSource },
      key,
      fromBase64(keystore.ciphertext) as BufferSource,
    );
    const bytes = new Uint8Array(plaintext);
    let hex = '';
    for (const byte of bytes) hex += byte.toString(16).padStart(2, '0');
    return hex;
  } catch {
    throw new Error('wrong password, or the keystore has been modified');
  }
}

/* ------------------------------------------------------------------ storage */

const STORAGE_KEY = 'qorvex.wallet.keystores';

export function listKeystores(): EncryptedKeystore[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as EncryptedKeystore[];
    return Array.isArray(parsed) ? parsed.filter((entry) => entry && entry.version === 1) : [];
  } catch {
    return [];
  }
}

export function saveKeystore(keystore: EncryptedKeystore): void {
  const all = listKeystores().filter((entry) => entry.address !== keystore.address);
  all.push(keystore);
  localStorage.setItem(STORAGE_KEY, JSON.stringify(all));
}

export function deleteKeystore(address: string): void {
  const all = listKeystores().filter((entry) => entry.address !== address);
  localStorage.setItem(STORAGE_KEY, JSON.stringify(all));
}

/** Export a keystore file so the user can back it up. Still encrypted. */
export function keystoreFile(keystore: EncryptedKeystore): string {
  return JSON.stringify(keystore, null, 2);
}
