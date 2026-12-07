# Consensus

QORVEX uses a **BFT validator consensus in the Tendermint/CometBFT family**. No mining, no
longest-chain race: a block becomes final in one consensus round.

## Why this instead of Proof of Work or longest-chain Proof of Stake

| Option | Why not for QORVEX |
| --- | --- |
| Proof of Work | Explicitly excluded. Also: hardware arms race, energy cost, probabilistic finality. |
| Longest-chain PoS (Ethereum-style) | Needs checkpoints or a finality gadget to avoid reorgs under a 51% attack; complexity is in a different place. |
| PBFT (classic) | O(n²) message complexity and no round-change liveness in the original form. Tools exist; Tendermint's round changes are better tested. |
| **Tendermint-style BFT** | Instant finality, simple two-phase commit, well-documented safety argument, tolerates <1/3 faulty power, graceful round changes. |
| HotStuff / DiemBFT | Also excellent (linear communication). Fewer reference implementations in TypeScript to learn from, and our validator counts are small. |

For a testnet with a small validator set, Tendermint-style BFT gives the properties the
project asked for: no mining, independent verification, immediate finality, and a clear
safety bound.

## Protocol as implemented

For each height `h`, round `r`:

1. **Proposer** — chosen deterministically from `(h, r)` by hashing to a number and
   mapping it onto the cumulative voting power. Every node computes the same answer, so no
   extra messages are needed and nobody can secretly favour themselves.
2. **Propose** — the proposer builds a block from its mempool, signs the proposal digest,
   and broadcasts it.
3. **Prevote** — each validator independently validates the block (structure, signatures,
   Merkle root, and a dry run of the state transition). It broadcasts a prevote for the
   block hash, or for `nil` if the block is missing or invalid.
4. **Lock** — on >2/3 prevotes for a hash, a validator locks on that block and broadcasts a
   precommit. A locked validator refuses to prevote a *different* block in later rounds
   (it votes nil instead). This is the rule that makes conflicting finality impossible.
5. **Commit** — on >2/3 precommits for a hash, the block is final. The precommit signatures
   are stored in the block as `commits`, which is public evidence of finality.
6. **Round change** — if a round does not reach a decision before its timeout, the round
   increases and a new proposer tries. Messages for future rounds are buffered, and a node
   jumps to a later round when it sees >2/3 of validators already voting there.

### Safety and liveness

- **Safety** holds with fewer than 1/3 of voting power faulty/Byzantine. Two different final
  blocks at the same height would need two >2/3 majorities, i.e. more than 1/3 of power
  voting twice.
- **Liveness** requires more than 2/3 of voting power online and messages arriving within
  the round timeouts. If validators are partitioned so that neither side has 2/3, the chain
  stops rather than forking. It resumes when the partition heals.
- Validators never finalise a block whose state root they cannot reproduce.

### What the tests actually demonstrate

`tests/consensus.test.ts` covers: single-validator finality; four-validator agreement on
state and head hash; 3-of-4 finality with one validator offline; **no** finality with 2-of-4
(no quorum) and no state change; double-spend rejection; invalid state root rejection;
real validator signatures in commits; restart from disk; and two nodes reaching finality over
the encrypted TCP transport.

## Timeouts

Defaults: propose 1500 ms, prevote 1000 ms, precommit 1000 ms. Tests use 250/180/180 ms.
Real CometBFT doubles timeouts each round; this prototype uses fixed values, which is
simpler but slower to recover from repeated proposer failures.

## Measured performance

From `BENCHMARKS.md` (4 validators, in-process transport):

- engine finality, block timestamp → local commit: **avg 183 ms, max 205 ms**
- user-visible submission → inclusion: **~1.25 s median**, dominated by waiting for the
  next proposer round with 600 ms round timeouts
- 500-transaction block: 1.18 s to build, 2.29 s to validate+apply

Sub-second finality is reached in the protocol measurement, not yet in the user-visible path.

## Validator membership and security (honest version)

The validator set is **fixed in `genesis.json`**. There is no staking, delegation,
slashing, unbonding period or on-chain vote to add/remove a validator.

Consequences:

- **No economic security.** A testnet validator risks nothing but reputation.
- **No Sybil cost.** Membership is permissioned by whoever writes genesis.
- **No slashing evidence.** Equivocating votes are rejected, but not recorded as
  punishable evidence.
- **One operator.** On a local testnet a single person holds every key.

This is acceptable for a prototype and unacceptable for a public network. The next
milestone is a staking-backed membership with slashing (see `docs/ROADMAP.md`), which is
also what makes "decentralisation" meaningful rather than decorative.
