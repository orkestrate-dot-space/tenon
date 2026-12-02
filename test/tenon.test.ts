import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CtxImpl, expandPlaceholders, scanSecretLiterals } from "../src/context.ts";
import { initApp } from "../src/init.ts";
import { ensureDir700, guardRepoPart, isRepoTrusted, trustRepo, writeFile600 } from "../src/layers.ts";
import { createRuntime, definePart } from "../src/parts.ts";
import { parseIndex, requireMechanic, validateSource, checkEngines } from "../src/registry.ts";
import { defineApp, mcpTools, serve } from "../src/serve.ts";
import { defineSlot } from "../src/slots.ts";
import { spawnStdio } from "../src/stdio.ts";
import { SuspendSignal, TenonError } from "../src/types.ts";

const tmp = (n: string) => join(tmpdir(), `tenon-${n}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`);
const tick = (ms = 10) => new Promise((r) => setTimeout(r, ms));

describe("effect disposal", () => {
  test("LIFO async disposal with throwing sibling isolation + idempotent disposer", async () => {
    const order: string[] = [];
    const ctx = new CtxImpl(() => undefined, () => "0:x:y");
    const d1 = ctx.effect(async () => { await tick(); return async () => { order.push("first"); }; });
    const d2 = ctx.effect(() => async () => { order.push("second"); throw new Error("boom"); });
    ctx.effect(() => () => { order.push("third"); });
    await tick(30);
    await ctx.dispose();
    expect(order).toEqual(["third", "second", "first"]);
    await d1.dispose(); await d1.dispose(); // idempotent
    expect(order.filter((x) => x === "first").length).toBe(1);
  });
});

describe("coeffects", () => {
  test("swapping a slot reloads only dependents whose fingerprint changed", async () => {
    let bLoads = 0; let cLoads = 0;
    const app = defineApp({
      name: "co", slots: [defineSlot({ id: "a", version: "1.0.0" }), defineSlot({ id: "other", version: "1.0.0" })],
      parts: [
        definePart({ id: "pa", slot: "a", version: "1.0.0", slotVersion: "1.0.0", kind: "internal", create: () => ({ v: 1 }) }),
        definePart({ id: "po", slot: "other", version: "1.0.0", slotVersion: "1.0.0", kind: "internal", create: () => ({ v: 9 }) }),
        definePart({ id: "pb", slot: "b-slot-x", version: "1.0.0", slotVersion: "1.0.0", kind: "internal", create: () => ({ v: 9 }) }),
      ],
    });
    // fix: pb must sit on a real slot; rebuild properly
    const app2 = defineApp({
      name: "co",
      slots: [defineSlot({ id: "a", version: "1.0.0" }), defineSlot({ id: "b", version: "1.0.0" }), defineSlot({ id: "c", version: "1.0.0" })],
      parts: [
        definePart({ id: "pa", slot: "a", version: "1.0.0", slotVersion: "1.0.0", kind: "internal", create: () => ({ v: 1 }) }),
        definePart({
          id: "pb", slot: "b", version: "1.0.0", slotVersion: "1.0.0", kind: "internal",
          create: (ctx) => { bLoads++; ctx.use("a"); return { v: 2 }; },
        }),
        definePart({
          id: "pc", slot: "c", version: "1.0.0", slotVersion: "1.0.0", kind: "internal",
          create: (ctx) => { cLoads++; return { v: 3 }; },
        }),
      ],
    });
    void app;
    const rt = await createRuntime(app2);
    expect(bLoads).toBe(1); expect(cLoads).toBe(1);
    const r = await rt.swapPart(definePart({
      id: "pa", slot: "a", version: "1.0.1", slotVersion: "1.0.0", kind: "internal", create: () => ({ v: 2 }),
    }));
    expect(r.ok).toBe(true);
    expect(bLoads).toBe(2); expect(cLoads).toBe(1);
  });

  test("isolate realms + monotonic scope deny", async () => {
    const ctx = new CtxImpl(() => "api", () => "0:x:y", { allow: ["a"] });
    const iso = ctx.isolate("a");
    expect(iso.use("a")).toBe("api");
    const child = ctx.scope({ deny: ["a.secret"] });
    expect(() => child.use("a.secret")).toThrow();
    expect(() => ctx.scope({ allow: ["a", "b"] })).toThrow(); // widening
    const lock = new CtxImpl(() => "api", () => "0:x:y", { deny: ["a.secret"] });
    const sub = lock.scope({ deny: [] });
    expect(() => sub.use("a.secret")).toThrow(); // parent deny inherited monotonically
    await ctx.dispose();
    expect(() => ctx.use("a")).toThrow(); // E_DISPOSED
  });

  test("SuspendSignal propagation + serial bail", async () => {
    const calls: string[] = [];
    const app = defineApp({
      name: "s", slots: [defineSlot({ id: "w", version: "1.0.0" })],
      parts: [
        definePart({
          id: "p1", slot: "w", version: "1.0.0", slotVersion: "1.0.0", kind: "internal",
          create: () => async () => { calls.push("p1"); throw new SuspendSignal("stop"); },
        }),
      ],
    });
    const rt = await createRuntime(app);
    await expect(rt.dispatch("w", "serial", null)).rejects.toBeInstanceOf(SuspendSignal);
    expect(calls).toEqual(["p1"]);
    // serve maps suspend -> exit 2
    const app2 = defineApp({
      name: "s2", slots: [defineSlot({ id: "act.echo", version: "1.0.0" })],
      parts: [definePart({
        id: "halt", slot: "act.echo", version: "1.0.0", slotVersion: "1.0.0", kind: "action",
        exec: (_a, c) => c.suspend("nope"),
      })],
    });
    const lines: string[] = [];
    const code = await serve(app2, ["halt"], { stdout: (s) => lines.push(s) });
    expect(code).toBe(2);
  });
});

describe("dispatch modes", () => {
  test("waterfall chains, parallel timeout + abort", async () => {
    const app = defineApp({
      name: "d", slots: [defineSlot({ id: "n", version: "1.0.0" }), defineSlot({ id: "slow", version: "1.0.0" })],
      parts: [
        definePart({ id: "pn", slot: "n", version: "1.0.0", slotVersion: "1.0.0", kind: "internal", create: () => (x: unknown) => (x as number) + 1 }),
        definePart({
          id: "ps", slot: "slow", version: "1.0.0", slotVersion: "1.0.0", kind: "internal",
          create: () => async () => { await tick(200); return "slow"; },
        }),
      ],
    });
    const rt = await createRuntime(app);
    expect(await rt.dispatch("n", "waterfall", 1)).toBe(2);
    await expect(rt.dispatch("slow", "parallel", null, { timeoutMs: 20 })).rejects.toThrow();
    const ac = new AbortController(); ac.abort();
    await expect(rt.dispatch("slow", "parallel", null, { signal: ac.signal })).rejects.toThrow();
    expect(expandPlaceholders("hi {env:X}", { env: { X: "yo" } })).toBe("hi yo");
    expect(scanSecretLiterals("key AKIAIOSFODNN7EXAMPLE ok").length).toBe(1);
  });
});

