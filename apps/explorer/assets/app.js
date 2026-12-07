/* QORVEX Explorer — plain browser JavaScript, no build step, no dependencies.
 *
 * It talks to a QORVEX node's read-only HTTP API. It NEVER invents data: when the node
 * is unreachable the page says so and shows nothing instead of sample blocks.
 *
 * The RPC endpoint can be changed in the header and is remembered in localStorage,
 * which is how a GitHub Pages deployment can point at a node running elsewhere.
 */
'use strict';

const DEFAULT_RPC = 'http://127.0.0.1:8545';
const STORAGE_KEY = 'qorvex.explorer.rpc';
const REFRESH_MS = 5000;

const state = {
  rpc: (localStorage.getItem(STORAGE_KEY) || DEFAULT_RPC).replace(/\/$/, ''),
  timer: null,
  loading: false,
};

const view = document.getElementById('view');
const banner = document.getElementById('banner');
const rpcInput = document.getElementById('rpc-input');
const nav = document.getElementById('nav');

/* ------------------------------------------------------------------ helpers */

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function short(value, head = 10, tail = 8) {
  const text = String(value ?? '');
  if (text.length <= head + tail + 1) return text;
  return text.slice(0, head) + '…' + text.slice(-tail);
}

function hashLink(value, type) {
  if (!value) return '<span class="muted">—</span>';
  const route = type === 'tx' ? 'tx' : 'block';
  return `<a class="hash" href="#/${route}/${encodeURIComponent(value)}" title="${escapeHtml(value)}">${escapeHtml(short(value))}</a>`;
}

function addressLink(value) {
  if (!value) return '<span class="muted">—</span>';
  return `<a class="hash" href="#/address/${encodeURIComponent(value)}" title="${escapeHtml(value)}">${escapeHtml(short(value, 12, 8))}</a>`;
}

function formatQvx(value) {
  if (value === null || value === undefined) return '—';
  const text = String(value);
  const [whole, fraction = ''] = text.split('.');
  const withSeparators = Number(whole).toLocaleString('en-US');
  return fraction ? `${withSeparators}.${fraction}` : withSeparators;
}

function timeAgo(timestamp) {
  if (!timestamp) return '—';
  const seconds = Math.max(0, Math.round((Date.now() - Number(timestamp)) / 1000));
  if (seconds < 1) return 'just now';
  if (seconds < 60) return `${seconds}s ago`;
  if (seconds < 3600) return `${Math.round(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.round(seconds / 3600)}h ago`;
  return `${Math.round(seconds / 86400)}d ago`;
}

function timestampText(timestamp) {
  if (!timestamp) return '—';
  return new Date(Number(timestamp)).toISOString().replace('T', ' ').replace('.000Z', ' UTC');
}

function card(label, value, hint, accent) {
  return `<div class="card">
    <div class="label">${escapeHtml(label)}</div>
    <div class="value${accent ? ' accent' : ''}">${escapeHtml(value)}</div>
    ${hint ? `<div class="hint">${escapeHtml(hint)}</div>` : ''}
  </div>`;
}

function panel(title, body, right = '') {
  return `<section class="panel">
    <div class="panel-head"><h2>${escapeHtml(title)}</h2>${right}</div>
    ${body}
  </section>`;
}

function showBanner(message, kind = 'warn') {
  banner.hidden = false;
  banner.className = `banner${kind === 'error' ? ' error' : ''}`;
  banner.innerHTML = message;
}

function hideBanner() {
  banner.hidden = true;
  banner.innerHTML = '';
}

async function api(path) {
  const response = await fetch(state.rpc + path, {
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(7000),
  });
  const data = await response.json().catch(() => ({ error: `invalid JSON from node (HTTP ${response.status})` }));
  if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
  return data;
}

function offlineNotice(error) {
  return `<strong>The node at <code>${escapeHtml(state.rpc)}</code> could not be reached.</strong>
    <br />${escapeHtml(error.message || String(error))}
    <br />Start a local testnet with <code>bash scripts/testnet.sh start</code>, or paste a different
    node URL in the header and press Connect. This explorer only ever shows data a node actually returned.`;
}

