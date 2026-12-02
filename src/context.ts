import { SuspendSignal, TenonError } from "./types.ts";
import type { Disposer, DispatchMode, DispatchOpts, EffectFn, ScopePolicy, TenonContext, UndoFn } from "./types.ts";

export { SuspendSignal, TenonError };
export type ResolveFn = (slotId: string, ctx: CtxImpl) => unknown;
export type ResolveAllFn = (slotId: string, ctx: CtxImpl) => unknown[];
export type DispatchFn = (slotId: string, mode: DispatchMode, input: unknown, opts: DispatchOpts) => Promise<unknown>;

function prefixHit(pat: string, slotId: string): boolean {
  return slotId === pat || slotId.startsWith(pat + ".");
}
export function checkAccess(policy: ScopePolicy | undefined, slotId: string): void {
  if (!policy) return;
  const deny = policy.deny ?? [];
  for (const d of deny) if (prefixHit(d, slotId)) throw new TenonError("E_DENIED", `denied slot ${slotId} by ${d}`);
  const allow = policy.allow;
  if (allow && allow.length > 0) {
    for (const a of allow) if (prefixHit(a, slotId)) return;
    throw new TenonError("E_DENIED", `slot ${slotId} not in allowlist`);
  }
}
function isNarrower(parent: ScopePolicy | undefined, child: ScopePolicy): void {
  if (!parent) return;
  for (const a of child.allow ?? []) {
    const pal = parent.allow;
    if (pal && pal.length > 0 && !pal.some((p) => prefixHit(p, a))) {
      throw new TenonError("E_DENIED", `scope widening: allow ${a} outside parent`);
    }
  }
}

function toCallableLocal(api: unknown): ((input: unknown) => unknown) | null {
  if (typeof api === "function") return api as (i: unknown) => unknown;
  if (api && typeof api === "object") {
    const o = api as Record<string, unknown>;
    if (typeof o.exec === "function") return (i) => (o.exec as (a: unknown) => unknown)(i);
    if (typeof o.run === "function") return (i) => (o.run as (a: unknown) => unknown)(i);
  }
  return null;
}

