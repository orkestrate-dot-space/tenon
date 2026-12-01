# @orkestrate/tenon

Zero-dependency, instance-scoped part runtime (Cordis-faithful): slots, hot-swappable parts, typed dispatch, polyglot stdio bridge, trust-gated layers.

- `dependencies: {}` — only `node:*` built-ins. Bun >= 1.4 & Node >= 22.
- No global singletons: use `createRuntime(app)` per instance.

```ts
import { createRuntime, defineApp, defineSlot, definePart } from "@orkestrate/tenon";
const app = defineApp({ name: "demo",
  slots: [defineSlot({ id: "math", version: "1.0.0" })],
  parts: [definePart({ id: "adder", slot: "math", version: "1.0.0", slotVersion: "1.0.0",
    kind: "internal", create: () => ({ add: (a: number, b: number) => a + b }) })] });
const rt = await createRuntime(app);
await rt.dispatch("math", "serial", 1);
```

CLI: action parts project 1:1 (`--help`, `<action> [--key val] [--json]`, exit `0|1|2`).
MCP (`--mcp`) exposes only action parts + opt-in `inspect`. Mechanic verbs
(`inspect|eject|swap|add|share|trust`) are CLI-only with `--yes`.
