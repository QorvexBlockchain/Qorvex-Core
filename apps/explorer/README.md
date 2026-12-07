# QORVEX Explorer

A standalone block explorer for QORVEX. Static HTML, CSS and JavaScript — no framework, no
build step, no external assets. It reads **real data** from a QORVEX node's HTTP API and
shows an explicit "node unreachable" state instead of inventing anything.

> QORVEX is an experimental test network. Test coins have no value.

## Pages

| Route | Content |
| --- | --- |
| `#/` | dashboard: height, supply, validators, peers, mempool, latest blocks and transactions, search |
| `#/blocks` | paginated block list |
| `#/block/:height` | header, transaction list, validator finality signatures |
| `#/transactions` | recent finalised and pending transactions |
| `#/tx/:id` | amount, fee, nonce, scheme, key/signature sizes, block or pending status |
| `#/address/:addr` | balance, next nonce, recent history |
| `#/validators` | validator set, power, threshold, current proposer |
| `#/network` | chain id, genesis hash, state root, block times, finality samples |

Search accepts a block height, a block hash, a transaction hash, or a `qvx1…` address.

## Connecting to a node

The node URL is set in the header and remembered in `localStorage`. Default:
`http://127.0.0.1:8545`.

Start a local testnet first:

```bash
# in the Qorvex-Core repository
bash scripts/testnet.sh start
```

Then open the explorer (any static server works):

```bash
bun run serve          # http://127.0.0.1:4174
```

## Deploying with GitHub Pages

`.github/workflows/pages.yml` deploys the site on every push to `main`:

1. Repository **Settings → Pages → Build and deployment → Source: GitHub Actions**.
2. Push to `main`.

Expected URL: `https://qorvexblockchain.github.io/Qorvex-Explorer/`

### Limitation you must know

GitHub Pages serves **static files only**. It cannot run a QORVEX node, so the deployed page
has no chain data of its own. It talks to whatever node URL you enter. Two consequences:

- Visitors must supply a reachable RPC endpoint; the default is your own machine.
- Browsers may refuse to let an HTTPS page (`github.io`) fetch `http://127.0.0.1` (mixed
  content). If that happens, either run this explorer locally, or expose the node's API over
  HTTPS behind a reverse proxy. The node's API is read-only apart from accepting signed
  transactions, but a public endpoint still needs rate limiting and restricted CORS first.

## Development

```bash
bun run serve     # http://127.0.0.1:4174, no build step
```

Files: `index.html`, `assets/styles.css`, `assets/app.js`. That is the whole application.
