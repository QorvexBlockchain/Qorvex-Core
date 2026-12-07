#!/usr/bin/env bun
/**
 * QORVEX command line interface.
 *
 * Everything you can do with QORVEX happens here:
 *
 *   bun run qvx init                       create a test chain + validator keys
 *   bun run qvx node                       run a validator (consensus + explorer)
 *   bun run qvx keygen                     make a new post-quantum wallet
 *   bun run qvx balance --address qvx1…    read a balance
 *   bun run qvx send --to qvx1… --amount 5 sign and submit a transfer
 *   bun run qvx chain                      show the blocks on disk
 *   bun run qvx status                     ask a running node how it is doing
 *   bun run qvx validators                 list validators and voting power
 *   bun run qvx verify                     re-check every stored block and signature
 *
 * Run `bun run qvx help` to see every flag.
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { formatQvx, parseQvx } from '../core/amount.ts';
import { blockToJSON, verifyBlock } from '../block/block.ts';
import { Chain } from '../chain/chain.ts';
import { parseGenesis, buildTestnetGenesis, describeGenesis, type ParsedGenesis } from '../genesis.ts';
import { ChainStore } from '../storage/store.ts';
import {
  createWallet,
  isAddress,
  walletFromFile,
  walletToFile,
  PROBE_MESSAGE,
  signWithWallet,
  type Wallet,
  type WalletFile,
} from '../crypto/wallet.ts';
import { createTransaction, txFromJSON, txToJSON, verifyTransaction } from '../tx/transaction.ts';
import { getScheme, isSchemeId } from '../crypto/signature.ts';
import { QorvexNode } from '../node/node.ts';
import { TcpTransport } from '../net/tcp.ts';
import { startRpcServer } from '../rpc/server.ts';


const HELP = `QORVEX — experimental post-quantum Layer 1 (test coins only)

USAGE
  bun run qvx <command> [options]

COMMANDS
  init        Create a new local test chain: genesis file + validator wallets.
                --dir <path>        data directory (default: data)
                --validators <n>    number of validators (default: 1)
                --supply <qvx>      test coins per validator (default: 1000)
                --chain-id <id>     chain id (default: qorvex-testnet-1)

  node        Run a validator node with consensus and the block explorer.
                --dir <path>        data directory (default: data)
                --validator <file>  key file (default: data/wallets/validator-0.json)
                --p2p <port>        peer port (default: 7001)
                --rpc <port>        explorer/API port (default: 8545)
                --peers <a,b>       peers to dial, host:port

  keygen      Create a wallet without touching a chain.
                --scheme <id>       ml-dsa-65 (default) or slh-dsa-sha2-128s
                --out <file>        write the wallet JSON to a file instead of stdout

  address     Print the address of a wallet file.        --key <file>

  balance     Show an account balance.
                --dir <path>        read the local chain, or
                --rpc <url>         ask a running node (default rpc: http://127.0.0.1:8545)
                --address <qvx1…>

  send        Sign a transfer and broadcast it.
                --key <file>        sender wallet
                --to <qvx1…>        recipient
                --amount <qvx>      amount, e.g. 12.5
                --fee <qvx>         fee (default: 0.001)
                --memo <text>       optional public memo (max 128 bytes)
                --offline           print the signed transaction instead of sending it
                --dir <path> | --rpc <url>   where to read the sender nonce

  submit      Send an already signed transaction.        --tx <file> [--rpc <url>]

  chain       List stored blocks.              --dir <path> [--limit <n>]
  block       Show one block.                  --dir <path> --height <n>
  validators  List the validator set.          --dir <path>
  verify      Replay and verify the whole local chain.    --dir <path>
  status      Show a running node's status.    [--rpc <url>]
  help        This message.

EXAMPLES
  bun run qvx init --validators 3
  bun run qvx node --validator data/wallets/validator-0.json --p2p 7001 --rpc 8545
  bun run qvx send --key data/wallets/validator-0.json --to qvx1… --amount 25
  bun run qvx balance --address qvx1…

WARNING: this is an experimental test network. Test coins have no value. Secret keys
are stored unencrypted on disk. Do not use this for real money.
`;

interface ParsedArgs {
  command: string;
  flags: Record<string, string | boolean>;
  rest: string[];
}

function parseArgs(argv: string[]): ParsedArgs {
  const command = argv[0] ?? 'help';
  const flags: Record<string, string | boolean> = {};
  const rest: string[] = [];
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i] as string;
    if (arg.startsWith('--')) {
      const body = arg.slice(2);
      const eq = body.indexOf('=');
      if (eq >= 0) {
        flags[body.slice(0, eq)] = body.slice(eq + 1);
      } else {
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith('--')) {
          flags[body] = next;
          i += 1;
        } else {
          flags[body] = true;
        }
      }
    } else {
      rest.push(arg);
    }
  }
  return { command, flags, rest };
}

function flagString(args: ParsedArgs, name: string, fallback?: string): string {
  const value = args.flags[name];
  if (typeof value === 'string') return value;
  if (fallback !== undefined) return fallback;
  throw new Error(`missing --${name}`);
}

function flagNumber(args: ParsedArgs, name: string, fallback: number): number {
  const raw = args.flags[name];
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) throw new Error(`--${name} must be a positive number`);
  return value;
}

const dim = (text: string): string => `\x1b[2m${text}\x1b[0m`;
const bold = (text: string): string => `\x1b[1m${text}\x1b[0m`;
const green = (text: string): string => `\x1b[32m${text}\x1b[0m`;
const red = (text: string): string => `\x1b[31m${text}\x1b[0m`;
const cyan = (text: string): string => `\x1b[36m${text}\x1b[0m`;

function line(label: string, value: string): string {
  return `${label.padEnd(22)}${value}`;
}

function readJsonFile(path: string): unknown {
  if (!existsSync(path)) throw new Error(`file not found: ${path}`);
  return JSON.parse(readFileSync(path, 'utf8'));
}

function openLocalChain(dir: string): { store: ChainStore; parsed: ParsedGenesis; chain: Chain } {
  const store = new ChainStore(dir);
  const parsed = parseGenesis(store.readGenesis());
  const chain = new Chain(parsed.chainId, parsed.params, parsed.block, parsed.allocations);
  for (const block of store.readBlocks()) {
    if (block.header.height === 0) continue;
    const result = chain.append(block);
    if (!result.ok) throw new Error(`stored block ${block.header.height} is invalid: ${result.error}`);
  }
  return { store, parsed, chain };
}

async function rpcGet(base: string, path: string): Promise<Record<string, unknown>> {
  const response = await fetch(`${base.replace(/\/$/, '')}${path}`);
  const body = (await response.json()) as Record<string, unknown>;
  if (!response.ok) throw new Error(String(body.error ?? `HTTP ${response.status}`));
  return body;
}

async function rpcPost(base: string, path: string, payload: unknown): Promise<Record<string, unknown>> {
  const response = await fetch(`${base.replace(/\/$/, '')}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const body = (await response.json()) as Record<string, unknown>;
  if (!response.ok) throw new Error(String(body.error ?? `HTTP ${response.status}`));
  return body;
}

async function commandInit(args: ParsedArgs): Promise<void> {
  const dir = flagString(args, 'dir', 'data');
  const validatorCount = flagNumber(args, 'validators', 1);
  const supply = parseQvx(flagString(args, 'supply', '1000'));
  const chainId = flagString(args, 'chain-id', 'qorvex-testnet-1');

  const store = new ChainStore(dir);
  if (store.exists()) {
    throw new Error(`${dir}/genesis.json already exists. Pick another --dir, or delete that folder yourself if you are sure.`);
  }
  ChainStore.create(dir);

  console.log(dim('generating post-quantum keys (ML-DSA-65), this takes a moment…'));
  const { built, wallets } = buildTestnetGenesis({ chainId, validatorCount, supplyPerValidator: supply });

  const saved = wallets.map((wallet, index) => {
    const path = store.saveWallet(walletToFile(wallet), `validator-${index}`);
    return { wallet, path };
  });

  store.writeGenesis(built.genesis);

  console.log(`\n${green('QORVEX test chain created')}\n`);
  console.log(describeGenesis(parseGenesis(built.genesis)));
  console.log('');
  for (const [index, item] of saved.entries()) {
    console.log(bold(`validator ${index}`));
    console.log(line('  address', item.wallet.address));
    console.log(line('  key file', item.path));
    console.log(line('  balance', `${formatQvx(supply)} QVX`));
  }
  console.log(`\n${dim('genesis file: ' + store.genesisPath)}`);
  console.log(`\nNext steps:\n  bun run qvx node --validator ${saved[0]?.path}`);
  console.log(`  open ${cyan('http://127.0.0.1:8545')} in your browser\n`);
}

function commandKeygen(args: ParsedArgs): void {
  const schemeText = flagString(args, 'scheme', 'ml-dsa-65');
  if (!isSchemeId(schemeText)) throw new Error(`unknown scheme "${schemeText}" (use ml-dsa-65 or slh-dsa-sha2-128s)`);
  const wallet = createWallet(schemeText);
  const file = walletToFile(wallet);
  const out = args.flags.out;
  if (typeof out === 'string') {
    writeFileSync(out, `${JSON.stringify(file, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    console.log(`wallet written to ${out}`);
    console.log(line('address', wallet.address));
    console.log(dim('Keep this file secret. Anyone with it can spend the coins.'));
    return;
  }
  console.log(JSON.stringify(file, null, 2));
}

function commandAddress(args: ParsedArgs): void {
  const wallet = walletFromFile(readJsonFile(flagString(args, 'key')) as WalletFile);
  console.log(wallet.address);
}

async function commandBalance(args: ParsedArgs): Promise<void> {
  const address = flagString(args, 'address');
  if (!isAddress(address)) throw new Error(`invalid address "${address}"`);
  const rpc = args.flags.rpc;
  if (typeof rpc === 'string') {
    const account = await rpcGet(rpc, `/api/account/${encodeURIComponent(address)}`);
    console.log(line('address', address));
    console.log(line('balance', `${String(account.balanceQvx)} QVX`));
    console.log(line('next nonce', String(account.nextNonce)));
    return;
  }
  const { chain } = openLocalChain(flagString(args, 'dir', 'data'));
  const account = chain.ledger.getAccount(address);
  console.log(line('address', address));
  console.log(line('balance', `${formatQvx(account.balance)} QVX`));
  console.log(line('next nonce', String(account.nonce)));
  console.log(dim(`(read from the local chain at height ${chain.height})`));
}

/**
 * Where should a command read state from?
 *  --rpc <url>   talk to a running node
 *  --dir <path>  read the local chain files (explicit local mode)
 *  neither       default to a local node on http://127.0.0.1:8545
 * The old behaviour silently used ./data when no --rpc was given, which made
 * `send` fail with "no genesis file" even while a testnet was running.
 */