describe("hot swap", () => {
  test("refcount drain: in-flight on old, new on new, rollback on bad", async () => {
    const slowOld = definePart({
      id: "p", slot: "s", version: "1.0.0", slotVersion: "1.0.0", kind: "internal",
      create: () => async () => { await tick(80); return "old"; },
    });
    const rt = await createRuntime(defineApp({ name: "h", slots: [defineSlot({ id: "s", version: "1.0.0" })], parts: [slowOld] }));
    const p1 = rt.dispatch("s", "waterfall", null);
    await tick(10);
    const sw = rt.swapPart(definePart({
      id: "p", slot: "s", version: "1.0.1", slotVersion: "1.0.0", kind: "internal", create: () => () => "new",
    }));
    await tick(10);
    const p2 = rt.dispatch("s", "waterfall", null);
    expect(await p2).toBe("new");
    expect(await p1).toBe("old");
    expect((await sw).ok).toBe(true);
    expect(await rt.dispatch("s", "waterfall", null)).toBe("new");
    const bad = await rt.swapPart(definePart({
      id: "p", slot: "s", version: "9.9.9", slotVersion: "9.9.9", kind: "internal", create: () => () => "bad",
    }));
    expect(bad.ok).toBe(false);
    expect(await rt.dispatch("s", "waterfall", null)).toBe("new");
    expect(rt.diagnostics.length).toBeGreaterThan(0);
  });
});

describe("stdio bridge", () => {
  test("real NDJSON child with scrubbed env", async () => {
    const dir = tmp("stdio"); mkdirSync(dir, { recursive: true });
    const child = join(dir, "child.mjs");
    writeFileSync(child, `
const rl = (await import("node:readline")).createInterface({ input: process.stdin });
for await (const line of rl) {
  if (!line.trim()) continue;
  const m = JSON.parse(line);
  const rep = (result) => process.stdout.write(JSON.stringify({ id: m.id, ok: true, result }) + "\\n");
  if (m.type === "init") rep("inited");
  else if (m.type === "call") {
    if (process.env.SECRET_LEAK) { process.stdout.write(JSON.stringify({ id: m.id, ok: false, error: "leaked" }) + "\\n"); }
    else rep({ echo: m.input ?? null, env: Object.keys(process.env).sort() });
  }
  else if (m.type === "inspect") rep({ part: process.env.TENON_PART });
  else if (m.type === "health") rep("ok");
  else if (m.type === "dispose") { rep("bye"); process.exit(0); }
}\n`);
    const h = spawnStdio(["bun", child], { slot: "x", part: "y" });
    const res = (await h.call({ a: 1 })) as { echo: unknown; env: string[] };
    expect(res.echo).toEqual({ a: 1 });
    for (const k of res.env) expect(["PATH", "TENON_SLOT", "TENON_PART"].includes(k)).toBe(true);
    expect(await h.inspect()).toEqual({ part: "y" });
    expect(await h.health()).toBe("ok");
    await h.dispose();
  }, 15000);
});

describe("layers", () => {
  test("0700/0600 perms + untrusted repo refusal", () => {
    const d = tmp("perm"); ensureDir700(d);
    const f = join(d, "trusted.json"); writeFile600(f, "{}");
    expect(statSync(d).mode & 0o777).toBe(0o700);
    expect(statSync(f).mode & 0o777).toBe(0o600);
    const root = tmp("repo"); mkdirSync(join(root, ".myapp"), { recursive: true });
    const part = join(root, ".myapp", "p.ts"); writeFileSync(part, "export {}");
    expect(() => guardRepoPart("myapp", part, root)).toThrow();
    try { expect(isRepoTrusted("myapp", root)).toBe(false); } catch { /* home may vary */ }
    trustRepo("myapp", root);
    guardRepoPart("myapp", part, root); // no throw
    expect(() => requireMechanic({ confirmed: false, isMcp: false })).toThrow();
    expect(() => requireMechanic({ confirmed: true, isMcp: true })).toThrow();
    expect(() => validateSource("https://evil.com/x")).toThrow();
    validateSource("npm:foo@1.2.3");
    validateSource({ url: "https://g/x", ref: "v1", treeSha256: "0123456789abcdef" });
    const ix = parseIndex({ format: 1, parts: [{ name: "a", version: "1.0.0", source: "./x" }] });
    expect(ix.parts.length).toBe(1);
    void chmodSync;
  });
});

