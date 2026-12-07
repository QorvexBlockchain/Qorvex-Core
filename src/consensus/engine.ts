/**
 * QORVEX consensus engine: BFT with instant finality (Tendermint/CometBFT-style).
 *
 * Why this design instead of Proof of Work:
 *  - No mining, no hardware arms race, no energy burn.
 *  - A block becomes FINAL in one round instead of "probabilistically final after six
 *    confirmations": once more than 2/3 of voting power has signed a block, no
 *    conflicting block can ever become final without punishing misbehaving validators.
 *  - Latency is two network trips (propose -> prevote -> precommit), not minutes.
 *
 * How a height is decided:
 *   1. The proposer for (height, round) broadcasts a block.
 *   2. Every validator independently checks it (signatures, balances, state root) and
 *      broadcasts a PREVOTE for the hash, or for "nil" if it is invalid/missing.
 *   3. On more than 2/3 prevotes for a hash, a validator locks on it and broadcasts a
 *      PRECOMMIT. Locking is what makes the protocol safe: a validator never votes for
 *      a different block in a later round for the same height unless it sees 2/3
 *      prevotes for that other block, which would require >1/3 of power to equivocate.
 *   4. On more than 2/3 precommits for a hash, the block is final and everyone moves
 *      to the next height with round 0.
 *   5. If a round stalls (no quorum before a timeout), validators move to the next
 *      round and a new proposer tries. That handles crashes and network partitions.
 *
 * Safety bound: with total power P, finality needs P*2/3+1. Two conflicting final
 * blocks would need two 2/3 majorities in the same round, i.e. >1/3 of power voting
 * twice. Liveness bound: the network must deliver messages within the round timeouts,
 * and more than 2/3 of power must be online.
 *
 * Deliberate prototype simplifications (documented, not hidden):
 *  - Fixed validator set from genesis; no on-chain staking, slashing or key rotation.
 *  - No vote-evidence collection for slashing (equivocations are only logged).
 *  - No message buffering for future heights/rounds: a message for another height is
 *    dropped. A lagging node re-syncs blocks from its peers instead.
 *  - Timeouts are fixed constants, not adaptive (real CometBFT doubles them each round).
 */

import type { Block, BlockJSON, CommitEntry, VoteType } from '../block/block.ts';
import { blockFromJSON, blockHash, blockToJSON, blockVoteDigest, proposalDigest } from '../block/block.ts';
import { fromHex, toHex } from '../core/bytes.ts';
import type { Check } from '../tx/transaction.ts';
import { ZERO_HASH } from '../core/hash.ts';
import type { ValidatorRecord, ValidatorSet } from './validators.ts';
import { getScheme } from '../crypto/signature.ts';
import type { Wallet } from '../crypto/wallet.ts';
import { signWithWallet } from '../crypto/wallet.ts';

export const NIL_HASH = ZERO_HASH;

export interface ConsensusTimeouts {
  proposeMs: number;
  prevoteMs: number;
  precommitMs: number;
}

export const DEFAULT_TIMEOUTS: ConsensusTimeouts = {
  proposeMs: 1_500,
  prevoteMs: 1_000,
  precommitMs: 1_000,
};

export type ConsensusMessage =
  | {
      kind: 'proposal';
      chainId: string;
      height: number;
      round: number;
      block: BlockJSON;
      /** Proposer's ML-DSA signature over the proposal digest. */
      signature: string;
    }
  | {
      kind: 'vote';
      chainId: string;
      height: number;
      round: number;
      voteType: VoteType;
      blockHash: string;
      validator: string;
      signature: string;
    };

export interface ConsensusHost {
  /** Height of the last committed block. */
  height(): number;
  headHash(): string;
  buildBlock(height: number, round: number, timestamp: number, proposer: string): Block | null;
  /** Full validation, including a dry-run of the state transition. */
  validateBlock(block: Block): Check;
  commitBlock(block: Block, commits: CommitEntry[]): Check;
  broadcast(message: ConsensusMessage): void;
  onBlockCommitted?(block: Block): void;
  onLog?(event: { level: 'info' | 'warn'; message: string; data?: Record<string, unknown> }): void;
}

export interface CommitRecord {
  height: number;
  round: number;
  hash: string;
  txs: number;
  /** Milliseconds from the block's timestamp to local finality. */
  finalityLatencyMs: number;
  at: number;
}

export type EngineStep = 'propose' | 'prevote' | 'precommit' | 'commit' | 'stopped';

