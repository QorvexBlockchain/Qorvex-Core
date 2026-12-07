/**
 * Read-only HTTP API + a small block explorer.
 *
 * Security notes:
 *  - Binds to 127.0.0.1 by default. Do not expose it to the internet as-is: there is
 *    no authentication, no rate limiting and no TLS.
 *  - It never touches secret keys. The only write endpoint accepts an ALREADY SIGNED
 *    transaction, exactly like any public chain's RPC.
 *  - All responses are read from this node's own state; the node re-validates every
 *    transaction before it enters the mempool, so the API cannot inject bad state.
 */

import { blockToJSON } from '../block/block.ts';
import { formatQvx } from '../core/amount.ts';
import { txFromJSON, txToJSON } from '../tx/transaction.ts';
import type { QorvexNode } from '../node/node.ts';
import { EXPLORER_HTML } from './explorer.ts';

export interface RpcOptions {
  port: number;
  hostname?: string;
  log?: (level: 'info' | 'warn' | 'error', message: string) => void;
}

export interface RpcHandle {
  stop(): void;
  readonly url: string;
  readonly port: number;
}

/**
 * CORS is deliberately open on the READ-ONLY API so that a separately hosted explorer
 * (for example GitHub Pages) can query a node running on your machine.
 *
 * Trade-off, stated plainly: any web page you visit could POST an already-signed
 * transaction to a node you run. It cannot steal funds (it has no key) or read state
 * that is not already public on the chain, but it can add transactions to the mempool.
 * That is acceptable for a local testnet; a public deployment must restrict origins.
 */
const CORS_HEADERS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
  'access-control-allow-headers': 'content-type',
  'access-control-max-age': '600',
};

const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...CORS_HEADERS };

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data, null, 2), { status, headers: JSON_HEADERS });
}

