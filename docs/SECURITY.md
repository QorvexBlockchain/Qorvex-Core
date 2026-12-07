# Security and limitations

**QORVEX is an unaudited experimental prototype. Test coins only. Do not use it for real
value, and do not expose a node to the public internet.**

This file is deliberately uncomfortable reading. It lists what is protected, what is not,
and what an attacker could do today.

## Threats that ARE mitigated

| Threat | Mitigation | Tested in |
| --- | --- | --- |
| Forging a signature | ML-DSA-65 verification on every transaction, in every node, before inclusion | `transaction.test.ts`, `crypto.test.ts` |
| Signing with your key and claiming someone else's address | the public key must hash to `tx.from` | `transaction.test.ts` |
| Replaying a transaction | per-account sequential nonce + chain id in the signed body | `transaction.test.ts` |
| Double spend in the mempool | one entry per `(sender, nonce)`; a second competing spend is rejected | `consensus.test.ts` |
| Double spend across blocks | nonce must equal the account's next nonce exactly | `consensus.test.ts` |
| Proposer inventing money | every validator re-runs the transition and compares the state root | `block.test.ts`, `consensus.test.ts` |
| Tampering with a transaction inside a block | the Merkle root and every signature are re-checked | `block.test.ts` |
| Tampering with a block header | the block hash covers every header field | `block.test.ts`, `sync.test.ts` |
| Conflicting final blocks | >2/3 precommits required, plus validator locking | `consensus.test.ts` (partially; see below) |
| Eavesdropping on peers | ML-KEM-768 handshake, ChaCha20-Poly1305 frames | `net.test.ts` |
| Impersonating a peer | ML-DSA identity signature inside the handshake | `net.test.ts` |
| Corrupted local chain | blocks are replayed and re-verified on start; a bad block stops the node | `consensus.test.ts` (restart test) |

## Threats that are NOT mitigated

### Consensus

- **Equivocation is not punished.** A validator that signs two conflicting blocks is
  rejected by honest nodes, but no evidence is collected and there is no slashing. With
  >1/3 Byzantine power, safety can be violated in principle and nothing stops the attackers.
- **Validator set is permissioned and static.** Whoever writes `genesis.json` decides who
  validates. There is no stake, so there is no economic cost to misbehaving.
- **Round-change liveness is fragile.** Fixed timeouts, no exponential backoff, no
  proposer-failure reputation. A validator that crashes every other round slows the chain.
- **No evidence tests for a real network split.** The 2-of-4 quorum-loss case is tested;
  a genuine network partition with two live sides, and the subsequent merge, is not.
- **No long-running soak test.** Nobody has run this for days under load.

### Networking

- **The handshake is unreviewed.** The construction follows standard patterns but no
  cryptographer has examined it. Treat peer links as confidential against casual observers,
  not against a funded attacker.
- **PQ-only key exchange.** A flaw in ML-KEM would break the link. Hybrid
  X25519+ML-KEM-768 is the recommended upgrade.
- **No peer authentication policy.** Any node that presents a valid ML-DSA key can connect,
  flood messages and waste CPU. There is no rate limiting, ban list or connection cap.
- **No TLS.** If you ever expose the RPC, you must put a real reverse proxy with TLS in
  front of it.

### RPC and explorer

- **Open CORS.** `access-control-allow-origin: *` lets any web page you visit query your
  node and POST an already-signed transaction. It cannot steal keys or read private data,
  but it can fill your mempool. Restrict origins before any public deployment.
- **No authentication or rate limiting** on the RPC.
- **The node's built-in explorer page is not the same code as `apps/explorer`.** Both read
  only the public API.
- **GitHub Pages is HTTPS.** Browsers may block an HTTPS page from calling
  `http://127.0.0.1:8545` (mixed content). If that happens, run the explorer locally or put
  the RPC behind HTTPS. This is a browser limitation, not a bug in the explorer.

### Wallet and keys

- **Validator keys are plain JSON on disk.** Anyone with file access can spend.
- **The browser wallet's secret key is in page memory while unlocked.** XSS, a malicious
  extension or a compromised dependency could read it. It is encrypted at rest with
  PBKDF2-SHA-256 (600k iterations) + AES-256-GCM, which protects a stolen
  `localStorage` snapshot against guessing, not against a live compromise.
- **No hardware wallet, no multi-signature, no social recovery.**
- **No supply-chain pinning beyond the lockfile.** `bun.lock` pins versions; review it.

### Privacy

- **Transactions are fully public.** Amounts, parties, fees and memos are visible. No
  privacy is claimed. See `docs/PRIVACY.md`.

### Implementation

- **Unaudited.** No third party has reviewed this code.
- **No formal verification** of the state machine.
- **`bigint` amounts** are exact, but any future code that converts to `number` would be a
  critical bug. The type system is the only guard.
- **State root is a full-tree hash**, not an authenticated trie, so it is recomputed from
  scratch. This is a performance limit and a future consensus change.

## Operational rules for the current prototype

1. Bind nodes to `127.0.0.1` (the CLI and testnet script do this by default).
2. Never reuse a wallet from this project for anything valuable.
3. Keep the data directory out of git. `.gitignore` already excludes `data/` and
   `testnet-data/`.
4. Treat every key file as already compromised.
5. Do not describe this chain as secure, private, decentralised or quantum-proof. It is
   none of those yet; it is a working prototype that avoids known crypto mistakes.

## Reporting

This is a personal experimental project with no bug bounty. If you find a problem, open an
issue with a reproduction; do not test against systems you do not own.
