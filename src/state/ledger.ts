/**
 * Ledger state and state transitions.
 *
 * The ledger maps address -> { balance, nonce }. Applying a block means:
 *   1. check every transaction structurally (signature, amounts, nonce, balance);
 *   2. debit sender, credit recipient, pay the fee to the block proposer;
 *   3. recompute the state root and require it to equal the header's state root.
 *
 * Applying a block is atomic: if any transaction fails, the whole block is rejected
 * and the ledger is restored to exactly the state it had before. This matters: in
 * consensus, a proposer must never be able to half-apply a block.
 *
 * LIMITATION: the account map is a plain hash map, not a Merkle-Patricia trie. The
 * state root is a Merkle root over sorted account leaves. It is a correct commitment
 * to the whole state, but it cannot be updated incrementally, so a bigger chain will
 * need a proper authenticated data structure. See docs/ROADMAP.md.
 */

import { ByteWriter } from '../core/bytes.ts';
import { MAX_AMOUNT, formatQvx } from '../core/amount.ts';
import { taggedHash } from '../core/hash.ts';
import { merkleRoot } from '../block/merkle.ts';
import type { Block } from '../block/block.ts';
import { MIN_FEE, verifyTransaction, type Check, type Transaction } from '../tx/transaction.ts';

export interface Account {
  balance: bigint;
  nonce: number;
}

export interface ChainParams {
  /** Base units. */
  minFee: bigint;
  maxBlockTxs: number;
  /** Base units minted to the proposer on every block. 0 keeps the supply fixed. */
  blockReward: bigint;
  targetBlockTimeMs: number;
  /** How far a block timestamp may drift ahead of a validator's clock. */
  maxClockDriftMs: number;
}

export const DEFAULT_PARAMS: ChainParams = {
  minFee: MIN_FEE,
  maxBlockTxs: 1_000,
  blockReward: 0n,
  targetBlockTimeMs: 1_000,
  maxClockDriftMs: 30_000,
};

export function accountLeaf(address: string, account: Account): string {
  return Buffer.from(
    taggedHash(
      'qorvex/account/v1',
      new ByteWriter().str(address).u64(account.balance).u32(account.nonce).finish(),
    ),
  ).toString('hex');
}

export interface Allocation {
  address: string;
  amount: bigint;
}

export class Ledger {
  readonly accounts = new Map<string, Account>();
  totalSupply = 0n;

  constructor(
    readonly chainId: string,
    readonly params: ChainParams = DEFAULT_PARAMS,
  ) {}

  static fromAllocations(chainId: string, allocations: Allocation[], params: ChainParams = DEFAULT_PARAMS): Ledger {
    const ledger = new Ledger(chainId, params);
    for (const allocation of allocations) {
      if (allocation.amount < 0n) throw new Error('genesis allocation cannot be negative');
      ledger.credit(allocation.address, allocation.amount);
    }
    return ledger;
  }

  getAccount(address: string): Account {
    return this.accounts.get(address) ?? { balance: 0n, nonce: 0 };
  }

  /** Create or extend an account. Used by genesis only; blocks must go through applyBlock. */
  credit(address: string, amount: bigint): void {
    if (amount < 0n) throw new Error('cannot credit a negative amount');
    if (amount === 0n) {
      if (!this.accounts.has(address)) this.accounts.set(address, { balance: 0n, nonce: 0 });
      return;
    }
    const account = this.getAccount(address);
    const next = { balance: account.balance + amount, nonce: account.nonce };
    if (next.balance > MAX_AMOUNT) throw new Error('account balance would exceed the u64 range');
    this.accounts.set(address, next);
    this.totalSupply += amount;
  }

  /** Deterministic commitment to every account. Sorted so map insertion order cannot matter. */
  stateRoot(): string {
    const addresses = [...this.accounts.keys()].sort();
    return merkleRoot(addresses.map((address) => accountLeaf(address, this.getAccount(address))));
  }

  clone(): Ledger {
    const copy = new Ledger(this.chainId, this.params);
    for (const [address, account] of this.accounts) copy.accounts.set(address, { ...account });
    copy.totalSupply = this.totalSupply;
    return copy;
  }

  /** Full state-dependent validation. Structural/signature checks happen first. */
  validate(tx: Transaction, height: number): Check {
    const structural = verifyTransaction(tx);
    if (!structural.ok) return structural;
    if (tx.chainId !== this.chainId) {
      return { ok: false, error: `transaction is for chain "${tx.chainId}" but this chain is "${this.chainId}"` };
    }
    if (tx.fee < this.params.minFee) {
      return { ok: false, error: `fee ${formatQvx(tx.fee)} QVX is below the minimum ${formatQvx(this.params.minFee)} QVX` };
    }
    const account = this.getAccount(tx.from);
    if (tx.nonce < account.nonce) {
      return { ok: false, error: `nonce ${tx.nonce} was already used (account nonce is ${account.nonce})` };
    }
    if (tx.nonce > account.nonce) {
      return { ok: false, error: `nonce ${tx.nonce} is in the future (account nonce is ${account.nonce})` };
    }
    const cost = tx.amount + tx.fee;
    if (account.balance < cost) {
      return {
        ok: false,
        error: `insufficient funds: balance ${formatQvx(account.balance)} QVX, need ${formatQvx(cost)} QVX including the fee`,
      };
    }
    if (height > 0 && tx.nonce > 0xffffffff) return { ok: false, error: 'nonce overflow' };
    return { ok: true };
  }

