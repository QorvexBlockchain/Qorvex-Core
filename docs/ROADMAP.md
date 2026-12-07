# Roadmap

Ordered by dependency, not by excitement. Each milestone states what "done" means.

## M0 — Working local prototype (DONE)

- [x] ML-DSA-65 wallets, addresses, signing, verification
- [x] Canonical transactions, tx ids, replay protection, double-spend rejection
- [x] SHA3-256 blocks, Merkle trees with proofs, state roots
- [x] Account ledger with atomic block application
- [x] BFT consensus with locking, round changes, message buffering, finality evidence
- [x] Encrypted ML-KEM-768 peer transport, gossiping, block sync
- [x] Persistent append-only storage, restart recovery
- [x] CLI, node-served explorer, standalone explorer, browser wallet
- [x] 71 automated tests, benchmark suite

## M1 — Testnet hardening (next)

- [ ] Mempool eviction under sustained load, with metrics
- [ ] Peer rate limiting, connection caps, simple ban list
- [ ] Equivocation evidence collection and logging (detect + record, no slashing yet)
- [ ] Adaptive round timeouts with exponential backoff (CometBFT-style)
- [ ] Wake the proposer when the mempool becomes non-empty (removes the ~1 s wait before a
      transaction is included)
- [ ] 24-hour soak test on a three-node local testnet; publish the results
- [ ] Property-based tests for encoding and ledger invariants
- [ ] Public testnet deployment instructions with TLS and restricted CORS

**Done when:** a three-node testnet runs for 24 h under continuous traffic, survives
random kills and restarts, and reports no divergence.

## M2 — Real validator membership

- [ ] Stake, delegation and unbonding period
- [ ] Slashing for double-signing and downtime, with evidence in blocks
- [ ] On-chain validator set updates (the set hash becomes consensus state)
- [ ] Genesis distribution policy (no pre-mine beyond documented test allocations)
- [ ] Light client that verifies validator signatures without syncing all blocks

**Done when:** a validator can join and leave without editing genesis, and misbehaviour
costs stake.

## M3 — State and storage

- [ ] Replace the full-tree state root with an authenticated sparse Merkle trie
- [ ] Incremental state updates and snapshots (stop replaying every block on start)
- [ ] Pruning policy and archive mode
- [ ] Storage benchmarks on a 1M-account ledger

**Done when:** startup and per-block cost stop growing linearly with chain length.

## M4 — Cryptography evolution

- [ ] Key rotation transaction (old key authorises new key), with a grace window
- [ ] On-chain signature scheme registry (ML-DSA-87, SLH-DSA selectable per account)
- [ ] Hybrid X25519 + ML-KEM-768 handshake for peers
- [ ] Threshold ML-DSA for validators (or a documented decision to use independent keys)
- [ ] Cryptographic review by an independent expert; publish findings

**Done when:** an account can migrate schemes without losing funds, and the peer handshake
has been reviewed.

## M5 — Privacy (research → implementation)

- [ ] Decide the proof system (Bulletproofs vs zk-STARK) and document the trade-off
- [ ] Range proofs for confidential amounts
- [ ] Shielded pool with note commitments, nullifiers and membership proofs
- [ ] Encrypted note delivery and wallet scanning
- [ ] Selective disclosure / view keys for auditors
- [ ] Independent review of the privacy design

**Done when:** amounts and parties can be hidden *and* inflation is still provably
impossible, and that has been reviewed. Until then, no privacy claim.

## M6 — Smart contracts and identity

- [ ] Decide VM approach (WASM-based is the realistic path in this codebase)
- [ ] Deterministic gas metering and a fee market
- [ ] Contract state isolation and upgrade policy
- [ ] Decentralised identity primitives (key documents, verifiable credentials)
- [ ] Security monitoring dashboard fed by node metrics

## Explicitly NOT planned

- Proof of Work, in any form.
- A public mainnet with real monetary value before M1–M4 are complete and reviewed.
- Claims of "unbreakable" or "guaranteed quantum-proof" security.
