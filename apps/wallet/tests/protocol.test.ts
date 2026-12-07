/**
 * Wallet protocol tests. These run without a browser: the protocol module is pure
 * TypeScript, so the crypto and encoding can be checked directly.
 */
import { describe, expect, test } from 'bun:test';
import {
  MIN_FEE,
  addressFromPublicKey,
  createKeyPair,
  formatQvx,
  fromHex,
  isAddress,
  keyPairFromSeed,
  parseQvx,
  signTransaction,
  toHex,
  txId,
  txToJSON,
  verifyTransaction,
} from '../src/protocol.ts';

const seed = new Uint8Array(32).fill(11);

describe('wallet key material', () => {
  test('a seed produces a deterministic post-quantum keypair', () => {
    const first = keyPairFromSeed(seed);
    const second = keyPairFromSeed(seed);
    expect(first.address).toBe(second.address);
    expect(first.publicKey).toBe(second.publicKey);
    expect(fromHex(first.publicKey)).toHaveLength(1952);
    expect(fromHex(first.secretKey)).toHaveLength(4032);
    expect(isAddress(first.address)).toBe(true);
    expect(addressFromPublicKey(first.publicKey)).toBe(first.address);
  });

  test('fresh wallets are distinct', () => {
    expect(createKeyPair().address).not.toBe(createKeyPair().address);
  });
});

describe('wallet transactions', () => {
  test('a signed transaction verifies and is deterministic in its id', () => {
    const pair = keyPairFromSeed(seed);
    const recipient = createKeyPair().address;
    const tx = signTransaction(pair, { chainId: 'qorvex-testnet-1', nonce: 0, to: recipient, amount: parseQvx('1.25') });
    expect(verifyTransaction(tx).ok).toBe(true);
    expect(tx.id).toBe(txId(tx));
    expect(tx.fee).toBe(MIN_FEE);
    expect(tx.signature).toHaveLength(3309);
    expect(txToJSON(tx).amount).toBe('1250000');
  });

  test('tampering is detected', () => {
    const pair = keyPairFromSeed(seed);
    const tx = signTransaction(pair, { chainId: 'qorvex-testnet-1', nonce: 1, to: createKeyPair().address, amount: 5_000_000n });
    expect(verifyTransaction({ ...tx, amount: 9_000_000n }).ok).toBe(false);
    expect(verifyTransaction({ ...tx, nonce: 2 }).ok).toBe(false);
    const badSig = new Uint8Array(tx.signature);
    badSig[0] = (badSig[0] as number) ^ 1;
    expect(verifyTransaction({ ...tx, signature: badSig }).ok).toBe(false);
  });

  test('invalid recipients and amounts are refused before signing', () => {
    const pair = keyPairFromSeed(seed);
    expect(() => signTransaction(pair, { chainId: 'c', nonce: 0, to: 'qvx1bad', amount: 1n })).toThrow();
    expect(() => signTransaction(pair, { chainId: 'c', nonce: 0, to: createKeyPair().address, amount: 0n })).toThrow();
    expect(() =>
      signTransaction(pair, { chainId: 'c', nonce: 0, to: createKeyPair().address, amount: 1n, memo: 'x'.repeat(129) }),
    ).toThrow();
  });

  test('amount formatting round trips exactly', () => {
    expect(parseQvx('0.000001')).toBe(1n);
    expect(formatQvx(1_250_000n)).toBe('1.25');
    expect(formatQvx('1000000')).toBe('1');
    expect(() => parseQvx('1.1234567')).toThrow();
    expect(toHex(fromHex('00ff'))).toBe('00ff');
  });
});
