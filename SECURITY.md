# Security

Report vulnerabilities to support@orkestrate.space. Include what you ran,
what you expected, and what happened; reports are kept confidential.

In scope:

- MCP no-mutate wall (`E_MCP_MUTATION`: mechanic verbs never mutate over MCP; only action parts plus opt-in `inspect` are callable).
- Trust-gated repo layer (`E_UNTRUSTED_REPO_PART`: `.<app>/parts` loads only after `trust`, recorded in `trusted.json`, `0o600`).
- Secret-literal scanner (`E_SECRET_LITERAL` on `loadPartFile` / `installPart` / `verifyPart`; stdio children get a scrubbed env of `PATH`, `TENON_SLOT`, `TENON_PART` only).
- Pinned integrity (exact `npm:pkg@x.y.z`, git `{url, ref, treeSha256}` verified after checkout, per-file `sha256` in `tenon.lock.json`; raw `https://` code URLs banned).
- `0o600` files / `0o700` dirs (parts, lockfile, trust store, staged installs).

Out of scope: third-party part code once installed and trusted, upstream git/npm/index hosts, and the actions performed by action parts.

There is no bounty program.
