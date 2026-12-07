import { describe, expect, test } from 'bun:test';
import { EMPTY_MERKLE_ROOT, merkleProof, merkleRoot, verifyMerkleProof } from '../src/block/merkle.ts';
import { toHex } from '../src/core/bytes.ts';
import { taggedHash } from '../src/core/hash.ts';

const leaf = (text: string): string => toHex(taggedHash('test-leaf', new TextEncoder().encode(text)));

describe('merkle tree', () => {
  test('an empty tree has a stable root', () => {
    expect(merkleRoot([])).toBe(EMPTY_MERKLE_ROOT);
    expect(merkleRoot([])).toHaveLength(64);
  });

  test('a single leaf root is deterministic and domain separated', () => {
    const one = merkleRoot([leaf('a')]);
    expect(one).toBe(merkleRoot([leaf('a')]));
    expect(one).not.toBe(leaf('a')); // the leaf hash is wrapped in the leaf-node tag
    expect(one).toHaveLength(64);
  });

  test('roots are order sensitive and deterministic', () => {
    const leaves = [leaf('a'), leaf('b'), leaf('c')];
    expect(merkleRoot(leaves)).toBe(merkleRoot(leaves));
    expect(merkleRoot(leaves)).not.toBe(merkleRoot([leaf('b'), leaf('a'), leaf('c')]));
  });

  test('every proof verifies for every leaf, including odd counts', () => {
    for (const count of [1, 2, 3, 5, 8, 9, 17]) {
      const leaves = Array.from({ length: count }, (_, i) => leaf(`leaf-${i}`));
      const root = merkleRoot(leaves);
      for (let index = 0; index < count; index++) {
        const proof = merkleProof(leaves, index);
        expect(proof.root).toBe(root);
        expect(verifyMerkleProof(proof)).toBe(true);
      }
    }
  });

  test('a tampered proof fails', () => {
    const leaves = [leaf('a'), leaf('b'), leaf('c'), leaf('d')];
    const proof = merkleProof(leaves, 2);
    const tampered = { ...proof, leaf: leaf('x') };
    expect(verifyMerkleProof(tampered)).toBe(false);
    const badRoot = { ...proof, root: '00'.repeat(32) };
    expect(verifyMerkleProof(badRoot)).toBe(false);
  });

  test('a proof from another tree fails', () => {
    const first = [leaf('a'), leaf('b')];
    const second = [leaf('c'), leaf('d')];
    const proof = merkleProof(first, 0);
    expect(verifyMerkleProof({ ...proof, root: merkleRoot(second) })).toBe(false);
  });
});
