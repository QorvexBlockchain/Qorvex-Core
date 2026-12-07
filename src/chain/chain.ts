/**
 * Chain: the ordered list of blocks plus the ledger state they produce.
 *
 * This is the object a node, the CLI and the tests all share. It answers three
 * questions: what is the head block, what does the ledger look like, and would this
 * new block be valid?
 */

import type { Block, CommitEntry } from '../block/block.ts';
import { blockHash, verifyBlock } from '../block/block.ts';
import { taggedHash } from '../core/hash.ts';
import { toHex } from '../core/bytes.ts';
import { Ledger, type Allocation, type ChainParams } from '../state/ledger.ts';
import { createBlock } from '../block/block.ts';
import type { Check, Transaction } from '../tx/transaction.ts';

export interface ChainInit {
  chainId: string;
  params: ChainParams;
  allocations: Allocation[];
  genesisTimestamp: number;
}

/** Build height 0. It contains no transactions; it only fixes the chain id and the initial balances. */
export function createGenesisBlock(init: ChainInit): Block {
  const ledger = Ledger.fromAllocations(init.chainId, init.allocations, init.params);
  return createBlock({
    chainId: init.chainId,
    height: 0,
    round: 0,
    parentHash: '00'.repeat(32),
    stateRoot: ledger.stateRoot(),
    timestamp: init.genesisTimestamp,
    proposer: '',
    txs: [],
  });
}

export class Chain {
  readonly blocks: Block[] = [];
  ledger: Ledger;

  constructor(
    readonly chainId: string,
    readonly params: ChainParams,
    readonly genesis: Block,
    allocations: Allocation[],
  ) {
    this.ledger = Ledger.fromAllocations(chainId, allocations, params);
    if (this.ledger.stateRoot() !== genesis.header.stateRoot) {
      throw new Error('genesis block state root does not match the genesis allocations');
    }
    this.blocks.push(genesis);
  }

  get height(): number {
    return this.blocks.length - 1;
  }

  get head(): Block {
    return this.blocks[this.blocks.length - 1] as Block;
  }

  blockAt(height: number): Block | undefined {
    return this.blocks[height];
  }

  findTransaction(id: string): { block: Block; tx: Transaction; index: number } | undefined {
    for (const block of this.blocks) {
      const index = block.txs.findIndex((tx) => tx.id === id);
      if (index >= 0) return { block, tx: block.txs[index] as Transaction, index };
    }
    return undefined;
  }

  /** Would this block be accepted right now? Does not modify the chain. */
  dryRun(block: Block): Check {
    const structural = verifyBlock(block);
    if (!structural.ok) return structural;
    if (block.header.height !== this.height + 1) {
      return { ok: false, error: `block height ${block.header.height} does not follow our head ${this.height}` };
    }
    if (block.header.parentHash !== this.head.hash) return { ok: false, error: 'block does not extend our head block' };
    if (block.header.chainId !== this.chainId) return { ok: false, error: 'block belongs to a different chain' };
    // verifyBlock (above) already verified every transaction signature and id.
    return this.ledger.clone().applyBlock(block, { verifiedTransactions: true });
  }

  /** Append a validated block. Returns an error instead of throwing on invalid input. */
  append(block: Block): Check {
    const result = this.dryRun(block);
    if (!result.ok) return result;
    this.ledger.applyBlock(block);
    this.blocks.push(block);
    return { ok: true };
  }

  /**
   * Build a candidate block from a transaction list. Invalid or unaffordable
   * transactions are dropped rather than failing the whole block, exactly like a real
   * proposer would. Returns null when there is nothing worth proposing.
   */
  buildCandidate(params: {
    round: number;
    timestamp: number;
    proposer: string;
    txs: Transaction[];
  }): Block | null {
    const height = this.height + 1;
    const temp = this.ledger.clone();
    const accepted: Transaction[] = [];
    const seen = new Set<string>();
    for (const tx of params.txs) {
      if (accepted.length >= this.params.maxBlockTxs) break;
      const key = `${tx.from}:${tx.nonce}`;
      if (seen.has(key)) continue;
      // `validate` already runs the full structural + signature check, so it is not
      // repeated here: verifying an ML-DSA signature twice per transaction would double
      // block production cost for nothing.
      const check = temp.validate(tx, height);
      if (!check.ok) continue;
      temp.applyTransaction(tx, params.proposer);
      seen.add(key);
      accepted.push(tx);
    }
    if (this.params.blockReward > 0n) {
      const proposerAccount = temp.getAccount(params.proposer);
      temp.accounts.set(params.proposer, {
        balance: proposerAccount.balance + this.params.blockReward,
        nonce: proposerAccount.nonce,
      });
      temp.totalSupply += this.params.blockReward;
    }
    if (accepted.length === 0) return null;
    return createBlock({
      chainId: this.chainId,
      height,
      round: params.round,
      parentHash: this.head.hash,
      stateRoot: temp.stateRoot(),
      timestamp: params.timestamp,
      proposer: params.proposer,
      txs: accepted,
    });
  }

  /** Attach finality evidence to the stored copy of a block. */
  attachCommits(hash: string, commits: CommitEntry[]): void {
    const block = this.blocks.find((b) => b.hash === hash);
    if (block) block.commits = commits;
  }

  summary(): { chainId: string; height: number; headHash: string; stateRoot: string; totalSupply: string; validatorSetHash?: string } {
    return {
      chainId: this.chainId,
      height: this.height,
      headHash: this.head.hash,
      stateRoot: this.ledger.stateRoot(),
      totalSupply: this.ledger.totalSupply.toString(),
    };
  }
}

/** A short, human-friendly fingerprint of a chain: used in logs and the explorer. */
export function chainFingerprint(chainId: string, genesisHash: string): string {
  return toHex(taggedHash('qorvex/fingerprint/v1', new TextEncoder().encode(chainId), Uint8Array.from(Buffer.from(genesisHash, 'hex')))).slice(0, 16);
}

export function blockHashOf(block: Block): string {
  return blockHash(block.header);
}
