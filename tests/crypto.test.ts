import { describe, expect, test } from 'bun:test';
import { DEFAULT_SCHEME, SCHEMES, getScheme, randomSeed, schemeById, selfTest } from '../src/crypto/signature.ts';
import { ADDRESS_PREFIX, createWallet, isAddress, publicKeyToAddress, walletFromFile, walletFromSeed, walletToFile, signWithWallet, PROBE_MESSAGE } from '../src/crypto/wallet.ts';
import { fromHex, toHex, ByteReader, ByteWriter } from '../src/core/bytes.ts';
import { formatQvx, parseQvx } from '../src/core/amount.ts';
import { sha3, taggedHash } from '../src/core/hash.ts';

describe('signature schemes (FIPS 204 / FIPS 205)', () => {
  test('sizes match the NIST tables', () => {
    expect(SCHEMES['ml-dsa-65'].publicKeyLength).toBe(1952);
    expect(SCHEMES['ml-dsa-65'].secretKeyLength).toBe(4032);
    expect(SCHEMES['ml-dsa-65'].signatureLength).toBe(3309);
    expect(SCHEMES['slh-dsa-sha2-128s'].publicKeyLength).toBe(32);
    expect(SCHEMES['slh-dsa-sha2-128s'].signatureLength).toBe(7856);
  });

  test('scheme indexes are stable and unique', () => {
    expect(schemeById(1).id).toBe('ml-dsa-65');
    expect(schemeById(2).id).toBe('slh-dsa-sha2-128s');
  });

  test('ML-DSA-65 signs and verifies', () => {
    const scheme = getScheme('ml-dsa-65');
    const keys = scheme.keygen(randomSeed('ml-dsa-65'));
    const message = new TextEncoder().encode('qorvex');
    const signature = scheme.sign(message, keys.secretKey);
    expect(signature.length).toBe(3309);
    expect(scheme.verify(signature, message, keys.publicKey)).toBe(true);
  });

  test('a tampered message or signature is rejected', () => {
    const scheme = getScheme(DEFAULT_SCHEME);
    const keys = scheme.keygen(randomSeed());
    const message = new TextEncoder().encode('send 10 QVX to bob');
    const signature = scheme.sign(message, keys.secretKey);

    const tampered = new Uint8Array(message);
    tampered[0] = (tampered[0] as number) ^ 0x01;
    expect(scheme.verify(signature, tampered, keys.publicKey)).toBe(false);

    const badSignature = new Uint8Array(signature);
    badSignature[10] = (badSignature[10] as number) ^ 0xff;
    expect(scheme.verify(badSignature, message, keys.publicKey)).toBe(false);

    const otherKeys = scheme.keygen(randomSeed());
    expect(scheme.verify(signature, message, otherKeys.publicKey)).toBe(false);
  });

  test('malformed keys never throw out of verify', () => {
    const scheme = getScheme(DEFAULT_SCHEME);
    expect(scheme.verify(new Uint8Array(1), new Uint8Array(1), new Uint8Array(1))).toBe(false);
  });

  test('SLH-DSA also works (hash-based alternative)', () => {
    const scheme = getScheme('slh-dsa-sha2-128s');
    const keys = scheme.keygen(randomSeed('slh-dsa-sha2-128s'));
    const message = new TextEncoder().encode('stateless hash based');
    const signature = scheme.sign(message, keys.secretKey);
    expect(signature.length).toBe(7856);
    expect(scheme.verify(signature, message, keys.publicKey)).toBe(true);
  });

  test('crypto self test', () => {
    expect(selfTest()).toBe(true);
  });
});

describe('wallets and addresses', () => {
  test('a wallet has a deterministic address for its key', () => {
    const seed = randomSeed();
    const first = walletFromSeed(seed);
    const second = walletFromSeed(seed);
    expect(first.address).toBe(second.address);
    expect(first.publicKey).toBe(second.publicKey);
    expect(first.address.startsWith(ADDRESS_PREFIX)).toBe(true);
    expect(isAddress(first.address)).toBe(true);
    expect(first.address.slice(ADDRESS_PREFIX.length)).toHaveLength(64);
  });

  test('different schemes produce different addresses for the same seed bytes', () => {
    const seed = new Uint8Array(48).fill(3);
    const dsa = walletFromSeed(seed.slice(0, 32), 'ml-dsa-65');
    const slh = walletFromSeed(seed, 'slh-dsa-sha2-128s');
    expect(dsa.address).not.toBe(slh.address);
  });

  test('address derivation binds the scheme', () => {
    const wallet = createWallet('ml-dsa-65');
    const scheme = getScheme('ml-dsa-65');
    expect(publicKeyToAddress(fromHex(wallet.publicKey), scheme)).toBe(wallet.address);
    expect(() => publicKeyToAddress(fromHex(wallet.publicKey), getScheme('slh-dsa-sha2-128s'))).toThrow();
  });

  test('a corrupted wallet file is detected, not silently accepted', () => {
    const wallet = createWallet();
    const file = walletToFile(wallet);
    expect(() => walletFromFile({ ...file, address: 'qvx1' + '00'.repeat(32) })).toThrow(/corrupted/);
  });

  test('the CLI probe signature verifies', () => {
    const wallet = createWallet();
    const signature = signWithWallet(wallet, PROBE_MESSAGE);
    expect(wallet.schemeImpl.verify(signature, PROBE_MESSAGE, fromHex(wallet.publicKey))).toBe(true);
  });

  test('invalid addresses are rejected', () => {
    expect(isAddress('qvx1zzz')).toBe(false);
    expect(isAddress('')).toBe(false);
    expect(isAddress('qvx1' + 'a'.repeat(63))).toBe(false);
  });
});

describe('encoding and hashing', () => {
  test('byte writer/reader round trip', () => {
    const bytes = new ByteWriter().u8(7).u32(4_000_000_000).u64(2n ** 63n + 5n).str('héllo').bytes(Uint8Array.of(1, 2, 3)).finish();
    const reader = new ByteReader(bytes);
    expect(reader.u8()).toBe(7);
    expect(reader.u32()).toBe(4_000_000_000);
    expect(reader.u64()).toBe(2n ** 63n + 5n);
    expect(reader.str()).toBe('héllo');
    expect([...reader.bytes()]).toEqual([1, 2, 3]);
    expect(reader.isDone()).toBe(true);
  });

  test('hex round trip and validation', () => {
    expect(toHex(fromHex('00ff10'))).toBe('00ff10');
    expect(() => fromHex('abc')).toThrow();
    expect(() => fromHex('zz')).toThrow();
  });

  test('tagged hashes are domain separated', () => {
    const data = new TextEncoder().encode('same data');
    expect(toHex(taggedHash('tag-a', data))).not.toBe(toHex(taggedHash('tag-b', data)));
    expect(toHex(taggedHash('tag-a', data))).toBe(toHex(taggedHash('tag-a', data)));
    expect(sha3(data)).toHaveLength(32);
  });

  test('amounts are exact integers', () => {
    expect(parseQvx('1')).toBe(1_000_000n);
    expect(parseQvx('1.5')).toBe(1_500_000n);
    expect(parseQvx('0.000001')).toBe(1n);
    expect(formatQvx(1_500_000n)).toBe('1.5');
    expect(formatQvx(1_000_000n)).toBe('1');
    expect(() => parseQvx('1.1234567')).toThrow();
    expect(() => parseQvx('-1')).toThrow();
    expect(() => parseQvx('abc')).toThrow();
  });
});