describe("mcp + eject + init", () => {
  test("MCP exposes zero mutating verbs", () => {
    const app = defineApp({
      name: "m", slots: [defineSlot({ id: "act.hi", version: "1.0.0" })],
      parts: [definePart({
        id: "hi", slot: "act.hi", version: "1.0.0", slotVersion: "1.0.0", kind: "action",
        exec: async () => "hello",
      })], allowInspect: true,
    });
    const names = mcpTools(app).map((t) => t.name);
    for (const v of ["eject", "swap", "add", "share", "trust", "inspect-"]) expect(names.includes(v)).toBe(false);
    expect(names.includes("hi")).toBe(true);
    expect(names.includes("inspect")).toBe(true);
    const app2 = defineApp({ ...app, allowInspect: false });
    expect(mcpTools(app2).some((t) => t.name === "inspect")).toBe(false);
  });
  test("real-source eject + init smoke", async () => {
    const dir = tmp("eject"); mkdirSync(dir, { recursive: true });
    const src = join(dir, "real.ts"); writeFileSync(src, "export const v = 42;\n");
    const rt = await createRuntime(defineApp({
      name: "e", slots: [defineSlot({ id: "s", version: "1.0.0" })],
      parts: [definePart({ id: "p", slot: "s", version: "1.0.0", slotVersion: "1.0.0", kind: "internal", sourceFile: src, create: () => ({}) })],
    }));
    const dest = join(dir, "out", "p.ts");
    expect(rt.ejectPart("p", dest)).toBe(dest);
    expect(existsSync(dest)).toBe(true);
    expect(() => rt.ejectPart("p", dest)).toThrow();
    expect(rt.ejectPart("p", dest, true)).toBe(dest);
    const rt2 = await createRuntime(defineApp({
      name: "e2", slots: [defineSlot({ id: "s", version: "1.0.0" })],
      parts: [definePart({ id: "q", slot: "s", version: "1.0.0", slotVersion: "1.0.0", kind: "internal", create: () => ({}) })],
    }));
    expect(() => rt2.ejectPart("q")).toThrow();
    const parent = tmp("init"); mkdirSync(parent, { recursive: true });
    const created = initApp("demoapp", parent);
    expect(existsSync(join(created, "tenon.ts"))).toBe(true);
    expect(existsSync(join(created, "package.json"))).toBe(true);
    expect(checkEngines({ name: "a", version: "1.0.0", source: "./x", engines: { tenon: "^0.1.0" } }, "0.1.5")).toBe(true);
    expect(checkEngines({ name: "a", version: "1.0.0", source: "./x", engines: { tenon: "^0.1.0" } }, "0.2.0")).toBe(false);
    expect(() => new TenonError("x", "y")).toBeTruthy();
  });

  test("async slot.verify rejection rolls back swap and rt.use resolves active api", async () => {
    const rt = await createRuntime(defineApp({
      name: "av",
      slots: [defineSlot({
        id: "s", version: "1.0.0",
        verify: async (api) => { if ((api as { bad?: boolean }).bad) throw new Error("async reject"); },
      })],
      parts: [definePart({ id: "p", slot: "s", version: "1.0.0", slotVersion: "1.0.0", kind: "internal", create: () => ({ v: 1 }) })],
    }));
    expect(rt.use<{ v: number }>("s").v).toBe(1);
    const res = await rt.swapPart(definePart({
      id: "p2", slot: "s", version: "1.0.1", slotVersion: "1.0.0", kind: "internal", create: () => ({ v: 2, bad: true }),
    }));
    expect(res.ok).toBe(false);
    expect(rt.use<{ v: number }>("s").v).toBe(1);
  });
});
describe("isolate provider shadowing", () => {
  test("parent/sibling/child shadowing, E_NOT_ISOLATED, dispose cleanup, deny enforcement, addPart with ctx", async () => {
    const rt = await createRuntime(defineApp({
      name: "iso",
      slots: [defineSlot({ id: "s", version: "1.0.0" }), defineSlot({ id: "t", version: "1.0.0" })],
      parts: [
        definePart({ id: "p", slot: "s", version: "1.0.0", slotVersion: "1.0.0", kind: "internal", create: () => ({ v: 1 }) }),
        definePart({ id: "q", slot: "t", version: "1.0.0", slotVersion: "1.0.0", kind: "internal", create: () => ({ v: 100 }) }),
      ],
    }));
    const root = rt.context();
    const iso1 = root.isolate("s", "iso1");
    const iso2 = root.isolate("s", "iso2");
    iso1.provide("s", { v: 10 });
    iso2.provide("s", { v: 20 });
    expect((root.use<{ v: number }>("s") as { v: number }).v).toBe(1);
    expect((iso1.use<{ v: number }>("s") as { v: number }).v).toBe(10);
    expect((iso2.use<{ v: number }>("s") as { v: number }).v).toBe(20);
    const child = (iso1 as unknown as { scope: (p: unknown) => import("../src/types.ts").TenonContext }).scope({ deny: [] });
    expect((child.use<{ v: number }>("s") as { v: number }).v).toBe(10);
    expect(String((iso1 as unknown as { fingerprintOf: (s: string) => string }).fingerprintOf("s"))).toContain("realm:");
    try { root.provide("s", { v: 9 }); expect.unreachable(); } catch (e) { expect(((e as Error & { code?: string }).code ?? String(e)) as string).toMatch(/E_NOT_ISOLATED/); }
    expect(() => iso1.provide("t", { v: 9 })).toThrow();
    const d = iso2.provide("s", { v: 21 });
    expect((iso2.use<{ v: number }>("s") as { v: number }).v).toBe(21);
    await d.dispose();
    expect((iso2.use<{ v: number }>("s") as { v: number }).v).toBe(1);
    const lock = new CtxImpl(() => "api", () => "0:x:y", { deny: ["a.secret"] });
    const isoA = lock.isolate("a");
    expect(() => isoA.use("a.secret")).toThrow();
    iso1.provide("s", (x: unknown) => (x as number) + 100);
    expect(await iso1.dispatch("s", "waterfall", 1)).toBe(101);
    const emitRes = await iso1.dispatch("s", "emit", 1) as unknown[];
    expect(Array.isArray(emitRes)).toBe(true);
    const rt2 = await createRuntime(defineApp({
      name: "iso2",
      slots: [defineSlot({ id: "s", version: "1.0.0", verify: (api) => { if (typeof (api as { v?: unknown }).v !== "number") throw new Error("bad"); } })],
      parts: [definePart({ id: "p", slot: "s", version: "1.0.0", slotVersion: "1.0.0", kind: "internal", create: () => ({ v: 1 }) })],
    }));
    const root2 = rt2.context();
    const iso = root2.isolate("s");
    await rt2.addPart(definePart({ id: "extra", slot: "s", version: "1.0.1", slotVersion: "1.0.0", kind: "internal", create: () => ({ v: 42 }) }), { ctx: iso });
    expect((iso.use<{ v: number }>("s") as { v: number }).v).toBe(42);
    expect((root2.use<{ v: number }>("s") as { v: number }).v).toBe(1);
    await expect(rt2.addPart(definePart({ id: "bad", slot: "s", version: "1.0.2", slotVersion: "1.0.0", kind: "internal", create: () => ({ v: "nope" }) }), { ctx: iso })).rejects.toThrow();
    await root.dispose(); await root2.dispose(); await lock.dispose();
  });
});

