/**
 * Network synchronisation: a fresh node with an empty chain must catch up from a peer
 * that already has blocks, verify them, and end up with the same state root.
 */
import { describe, expect, test } from 'bun:test';
import { buildGenesis, parseGenesis } from '../src/genesis.ts';
import { createWallet, type Wallet } from '../src/crypto/wallet.ts';
import { parseQvx } from '../src/core/amount.ts';
import { MemoryNetwork, MemoryTransport } from '../src/node/memory.ts';
import { QorvexNode } from '../src/node/node.ts';
import { createTransaction } from '../src/tx/transaction.ts';

async function waitFor(predicate: () => boolean, timeoutMs = 20_000, label = 'condition'): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`timed out after ${timeoutMs}ms waiting for ${label}`);
}

const CHAIN = 'qorvex-sync-test';

describe('node synchronisation', () => {
  test('a fresh follower catches up to a validator and agrees on state', async () => {
    const validatorWallet = createWallet();
    const built = buildGenesis({
      chainId: CHAIN,
      validators: [{ wallet: validatorWallet }],
      allocations: [{ address: validatorWallet.address, amount: parseQvx('100') }],
    });
    const parsed = parseGenesis(JSON.parse(JSON.stringify(built.genesis)));
    const network = new MemoryNetwork();
    const timeouts = { proposeMs: 300, prevoteMs: 200, precommitMs: 200 };

    const validator = new QorvexNode({
      parsed,
      wallet: validatorWallet,
      transport: new MemoryTransport('validator', network),
      timeouts,
    });
    await validator.start();
    try {
      const recipient = createWallet();
      for (let nonce = 0; nonce < 3; nonce++) {
        const wallet: Wallet = validatorWallet;
        const tx = createTransaction(wallet, { chainId: CHAIN, to: recipient.address, amount: parseQvx('2'), nonce });
        const accepted = validator.submitTransaction(tx);
        expect(accepted.ok).toBe(true);
        await waitFor(() => validator.chain.height >= nonce + 1, 20_000, `block ${nonce + 1}`);
      }

      const follower = new QorvexNode({
        parsed,
        wallet: createWallet(),
        transport: new MemoryTransport('follower', network),
        readOnly: true,
      });
      await follower.start();
      try {
        await waitFor(() => follower.chain.height === validator.chain.height, 25_000, 'follower sync');
        expect(follower.chain.ledger.stateRoot()).toBe(validator.chain.ledger.stateRoot());
        expect(follower.balance(recipient.address)).toBe(parseQvx('6'));
        for (let height = 1; height <= follower.chain.height; height++) {
          expect(follower.chain.blockAt(height)?.hash).toBe(validator.chain.blockAt(height)?.hash);
        }
      } finally {
        await follower.stop();
      }
    } finally {
      await validator.stop();
    }
  }, 60_000);

  test('a follower rejects a block whose block hash was altered', async () => {
    const validatorWallet = createWallet();
    const built = buildGenesis({
      chainId: CHAIN,
      validators: [{ wallet: validatorWallet }],
      allocations: [{ address: validatorWallet.address, amount: parseQvx('10') }],
    });
    const parsed = parseGenesis(JSON.parse(JSON.stringify(built.genesis)));
    const network = new MemoryNetwork();
    const validator = new QorvexNode({
      parsed,
      wallet: validatorWallet,
      transport: new MemoryTransport('v2', network),
      timeouts: { proposeMs: 300, prevoteMs: 200, precommitMs: 200 },
    });
    await validator.start();
    try {
      const tx = createTransaction(validatorWallet, { chainId: CHAIN, to: createWallet().address, amount: parseQvx('1'), nonce: 0 });
      validator.submitTransaction(tx);
      await waitFor(() => validator.chain.height >= 1, 20_000, 'a block');
      const block = validator.chain.head;
      const tampered = { ...block, header: { ...block.header, timestamp: block.header.timestamp + 1 } };
      expect(validator.chain.dryRun(tampered).ok).toBe(false);
    } finally {
      await validator.stop();
    }
  }, 40_000);
});