function setActiveNav(route) {
  for (const link of nav.querySelectorAll('a')) {
    const target = link.getAttribute('data-route');
    const active = route === target || (target !== '/' && route.startsWith(target));
    link.classList.toggle('active', active);
  }
}

/* -------------------------------------------------------------------- router */

function currentRoute() {
  const raw = location.hash.replace(/^#/, '') || '/';
  return raw.startsWith('/') ? raw : `/${raw}`;
}

async function render() {
  const route = currentRoute();
  const parts = route.split('/').filter(Boolean);
  setActiveNav(`/${parts[0] || ''}`);
  clearTimeout(state.timer);
  try {
    if (parts.length === 0) {
      await renderDashboard();
    } else if (parts[0] === 'blocks') {
      await renderBlocks(parts[1] === undefined ? null : Number(parts[1]));
    } else if (parts[0] === 'block') {
      await renderBlock(parts[1]);
    } else if (parts[0] === 'transactions') {
      await renderTransactions();
    } else if (parts[0] === 'tx') {
      await renderTransaction(parts[1]);
    } else if (parts[0] === 'address') {
      await renderAddress(parts[1]);
    } else if (parts[0] === 'validators') {
      await renderValidators();
    } else if (parts[0] === 'network') {
      await renderNetwork();
    } else {
      view.innerHTML = `<div class="panel"><h1>Not found</h1><p class="subtle">No such page: ${escapeHtml(route)}</p></div>`;
    }
  } catch (error) {
    hideBanner();
    view.innerHTML = panel('Cannot reach the node', `<p class="empty">${offlineNotice(error)}</p>`);
    showBanner(offlineNotice(error), 'error');
  }
}

function scheduleRefresh(ms = REFRESH_MS) {
  clearTimeout(state.timer);
  state.timer = setTimeout(() => {
    if (!document.hidden) render();
  }, ms);
}

/* ----------------------------------------------------------------- dashboard */

async function renderDashboard() {
  const [status, blocks, transactions, supply] = await Promise.all([
    api('/api/status'),
    api('/api/blocks?limit=8'),
    api('/api/transactions?limit=8'),
    api('/api/supply'),
  ]);
  hideBanner();

  const cards = [
    card('Block height', String(status.height), 'finalised blocks', true),
    card('Total supply', `${formatQvx(supply.totalQvx)} QVX`, 'test coins'),
    card('Validators', `${status.validatorSetSize}`, `threshold ${status.threshold} of ${status.totalPower} power`),
    card('Mempool', String(status.mempool), 'waiting transactions'),
    card('Peers', String(status.peers), status.transport),
    card('Consensus', `${status.step}`, `round ${status.round}`),
  ].join('');

  const search = `<form class="search" id="search-form">
      <input id="search-input" placeholder="Search block height, block hash, transaction hash or qvx1… address" autocomplete="off" spellcheck="false" />
      <button class="btn" type="submit">Search</button>
    </form>`;

  view.innerHTML = `
    <div class="page-head">
      <div>
        <h1>Chain overview</h1>
        <div class="subtle">${escapeHtml(status.chainId)} · live data from ${escapeHtml(state.rpc)}</div>
      </div>
      <a class="badge ok" href="#/network">node online</a>
    </div>
    <div class="cards">${cards}</div>
    ${panel('Search', search)}
    ${panel('Latest blocks', blocksTable(blocks.blocks), '<a class="tag" href="#/blocks">view all →</a>')}
    ${panel('Latest transactions', transactionsTable(transactions.transactions), '<a class="tag" href="#/transactions">view all →</a>')}
  `;

  document.getElementById('search-form').addEventListener('submit', onSearch);
  scheduleRefresh();
}

function onSearch(event) {
  event.preventDefault();
  const query = document.getElementById('search-input').value.trim();
  if (!query) return;
  if (/^\d+$/.test(query)) {
    location.hash = `#/block/${query}`;
  } else if (query.startsWith('qvx1')) {
    location.hash = `#/address/${query}`;
  } else if (/^[0-9a-f]{64}$/.test(query)) {
    // A 64-hex string is a transaction id or a block hash; try the transaction first.
    location.hash = `#/tx/${query}`;
  } else {
    location.hash = `#/block/${encodeURIComponent(query)}`;
  }
}

/* -------------------------------------------------------------------- tables */

function blocksTable(blocks) {
  if (!blocks || blocks.length === 0) return '<p class="empty">No blocks yet. Submit a transaction to the node to produce one.</p>';
  return `<div class="table-wrap"><table>
    <thead><tr><th>Height</th><th>Block hash</th><th class="num">Txs</th><th>Proposer</th><th>Age</th><th class="num">Commits</th></tr></thead>
    <tbody>
      ${blocks
        .map(
          (block) => `<tr>
            <td><a href="#/block/${block.height}">${block.height}</a></td>
            <td>${hashLink(block.hash, 'block')}</td>
            <td class="num">${block.txs}</td>
            <td>${addressLink(block.proposer)}</td>
            <td class="muted">${escapeHtml(timeAgo(block.timestamp))}</td>
            <td class="num muted">${block.commits ?? 0}</td>
          </tr>`,
        )
        .join('')}
    </tbody>
  </table></div>`;
}

function transactionsTable(transactions) {
  if (!transactions || transactions.length === 0) return '<p class="empty">No transactions yet.</p>';
  return `<div class="table-wrap"><table>
    <thead><tr><th>Transaction</th><th>From</th><th>To</th><th class="num">Amount</th><th class="num">Fee</th><th>Block</th><th>Status</th></tr></thead>
    <tbody>
      ${transactions
        .map(
          (tx) => `<tr>
            <td>${hashLink(tx.id, 'tx')}</td>
            <td>${addressLink(tx.from)}</td>
            <td>${addressLink(tx.to)}</td>
            <td class="num">${formatQvx(tx.amount)}</td>
            <td class="num muted">${formatQvx(tx.fee)}</td>
            <td>${tx.height === null ? '<span class="muted">—</span>' : `<a href="#/block/${tx.height}">${tx.height}</a>`}</td>
            <td><span class="badge ${tx.status === 'finalised' ? 'ok' : 'pending'}">${escapeHtml(tx.status)}</span></td>
          </tr>`,
        )
        .join('')}
    </tbody>
  </table></div>`;
}

/* -------------------------------------------------------------------- blocks */

async function renderBlocks(fromHeight) {
  const status = await api('/api/status');
  const head = status.height;
  const top = fromHeight === null || Number.isNaN(fromHeight) ? head : Math.min(fromHeight, head);
  const page = await api(`/api/blocks?limit=20&from=${top}`);
  hideBanner();

  const newest = page.blocks.length > 0 ? page.blocks[0].height : top;
  const oldest = page.blocks.length > 0 ? page.blocks[page.blocks.length - 1].height : top;
  const pager = `<div class="pager">
      ${newest < head ? `<a href="#/blocks/${Math.min(head, newest + 20)}">← newer</a>` : ''}
      ${oldest > 0 ? `<a href="#/blocks/${Math.max(0, oldest - 1)}">older →</a>` : ''}
    </div>`;

  view.innerHTML = `
    <div class="page-head"><h1>Blocks</h1><span class="subtle">showing ${oldest}–${newest} of ${head}</span></div>
    ${panel(`Blocks ${oldest}–${newest}`, blocksTable(page.blocks) + pager)}
  `;
  scheduleRefresh();
}

async function renderBlock(id) {
  if (!id) throw new Error('block id is missing');
  const block = await api(`/api/block/${encodeURIComponent(id)}`);
  hideBanner();
  const header = block.header;

  const kv = `<div class="kv">
    <div class="k">Height</div><div class="v">${header.height}</div>
    <div class="k">Block hash</div><div class="v">${escapeHtml(block.hash)}</div>
    <div class="k">Parent hash</div><div class="v">${hashLink(header.parentHash, 'block')}</div>
    <div class="k">Merkle root (txs)</div><div class="v">${escapeHtml(header.txRoot)}</div>
    <div class="k">State root</div><div class="v">${escapeHtml(header.stateRoot)}</div>
    <div class="k">Proposer</div><div class="v">${addressLink(header.proposer)}</div>
    <div class="k">Consensus round</div><div class="v">${header.round}</div>
    <div class="k">Timestamp</div><div class="v">${escapeHtml(timestampText(header.timestamp))}</div>
    <div class="k">Transactions</div><div class="v">${block.txs.length}</div>
    <div class="k">Finality signatures</div><div class="v">${block.commits.length}${
      block.commits.length > 0 ? ' (2/3+ validator precommits)' : ' (genesis block: no votes)'
    }</div>
  </div>`;

  const txRows =
    block.txs.length === 0
      ? '<p class="empty">This block contains no transactions (genesis).</p>'
      : `<div class="table-wrap"><table>
          <thead><tr><th>Transaction</th><th>From</th><th>To</th><th class="num">Amount</th><th class="num">Fee</th><th class="num">Nonce</th></tr></thead>
          <tbody>${block.txs
            .map(
              (tx) => `<tr>
                <td>${hashLink(tx.id, 'tx')}</td>
                <td>${addressLink(tx.from)}</td>
                <td>${addressLink(tx.to)}</td>
                <td class="num">${formatQvx(tx.amount)}</td>
                <td class="num muted">${formatQvx(tx.fee)}</td>
                <td class="num">${tx.nonce}</td>
              </tr>`,
            )
            .join('')}</tbody>
        </table></div>`;

  const commits =
    block.commits.length === 0
      ? ''
      : panel(
          'Validator signatures',
          `<div class="table-wrap"><table>
            <thead><tr><th>Validator</th><th>Scheme</th><th>Round</th><th>Signature</th></tr></thead>
            <tbody>${block.commits
              .map(
                (commit) => `<tr>
                  <td>${addressLink(commit.validator)}</td>
                  <td class="muted">${escapeHtml(commit.scheme)}</td>
                  <td class="num">${commit.round}</td>
                  <td><span class="hash">${escapeHtml(short(commit.signature, 16, 10))}</span></td>
                </tr>`,
              )
              .join('')}</tbody></table></div>`,
        );

  view.innerHTML = `
    <div class="page-head"><h1>Block ${header.height}</h1><span class="subtle">${escapeHtml(timeAgo(header.timestamp))}</span></div>
    ${panel('Header', kv)}
    ${panel('Transactions', txRows)}
    ${commits}
  `;
  scheduleRefresh(8000);
}

/* -------------------------------------------------------------- transactions */

async function renderTransactions() {
  const page = await api('/api/transactions?limit=50');
  hideBanner();
  view.innerHTML = `
    <div class="page-head"><h1>Transactions</h1><span class="subtle">${page.count} most recent, newest first</span></div>
    ${panel('Recent transactions', transactionsTable(page.transactions))}
  `;
  scheduleRefresh();
}

async function renderTransaction(id) {
  if (!id) throw new Error('transaction id is missing');
  const result = await api(`/api/tx/${encodeURIComponent(id)}`);
  hideBanner();
  const tx = result.transaction;

  const kv = `<div class="kv">
    <div class="k">Transaction id</div><div class="v">${escapeHtml(tx.id)}</div>
    <div class="k">Status</div><div class="v"><span class="badge ${result.status === 'finalised' ? 'ok' : 'pending'}">${escapeHtml(result.status)}</span></div>
    <div class="k">Block</div><div class="v">${
      result.blockHeight === undefined
        ? '<span class="muted">not in a block yet (in the mempool)</span>'
        : `<a href="#/block/${result.blockHeight}">${result.blockHeight}</a>`
    }</div>
    <div class="k">From</div><div class="v">${addressLink(tx.from)}</div>
    <div class="k">To</div><div class="v">${addressLink(tx.to)}</div>
    <div class="k">Amount</div><div class="v">${formatQvx(tx.amount)} QVX</div>
    <div class="k">Fee</div><div class="v">${formatQvx(tx.fee)} QVX</div>
    <div class="k">Sender nonce</div><div class="v">${tx.nonce}</div>
    <div class="k">Signature scheme</div><div class="v">${escapeHtml(tx.scheme)}</div>
    <div class="k">Public key</div><div class="v">${escapeHtml(short(tx.publicKey, 40, 16))} <span class="muted">(${tx.publicKey.length / 2} bytes)</span></div>
    <div class="k">Signature</div><div class="v">${escapeHtml(short(tx.signature, 40, 16))} <span class="muted">(${tx.signature.length / 2} bytes)</span></div>
    <div class="k">Memo</div><div class="v">${tx.memo ? escapeHtml(tx.memo) : '<span class="muted">none</span>'}</div>
    <div class="k">Chain id</div><div class="v">${escapeHtml(tx.chainId)}</div>
  </div>`;

  view.innerHTML = `
    <div class="page-head"><h1>Transaction</h1><span class="subtle">${escapeHtml(short(tx.id, 18, 10))}</span></div>
    ${panel('Details', kv)}
    <p class="subtle">Amounts and memos are <strong>public</strong> in this version. QORVEX does not yet hide
    transaction values; see the privacy documentation for what is still missing.</p>
  `;
  scheduleRefresh(8000);
}

/* ------------------------------------------------------------------- address */

async function renderAddress(address) {
  if (!address || !address.startsWith('qvx1')) throw new Error('that does not look like a QORVEX address');
  const account = await api(`/api/account/${encodeURIComponent(address)}`);
  hideBanner();

  const kv = `<div class="kv">
    <div class="k">Address</div><div class="v">${escapeHtml(account.address)}</div>
    <div class="k">Balance</div><div class="v">${formatQvx(account.balanceQvx)} QVX <span class="muted">(${escapeHtml(account.balance)} base units)</span></div>
    <div class="k">Next nonce</div><div class="v">${account.nextNonce}</div>
  </div>`;

  const history =
    account.history.length === 0
      ? '<p class="empty">No transactions for this address yet.</p>'
      : `<div class="table-wrap"><table>
          <thead><tr><th>Transaction</th><th>Direction</th><th>Counterparty</th><th class="num">Amount</th><th>Block</th></tr></thead>
          <tbody>${account.history
            .map(
              (entry) => `<tr>
                <td>${hashLink(entry.hash, 'tx')}</td>
                <td><span class="badge ${entry.direction === 'in' ? 'ok' : ''}">${entry.direction === 'in' ? 'received' : 'sent'}</span></td>
                <td>${addressLink(entry.direction === 'in' ? entry.from : entry.to)}</td>
                <td class="num">${formatQvx(entry.amount)}</td>
                <td><a href="#/block/${entry.height}">${entry.height}</a></td>
              </tr>`,
            )
            .join('')}</tbody></table></div>`;

  view.innerHTML = `
    <div class="page-head"><h1>Address</h1><span class="subtle">${escapeHtml(short(address, 16, 10))}</span></div>
    ${panel('Account', kv)}
    ${panel(`Transactions (${account.history.length})`, history)}
  `;
  scheduleRefresh(8000);
}

/* ---------------------------------------------------------------- validators */

async function renderValidators() {
  const data = await api('/api/validators');
  hideBanner();
  const rows = data.validators
    .map(
      (validator) => `<tr>
        <td>${addressLink(validator.address)} ${validator.isSelf ? '<span class="badge ok">this node</span>' : ''}</td>
        <td class="num">${validator.power}</td>
        <td class="muted">${escapeHtml(validator.scheme)}</td>
        <td><span class="hash">${escapeHtml(short(validator.publicKey, 20, 8))}</span></td>
        <td>${validator.isCurrentProposer ? '<span class="badge ok">proposer</span>' : '<span class="muted">—</span>'}</td>
      </tr>`,
    )
    .join('');

  view.innerHTML = `
    <div class="page-head"><h1>Validators</h1><span class="subtle">${data.validators.length} validators, ${data.totalPower} total power</span></div>
    <div class="cards">
      ${card('Finality threshold', `${data.threshold}`, 'power needed to commit (>2/3)')}
      ${card('Validator set hash', short(data.id, 12, 6), 'committed set identifier')}
    </div>
    ${panel(
      'Validator set',
      `<div class="table-wrap"><table>
        <thead><tr><th>Address</th><th class="num">Power</th><th>Signature scheme</th><th>Public key</th><th>Next proposer</th></tr></thead>
        <tbody>${rows}</tbody>
      </table></div>`,
    )}
    <p class="subtle">In this prototype the validator set comes from the genesis file. There is no staking,
    delegation or slashing yet, and all validators on a local testnet are controlled by one person.</p>
  `;
  scheduleRefresh();
}

/* ------------------------------------------------------------------- network */

async function renderNetwork() {
  const [network, supply, status] = await Promise.all([api('/api/network'), api('/api/supply'), api('/api/status')]);
  hideBanner();

  const stats = network.consensus.stats;
  const kv = `<div class="kv">
    <div class="k">Chain id</div><div class="v">${escapeHtml(network.chainId)}</div>
    <div class="k">Genesis hash</div><div class="v">${hashLink(network.genesisHash, 'block')}</div>
    <div class="k">Height</div><div class="v">${network.height}</div>
    <div class="k">Head hash</div><div class="v">${escapeHtml(network.headHash)}</div>
    <div class="k">State root</div><div class="v">${escapeHtml(network.stateRoot)}</div>
    <div class="k">Total transactions</div><div class="v">${network.totalTransactions}</div>
    <div class="k">Average block time</div><div class="v">${network.averageBlockTimeMs} ms</div>
    <div class="k">Last block time</div><div class="v">${network.lastBlockTimeMs ?? '—'} ms</div>
    <div class="k">Total supply</div><div class="v">${formatQvx(supply.totalQvx)} QVX</div>
    <div class="k">Circulating supply</div><div class="v">${formatQvx(supply.circulatingQvx)} QVX</div>
    <div class="k">Mempool</div><div class="v">${network.mempool}</div>
    <div class="k">Peers</div><div class="v">${network.peers} <span class="muted">(${escapeHtml(network.transport)})</span></div>
    <div class="k">Consensus</div><div class="v">${escapeHtml(network.consensus.step)} · round ${network.consensus.round}</div>
    <div class="k">Blocks finalised (session)</div><div class="v">${stats.heights} in ${stats.rounds} rounds</div>
    <div class="k">Finality latency</div><div class="v">avg ${stats.avgFinalityMs} ms · worst ${stats.maxFinalityMs} ms</div>
    <div class="k">Node uptime step</div><div class="v">${escapeHtml(status.step)}</div>
  </div>`;

  const finality =
    network.finalitySamples.length === 0
      ? '<p class="empty">No blocks finalised by this node since it started.</p>'
      : `<div class="table-wrap"><table>
          <thead><tr><th class="num">Height</th><th class="num">Round</th><th class="num">Latency</th></tr></thead>
          <tbody>${network.finalitySamples
            .slice(-20)
            .reverse()
            .map((sample) => `<tr><td class="num">${sample.height}</td><td class="num">${sample.round}</td><td class="num">${sample.latencyMs} ms</td></tr>`)
            .join('')}</tbody></table></div>`;

  view.innerHTML = `
    <div class="page-head"><h1>Network</h1><span class="subtle">measured on this node, right now</span></div>
    ${panel('Chain', kv)}
    ${panel('Recent finality', finality)}
    <p class="subtle">These numbers come from the node you are connected to. Different nodes can report slightly
    different finality timings because latency is measured on each machine's own clock.</p>
  `;
  scheduleRefresh();
}

/* ---------------------------------------------------------------------- boot */

rpcInput.value = state.rpc;
document.getElementById('rpc-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const value = rpcInput.value.trim().replace(/\/$/, '');
  if (!value) return;
  state.rpc = value;
  localStorage.setItem(STORAGE_KEY, value);
  render();
});

window.addEventListener('hashchange', render);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) render();
});
render();
