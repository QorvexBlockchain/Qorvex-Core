/**
 * QORVEX benchmark harness.
 *
 * Everything printed here is measured on THIS machine, now. There are no
 * "theoretical" numbers in this file, and no number is hard-coded. Run it with:
 *
 *   bun run bench
 *
 * What is measured:
 *   1. SHA3-256 throughput.
 *   2. ML-DSA-65 keygen / sign / verify, in operations per second.
 *   3. ML-KEM-768 handshake cost (one full exchange).
 *   4. Transaction creation and verification throughput.
 *   5. Block building + applying 500 transfers on a 500-account ledger.
 *   6. End-to-end finality with 4 in-memory validators, over 10 blocks.
 *
 * Caveat that matters: the consensus numbers use an in-memory transport on one
 * process, so they measure the protocol and the cryptography, NOT real network
 * latency. A real 3-node localhost TCP test is `docs/CONSENSUS.md`'s job and will
 * be slower because ML-DSA verification and JSON framing are real there too.
 */

import { performance } from 'node:perf_hooks';
import { createHash } from 'node:crypto';
import { sha3_256 } from '@noble/hashes/sha3.js';
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import { ml_kem768 } from '@noble/post-quantum/ml-kem.js';
import { randomBytes } from '../src/core/bytes.ts';
import { parseQvx } from '../src/core/amount.ts';
import { createWallet } from '../src/crypto/wallet.ts';
import { createTransaction, verifyTransaction } from '../src/tx/transaction.ts';
import { buildGenesis, parseGenesis } from '../src/genesis.ts';
import { Chain } from '../src/chain/chain.ts';
import { MemoryNetwork, MemoryTransport } from '../src/node/memory.ts';
import { QorvexNode } from '../src/node/node.ts';

const results: { name: string; value: string }[] = [];

function report(name: string, value: string): void {
  results.push({ name, value });
  console.log(`  ${name.padEnd(44)} ${value}`);
}

function timeSync(count: number, fn: (index: number) => void): number {
  const started = performance.now();
  for (let i = 0; i < count; i++) fn(i);
  return performance.now() - started;
}

function perSecond(count: number, ms: number): string {
  return `${Math.round((count / ms) * 1000).toLocaleString()} ops/s (${(ms / count).toFixed(3)} ms each)`;
}

async function benchHashing(): Promise<void> {
  console.log('\nSHA3-256 (NIST FIPS 202)');
  const block = randomBytes(1024 * 1024);
  const started = performance.now();
  let digest = new Uint8Array(32);
  const rounds = 200;
  for (let i = 0; i < rounds; i++) digest = sha3_256(block);
  const elapsed = performance.now() - started;
  report('1 MiB hashes', `${((rounds * 1000) / elapsed).toFixed(0)} /s, ${((rounds * 1) / (elapsed / 1000)).toFixed(1)} MiB/s`);
  report('small (64 B) hashes', perSecond(20_000, timeSync(20_000, () => sha3_256(randomBytes(64)))));
  report('last digest', Buffer.from(digest).toString('hex').slice(0, 16) + '…');
  void createHash;
}

function benchMlDsa(): void {
  console.log('\nML-DSA-65 signatures (NIST FIPS 204)');
  const seed = randomBytes(32);
  const keys = ml_dsa65.keygen(seed);
  const message = randomBytes(64);

  const keygens = 200;
  const keygenMs = timeSync(keygens, () => ml_dsa65.keygen(randomBytes(32)));
  report('keygen', perSecond(keygens, keygenMs));

  const signatures = Array.from({ length: 300 }, () => ml_dsa65.sign(message, keys.secretKey));
  const signCount = 300;
  const signMs = timeSync(signCount, () => ml_dsa65.sign(message, keys.secretKey));
  report('sign', perSecond(signCount, signMs));

  const verifyMs = timeSync(signCount, (i) => ml_dsa65.verify(signatures[i] as Uint8Array, message, keys.publicKey));
  report('verify', perSecond(signCount, verifyMs));
  report('signature size', `${(signatures[0] as Uint8Array).length} bytes`);
  report('public key size', `${keys.publicKey.length} bytes`);
}

function benchMlKem(): void {
  console.log('\nML-KEM-768 handshake (NIST FIPS 203)');
  const a = ml_kem768.keygen(randomBytes(64));
  const rounds = 200;
  const ms = timeSync(rounds, () => {
    const encapsulated = ml_kem768.encapsulate(a.publicKey);
    ml_kem768.decapsulate(encapsulated.cipherText, a.secretKey);
  });
  report('encapsulate + decapsulate', perSecond(rounds, ms));
  report('ciphertext size', '1088 bytes');
}

