# Cryptography

QORVEX does not invent cryptography. Every primitive is a NIST standard implemented by a
maintained, auditable library.

| Purpose | Algorithm | Standard | Library |
| --- | --- | --- | --- |
| Hashing, ids, Merkle trees | SHA3-256 | FIPS 202 | `@noble/hashes` |
| Wallet and validator signatures | ML-DSA-65 | FIPS 204 | `@noble/post-quantum` |
| Alternative signatures | SLH-DSA-SHA2-128s | FIPS 205 | `@noble/post-quantum` |
| Peer key exchange | ML-KEM-768 | FIPS 203 | `@noble/post-quantum` |
| Peer frame encryption | ChaCha20-Poly1305 | RFC 8439 | `@noble/ciphers` |
| Commitments (privacy research) | Pedersen over ristretto255 | RFC 9496 group | `@noble/curves` |

## ML-DSA-65

- public key 1952 bytes, secret key 4032 bytes, signature 3309 bytes (from a 32-byte seed).
- About 1.7 ms to verify and 8.7 ms to sign on this machine — verification is cheap, which
  is the right trade-off for a chain where every node verifies.
- The node refuses to start if the library ever reports different sizes: a silent size
  change would split the network.

**Why ML-DSA-65 and not ML-DSA-87?** 65 targets NIST category 3, a common balance of size
and security for blockchain use. Moving to 87 is a one-line scheme addition plus a hard
fork; the registry design exists for exactly that.

**Why offer SLH-DSA at all?** It is hash-based, so it rests on a much older and simpler
assumption than lattice schemes. It is much slower and has 7856-byte signatures, so it is a
fallback and a research path, not the default.

## Domain separation

Every hash preimage starts with a length-prefixed tag:

```
SHA3-256( len(tag) || tag || fields... )
```

Tags in use: `qorvex/tx/v1`, `qorvex/tx-sign/v1`, `qorvex/block/v1`, `qorvex/vote/v1`,
`qorvex/proposal/v1`, `qorvex/merkle-leaf/v1`, `qorvex/merkle-node/v1`,
`qorvex/merkle-empty/v1`, `qorvex/account/v1`, `qorvex/address/v1`,
`qorvex/proposer/v1`, `qorvex/validator-set/v1`, `qorvex/p2p/handshake/v1`.

Without this, a hash produced for one purpose could be reinterpreted as another (for
example, a vote digest reused as a transaction digest). With it, that is impossible.

## Replay protection

A signature covers: version, chain id, scheme index, nonce, sender, recipient, amount, fee,
public key and memo. Signatures therefore cannot move between chains, and each transaction
is usable exactly once because the account nonce must equal the next expected value.

## Key rotation and migration (designed, not built)

The wire format has a **scheme index** per signature (1 = ML-DSA-65, 2 = SLH-DSA), and the
address commits to that index. The design for rotation is:

1. a wallet publishes a rotation transaction signed by the old key, authorising the new key;
2. the ledger records the new public key against the same address (or a new address with an
   alias);
3. validators keep accepting old signatures for a published grace period.

None of this is implemented. There is no rotation transaction, no migration window and no
on-chain scheme registry. What exists is the stable indexing that makes it possible without
breaking every past signature.

## ML-KEM-768 peer handshake

1. Initiator sends an ephemeral ML-KEM-768 public key, its long-term ML-DSA identity key, a
   nonce, and a signature over all three.
2. Responder verifies, encapsulates a shared secret, and replies with the ciphertext, its
   own identity key and nonce, and a signature covering the initiator's nonce (so a reply
   cannot be replayed into another session).
3. Both derive one 32-byte key per direction from the shared secret plus the full
   transcript, then encrypt each frame with ChaCha20-Poly1305 and a random 96-bit nonce.

Peers are identified by wallet address, not IP. The handshake is **post-quantum only**; a
hybrid X25519+ML-KEM exchange is the recommended upgrade and is available in the same
library, but has not been wired in. This protocol has **not** been reviewed by a
cryptographer, and it has no replay cache or rate limiting.

## What "post-quantum" does and does not mean

It means the signature, hash and key-exchange algorithms were selected by NIST's
post-quantum process to resist known quantum attacks (Shor's algorithm on factoring and
discrete logs; Grover's quadratic speedup on symmetric search).

It does **not** mean:

- the implementation is free of bugs;
- the lattice assumptions will never be broken (they are younger than RSA);
- QORVEX is unbreakable, or that a user's operational security does not matter;
- privacy is provided (see `docs/PRIVACY.md`).
