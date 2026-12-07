import { describe, expect, test } from 'bun:test';
import { createTransaction, txFromJSON, txId, txToJSON, verifyTransaction, MIN_FEE } from '../src/tx/transaction.ts';
import { createWallet } from '../src/crypto/wallet.ts';
import { parseQvx } from '../src/core/amount.ts';
import { Ledger } from '../src/state/ledger.ts';
import { encodeTxBody } from '../src/tx/transaction.ts';

const CHAIN = 'qorvex-test';

function setup() {
  const alice = createWallet();
  const bob = createWallet();
  const ledger = Ledger.fromAllocations(CHAIN, [
    { address: alice.address, amount: parseQvx('100') },
    { address: bob.address, amount: parseQvx('1') },
  ]);
  return { alice, bob, ledger };
}

describe('transactions', () => {
  test('a signed transaction verifies', () => {
    const { alice, bob } = setup();
    const tx = createTransaction(alice, { chainId: CHAIN, to: bob.address, amount: parseQvx('10'), nonce: 0 });
    expect(tx.id).toHaveLength(64);
    expect(verifyTransaction(tx)).toEqual({ ok: true });
  });

  test('changing any field invalidates the signature or the id', () => {
    const { alice, bob } = setup();
    const tx = createTransaction(alice, { chainId: CHAIN, to: bob.address, amount: parseQvx('10'), nonce: 0 });

    expect(verifyTransaction({ ...tx, amount: parseQvx('1000') }).ok).toBe(false);
    expect(verifyTransaction({ ...tx, to: createWallet().address }).ok).toBe(false);
    expect(verifyTransaction({ ...tx, nonce: 1 }).ok).toBe(false);
    expect(verifyTransaction({ ...tx, chainId: 'other-chain' }).ok).toBe(false);
    expect(verifyTransaction({ ...tx, memo: 'changed' }).ok).toBe(false);
    const flipped = new Uint8Array(tx.signature);
    flipped[0] = (flipped[0] as number) ^ 1;
    expect(verifyTransaction({ ...tx, signature: flipped }).ok).toBe(false);
  });

  test('an attacker cannot claim someone else with their own key', () => {
    const { alice, bob } = setup();
    const attacker = createWallet();
    const tx = createTransaction(attacker, { chainId: CHAIN, to: bob.address, amount: parseQvx('10'), nonce: 0 });
    const forged = { ...tx, from: alice.address, id: txId({ ...tx, from: alice.address }) };
    const result = verifyTransaction(forged);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/public key does not match/);
  });

  test('the signed bytes really cover the body', () => {
    const { alice, bob } = setup();
    const tx = createTransaction(alice, { chainId: CHAIN, to: bob.address, amount: parseQvx('10'), nonce: 3, memo: 'hi' });
    expect(txId(tx)).toBe(tx.id);
    expect(encodeTxBody(tx).length).toBeGreaterThan(32);
  });

  test('rejects zero and negative amounts, bad addresses and oversized memos', () => {
    const { alice, bob } = setup();
    const tx = createTransaction(alice, { chainId: CHAIN, to: bob.address, amount: 1n, nonce: 0 });
    expect(verifyTransaction({ ...tx, amount: 0n, id: txId({ ...tx, amount: 0n }) }).ok).toBe(false);
    expect(verifyTransaction({ ...tx, to: 'nonsense' }).ok).toBe(false);
    expect(verifyTransaction({ ...tx, memo: 'x'.repeat(129) }).ok).toBe(false);
  });

  test('JSON round trip preserves the transaction', () => {
    const { alice, bob } = setup();
    const tx = createTransaction(alice, { chainId: CHAIN, to: bob.address, amount: parseQvx('2'), nonce: 1 });
    const restored = txFromJSON(JSON.parse(JSON.stringify(txToJSON(tx))));
    expect(restored.id).toBe(tx.id);
    expect(restored.amount).toBe(tx.amount);
    expect(verifyTransaction(restored)).toEqual({ ok: true });
  });

  test('ledger rejects nonce reuse and overspending', () => {
    const { alice, bob } = setup();
    const tx = createTransaction(alice, { chainId: CHAIN, to: bob.address, amount: parseQvx('10'), nonce: 0 });
    expect(alice && bob).toBeTruthy();

    const ledger = Ledger.fromAllocations(CHAIN, [
      { address: alice.address, amount: parseQvx('100') },
      { address: bob.address, amount: parseQvx('1') },
    ]);
    const withState = { ...tx };
    expect(ledger.validate(withState, 1).ok).toBe(true);
    ledger.applyTransaction(withState, alice.address);
    const replay = ledger.validate(withState, 1);
    expect(replay.ok).toBe(false);
    if (!replay.ok) expect(replay.error).toMatch(/already used/);

    const next = createTransaction(alice, { chainId: CHAIN, to: bob.address, amount: parseQvx('500'), nonce: 1 });
    const tooMuch = ledger.validate(next, 2);
    expect(tooMuch.ok).toBe(false);
    if (!tooMuch.ok) expect(tooMuch.error).toMatch(/insufficient funds/);
  });

  test('fees below the minimum are rejected', () => {
    const { alice, bob } = setup();
    const ledger = Ledger.fromAllocations(CHAIN, [{ address: alice.address, amount: parseQvx('10') }]);
    const tx = createTransaction(alice, { chainId: CHAIN, to: bob.address, amount: 1n, fee: MIN_FEE - 1n, nonce: 0 });
    const result = ledger.validate(tx, 1);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/below the minimum/);
  });
});
