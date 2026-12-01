# AGENTS.md — tenon

Zero-dep rule: `dependencies: {}`. Only `node:*` imports in `src/`.
Keep `src/` ≤ ~900 LOC. No `Bun.*`, no `fetch`, no dynamic `require`.

- Instance-scoped runtime only (`createRuntime`). No globals.
- Permissions: dirs `0o700`, secret/trust/lock files `0o600`.
- Repo layer `./.<app>/` is trust-gated (fail closed `E_UNTRUSTED_REPO_PART`).
- MCP never mutates (`requireMechanic` throws `E_MCP_MUTATION`).
- Raw `https://` sources banned; pin git `{url,ref,treeSha256}` or index entry.
- Never `git init/commit/push` in this repo from agents.
