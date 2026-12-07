# Contributing to QORVEX Wallet

## Non-negotiable rules

1. **The secret key never leaves the browser.** No telemetry, no analytics, no third-party
   scripts, no "sync" feature. The wallet must work offline for signing.
2. **The protocol module must stay byte-identical to the node.** `src/protocol.ts` encodes
   transactions exactly like Qorvex-Core. The core repository runs a parity test; if you
   change encoding here, change it there and run that test.
3. **No invented cryptography.** ML-DSA-65 and SHA3-256 come from `@noble/post-quantum` and
   `@noble/hashes`. The keystore uses WebCrypto PBKDF2 + AES-GCM.
4. **Never log or display a secret key**, and never put one in a URL, a form value that is
   submitted, or an error message.
5. **Test coins only** in documentation and examples.

## Development

```bash
bun install
bun test
bun run dev      # build + serve on http://127.0.0.1:4173
```

The node needs to allow CORS from this origin; the QORVEX RPC does.

## Checklist before a pull request

- [ ] `bun test` passes
- [ ] Wallet create → unlock → send → history works against a local node
- [ ] No secret material in `localStorage` outside the encrypted keystore
- [ ] Error states explain what to do (no node, wrong password, bad address)
- [ ] Mobile layout still usable at 380 px
