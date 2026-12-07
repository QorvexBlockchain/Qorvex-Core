/**
 * Blocks.
 *
 * A block is a header plus a list of transactions. The header hash commits to:
 * the parent block, the height, the consensus round, the proposer, the timestamp,
 * the Merkle root of the transactions and the Merkle root of the state AFTER the
 * transactions are applied.
 *
 * Because the state root is inside the header, a node that computes a different
 * balance than the proposer will compute a different hash and reject the block.
 * That is how every validator independently checks the same ledger.
 *
 * Finality evidence (validator signatures, called "commits") is stored alongside the
 * block but is deliberately NOT part of the block hash: those signatures are produced
 * after the block exists. Tap the block hash to verify the block, and the commits to
 * verify that a supermajority of validators agreed on it.
 */

import { ByteWriter, fromHex, toHex, type Bytes } from '../core/bytes.ts';
import { ZERO_HASH, isHashHex, taggedHash } from '../core/hash.ts';
import type { SchemeId } from '../crypto/signature.ts';
import { isAddress } from '../crypto/wallet.ts';
import { merkleRoot } from './merkle.ts';
import { txFromJSON, txToJSON, verifyTransaction, type Check, type Transaction, type TxJSON } from '../tx/transaction.ts';

export const BLOCK_VERSION = 1;

export interface BlockHeader {
  version: number;
  chainId: string;
  height: number;
  round: number;
  parentHash: string;
  txRoot: string;
  stateRoot: string;
  /** Unix milliseconds. Validators bound how far it may drift from their own clock. */
  timestamp: number;
  proposer: string;
  /** Number of transactions, echoed for a cheap sanity check. */
  txCount: number;
}

export interface CommitEntry {
  validator: string;
  scheme: SchemeId;
  height: number;
  round: number;
  blockHash: string;
  signature: string;
}

export interface Block {
  hash: string;
  header: BlockHeader;
  txs: Transaction[];
  commits: CommitEntry[];
}

export interface BlockJSON {
  hash: string;
  header: BlockHeader;
  txs: TxJSON[];
  commits: CommitEntry[];
}

export function encodeHeader(header: BlockHeader): Bytes {
  return new ByteWriter()
    .u8(header.version)
    .str(header.chainId)
    .u64(BigInt(header.height))
    .u32(header.round)
    .bytes(fromHex(header.parentHash))
    .bytes(fromHex(header.txRoot))
    .bytes(fromHex(header.stateRoot))
    .u64(BigInt(header.timestamp))
    .str(header.proposer)
    .u32(header.txCount)
    .finish();
}

export function blockHash(header: BlockHeader): string {
  return toHex(taggedHash('qorvex/block/v1', encodeHeader(header)));
}

export type VoteType = 'prevote' | 'precommit';

/** Digest a validator signs when it votes on a block (or on nil, meaning "no block this round"). */
export function blockVoteDigest(chainId: string, height: number, round: number, voteType: VoteType, hash: string): Bytes {
  return taggedHash(
    'qorvex/vote/v1',
    new ByteWriter()
      .str(chainId)
      .u64(BigInt(height))
      .u32(round)
      .u8(voteType === 'prevote' ? 1 : 2)
      .bytes(fromHex(hash))
      .finish(),
  );
}

/** Digest the proposer signs to prove it really proposed this block for this round. */
export function proposalDigest(chainId: string, height: number, round: number, hash: string): Bytes {
  return taggedHash('qorvex/proposal/v1', new ByteWriter().str(chainId).u64(BigInt(height)).u32(round).bytes(fromHex(hash)).finish());
}

export interface CreateBlockParams {
  chainId: string;
  height: number;
  round: number;
  parentHash: string;
  stateRoot: string;
  timestamp: number;
  proposer: string;
  txs: Transaction[];
}

export function createBlock(params: CreateBlockParams): Block {
  const header: BlockHeader = {
    version: BLOCK_VERSION,
    chainId: params.chainId,
    height: params.height,
    round: params.round,
    parentHash: params.parentHash,
    txRoot: merkleRoot(params.txs.map((tx) => tx.id)),
    stateRoot: params.stateRoot,
    timestamp: params.timestamp,
    proposer: params.proposer,
    txCount: params.txs.length,
  };
  return { hash: blockHash(header), header, txs: params.txs, commits: [] };
}