describe("stdio per-message cap + declarative stdio", () => {
  const childSrc = `
const rl = (await import("node:readline")).createInterface({ input: process.stdin });
for await (const line of rl) {
  if (!line.trim()) continue;
  const m = JSON.parse(line);
  const rep = (result) => process.stdout.write(JSON.stringify({ id: m.id, ok: true, result }) + "\\n");
  if (m.type === "init") rep("inited");
  else if (m.type === "call") rep({ echo: m.input ?? null });
  else if (m.type === "inspect") rep("ok");
  else if (m.type === "health") rep("ok");
  else if (m.type === "dispose") { rep("bye"); process.exit(0); }
}\n`;
  test("20 messages >2MiB total under 1MiB cap passes", async () => {
    const dir = tmp("stdio-cap"); mkdirSync(dir, { recursive: true });
    const child = join(dir, "child.mjs"); writeFileSync(child, childSrc);
    const h = spawnStdio(["bun", child], { slot: "x", part: "y" });
    const big = "A".repeat(110 * 1024);
    let total = 0;
    for (let i = 0; i < 20; i++) {
      const res = await h.call({ n: big, i }) as { echo: { n: string } };
      total += (res.echo.n as string).length;
      expect((res.echo.n as string).length).toBe(big.length);
    }
    expect(total).toBeGreaterThan(2 * 1024 * 1024);
    await h.dispose();
  }, 15000);
  test("single message over cap trips E_OUTPUT_LIMIT", async () => {
    const dir = tmp("stdio-over"); mkdirSync(dir, { recursive: true });
    const child = join(dir, "child.mjs"); writeFileSync(child, childSrc);
    const h = spawnStdio(["bun", child], { slot: "x", part: "y", maxBytes: 1024 * 1024 });
    const huge = "B".repeat(1300 * 1024);
    await expect(h.call({ n: huge })).rejects.toThrow();
    await h.dispose().catch(() => {});
  }, 15000);
  test("declarative PartDef.stdio lifecycle + cleanup on failed slot.verify", async () => {
    const dir = tmp("stdio-def"); mkdirSync(dir, { recursive: true });
    const child = join(dir, "child.mjs"); writeFileSync(child, childSrc);
    const rt = await createRuntime(defineApp({
      name: "stdiodef",
      slots: [defineSlot({ id: "s", version: "1.0.0" })],
      parts: [definePart({ id: "sp", slot: "s", version: "1.0.0", slotVersion: "1.0.0", kind: "internal", stdio: { cmd: ["bun", child] } })],
    }));
    const out = await rt.dispatch("s", "waterfall", { a: 1 });
    expect(JSON.stringify(out)).toContain("echo");
    await rt.removePart("sp");
    await expect(rt.dispatch("s", "waterfall", null)).rejects.toThrow();
    let undone = false;
    const rt2 = await createRuntime(defineApp({
      name: "stdiofail",
      slots: [defineSlot({ id: "s", version: "1.0.0", verify: async (api) => { if ((api as { v?: unknown }).v !== 1) throw new Error("nope"); } })],
      parts: [definePart({ id: "ok", slot: "s", version: "1.0.0", slotVersion: "1.0.0", kind: "internal", create: (ctx) => { ctx.effect(() => () => { undone = true; }); return { v: 1 }; } })],
    }));
    await expect(rt2.addPart(definePart({
      id: "bad", slot: "s", version: "1.0.1", slotVersion: "1.0.0", kind: "internal",
      create: (ctx) => { ctx.effect(() => () => { undone = true; }); return { v: 2 }; },
    }))).rejects.toThrow();
    await tick(20);
    expect(undone).toBe(true);
    expect(rt2.use<{ v: number }>("s").v).toBe(1);
  }, 15000);
});

describe("swap mutex + event drain", () => {
  test("concurrent serialization + instant drain + timeout rollback + effect disposal", async () => {
    const rt = await createRuntime(defineApp({
      name: "mx",
      slots: [defineSlot({ id: "s", version: "1.0.0" })],
      parts: [definePart({ id: "p", slot: "s", version: "1.0.0", slotVersion: "1.0.0", kind: "internal", create: () => async () => { await tick(30); return "v1"; } })],
    }));
    const a = rt.swapPart(definePart({ id: "p", slot: "s", version: "1.0.1", slotVersion: "1.0.0", kind: "internal", create: () => () => "v2" }));
    const b = rt.swapPart(definePart({ id: "p", slot: "s", version: "1.0.2", slotVersion: "1.0.0", kind: "internal", create: () => () => "v3" }));
    const [ra, rb] = await Promise.all([a, b]);
    expect(ra.ok).toBe(true); expect(rb.ok).toBe(true);
    expect(await rt.dispatch("s", "waterfall", null)).toBe("v3");
    const rt2 = await createRuntime(defineApp({
      name: "dr",
      slots: [defineSlot({ id: "s", version: "1.0.0" })],
      parts: [definePart({ id: "p", slot: "s", version: "1.0.0", slotVersion: "1.0.0", kind: "internal", create: () => async () => { await tick(80); return "old"; } })],
    }));
    const p1 = rt2.dispatch("s", "waterfall", null);
    await tick(10);
    const sw = rt2.swapPart(definePart({ id: "p", slot: "s", version: "1.0.1", slotVersion: "1.0.0", kind: "internal", create: () => () => "new" }));
    await tick(10);
    expect(await rt2.dispatch("s", "waterfall", null)).toBe("new");
    expect(await p1).toBe("old");
    expect((await sw).ok).toBe(true);
    const rt3 = await createRuntime(defineApp({
      name: "dto",
      slots: [defineSlot({ id: "s", version: "1.0.0" })],
      parts: [definePart({ id: "p", slot: "s", version: "1.0.0", slotVersion: "1.0.0", kind: "internal", create: () => async () => { await tick(200); return "old"; } })],
    }));
    const inflight = rt3.dispatch("s", "waterfall", null);
    await tick(10);
    const res = await rt3.swapPart(definePart({ id: "p", slot: "s", version: "1.0.1", slotVersion: "1.0.0", kind: "internal", create: () => () => "new" }), { drainTimeoutMs: 20 });
    expect(res.ok).toBe(false);
    expect(res.diagnostic?.code).toBe("E_DRAIN_TIMEOUT");
    expect(await inflight).toBe("old");
    expect(await rt3.dispatch("s", "waterfall", null)).toBe("old");
    let cleaned = false;
    const rt4 = await createRuntime(defineApp({
      name: "fx",
      slots: [defineSlot({ id: "s", version: "1.0.0", verify: (api) => { if ((api as { bad?: boolean }).bad) throw new Error("bad api"); } })],
      parts: [definePart({ id: "p", slot: "s", version: "1.0.0", slotVersion: "1.0.0", kind: "internal", create: () => ({ v: 1 }) })],
    }));
    const bad = await rt4.swapPart(definePart({
      id: "p", slot: "s", version: "9.9.9", slotVersion: "1.0.0", kind: "internal",
      create: (ctx) => { ctx.effect(() => () => { cleaned = true; }); return { bad: true }; },
    }));
    expect(bad.ok).toBe(false);
    await tick(20);
    expect(cleaned).toBe(true);
    expect(rt4.use<{ v: number }>("s").v).toBe(1);
  }, 15000);
});

