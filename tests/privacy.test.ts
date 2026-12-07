import { describe, expect, test } from 'bun:test';
import {
  GROUP_ORDER,
  PRIVACY_STATUS,
  addCommitments,
  checkBalance,
  commit,
  commitmentToHex,
  createNote,
  isIdentity,
  openNote,
  randomScalar,
  subtractCommitments,
  verifyOpening,
} from '../src/privacy/commitment.ts';

describe('Pedersen commitments (ristretto255)', () => {
  test('a commitment opens with the right amount and blinding only', () => {
    const amount = 1_234_567n;
    const blinding = randomScalar();
    const commitment = commit(amount, blinding);
    expect(commitment).toHaveLength(32);
    expect(verifyOpening(commitment, amount, blinding)).toBe(true);
    expect(verifyOpening(commitment, amount + 1n, blinding)).toBe(false);
    expect(verifyOpening(commitment, amount, randomScalar())).toBe(false);
  });

  test('commitments are hiding: same amount, different blinding, different bytes', () => {
    const first = commit(42n, randomScalar());
    const second = commit(42n, randomScalar());
    expect(commitmentToHex(first)).not.toBe(commitmentToHex(second));
  });

  test('commitments are additively homomorphic', () => {
    const r1 = randomScalar();
    const r2 = randomScalar();
    const sum = addCommitments(commit(10n, r1), commit(32n, r2));
    expect(verifyOpening(sum, 42n, (r1 + r2) % GROUP_ORDER)).toBe(true);
    expect(isIdentity(subtractCommitments(commit(7n, r1), commit(7n, r1)))).toBe(true);
  });

  test('a balanced set of inputs and outputs checks out, an unbalanced one does not', () => {
    const rIn = randomScalar();
    const rOut = randomScalar();
    const excess = (rIn - rOut + GROUP_ORDER) % GROUP_ORDER;
    const inputs = [commit(50n, rIn)];
    const outputs = [commit(50n, rOut)];
    expect(checkBalance(inputs, outputs, excess)).toBe(true);
    expect(checkBalance(inputs, outputs, randomScalar())).toBe(false);
    // Creating money out of thin air must not balance.
    expect(checkBalance(inputs, [commit(51n, rOut)], excess)).toBe(false);
  });

  test('amounts must be non-negative 64-bit integers', () => {
    expect(() => commit(-1n, 1n)).toThrow(/negative/);
    expect(() => commit(1n << 64n, 1n)).toThrow(/64 bits/);
  });

  test('notes round trip and are marked as not yet private', () => {
    const note = createNote(9_000_000n);
    expect(openNote(note)).toBe(true);
    expect(note.commitment).toHaveLength(64);
    expect(PRIVACY_STATUS.claim).toMatch(/PUBLIC/);
    expect(PRIVACY_STATUS.missing).toContain('range proofs');
  });
});
