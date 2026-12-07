# Contributing to QORVEX

Thanks for looking. This is an experimental prototype; contributions that improve
correctness, tests and documentation are the most valuable.

## Before you start

```bash
bun install
bun run typecheck
bun test
```

All three must pass before a pull request is worth reviewing. If a test fails, fix the
cause — do not skip the test or weaken the assertion.

## Ground rules

1. **Never invent cryptography.** Use NIST standards through the `@noble/*` libraries. If
   you think a new primitive is needed, open an issue first with references.
2. **Never claim more than is tested.** No "unbreakable", "quantum-proof", "anonymous" or
   "private transactions" until the code and an independent review support it.
3. **Consensus-critical code needs tests.** Anything in `core/`, `tx/`, `block/`, `state/`
   or `consensus/` that changes bytes on the wire needs a test that would fail without the
   change.
4. **No secrets in git.** Never commit a wallet file, seed, keystore or `.env` with values.
   `data/`, `testnet-data/` and `**/dist/` are ignored on purpose.
5. **No force-pushes and no history rewrites** on shared branches.

## Code style

- TypeScript with `strict` and `noUncheckedIndexedAccess` enabled.
- Comments explain *why* (especially trade-offs and safety rules), not *what*.
- Keep modules single-purpose; the file header should say what the module owns.
- Amounts are `bigint` base units. Never introduce floating point money.
- Errors are returned as `{ ok: false, error }` for user input, and thrown for programmer
  mistakes.

## Tests

- Unit tests live in `tests/` and run with `bun test`.
- Consensus tests use the in-memory transport and short timeouts so they finish quickly.
- Anything that touches persistence should write into `mkdtempSync(...)` and clean up.
- If you fix a bug, add the test that would have caught it.

## Benchmarks

If your change could affect performance, run `bun run bench` before and after and mention
both numbers in the pull request. Do not edit `BENCHMARKS.md` by hand with numbers you did
not measure.

## Documentation

Update the relevant file in `docs/` when behaviour, limitations or commands change. If a
limitation is removed, say so in `docs/DEVELOPMENT_LOG.md`.

## Security issues

There is no bug bounty. Do not test against systems you do not own. Report problems by
opening an issue with a minimal reproduction.
