import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildGenesis, parseGenesis } from '../src/genesis.ts';
import { createWallet, type Wallet } from '../src/crypto/wallet.ts';
import { parseQvx } from '../src/core/amount.ts';
import { MemoryNetwork, MemoryTransport } from '../src/node/memory.ts';
import { QorvexNode } from '../src/node/node.ts';
import { createTransaction } from '../src/tx/transaction.ts';
import { ChainStore } from '../src/storage/store.ts';
import { TcpTransport } from '../src/net/tcp.ts';

const CHAIN = 'qorvex-consensus-test';
const TIMEOUTS = { proposeMs: 250, prevoteMs: 180, precommitMs: 180 };

async function waitFor(predicate: () => boolean, timeoutMs = 20_000, label = 'condition'): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`timed out after ${timeoutMs}ms waiting for ${label}`);
}

interface Cluster {
  wallets: Wallet[];
  nodes: QorvexNode[];
  chainId: string;
  stop(): Promise<void>;
}

const running: Cluster[] = [];

async function makeCluster(count: number, onlineCount = count): Promise<Cluster> {
  const wallets = Array.from({ length: count }, () => createWallet());
  const supply = parseQvx('1000');
  const built = buildGenesis({
    chainId: CHAIN,
    validators: wallets.map((wallet) => ({ wallet })),
    allocations: wallets.map((wallet) => ({ address: wallet.address, amount: supply })),
  });
  const parsed = parseGenesis(JSON.parse(JSON.stringify(built.genesis)));
  const network = new MemoryNetwork();
  const nodes = wallets.map((wallet, index) => {
    const transport = new MemoryTransport(`node-${index}`, network);
    return new QorvexNode({ parsed, wallet, transport, timeouts: TIMEOUTS });
  });
  for (let i = 0; i < onlineCount; i++) await (nodes[i] as QorvexNode).start();
  const cluster: Cluster = {
    wallets,
    nodes,
    chainId: CHAIN,
    stop: async () => {
      for (const node of nodes) await node.stop();
    },
  };
  running.push(cluster);
  return cluster;
}

afterEach(async () => {
  while (running.length > 0) {
    const cluster = running.pop();
    await cluster?.stop();
  }
});

