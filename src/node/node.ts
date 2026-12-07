/**
 * A QORVEX node: chain state + mempool + consensus + transport.
 *
 * The node is the piece that turns the parts into a live validator. It owns the
 * authoritative chain, feeds transactions from the mempool into proposals, validates
 * blocks proposed by others, and syncs missing blocks from peers.
 *
 * The transport is injected, so the exact same node code runs over an in-memory bus
 * (for fast, deterministic tests) and over encrypted TCP (for real local validators).
 * That is deliberate: consensus bugs are much easier to find when the network can be
 * replaced by something you can control.
 */

import { Chain } from '../chain/chain.ts';
import { blockFromJSON, blockToJSON, type Block, type CommitEntry } from '../block/block.ts';
import { ConsensusEngine, type ConsensusHost, type ConsensusMessage, type ConsensusTimeouts } from '../consensus/engine.ts';
import type { ValidatorSet } from '../consensus/validators.ts';
import type { Allocation, ChainParams } from '../state/ledger.ts';
import { txFromJSON, txToJSON, verifyTransaction, type Check, type Transaction } from '../tx/transaction.ts';
import { Mempool } from '../tx/mempool.ts';
import type { ParsedGenesis } from '../genesis.ts';
import type { ChainStore } from '../storage/store.ts';
import type { Wallet } from '../crypto/wallet.ts';
import type { Transport, WireMessage } from './wire.ts';
import { formatQvx } from '../core/amount.ts';

export type LogFn = (level: 'info' | 'warn' | 'error', message: string) => void;

export interface NodeOptions {
  parsed: ParsedGenesis;
  wallet: Wallet;
  transport: Transport;
  store?: ChainStore;
  /** Replay blocks.ndjson on startup. */
  restore?: boolean;
  timeouts?: Partial<ConsensusTimeouts>;
  log?: LogFn;
  /** Skip consensus entirely (read-only follower / explorer). */
  readOnly?: boolean;
}

export interface NodeStatus {
  chainId: string;
  height: number;
  headHash: string;
  stateRoot: string;
  totalSupply: string;
  totalSupplyQvx: string;
  validator: string;
  validatorSetSize: number;
  validatorSetHash: string;
  threshold: number;
  totalPower: number;
  step: string;
  round: number;
  isProposer: boolean;
  mempool: number;
  peers: number;
  transport: string;
}

const MAX_SYNC_BLOCKS = 200;

export class QorvexNode {
  readonly chain: Chain;
  readonly mempool = new Mempool();
  readonly engine: ConsensusEngine;
  readonly transport: Transport;
  private readonly store?: ChainStore;
  private readonly log: LogFn;
  private readonly seenTxIds = new Set<string>();
  private stopped = false;
  readonly validatorSet: ValidatorSet;
  readonly wallet: Wallet;

  constructor(private readonly options: NodeOptions) {
    this.validatorSet = options.parsed.validatorSet;
    this.wallet = options.wallet;
    this.transport = options.transport;
    this.store = options.store;
    this.log = options.log ?? (() => {});
    this.chain = new Chain(options.parsed.chainId, options.parsed.params, options.parsed.block, options.parsed.allocations);

    if (options.restore && this.store) this.restoreBlocks();

    this.engine = new ConsensusEngine({
      chainId: options.parsed.chainId,
      validatorSet: options.parsed.validatorSet,
      wallet: options.wallet,
      host: this.host(),
      ...(options.timeouts ? { timeouts: options.timeouts } : {}),
      maxClockDriftMs: options.parsed.params.maxClockDriftMs,
    });
  }

  private restoreBlocks(): void {
    const blocks = this.store?.readBlocks() ?? [];
    let restored = 0;
    for (const block of blocks) {
      if (block.header.height === 0) continue;
      if (block.header.height <= this.chain.height) {
        // Two nodes sharing one data directory (wrong for a real setup, easy to do by
        // accident) can write the same block twice. An identical duplicate is harmless,
        // but a DIFFERENT block at a height we already have is real corruption.
        const existing = this.chain.blockAt(block.header.height);
        if (existing && existing.hash === block.hash) continue;
        throw new Error(
          `stored chain has a conflicting block at height ${block.header.height}: ` +
            `${existing?.hash ?? 'none'} vs ${block.hash}`,
        );
      }
      const result = this.chain.append(block);
      if (!result.ok) {
        throw new Error(`stored chain is invalid at height ${block.header.height}: ${result.error}`);
      }
      restored += 1;
    }
    if (restored > 0) this.log('info', `restored ${restored} block(s) from disk, head is now ${this.chain.height}`);
  }

  private host(): ConsensusHost {
    return {
      height: () => this.chain.height,
      headHash: () => this.chain.head.hash,
      buildBlock: (height, round, timestamp, proposer) => {
        const txs = this.mempool.select(this.chain.ledger, this.chain.params.maxBlockTxs, proposer);
        return this.chain.buildCandidate({ round, timestamp, proposer, txs });
      },
      validateBlock: (block: Block) => this.chain.dryRun(block),
      commitBlock: (block: Block, commits: CommitEntry[]) => {
        const result = this.chain.append(block);
        if (!result.ok) return result;
        this.chain.attachCommits(block.hash, commits);
        this.store?.appendBlock(block);
        this.mempool.reconcile(this.chain.ledger);
        for (const tx of block.txs) this.seenTxIds.add(tx.id);
        this.log(
          'info',
          `block ${block.header.height} finalised with ${block.txs.length} tx(s), state ${block.header.stateRoot.slice(0, 12)}…`,
        );
        this.transport.broadcast({ t: 'status', chainId: this.chain.chainId, height: this.chain.height, hash: this.chain.head.hash });
        return { ok: true };
      },
      broadcast: (message: ConsensusMessage) => {
        this.transport.broadcast({ t: 'consensus', message });
      },
      onLog: (event) => this.log(event.level, event.message),
    };
  }