  /**
   * State-only checks: everything except the signature and id.
   *
   * Signatures are expensive (about 2 ms each for ML-DSA-65) and `verifyBlock` has
   * already checked every one of them before a block reaches the ledger. Re-checking
   * here would double block application time for no security gain, so block application
   * uses this lighter path. Direct transaction submission still goes through
   * `validate`, which does the full cryptographic check.
   */
  private validateStateOnly(tx: Transaction, height: number): Check {
    if (tx.chainId !== this.chainId) return { ok: false, error: 'transaction belongs to a different chain' };
    if (tx.fee < this.params.minFee) return { ok: false, error: 'fee below the minimum' };
    const account = this.getAccount(tx.from);
    if (tx.nonce !== account.nonce) return { ok: false, error: `nonce ${tx.nonce} does not match account nonce ${account.nonce}` };
    const cost = tx.amount + tx.fee;
    if (account.balance < cost) return { ok: false, error: 'insufficient funds' };
    if (height > 0 && tx.nonce > 0xffffffff) return { ok: false, error: 'nonce overflow' };
    return { ok: true };
  }

  /** Apply one already-validated transaction and credit the fee to the proposer. */
  applyTransaction(tx: Transaction, proposer: string): void {
    const sender = this.getAccount(tx.from);
    const nextSender: Account = { balance: sender.balance - tx.amount - tx.fee, nonce: sender.nonce + 1 };
    this.accounts.set(tx.from, nextSender);

    const recipient = this.getAccount(tx.to);
    const nextRecipient: Account = { balance: recipient.balance + tx.amount, nonce: recipient.nonce };
    if (nextRecipient.balance > MAX_AMOUNT) throw new Error('recipient balance would exceed the u64 range');
    this.accounts.set(tx.to, nextRecipient);

    if (tx.fee > 0n) {
      const feeAccount = this.getAccount(proposer);
      this.accounts.set(proposer, { balance: feeAccount.balance + tx.fee, nonce: feeAccount.nonce });
    }
  }

  /**
   * Apply a whole block. The ledger is restored on any failure, so a rejected block
   * leaves no trace. Returns the applied ledger as a new object when `dryRun` is used
   * (needed to build a block without touching the live chain).
   */
  applyBlock(block: Block, options: { verifiedTransactions?: boolean } = {}): Check {
    if (block.header.chainId !== this.chainId) return { ok: false, error: 'block belongs to a different chain' };
    if (block.txs.length > this.params.maxBlockTxs) {
      return { ok: false, error: `block has ${block.txs.length} transactions, limit is ${this.params.maxBlockTxs}` };
    }
    if (block.txs.length > 0) {
      const proposer = this.getAccount(block.header.proposer);
      if (proposer.balance === 0n && proposer.nonce === 0 && !this.accounts.has(block.header.proposer)) {
        // Proposers are allowed to be new accounts; nothing to check here.
      }
    }

    const snapshot = this.clone();
    try {
      for (const tx of block.txs) {
        // Default is the SAFE path: verify every signature. Callers that already ran
        // verifyBlock may pass verifiedTransactions to avoid paying for it twice.
        const result = options.verifiedTransactions
          ? this.validateStateOnly(tx, block.header.height)
          : this.validate(tx, block.header.height);
        if (!result.ok) {
          this.restore(snapshot);
          return { ok: false, error: `transaction ${tx.id} rejected: ${result.error}` };
        }
        this.applyTransaction(tx, block.header.proposer);
      }
      if (this.params.blockReward > 0n) {
        // Block rewards are minted. Documented in docs/CONSENSUS.md: with a non-zero
        // reward the supply grows and the genesis allocations are no longer the cap.
        const proposer = this.getAccount(block.header.proposer);
        this.accounts.set(block.header.proposer, { balance: proposer.balance + this.params.blockReward, nonce: proposer.nonce });
        this.totalSupply += this.params.blockReward;
      }
    } catch (error) {
      this.restore(snapshot);
      return { ok: false, error: `block could not be applied: ${(error as Error).message}` };
    }

    const root = this.stateRoot();
    if (root !== block.header.stateRoot) {
      this.restore(snapshot);
      return { ok: false, error: `state root mismatch: block says ${block.header.stateRoot}, we computed ${root}` };
    }
    return { ok: true };
  }

  private restore(snapshot: Ledger): void {
    this.accounts.clear();
    for (const [address, account] of snapshot.accounts) this.accounts.set(address, account);
    this.totalSupply = snapshot.totalSupply;
  }

  /** All non-empty accounts, sorted by address. Used by the explorer. */
  listAccounts(): { address: string; balance: bigint; nonce: number }[] {
    return [...this.accounts.entries()]
      .map(([address, account]) => ({ address, ...account }))
      .sort((a, b) => a.address.localeCompare(b.address));
  }
}