function resolveRpc(args: ParsedArgs): string | null {
  const rpc = args.flags.rpc;
  if (typeof rpc === 'string') return rpc;
  if (args.flags.dir !== undefined) return null;
  return 'http://127.0.0.1:8545';
}

async function resolveNonce(args: ParsedArgs, address: string): Promise<{ nonce: number; chainId: string }> {
  const rpc = resolveRpc(args);
  if (rpc !== null) {
    const account = await rpcGet(rpc, `/api/account/${encodeURIComponent(address)}`);
    const status = await rpcGet(rpc, '/api/status');
    return { nonce: Number(account.nextNonce ?? 0), chainId: String(status.chainId) };
  }
  const { chain } = openLocalChain(flagString(args, 'dir', 'data'));
  return { nonce: chain.ledger.getAccount(address).nonce, chainId: chain.chainId };
}

async function commandSend(args: ParsedArgs): Promise<void> {
  const wallet = walletFromFile(readJsonFile(flagString(args, 'key')) as WalletFile);
  const to = flagString(args, 'to');
  if (!isAddress(to)) throw new Error(`invalid recipient address "${to}"`);
  const amount = parseQvx(flagString(args, 'amount'));
  const fee = args.flags.fee === undefined ? undefined : parseQvx(flagString(args, 'fee'));
  const memo = typeof args.flags.memo === 'string' ? args.flags.memo : '';
  const { nonce, chainId } = await resolveNonce(args, wallet.address);

  const tx = createTransaction(wallet, {
    chainId,
    to,
    amount,
    ...(fee === undefined ? {} : { fee }),
    nonce,
    memo,
  });

  const encoded = txToJSON(tx);
  if (args.flags.offline) {
    console.log(JSON.stringify(encoded, null, 2));
    console.error(dim(`\nsigned offline (nonce ${nonce}). Broadcast it with: bun run qvx submit --tx <file>`));
    return;
  }
  const rpc = resolveRpc(args);
  if (rpc === null) {
    throw new Error('add --rpc http://127.0.0.1:8545 to submit this transaction, or use --offline to only sign it');
  }
  const result = await rpcPost(rpc, '/api/tx', { tx: encoded });
  console.log(green('transaction accepted by the node'));
  console.log(line('id', tx.id));
  console.log(line('from', wallet.address));
  console.log(line('to', to));
  console.log(line('amount', `${formatQvx(amount)} QVX`));
  console.log(line('fee', `${formatQvx(tx.fee)} QVX`));
  console.log(line('nonce', String(nonce)));
  console.log(dim(`\nstatus: ${String(result.status)} — it will be final once a block includes it.`));
  console.log(dim(`watch it at ${rpc}/ (explorer) or: bun run qvx status`));
}