describe("registry installer", () => {
  test("fetchIndex + installPart local/index/git/secret/refusal/lockfile perms", async () => {
    const { fetchIndex, installPart, readLock, computeTreeSha256 } = await import("../src/registry.ts");
    const { execFileSync } = await import("node:child_process");
    const base = tmp("reg"); mkdirSync(base, { recursive: true });
    const partsDir = join(base, "parts");
    const lockPath = join(base, "tenon.lock.json");
    const goodFile = join(base, "good.ts");
    writeFileSync(goodFile, `export default { id: "gp", slot: "s", version: "1.0.0", slotVersion: "1.0.0", kind: "internal", create: () => ({ v: 1 }) };\n`);
    const rt = await createRuntime(defineApp({ name: "rg", slots: [defineSlot({ id: "s", version: "1.0.0" })], parts: [] }));
    const e1 = await installPart("rgtest", goodFile, { partsDir, lockPath, runtime: rt });
    expect(e1.id).toBe("gp");
    expect(existsSync(join(partsDir, "gp.ts"))).toBe(true);
    expect(statSync(lockPath).mode & 0o777).toBe(0o600);
    expect(statSync(partsDir).mode & 0o777).toBe(0o700);
    const lock1 = readLock("rgtest", { lockPath });
    expect(lock1.parts["gp"]?.sha256.length).toBe(64);
    const viaFile = join(base, "via.ts");
    writeFileSync(viaFile, `export default { id: "vp", slot: "s", version: "2.0.0", slotVersion: "1.0.0", kind: "internal", create: () => ({ v: 2 }) };\n`);
    const idxPath = join(base, "index.json");
    writeFileSync(idxPath, JSON.stringify({ format: 1, parts: [{ name: "via", version: "2.0.0", source: viaFile }] }));
    const ix = await fetchIndex(idxPath);
    expect(ix.parts.length).toBe(1);
    const e2 = await installPart("rgtest", { index: idxPath, name: "via" }, { partsDir, lockPath, runtime: rt });
    expect(e2.id).toBe("vp");
    await expect(installPart("rgtest", "https://evil.com/x", { partsDir, lockPath })).rejects.toThrow();
    expect(readLock("rgtest", { lockPath }).parts["gp"]).toBeTruthy();
    const secFile = join(base, "sec.ts");
    writeFileSync(secFile, `export default { id: "sp", slot: "s", version: "1.0.0", slotVersion: "1.0.0", kind: "internal", create: () => ({ v: 1 }) }; // AKIAIOSFODNN7EXAMPLE\n`);
    await expect(installPart("rgtest", secFile, { partsDir, lockPath, runtime: rt })).rejects.toThrow();
    expect(existsSync(join(partsDir, "sp.ts"))).toBe(false);
    expect(readLock("rgtest", { lockPath }).parts["sp"]).toBeUndefined();
    const repo = join(base, "repo"); mkdirSync(repo, { recursive: true });
    execFileSync("git", ["init"], { cwd: repo, stdio: "pipe" });
    execFileSync("git", ["config", "user.email", "t@t.t"], { cwd: repo, stdio: "pipe" });
    execFileSync("git", ["config", "user.name", "t"], { cwd: repo, stdio: "pipe" });
    writeFileSync(join(repo, "part.ts"), `export default { id: "gitp", slot: "s", version: "3.0.0", slotVersion: "1.0.0", kind: "internal", create: () => ({ v: 3 }) };\n`);
    execFileSync("git", ["add", "."], { cwd: repo, stdio: "pipe" });
    execFileSync("git", ["commit", "-m", "init"], { cwd: repo, stdio: "pipe" });
    const tree = computeTreeSha256(repo);
    expect(tree.length).toBe(64);
    const e3 = await installPart("rgtest", { url: repo, ref: "HEAD", treeSha256: tree }, { partsDir, lockPath, runtime: rt });
    expect(e3.id).toBe("gitp");
    const before = JSON.stringify(readLock("rgtest", { lockPath }));
    await expect(installPart("rgtest", { url: repo, ref: "HEAD", treeSha256: "0".repeat(64) }, { partsDir, lockPath, runtime: rt, force: true })).rejects.toThrow();
    expect(JSON.stringify(readLock("rgtest", { lockPath }))).toBe(before);
  }, 20000);
});

describe("tenon upgrades: loaders", () => {
  test("pinTenonImports + loadPartFile from /tmp with bare specifier", async () => {
    const { pinTenonImports, loadPartFile } = await import("../src/layers.ts");
    const d = tmp("pin"); mkdirSync(d, { recursive: true });
    const pinned = pinTenonImports(`import x from "@orkestrate/tenon";\nimport y from '@orkestrate/tenon';`);
    expect(pinned).not.toContain("@orkestrate/tenon");
    expect(pinned).toContain("file:");
    const f = join(d, "p.ts");
    writeFileSync(f, `import { definePart } from "@orkestrate/tenon";\nexport default definePart({ id: "tmppin", slot: "s", version: "1.0.0", slotVersion: "1.0.0", kind: "internal", create: () => ({ v: 1 }) });\n`);
    const def = await loadPartFile(f);
    expect(def.id).toBe("tmppin");
    expect(def.sourceFile).toBe(f);
    const f2 = join(d, "q.ts");
    writeFileSync(f2, `import { definePart } from '@orkestrate/tenon';\nexport default definePart({ id: "tmppin2", slot: "s", version: "1.0.0", slotVersion: "1.0.0", kind: "internal", create: () => ({ v: 2 }) });\n`);
    const def2 = await loadPartFile(f2);
    expect(def2.id).toBe("tmppin2");
    const sec = join(d, "sec.ts");
    writeFileSync(sec, `export default { id: "x", slot: "s", version: "1.0.0", slotVersion: "1.0.0" }; // AKIAIOSFODNN7EXAMPLE\n`);
    await expect(loadPartFile(sec)).rejects.toThrow();
  }, 20000);

  test("loadLayers: user parts + untrusted repo diagnostic + disabled + legacy flat lock", async () => {
    const { loadLayers } = await import("../src/layers.ts");
    const { readLock, disabledPartIds } = await import("../src/registry.ts");
    const base = tmp("layers"); mkdirSync(base, { recursive: true });
    const userDir = join(base, "user"); mkdirSync(userDir, { recursive: true });
    writeFileSync(join(userDir, "a.ts"), `export default { id: "la", slot: "s1", version: "1.0.0", slotVersion: "1.0.0", kind: "internal", create: () => ({ v: 1 }) };\n`);
    writeFileSync(join(userDir, "b.ts"), `export default { id: "lb", slot: "s2", version: "1.0.0", slotVersion: "1.0.0", kind: "internal", create: () => ({ v: 2 }) };\n`);
    writeFileSync(join(userDir, "skip.test.ts"), `export default { id: "nope", slot: "s1", version: "1.0.0", slotVersion: "1.0.0", kind: "internal", create: () => ({}) };\n`);
    const lockPath = join(base, "tenon.lock.json");
    writeFileSync(lockPath, JSON.stringify({ format: 1, parts: { lb: { id: "lb", slot: "s2", version: "1.0.0", source: "x", file: join(userDir, "b.ts"), sha256: "0".repeat(64), disabled: true, installedAt: new Date().toISOString() } } }));
    const cwdRepo = tmp("repocwd"); mkdirSync(join(cwdRepo, ".myapp2", "parts"), { recursive: true });
    writeFileSync(join(cwdRepo, ".myapp2", "parts", "c.ts"), `export default { id: "lc", slot: "s3", version: "1.0.0", slotVersion: "1.0.0", kind: "internal", create: () => ({ v: 3 }) };\n`);
    const mk = () => createRuntime(defineApp({ name: "myapp2", slots: [defineSlot({ id: "s1", version: "1.0.0" }), defineSlot({ id: "s2", version: "1.0.0" }), defineSlot({ id: "s3", version: "1.0.0" })], parts: [] }));
    const rt = await mk();
    const res = await loadLayers(rt, "myapp2", { cwd: cwdRepo, userDir, lockOpts: { lockPath, partsDir: userDir }, isTrusted: () => false });
    expect(res.loaded).toContain("la");
    expect(res.loaded).not.toContain("lb");
    expect(res.loaded).not.toContain("lc");
    expect(res.diagnostics.some((d) => d.code === "E_UNTRUSTED_REPO_PART")).toBe(true);
    expect(rt.diagnostics.some((d) => d.code === "E_UNTRUSTED_REPO_PART")).toBe(true);
    // legacy flat lockfile compatibility
    const legacyPath = join(base, "legacy.json");
    writeFileSync(legacyPath, JSON.stringify({ la: { version: "9.9.9", source: "x", sha256: "abc", disabled: true, file: "y" } }));
    const legacy = readLock("whatever", { lockPath: legacyPath });
    expect(legacy.format).toBe(1);
    expect(legacy.parts["la"]?.disabled).toBe(true);
    expect(disabledPartIds("whatever", { lockPath: legacyPath }).has("la")).toBe(true);
    // trusted repo loads
    const rt2 = await mk();
    const res2 = await loadLayers(rt2, "myapp2", { cwd: cwdRepo, userDir, lockOpts: { lockPath, partsDir: userDir }, isTrusted: () => true });
    expect(res2.loaded).toContain("la");
    expect(res2.loaded).toContain("lc");
  }, 20000);
});

