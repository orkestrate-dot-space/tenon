import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, extname, join, resolve } from "node:path";
import { appDir, ensureAppDirs, ensureDir700, guardRepoPart, isRepoTrusted, loadPartFile, pinTenonImports, repoLayerDir, trustRepo } from "./layers.ts";
import { TenonRuntime } from "./parts.ts";
import { installPart, listInstalledParts, lockFilePath, readLock, removeInstalledPart, requireMechanic, setPartEnabled, sha256Hex, sharePart, writeLock } from "./registry.ts";
import type { LockOpts } from "./registry.ts";
import { SuspendSignal, TenonError } from "./types.ts";
import type { AppDef, Diagnostic, PartDef } from "./types.ts";

export function defineApp(def: AppDef): AppDef { return def; }
export function mcpTools(app: AppDef): { name: string; readOnly: boolean }[] {
  const tools = app.parts.filter((p) => p.kind === "action").map((p) => ({ name: p.id, readOnly: false }));
  if (app.allowInspect) tools.push({ name: "inspect", readOnly: true });
  return tools; // never includes eject/swap/add/share/trust
}
const MECHANIC = new Set(["inspect", "verify", "eject", "swap", "add", "share", "trust", "remove", "enable", "disable", "list"]);
const READONLY_MECHANIC = new Set(["inspect", "verify", "list"]);
function parseKV(argv: string[]): { rest: string[]; kv: Record<string, string>; flags: Set<string> } {
  const rest: string[] = []; const kv: Record<string, string> = {}; const flags = new Set<string>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith("--")) {
      const k = a.slice(2);
      if (["help", "json", "mcp", "yes", "types", "skill", "force", "no-persist"].includes(k)) { flags.add(k); continue; }
      const nxt = argv[i + 1];
      if (nxt !== undefined && !nxt.startsWith("--")) { kv[k] = nxt; i++; }
      else flags.add(k);
    } else rest.push(a);
  }
  return { rest, kv, flags };
}
export function actionHelp(app: AppDef): string {
  const acts = app.parts.filter((p) => p.kind === "action").map((p) => p.id);
  return `usage: ${app.name} [--mcp|--types|--skill|<action> [--key val] [--json]]\nactions:\n${acts.map((a) => `  ${a}`).join("\n")}\nmechanic: inspect|eject|swap|add|share|trust (CLI + --yes only)`;
}
async function runAction(rt: TenonRuntime, part: PartDef, args: Record<string, string>): Promise<unknown> {
  const e = rt.parts.get(part.id) ?? [...rt.parts.values()].find((x) => x.def.slot === part.slot);
  if (!e) throw new TenonError("E_NO_PART", `no part ${part.id}`);
  if (!part.exec && !(e.api && typeof (e.api as { exec?: unknown }).exec === "function")) {
    throw new TenonError("E_ACTION", `action ${part.id} has no exec`);
  }
  try { return await rt.callProvider(e, args); }
  finally { /* noop */ }
}

export interface MechanicOpts {
  cwd?: string;
  partsDir?: string;
  lockPath?: string;
  isMcp?: boolean;
  skipConfirm?: boolean;
  isTrusted?: (cwd: string) => boolean;
  trustFn?: (cwd: string) => void;
  resolveTarget?: (rt: TenonRuntime, target: string) => { def: PartDef; api: unknown };
  onSwap?: (file: string, def: PartDef, resolvedSlot: string) => Promise<{ ok: boolean; error?: string; live?: boolean } | void> | { ok: boolean; error?: string; live?: boolean } | void;
  stdout?: (s: string) => void;
}

function defaultResolve(rt: TenonRuntime, target: string): { def: PartDef; api: unknown } {
  const e = rt.parts.get(target) ?? [...rt.parts.values()].find((x) => x.def.slot === target);
  if (!e) throw new TenonError("E_NO_PART", `no part/slot ${target}`);
  return { def: e.def, api: e.api };
}