async function runShadowed(api: unknown, mode: DispatchMode, input: unknown, opts: DispatchOpts): Promise<unknown> {
  const runOne = (val: unknown): Promise<unknown> => {
    if (opts.signal?.aborted) return Promise.reject(new TenonError("E_ABORTED", "aborted"));
    const fn = toCallableLocal(api);
    const p = fn ? Promise.resolve().then(() => fn(val)) : Promise.resolve(api);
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
  if (mode === "emit") return Promise.allSettled([runOne(input)]);
  if (mode === "serial") {
    const out: unknown[] = [];
    out.push(await runOne(input));
    return out;
  }
  if (mode === "waterfall") {
    return runOne(input);
  }
  return Promise.all([runOne(input)]);
}

export class CtxImpl implements TenonContext {
  private undos: UndoFn[] = [];
  private children: CtxImpl[] = [];
  private disposedFlag = false;
  usedSlots = new Set<string>();
  fingerprints = new Map<string, string>();
  isolatedSlots = new Set<string>();
  localProviders = new Map<string, { api: unknown; fp: string }>();
  realmId = 0;
  realmLabel?: string;
  private baseResolve: ResolveFn;
  private baseFp: (slotId: string) => string;
  private baseResolveAll?: ResolveAllFn;
  private static realmSeq = 0;
  private static realmEpoch = 0;
  constructor(
    public resolve: ResolveFn,
    public fingerprintOf: (slotId: string) => string,
    public policy?: ScopePolicy,
    public secretMap: Record<string, string> = {},
    public dispatchFn?: DispatchFn,
    private parent?: CtxImpl,
    public resolveAll?: ResolveAllFn,
  ) {
    this.baseResolve = resolve;
    this.baseFp = fingerprintOf;
    this.baseResolveAll = resolveAll;
    const self = this;
    this.resolve = ((slotId: string, ctx: CtxImpl) => self.baseResolve(slotId, ctx)) as ResolveFn;
    this.resolveAll = ((slotId: string, ctx: CtxImpl): unknown[] => {
      if (self.baseResolveAll) return self.baseResolveAll(slotId, ctx);
      return [self.baseResolve(slotId, ctx)];
    }) as ResolveAllFn;
    this.fingerprintOf = ((slotId: string): string => {
      checkAccess(self.policy, slotId);
      let cur: CtxImpl | undefined = self;
      while (cur) {
        const hit = cur.localProviders.get(slotId);
        if (hit) return hit.fp;
        cur = cur.parent;
      }
      return self.baseFp(slotId);
    }) as (slotId: string) => string;
    if (parent) parent.children.push(this);
  }
  secrets = { get: (name: string): string | undefined => this.secretMap[name] };
  effect(fn: EffectFn): Disposer {
    if (this.disposedFlag) throw new TenonError("E_DISPOSED", "context disposed");
    const slot: { undo?: UndoFn } = {};
    let released = false;
    const p = (async () => { const u = await fn(); if (u) slot.undo = u; })();
    const wrapper: UndoFn = async () => {
      await p.catch(() => {});
      const u = slot.undo; slot.undo = undefined;
      if (u) await u();
    };
    this.undos.push(wrapper);
    const run = async () => {
      if (released) return; released = true;
      await p.catch(() => {});
      this.undos = this.undos.filter((u) => u !== wrapper);
      const u = slot.undo; slot.undo = undefined;
      if (u) await u();
    };
    const fnDisp = (async () => { await run(); }) as unknown as Disposer;
    Object.defineProperties(fnDisp, {
      dispose: { value: run },
      then: { value: (res: never, rej: never) => p.then(res, rej) },
      disposed: { get: () => released },
    });
    void p.catch(() => {});
    return fnDisp as Disposer;
  }
  use<T = unknown>(slotId: string): T {
    if (this.disposedFlag) throw new TenonError("E_DISPOSED", "context disposed");
    checkAccess(this.policy, slotId);
    let cur: CtxImpl | undefined = this;
    while (cur) {
      const hit = cur.localProviders.get(slotId);
      if (hit) {
        this.usedSlots.add(slotId);
        this.fingerprints.set(slotId, hit.fp);
        return hit.api as T;
      }
      cur = cur.parent;
    }
    this.usedSlots.add(slotId);
    this.fingerprints.set(slotId, this.fingerprintOf(slotId));
    return this.baseResolve(slotId, this) as T;
  }
  useAll<T = unknown>(slotId: string): T[] {
    if (this.disposedFlag) throw new TenonError("E_DISPOSED", "context disposed");
    checkAccess(this.policy, slotId);
    this.usedSlots.add(slotId);
    this.fingerprints.set(slotId, this.fingerprintOf(slotId));
    const out: unknown[] = [];
    const seen = new Set<unknown>();
    let cur: CtxImpl | undefined = this;
    while (cur) {
      const hit = cur.localProviders.get(slotId);
      if (hit && !seen.has(hit.api)) {
        seen.add(hit.api);
        out.push(hit.api);
      }
      cur = cur.parent;
    }
    let rest: unknown[] = [];
    try {
      rest = this.resolveAll!(slotId, this);
    } catch (err) {
      if (out.length === 0) throw err;
      if (!(err instanceof TenonError) || (err as TenonError).code !== "E_NO_SLOT") throw err;
      rest = [];
    }
    for (const api of rest ?? []) {
      if (!seen.has(api)) {
        seen.add(api);
        out.push(api);
      }
    }
    return out as T[];
  }
  provide<T = unknown>(slotId: string, api: T): Disposer {
    if (this.disposedFlag) throw new TenonError("E_DISPOSED", "context disposed");
    checkAccess(this.policy, slotId);
    let cur: CtxImpl | undefined = this;
    let realm: CtxImpl | undefined;
    while (cur) {
      if (cur.isolatedSlots.has(slotId)) { realm = cur; break; }
      cur = cur.parent;
    }
    if (!realm) throw new TenonError("E_NOT_ISOLATED", `slot ${slotId} is not isolated in this context`);
    const r: CtxImpl = realm;
    const fp = `realm:${r.realmId}:${slotId}:${++CtxImpl.realmEpoch}`;
    const entry = { api: api as unknown, fp };
    r.localProviders.set(slotId, entry);
    const disposer = this.effect(() => () => {
      if (r.localProviders.get(slotId) === entry) r.localProviders.delete(slotId);
    });
    return disposer;
  }
  isolate(slotId: string, label?: string): TenonContext {
    if (this.disposedFlag) throw new TenonError("E_DISPOSED", "context disposed");
    checkAccess(this.policy, slotId);
    const child = new CtxImpl(this.baseResolve, this.baseFp, this.policy ? { ...this.policy } : undefined, this.secretMap, this.dispatchFn, this, this.resolveAll);
    child.isolatedSlots.add(slotId);
    child.realmId = ++CtxImpl.realmSeq;
    child.realmLabel = label;
    return child;
  }
  scope(policy: ScopePolicy): TenonContext {
    if (this.disposedFlag) throw new TenonError("E_DISPOSED", "context disposed");
    isNarrower(this.policy, policy);
    const merged: ScopePolicy = {
      allow: policy.allow ?? this.policy?.allow,
      deny: [...(this.policy?.deny ?? []), ...(policy.deny ?? [])],
    };
    return new CtxImpl(this.baseResolve, this.baseFp, merged, this.secretMap, this.dispatchFn, this, this.resolveAll);
  }
  suspend(reason: string, meta?: unknown): never { throw new SuspendSignal(reason, meta); }
  async dispatch(slotId: string, mode: DispatchMode = "emit", input?: unknown, opts: DispatchOpts = {}): Promise<unknown> {
    if (this.disposedFlag) throw new TenonError("E_DISPOSED", "context disposed");
    checkAccess(this.policy, slotId);
    let cur: CtxImpl | undefined = this;
    while (cur) {
      const hit = cur.localProviders.get(slotId);
      if (hit) return runShadowed(hit.api, mode, input, opts);
      cur = cur.parent;
    }
    if (!this.dispatchFn) throw new TenonError("E_NO_DISPATCH", "no dispatcher bound");
    return this.dispatchFn(slotId, mode, input, opts);
  }
  async dispose(): Promise<void> {
    if (this.disposedFlag) return; this.disposedFlag = true;
    for (let i = this.children.length - 1; i >= 0; i--) await this.children[i]!.dispose().catch(() => {});
    const undos = this.undos.splice(0).reverse();
    for (const u of undos) {
      try { await u(); } catch { /* isolate sibling failures */ }
    }
  }
}

export function suspend(reason: string, meta?: unknown): never { throw new SuspendSignal(reason, meta); }

export function expandPlaceholders(input: string, opts: { env?: Record<string, string>; files?: Record<string, string> } = {}): string {
  const env = opts.env ?? {};
  const files = opts.files ?? {};
  return input.replace(/\{(env|file):([^}]+)\}/g, (_m: string, k: string, n: string) => {
    if (k === "env") return env[n] ?? "";
    return files[n] ?? "";
  });
}

const SECRET_RES = [
  /AKIA[0-9A-Z]{16}/, /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /sk-live-[A-Za-z0-9_-]{8,}/, /ghp_[A-Za-z0-9]{8,}/, /xox[bap]-[A-Za-z0-9-]{8,}/,
  /aws_secret_access_key\s*[:=]\s*\S+/i, /AIza[0-9A-Za-z_-]{20,}/,
];
export function scanSecretLiterals(text: string): { pattern: string; index: number }[] {
  const hits: { pattern: string; index: number }[] = [];
  for (const re of SECRET_RES) {
    const m = re.exec(text);
    if (m && m.index !== undefined) hits.push({ pattern: String(re.source).slice(0, 40), index: m.index });
  }
  return hits;
}