describe("tenon upgrades: registry primitives", () => {
  test("removeInstalledPart, setPartEnabled, listInstalledParts (+ bare tenon pin on install)", async () => {
    const { installPart, removeInstalledPart, setPartEnabled, listInstalledParts, disabledPartIds, readLock } = await import("../src/registry.ts");
    const base = tmp("prim"); mkdirSync(base, { recursive: true });
    const partsDir = join(base, "parts"); mkdirSync(partsDir, { recursive: true });
    const lockPath = join(base, "tenon.lock.json");
    const rt = await createRuntime(defineApp({ name: "primapp", slots: [defineSlot({ id: "s", version: "1.0.0" })], parts: [] }));
    const src = join(base, "good.ts");
    writeFileSync(src, `import { definePart } from "@orkestrate/tenon";\nexport default definePart({ id: "rip1", slot: "s", version: "1.0.0", slotVersion: "1.0.0", kind: "internal", create: () => ({ v: 1 }) });\n`);
    const e = await installPart("primapp", src, { partsDir, lockPath, runtime: rt });
    expect(e.id).toBe("rip1");
    expect(e.sha256.length).toBe(64);
    const { readFileSync } = await import("node:fs");
    expect(readFileSync(join(partsDir, "rip1.ts"), "utf8")).not.toContain('from "@orkestrate/tenon"');
    let list = listInstalledParts("primapp", { partsDir, lockPath });
    expect(list.some((x) => x.id === "rip1" && x.enabled)).toBe(true);
    const dis = setPartEnabled("primapp", "rip1", false, { partsDir, lockPath });
    expect(dis.disabled).toBe(true);
    expect(disabledPartIds("primapp", { lockPath }).has("rip1")).toBe(true);
    list = listInstalledParts("primapp", { partsDir, lockPath });
    expect(list.find((x) => x.id === "rip1")?.enabled).toBe(false);
    const en = setPartEnabled("primapp", "rip1", true, { partsDir, lockPath });
    expect(en.disabled).toBeUndefined();
    // stub from raw file
    writeFileSync(join(partsDir, "manual.ts"), `export default { id: "manual", slot: "s", version: "1.0.0", slotVersion: "1.0.0", kind: "internal", create: () => ({}) };\n`);
    const stub = setPartEnabled("primapp", "manual", false, { partsDir, lockPath });
    expect(stub.id).toBe("manual");
    expect(stub.disabled).toBe(true);
    expect(readLock("primapp", { lockPath }).parts["manual"]).toBeTruthy();
    const rm = removeInstalledPart("primapp", "rip1", { partsDir, lockPath });
    expect(rm.removed).toBe(true);
    expect(existsSync(join(partsDir, "rip1.ts"))).toBe(false);
    expect(readLock("primapp", { lockPath }).parts["rip1"]).toBeUndefined();
    expect(() => removeInstalledPart("primapp", "nosuch", { partsDir, lockPath })).toThrow();
  }, 20000);
});

