# Architecture

QORVEX is a single TypeScript codebase that runs on Bun. There is no framework magic:
each module has one job and can be read on its own.

## Module map

```
src/
  core/
    bytes.ts      deterministic big-endian encoding + hex helpers (consensus-critical)
    hash.ts       SHA3-256 with tagged domain separation
    amount.ts     exact integer amounts (6 decimals, never floating point)
  crypto/
    signature.ts  FIPS 204 / FIPS 205 scheme registry with strict size checks
    wallet.ts     keygen from a seed, address derivation, wallet files
  tx/
    transaction.ts  canonical body encoding, tx id, signing digest, verification
    mempool.ts      fee-ordered, nonce-per-sender waiting room (policy, not consensus)
  block/
    merkle.ts     SHA3 Merkle tree with proofs
    block.ts      header encoding, block hash, vote/proposal digests, validation
  state/
    ledger.ts     accounts, nonces, balances, fees, atomic block application, state root
  chain/
    chain.ts      ordered blocks, head, dry-run validation, candidate building
  consensus/
    validators.ts deterministic proposer rotation, voting power, 2/3 threshold
    engine.ts     BFT state machine (propose/prevote/precommit, locking, rounds)
  net/
    secure-channel.ts  ML-KEM-768 handshake + ChaCha20-Poly1305 frames
    tcp.ts             real encrypted TCP transport with reconnect
  node/
    wire.ts       wire message types + Transport interface
    memory.ts     in-memory transport for tests and same-process demos
    node.ts       chain + mempool + consensus + transport glue
  storage/
    store.ts      genesis.json, blocks.ndjson, wallet files
  rpc/
    server.ts     read-only HTTP API + signed transaction submission (CORS enabled)
    explorer.ts   small explorer page served by the node itself
  privacy/
    commitment.ts Pedersen commitments (foundation only, not used by consensus)
  genesis.ts      build/validate a chain definition from first principles
  cli/index.ts    the `qvx` command
```

## Data flow of a transaction

1. **Wallet** builds fields, encodes them canonically, hashes with the `tx` tag to get the
   id, hashes again with the `tx-sign` tag, signs with ML-DSA-65.
2. **Node RPC** parses the JSON, re-encodes the fields, checks the id, the address/key
   match, the signature, the fee, the nonce and the balance.
3. **Mempool** stores it keyed by `(sender, nonce)`. A higher fee may replace the same
   nonce; a different nonce for the same sender waits its turn.
4. **Proposer** selects transactions by fee, applies them to a *copy* of the ledger, and
   computes the resulting state root. That root goes into the block header.
5. **Validators** re-run the whole transition. If their state root differs, they prevote
   nil and the block dies. This is how every node independently enforces the same ledger.
6. **Finality** needs precommits from >2/3 of voting power; the signatures are stored in
   `block.commits` as evidence.

## Consensus-critical encoding

Everything that is hashed or signed goes through `core/bytes.ts`:

- fixed-width integers are big-endian;
- every variable-length field is length-prefixed;
- every hash mixes in a tag (for example `qorvex/tx/v1`) before the data.

Changing any of this changes block hashes and transaction ids, so it is a hard fork. That
is why the code says so at the top of the file.

## State

Accounts are `{ balance, nonce }`, keyed by address. Amounts are `bigint` base units.

The state root is a SHA3 Merkle root over **sorted** account leaves. Sorted order matters:
without it, two nodes could hold the same balances but compute different roots depending on
insertion order.

Known limitation: this is a full-tree commitment, not an authenticated sparse trie, so it
cannot be updated incrementally. With 500 accounts it is fast; with millions it is not.
`docs/ROADMAP.md` covers replacing it.

## Storage

- `genesis.json` — the chain definition; validated on load by recomputing the state root.
- `blocks.ndjson` — one JSON block per line, append-only.
- `wallets/validator-N.json` — signing keys (plain text, test coins only).

On start, blocks are replayed through the same validation path used for live blocks. A
corrupt or invalid block stops the node with an error instead of producing a wrong balance.

## Node and transport

`QorvexNode` depends on a `Transport` interface, and two implementations exist:

- `TcpTransport` — real encrypted TCP, used by the CLI and the testnet script;
- `MemoryTransport` — JSON round-tripped in-process delivery, used by tests and benchmarks.

Both carry the same `WireMessage` union, so protocol bugs show up in tests too. Because the
in-memory transport JSON-serialises every message, a payload that only works in-process
cannot pass the tests.

## RPC and explorer

Bun's built-in HTTP server on `127.0.0.1` (default 8545) exposes:

```
GET  /                     node's own explorer page
GET  /api/status           chain, consensus step, peers, mempool
GET  /api/blocks           paginated block summaries (newest first)
GET  /api/block/:id        full block by height or hash
GET  /api/transactions     recent transactions (finalised + pending)
GET  /api/tx/:id           one transaction with its block or pending status
GET  /api/account/:addr    balance, nonce, recent history
GET  /api/validators       validator set, power, threshold, current proposer
GET  /api/network          chain stats, block times, finality samples
GET  /api/supply           total and circulating supply
GET  /api/mempool          pending transactions
GET  /api/consensus        engine state and per-block finality history
POST /api/tx               submit an already signed transaction
```

CORS is open on purpose so the separately hosted explorer can read a local node. See
`docs/SECURITY.md` for that trade-off.
