import { readFileSync, existsSync, mkdirSync, writeFileSync, chmodSync } from "node:fs";
import { dirname } from "node:path";
import { pinTenonImports } from "./layers.ts";
import { CtxImpl, scanSecretLiterals } from "./context.ts";
import { satisfiesCaret } from "./slots.ts";
import { spawnStdio } from "./stdio.ts";
import { SuspendSignal, TenonError } from "./types.ts";
import type { AppDef, Diagnostic, DispatchMode, DispatchOpts, FiberState, PartDef, ScopePolicy, SlotCardinality, TenonContext } from "./types.ts";

export function definePart<TApi = unknown>(def: PartDef<TApi>): PartDef<TApi> {
  if (!def.id || !def.slot || !def.version || !def.slotVersion) throw new TenonError("E_PART", "part needs id/slot/version/slotVersion");
  if (!def.create && !def.run && !def.exec && !def.stdio) throw new TenonError("E_PART", `part ${def.id} needs create|run|exec|stdio`);
  return { ...def };
}

interface Entry {
  def: PartDef; api: unknown; ctx: CtxImpl; state: FiberState;
  active: number; next?: { def: PartDef; api: unknown; ctx: CtxImpl; active: number };
  drainResolvers?: Array<() => void>;
}

function toCallable(api: unknown): ((input: unknown) => unknown) | null {
  if (typeof api === "function") return api as (i: unknown) => unknown;
  if (api && typeof api === "object") {
    const o = api as Record<string, unknown>;
    if (typeof o.exec === "function") return (i) => (o.exec as (a: unknown) => unknown)(i);
    if (typeof o.run === "function") return (i) => (o.run as (a: unknown) => unknown)(i);
  }
  return null;
}

export interface RuntimeOpts { secrets?: Record<string, string>; policy?: ScopePolicy }