export class ConsensusEngine {
  private height: number;
  private round = 0;
  private step: EngineStep = 'stopped';
  private proposal: { block: Block; hash: string } | null = null;
  private readonly prevotes = new Map<string, string>();
  private readonly precommits = new Map<string, string>();
  private lockedRound = -1;
  private lockedHash: string | null = null;
  private lockedBlock: Block | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private proposeAt = 0;
  readonly commitHistory: CommitRecord[] = [];
  readonly events: { at: number; height: number; round: number; step: EngineStep; detail: string }[] = [];

  constructor(
    private readonly options: {
      chainId: string;
      validatorSet: ValidatorSet;
      wallet: Wallet;
      host: ConsensusHost;
      timeouts?: Partial<ConsensusTimeouts>;
      maxClockDriftMs?: number;
      now?: () => number;
    },
  ) {
    this.height = options.host.height() + 1;
  }

  private get now(): number {
    return this.options.now ? this.options.now() : Date.now();
  }

  private get timeouts(): ConsensusTimeouts {
    return { ...DEFAULT_TIMEOUTS, ...(this.options.timeouts ?? {}) };
  }

  private get validatorSet(): ValidatorSet {
    return this.options.validatorSet;
  }

  get currentHeight(): number {
    return this.height;
  }

  get currentRound(): number {
    return this.round;
  }

  get currentStep(): EngineStep {
    return this.step;
  }

  get isProposer(): boolean {
    return this.validatorSet.proposerFor(this.height, this.round).address === this.options.wallet.address;
  }

  private log(level: 'info' | 'warn', message: string, data?: Record<string, unknown>): void {
    this.events.push({ at: this.now, height: this.height, round: this.round, step: this.step, detail: message });
    if (this.events.length > 500) this.events.shift();
    this.options.host.onLog?.({ level, message, data });
  }

  private setStep(step: EngineStep): void {
    this.step = step;
  }