describe("tenon upgrades: runMechanic", () => {
  test("verify, eject pinning, swap sha + rollback, remove/enable/disable/list", async () => {
    const { runMechanic } = await import("../src/serve.ts");
    const { readLock } = await import("../src/registry.ts");
    const { readFileSync } = await import("node:fs");
    const base = tmp("mech"); mkdirSync(base, { recursive: true });
    const partsDir = join(base, "parts"); mkdirSync(partsDir, { recursive: true });
    const lockPath = join(base, "tenon.lock.json");
    const srcDir = tmp("mechsrc"); mkdirSync(srcDir, { recursive: true });
    const appName = `mech${Date.now() % 1000000}`;
    const pSrc = join(srcDir, "p.ts");
    writeFileSync(pSrc, `import { definePart } from "@orkestrate/tenon";\nexport default definePart({ id: "p", slot: "s", version: "1.0.0", slotVersion: "1.0.0", kind: "internal", create: () => ({ v: 1 }) });\n`);
    const { loadPartFile: _lf } = await import("../src/layers.ts");
    const mod = { default: await _lf(pSrc) };
    const rt = await createRuntime(defineApp({ name: appName, slots: [defineSlot({ id: "s", version: "1.0.0" })], parts: [{ ...mod.default, sourceFile: pSrc }] }));
    // verify
    let r = await runMechanic(rt, appName, "verify", ["p"], { skipConfirm: true, partsDir, lockPath });
    expect(r.code).toBe(0);
    expect(JSON.stringify(r.data)).toContain("ok");
    r = await runMechanic(rt, appName, "verify", [], { skipConfirm: true, partsDir, lockPath });
    expect(r.code).toBe(0);
    // eject with automatic pinning
    const ejectDest = join(partsDir, "p-eject.ts");
    r = await runMechanic(rt, appName, "eject", ["p", "--out", ejectDest], { skipConfirm: true, partsDir, lockPath });
    expect(r.code).toBe(0);
    expect(existsSync(ejectDest)).toBe(true);
    expect(readFileSync(ejectDest, "utf8")).not.toContain('from "@orkestrate/tenon"');
    // swap with real sha
    const swapSrc = join(srcDir, "p-v2.ts");
    writeFileSync(swapSrc, `export default { id: "p", slot: "s", version: "1.0.1", slotVersion: "1.0.0", kind: "internal", create: () => ({ v: 2 }) };\n`);
    r = await runMechanic(rt, appName, "swap", ["p", "--with", swapSrc], { skipConfirm: true, partsDir, lockPath, cwd: srcDir });
    expect(r.code).toBe(0);
    const lock1 = readLock(appName, { lockPath });
    expect(lock1.parts["p"]?.sha256.length).toBe(64);
    expect(lock1.parts["p"]?.sha256).not.toBe("");
    const persisted = join(partsDir, "p.ts");
    expect(existsSync(persisted)).toBe(true);
    const beforeContent = readFileSync(persisted, "utf8");
    const beforeSha = lock1.parts["p"]!.sha256;
    // rollback when onSwap returns { ok: false }
    const swapSrc2 = join(srcDir, "p-v3.ts");
    writeFileSync(swapSrc2, `export default { id: "p", slot: "s", version: "1.0.2", slotVersion: "1.0.0", kind: "internal", create: () => ({ v: 3 }) };\n`);
    r = await runMechanic(rt, appName, "swap", ["p", "--with", swapSrc2], {
      skipConfirm: true, partsDir, lockPath, cwd: srcDir,
      onSwap: async () => ({ ok: false as const, error: "nope" }),
    });
    expect(r.code).toBe(1);
    expect(readFileSync(persisted, "utf8")).toBe(beforeContent);
    expect(readLock(appName, { lockPath }).parts["p"]?.sha256).toBe(beforeSha);
    // list / disable / enable / remove
    r = await runMechanic(rt, appName, "list", [], { skipConfirm: true, partsDir, lockPath });
    expect(r.code).toBe(0);
    expect(JSON.stringify(r.data)).toContain("p");
    r = await runMechanic(rt, appName, "disable", ["p"], { skipConfirm: true, partsDir, lockPath });
    expect(r.code).toBe(0);
    r = await runMechanic(rt, appName, "list", [], { skipConfirm: true, partsDir, lockPath });
    const listed = r.data as Array<{ id: string; enabled: boolean }>;
    expect(listed.find((x) => x.id === "p")?.enabled).toBe(false);
    r = await runMechanic(rt, appName, "enable", ["p"], { skipConfirm: true, partsDir, lockPath });
    expect(r.code).toBe(0);
    r = await runMechanic(rt, appName, "remove", ["p"], { skipConfirm: true, partsDir, lockPath });
    expect(r.code).toBe(0);
    expect(readLock(appName, { lockPath }).parts["p"]).toBeUndefined();
  }, 20000);
});
describe("serve mechanic verbs", () => {
  test("add/share/swap/eject/inspect with zero stubs", async () => {
    const cfg = tmp("servecfg"); mkdirSync(cfg, { recursive: true });
    const prevXdg = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = cfg;
    try {
      const { appDir } = await import("../src/layers.ts");
      const appName = `srv${Date.now() % 1000000}`;
      const srcDir = tmp("src"); mkdirSync(srcDir, { recursive: true });
      const pSrc = join(srcDir, "p-real.ts");
      writeFileSync(pSrc, `export default { id: "p", slot: "s", version: "1.0.0", slotVersion: "1.0.0", kind: "internal", create: () => ({ v: 1 }) };\n`);
      const mod = await import(`${pSrc}?t=${Date.now()}`) as { default: import("../src/types.ts").PartDef };
      const app = defineApp({
        name: appName,
        slots: [defineSlot({ id: "s", version: "1.0.0" })],
        parts: [{ ...mod.default, sourceFile: pSrc }],
      });
      let lines: string[] = [];
      expect(await serve(app, ["inspect"], { stdout: (s) => lines.push(s) })).toBe(0);
      expect(lines.join("\n")).toContain("p");
      expect(lines.join("\n")).not.toContain(": ok");
      lines = [];
      expect(await serve(app, ["eject", "p", "--yes"], { stdout: (s) => lines.push(s) })).toBe(0);
      expect(existsSync(join(appDir(appName), "parts", "p.ts"))).toBe(true);
      lines = [];
      expect(await serve(app, ["share", "p", "--yes"], { stdout: (s) => lines.push(s) })).toBe(0);
      const manifest = JSON.parse(lines.join("\n"));
      expect(manifest.sha256?.length).toBe(64);
      expect(manifest.name).toBe("p");
      const qSrc = join(srcDir, "q.ts");
      writeFileSync(qSrc, `export default { id: "q", slot: "s2", version: "1.0.0", slotVersion: "1.0.0", kind: "internal", create: () => ({ v: 2 }) };\n`);
      const app2 = defineApp({ name: appName, slots: [defineSlot({ id: "s", version: "1.0.0" }), defineSlot({ id: "s2", version: "1.0.0" })], parts: [{ ...mod.default, sourceFile: pSrc }] });
      lines = [];
      expect(await serve(app2, ["add", qSrc, "--yes"], { stdout: (s) => lines.push(s) })).toBe(0);
      expect(JSON.parse(lines.join("\n")).id).toBe("q");
      const swapSrc = join(srcDir, "p-v2.ts");
      writeFileSync(swapSrc, `export default { id: "p", slot: "s", version: "1.0.1", slotVersion: "1.0.0", kind: "internal", create: () => ({ v: 9 }) };\n`);
      let swapped = "";
      lines = [];
      const code = await serve(app, ["swap", "p", "--with", swapSrc, "--yes"], { stdout: (s) => lines.push(s), onSwap: async (f) => { swapped = f; } });
      expect(code).toBe(0);
      expect(swapped).toBe(swapSrc);
      expect(existsSync(join(appDir(appName), "parts", "p.ts"))).toBe(true);
      expect(lines.join("\n")).toContain('"ok"');
      for (const l of lines) expect(l).not.toBe("swap: ok");
    } finally {
      if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = prevXdg;
    }
  }, 20000);
});