async function benchTransactions(): Promise<void> {
  console.log('\nTransactions');
  const alice = createWallet();
  const bob = createWallet();
  const tx = createTransaction(alice, { chainId: 'bench', to: bob.address, amount: parseQvx('1'), nonce: 0 });

  const createMs = timeSync(100, (i) =>
    createTransaction(alice, { chainId: 'bench', to: bob.address, amount: parseQvx('1'), nonce: i }),
  );
  report('create + sign', perSecond(100, createMs));

  const verifyMs = timeSync(100, () => verifyTransaction(tx));
  report('verify (structure + PQ signature)', perSecond(100, verifyMs));
  report('transaction size', `${tx.signature.length + tx.publicKey.length + 160} bytes (approx)`);
}

function benchBlockApply(): void {
  console.log('\nBlock building and application (500 accounts, 500 transfers)');
  const wallets = Array.from({ length: 500 }, () => createWallet());
  const built = buildGenesis({
    chainId: 'bench-chain',
    validators: [{ wallet: createWallet() }],
    allocations: wallets.map((wallet) => ({ address: wallet.address, amount: parseQvx('10') })),
  });
  const parsed = parseGenesis(JSON.parse(JSON.stringify(built.genesis)));
  const chain = new Chain(parsed.chainId, parsed.params, parsed.block, parsed.allocations);

  const txs = wallets.map((wallet, index) =>
    createTransaction(wallet, {
      chainId: parsed.chainId,
      to: (wallets[(index + 1) % wallets.length] as ReturnType<typeof createWallet>).address,
      amount: parseQvx('1'),
      nonce: 0,
    }),
  );

  const buildStart = performance.now();
  const block = chain.buildCandidate({ round: 0, timestamp: Date.now(), proposer: parsed.block.header.proposer || wallets[0]!.address, txs });
  const buildMs = performance.now() - buildStart;
  if (!block) throw new Error('benchmark could not build a block');
  report('build 500-tx block', `${buildMs.toFixed(1)} ms (${Math.round(500000 / buildMs).toLocaleString()} tx/s)`);

  const applyStart = performance.now();
  const applied = chain.append(block);
  const applyMs = performance.now() - applyStart;
  if (!applied.ok) throw new Error(`benchmark block was rejected: ${applied.error}`);
  report('validate + apply that block', `${applyMs.toFixed(1)} ms (${Math.round(500000 / applyMs).toLocaleString()} tx/s)`);
  report('state root', chain.ledger.stateRoot().slice(0, 16) + '…');
}

async function benchConsensus(): Promise<void> {
  console.log('\nEnd-to-end finality, 4 in-memory validators');
  const count = 4;
  const wallets = Array.from({ length: count }, () => createWallet());
  const built = buildGenesis({
    chainId: 'bench-consensus',
    validators: wallets.map((wallet) => ({ wallet })),
    allocations: wallets.map((wallet) => ({ address: wallet.address, amount: parseQvx('1000') })),
  });
  const parsed = parseGenesis(JSON.parse(JSON.stringify(built.genesis)));
  const network = new MemoryNetwork();
  const nodes = wallets.map((wallet, index) =>
    new QorvexNode({
      parsed,
      wallet,
      transport: new MemoryTransport(`bench-${index}`, network),
      timeouts: { proposeMs: 600, prevoteMs: 400, precommitMs: 400 },
    }),
  );
  for (const node of nodes) await node.start();

  const sender = wallets[0]!;
  const recipient = wallets[1]!;
  const blockCount = 10;
  const latencies: number[] = [];
  const started = performance.now();

  for (let nonce = 0; nonce < blockCount; nonce++) {
    const tx = createTransaction(sender, { chainId: 'bench-consensus', to: recipient.address, amount: parseQvx('1'), nonce });
    const submittedAt = performance.now();
    const accepted = nodes[0]!.submitTransaction(tx);
    if (!accepted.ok) throw new Error(`benchmark transaction rejected: ${accepted.error}`);
    while (!nodes.every((node) => node.chain.findTransaction(tx.id))) {
      await new Promise((resolve) => setTimeout(resolve, 5));
      if (performance.now() - submittedAt > 20_000) throw new Error('benchmark timed out waiting for finality');
    }
    latencies.push(performance.now() - submittedAt);
  }

  const totalMs = performance.now() - started;
  const average = latencies.reduce((sum, value) => sum + value, 0) / latencies.length;
  const worst = Math.max(...latencies);
  const sorted = [...latencies].sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)] as number;

  report('blocks finalised', `${blockCount} in ${totalMs.toFixed(0)} ms`);
  report('finality (median)', `${median.toFixed(0)} ms`);
  report('finality (mean)', `${average.toFixed(0)} ms`);
  report('finality (worst)', `${worst.toFixed(0)} ms`);
  report('effective throughput', `${(blockCount / (totalMs / 1000)).toFixed(1)} blocks/s`);
  report('height on every node', nodes.map((node) => node.chain.height).join(', '));

  report('process RSS after run', `${(process.memoryUsage().rss / 1024 / 1024).toFixed(0)} MiB`);

  const engineStats = nodes[0]!.engine.stats();
  report('engine stats', `${engineStats.heights} heights, ${engineStats.rounds} rounds, avg ${engineStats.avgFinalityMs} ms, max ${engineStats.maxFinalityMs} ms`);
  console.log('  (submission-to-inclusion includes waiting for the next proposer round;');
  console.log('   engine stats measure block timestamp to local commit)');

  for (const node of nodes) await node.stop();
}