export function emptyBlockHash(chainId: string, stateRoot: string, timestamp: number): string {
  return blockHash({
    version: BLOCK_VERSION,
    chainId,
    height: 0,
    round: 0,
    parentHash: ZERO_HASH,
    txRoot: merkleRoot([]),
    stateRoot,
    timestamp,
    proposer: '',
    txCount: 0,
  });
}

function headerCheck(header: BlockHeader): Check {
  if (header.version !== BLOCK_VERSION) return { ok: false, error: `unsupported block version ${header.version}` };
  if (!isHashHex(header.parentHash)) return { ok: false, error: 'malformed parent hash' };
  if (!isHashHex(header.txRoot)) return { ok: false, error: 'malformed transaction root' };
  if (!isHashHex(header.stateRoot)) return { ok: false, error: 'malformed state root' };
  if (!Number.isInteger(header.height) || header.height < 0) return { ok: false, error: 'invalid height' };
  if (!Number.isInteger(header.round) || header.round < 0) return { ok: false, error: 'invalid round' };
  if (!Number.isInteger(header.timestamp) || header.timestamp <= 0) return { ok: false, error: 'invalid timestamp' };
  if (header.proposer !== '' && !isAddress(header.proposer)) return { ok: false, error: 'invalid proposer address' };
  return { ok: true };
}

/** Header + payload self-consistency. Chain linking and state are checked by the chain module. */
export function verifyBlock(block: Block, opts: { verifySignatures?: boolean } = {}): Check {
  const headerResult = headerCheck(block.header);
  if (!headerResult.ok) return headerResult;

  if (block.header.txCount !== block.txs.length) return { ok: false, error: 'tx count does not match the header' };
  if (merkleRoot(block.txs.map((tx) => tx.id)) !== block.header.txRoot) {
    return { ok: false, error: 'transaction Merkle root does not match the header' };
  }
  if (blockHash(block.header) !== block.hash) return { ok: false, error: 'block hash does not match the header' };
  if (block.txs.length > 0 && block.header.proposer === '') return { ok: false, error: 'block has transactions but no proposer' };

  const seen = new Set<string>();
  for (const tx of block.txs) {
    if (tx.chainId !== block.header.chainId) return { ok: false, error: 'transaction belongs to a different chain' };
    const key = `${tx.from}:${tx.nonce}`;
    if (seen.has(key)) return { ok: false, error: `duplicate transaction for ${tx.from} nonce ${tx.nonce}` };
    seen.add(key);
    if (opts.verifySignatures !== false) {
      const txResult = verifyTransaction(tx);
      if (!txResult.ok) return { ok: false, error: `invalid transaction ${tx.id}: ${txResult.error}` };
    }
  }
  return { ok: true };
}

export function blockToJSON(block: Block): BlockJSON {
  return { hash: block.hash, header: { ...block.header }, txs: block.txs.map(txToJSON), commits: block.commits.map((c) => ({ ...c })) };
}

export function blockFromJSON(input: unknown): Block {
  if (typeof input !== 'object' || input === null) throw new Error('block must be a JSON object');
  const raw = input as Record<string, unknown>;
  if (typeof raw.header !== 'object' || raw.header === null) throw new Error('block.header is missing');
  const header = raw.header as BlockHeader;
  if (typeof raw.hash !== 'string') throw new Error('block.hash is missing');
  if (!Array.isArray(raw.txs)) throw new Error('block.txs must be an array');
  const commits = Array.isArray(raw.commits) ? (raw.commits as CommitEntry[]) : [];
  return {
    hash: raw.hash,
    header: {
      version: Number(header.version),
      chainId: String(header.chainId),
      height: Number(header.height),
      round: Number(header.round),
      parentHash: String(header.parentHash),
      txRoot: String(header.txRoot),
      stateRoot: String(header.stateRoot),
      timestamp: Number(header.timestamp),
      proposer: String(header.proposer),
      txCount: Number(header.txCount),
    },
    txs: raw.txs.map(txFromJSON),
    commits,
  };
}

export function blockSize(block: Block): number {
  let size = 0;
  for (const tx of block.txs) size += tx.signature.length + 200 + tx.publicKey.length;
  return size;
}
