/**
 * Genesis: the file that defines a QORVEX chain.
 *
 * It fixes the chain id, the consensus parameters, the initial validator set and the
 * initial test-coin balances. Every node must start from a byte-identical genesis file,
 * otherwise they are on different chains (and the chain id in every signature keeps
 * them from mixing).
 *
 * The genesis file is validated, not trusted: the state root and block hash are
 * recomputed from the allocations on load. Editing an allocation without rebuilding
 * the genesis block makes the file invalid instead of quietly creating money.
 */

import { formatQvx, parseUnits } from './core/amount.ts';
import { blockFromJSON, blockToJSON, blockHash, type Block, type BlockJSON } from './block/block.ts';
import { DEFAULT_PARAMS, Ledger, type Allocation, type ChainParams } from './state/ledger.ts';
import { ValidatorSet, type ValidatorRecord } from './consensus/validators.ts';
import { createGenesisBlock } from './chain/chain.ts';
import { createWallet, isAddress, type Wallet } from './crypto/wallet.ts';

export const GENESIS_VERSION = 1;

export interface GenesisParamsJSON {
  minFee: string;
  maxBlockTxs: number;
  blockReward: string;
  targetBlockTimeMs: number;
  maxClockDriftMs: number;
}

export interface GenesisJSON {
  version: number;
  chainId: string;
  createdAt: string;
  params: GenesisParamsJSON;
  validators: ValidatorRecord[];
  allocations: { address: string; amount: string }[];
  block: BlockJSON;
}

export function paramsToJSON(params: ChainParams): GenesisParamsJSON {
  return {
    minFee: params.minFee.toString(),
    maxBlockTxs: params.maxBlockTxs,
    blockReward: params.blockReward.toString(),
    targetBlockTimeMs: params.targetBlockTimeMs,
    maxClockDriftMs: params.maxClockDriftMs,
  };
}

export function paramsFromJSON(raw: unknown): ChainParams {
  if (typeof raw !== 'object' || raw === null) return DEFAULT_PARAMS;
  const p = raw as Record<string, unknown>;
  const big = (key: string, fallback: bigint): bigint => {
    const value = p[key];
    return typeof value === 'string' && /^\d+$/.test(value) ? BigInt(value) : fallback;
  };
  const num = (key: string, fallback: number): number => {
    const value = p[key];
    return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : fallback;
  };
  return {
    minFee: big('minFee', DEFAULT_PARAMS.minFee),
    maxBlockTxs: num('maxBlockTxs', DEFAULT_PARAMS.maxBlockTxs),
    blockReward: big('blockReward', DEFAULT_PARAMS.blockReward),
    targetBlockTimeMs: num('targetBlockTimeMs', DEFAULT_PARAMS.targetBlockTimeMs),
    maxClockDriftMs: num('maxClockDriftMs', DEFAULT_PARAMS.maxClockDriftMs),
  };
}

export interface BuildGenesisOptions {
  chainId: string;
  validators: { wallet: Wallet; power?: number }[];
  allocations: { address: string; amount: bigint }[];
  params?: Partial<ChainParams>;
  timestamp?: number;
}

export interface BuiltGenesis {
  genesis: GenesisJSON;
  block: Block;
  ledger: Ledger;
  validatorSet: ValidatorSet;
  params: ChainParams;
  allocations: Allocation[];
}

export function buildGenesis(options: BuildGenesisOptions): BuiltGenesis {
  if (!/^[a-z0-9][a-z0-9-]{2,40}$/.test(options.chainId)) {
    throw new Error('chain id must be 3-41 lowercase letters, digits or dashes (example: qorvex-testnet-1)');
  }
  if (options.validators.length === 0) throw new Error('a chain needs at least one validator');
  const params: ChainParams = { ...DEFAULT_PARAMS, ...(options.params ?? {}) };
  const timestamp = options.timestamp ?? Date.now();

  const validatorRecords: ValidatorRecord[] = options.validators.map(({ wallet, power }) => ({
    address: wallet.address,
    scheme: wallet.scheme,
    publicKey: wallet.publicKey,
    power: power ?? 1,
  }));
  const validatorSet = new ValidatorSet(validatorRecords);

  const allocations: Allocation[] = options.allocations.map((a) => ({ address: a.address, amount: a.amount }));
  for (const allocation of allocations) {
    if (!isAddress(allocation.address)) throw new Error(`invalid allocation address ${allocation.address}`);
    if (allocation.amount <= 0n) throw new Error('genesis allocations must be positive');
  }
  const ledger = Ledger.fromAllocations(options.chainId, allocations, params);

  const block = createGenesisBlock({ chainId: options.chainId, params, allocations, genesisTimestamp: timestamp });

  const genesis: GenesisJSON = {
    version: GENESIS_VERSION,
    chainId: options.chainId,
    createdAt: new Date(timestamp).toISOString(),
    params: paramsToJSON(params),
    validators: validatorRecords,
    allocations: allocations.map((a) => ({ address: a.address, amount: a.amount.toString() })),
    block: blockToJSON(block),
  };

  return { genesis, block, ledger, validatorSet, params, allocations };
}

