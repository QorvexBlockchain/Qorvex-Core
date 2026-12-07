import { describe, expect, test } from 'bun:test';
import { buildGenesis } from '../src/genesis.ts';
import { parseGenesis } from '../src/genesis.ts';
import { createWallet } from '../src/crypto/wallet.ts';
import { createTransaction } from '../src/tx/transaction.ts';
import { parseQvx } from '../src/core/amount.ts';
import { Chain } from '../src/chain/chain.ts';
import { blockHash, verifyBlock } from '../src/block/block.ts';
import { merkleRoot } from '../src/block/merkle.ts';
import { txToJSON } from '../src/tx/transaction.ts';

function setup() {
  const validator = createWallet();
  const alice = createWallet();
  const bob = createWallet();
  const built = buildGenesis({
    chainId: 'qorvex-test',
    validators: [{ wallet: validator }],
    allocations: [
      { address: validator.address, amount: parseQvx('100') },
      { address: alice.address, amount: parseQvx('50') },
    ],
  });
  const parsed = parseGenesis(JSON.parse(JSON.stringify(built.genesis)));
  const chain = new Chain(parsed.chainId, parsed.params, parsed.block, parsed.allocations);
  return { validator, alice, bob, parsed, chain };
}

describe('blocks and chain', () => {
  test('genesis builds and validates', () => {
    const { parsed } = setup();
    expect(parsed.block.header.height).toBe(0);
    expect(parsed.block.hash).toHaveLength(64);
    expect(verifyBlock(parsed.block)).toEqual({ ok: true });
    expect(parsed.block.header.txRoot).toBe(merkleRoot([]));
  });

  test('a genesis file with edited allocations is rejected', () => {
    const { built } = (() => {
      const wallet = createWallet();
      return {
        built: buildGenesis({
          chainId: 'qorvex-test',
          validators: [{ wallet }],
          allocations: [{ address: wallet.address, amount: parseQvx('1') }],
        }),
      };
    })();
    const tampered = JSON.parse(JSON.stringify(built.genesis));
    tampered.allocations[0].amount = parseQvx('1000000').toString();
    expect(() => parseGenesis(tampered)).toThrow(/state root mismatch/);
  });

  test('build, verify and append a block with a transfer', () => {
    const { validator, alice, bob, chain } = setup();
    const tx = createTransaction(alice, { chainId: chain.chainId, to: bob.address, amount: parseQvx('7'), nonce: 0 });

    const candidate = chain.buildCandidate({ round: 0, timestamp: Date.now(), proposer: validator.address, txs: [tx] });
    expect(candidate).not.toBeNull();
    if (!candidate) return;
    expect(candidate.txs).toHaveLength(1);
    expect(verifyBlock(candidate)).toEqual({ ok: true });

    const result = chain.append(candidate);
    expect(result.ok).toBe(true);
    expect(chain.height).toBe(1);
    expect(chain.ledger.getAccount(bob.address).balance).toBe(parseQvx('7'));
    expect(chain.ledger.getAccount(alice.address).balance).toBe(parseQvx('50') - parseQvx('7') - tx.fee);
    expect(chain.ledger.getAccount(validator.address).balance).toBe(parseQvx('100') + tx.fee);
  });

  test('a block whose state root is wrong is rejected and changes nothing', () => {
    const { validator, alice, bob, chain } = setup();
    const tx = createTransaction(alice, { chainId: chain.chainId, to: bob.address, amount: parseQvx('7'), nonce: 0 });
    const candidate = chain.buildCandidate({ round: 0, timestamp: Date.now(), proposer: validator.address, txs: [tx] });
    if (!candidate) throw new Error('expected a candidate block');

    const broken = { ...candidate, header: { ...candidate.header, stateRoot: 'ab'.repeat(32) } };
    broken.hash = blockHash(broken.header);
    const result = chain.append(broken);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/state root mismatch/);
    expect(chain.height).toBe(0);
    expect(chain.ledger.getAccount(bob.address).balance).toBe(0n);
  });

  test('a block with a tampered transaction is rejected', () => {
    const { validator, alice, bob, chain } = setup();
    const tx = createTransaction(alice, { chainId: chain.chainId, to: bob.address, amount: parseQvx('7'), nonce: 0 });
    const candidate = chain.buildCandidate({ round: 0, timestamp: Date.now(), proposer: validator.address, txs: [tx] });
    if (!candidate) throw new Error('expected a candidate block');

    const mutated = { ...tx, amount: parseQvx('49'), id: tx.id };
    const bad = { ...candidate, txs: [mutated] };
    bad.header = { ...candidate.header, txRoot: merkleRoot([mutated.id]) };
    bad.hash = blockHash(bad.header);
    const result = chain.append(bad);
    expect(result.ok).toBe(false);
  });

  test('two transactions with the same nonce cannot both be applied', () => {
    const { validator, alice, bob, chain } = setup();
    const first = createTransaction(alice, { chainId: chain.chainId, to: bob.address, amount: parseQvx('1'), nonce: 0 });
    const second = createTransaction(alice, { chainId: chain.chainId, to: bob.address, amount: parseQvx('2'), nonce: 0 });
    const candidate = chain.buildCandidate({ round: 0, timestamp: Date.now(), proposer: validator.address, txs: [first, second] });
    expect(candidate?.txs).toHaveLength(1);
    if (candidate) expect(chain.append(candidate).ok).toBe(true);
    expect(chain.ledger.getAccount(bob.address).balance).toBe(parseQvx('1'));
  });

  test('block JSON survives a round trip', () => {
    const { validator, alice, bob, chain } = setup();
    const tx = createTransaction(alice, { chainId: chain.chainId, to: bob.address, amount: parseQvx('3'), nonce: 0 });
    const candidate = chain.buildCandidate({ round: 1, timestamp: Date.now(), proposer: validator.address, txs: [tx] });
    if (!candidate) throw new Error('expected a candidate block');
    const json = JSON.parse(JSON.stringify({ ...candidate, txs: candidate.txs.map(txToJSON) }));
    expect(json.header.txRoot).toBe(candidate.header.txRoot);
  });

  test('the chain rejects a block from a different chain id', () => {
    const { validator, alice, bob, chain } = setup();
    const tx = createTransaction(alice, { chainId: 'other-chain', to: bob.address, amount: parseQvx('1'), nonce: 0 });
    const candidate = chain.buildCandidate({ round: 0, timestamp: Date.now(), proposer: validator.address, txs: [tx] });
    expect(candidate).toBeNull();
  });
});