export function startRpcServer(node: QorvexNode, options: RpcOptions): RpcHandle {
  const hostname = options.hostname ?? '127.0.0.1';
  const log = options.log ?? (() => {});

  const server = Bun.serve({
    hostname,
    port: options.port,
    async fetch(request) {
      const url = new URL(request.url);
      const path = url.pathname;
      try {
        if (request.method === 'GET' && (path === '/' || path === '/index.html')) {
          return new Response(EXPLORER_HTML, {
            headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', ...CORS_HEADERS },
          });
        }

        if (request.method === 'OPTIONS') {
          return new Response(null, { status: 204, headers: CORS_HEADERS });
        }

        if (request.method === 'GET' && path === '/api/status') {
          const status = node.status();
          return json({ ...status, supplyQvx: formatQvx(node.chain.ledger.totalSupply) });
        }

        if (request.method === 'GET' && path === '/api/blocks') {
          const limit = Math.min(Number(url.searchParams.get('limit') ?? 20) || 20, 100);
          const from = url.searchParams.get('from');
          const head = node.chain.height;
          // `from` is the HIGHEST height to include, so pagination walks downwards.
          const top = from !== null ? Math.min(Math.max(0, Number(from) || 0), head) : head;
          const blocks = [];
          for (let height = top; height >= 0 && blocks.length < limit; height--) {
            const block = node.chain.blockAt(height);
            if (block) {
              blocks.push({
                height: block.header.height,
                hash: block.hash,
                txs: block.txs.length,
                proposer: block.header.proposer,
                timestamp: block.header.timestamp,
                round: block.header.round,
                stateRoot: block.header.stateRoot,
                commits: block.commits.length,
              });
            }
          }
          return json({ head, blocks });
        }

        if (request.method === 'GET' && path.startsWith('/api/block/')) {
          const id = decodeURIComponent(path.slice('/api/block/'.length));
          const block = /^\d+$/.test(id) ? node.chain.blockAt(Number(id)) : node.chain.blocks.find((b) => b.hash === id);
          if (!block) return json({ error: 'block not found' }, 404);
          return json({ ...blockToJSON(block), size: block.txs.reduce((sum, tx) => sum + tx.signature.length + tx.publicKey.length, 0) });
        }

        if (request.method === 'GET' && path.startsWith('/api/tx/')) {
          const id = decodeURIComponent(path.slice('/api/tx/'.length));
          const found = node.chain.findTransaction(id);
          if (!found) {
            const pending = node.mempool.list().find((entry) => entry.tx.id === id);
            if (pending) return json({ status: 'pending', transaction: txToJSON(pending.tx) });
            return json({ error: 'transaction not found' }, 404);
          }
          return json({
            status: 'finalised',
            blockHeight: found.block.header.height,
            blockHash: found.block.hash,
            transaction: txToJSON(found.tx),
          });
        }

        if (request.method === 'GET' && path.startsWith('/api/account/')) {
          const address = decodeURIComponent(path.slice('/api/account/'.length));
          const account = node.chain.ledger.getAccount(address);
          const history = [];
          let count = 0;
          for (let height = node.chain.height; height >= 0 && count < 50; height--) {
            const block = node.chain.blockAt(height);
            if (!block) continue;
            for (const tx of block.txs) {
              if (tx.from === address || tx.to === address) {
                history.push({
                  height: block.header.height,
                  hash: tx.id,
                  from: tx.from,
                  to: tx.to,
                  amount: formatQvx(tx.amount),
                  fee: formatQvx(tx.fee),
                  direction: tx.from === address ? 'out' : 'in',
                });
                count += 1;
                if (count >= 50) break;
              }
            }
          }
          return json({
            address,
            balance: account.balance.toString(),
            balanceQvx: formatQvx(account.balance),
            nonce: account.nonce,
            nextNonce: account.nonce,
            history,
          });
        }

        if (request.method === 'GET' && path === '/api/transactions') {
          const limit = Math.min(Number(url.searchParams.get('limit') ?? 25) || 25, 100);
          const transactions = [];
          for (let height = node.chain.height; height >= 0 && transactions.length < limit; height--) {
            const block = node.chain.blockAt(height);
            if (!block) continue;
            for (const tx of block.txs) {
              if (transactions.length >= limit) break;
              transactions.push({
                id: tx.id,
                height: block.header.height,
                blockHash: block.hash,
                timestamp: block.header.timestamp,
                from: tx.from,
                to: tx.to,
                amount: formatQvx(tx.amount),
                fee: formatQvx(tx.fee),
                status: 'finalised',
              });
            }
          }
          for (const entry of node.mempool.list()) {
            if (transactions.length >= limit) break;
            transactions.push({
              id: entry.tx.id,
              height: null,
              blockHash: null,
              timestamp: entry.receivedAt,
              from: entry.tx.from,
              to: entry.tx.to,
              amount: formatQvx(entry.tx.amount),
              fee: formatQvx(entry.tx.fee),
              status: 'pending',
            });
          }
          return json({ count: transactions.length, transactions });
        }

        if (request.method === 'GET' && path === '/api/supply') {
          const total = node.chain.ledger.totalSupply;
          return json({
            totalBaseUnits: total.toString(),
            totalQvx: formatQvx(total),
            // v0 has no locks, vesting or burn address, so everything minted in genesis
            // is in circulation. When that changes, this field must change with it.
            circulatingBaseUnits: total.toString(),
            circulatingQvx: formatQvx(total),
            blockRewardBaseUnits: node.chain.params.blockReward.toString(),
            note: 'Test coins only. The supply is fixed by the genesis allocations unless blockReward is non-zero.',
          });
        }

        if (request.method === 'GET' && path === '/api/network') {
          const history = node.engine.commitHistory.slice(-200);
          const blockTimes: number[] = [];
          for (let height = Math.max(1, node.chain.height - 50); height <= node.chain.height; height++) {
            const block = node.chain.blockAt(height);
            const parent = node.chain.blockAt(height - 1);
            if (block && parent) blockTimes.push(block.header.timestamp - parent.header.timestamp);
          }
          const average = (values: number[]): number =>
            values.length === 0 ? 0 : Math.round(values.reduce((sum, value) => sum + value, 0) / values.length);
          let txCount = 0;
          for (const block of node.chain.blocks) txCount += block.txs.length;
          return json({
            chainId: node.chain.chainId,
            genesisHash: node.chain.genesis.hash,
            height: node.chain.height,
            headHash: node.chain.head.hash,
            stateRoot: node.chain.ledger.stateRoot(),
            totalTransactions: txCount,
            averageBlockTimeMs: average(blockTimes),
            lastBlockTimeMs: blockTimes.length > 0 ? blockTimes[blockTimes.length - 1] : null,
            validators: node.validatorSet.size,
            totalPower: node.validatorSet.totalPower,
            threshold: node.validatorSet.threshold,
            mempool: node.mempool.size,
            peers: node.transport.peerCount(),
            transport: node.transport.describe(),
            consensus: { step: node.engine.currentStep, round: node.engine.currentRound, stats: node.engine.stats() },
            finalitySamples: history.map((entry) => ({ height: entry.height, round: entry.round, latencyMs: entry.finalityLatencyMs })),
            experimental: true,
          });
        }

        if (request.method === 'GET' && path === '/api/validators') {
          return json({
            id: node.validatorSet.id,
            threshold: node.validatorSet.threshold,
            totalPower: node.validatorSet.totalPower,
            validators: node.validatorSet.toJSON().map((validator) => ({
              ...validator,
              publicKey: `${validator.publicKey.slice(0, 24)}…`,
              isSelf: validator.address === node.wallet.address,
              isCurrentProposer: node.validatorSet.proposerFor(node.chain.height + 1, node.engine.currentRound).address === validator.address,
            })),
          });
        }

        if (request.method === 'GET' && path === '/api/mempool') {
          return json({
            size: node.mempool.size,
            transactions: node.mempool.list().map((entry) => ({
              ...txToJSON(entry.tx),
              receivedAt: entry.receivedAt,
            })),
          });
        }

        if (request.method === 'GET' && path === '/api/consensus') {
          return json({
            height: node.engine.currentHeight,
            round: node.engine.currentRound,
            step: node.engine.currentStep,
            isProposer: node.engine.isProposer,
            committed: node.engine.commitHistory.slice(-50),
            stats: node.engine.stats(),
          });
        }

        if (request.method === 'POST' && path === '/api/tx') {
          const body = await request.json().catch(() => null);
          if (!body) return json({ error: 'body must be JSON' }, 400);
          const payload = typeof body === 'object' && body !== null && 'tx' in body ? (body as { tx: unknown }).tx : body;
          let tx;
          try {
            tx = txFromJSON(payload);
          } catch (error) {
            return json({ error: (error as Error).message }, 400);
          }
          const result = node.submitTransaction(tx);
          if (!result.ok) return json({ error: result.error }, 400);
          return json({ status: 'accepted', id: tx.id });
        }

        return json({ error: 'not found' }, 404);
      } catch (error) {
        log('error', `rpc error on ${path}: ${(error as Error).message}`);
        return json({ error: 'internal error' }, 500);
      }
    },
  });

  log('info', `explorer and API on http://${hostname}:${server.port}`);
  return {
    url: `http://${hostname}:${server.port}`,
    port: server.port ?? options.port,
    stop: () => server.stop(true),
  };
}