export async function runMechanic(
  rt: TenonRuntime,
  appName: string,
  cmd: string,
  argv: string[],
  opts: MechanicOpts = {},
): Promise<{ code: number; data?: unknown; output: string }> {
  const outFn = opts.stdout;
  const emit = (output: string, data?: unknown, code = 0): { code: number; data?: unknown; output: string } => {
    if (outFn) outFn(output);
    return { code, data, output };
  };
  const fail = (err: unknown): { code: number; data?: unknown; output: string } => {
    if (err instanceof SuspendSignal) {
      const output = `suspended: ${err.message}`;
      if (outFn) outFn(output);
      return { code: 2, output };
    }
    const output = `error: ${err instanceof Error ? err.message : String(err)}`;
    if (outFn) outFn(output);
    return { code: 1, output };
  };
  try {
    const { rest, kv, flags } = parseKV(argv);
    const readOnly = READONLY_MECHANIC.has(cmd);
    requireMechanic({ confirmed: flags.has("yes") || !!opts.skipConfirm || readOnly, isMcp: !!opts.isMcp, readOnly });
    // for readOnly via MCP, requireMechanic allows; for mutating via MCP it throws
    if (!readOnly) requireMechanic({ confirmed: flags.has("yes") || !!opts.skipConfirm, isMcp: !!opts.isMcp });
    const cwd = opts.cwd ? resolve(opts.cwd) : process.cwd();
    const partsDir = opts.partsDir ? resolve(opts.partsDir) : join(appDir(appName), "parts");
    const lockOpts: LockOpts = { partsDir: opts.partsDir, lockPath: opts.lockPath };
    const resolveTarget = opts.resolveTarget ?? defaultResolve;

    if (cmd === "inspect") {
      const data = rt.inspectAll();
      const output = JSON.stringify(data, null, 2);
      return emit(output, data, 0);
    }
    if (cmd === "verify") {
      const target = rest[0] ?? "";
      if (target) {
        const { def } = resolveTarget(rt, target);
        try {
          rt.verifyPart(def);
          const data = { ok: true, id: def.id, slot: def.slot };
          const output = JSON.stringify(data);
          return emit(output, data, 0);
        } catch (err) {
          const data = { ok: false, error: err instanceof Error ? err.message : String(err) };
          const output = JSON.stringify(data);
          return emit(output, data, 1);
        }
      }
      const results: Array<{ id: string; ok: boolean; error?: string }> = [];
      for (const e of (rt as unknown as { parts: Map<string, { def: PartDef }> }).parts.values()) {
        try { rt.verifyPart(e.def); results.push({ id: e.def.id, ok: true }); }
        catch (err) { results.push({ id: e.def.id, ok: false, error: err instanceof Error ? err.message : String(err) }); }
      }
      const data = { ok: results.every((r) => r.ok), parts: results };
      const output = JSON.stringify(data);
      return emit(output, data, data.ok ? 0 : 1);
    }
    if (cmd === "eject") {
      const target = rest[0] ?? "";
      if (!target) throw new TenonError("E_PART", "eject needs <target>");
      const { def } = resolveTarget(rt, target);
      const dest = kv.out ? resolve(cwd, kv.out) : join(partsDir, `${def.id}.ts`);
      rt.ejectPart(target, dest, { force: flags.has("force"), pinTenon: false });
      // pin bare tenon imports after copying so ejected files work from ~/.config
      try {
        const raw = readFileSync(dest, "utf8");
        if (raw.includes('from "@orkestrate/tenon"') || raw.includes("from '@orkestrate/tenon'")) {
          writeFileSync(dest, pinTenonImports(raw));
          try { chmodSync(dest, 0o600); } catch { /* noop */ }
        }
      } catch { /* eject already succeeded; ignore pin errors */ }
      return emit(dest, dest, 0);
    }
    if (cmd === "trust") {
      const repoRaw = rest[0] ?? cwd;
      const repoPath = resolve(cwd, repoRaw);
      if (opts.trustFn) opts.trustFn(repoPath);
      else trustRepo(appName, repoPath);
      return emit("trusted", "trusted", 0);
    }
    if (cmd === "swap") {
      const target = rest[0] ?? "";
      const fileRaw = kv.with ?? rest[1] ?? "";
      if (!target || !fileRaw) throw new TenonError("E_PART", "swap needs <target> --with <file>");
      const absFile = resolve(cwd, fileRaw);
      // trust gate for repo-layer files
      const repoLayer = resolve(repoLayerDir(appName, cwd));
      const insideRepo = absFile === repoLayer || absFile.startsWith(repoLayer + "/");
      if (insideRepo) {
        const trusted = opts.isTrusted ? opts.isTrusted(cwd) : isRepoTrusted(appName, cwd);
        if (!trusted) throw new TenonError("E_UNTRUSTED_REPO_PART", `repo part ${absFile} requires trust: tenon trust`);
        if (!existsSync(absFile)) throw new TenonError("E_NO_SOURCE", `missing repo part ${absFile}`);
      } else {
        try { guardRepoPart(appName, absFile, cwd); } catch (err) { throw err; }
      }
      const def = await loadPartFile(absFile);
      const repoPartsDir = join(repoLayer, "parts");
      const noPersist = flags.has("no-persist");
      const insideParts = absFile === partsDir || absFile.startsWith(partsDir + "/");
      const insideRepoParts = absFile === repoPartsDir || absFile.startsWith(repoPartsDir + "/");
      if (noPersist || insideParts || insideRepoParts) {
        const res = await rt.swapPart(def);
        const output = JSON.stringify(res);
        if (!res.ok) return emit(output, res, 1);
        if (opts.onSwap) {
          const r = await opts.onSwap(absFile, def, def.slot);
          if (r && typeof r === "object" && "ok" in r && !(r as { ok: boolean }).ok) {
            const out2 = JSON.stringify({ ok: false, error: (r as { error?: string }).error ?? "onSwap rejected" });
            return emit(out2, { ok: false, error: (r as { error?: string }).error }, 1);
          }
        }
        return emit(output, res, 0);
      }
      // atomic persist + rollback
      ensureDir700(partsDir);
      const ext = extname(absFile) || ".ts";
      const dest = join(partsDir, `${def.id}${ext}`);
      let hadFile = false;
      let prevFile: Buffer | undefined;
      try { if (existsSync(dest)) { prevFile = readFileSync(dest); hadFile = true; } } catch { hadFile = false; }
      const lp = lockFilePath(appName, lockOpts);
      let prevLockRaw: string | null = null;
      let hadLock = false;
      try { if (existsSync(lp)) { prevLockRaw = readFileSync(lp, "utf8"); hadLock = true; } } catch { hadLock = false; }
      const prevEntryDisabled = (() => {
        try {
          if (prevLockRaw) {
            const o = JSON.parse(prevLockRaw) as { parts?: Record<string, { disabled?: boolean }> };
            return o.parts?.[def.id]?.disabled;
          }
        } catch { /* noop */ }
        return undefined;
      })();
      const rollback = (): void => {
        try {
          if (!hadFile) { try { rmSync(dest); } catch { /* noop */ } }
          else if (prevFile !== undefined) {
            try { mkdirSync(dirname(dest), { recursive: true }); writeFileSync(dest, prevFile); chmodSync(dest, 0o600); } catch { /* noop */ }
          }
        } catch { /* noop */ }
        try {
          if (!hadLock) { try { rmSync(lp); } catch { /* noop */ } }
          else if (prevLockRaw !== null) {
            try { writeFileSync(lp, prevLockRaw); chmodSync(lp, 0o600); } catch { /* noop */ }
          }
        } catch { /* noop */ }
      };
      const rawText = readFileSync(absFile, "utf8");
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, pinTenonImports(rawText));
      try { chmodSync(dest, 0o600); } catch { /* noop */ }
      const realSha = sha256Hex(readFileSync(dest));
      const lock = readLock(appName, lockOpts);
      lock.parts[def.id] = {
        id: def.id, slot: def.slot, version: def.version,
        source: absFile, file: dest, sha256: realSha, installedAt: new Date().toISOString(),
        ...(prevEntryDisabled ? { disabled: true as const } : {}),
      };
      writeLock(appName, lock, lockOpts);
      const activeDef: PartDef = { ...def, sourceFile: dest };
      let res: { ok: boolean; diagnostic?: Diagnostic };
      try {
        res = await rt.swapPart(activeDef);
      } catch (err) {
        rollback();
        throw err;
      }
      if (!res.ok) {
        rollback();
        const output = JSON.stringify(res);
        return emit(output, res, 1);
      }
      if (opts.onSwap) {
        let r: unknown;
        try { r = await opts.onSwap(dest, activeDef, activeDef.slot); }
        catch (err) { rollback(); throw err; }
        if (r && typeof r === "object" && "ok" in r && !(r as { ok: boolean }).ok) {
          rollback();
          const out2 = JSON.stringify({ ok: false, error: (r as { error?: string }).error ?? "onSwap rejected" });
          return emit(out2, { ok: false, error: (r as { error?: string }).error }, 1);
        }
      }
      const output = JSON.stringify(res);
      return emit(output, res, 0);
    }
    if (cmd === "add") {
      const specArg = rest[0] ?? "";
      if (!specArg && !kv.index) throw new TenonError("E_PART", "add needs <spec> [--index <urlOrPath>]");
      const spec = kv.index ? { index: resolve(cwd, kv.index), name: specArg } : specArg;
      const entry = await installPart(appName, spec, {
        runtime: rt, force: flags.has("force"),
        partsDir: opts.partsDir, lockPath: opts.lockPath,
      });
      const output = JSON.stringify(entry, null, 2);
      return emit(output, entry, 0);
    }
    if (cmd === "share") {
      const target = rest[0] ?? "";
      if (!target) throw new TenonError("E_PART", "share needs <target>");
      const manifest = await sharePart(rt, target, {
        out: kv.out ? resolve(cwd, kv.out) : undefined,
        force: flags.has("force"),
      });
      const output = JSON.stringify(manifest, null, 2);
      return emit(output, manifest, 0);
    }
    if (cmd === "remove") {
      const id = rest[0] ?? "";
      if (!id) throw new TenonError("E_PART", "remove needs <id>");
      const result = removeInstalledPart(appName, id, lockOpts);
      try { await rt.removePart(id); } catch { /* best-effort */ }
      const output = JSON.stringify(result);
      return emit(output, result, 0);
    }
    if (cmd === "enable" || cmd === "disable") {
      const id = rest[0] ?? "";
      if (!id) throw new TenonError("E_PART", `${cmd} needs <id>`);
      const entry = setPartEnabled(appName, id, cmd === "enable", lockOpts);
      const output = JSON.stringify(entry, null, 2);
      return emit(output, entry, 0);
    }
    if (cmd === "list") {
      const data = listInstalledParts(appName, lockOpts);
      const output = JSON.stringify(data, null, 2);
      return emit(output, data, 0);
    }
    throw new TenonError("E_PART", `unknown mechanic ${cmd}`);
  } catch (err) {
    return fail(err);
  }
}

