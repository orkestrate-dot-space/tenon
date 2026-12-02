<p align="center">
  <a href="https://github.com/orkestrate-dot-space/tenon/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/orkestrate-dot-space/tenon/ci.yml?color=000&label=ci" alt="CI status"></a>
  <img src="https://img.shields.io/badge/deps-0-000" alt="zero dependencies">
  <img src="https://img.shields.io/badge/bun-%3E%3D1.4%20%7C%20node-%3E%3D22-000" alt="Bun >= 1.4 | Node >= 22">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-000" alt="MIT license"></a>
</p>

# @orkestrate/tenon

Malleable runtimes for CLIs and MCP agent tools: declare slots (typed seams), fill them with hot-swappable parts, and project action parts 1:1 as CLI verbs and MCP tools. Cordis-inspired slot/part/seam model, rebuilt instance-scoped with zero dependencies — `dependencies: {}` and only `node:*` built-ins.

No global singletons: `createRuntime(app)` per instance. Parts carry `id/slot/version/slotVersion`, slot compatibility is caret-checked, and every source is pinned — local path, `npm:pkg@exact`, or git `{url, ref, treeSha256}`. Raw `https://` code URLs are rejected.

| Rigid CLI / MCP tools | Built on Tenon |
| --- | --- |
| Rewrite the CLI to add a command; redeploy to change behavior | `swap` a part live — per-slot mutex, refcount drain, `slot.verify`, automatic rollback |
| One harness shape: hand-rolled `commander` + separate MCP wrapper | Action parts project 1:1 as CLI verbs and MCP tools from one `AppDef` (`serve()` / `--mcp`) |
| Plugins `require()` the world: secrets, fs, network | Trust-gated layers, secret-literal scanner, scrubbed stdio env, `0o600`/`0o700` files/dirs |
| Share code via tarballs and hope | Decentralized static `index.json` + `tenon.lock.json` with sha256/treeSha256 integrity |

## Quickstart

Requires **Bun >= 1.4** or **Node >= 22**. Zero dependencies.

Library-first (adopt incrementally):

```ts
import { createRuntime, defineApp, definePart, defineSlot } from "@orkestrate/tenon";

const app = defineApp({
  name: "demo",
  slots: [defineSlot({ id: "math", version: "1.0.0" })],
  parts: [definePart({
    id: "adder", slot: "math", version: "1.0.0", slotVersion: "1.0.0",
    kind: "internal",
    create: () => ({ add: (a: number, b: number) => a + b }),
  })],
});

const rt = await createRuntime(app);
const math = rt.use<{ add: (a: number, b: number) => number }>("math");
await rt.dispatch("math", "serial", 1);
```

Greenfield:

```sh
tenon init <name>   # scaffolds <name>/tenon.ts + package.json (dependencies: {})
```

## Reactive lifecycle & isolation

```ts
definePart({
  id: "worker", slot: "jobs", version: "1.0.0", slotVersion: "1.0.0",
  kind: "internal",
  create: (ctx) => {
    const timer = setInterval(() => {}, 1000);
    ctx.effect(() => () => clearInterval(timer)); // undo runs on dispose/swap/reload
    const db = ctx.use<Db>("db");                 // fingerprints + dependent reload
    const child = ctx.isolate("db", "test");      // fresh realm for one slot
    child.provide("db", fakeDb);                   // throws E_NOT_ISOLATED without isolate()
    const narrow = ctx.scope({ allow: ["db.read"] }); // monotonic: narrowing only, E_DENIED on widen
    return { run: () => narrow.dispatch("db.read", "serial", { q: 1 }) };
  },
});

// Cooperative halt: throw SuspendSignal (exit code 2 over CLI)
import { SuspendSignal } from "@orkestrate/tenon";
ctx.suspend("waiting on approval", { ticket: "t-1" });
```

`dispatch(slot, mode?, input?, opts?)` modes: `emit` → `Promise.allSettled`, `serial` → ordered array, `waterfall` → threaded value, `parallel` → `Promise.all`. `opts`: `{ timeoutMs, signal }`.