async function commandSubmit(args: ParsedArgs): Promise<void> {
  const raw = readJsonFile(flagString(args, 'tx'));
  const tx = txFromJSON(raw);
  const check = verifyTransaction(tx);
  if (!check.ok) throw new Error(`transaction is invalid: ${check.error}`);
  const rpc = typeof args.flags.rpc === 'string' ? args.flags.rpc : 'http://127.0.0.1:8545';
  const result = await rpcPost(rpc, '/api/tx', { tx: txToJSON(tx) });
  console.log(green(`accepted: ${String(result.id)}`));
}

function commandChain(args: ParsedArgs): void {
  const { chain } = openLocalChain(flagString(args, 'dir', 'data'));
  const limit = flagNumber(args, 'limit', 20);
  console.log(line('chain id', chain.chainId));
  console.log(line('height', String(chain.height)));
  console.log(line('head', chain.head.hash));
  console.log(line('state root', chain.ledger.stateRoot()));
  console.log('');
  for (let height = Math.max(0, chain.height - limit + 1); height <= chain.height; height++) {
    const block = chain.blockAt(height);
    if (!block) continue;
    const age = new Date(block.header.timestamp).toISOString();
    console.log(
      `${String(height).padStart(4)}  ${block.hash.slice(0, 16)}…  ${String(block.txs.length).padStart(3)} tx  ${age}  ${block.commits.length} commit(s)`,
    );
  }
}