export async function serve(app: AppDef, argv: string[], opts: { stdout?: (s: string) => void; isMcp?: boolean; onSwap?: (file: string, def: PartDef) => void | Promise<void> } = {}): Promise<number> {
  const out = opts.stdout ?? ((s: string) => process.stdout.write(s + "\n"));
  const { rest, kv, flags } = parseKV(argv);
  if (flags.has("help") || (rest.length === 0 && !flags.has("mcp"))) { out(actionHelp(app)); return 0; }
  if (flags.has("types")) { out(`// ${app.name} action types\n` + app.parts.filter((p) => p.kind === "action").map((p) => `export type ${p.id.replace(/\W/g, "_")}Args = Record<string,string>;`).join("\n")); return 0; }
  if (flags.has("skill")) { out(`---\nname: ${app.name}\n---\n# ${app.name} skill\n${app.parts.filter((p) => p.kind === "action").map((p) => `- ${p.id}`).join("\n")}`); return 0; }
  if (flags.has("mcp")) return serveMcp(app, out);
  const rt = await new TenonRuntime(app).boot();
  const [cmd] = rest;
  try {
    if (cmd && MECHANIC.has(cmd)) {
      const mechArgv: string[] = [...rest.slice(1)];
      for (const [k, v] of Object.entries(kv)) mechArgv.push(`--${k}`, v);
      for (const f of flags) mechArgv.push(`--${f}`);
      const origSwapFile = kv.with ?? rest[1] ?? "";
      const r = await runMechanic(rt, app.name, cmd, mechArgv, {
        stdout: out,
        isMcp: opts.isMcp,
        cwd: process.cwd(),
        onSwap: opts.onSwap
          ? async (active: string, def: PartDef) => {
              await opts.onSwap!(origSwapFile || active, def);
            }
          : undefined,
      });
      return r.code;
    }
    const part = app.parts.find((p) => p.kind === "action" && (p.id === cmd || p.slot === cmd));
    if (!part) { out(actionHelp(app)); return 1; }
    const res = await runAction(rt, part, kv);
    out(flags.has("json") ? JSON.stringify(res) : String(res ?? ""));
    return 0;
  } catch (err) {
    if (err instanceof SuspendSignal) { out(`suspended: ${err.message}`); return 2; }
    out(`error: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}
async function serveMcp(app: AppDef, out: (s: string) => void): Promise<number> {
  const tools = mcpTools(app);
  const rt = await new TenonRuntime(app).boot();
  let buf = "";
  const stdin = process.stdin;
  stdin.setEncoding("utf8");
  for await (const chunk of stdin) {
    buf += chunk;
    let nl: number;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1);
      if (!line) continue;
      let reqId: unknown = null;
      try {
        const req = JSON.parse(line) as { id?: unknown; method?: string; params?: Record<string, unknown> };
        reqId = req.id ?? null;
        if (req.method === "initialize") {
          out(JSON.stringify({ jsonrpc: "2.0", id: reqId, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: app.name, version: app.version ?? "0.1.0" } } }));
          continue;
        }
        if (req.method === "notifications/initialized" || req.id === undefined) continue;
        if (req.method === "tools/list") {
          out(JSON.stringify({ jsonrpc: "2.0", id: reqId, result: { tools: tools.map((t) => ({ name: t.name, inputSchema: { type: "object" }, annotations: { readOnlyHint: t.readOnly } })) } }));
          continue;
        }
        const name = req.method === "tools/call" ? String(req.params?.name ?? "") : String(req.method ?? "");
        const args = (req.method === "tools/call" ? (req.params?.arguments ?? {}) : (req.params ?? {})) as Record<string, string>;
        const t = tools.find((x) => x.name === name);
        if (!t) { out(JSON.stringify({ jsonrpc: "2.0", id: reqId, error: { code: -32601, message: "unknown tool (mutating verbs unavailable)" } })); continue; }
        const val = name === "inspect" ? rt.inspectAll() : await runAction(rt, app.parts.find((p) => p.id === name)!, args);
        out(JSON.stringify({ jsonrpc: "2.0", id: reqId, result: { content: [{ type: "text", text: typeof val === "string" ? val : JSON.stringify(val) }] } }));
      } catch (err) {
        out(JSON.stringify({ jsonrpc: "2.0", id: reqId, error: { code: -32000, message: err instanceof Error ? err.message : String(err) } }));
      }
    }
  }
  return 0;
}
