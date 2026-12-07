# QORVEX benchmarks

Every number here was measured by `bun run bench` on the machine below, in a single run,
with nothing invented or extrapolated. Re-run it yourself and you will get slightly
different numbers (timer jitter, background processes, thermal state).

```
platform : win32 x64, Bun 1.4.4
CPU      : AMD Ryzen 5 5600X 6-Core Processor
RAM      : 32 GB (benchmark process peak RSS: 70 MiB)
crypto   : @noble/post-quantum 0.7.1, @noble/hashes 2.5.0 (pure TypeScript, no WASM)
```

## How to read this

- **Crypto numbers** are per operation, single-threaded, in one JavaScript process.
- **Block numbers** use a ledger with 500 funded accounts and 500 transfers, one block.
- **Consensus numbers** use four validator nodes in ONE process connected by an
  in-memory transport. That removes real network latency on purpose: it measures the
  protocol and the cryptography, not your network. Real validators over encrypted TCP
  are slower (JSON framing + TCP + ChaCha20 on every message).
- **Finality** is reported twice, because they answer different questions:
  - *submission → inclusion* is what a user experiences, and includes waiting for the
    next proposer round (timeouts are 600 ms in this benchmark);
  - *block timestamp → local commit* is the engine's own finality latency.

## Hashing — SHA3-256 (NIST FIPS 202)

| Measurement | Result |
| --- | --- |
| 1 MiB hashes | 99 /s · **98.8 MiB/s** |
| 64-byte hashes | **575,853 ops/s** (0.002 ms each) |

## Signatures — ML-DSA-65 (NIST FIPS 204)

| Operation | Result |
| --- | --- |
| keygen | **603 /s** (1.66 ms) |
| sign | **116 /s** (8.65 ms) |
| verify | **583 /s** (1.72 ms) |
| signature size | 3309 bytes |
| public key size | 1952 bytes |

Signing is ~5× slower than verification. That is normal for ML-DSA: verification is the
cheap direction, which is the right shape for a blockchain (every node verifies, one
wallet signs).

## Key encapsulation — ML-KEM-768 (NIST FIPS 203)

| Operation | Result |
| --- | --- |
| encapsulate + decapsulate | **697 /s** (1.43 ms per exchange) |
| ciphertext size | 1088 bytes |

## Transactions

| Operation | Result |
| --- | --- |
| create + sign | **88 /s** (11.4 ms) |
| verify (structure + id + PQ signature) | **484 /s** (2.07 ms) |
| approximate size | 5.4 KB (1952 B key + 3309 B signature + payload) |

**Important consequence:** the 5.4 KB transaction is the price of post-quantum security.
A 500-transaction block carries roughly 2.7 MB of key and signature material. This, not
the hashing, is what limits throughput.

## Block building and application (500 accounts, 500 transfers)

| Operation | Result |
| --- | --- |
| build a 500-tx block | **1,183 ms → 423 tx/s** |
| validate + apply that block | **2,293 ms → 218 tx/s** |

Applying is slower than building because a full block must also recompute the Merkle
root, re-verify all 500 signatures, re-apply 500 state transitions, and recompute the
state root.

## End-to-end consensus — 4 validators, 10 blocks

| Measurement | Result |
| --- | --- |
| blocks finalised | 10 in 12.7 s |
| submission → inclusion, median | **1,252 ms** |
| submission → inclusion, mean / worst | 1,262 ms / 1,349 ms |
| engine finality (block timestamp → commit) | **avg 183 ms, max 205 ms** |
| effective block throughput | 0.8 blocks/s (one transaction per block here) |
| height agreement | 10 / 10 / 10 / 10 on all four validators |
| process RSS | 70 MiB |

The ~1.25 s user-facing number is dominated by **proposer rotation**: a transaction
submitted right after a block waits for the next round, and the benchmark uses
deliberately generous 600 ms round timeouts. The protocol itself finalises in ~183 ms
once a proposal exists. Making this faster is a tuning problem (wake the proposer when
the mempool becomes non-empty), not a consensus redesign.

**Sub-second finality is achieved** in the engine measurement (183 ms). The full
user-visible path does not yet meet it under these timeouts — that is reported, not
rounded up.

## New node synchronising an existing chain

| Measurement | Result |
| --- | --- |
| blocks to sync | 6 |
| sync time | **33 ms → 183 blocks/s** |
| state roots after sync | identical |

## CPU and memory

| Measurement | Result |
| --- | --- |
| total CPU time for the whole benchmark | **24.9 s** |
| peak RSS | **70 MiB** |

## What is NOT measured

- Real multi-machine network latency, packet loss, or NAT traversal.
- Long-running stability (this is a fresh process, not a 24-hour soak test).
- Disk throughput on large chains (state is rebuilt by replaying blocks).
- Windows-specific CPU counters (per-process CPU is measured via `process.cpuUsage()`).

## Reproducing

```bash
bun install
bun run bench
```

Record the output in your own copy of this file if you change anything that could
affect performance. Do not edit the numbers by hand.
