/**
 * Mempool: the waiting room for transactions that are signed but not yet in a block.
 *
 * Rules:
 *  - one transaction per (sender, nonce);
 *  - a transaction must be valid against current state to enter;
 *  - higher fees are preferred;
 *  - per-sender nonces are applied in order, so a sender cannot jump the queue by
 *    raising the fee on a later nonce.
 *
 * NOTHING here is consensus: two nodes may hold different mempools and still agree on
 * the chain. This class is therefore free to make policy choices.
 */

import type { Ledger } from '../state/ledger.ts';
import { verifyTransaction, type Check, type Transaction } from '../tx/transaction.ts';
import { formatQvx } from '../core/amount.ts';

export interface MempoolEntry {
  tx: Transaction;
  receivedAt: number;
}

export class Mempool {
  private readonly entries = new Map<string, MempoolEntry>();

  constructor(
    readonly maxSize = 5_000,
    readonly maxAgeMs = 30 * 60_000,
  ) {}

  private key(tx: Transaction): string {
    return `${tx.from}:${tx.nonce}`;
  }

  get size(): number {
    return this.entries.size;
  }

  add(tx: Transaction, ledger: Ledger, now = Date.now()): Check {
    const structural = verifyTransaction(tx);
    if (!structural.ok) return structural;
    const key = this.key(tx);
    const existing = this.entries.get(key);
    if (existing) {
      if (existing.tx.id === tx.id) return { ok: true };
      // Same sender and nonce: the higher fee wins, but only if it really is a new
      // signed transaction (its signature was already verified above).
      if (tx.fee <= existing.tx.fee) return { ok: false, error: 'a transaction with this nonce and a higher fee is already queued' };
      this.entries.set(key, { tx, receivedAt: now });
      return { ok: true };
    }
    if (this.entries.size >= this.maxSize) return { ok: false, error: 'mempool is full' };
    const state = ledger.validate(tx, 1);
    if (!state.ok) return state;
    this.entries.set(key, { tx, receivedAt: now });
    return { ok: true };
  }

  /** Drop everything a freshly committed block contains, plus anything now stale. */
  reconcile(ledger: Ledger, now = Date.now()): void {
    for (const [key, entry] of this.entries) {
      const account = ledger.getAccount(entry.tx.from);
      if (entry.tx.nonce < account.nonce) this.entries.delete(key);
      else if (now - entry.receivedAt > this.maxAgeMs) this.entries.delete(key);
    }
  }

  remove(tx: Transaction): void {
    this.entries.delete(this.key(tx));
  }

  has(tx: Transaction): boolean {
    return this.entries.has(this.key(tx));
  }

  clear(): void {
    this.entries.clear();
  }

  /**
   * Choose transactions for the next block: highest fee first, but each sender's
   * nonces in ascending order, and only what the sender can actually afford given the
   * transactions already picked. Repeat sweeps until no further progress is possible.
   */
  select(ledger: Ledger, limit: number, proposer: string): Transaction[] {
    const candidates = [...this.entries.values()].map((e) => e.tx).sort((a, b) => (b.fee > a.fee ? 1 : b.fee < a.fee ? -1 : a.nonce - b.nonce));
    const trial = ledger.clone();
    const chosen: Transaction[] = [];
    const chosenKeys = new Set<string>();
    let progressed = true;
    while (progressed && chosen.length < limit) {
      progressed = false;
      for (const tx of candidates) {
        if (chosen.length >= limit) break;
        const key = this.key(tx);
        if (chosenKeys.has(key)) continue;
        const check = trial.validate(tx, 1);
        if (!check.ok) continue;
        trial.applyTransaction(tx, proposer);
        chosen.push(tx);
        chosenKeys.add(key);
        progressed = true;
      }
    }
    return chosen;
  }

  list(): MempoolEntry[] {
    return [...this.entries.values()].sort((a, b) => (b.tx.fee > a.tx.fee ? 1 : b.tx.fee < a.tx.fee ? -1 : b.receivedAt - a.receivedAt));
  }

  describe(): string[] {
    return this.list().map((entry) => {
      const tx = entry.tx;
      return `${tx.id.slice(0, 12)}… ${formatQvx(tx.amount)} QVX  nonce=${tx.nonce}  fee=${formatQvx(tx.fee)}`;
    });
  }
}
