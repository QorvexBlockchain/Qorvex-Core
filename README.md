# QORVEX

An experimental **post-quantum Layer 1 blockchain prototype** that runs on your own
computer with zero budget, test coins, and no mining.

> **Status: prototype. Test coins only. Not audited.**
> Nothing here is safe for real money. "Post-quantum" means it uses algorithms designed
> to resist quantum computers; it does **not** mean unbreakable, and it does not mean the
> code has been reviewed by cryptographers. See [docs/SECURITY.md](docs/SECURITY.md).

## What QORVEX is

| Principle | How this prototype does it |
| --- | --- |
| **Post-quantum security** | ML-DSA-65 (NIST FIPS 204) signatures, SHA3-256 (FIPS 202) hashing, ML-KEM-768 (FIPS 203) for encrypted peer links |
| **Privacy-focused (in progress)** | Pedersen commitments on ristretto255 implemented and tested; confidential transactions are **not** enabled and are not claimed |
| **No proof-of-work** | Tendermint-style BFT validator consensus with 2/3+ finality |
| **Fast finality** | One round to finality; 183 ms average block-timestamp→commit in the included benchmark |

Implemented and tested in this repository:

- account-based ledger with replay protection (sequential nonces) and double-spend rejection
- canonical transaction encoding, SHA3-256 transaction ids, Merkle trees with proofs
- block creation, validation, state roots, persisted append-only block storage
- BFT consensus engine: propose → prevote → precommit, locking, round changes, message
  buffering, safe round skip, validator signature evidence
- encrypted peer-to-peer transport (ML-KEM-768 handshake + ML-DSA authentication +
  ChaCha20-Poly1305 frames), block sync, transaction gossip
- CLI node, wallet tools, block explorer served by the node
- 71 automated tests and a reproducible benchmark suite

Separate apps (each is published as its own repository):

- `apps/explorer` → **Qorvex-Explorer**: standalone static block explorer (GitHub Pages ready)
- `apps/wallet` → **Qorvex-Wallet**: browser wallet that generates and uses ML-DSA-65 keys locally

## Quick start (Windows 11, macOS, Linux)

