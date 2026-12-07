# QORVEX Wallet

A small browser wallet for the QORVEX test network. Keys are **post-quantum ML-DSA-65**
(NIST FIPS 204), generated in your browser, encrypted with your password, and never sent to
a node.

> **Test coins only.** This is an unaudited prototype. Do not store anything valuable.

## Features

- Generate a new ML-DSA-65 wallet (32-byte seed → 1952-byte public key, 4032-byte secret key)
- Display the `qvx1…` address, balance and next nonce
- Create, sign and locally verify transactions before broadcasting
- Submit signed transactions to a node, then poll until the transaction is finalised
- Show transaction history for the address
- Password-encrypted keystore in `localStorage` (PBKDF2-SHA-256, 600,000 iterations,
  AES-256-GCM), with export/import of the encrypted file
- Lock / delete: locking drops the secret key from memory; deleting removes the keystore

There is **no recovery**: if you lose the password, the key is gone.

## How the keys are protected

```
password ──PBKDF2-HMAC-SHA256 (600k, 16-byte salt)──► AES-256 key
secret key ──AES-256-GCM (12-byte IV, authenticated)──► localStorage
```

- GCM authenticates: a wrong password or an edited keystore fails loudly.
- The secret key exists in page memory only while unlocked.
- Nothing is ever uploaded: the node receives signed transactions only.

Limitations: a compromised browser, a malicious extension or XSS can read the unlocked key.
There is no hardware-wallet, multi-signature or social recovery support.

## Run it locally

```bash
bun install
bun run build      # bundles src/main.ts -> dist/main.js
bun run dev        # build + serve on http://127.0.0.1:4173
```

Start a node (in Qorvex-Core):

```bash
bun run qvx init
bun run qvx node
```

Then open <http://127.0.0.1:4173>, create a wallet, and send coins to another address.

## Tests

```bash
bun test
```

Covers deterministic key derivation, address derivation, signing, tamper detection, and
amount parsing. The core repository additionally runs a **parity test** proving this wallet's
transaction encoding produces byte-identical ids to the node's implementation.

## Deploying with GitHub Pages

`.github/workflows/pages.yml` builds and deploys `dist/` on every push to `main`.

1. Repository **Settings → Pages → Source: GitHub Actions**.
2. Push to `main`.

## Security notes

- Serve the wallet from a trusted, locally built copy when using real value (in a future
  version). A hosted wallet page is only as safe as the hosting and the browser.
- Never paste a secret key into a website, a chat, or a GitHub issue.
- The wallet is deliberately not connected to any exchange or payment provider.
