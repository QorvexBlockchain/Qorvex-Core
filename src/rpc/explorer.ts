/**
 * The QORVEX explorer page. A single static HTML document, served by the node's RPC
 * server. No build step, no framework, no external assets: it works offline.
 */

export const EXPLORER_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>QORVEX · block explorer</title>
<style>
  :root {
    --bg: #070a0c;
    --panel: #0e1418;
    --line: #1d2a30;
    --text: #d7e5e9;
    --muted: #7d9199;
    --accent: #5ef2c4;
    --warn: #ffb86b;
    --mono: ui-monospace, SFMono-Regular, "Cascadia Mono", Consolas, monospace;
  }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--bg); color: var(--text); font-family: var(--mono); font-size: 14px; }
  header { padding: 22px 28px; border-bottom: 1px solid var(--line); display: flex; align-items: baseline; gap: 16px; flex-wrap: wrap; }
  h1 { font-size: 20px; letter-spacing: 0.3em; margin: 0; color: var(--accent); }
  header .tag { color: var(--muted); font-size: 12px; }
  main { padding: 24px 28px 60px; max-width: 1180px; margin: 0 auto; display: grid; gap: 20px; }
  .cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(160px, 1fr)); gap: 12px; }
  .card { background: var(--panel); border: 1px solid var(--line); border-radius: 10px; padding: 14px 16px; }
  .card .label { color: var(--muted); font-size: 11px; text-transform: uppercase; letter-spacing: 0.12em; }
  .card .value { font-size: 22px; margin-top: 6px; color: var(--text); }
  .card .value.accent { color: var(--accent); }
  .panel { background: var(--panel); border: 1px solid var(--line); border-radius: 12px; padding: 18px 20px; }
  .panel h2 { margin: 0 0 14px; font-size: 13px; letter-spacing: 0.16em; text-transform: uppercase; color: var(--muted); }
  table { width: 100%; border-collapse: collapse; font-size: 13px; }
  th { text-align: left; color: var(--muted); font-weight: 400; font-size: 11px; text-transform: uppercase; letter-spacing: 0.1em; padding: 6px 8px; border-bottom: 1px solid var(--line); }
  td { padding: 8px; border-bottom: 1px solid rgba(29,42,48,0.6); vertical-align: top; }
  tr:last-child td { border-bottom: none; }
  a { color: var(--accent); text-decoration: none; }
  a:hover { text-decoration: underline; }
  code, .mono { font-family: var(--mono); }
  .muted { color: var(--muted); }
  .trunc { max-width: 320px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; display: inline-block; vertical-align: bottom; }
  input, textarea, button { font-family: var(--mono); font-size: 13px; background: #0a1013; color: var(--text); border: 1px solid var(--line); border-radius: 8px; padding: 10px 12px; }
  input:focus, textarea:focus { outline: 1px solid var(--accent); }
  button { background: var(--accent); color: #04110d; border: none; font-weight: 700; cursor: pointer; padding: 10px 18px; }
  button:hover { filter: brightness(1.1); }
  .row { display: flex; gap: 10px; flex-wrap: wrap; }
  .row input { flex: 1 1 340px; }
  textarea { width: 100%; min-height: 110px; }
  pre { background: #0a1013; border: 1px solid var(--line); border-radius: 8px; padding: 14px; overflow: auto; max-height: 420px; font-size: 12px; margin: 12px 0 0; }
  .hint { color: var(--muted); font-size: 12px; line-height: 1.6; }
  .status-dot { display: inline-block; width: 8px; height: 8px; border-radius: 50%; background: var(--accent); margin-right: 8px; }
  .error { color: #ff7a7a; }
</style>
</head>
<body>
<header>
  <h1>QORVEX</h1>
  <span class="tag"><span class="status-dot"></span>local experimental chain · test coins only</span>
</header>
<main>
  <section class="cards" id="cards"></section>

  <section class="panel">
    <h2>Look up</h2>
    <form class="row" id="search-form">
      <input id="search-input" placeholder="block height, block/tx hash, or qvx1… address" autocomplete="off" />
      <button type="submit">Search</button>
    </form>
    <pre id="search-result" hidden></pre>
  </section>

  <section class="panel">
    <h2>Latest blocks</h2>
    <table>
      <thead><tr><th>Height</th><th>Hash</th><th>Txs</th><th>Proposer</th><th>Age</th><th>Commits</th></tr></thead>
      <tbody id="blocks"><tr><td colspan="6" class="muted">loading…</td></tr></tbody>
    </table>
  </section>

  <section class="panel">
    <h2>Broadcast a signed transaction</h2>
    <p class="hint">
      Paste the JSON printed by <code>bun run qvx send --offline</code>. The node verifies the
      post-quantum signature and the sender's balance before it reaches the mempool.
      Never paste a secret key here: this page only ever needs public signed data.
    </p>
    <textarea id="tx-input" placeholder='{ "version": 1, "chainId": "qorvex-testnet-1", ... }'></textarea>
    <div class="row" style="margin-top:10px"><button id="tx-submit">Broadcast</button></div>
    <pre id="tx-result" hidden></pre>
  </section>
</main>
<script>
  const $ = (id) => document.getElementById(id);

  async function api(path, options) {
    const response = await fetch(path, options);
    const data = await response.json().catch(() => ({ error: 'invalid JSON response' }));
    if (!response.ok) throw new Error(data.error || ('HTTP ' + response.status));
    return data;
  }

  function short(value, head, tail) {
    head = head || 10; tail = tail || 8;
    if (!value) return '';
    if (value.length <= head + tail + 1) return value;
    return value.slice(0, head) + '…' + value.slice(-tail);
  }

  function age(timestamp) {
    const seconds = Math.max(0, (Date.now() - timestamp) / 1000);
    if (seconds < 1) return 'now';
    if (seconds < 60) return Math.round(seconds) + 's ago';
    if (seconds < 3600) return Math.round(seconds / 60) + 'm ago';
    return Math.round(seconds / 3600) + 'h ago';
  }

  function card(label, value, accent) {
    return '<div class="card"><div class="label">' + label + '</div><div class="value' + (accent ? ' accent' : '') + '">' + value + '</div></div>';
  }

  async function refresh() {
    try {
      const status = await api('/api/status');
      $('cards').innerHTML =
        card('Height', status.height, true) +
        card('Finality', status.step === 'commit' ? 'committing' : (status.step || 'idle')) +
        card('Supply', status.supplyQvx + ' QVX') +
        card('Validators', status.validatorSetSize + ' / thr ' + status.threshold) +
        card('Mempool', status.mempool) +
        card('Peers', status.peers);
      const blocks = await api('/api/blocks?limit=12');
      if (blocks.blocks.length === 0) {
        $('blocks').innerHTML = '<tr><td colspan="6" class="muted">genesis only, no blocks yet</td></tr>';
      } else {
        $('blocks').innerHTML = blocks.blocks.map((b) =>
          '<tr>' +
          '<td><a href="#" data-height="' + b.height + '">' + b.height + '</a></td>' +
          '<td><span class="trunc">' + b.hash + '</span></td>' +
          '<td>' + b.txs + '</td>' +
          '<td><span class="trunc">' + short(b.proposer) + '</span></td>' +
          '<td class="muted">' + age(b.timestamp) + '</td>' +
          '<td class="muted">' + (b.commits || 0) + '</td>' +
          '</tr>').join('');
      }
    } catch (error) {
      $('cards').innerHTML = '<div class="card"><div class="label">node</div><div class="value error">offline</div></div>';
    }
  }

  async function show(path) {
    const result = $('search-result');
    result.hidden = false;
    result.textContent = 'loading…';
    try {
      const data = await api(path);
      result.textContent = JSON.stringify(data, null, 2);
      result.classList.remove('error');
    } catch (error) {
      result.textContent = String(error.message || error);
      result.classList.add('error');
    }
  }

  $('search-form').addEventListener('submit', (event) => {
    event.preventDefault();
    const query = $('search-input').value.trim();
    if (!query) return;
    if (/^\\d+$/.test(query)) return show('/api/block/' + query);
    if (query.startsWith('qvx1')) return show('/api/account/' + encodeURIComponent(query));
    if (/^[0-9a-f]{64}$/.test(query)) return show('/api/tx/' + query);
    show('/api/block/' + encodeURIComponent(query));
  });

  $('blocks').addEventListener('click', (event) => {
    const height = event.target && event.target.getAttribute && event.target.getAttribute('data-height');
    if (!height) return;
    event.preventDefault();
    $('search-input').value = height;
    show('/api/block/' + height);
  });

  $('tx-submit').addEventListener('click', async () => {
    const result = $('tx-result');
    result.hidden = false;
    const raw = $('tx-input').value.trim();
    if (!raw) return;
    try {
      const parsed = JSON.parse(raw);
      const payload = parsed.tx ? parsed : { tx: parsed };
      const response = await api('/api/tx', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) });
      result.textContent = 'accepted: ' + response.id;
      result.classList.remove('error');
      setTimeout(refresh, 1500);
    } catch (error) {
      result.textContent = 'rejected: ' + (error.message || error);
      result.classList.add('error');
    }
  });

  refresh();
  setInterval(refresh, 2000);
</script>
</body>
</html>
`;
