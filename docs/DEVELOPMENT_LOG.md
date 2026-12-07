# Development log

Newest entries first. This is an honest record: it includes the bugs that were found,
because "it worked first time" is not a useful signal for anyone.

## 2026-12-07 (later) — First live testnet run, end-to-end fixes

Ran the real thing: three OS processes, encrypted peers, a transfer, a restart. The
protocol held up; the plumbing around it did not, and that is what this entry records.

### Bugs found and fixed

10. **`scripts/testnet.sh start` never started a node.** It ran `nohup bun_cmd …` where
    `bun_cmd` is a shell function; `nohup` cannot execute a function, so every log said
    `nohup: failed to run command 'bun_cmd'`. The script now resolves Bun to an absolute
    path once and launches the binary directly, and it polls `/api/status` per node
    instead of assuming 0.6 s is enough for startup.
11. **Validators shared one block file.** All three nodes ran with `--dir testnet-data`, so
    each appended its own copy of every block to the same `blocks.ndjson`. The chain
    replayed fine until a restart, then `qvx verify` (correctly) reported a conflicting
    duplicate block. Nodes now get `testnet-data/nodes/node-N/` each, with its own genesis
    copy. `restoreBlocks` also tolerates a byte-identical duplicate at a height it already
    has, while still refusing a *different* block at that height.
12. **`qvx send` ignored the running node.** Without `--rpc` it opened `./data` and failed
    with `no genesis file` even while a testnet was live. State lookup and submission now
    share one rule: `--rpc` wins, explicit `--dir` forces local mode, otherwise default to
    `http://127.0.0.1:8545`.
13. **Duplicate peer links.** Two nodes that dial each other each kept a connection, so a
    3-node testnet reported 4 peers and sent every vote twice. Broadcasts now send once per
    peer address and `peers()` de-duplicates.
14. **Wallet could not load its own bundle.** `index.html` references `./dist/main.js`, but
    the static server rooted at `dist/` — so the deployed page loaded no script at all.
    `build.ts` now rewrites the script path while copying the page, making `dist/` a
    self-contained artifact (the same one GitHub Pages publishes).
15. **Wallet history showed 1/1,000,000th of each amount.** The node reports history
    amounts as decimal QVX strings (`"1.25"`); the wallet passed them to `formatQvx`, which
    expects base units, printing `0.00000125`. History now renders the node's decimal
    string (escaped) directly, and the interface comment says which unit is which.

### Verified by running it (not by unit tests)

- 3 nodes, 2 encrypted peers each, transfer of 42.5 QVX finalised in **77–79 ms**; all
  three nodes reported the same height, balance and state root.
- Full testnet restart: height, balance and state root identical afterwards, and
  `qvx verify --dir testnet-data/nodes/node-0` re-checked the stored chain from disk.
- Explorer page in a browser: real block 1, real transaction, supply 3000 QVX, **no**
  console errors; all four API calls returned 200.
- Wallet in a browser: created an ML-DSA-65 wallet behind a password, unlocked it, showed
  5 QVX funded from a validator, signed and sent 1.25 QVX (local signature check passed),
  finalised in block 3, balance 3.749 QVX (5 − 1.25 − 0.001 fee), both history rows correct.
- Suite still **71 pass / 0 fail**; typecheck clean; wallet rebuilds.

### Still not done

GitHub publishing and Pages deployment: `gh` is not installed on this machine and there is
no authenticated remote. `scripts/publish-repos.sh` is ready and prints exactly which two
commands to run. No soak test, and no multi-machine run.

## 2026-12-07 — Initial prototype, end to end

### Built

- Project scaffolding on **Bun** (Bun 1.4.4; Node was not installed on the machine) with
  strict TypeScript and the audited `@noble/*` post-quantum libraries.
- `core/` deterministic encoding, SHA3-256 with tagged domain separation, exact integer
  amounts.
- `crypto/` ML-DSA-65 + SLH-DSA scheme registry with hard size assertions, wallet and
  address derivation, wallet files.
- `tx/` canonical transaction body, tx id, signing digest, verification, mempool with
  per-sender nonce ordering.