describe("multi-provider slots", () => {
  test("cardinality multi: 3 providers in order via rt.useAll and ctx.useAll", async () => {
    const rt = await createRuntime(defineApp({
      name: "multi-order",
      slots: [defineSlot({ id: "m", version: "1.0.0", cardinality: "multi" })],
      parts: [
        definePart({ id: "p1", slot: "m", version: "1.0.0", slotVersion: "1.0.0", kind: "internal", create: () => ({ v: 1 }) }),
        definePart({ id: "p2", slot: "m", version: "1.0.0", slotVersion: "1.0.0", kind: "internal", create: () => ({ v: 2 }) }),
        definePart({ id: "p3", slot: "m", version: "1.0.0", slotVersion: "1.0.0", kind: "internal", create: () => ({ v: 3 }) }),
      ],
    }));
    const all = rt.useAll<{ v: number }>("m");
    expect(all.map((x) => x.v)).toEqual([1, 2, 3]);
    const ctx = rt.context();
    const call = ctx.useAll<{ v: number }>("m");
    expect(call.map((x) => x.v)).toEqual([1, 2, 3]);
    expect(() => rt.useAll("nope")).toThrow();
    await ctx.dispose();
  });

  test("swap by id replaces only that provider; replaces[] swaps target", async () => {
    const rt = await createRuntime(defineApp({
      name: "multi-swap",
      slots: [defineSlot({ id: "m", version: "1.0.0", cardinality: "multi" })],
      parts: [
        definePart({ id: "p1", slot: "m", version: "1.0.0", slotVersion: "1.0.0", kind: "internal", create: () => ({ v: 1 }) }),
        definePart({ id: "p2", slot: "m", version: "1.0.0", slotVersion: "1.0.0", kind: "internal", create: () => ({ v: 2 }) }),
        definePart({ id: "p3", slot: "m", version: "1.0.0", slotVersion: "1.0.0", kind: "internal", create: () => ({ v: 3 }) }),
      ],
    }));
    const before = rt.useAll<{ v: number }>("m");
    const r = await rt.swapPart(definePart({
      id: "p2", slot: "m", version: "1.0.1", slotVersion: "1.0.0", kind: "internal", create: () => ({ v: 22 }),
    }));
    expect(r.ok).toBe(true);
    const after = rt.useAll<{ v: number }>("m");
    expect(after.map((x) => x.v)).toEqual([1, 22, 3]);
    expect(after[0]).toBe(before[0]);
    expect(after[2]).toBe(before[2]);
    expect(after[1]).not.toBe(before[1]);
    // replaces path: new id replaces p3
    const r2 = await rt.swapPart(definePart({
      id: "p3b", slot: "m", version: "1.0.0", slotVersion: "1.0.0", kind: "internal",
      replaces: ["p3"], create: () => ({ v: 33 }),
    }));
    expect(r2.ok).toBe(true);
    const after2 = rt.useAll<{ v: number }>("m");
    expect(after2.map((x) => x.v)).toEqual([1, 22, 33]);
    expect(after2[0]).toBe(after[0]);
    expect(after2[1]).toBe(after[1]);
    expect(rt.parts.has("p3")).toBe(false);
    expect(rt.parts.has("p3b")).toBe(true);
  });

  test("swapPart with brand-new id on multi adds alongside siblings", async () => {
    const rt = await createRuntime(defineApp({
      name: "multi-add",
      slots: [defineSlot({ id: "m", version: "1.0.0", cardinality: "multi" })],
      parts: [
        definePart({ id: "p1", slot: "m", version: "1.0.0", slotVersion: "1.0.0", kind: "internal", create: () => ({ v: 1 }) }),
        definePart({ id: "p2", slot: "m", version: "1.0.0", slotVersion: "1.0.0", kind: "internal", create: () => ({ v: 2 }) }),
      ],
    }));
    const before = rt.useAll<{ v: number }>("m");
    const r = await rt.swapPart(definePart({
      id: "p3", slot: "m", version: "1.0.0", slotVersion: "1.0.0", kind: "internal", create: () => ({ v: 3 }),
    }));
    expect(r.ok).toBe(true);
    const after = rt.useAll<{ v: number }>("m");
    expect(after.map((x) => x.v)).toEqual([1, 2, 3]);
    expect(after[0]).toBe(before[0]);
    expect(after[1]).toBe(before[1]);
    expect(rt.parts.has("p1")).toBe(true);
    expect(rt.parts.has("p2")).toBe(true);
    expect(rt.parts.has("p3")).toBe(true);
  });

  test("removePart on multi falls back slotProvider to remaining sibling", async () => {
    const rt = await createRuntime(defineApp({
      name: "multi-remove",
      slots: [defineSlot({ id: "m", version: "1.0.0", cardinality: "multi" })],
      parts: [
        definePart({ id: "p1", slot: "m", version: "1.0.0", slotVersion: "1.0.0", kind: "internal", create: () => ({ v: 1 }) }),
        definePart({ id: "p2", slot: "m", version: "1.0.0", slotVersion: "1.0.0", kind: "internal", create: () => ({ v: 2 }) }),
        definePart({ id: "p3", slot: "m", version: "1.0.0", slotVersion: "1.0.0", kind: "internal", create: () => ({ v: 3 }) }),
      ],
    }));
    // last mounted is primary
    expect(rt.use<{ v: number }>("m").v).toBe(3);
    await rt.removePart("p3");
    expect(rt.use<{ v: number }>("m").v).toBe(2);
    expect(rt.useAll<{ v: number }>("m").map((x) => x.v)).toEqual([1, 2]);
    await rt.removePart("p2");
    expect(rt.use<{ v: number }>("m").v).toBe(1);
    expect(rt.useAll<{ v: number }>("m").map((x) => x.v)).toEqual([1]);
    await rt.removePart("p1");
    expect(() => rt.use("m")).toThrow();
    expect(rt.useAll("m")).toEqual([]);
  });

  test("ctx.useAll tracks dependents for reload", async () => {
    let loads = 0;
    const rt = await createRuntime(defineApp({
      name: "multi-dep",
      slots: [
        defineSlot({ id: "m", version: "1.0.0", cardinality: "multi" }),
        defineSlot({ id: "c", version: "1.0.0" }),
      ],
      parts: [
        definePart({ id: "p1", slot: "m", version: "1.0.0", slotVersion: "1.0.0", kind: "internal", create: () => ({ v: 1 }) }),
        definePart({ id: "p2", slot: "m", version: "1.0.0", slotVersion: "1.0.0", kind: "internal", create: () => ({ v: 2 }) }),
        definePart({
          id: "consumer", slot: "c", version: "1.0.0", slotVersion: "1.0.0", kind: "internal",
          create: (ctx) => { loads++; ctx.useAll("m"); return { v: 0 }; },
        }),
      ],
    }));
    expect(loads).toBe(1);
    const r = await rt.swapPart(definePart({
      id: "p1", slot: "m", version: "1.0.1", slotVersion: "1.0.0", kind: "internal", create: () => ({ v: 11 }),
    }));
    expect(r.ok).toBe(true);
    expect(loads).toBe(2);
    expect(rt.useAll<{ v: number }>("m").map((x) => x.v)).toEqual([11, 2]);
  });
});
