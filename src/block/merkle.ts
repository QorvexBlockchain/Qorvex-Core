/**
 * SHA3-256 Merkle tree.
 *
 * A Merkle tree lets a wallet or a light client prove that one transaction is inside
 * a block by showing only ~log2(n) hashes instead of the whole block.
 *
 * Implementation choices, both documented because they are consensus-critical:
 *  - A leaf is hashed as taggedHash("qorvex/merkle-leaf/v1", data), so a leaf can
 *    never be confused with an internal node.
 *  - An odd number of nodes at a level promotes the last node upward unchanged
 *    (the same idea as RFC 6962 certificate transparency trees).
 */

import { fromHex, toHex, type Bytes } from '../core/bytes.ts';
import { taggedHash } from '../core/hash.ts';

function leafNode(data: Bytes): Bytes {
  return taggedHash('qorvex/merkle-leaf/v1', data);
}

function parentNode(left: Bytes, right: Bytes): Bytes {
  return taggedHash('qorvex/merkle-node/v1', left, right);
}

export function merkleRootFromBytes(leaves: Bytes[]): Bytes {
  if (leaves.length === 0) return taggedHash('qorvex/merkle-empty/v1');
  let level = leaves.map(leafNode);
  while (level.length > 1) {
    const next: Bytes[] = [];
    for (let i = 0; i < level.length; i += 2) {
      const left = level[i] as Bytes;
      const right = level[i + 1];
      next.push(right ? parentNode(left, right) : left);
    }
    level = next;
  }
  return level[0] as Bytes;
}

/** Merkle root over hex-encoded leaves (transaction ids, account leaves, ...). */
export function merkleRoot(leaves: string[]): string {
  return toHex(merkleRootFromBytes(leaves.map(fromHex)));
}

export const EMPTY_MERKLE_ROOT: string = merkleRoot([]);

export interface MerkleProof {
  leaf: string;
  /** Sibling hashes from the leaf level upward, hex encoded. */
  path: { hash: string; side: 'left' | 'right' }[];
  root: string;
}

export function merkleProof(leaves: string[], index: number): MerkleProof {
  if (index < 0 || index >= leaves.length) throw new Error(`leaf index ${index} is out of range`);
  let level = leaves.map(fromHex).map(leafNode);
  let position = index;
  const path: { hash: string; side: 'left' | 'right' }[] = [];
  while (level.length > 1) {
    const siblingIndex = position % 2 === 0 ? position + 1 : position - 1;
    const sibling = level[siblingIndex];
    if (sibling) {
      path.push({ hash: toHex(sibling), side: siblingIndex < position ? 'left' : 'right' });
    }
    const next: Bytes[] = [];
    for (let i = 0; i < level.length; i += 2) {
      const left = level[i] as Bytes;
      const right = level[i + 1];
      next.push(right ? parentNode(left, right) : left);
    }
    level = next;
    position = Math.floor(position / 2);
  }
  return { leaf: leaves[index] as string, path, root: toHex(level[0] as Bytes) };
}

export function verifyMerkleProof(proof: MerkleProof): boolean {
  let current = leafNode(fromHex(proof.leaf));
  for (const step of proof.path) {
    const sibling = fromHex(step.hash);
    current = step.side === 'left' ? parentNode(sibling, current) : parentNode(current, sibling);
  }
  return toHex(current) === proof.root;
}