You need [Bun](https://bun.sh) (a fast JavaScript runtime). Everything else is free and
local.

```bash
git clone <this repository>
cd qorvex
bun install

# 1. run the tests (takes ~15 s)
bun test

# 2. create a local test chain with one validator
bun run qvx init

# 3. start the validator + explorer
bun run qvx node
```

Open <http://127.0.0.1:8545> — that is the built-in explorer, reading real chain data.

In a second terminal, send test coins:

```bash
bun run qvx balance --address <address from init output>
bun run qvx send --key data/wallets/validator-0.json --to <another address> --amount 25
bun run qvx status
```

### A three-validator testnet

```bash
bash scripts/testnet.sh init      # genesis + three validator keys
bash scripts/testnet.sh start     # three real node processes on 127.0.0.1
bash scripts/testnet.sh status
bash scripts/testnet.sh logs      # Ctrl+C to stop watching
bash scripts/testnet.sh stop      # data is kept; restart resumes from disk
```

With it running, send a real transaction between two validators and watch it become final:

```bash
# print validator 1's address
bun run qvx address --key testnet-data/wallets/validator-1.json

# validator 0 pays validator 1; no --rpc needed, localhost:8545 is the default
bun run qvx send --key testnet-data/wallets/validator-0.json --to <address> --amount 42.5

bash scripts/testnet.sh status          # every node should show the same height
bun run qvx verify --dir testnet-data/nodes/node-0   # replay node 0's chain from disk
```

Explorers: <http://127.0.0.1:8545/>, <http://127.0.0.1:8546/>, <http://127.0.0.1:8547/>.

Each validator gets its **own** data directory under `testnet-data/nodes/node-N/`, with its
own copy of `genesis.json` and its own `blocks.ndjson`. They share only the genesis file
and the wallet files. Three processes appending to one block file would corrupt it — that
was a real bug found by restarting the testnet (see the development log).

**This is not decentralisation.** Three processes on one computer share one owner, one
disk and one network stack. It is a test harness for the protocol.

With an empty mempool QORVEX produces **no** blocks (there is nothing to include), so the
explorer shows `height 0` and a rising `round` number until the first transaction arrives.

## Commands

| Command | What it does |
| --- | --- |
| `bun test` | run every automated test |
| `bun run typecheck` | strict TypeScript check |
| `bun run bench` | measure crypto, blocks, consensus, sync, CPU/RSS |
| `bun run qvx init` | create genesis + validator wallets |
| `bun run qvx node` | run a validator with consensus and the explorer |
| `bun run qvx keygen` | create a wallet (`--scheme slh-dsa-sha2-128s` for the hash-based alternative) |
| `bun run qvx balance` | read a balance from disk or from a node |
| `bun run qvx send` | sign and submit a transfer (`--offline` to only sign) |
| `bun run qvx verify` | replay and re-verify the whole stored chain |
| `bun run qvx status` | ask a running node about consensus, peers and finality |
| `bun run qvx validators` | list the validator set and threshold |
| `bun run qvx help` | all flags and examples |
| `bash scripts/testnet.sh …` | init / start / stop / status / logs / clean a local testnet |
| `bun run explorer` | serve `apps/explorer` on <http://127.0.0.1:4174> |
| `bun run wallet:build` | build the browser wallet into `apps/wallet/dist` |
| `bun run wallet:dev` | build and serve the wallet on <http://127.0.0.1:4173> |
| `bun run publish:repos` | push this project to the three GitHub repositories (needs `gh`) |

## Architecture in one screen

```
wallet ──signed tx──► node RPC ──► mempool ──► proposer
                                                 │
                                    block (header + txs)
                                                 │
        ┌────────────── BFT consensus ────────────┴────────────┐
        │  propose → prevote (2/3) → precommit (2/3) → FINAL   │
        └───────────────────────┬──────────────────────────────┘
                                │ encrypted TCP (ML-KEM-768 + ChaCha20)
                          other validators
                                │
                        append-only blocks.ndjson
                                │
                        ledger replay → state root
```

Read [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the module map, and
[docs/CONSENSUS.md](docs/CONSENSUS.md) for why this consensus and what it costs.

## Security model (short version)

- **Signatures**: ML-DSA-65, verified by every node before a transaction enters a block.
  A public key must hash to the sender's address, so nobody can spend someone else's coins.
- **Replay**: the chain id is signed, and each account has a strictly increasing nonce.
- **Double spends**: a transaction is only valid at exactly the account's next nonce, so
  two competing spends cannot both land.
- **Finality**: a block is final only with >2/3 of validator power; two conflicting final
  blocks would require >1/3 of power to sign twice.
- **Peer links**: encrypted and authenticated with post-quantum primitives, but this
  handshake has not been reviewed by a cryptographer.
- **Keys on disk**: validator keys are plain JSON files. Fine for test coins, unacceptable
  for real value. The browser wallet encrypts keys with a password (PBKDF2 + AES-GCM).

Read [docs/SECURITY.md](docs/SECURITY.md) for the full list of risks and limitations.

## Privacy status

Transactions are **public**: amounts, sender, recipient, fee and memo are visible to
everyone. The project contains tested Pedersen commitments as a foundation, but there are
no range proofs, no note membership proofs and no shielded pool yet, so **no privacy is
claimed**. See [docs/PRIVACY.md](docs/PRIVACY.md).

## Repository layout

```
src/            core protocol (crypto, tx, blocks, ledger, consensus, net, rpc, cli)
tests/          automated tests
bench/          benchmark harness
scripts/        local testnet manager, repository publishing
apps/explorer/  standalone explorer (published as Qorvex-Explorer)
apps/wallet/    browser wallet (published as Qorvex-Wallet)
docs/           architecture, consensus, crypto, privacy, security, roadmap, log
BENCHMARKS.md   measured performance
```

## Explorer and wallet

Both apps are static sites that talk to a node's HTTP API; neither holds a private key.

```bash
bun run explorer      # http://127.0.0.1:4174 — enter a node URL in the header
bun run wallet:dev    # http://127.0.0.1:4173 — creates ML-DSA-65 keys in your browser
```

Start a node or the testnet first. The explorer defaults to `http://127.0.0.1:8545` and
shows an explicit "node unreachable" state rather than sample data. The wallet keeps its
key encrypted with your password in `localStorage`; it never sends the key anywhere.

GitHub Pages can host these pages but **not** a node, so a deployed explorer has no chain
data until you give it a reachable RPC endpoint (see `apps/explorer/README.md`).

## Publishing to GitHub

```bash
# once, interactive
git init -b main && git add -A && git commit -m "QORVEX prototype"
gh auth login --hostname github.com --git-protocol https --web
gh auth setup-git

# dry run first, then for real
bash scripts/publish-repos.sh --check
bash scripts/publish-repos.sh
```

The script never force-pushes. It pushes this repository as **Qorvex-Core**, then uses
`git subtree split` so `apps/explorer` and `apps/wallet` become **Qorvex-Explorer** and
**Qorvex-Wallet** with their own (real) history. It stops and tells you what to do if `gh`
is missing, not signed in, or the organisation is not visible to your account.

Workflows included: `.github/workflows/ci.yml` (typecheck, tests, wallet build, secret
check), `apps/explorer/.github/workflows/pages.yml` and
`apps/wallet/.github/workflows/pages.yml` (GitHub Pages). After the first push, set
**Settings → Pages → Source: GitHub Actions** in each app repository.

## Roadmap

Milestones, including what must happen before any public network, are in
[docs/ROADMAP.md](docs/ROADMAP.md). The short version: on-chain validator membership and
slashing, a real authenticated state trie, incremental state snapshots, confidential
transactions with range proofs, independent cryptographic review, and a public testnet
with external validators.

## License

MIT. See [LICENSE](LICENSE).