## Live hot-swap

```ts
// Per-slot mutex serializes swaps; in-flight calls drain via refcount,
// new part builds + slot.verify runs before cutover. Failure keeps the old part.
const res = await rt.swapPart(editedDef);
if (!res.ok) console.error(res.diagnostic);

// Real-source workflow: eject refuses stub parts without sourceFile
rt.ejectPart("adder", "./parts/adder.ts"); // then edit the file
// via CLI (persist + lockfile update with rollback on failed verify):
//   app eject adder --out ./parts/adder.ts
//   app swap adder --with ./parts/adder.ts --yes
```

## Multi-provider slots

```ts
defineSlot({ id: "transform", version: "1.0.0", cardinality: "multi" });
```

`SlotDef.cardinality` (`src/types.ts`) is `"single"` (default) or `"multi"`.
Multi slots hold one part per provider; `dispatch` fans out to every provider
in the slot (`emit`/`serial`/`waterfall`/`parallel` in `src/parts.ts`).

```ts
// src/parts.ts — TenonRuntime
useAll<T = unknown>(slotId: string): T[];
// src/context.ts — CtxImpl (TenonContext in src/types.ts)
useAll<T = unknown>(slotId: string): T[];
```

`rt.useAll<T>(slot)` returns every live part API in the slot
(`e.next?.api ?? e.api`); `ctx.useAll<T>(slot)` merges realm-local
`provide()`s with `resolveAll` and dedupes by identity. `use<T>(slot)` still
returns the primary provider only.

Sibling-preserving updates: on a `"multi"` slot `swapPart(newDef)` adds via
`addPart` instead of replacing the primary; on a `"single"` slot it replaces
the primary and leaves other same-slot entries intact. `removePart(id)`
disposes the entry and, when the removed part was the primary, falls back to a
remaining same-slot sibling (or clears `slotProvider` when none is left).

## Polyglot stdio parts

```ts
definePart({
  id: "py-math", slot: "math", version: "1.0.0", slotVersion: "1.0.0",
  kind: "internal",
  stdio: { cmd: ["python3", "part.py"], timeoutMs: 5000, maxBytes: 1024 * 1024 },
});
```

5-message NDJSON protocol over stdio: `init | call | inspect | health | dispose`. Child env is scrubbed to `PATH`, `TENON_SLOT`, `TENON_PART` only. Per-message `maxBytes` cap (default 1 MiB, `E_OUTPUT_LIMIT` + SIGTERM/SIGKILL on breach); per-call `timeoutMs` (default 5s, `E_TIMEOUT`).

## Dual CLI + MCP surface

```ts
import { defineApp, serve } from "@orkestrate/tenon";
process.exit(await serve(app, process.argv.slice(2)));
```

- CLI: action parts project 1:1 — `<action> [--key val] [--json]`, exit `0 | 1 | 2` (`2` = suspended). `--types` / `--skill` print agent bindings.
- MCP: `--mcp` speaks JSON-RPC (`initialize`, `tools/list`, `tools/call`) exposing **only** action parts plus opt-in read-only `inspect` (`allowInspect: true` in `AppDef`).
- Mechanic verbs are CLI-only with explicit confirmation and throw `E_MCP_MUTATION` over MCP: `inspect | verify | eject | swap | add | share | trust | remove | enable | disable | list`. Mutating verbs require `--yes` (`inspect`/`verify`/`list` are read-only). `swap` supports `--with <file>` + `--no-persist` / `--force`; `eject`/`share` support `--out`; `add` supports `--index <urlOrPath>`. Programmatic access via `runMechanic(rt, appName, cmd, argv)`.

## Layered discovery & sharing