export interface ParsedGenesis {
  genesis: GenesisJSON;
  block: Block;
  validatorSet: ValidatorSet;
  params: ChainParams;
  allocations: Allocation[];
  chainId: string;
}

/** Validate a genesis file and rebuild every derived value from first principles. */
export function parseGenesis(raw: unknown): ParsedGenesis {
  if (typeof raw !== 'object' || raw === null) throw new Error('genesis must be a JSON object');
  const g = raw as GenesisJSON;
  if (g.version !== GENESIS_VERSION) throw new Error(`unsupported genesis version ${String(g.version)}`);
  if (typeof g.chainId !== 'string' || g.chainId.length === 0) throw new Error('genesis is missing a chain id');
  if (!Array.isArray(g.validators) || g.validators.length === 0) throw new Error('genesis has no validators');
  if (!Array.isArray(g.allocations)) throw new Error('genesis allocations must be an array');

  const params = paramsFromJSON(g.params);
  const allocations: Allocation[] = g.allocations.map((entry) => {
    if (!isAddress(entry.address)) throw new Error(`genesis allocation has an invalid address: ${entry.address}`);
    return { address: entry.address, amount: parseUnits(entry.amount) };
  });
  const ledger = Ledger.fromAllocations(g.chainId, allocations, params);
  const validatorSet = new ValidatorSet(g.validators);
  const block = blockFromJSON(g.block);

  if (block.header.height !== 0) throw new Error('genesis block must be at height 0');
  if (block.header.chainId !== g.chainId) throw new Error('genesis block chain id does not match the genesis file');
  if (blockHash(block.header) !== block.hash) throw new Error('genesis block hash does not match its header');
  const root = ledger.stateRoot();
  if (root !== block.header.stateRoot) {
    throw new Error(
      `genesis state root mismatch: the allocations produce ${root}, but the genesis block claims ${block.header.stateRoot}. ` +
        'The file was edited after it was built; regenerate it instead of patching it.',
    );
  }

  return { genesis: g, block, validatorSet, params, allocations, chainId: g.chainId };
}

/** Convenience helper for local testnets: N validators, equal balances, no real value. */
export function buildTestnetGenesis(opts: {
  chainId?: string;
  validatorCount?: number;
  supplyPerValidator: bigint;
  timestamp?: number;
  params?: Partial<ChainParams>;
}): { built: BuiltGenesis; wallets: Wallet[] } {
  const chainId = opts.chainId ?? 'qorvex-testnet-1';
  const validatorCount = opts.validatorCount ?? 1;
  if (validatorCount < 1 || validatorCount > 64) throw new Error('validator count must be between 1 and 64');
  const wallets = Array.from({ length: validatorCount }, () => createWallet('ml-dsa-65'));
  const allocations = wallets.map((wallet) => ({ address: wallet.address, amount: opts.supplyPerValidator }));
  const built = buildGenesis({
    chainId,
    validators: wallets.map((wallet) => ({ wallet })),
    allocations,
    ...(opts.timestamp === undefined ? {} : { timestamp: opts.timestamp }),
    ...(opts.params === undefined ? {} : { params: opts.params }),
  });
  return { built, wallets };
}

export function describeGenesis(parsed: ParsedGenesis): string {
  const balances = parsed.allocations.map((a) => `  ${a.address}  ${formatQvx(a.amount)} QVX`).join('\n');
  return [
    `chain id:      ${parsed.chainId}`,
    `genesis hash:  ${parsed.block.hash}`,
    `state root:    ${parsed.block.header.stateRoot}`,
    `validators:    ${parsed.validatorSet.size} (threshold ${parsed.validatorSet.threshold} of ${parsed.validatorSet.totalPower} power)`,
    `min fee:       ${formatQvx(parsed.params.minFee)} QVX`,
    `allocations:\n${balances}`,
  ].join('\n');
}

export function genesisFingerprint(parsed: ParsedGenesis): string {
  return parsed.block.hash.slice(0, 16);
}