function commandBlock(args: ParsedArgs): void {
  const { chain } = openLocalChain(flagString(args, 'dir', 'data'));
  const height = flagNumber(args, 'height', chain.height);
  const block = chain.blockAt(height);
  if (!block) throw new Error(`no block at height ${height}`);
  console.log(JSON.stringify(blockToJSON(block), null, 2));
}

function commandValidators(args: ParsedArgs): void {
  const { parsed } = openLocalChain(flagString(args, 'dir', 'data'));
  console.log(line('chain id', parsed.chainId));
  console.log(line('validator set', String(parsed.validatorSet.size)));
  console.log(line('total power', String(parsed.validatorSet.totalPower)));
  console.log(line('finality threshold', `${parsed.validatorSet.threshold} (>2/3)`));
  console.log(line('set hash', parsed.validatorSet.id));
  console.log('');
  for (const validator of parsed.validatorSet.validators) {
    console.log(`${validator.address}  power=${validator.power}  ${validator.scheme}`);
  }
}

function commandVerify(args: ParsedArgs): void {
  const dir = flagString(args, 'dir', 'data');
  const { store, parsed, chain } = openLocalChain(dir);
  const blocks = store.readBlocks().filter((b) => b.header.height > 0);
  let checked = 0;
  for (const block of blocks) {
    const structural = verifyBlock(block);
    if (!structural.ok) throw new Error(`block ${block.header.height}: ${structural.error}`);
    for (const tx of block.txs) {
      const result = verifyTransaction(tx);
      if (!result.ok) throw new Error(`block ${block.header.height}, tx ${tx.id}: ${result.error}`);
      checked += 1;
    }
  }
  console.log(green('chain verified'));
  console.log(line('blocks', String(chain.height)));
  console.log(line('transactions', String(checked)));
  console.log(line('state root', chain.ledger.stateRoot()));
  console.log(line('supply', `${formatQvx(chain.ledger.totalSupply)} QVX`));
  console.log(line('genesis', parsed.block.hash));
  console.log(dim('\nevery stored signature, Merkle root and state transition was recomputed from scratch'));
}

async function commandStatus(args: ParsedArgs): Promise<void> {
  const rpc = typeof args.flags.rpc === 'string' ? args.flags.rpc : 'http://127.0.0.1:8545';
  const status = await rpcGet(rpc, '/api/status');
  const consensus = await rpcGet(rpc, '/api/consensus');
  console.log(bold('QORVEX node status'));
  console.log(line('chain id', String(status.chainId)));
  console.log(line('height', String(status.height)));
  console.log(line('head block', String(status.headHash)));
  console.log(line('state root', String(status.stateRoot)));
  console.log(line('total supply', `${String(status.supplyQvx)} QVX`));
  console.log('');
  console.log(line('validator', String(status.validator)));
  console.log(line('validator set', `${String(status.validatorSetSize)} validators, threshold ${String(status.threshold)}`));
  console.log(line('consensus step', `${String(consensus.step)} (round ${String(consensus.round)})`));
  console.log(line('proposer now', consensus.isProposer ? green('this node') : 'another validator'));
  console.log(line('mempool', String(status.mempool)));
  console.log(line('peers', `${String(status.peers)} via ${String(status.transport)}`));
  const stats = consensus.stats as { heights: number; rounds: number; avgFinalityMs: number; maxFinalityMs: number };
  if (stats.heights > 0) {
    console.log('');
    console.log(line('blocks finalised', String(stats.heights)));
    console.log(line('rounds used', String(stats.rounds)));
    console.log(line('avg finality', `${stats.avgFinalityMs} ms`));
    console.log(line('worst finality', `${stats.maxFinalityMs} ms`));
  }
}

