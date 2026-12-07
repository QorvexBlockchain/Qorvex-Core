# Privacy

**Status: transactions are PUBLIC. QORVEX does not yet provide private transactions, and
this document does not claim otherwise.**

## What an observer can see today

For every transaction, anyone with the chain can read:

- sender address and recipient address
- the exact amount and fee in base units
- the sender's nonce (so the total number of transactions that account has sent)
- the signature scheme, the full 1952-byte public key, and the 3309-byte signature
- the optional memo (plain UTF-8, up to 128 bytes)
- which block and which consensus round finalised it
- the balance and full history of every address, by scanning blocks

What an observer does **not** see: a real name, an IP address (unless they run the node you
connect to), or the private key. Addresses are unlinkable to identity *only until* an
exchange, a friend or a public post links one address to a person. After that, the entire
history of that address is public, forever.

That is the same leak profile as a transparent chain such as Bitcoin or Ethereum, with one
improvement: there is no reused ECDSA public key exposing a quantum-vulnerable key on every
spend, because ML-DSA keys are not broken by a future quantum computer in the same way.

## What is implemented

`src/privacy/commitment.ts` implements **Pedersen commitments** on ristretto255:

```
C = v·G + r·H
```

- **Hiding**: given only `C`, the amount `v` is information-theoretically hidden.
- **Binding**: opening `C` to a different amount requires knowing `log_G(H)`, which nobody
  does, because `H` is derived by hashing a fixed string to the curve (RFC 9380).
- **Homomorphic**: `C1 + C2` is a commitment to `v1 + v2` with blinding `r1 + r2`, so a
  validator can check `sum(inputs) == sum(outputs)` without seeing any amount.

Tested: opening, hiding, additivity, balance checks, rejection of negative and out-of-range
amounts. See `tests/privacy.test.ts`.

## What is missing (and why it blocks the privacy claim)

1. **Range proofs.** A commitment can hide `2^64 - 1`, and sums can wrap around the group
   order. Without a proof that every amount lies in `[0, 2^64)` and that inputs equal
   outputs, a "confidential" ledger can be inflated at will. The standard tools are
   Bulletproofs or a zk-STARK range proof. Neither is implemented here.
2. **Note membership proofs.** Spending a note requires proving "this note is in the chain's
   note set" without revealing which one. That needs a Merkle/accumulator membership proof
   inside a zero-knowledge proof.
3. **Nullifiers.** Without a per-note nullifier, a shielded note could be spent twice.
4. **Encrypted note delivery.** Sender and recipient must exchange note data (amount,
   blinding, memo) off-chain, encrypted to the recipient. Not built.
5. **Trusted setup questions.** Transparent proof systems (STARKs) avoid a ceremony; others
   do not. This choice must be made deliberately before writing code.
6. **Independent review.** Until a cryptographer reviews the design and the implementation,
   no privacy claim is honest.

## Stealth addresses (design only)

Goal: a recipient publishes one static address; each payment goes to a fresh one-time
address that only the recipient can recognise.

Sketch with the primitives already available:

1. Recipient publishes an ML-KEM-768 public key (or a hybrid KEM key) as their address.
2. Sender encapsulates a shared secret to it and derives a one-time address from
   `SHA3(shared secret || sender randomness)`.
3. The encapsulated ciphertext is published on-chain in the transaction.
4. The recipient scans new transactions, decapsulates, recomputes the one-time address and
   recognises their own payments.

This hides the *link* between payments, not the amounts. It is not implemented, and note
that a PQ KEM ciphertext is 1088 bytes, so it is expensive per transaction.

## Zero-knowledge options (research notes)

| Approach | Pros | Cons for QORVEX |
| --- | --- | --- |
| Bulletproofs | short proofs, no trusted setup, good for ranges | needs a well-reviewed implementation; prover is slow in JS |
| zk-STARKs | transparent setup, post-quantum-ish hash assumptions | large proofs, heavy prover |
| zk-SNARKs (Groth16/PLONK) | small proofs, fast verify | trusted setup or universal ceremony; pairing-friendly curve work |
| Ring signatures (e.g. MLSAG) | simpler than full zk | weaker privacy, linkability issues |

A reasonable path is: range proofs + nullifiers + a shielded pool as an *optional* pool with
its own state, so the transparent ledger keeps working and can be audited. That is a
multi-month project, not a feature flag.

## Privacy trade-offs to decide explicitly

- **Auditability vs privacy.** Fully private amounts make supply auditing impossible without
  view keys or selective disclosure.
- **Selective disclosure.** A user should be able to prove "I paid X to Y" to an auditor
  without revealing everything. This needs designated-viewer encryption of note data.
- **Compliance pressure.** Privacy systems that hide everything attract regulation and
  block explorers cannot show balances; QORVEX must decide what its explorer shows.
- **Performance.** A range proof per output is orders of magnitude more expensive than an
  ML-DSA verification. The current benchmark (218 tx/s block application) would fall sharply.

## What you can honestly say today

- "QORVEX uses post-quantum signatures and a BFT consensus with no mining."
- "QORVEX has a tested Pedersen commitment module as the foundation for confidential
  amounts."
- You **cannot** say "QORVEX transactions are private", "anonymous", "untraceable" or
  "confidential". They are not.