  async start(): Promise<void> {
    this.transport.onMessage((message, from) => this.handleMessage(message, from));
    this.transport.onPeerReady((peer) => {
      this.log('info', `peer ${peer.slice(0, 16)}… ready`);
      this.transport.send(peer, { t: 'status', chainId: this.chain.chainId, height: this.chain.height, hash: this.chain.head.hash });
    });
    await this.transport.start();
    if (!this.options.readOnly) {
      this.engine.start();
      this.log('info', `consensus started at height ${this.engine.currentHeight} (validator ${this.wallet.address.slice(0, 16)}…)`);
    }
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    this.engine.stop();
    await this.transport.stop();
  }

  /** Validate and queue a transaction, then gossip it. */
  submitTransaction(tx: Transaction): Check {
    const structural = verifyTransaction(tx);
    if (!structural.ok) return structural;
    if (this.seenTxIds.has(tx.id)) return { ok: false, error: 'this transaction is already known' };
    const result = this.mempool.add(tx, this.chain.ledger);
    if (!result.ok) return result;
    this.seenTxIds.add(tx.id);
    if (this.seenTxIds.size > 20_000) this.seenTxIds.clear();
    this.transport.broadcast({ t: 'tx', tx: txToJSON(tx) });
    this.log('info', `accepted transaction ${tx.id.slice(0, 12)}… into the mempool`);
    return { ok: true };
  }

  /** Next nonce for an address, as this node currently sees it. */
  nextNonce(address: string): number {
    return this.chain.ledger.getAccount(address).nonce;
  }

  balance(address: string): bigint {
    return this.chain.ledger.getAccount(address).balance;
  }

  status(): NodeStatus {
    return {
      chainId: this.chain.chainId,
      height: this.chain.height,
      headHash: this.chain.head.hash,
      stateRoot: this.chain.ledger.stateRoot(),
      totalSupply: this.chain.ledger.totalSupply.toString(),
      totalSupplyQvx: formatQvx(this.chain.ledger.totalSupply),
      validator: this.wallet.address,
      validatorSetSize: this.validatorSet.size,
      validatorSetHash: this.validatorSet.id,
      threshold: this.validatorSet.threshold,
      totalPower: this.validatorSet.totalPower,
      step: this.engine.currentStep,
      round: this.engine.currentRound,
      isProposer: this.engine.isProposer,
      mempool: this.mempool.size,
      peers: this.transport.peerCount(),
      transport: this.transport.describe(),
    };
  }

  private handleMessage(message: WireMessage, from: string): void {
    switch (message.t) {
      case 'consensus':
        this.engine.onMessage(message.message);
        return;
      case 'tx':
        this.handleGossipTx(message.tx, from);
        return;
      case 'status':
        if (message.chainId !== this.chain.chainId) {
          this.log('warn', `peer ${from.slice(0, 16)}… is on a different chain (${message.chainId})`);
          return;
        }
        if (message.height > this.chain.height) {
          this.transport.send(from, { t: 'sync-request', chainId: this.chain.chainId, fromHeight: this.chain.height + 1 });
        }
        return;
      case 'sync-request':
        this.sendBlocksTo(from, message.fromHeight);
        return;
      case 'block':
        this.handleSyncedBlock(message.block);
        return;
      case 'ping':
        this.transport.send(from, { t: 'pong', nonce: message.nonce });
        return;
      default:
        return;
    }
  }

  private handleGossipTx(payload: Parameters<typeof txFromJSON>[0], from: string): void {
    try {
      const tx = txFromJSON(payload);
      if (this.seenTxIds.has(tx.id)) return;
      const result = this.mempool.add(tx, this.chain.ledger);
      if (!result.ok) return;
      this.seenTxIds.add(tx.id);
      this.transport.broadcast({ t: 'tx', tx: txToJSON(tx) }, from);
    } catch (error) {
      this.log('warn', `ignored malformed transaction from ${from.slice(0, 16)}…: ${(error as Error).message}`);
    }
  }

  private sendBlocksTo(peer: string, fromHeight: number): void {
    const start = Math.max(1, fromHeight);
    const end = Math.min(this.chain.height, start + MAX_SYNC_BLOCKS - 1);
    for (let height = start; height <= end; height++) {
      const block = this.chain.blockAt(height);
      if (block) this.transport.send(peer, { t: 'block', block: blockToJSON(block) });
    }
  }

  private handleSyncedBlock(payload: unknown): void {
    try {
      const block = blockFromJSON(payload);
      if (block.header.height <= this.chain.height) return;
      if (block.header.height !== this.chain.height + 1) {
        // A gap: ask again from our current height.
        this.transport.broadcast({ t: 'sync-request', chainId: this.chain.chainId, fromHeight: this.chain.height + 1 });
        return;
      }
      const result = this.chain.append(block);
      if (!result.ok) {
        this.log('warn', `rejected synced block ${block.header.height}: ${result.error}`);
        return;
      }
      this.store?.appendBlock(block);
      this.mempool.reconcile(this.chain.ledger);
      this.log('info', `synced block ${block.header.height} (${block.txs.length} tx)`);
      this.engine.syncToChain();
    } catch (error) {
      this.log('warn', `could not process synced block: ${(error as Error).message}`);
    }
  }
}