- `block/` Merkle tree with proofs, header encoding, block hash, vote and proposal digests.
- `state/` account ledger, atomic block application, sorted state root.
- `chain/` block linking, dry-run validation, candidate building.
- `consensus/` Tendermint-style BFT engine with proposer rotation, locking, round changes,
  message buffering and finality evidence. Plus `validators.ts` with power and threshold.
- `net/` ML-KEM-768 + ML-DSA + ChaCha20-Poly1305 handshake, frame codec, encrypted TCP
  transport with reconnect, in-memory transport for tests.
- `node/` node glue: gossip, sync, status exchange.
- `storage/` genesis, append-only block file, wallet files, replay on start.
- `rpc/` JSON API with CORS, pagination, supply, network stats, transaction submission, and
  a node-served explorer page.
- `privacy/` Pedersen commitments on ristretto255 (foundation only).
- `cli/` `qvx` command with init/node/keygen/balance/send/submit/chain/block/validators/
  verify/status/selftest.
- `scripts/testnet.sh` — three-validator local testnet lifecycle.
- `apps/explorer` — standalone static explorer (separate repository).
- `apps/wallet` — browser wallet with encrypted keystore (separate repository).
- 71 tests, a benchmark harness, full documentation set.

### Bugs found and fixed (all caught by tests or by running the thing)

1. **Wrong SLH-DSA seed size.** I assumed 32 bytes for every scheme; FIPS 205's
   SLH-DSA-SHA2-128s seed is 48. The registry asserted the library's reported size and
   refused to start, which is exactly what it is for.
2. **ML-KEM seed size.** The KEM takes a 64-byte seed, not 32. Caught by a probe before it
   reached the transport.
3. **Consensus deadlock under one offline validator.** Validators advanced rounds on local
   timers and *dropped* messages for other rounds, so after a few rounds every node was
   listening to a different round and no quorum could form. Fixed by buffering future
   height/round messages, replaying them on entry, and skipping ahead when >2/3 of power is
   already voting in a later round. Verified with a 3-of-4 test that previously timed out.
4. **Missing lock-safety rule.** A validator locked on block X could prevote a different
   block Y in a later round. Now it prevotes nil instead, which is conservative and safe.
5. **Handshake line limit too small.** A real hello carries two ML-DSA public keys and a
   signature in hex: about 14 KB. The 8 KB cap rejected every legitimate handshake, and the
   TCP transport could never connect. Raised with a comment explaining why it must be large.
6. **Frame/decrypt format mismatch.** `encrypt` returned `[length][nonce][ciphertext]` but
   `decrypt` treated the first 12 bytes as the nonce, so the very first unit test failed.
   `decrypt` now re-checks the length prefix, and `FrameDecoder` hands over whole frames.
7. **Zero scalars rejected by noble.** `commit(0, r)` threw because the curve library
   refuses a zero scalar. Zero amounts and zero blinding differences are normal in a
   commitment scheme, so zero terms are now skipped additively.
8. **Double signature verification.** Block building verified each signature twice, and
   block application verified them again after `verifyBlock`. Block build went from 2.23 s
   to 1.18 s and application from 3.30 s to 2.29 s for 500 transactions by removing the
   duplicate work, with the safe default kept for direct ledger calls.
9. **Pagination semantics.** `/api/blocks?from=N` returned blocks from the head instead of
   from `N`, which broke explorer pagination.

### Measured (see `BENCHMARKS.md`)

- ML-DSA-65: 603 keygen/s, 116 sign/s, 583 verify/s (1.72 ms verify)
- 500-tx block: 1.18 s build, 2.29 s validate+apply (218 tx/s)
- 4-validator finality: avg 183 ms (block timestamp → commit), 10/10 height agreement
- New node sync: 6 blocks in 33 ms
- Peak RSS 70 MiB

### Not done

GitHub publishing (the `gh` CLI is not installed and no repository is authenticated yet),
GitHub Pages deployment, and a long-duration soak test. Multi-machine networking has never
been exercised — everything is on one host.

### Next

Follow `docs/ROADMAP.md` M1: rate limiting, equivocation evidence, adaptive timeouts,
proposer wake-up on mempool activity, and a 24-hour soak test.