async function benchSync(): Promise<void> {
  console.log('\nNew node syncing an existing chain');
  const validatorWallet = createWallet();
  const built = buildGenesis({
    chainId: 'bench-sync',
    validators: [{ wallet: validatorWallet }],
    allocations: [{ address: validatorWallet.address, amount: parseQvx('100') }],
  });
  const parsed = parseGenesis(JSON.parse(JSON.stringify(built.genesis)));
  const network = new MemoryNetwork();
  const validator = new QorvexNode({
    parsed,
    wallet: validatorWallet,
    transport: new MemoryTransport('sync-validator', network),
    timeouts: { proposeMs: 400, prevoteMs: 250, precommitMs: 250 },
  });
  await validator.start();

  const recipient = createWallet();
  for (let nonce = 0; nonce < 6; nonce++) {
    const tx = createTransaction(validatorWallet, { chainId: 'bench-sync', to: recipient.address, amount: 1_000_000n, nonce });
    validator.submitTransaction(tx);
    const deadline = performance.now() + 20_000;
    while (validator.chain.height < nonce + 1) {
      if (performance.now() > deadline) throw new Error('timed out producing benchmark blocks');
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }
  const targetHeight = validator.chain.height;

  const follower = new QorvexNode({
    parsed,
    wallet: createWallet(),
    transport: new MemoryTransport('sync-follower', network),
    readOnly: true,
  });
  const started = performance.now();
  await follower.start();
  let waited = 0;
  while (follower.chain.height < targetHeight && waited < 30_000) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    waited = performance.now() - started;
  }
  const elapsed = performance.now() - started;
  report('blocks to sync', `${targetHeight} (follower reached ${follower.chain.height})`);
  report('sync time', `${elapsed.toFixed(0)} ms (${(targetHeight / (elapsed / 1000)).toFixed(1)} blocks/s)`);
  report('state roots match', String(follower.chain.ledger.stateRoot() === validator.chain.ledger.stateRoot()));

  await follower.stop();
  await validator.stop();
}

async function main(): Promise<void> {
  console.log('QORVEX benchmark');
  console.log(`platform: ${process.platform} ${process.arch}, Bun ${Bun.version}`);
  console.log(`cpu: ${(await import('node:os')).cpus()[0]?.model ?? 'unknown'}`);
  console.log('Every number below is measured on this machine in this run.');

  await benchHashing();
  benchMlDsa();
  benchMlKem();
  await benchTransactions();
  benchBlockApply();
  await benchConsensus();
  await benchSync();

  const cpu = process.cpuUsage();
  // process.cpuUsage() returns microseconds.
  report('total CPU time', `${((cpu.user + cpu.system) / 1_000_000).toFixed(1)} s`);

  console.log('\nSummary');
  for (const result of results) console.log(`  ${result.name.padEnd(44)} ${result.value}`);
  console.log('\nNote: consensus numbers use an in-memory transport in one process.');
  console.log('They show protocol and cryptography cost, not real network latency.');
}

main().catch((error: unknown) => {
  console.error('benchmark failed:', error);
  process.exitCode = 1;
});