```ts
import { createRuntime, loadLayers, installPart, sharePart } from "@orkestrate/tenon";

const rt = await createRuntime(app);
await loadLayers(rt, app.name); // ~/.config/orkestrate/<app>/parts + .<app>/parts (trust-gated)
await installPart(app.name, "npm:acme-part@1.2.3");          // exact version only
await installPart(app.name, { url: "...", ref: "...", treeSha256: "..." });
await installPart(app.name, { index: "./index.json", name: "acme-part" });
await sharePart(rt, "adder", { out: "./dist/adder.ts" });    // emits { name, version, sha256 }
```

Layers: user dir `~/.config/orkestrate/<app>/parts` (always) + repo layer `.<app>/parts` (only after `trust`; otherwise `E_UNTRUSTED_REPO_PART`). Pins resolve to `tenon.lock.json` (`{format: 1, parts}`) with per-file `sha256`; git sources verify `treeSha256` after `clone` + `checkout`. Index files are static `{format: 1, parts: [{name, version, source}]}` — any HTTPS/file host works.

## Security

- **Trust gate:** repo-layer `.<app>/parts` never loads without `trust` (recorded in `trusted.json`, `0o600`).
- **MCP wall:** mechanic verbs throw `E_MCP_MUTATION` over MCP — only action parts + opt-in `inspect` are callable.
- **Secrets:** literal scanner (`E_SECRET_LITERAL`) on `loadPartFile`/`installPart`/`verifyPart`; stdio children get a scrubbed env; `ctx.secrets.get()` instead of `process.env`.
- **Integrity:** exact `npm:pkg@x.y.z`, git `{url, ref, treeSha256}` with post-checkout verify, raw `https://` code URLs banned; `0o700` dirs, `0o600` parts/lock/trust files.

See [SECURITY.md](SECURITY.md).

## Architecture

```
AppDef (slots + parts)
  └─ TenonRuntime.boot() ── verify (semver caret + secret scan) + buildApi + slot.verify
       ├─ dispatch(slot, emit|serial|waterfall|parallel) ── refcounted callProvider
       ├─ swapPart ── per-slot mutex → build+verify → epoch bump → drain → cutover → reloadDependents
       ├─ serve() ── CLI actions 1:1 / mechanic verbs (--yes) / --mcp JSON-RPC
       └─ layers/registry ── user parts + trust-gated repo parts + index.json → tenon.lock.json
```

| Module | Role |
| --- | --- |
| `src/index.ts` | Public re-exports |
| `src/types.ts` | `SlotDef`, `PartDef`, `AppDef`, `TenonContext`, `SuspendSignal`, `TenonError` |
| `src/context.ts` | `CtxImpl`: `effect`/`use`/`provide`/`isolate`/`scope`/`suspend`/`dispatch`, secret scan, placeholders |
| `src/slots.ts` | `defineSlot`, id/semver asserts, caret compat |
| `src/parts.ts` | `definePart`, `TenonRuntime`, `createRuntime`, swap/drain/reload, dispatch |
| `src/stdio.ts` | `spawnStdio`: scrubbed-env NDJSON bridge (`init\|call\|inspect\|health\|dispose`) |
| `src/layers.ts` | `appDir`, trust store, `loadPartFile`/`loadPartsDir`/`loadRepoParts`/`loadLayers`, `0o600`/`0o700` helpers |
| `src/registry.ts` | `index.json` parse/fetch, source pinning, `installPart`/`sharePart`, lockfile, enable/disable |
| `src/serve.ts` | `defineApp`, `serve`, `runMechanic`, `mcpTools`, CLI flags, MCP JSON-RPC loop |
| `src/init.ts` | `initApp(name)`: scaffold zero-dep app dir |
| `src/bin.ts` | `tenon init <name>` entrypoint |

## Built with Tenon

- [@orkestrate/codemode](https://github.com/orkestrate-dot-space/codemode) — the single-`execute`-tool MCP sandbox — 6 standalone-ejectable slots.
- [@orkestrate/agents](https://github.com/orkestrate-dot-space/agents) — pure ACP v1 + OpenTunnel multi-agent router — 6 slots including multi-provider `agents.discovery`, `agents.transport`, `agents.policy`.

## License

[MIT](LICENSE)
