/**
 * Parity test between the core protocol and the standalone wallet protocol.
 *
 * The wallet lives in its own repository and therefore carries its own copy of the tiny
 * encoding rules. This test is what stops the two from drifting: the same seed must
 * produce the same address, the same transaction id, and signatures that each side
 * accepts. Run it in the core repository's CI, where both modules are present.
 */
import { describe, expect, test } from 'bun:test';
import { walletFromSeed } from '../src/crypto/wallet.ts';
import { createTransaction, txFromJSON, txToJSON, verifyTransaction } from '../src/tx/transaction.ts';
import { parseQvx } from '../src/core/amount.ts';
import { fromHex, toHex } from '../src/core/bytes.ts';
import * as wallet from '../apps/wallet/src/protocol.ts';

const SEED = new Uint8Array(32).fill(7);
const CHAIN = 'qorvex-parity';

describe('core <-> wallet protocol parity', () => {
  test('same seed produces the same address and public key', () => {
    const core = walletFromSeed(SEED, 'ml-dsa-65');
    const app = wallet.keyPairFromSeed(SEED);
    expect(app.address).toBe(core.address);
    expect(app.publicKey).toBe(core.publicKey);
    expect(app.secretKey).toBe(core.secretKey);
  });

  test('same transaction fields produce the same id', () => {
    const core = walletFromSeed(SEED, 'ml-dsa-65');
    const recipient = walletFromSeed(new Uint8Array(32).fill(9), 'ml-dsa-65').address;
    const amount = parseQvx('3.5');

    const coreTx = createTransaction(core, { chainId: CHAIN, to: recipient, amount, nonce: 4, memo: 'parity' });
    const appTx = wallet.signTransaction(wallet.keyPairFromSeed(SEED), {
      chainId: CHAIN,
      to: recipient,
      amount,
      nonce: 4,
      memo: 'parity',
    });

    expect(appTx.id).toBe(coreTx.id);
    expect(wallet.txToJSON(appTx).publicKey).toBe(txToJSON(coreTx).publicKey);
  });

  test('each side accepts the other side’s signature', () => {
    const core = walletFromSeed(SEED, 'ml-dsa-65');
    const recipient = walletFromSeed(new Uint8Array(32).fill(9), 'ml-dsa-65').address;
    const amount = parseQvx('0.5');

    const coreTx = createTransaction(core, { chainId: CHAIN, to: recipient, amount, nonce: 0 });
    const appTx = wallet.signTransaction(wallet.keyPairFromSeed(SEED), { chainId: CHAIN, to: recipient, amount, nonce: 0 });

    // Core parses the wallet's JSON and must accept it end to end.
    const asCore = txFromJSON(JSON.parse(JSON.stringify(wallet.txToJSON(appTx))));
    expect(verifyTransaction(asCore)).toEqual({ ok: true });

    const rebuilt: wallet.Transaction = {
      version: coreTx.version,
      chainId: coreTx.chainId,
      scheme: coreTx.scheme,
      nonce: coreTx.nonce,
      from: coreTx.from,
      to: coreTx.to,
      amount: coreTx.amount,
      fee: coreTx.fee,
      publicKey: coreTx.publicKey,
      memo: coreTx.memo,
      id: coreTx.id,
      signature: coreTx.signature,
    };
    expect(wallet.verifyTransaction(rebuilt).ok).toBe(true);
    expect(toHex(fromHex(appTx.id))).toBe(coreTx.id);
  });
});