export class TenonRuntime {
  slots = new Map<string, { version: string; verify?: (api: unknown) => void | Promise<void>; cardinality: SlotCardinality }>();
  parts = new Map<string, Entry>();
  slotProvider = new Map<string, string>();
  slotEpoch = new Map<string, number>();
  dependents = new Map<string, Set<string>>();
  diagnostics: Diagnostic[] = [];
  secrets: Record<string, string>;
  policy?: ScopePolicy;
  private swapLocks = new Map<string, Promise<unknown>>();
  constructor(private app: AppDef, opts: RuntimeOpts = {}) {
    this.secrets = opts.secrets ?? {};
    this.policy = opts.policy;
    for (const s of app.slots) this.slots.set(s.id, { version: s.version, verify: s.verify, cardinality: s.cardinality ?? "single" });
  }
  context(): TenonContext {
    return this.mkCtx();
  }
  async boot(): Promise<this> {
    for (const p of this.app.parts) {
      this.verifyPart(p);
      const ctx = this.mkCtx();
      try {
        const api = await this.buildApi(p, ctx);
        this.instantiate(p, api, ctx);
      } catch (err) {
        await ctx.dispose().catch(() => {});
        throw err;
      }
    }
    return this;
  }
  fingerprintOf = (slotId: string): string => {
    const pid = this.slotProvider.get(slotId) ?? "?";
    const e = this.parts.get(pid);
    const sv = e?.def.slotVersion ?? "?";
    return `${this.slotEpoch.get(slotId) ?? 0}:${pid}:${sv}`;
  };
  use<T = unknown>(slotId: string): T {
    const pid = this.slotProvider.get(slotId);
    if (!pid) throw new TenonError("E_NO_SLOT", `no provider for ${slotId}`, { slotId });
    const e = this.parts.get(pid)!;
    return (e.next?.api ?? e.api) as T;
  }
  useAll<T = unknown>(slotId: string): T[] {
    if (!this.slots.has(slotId)) throw new TenonError("E_NO_SLOT", `no provider for ${slotId}`, { slotId });
    const out: unknown[] = [];
    for (const e of this.parts.values()) {
      if (e.def.slot === slotId) out.push(e.next?.api ?? e.api);
    }
    return out as T[];
  }
  private resolve = (slotId: string, ctx: CtxImpl): unknown => {
    const pid = this.slotProvider.get(slotId);
    if (!pid) throw new TenonError("E_NO_SLOT", `no provider for ${slotId}`, { slotId });
    const e = this.parts.get(pid)!;
    const fp = this.fingerprintOf(slotId);
    ctx.fingerprints.set(slotId, fp);
    const set = this.dependents.get(slotId) ?? new Set<string>();
    const owner = this.ownerOf(ctx);
    if (owner) set.add(owner);
    this.dependents.set(slotId, set);
    return e.next?.api ?? e.api;
  };
  private resolveAll = (slotId: string, ctx: CtxImpl): unknown[] => {
    if (!this.slots.has(slotId)) throw new TenonError("E_NO_SLOT", `no provider for ${slotId}`, { slotId });
    const fp = this.fingerprintOf(slotId);
    ctx.fingerprints.set(slotId, fp);
    const set = this.dependents.get(slotId) ?? new Set<string>();
    const owner = this.ownerOf(ctx);
    if (owner) set.add(owner);
    this.dependents.set(slotId, set);
    const out: unknown[] = [];
    for (const e of this.parts.values()) {
      if (e.def.slot === slotId) out.push(e.next?.api ?? e.api);
    }
    return out;
  };
  private ownerOf(ctx: CtxImpl): string | undefined {
    for (const [id, e] of this.parts) if (e.ctx === ctx) return id;
    for (const [id, e] of this.parts) if (e.next?.ctx === ctx) return id;
    return undefined;
  }
  private mkCtx(): CtxImpl {
    return new CtxImpl(this.resolve, this.fingerprintOf, this.policy, this.secrets, (s, m, i, o) => this.dispatch(s, m, i, o), undefined, this.resolveAll);
  }
  private instantiate(def: PartDef, api: unknown, ctx: CtxImpl): Entry {
    const e: Entry = { def, api, ctx, state: "ACTIVE", active: 0 };
    this.parts.set(def.id, e);
    this.slotProvider.set(def.slot, def.id);
    if (!this.slotEpoch.has(def.slot)) this.slotEpoch.set(def.slot, 0);
    for (const s of ctx.usedSlots) {
      const set = this.dependents.get(s) ?? new Set<string>();
      set.add(def.id); this.dependents.set(s, set);
    }
    return e;
  }
  verifyPart(def: PartDef): { def: PartDef; api: unknown; ctx: CtxImpl } {
    const slot = this.slots.get(def.slot);
    if (!slot) throw new TenonError("E_NO_SLOT", `unknown slot ${def.slot}`, { partId: def.id });
    if (!satisfiesCaret(def.slotVersion, slot.version)) {
      throw new TenonError("E_VERSION", `${def.id}: slotVersion ${def.slotVersion} incompatible with slot ${slot.version}`);
    }
    if (def.sourceFile && existsSync(def.sourceFile)) {
      const text = readFileSync(def.sourceFile, "utf8");
      const hits = scanSecretLiterals(text);
      if (hits.length > 0) throw new TenonError("E_SECRET_LITERAL", `secret literal in ${def.sourceFile}`, { hits });
    }
    return { def, api: undefined, ctx: this.mkCtx() };
  }
  private async buildApi(def: PartDef, ctx: CtxImpl): Promise<unknown> {
    const slot = this.slots.get(def.slot)!;
    let api: unknown;
    if (def.stdio && !def.create && !def.run && !def.exec) {
      const h = spawnStdio(def.stdio.cmd, { slot: def.slot, part: def.id, timeoutMs: def.stdio.timeoutMs, maxBytes: def.stdio.maxBytes });
      ctx.effect(() => () => h.dispose());
      api = {
        id: def.id,
        exec: (input: unknown) => h.call(input),
        call: (input: unknown) => h.call(input),
        inspect: () => h.inspect(),
        health: () => h.health(),
        dispose: () => h.dispose(),
      };
    } else if (def.create) api = await def.create(ctx);
    else if (def.run) api = await def.run(ctx);
    else if (def.exec) { const ex = def.exec; api = { exec: (a: unknown) => ex((a ?? {}) as Record<string, string>, ctx) }; }
    else throw new TenonError("E_PART", `part ${def.id} needs create|run|exec|stdio`);
    if (slot.verify) await slot.verify(api);
    return api;
  }
  async addPart(def: PartDef, opts?: { ctx?: TenonContext }): Promise<void> {
    if (opts?.ctx) {
      const iso = opts.ctx as CtxImpl;
      this.verifyPart(def);
      const partCtx = this.mkCtx();
      try {
        const api = await this.buildApi(def, partCtx);
        iso.provide(def.slot, api);
        iso.effect(() => () => partCtx.dispose().catch(() => {}));
      } catch (err) {
        await partCtx.dispose().catch(() => {});
        throw err;
      }
      return;
    }
    this.verifyPart(def);
    const ctx = this.mkCtx();
    try {
      const api = await this.buildApi(def, ctx);
      this.instantiate(def, api, ctx);
    } catch (err) {
      await ctx.dispose().catch(() => {});
      throw err;
    }
  }
  async removePart(id: string): Promise<void> {
    const e = this.parts.get(id);
    if (!e) throw new TenonError("E_NO_PART", `no part ${id}`);
    e.state = "UNLOADING";
    await e.ctx.dispose();
    e.state = "DISPOSED";
    this.parts.delete(id);
    if (this.slotProvider.get(e.def.slot) === id) {
      let fallback: string | undefined;
      for (const [pid, ent] of this.parts) {
        if (ent.def.slot === e.def.slot) fallback = pid;
      }
      if (fallback) this.slotProvider.set(e.def.slot, fallback);
      else this.slotProvider.delete(e.def.slot);
    }
  }
  async swapPart(newDef: PartDef, opts?: { drainTimeoutMs?: number }): Promise<{ ok: boolean; diagnostic?: Diagnostic }> {
    const key = newDef.slot;
    const prev = this.swapLocks.get(key) ?? Promise.resolve();
    let release: () => void = () => {};
    const cur = new Promise<void>((res) => { release = res; });
    const mine = prev.catch(() => {}).then(() => cur);
    this.swapLocks.set(key, mine.catch(() => {}));
    const stored = this.swapLocks.get(key);
    await prev.catch(() => {});
    try {
      return await this.swapPartInner(newDef, opts);
    } finally {
      release();
      await mine.catch(() => {});
      if (this.swapLocks.get(key) === stored) this.swapLocks.delete(key);
    }
  }
  private async swapPartInner(newDef: PartDef, opts?: { drainTimeoutMs?: number }): Promise<{ ok: boolean; diagnostic?: Diagnostic }> {
    if (this.parts.has(newDef.id)) {
      return this.swapExisting(newDef.id, newDef, opts);
    }
    if (newDef.replaces?.length) {
      const found = newDef.replaces.find((id) => this.parts.has(id));
      if (found) return this.swapExisting(found, newDef, opts);
    }
    const cardinality = this.slots.get(newDef.slot)?.cardinality ?? "single";
    if (cardinality === "multi") {
      try {
        await this.addPart(newDef);
      } catch (err) {
        const d: Diagnostic = {
          code: err instanceof TenonError ? err.code : "E_SWAP_VERIFY",
          message: err instanceof Error ? err.message : String(err),
          partId: newDef.id, slotId: newDef.slot,
        };
        this.diagnostics.push(d);
        return { ok: false, diagnostic: d };
      }
      return { ok: true };
    }
    const oldId = this.slotProvider.get(newDef.slot);
    if (!oldId) {
      try {
        await this.addPart(newDef);
      } catch (err) {
        const d: Diagnostic = {
          code: err instanceof TenonError ? err.code : "E_SWAP_VERIFY",
          message: err instanceof Error ? err.message : String(err),
          partId: newDef.id, slotId: newDef.slot,
        };
        this.diagnostics.push(d);
        return { ok: false, diagnostic: d };
      }
      return { ok: true };
    }
    return this.swapExisting(oldId, newDef, opts);
  }
  private async swapExisting(oldId: string, newDef: PartDef, opts?: { drainTimeoutMs?: number }): Promise<{ ok: boolean; diagnostic?: Diagnostic }> {
    const old = this.parts.get(oldId)!;
    let api: unknown; let ctx: CtxImpl;
    try {
      this.verifyPart(newDef);
      ctx = this.mkCtx();
      api = await this.buildApi(newDef, ctx);
    } catch (err) {
      // buildApi may have spawned stdio child registered on ctx; ctx may be undefined if verifyPart threw
      try {
        const maybeCtx = (typeof ctx! !== "undefined" ? ctx! : undefined) as CtxImpl | undefined;
        if (maybeCtx) await maybeCtx.dispose().catch(() => {});
      } catch { /* noop */ }
      const d: Diagnostic = {
        code: err instanceof TenonError ? err.code : "E_SWAP_VERIFY",
        message: err instanceof Error ? err.message : String(err),
        partId: newDef.id, slotId: newDef.slot,
      };
      this.diagnostics.push(d);
      return { ok: false, diagnostic: d };
    }
    const ep = (this.slotEpoch.get(newDef.slot) ?? 0) + 1;
    this.slotEpoch.set(newDef.slot, ep);
    old.next = { def: newDef, api, ctx: ctx!, active: 0 };
    if (old.active > 0) {
      if (opts?.drainTimeoutMs !== undefined) {
        const drained = await this.waitForDrain(old, opts.drainTimeoutMs);
        if (!drained) {
          old.next = undefined;
          await ctx!.dispose().catch(() => {});
          const d: Diagnostic = {
            code: "E_DRAIN_TIMEOUT",
            message: `drain timeout after ${opts.drainTimeoutMs}ms for slot ${newDef.slot}`,
            partId: newDef.id, slotId: newDef.slot,
          };
          this.diagnostics.push(d);
          return { ok: false, diagnostic: d };
        }
      } else {
        await this.waitForDrain(old);
      }
    }
    await old.ctx.dispose().catch(() => {});
    const next = old.next!;
    const e: Entry = { def: next.def, api: next.api, ctx: next.ctx, state: "ACTIVE", active: next.active };
    const wasPrimary = this.slotProvider.get(next.def.slot) === oldId;
    if (oldId === next.def.id) {
      this.parts.set(oldId, e);
    } else {
      const entries = [...this.parts.entries()];
      this.parts.clear();
      let replaced = false;
      for (const [k, v] of entries) {
        if (k === oldId) {
          this.parts.set(next.def.id, e);
          replaced = true;
        } else {
          this.parts.set(k, v);
        }
      }
      if (!replaced) this.parts.set(next.def.id, e);
    }
    if (wasPrimary) this.slotProvider.set(next.def.slot, next.def.id);
    else if (!this.slotProvider.has(next.def.slot)) this.slotProvider.set(next.def.slot, next.def.id);
    await this.reloadDependents(newDef.slot);
    return { ok: true };
  }
  private waitForDrain(old: Entry, timeoutMs?: number): Promise<boolean> {
    if (old.active <= 0) return Promise.resolve(true);
    return new Promise<boolean>((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const onDrain = () => {
        if (timer) clearTimeout(timer);
        resolve(true);
      };
      (old.drainResolvers ??= []).push(onDrain);
      // re-check: drain may have completed between check and push
      if (old.active <= 0) {
        old.drainResolvers = (old.drainResolvers ?? []).filter((f) => f !== onDrain);
        if (timer) clearTimeout(timer);
        resolve(true);
        return;
      }
      if (timeoutMs !== undefined) {
        timer = setTimeout(() => {
          old.drainResolvers = (old.drainResolvers ?? []).filter((f) => f !== onDrain);
          resolve(old.active <= 0);
        }, timeoutMs);
      }
    });
  }
  private async reloadDependents(slotId: string): Promise<void> {
    const deps = this.dependents.get(slotId);
    if (!deps) return;
    for (const pid of [...deps]) {
      const e = this.parts.get(pid);
      if (!e || pid === this.slotProvider.get(slotId)) continue;
      const want = this.fingerprintOf(slotId);
      if (e.ctx.fingerprints.get(slotId) !== want) {
        const ctx = this.mkCtx();
        try {
          const api = await this.buildApi(e.def, ctx);
          await e.ctx.dispose().catch(() => {});
          e.api = api; e.ctx = ctx;
          for (const s of ctx.usedSlots) {
            const set = this.dependents.get(s) ?? new Set<string>();
            set.add(pid); this.dependents.set(s, set);
          }
        } catch (err) {
          await ctx.dispose().catch(() => {});
          this.diagnostics.push({ code: "E_RELOAD", message: err instanceof Error ? err.message : String(err), partId: pid, slotId });
        }
      }
    }
  }
  inspectAll(): { partId: string; slot: string; version: string; state: FiberState; active: number }[] {
    return [...this.parts.values()].map((e) => ({
      partId: e.def.id, slot: e.def.slot, version: e.def.version, state: e.state, active: e.active,
    }));
  }
  ejectPart(slotOrPartId: string, outPath?: string, force: boolean | { force?: boolean; pinTenon?: boolean } = false, pinTenon = false): string {
    const e = this.parts.get(slotOrPartId) ?? [...this.parts.values()].find((x) => x.def.slot === slotOrPartId);
    if (!e) throw new TenonError("E_NO_PART", `no part/slot ${slotOrPartId}`);
    const src = e.def.sourceFile;
    if (!src || !existsSync(src)) throw new TenonError("E_NO_SOURCE", `no source for ${e.def.id} — refusing empty stub`);
    const dest = outPath ?? `${e.def.id}.eject`;
    let forceFlag = false;
    let pinFlag = pinTenon;
    if (typeof force === "object") { forceFlag = !!force.force; if (typeof force.pinTenon === "boolean") pinFlag = force.pinTenon; }
    else forceFlag = force;
    if (existsSync(dest) && !forceFlag) throw new TenonError("E_EXISTS", `${dest} exists (pass force)`);
    mkdirSync(dirname(dest), { recursive: true });
    let content = readFileSync(src);
    if (pinFlag) content = Buffer.from(pinTenonImports(content.toString("utf8")));
    writeFileSync(dest, content);
    if (pinFlag) try { chmodSync(dest, 0o600); } catch { /* noop */ }
    return dest;
  }
  private notifyDrain(entry: Entry): void {
    if (entry.active === 0 && entry.drainResolvers && entry.drainResolvers.length > 0) {
      const rs = entry.drainResolvers.splice(0);
      for (const r of rs) {
        try { r(); } catch { /* noop */ }
      }
    }
  }
  async callProvider(entry: Entry, input: unknown): Promise<unknown> {
    if (entry.next) {
      const target = entry.next;
      const fn = toCallable(target.api);
      if (!fn) return target.api;
      target.active++;
      try { return await fn(input); }
      finally {
        target.active--;
        this.notifyDrain(entry);
      }
    }
    const fn = toCallable(entry.api);
    if (!fn) return entry.api;
    entry.active++;
    try { return await fn(input); }
    finally {
      entry.active--;
      this.notifyDrain(entry);
    }
  }
  async dispatch(slotId: string, mode: DispatchMode = "emit", input?: unknown, opts: DispatchOpts = {}): Promise<unknown> {
    const providers = [...this.parts.values()].filter((e) => e.def.slot === slotId);
    if (providers.length === 0) throw new TenonError("E_NO_SLOT", `no provider for ${slotId}`);
    const runOne = (e: Entry, val: unknown): Promise<unknown> => {
      if (opts.signal?.aborted) return Promise.reject(new TenonError("E_ABORTED", "aborted"));
      const p = this.callProvider(e, val);
      if (opts.timeoutMs !== undefined) {
        let h: ReturnType<typeof setTimeout> | undefined;
        let onAbort: (() => void) | undefined;
        const t = new Promise<never>((_, rej) => {
          h = setTimeout(() => rej(new TenonError("E_TIMEOUT", `timeout ${opts.timeoutMs}ms`)), opts.timeoutMs);
          if (opts.signal) {
            onAbort = () => { if (h) clearTimeout(h); rej(new TenonError("E_ABORTED", "aborted")); };
            opts.signal!.addEventListener("abort", onAbort, { once: true });
          }
        });
        const cleanup = () => {
          if (h) clearTimeout(h);
          if (opts.signal && onAbort) opts.signal.removeEventListener("abort", onAbort);
        };
        p.then(cleanup, cleanup);
        return Promise.race([p, t]).finally(cleanup);
      } else if (opts.signal) {
        let onAbort: (() => void) | undefined;
        const ab = new Promise<never>((_, rej) => {
          onAbort = () => rej(new TenonError("E_ABORTED", "aborted"));
          opts.signal!.addEventListener("abort", onAbort, { once: true });
        });
        const cleanupAb = () => {
          if (opts.signal && onAbort) opts.signal.removeEventListener("abort", onAbort);
        };
        p.then(cleanupAb, cleanupAb);
        return Promise.race([p, ab]).finally(cleanupAb);
      }
      return p;
    };
    if (mode === "emit") return Promise.allSettled(providers.map((e) => runOne(e, input)));
    if (mode === "serial") {
      const out: unknown[] = [];
      for (const e of providers) out.push(await runOne(e, input));
      return out;
    }
    if (mode === "waterfall") {
      let cur = input;
      for (const e of providers) cur = await runOne(e, cur);
      return cur;
    }
    return Promise.all(providers.map((e) => runOne(e, input)));
  }
}

export async function createRuntime(app: AppDef, opts?: RuntimeOpts): Promise<TenonRuntime> {
  return new TenonRuntime(app, opts).boot();
}
export { SuspendSignal };
