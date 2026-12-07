# Contributing to QORVEX Explorer

- The explorer is plain HTML/CSS/JS with **no build step and no dependencies**. Keep it that
  way unless there is a strong reason.
- **Never invent data.** If the node does not return a value, show an explicit empty or
  error state. Placeholder blocks, fake balances or sample transactions are bugs.
- All values coming from the API must be HTML-escaped before insertion. Use the existing
  `escapeHtml` helper.
- New views go through the hash router in `assets/app.js` and should handle the
  "node unreachable" case.
- Keep it mobile friendly: test at 380 px width.
- Every API field you use must exist in the node's documented endpoints
  (`docs/ARCHITECTURE.md` in Qorvex-Core). If you need a new one, add it to the node first.

## Running

```bash
bun run serve     # http://127.0.0.1:4174
```

You also need a node: `bash scripts/testnet.sh start` in Qorvex-Core, or
`bun run qvx node`.

## Checklist before a pull request

- [ ] Works with a live node and shows a clear error without one
- [ ] No secrets, no analytics, no external requests
- [ ] Links work, including browser back/forward
- [ ] Text is readable at mobile width