async function commandNode(args: ParsedArgs): Promise<void> {
  const dir = flagString(args, 'dir', 'data');
  const validatorPath = flagString(args, 'validator', join(dir, 'wallets', 'validator-0.json'));
  const p2pPort = flagNumber(args, 'p2p', 7001);
  const rpcPort = flagNumber(args, 'rpc', 8545);
  const peers = typeof args.flags.peers === 'string' ? args.flags.peers.split(',').map((p) => p.trim()).filter(Boolean) : [];

  const store = new ChainStore(dir);
  const parsed = parseGenesis(store.readGenesis());
  const wallet = walletFromFile(store.readWallet(validatorPath));
  if (!parsed.validatorSet.has(wallet.address)) {
    throw new Error(
      `${wallet.address} is not a validator on ${parsed.chainId}. Run "bun run qvx validators" to see who is.`,
    );
  }

  const log = (level: 'info' | 'warn' | 'error', message: string): void => {
    const stamp = new Date().toISOString().slice(11, 23);
    const prefix = level === 'warn' ? red('warn') : level === 'error' ? red('error') : cyan('info');
    console.log(`${dim(stamp)} ${prefix} ${message}`);
  };

  const transport = new TcpTransport({ port: p2pPort, identity: wallet, peers, log: (level, message) => log(level, message) });
  const node = new QorvexNode({ parsed, wallet, transport, store, restore: true, log });
  const rpc = startRpcServer(node, { port: rpcPort, log });

  await node.start();
  console.log('');
  console.log(bold('QORVEX validator running'));
  console.log(line('chain', parsed.chainId));
  console.log(line('validator', wallet.address));
  console.log(line('peer port', String(p2pPort)));
  console.log(line('explorer', cyan(rpc.url)));
  console.log(line('height', String(node.chain.height)));
  if (peers.length === 0 && parsed.validatorSet.size > 1) {
    console.log(
      `\n${red('warning:')} this chain has ${parsed.validatorSet.size} validators but you listed no peers.\n` +
        `Start the others and add --peers 127.0.0.1:${p2pPort}`,
    );
  }
  console.log(dim('\npress Ctrl+C to stop (progress is saved in blocks.ndjson)'));

  const shutdown = async (): Promise<void> => {
    console.log('\nshutting down…');
    rpc.stop();
    await node.stop();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
  await new Promise(() => {
    /* run until interrupted */
  });
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  switch (args.command) {
    case 'init':
      return commandInit(args);
    case 'node':
      return commandNode(args);
    case 'keygen':
      return commandKeygen(args);
    case 'address':
      return commandAddress(args);
    case 'balance':
      return commandBalance(args);
    case 'send':
      return commandSend(args);
    case 'submit':
      return commandSubmit(args);
    case 'chain':
      return commandChain(args);
    case 'block':
      return commandBlock(args);
    case 'validators':
      return commandValidators(args);
    case 'verify':
      return commandVerify(args);
    case 'status':
      return commandStatus(args);
    case 'selftest': {
      const scheme = getScheme('ml-dsa-65');
      const wallet = createWallet('ml-dsa-65');
      const ok = signWithWallet(wallet, PROBE_MESSAGE).length === scheme.signatureLength;
      console.log(ok ? green('crypto self-test passed') : red('crypto self-test FAILED'));
      console.log(line('address', wallet.address));
      console.log(line('public key', `${wallet.publicKey.slice(0, 32)}…`));
      return;
    }
    case 'help':
    case '--help':
    case '-h':
    default:
      console.log(HELP);
      if (args.command !== 'help' && args.command !== '--help' && args.command !== '-h') {
        console.error(red(`\nunknown command "${args.command}"`));
        process.exitCode = 1;
      }
  }
}

main().catch((error: unknown) => {
  console.error(`\n${red('error:')} ${(error as Error).message}`);
  process.exitCode = 1;
});
