/**
 * Local storage.
 *
 * A node's data directory looks like this:
 *
 *   data/
 *     genesis.json          the chain definition (never modified after creation)
 *     blocks.ndjson         one JSON block per line, append-only
 *     wallets/
 *       validator-0.json    validator signing key (SECRET: test coins only)
 *       ...
 *
 * Blocks are stored as newline-delimited JSON: append-only, easy to inspect with any
 * text editor, and impossible to silently rewrite a middle entry without noticing.
 * State is rebuilt by replaying blocks on startup, which is slower than a snapshot but
 * means a corrupted state cache can never be the reason a node believes the wrong
 * balance.
 */

import { existsSync, mkdirSync, readFileSync, appendFileSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { blockFromJSON, blockToJSON, type Block } from '../block/block.ts';
import type { GenesisJSON } from '../genesis.ts';
import type { WalletFile } from '../crypto/wallet.ts';

export class ChainStore {
  readonly genesisPath: string;
  readonly blocksPath: string;
  readonly walletsDir: string;

  constructor(readonly dataDir: string) {
    this.genesisPath = join(dataDir, 'genesis.json');
    this.blocksPath = join(dataDir, 'blocks.ndjson');
    this.walletsDir = join(dataDir, 'wallets');
  }

  static create(dataDir: string): ChainStore {
    mkdirSync(dataDir, { recursive: true });
    const store = new ChainStore(dataDir);
    mkdirSync(store.walletsDir, { recursive: true });
    return store;
  }

  exists(): boolean {
    return existsSync(this.genesisPath);
  }

  writeGenesis(genesis: GenesisJSON): void {
    // Refuse to overwrite an existing chain by accident.
    if (existsSync(this.genesisPath)) throw new Error(`${this.genesisPath} already exists; choose a new data directory or delete it yourself`);
    writeFileSync(this.genesisPath, `${JSON.stringify(genesis, null, 2)}\n`, 'utf8');
    writeFileSync(this.blocksPath, '', 'utf8');
  }

  readGenesis(): GenesisJSON {
    if (!existsSync(this.genesisPath)) throw new Error(`no genesis file at ${this.genesisPath} (run: bun run qvx init)`);
    return JSON.parse(readFileSync(this.genesisPath, 'utf8')) as GenesisJSON;
  }

  appendBlock(block: Block): void {
    appendFileSync(this.blocksPath, `${JSON.stringify(blockToJSON(block))}\n`, 'utf8');
  }

  readBlocks(): Block[] {
    if (!existsSync(this.blocksPath)) return [];
    const text = readFileSync(this.blocksPath, 'utf8');
    const blocks: Block[] = [];
    let lineNumber = 0;
    for (const line of text.split('\n')) {
      lineNumber++;
      if (line.trim() === '') continue;
      try {
        blocks.push(blockFromJSON(JSON.parse(line)));
      } catch (error) {
        throw new Error(`corrupt block file ${this.blocksPath} at line ${lineNumber}: ${(error as Error).message}`);
      }
    }
    return blocks;
  }

  saveWallet(wallet: WalletFile, name: string): string {
    mkdirSync(this.walletsDir, { recursive: true });
    const path = join(this.walletsDir, `${name}.json`);
    writeFileSync(path, `${JSON.stringify(wallet, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    return path;
  }

  readWallet(path: string): WalletFile {
    if (!existsSync(path)) throw new Error(`wallet file not found: ${path}`);
    return JSON.parse(readFileSync(path, 'utf8')) as WalletFile;
  }

  /** Delete only the block file (used by the "reset" command). Never deletes genesis or keys. */
  resetBlocks(): void {
    if (existsSync(this.blocksPath)) rmSync(this.blocksPath);
    writeFileSync(this.blocksPath, '', 'utf8');
  }
}