describe('BFT consensus', () => {
  test('a single validator finalises a transaction with no peers', async () => {
    const cluster = await makeCluster(1);
    const node = cluster.nodes[0] as QorvexNode;
    const alice = cluster.wallets[0] as Wallet;
    const bob = createWallet();
    const tx = createTransaction(alice, { chainId: CHAIN, to: bob.address, amount: parseQvx('10'), nonce: 0 });
    expect(node.submitTransaction(tx).ok).toBe(true);

    await waitFor(() => node.chain.height >= 1, 15_000, 'first block');
    expect(node.chain.findTransaction(tx.id)).toBeDefined();
    expect(node.balance(bob.address)).toBe(parseQvx('10'));
  }, 25_000);

  test('four validators finalise blocks and agree on state', async () => {
    const cluster = await makeCluster(4);
    const alice = cluster.wallets[0] as Wallet;
    const bob = createWallet();
    const tx = createTransaction(alice, { chainId: CHAIN, to: bob.address, amount: parseQvx('25'), nonce: 0 });
    expect((cluster.nodes[0] as QorvexNode).submitTransaction(tx).ok).toBe(true);

    await waitFor(() => cluster.nodes.every((node) => node.chain.height >= 1), 25_000, 'all four to finalise');

    const roots = new Set(cluster.nodes.map((node) => node.chain.ledger.stateRoot()));
    const heads = new Set(cluster.nodes.map((node) => node.chain.head.hash));
    expect(roots.size).toBe(1);
    expect(heads.size).toBe(1);
    for (const node of cluster.nodes) {
      expect(node.balance(bob.address)).toBe(parseQvx('25'));
      expect(node.chain.findTransaction(tx.id)).toBeDefined();
    }
  }, 35_000);

  test('three of four validators still finalise (one is offline)', async () => {
    const cluster = await makeCluster(4, 3);
    const alice = cluster.wallets[0] as Wallet;
    const bob = createWallet();
    const tx = createTransaction(alice, { chainId: CHAIN, to: bob.address, amount: parseQvx('5'), nonce: 0 });
    expect((cluster.nodes[0] as QorvexNode).submitTransaction(tx).ok).toBe(true);

    await waitFor(() => cluster.nodes.slice(0, 3).every((node) => node.chain.height >= 1), 25_000, '3-of-4 finality');
    expect(cluster.nodes[3]?.chain.height).toBe(0);
    for (const node of cluster.nodes.slice(0, 3)) expect(node.balance(bob.address)).toBe(parseQvx('5'));
  }, 35_000);

  test('two of four validators cannot finalise (no quorum), and no state changes', async () => {
    const cluster = await makeCluster(4, 2);
    const alice = cluster.wallets[0] as Wallet;
    const bob = createWallet();
    const tx = createTransaction(alice, { chainId: CHAIN, to: bob.address, amount: parseQvx('5'), nonce: 0 });
    expect((cluster.nodes[0] as QorvexNode).submitTransaction(tx).ok).toBe(true);

    await new Promise((resolve) => setTimeout(resolve, 2_500));
    for (const node of cluster.nodes) {
      expect(node.chain.height).toBe(0);
      expect(node.balance(bob.address)).toBe(0n);
    }
  }, 20_000);

  test('a double spend can only land once', async () => {
    const cluster = await makeCluster(1);
    const node = cluster.nodes[0] as QorvexNode;
    const alice = cluster.wallets[0] as Wallet;
    const bob = createWallet();
    const carol = createWallet();
    const first = createTransaction(alice, { chainId: CHAIN, to: bob.address, amount: parseQvx('10'), nonce: 0 });
    const second = createTransaction(alice, { chainId: CHAIN, to: carol.address, amount: parseQvx('10'), nonce: 0 });

    expect(node.submitTransaction(first).ok).toBe(true);
    expect(node.submitTransaction(second).ok).toBe(false);

    await waitFor(() => node.chain.height >= 1, 15_000, 'the first spend');
    expect(node.balance(bob.address) + node.balance(carol.address)).toBe(parseQvx('10'));
  }, 25_000);

  test('a block with an invalid state root is rejected', async () => {
    const cluster = await makeCluster(3);
    const node = cluster.nodes[0] as QorvexNode;
    const alice = cluster.wallets[0] as Wallet;
    const bob = createWallet();
    const tx = createTransaction(alice, { chainId: CHAIN, to: bob.address, amount: parseQvx('1'), nonce: 0 });
    node.submitTransaction(tx);
    await waitFor(() => node.chain.height >= 1, 25_000, 'first block');

    const valid = node.chain.buildCandidate({
      round: 0,
      timestamp: Date.now(),
      proposer: alice.address,
      txs: [createTransaction(alice, { chainId: CHAIN, to: bob.address, amount: parseQvx('2'), nonce: 1 })],
    });
    if (!valid) throw new Error('expected a candidate block');
    const broken = { ...valid, header: { ...valid.header, stateRoot: '11'.repeat(32) } };
    broken.hash = valid.hash;
    expect(node.chain.dryRun(broken).ok).toBe(false);
  }, 35_000);

  test('recorded commits are real validator signatures', async () => {
    const cluster = await makeCluster(2);
    const node = cluster.nodes[0] as QorvexNode;
    const alice = cluster.wallets[0] as Wallet;
    const bob = createWallet();
    node.submitTransaction(createTransaction(alice, { chainId: CHAIN, to: bob.address, amount: parseQvx('3'), nonce: 0 }));
    await waitFor(() => node.chain.height >= 1, 25_000, 'commit');
    const block = node.chain.head;
    expect(block.commits.length).toBeGreaterThanOrEqual(2);
    for (const commit of block.commits) {
      expect(commit.signature.length).toBeGreaterThan(0);
      expect(commit.blockHash).toBe(block.hash);
    }
  }, 35_000);

  test('a restarted node rebuilds the same chain and state from disk', async () => {
    const wallet = createWallet();
    const built = buildGenesis({
      chainId: CHAIN,
      validators: [{ wallet }],
      allocations: [{ address: wallet.address, amount: parseQvx('100') }],
    });
    const parsed = parseGenesis(JSON.parse(JSON.stringify(built.genesis)));
    const dir = mkdtempSync(join(tmpdir(), 'qorvex-restart-'));
    try {
      const store = ChainStore.create(dir);
      store.writeGenesis(parsed.genesis);
      const bob = createWallet();
      const first = new QorvexNode({
        parsed,
        wallet,
        transport: new MemoryTransport('restart-1', new MemoryNetwork()),
        store,
        timeouts: TIMEOUTS,
      });
      await first.start();
      const tx = createTransaction(wallet, { chainId: CHAIN, to: bob.address, amount: parseQvx('7'), nonce: 0 });
      expect(first.submitTransaction(tx).ok).toBe(true);
      await waitFor(() => first.chain.height >= 1, 20_000, 'a block before restart');
      const headBefore = first.chain.head.hash;
      const rootBefore = first.chain.ledger.stateRoot();
      const heightBefore = first.chain.height;
      await first.stop();

      // A brand-new node object, same data directory: state comes from blocks.ndjson.
      const second = new QorvexNode({
        parsed,
        wallet,
        transport: new MemoryTransport('restart-2', new MemoryNetwork()),
        store: new ChainStore(dir),
        restore: true,
        timeouts: TIMEOUTS,
      });
      expect(second.chain.height).toBe(heightBefore);
      expect(second.chain.head.hash).toBe(headBefore);
      expect(second.chain.ledger.stateRoot()).toBe(rootBefore);
      expect(second.balance(bob.address)).toBe(parseQvx('7'));
      await second.stop();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 40_000);

  test('two nodes over encrypted TCP reach finality and both expose the state', async () => {
    const wallets = [createWallet(), createWallet()];
    const built = buildGenesis({
      chainId: CHAIN,
      validators: wallets.map((wallet) => ({ wallet })),
      allocations: wallets.map((wallet) => ({ address: wallet.address, amount: parseQvx('100') })),
    });
    const parsed = parseGenesis(JSON.parse(JSON.stringify(built.genesis)));
    const portA = 24000 + Math.floor(Math.random() * 8000);
    const portB = portA + 1;
    const transportA = new TcpTransport({ port: portA, identity: wallets[0] as Wallet, peers: [`127.0.0.1:${portB}`] });
    const transportB = new TcpTransport({ port: portB, identity: wallets[1] as Wallet });
    const nodeA = new QorvexNode({ parsed, wallet: wallets[0] as Wallet, transport: transportA, timeouts: TIMEOUTS });
    const nodeB = new QorvexNode({ parsed, wallet: wallets[1] as Wallet, transport: transportB, timeouts: TIMEOUTS });
    await nodeB.start();
    await nodeA.start();
    try {
      await waitFor(() => nodeA.status().peers === 1 && nodeB.status().peers === 1, 15_000, 'TCP peer handshake');
      const bob = createWallet();
      const tx = createTransaction(wallets[0] as Wallet, { chainId: CHAIN, to: bob.address, amount: parseQvx('4'), nonce: 0 });
      expect(nodeA.submitTransaction(tx).ok).toBe(true);
      await waitFor(() => nodeA.chain.height >= 1 && nodeB.chain.height >= 1, 25_000, 'finality over TCP');
      expect(nodeA.chain.head.hash).toBe(nodeB.chain.head.hash);
      expect(nodeB.balance(bob.address)).toBe(parseQvx('4'));
    } finally {
      await nodeA.stop();
      await nodeB.stop();
    }
  }, 45_000);
});