  private schedule(fn: () => void, ms: number): void {
    this.clearTimer();
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.running) fn();
    }, Math.max(1, ms));
    // Do not keep a script alive just because a validator is idle.
    if (typeof (this.timer as { unref?: () => void }).unref === 'function') (this.timer as { unref: () => void }).unref();
  }

  private clearTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.height = this.options.host.height() + 1;
    this.beginRound(0);
  }

  stop(): void {
    this.running = false;
    this.clearTimer();
    this.step = 'stopped';
  }

  /**
   * Called when blocks arrived from peers (state sync) and the chain moved ahead of
   * this engine. Without this, a syncing node would keep voting for a height that is
   * already final.
   */
  syncToChain(): void {
    if (!this.running) return;
    const next = this.options.host.height() + 1;
    if (next <= this.height) return;
    this.height = next;
    this.lockedRound = -1;
    this.lockedHash = null;
    this.lockedBlock = null;
    this.log('info', `caught up with the chain, continuing at height ${this.height}`);
    this.beginRound(0);
  }

  private beginRound(round: number): void {
    this.round = round;
    this.proposal = null;
    this.prevotes.clear();
    this.precommits.clear();
    this.voteSignatures.clear();
    this.proposeAt = this.now;
    this.setStep('propose');
    this.schedule(() => this.onProposeTimeout(), this.timeouts.proposeMs);
    const proposer = this.validatorSet.proposerFor(this.height, round);
    if (proposer.address === this.options.wallet.address) {
      this.propose(proposer);
    } else {
      this.log('info', `waiting for proposer ${proposer.address.slice(0, 16)}…`, { height: this.height, round });
    }
    this.drainCurrent();
  }

  private propose(proposer: ValidatorRecord): void {
    // Re-propose the locked block when it still extends our head; otherwise build new.
    let block: Block | null = null;
    if (this.lockedHash && this.lockedBlock && this.lockedBlock.header.parentHash === this.options.host.headHash()) {
      block = this.lockedBlock;
    } else {
      block = this.options.host.buildBlock(this.height, this.round, this.now, proposer.address);
    }
    if (!block) {
      this.log('info', 'nothing to propose this round');
      return;
    }
    const hash = blockHash(block.header);
    const signature = toHex(signWithWallet(this.options.wallet, proposalDigest(this.options.chainId, this.height, this.round, hash)));
    const message: ConsensusMessage = {
      kind: 'proposal',
      chainId: this.options.chainId,
      height: this.height,
      round: this.round,
      block: blockToJSON(block),
      signature,
    };
    this.log('info', `proposing block ${hash.slice(0, 16)}… with ${block.txs.length} tx(s)`);
    this.handleProposal(message);
    this.options.host.broadcast(message);
  }

  private onProposeTimeout(): void {
    if (this.step !== 'propose') return;
    this.log('info', 'propose timeout: voting nil');
    this.prevote(NIL_HASH);
  }

  private onPrevoteTimeout(): void {
    if (this.step !== 'prevote') return;
    this.log('info', 'prevote timeout: moving to precommit');
    this.precommit(NIL_HASH);
  }

  private onPrecommitTimeout(): void {
    if (this.step !== 'precommit') return;
    this.log('warn', `round ${this.round} did not reach finality; starting round ${this.round + 1}`);
    this.beginRound(this.round + 1);
  }

  private prevote(hash: string): void {
    this.setStep('prevote');
    const signature = this.signVote('prevote', hash);
    this.prevotes.set(this.options.wallet.address, hash);
    this.voteSignatures.set(`${this.options.wallet.address}:prevote`, signature);
    this.options.host.broadcast({
      kind: 'vote',
      chainId: this.options.chainId,
      height: this.height,
      round: this.round,
      voteType: 'prevote',
      blockHash: hash,
      validator: this.options.wallet.address,
      signature,
    });
    this.schedule(() => this.onPrevoteTimeout(), this.timeouts.prevoteMs);
    this.checkPrevotes();
  }

  private precommit(hash: string): void {
    this.setStep('precommit');
    const signature = this.signVote('precommit', hash);
    this.precommits.set(this.options.wallet.address, hash);
    this.voteSignatures.set(`${this.options.wallet.address}:precommit`, signature);
    this.options.host.broadcast({
      kind: 'vote',
      chainId: this.options.chainId,
      height: this.height,
      round: this.round,
      voteType: 'precommit',
      blockHash: hash,
      validator: this.options.wallet.address,
      signature,
    });
    this.schedule(() => this.onPrecommitTimeout(), this.timeouts.precommitMs);
    this.checkPrecommits();
  }

  private signVote(voteType: VoteType, hash: string): string {
    return toHex(
      signWithWallet(
        this.options.wallet,
        blockVoteDigest(this.options.chainId, this.height, this.round, voteType, hash),
      ),
    );
  }

  /**
   * Entry point for every inbound message, including our own. Never throws.
   *
   * Messages for a future height or round are BUFFERED instead of dropped. Dropping
   * them is what makes naive BFT implementations deadlock: each node advances on its
   * own timer, so after a few rounds every node is listening to a different round and
   * no quorum can ever form. Buffering keeps the votes and proposals that the current
   * round needs, and `maybeSkipAhead` moves us to a later round when a supermajority
   * of validators is already there.
   */
  onMessage(raw: unknown): void {
    try {
      if (!this.running) return;
      const message = raw as ConsensusMessage;
      if (!message || typeof message !== 'object') return;
      if (message.chainId !== this.options.chainId) return;
      if (!Number.isInteger(message.height) || !Number.isInteger(message.round)) return;
      if (message.height < this.height) return; // already final, ignore
      if (message.height > this.height || message.round > this.round) {
        this.bufferMessage(message);
        this.maybeSkipAhead();
        return;
      }
      if (message.round < this.round) return;
      if (message.kind === 'proposal') this.handleProposal(message);
      else if (message.kind === 'vote') this.handleVote(message);
    } catch (error) {
      this.log('warn', `ignored malformed consensus message: ${(error as Error).message}`);
    }
  }

  private bufferMessage(message: ConsensusMessage): void {
    const key = `${message.height}:${message.round}`;
    const entries = this.buffered.get(key) ?? [];
    entries.push(message);
    this.buffered.set(key, entries);
    this.bufferedCount += 1;
    if (this.bufferedCount <= 4_000) return;
    // Bound memory: drop the oldest rounds we are not currently in.
    for (const [oldKey, oldEntries] of this.buffered) {
      if (oldKey === key) continue;
      if (oldKey === `${this.height}:${this.round}`) continue;
      this.buffered.delete(oldKey);
      this.bufferedCount -= oldEntries.length;
      if (this.bufferedCount <= 3_000) break;
    }
  }

  /** Replay buffered messages for the round we are currently in. */
  private drainCurrent(): void {
    if (this.draining) return;
    this.draining = true;
    try {
      let processed = 0;
      while (processed < 500) {
        const key = `${this.height}:${this.round}`;
        const entries = this.buffered.get(key);
        if (!entries || entries.length === 0) break;
        const message = entries.shift() as ConsensusMessage;
        this.bufferedCount -= 1;
        if (entries.length === 0) this.buffered.delete(key);
        if (message.height !== this.height || message.round !== this.round) continue;
        processed += 1;
        if (message.kind === 'proposal') this.handleProposal(message);
        else if (message.kind === 'vote') this.handleVote(message);
      }
    } finally {
      this.draining = false;
    }
  }

  /**
   * Safe round skip: if a supermajority has already voted in a later round at this
   * height, joining that round loses nothing and prevents permanent drift.
   */
  private maybeSkipAhead(): void {
    if (this.draining) return;
    let target: number | null = null;
    for (const [key, entries] of this.buffered) {
      const separator = key.indexOf(':');
      const height = Number(key.slice(0, separator));
      const round = Number(key.slice(separator + 1));
      if (height !== this.height || round <= this.round) continue;
      const powers = new Map<string, number>();
      for (const entry of entries) {
        if (entry.kind !== 'vote') continue;
        powers.set(entry.blockHash, (powers.get(entry.blockHash) ?? 0) + this.validatorSet.powerOf(entry.validator));
      }
      for (const power of powers.values()) {
        if (power >= this.validatorSet.threshold) {
          if (target === null || round < target) target = round;
          break;
        }
      }
    }
    if (target !== null) {
      this.log('info', `a supermajority is already in round ${target}; joining`);
      this.beginRound(target);
    }
  }

  private handleProposal(message: Extract<ConsensusMessage, { kind: 'proposal' }>): void {
    try {
      if (this.proposal) return;
      if (this.step !== 'propose' && this.step !== 'prevote') return;
      const expected = this.validatorSet.proposerFor(this.height, this.round);
      if (!this.validatorSet.has(expected.address)) return;

      const block = blockFromJSON(message.block);
      if (block.header.proposer !== expected.address) {
        this.log('warn', 'proposal is not from the expected proposer');
        return;
      }
      if (block.header.height !== this.height) {
        this.log('warn', `proposal height ${block.header.height} is not ${this.height}`);
        return;
      }
      if (block.header.parentHash !== this.options.host.headHash()) {
        this.log('warn', 'proposal does not extend our head block');
        return;
      }
      const drift = Math.abs(this.now - block.header.timestamp);
      if (drift > (this.options.maxClockDriftMs ?? 30_000)) {
        this.log('warn', `proposal timestamp is ${drift}ms away from our clock`);
        return;
      }

      const scheme = getScheme(expected.scheme);
      const signature = fromHex(message.signature);
      const digest = proposalDigest(this.options.chainId, this.height, this.round, block.hash);
      if (!scheme.verify(signature, digest, fromHex(expected.publicKey))) {
        this.log('warn', 'proposal signature is invalid');
        return;
      }

      const validation = this.options.host.validateBlock(block);
      if (!validation.ok) {
        this.log('warn', `rejected proposed block: ${validation.error}`);
        this.prevote(NIL_HASH);
        return;
      }

      this.proposal = { block, hash: block.hash };
      if (this.step === 'propose') {
        if (this.lockedHash && this.lockedHash !== block.hash) {
          // SAFETY RULE: a validator must never prevote a block different from the one it
          // is locked on. Voting nil is the conservative, always-safe choice here.
          this.log('info', 'locked on a different block; prevoting nil this round');
          this.prevote(NIL_HASH);
        } else {
          this.prevote(block.hash);
        }
      }
    } catch (error) {
      this.log('warn', `could not process proposal: ${(error as Error).message}`);
    }
  }

  private handleVote(message: Extract<ConsensusMessage, { kind: 'vote' }>): void {
    if (message.voteType !== 'prevote' && message.voteType !== 'precommit') return;
    if (!this.validatorSet.has(message.validator)) return;
    const target = message.voteType === 'prevote' ? this.prevotes : this.precommits;
    if (target.has(message.validator)) return; // one vote per validator per round
    if (typeof message.blockHash !== 'string' || !/^[0-9a-f]{64}$/.test(message.blockHash)) return;

    const validator = this.validatorSet.get(message.validator);
    const scheme = getScheme(validator.scheme);
    const digest = blockVoteDigest(this.options.chainId, this.height, this.round, message.voteType, message.blockHash);
    if (!scheme.verify(fromHex(message.signature), digest, fromHex(validator.publicKey))) {
      this.log('warn', `invalid ${message.voteType} signature from ${message.validator.slice(0, 16)}…`);
      return;
    }

    target.set(message.validator, message.blockHash);
    this.voteSignatures.set(`${message.validator}:${message.voteType}`, message.signature);
    if (message.voteType === 'prevote') this.checkPrevotes();
    else this.checkPrecommits();
  }

  private tally(votes: Map<string, string>): Map<string, number> {
    const powers = new Map<string, number>();
    for (const [validator, hash] of votes) {
      powers.set(hash, (powers.get(hash) ?? 0) + this.validatorSet.powerOf(validator));
    }
    return powers;
  }

  private strongQuorum(power: number): boolean {
    // Strictly more than 2/3 of total power.
    return power >= this.validatorSet.threshold;
  }

  private checkPrevotes(): void {
    if (this.step !== 'prevote' && this.step !== 'propose') return;
    const powers = this.tally(this.prevotes);
    const nilPower = powers.get(NIL_HASH) ?? 0;
    for (const [hash, power] of powers) {
      if (hash === NIL_HASH) continue;
      if (!this.strongQuorum(power)) continue;
      if (!this.proposal || this.proposal.hash !== hash) return; // we no longer hold the block
      if (this.lockedRound < this.round) {
        this.lockedRound = this.round;
        this.lockedHash = hash;
        this.lockedBlock = this.proposal.block;
        this.log('info', `locked on ${hash.slice(0, 16)}… in round ${this.round}`);
      }
      this.precommit(hash);
      return;
    }
    if (this.strongQuorum(nilPower) && this.step === 'prevote') {
      this.log('info', 'a supermajority prevoted nil; precommitting nil');
      this.precommit(NIL_HASH);
    }
  }

  private checkPrecommits(): void {
    const powers = this.tally(this.precommits);
    for (const [hash, power] of powers) {
      if (hash === NIL_HASH || !this.strongQuorum(power)) continue;
      if (!this.proposal || this.proposal.hash !== hash) return;
      this.commit(this.proposal.block);
      return;
    }
  }

  private commit(block: Block): void {
    if (this.step === 'commit') return;
    this.setStep('commit');
    this.clearTimer();

    const commits: CommitEntry[] = [];
    for (const [validator, hash] of this.precommits) {
      if (hash !== block.hash) continue;
      const record = this.validatorSet.get(validator);
      const signature = this.voteSignatures.get(`${validator}:precommit`);
      if (!signature) continue;
      commits.push({
        validator,
        scheme: record.scheme,
        height: this.height,
        round: this.round,
        blockHash: hash,
        signature,
      });
    }

    const result = this.options.host.commitBlock(block, commits);
    if (!result.ok) {
      this.log('warn', `failed to commit block: ${result.error}`);
      this.beginRound(this.round + 1);
      return;
    }

    const latency = Math.max(0, this.now - block.header.timestamp);
    this.commitHistory.push({ height: this.height, round: this.round, hash: block.hash, txs: block.txs.length, finalityLatencyMs: latency, at: this.now });
    this.log('info', `FINALISED height ${this.height} (${block.txs.length} tx) in round ${this.round}, ${latency}ms`);
    this.options.host.onBlockCommitted?.(block);

    this.height += 1;
    this.lockedRound = -1;
    this.lockedHash = null;
    this.lockedBlock = null;
    this.voteSignatures.clear();

    // Drop everything for heights at or below the one we just finalised.
    for (const [key, entries] of this.buffered) {
      const height = Number(key.slice(0, key.indexOf(':')));
      if (height < this.height) {
        this.buffered.delete(key);
        this.bufferedCount -= entries.length;
      }
    }

    this.beginRound(0);
  }

  /** Signatures of votes we have accepted, kept so committed blocks carry evidence. */
  private readonly voteSignatures = new Map<string, string>();

  /** Messages for future heights/rounds, replayed when the engine reaches them. */
  private readonly buffered = new Map<string, ConsensusMessage[]>();
  private bufferedCount = 0;
  private draining = false;

  /** Aggregate statistics for the status command and the benchmark harness. */
  stats(): { heights: number; rounds: number; avgFinalityMs: number; maxFinalityMs: number } {
    const history = this.commitHistory;
    const rounds = history.reduce((sum, entry) => sum + entry.round + 1, 0);
    const total = history.reduce((sum, entry) => sum + entry.finalityLatencyMs, 0);
    const max = history.reduce((best, entry) => Math.max(best, entry.finalityLatencyMs), 0);
    return {
      heights: history.length,
      rounds,
      avgFinalityMs: history.length === 0 ? 0 : Math.round(total / history.length),
      maxFinalityMs: max,
    };
  }
}
