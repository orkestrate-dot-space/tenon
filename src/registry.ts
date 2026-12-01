import { chmodSync, copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, extname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { appDir, ensureDir700, pinTenonImports } from "./layers.ts";
import { satisfiesCaret } from "./slots.ts";
import { TenonError } from "./types.ts";
import { scanSecretLiterals } from "./context.ts";
import type { TenonRuntime } from "./parts.ts";

export interface IndexEntry {
  name: string; version: string; source: string | { url: string; ref: string; treeSha256: string };
  engines?: { tenon?: string; node?: string }; sha256?: string;
}
export interface PartIndex { format: 1; parts: IndexEntry[] }
export function parseIndex(json: unknown): PartIndex {
  const o = json as Record<string, unknown>;
  if (!o || o.format !== 1 || !Array.isArray(o.parts)) throw new TenonError("E_INDEX", "index must be {format:1, parts:[]}");
  for (const p of o.parts as Record<string, unknown>[]) {
    if (typeof p.name !== "string" || typeof p.version !== "string" || !("source" in p)) {
      throw new TenonError("E_INDEX", `bad index entry ${JSON.stringify(p).slice(0, 80)}`);
    }
  }
  return json as PartIndex;
}
export function lookupIndex(indexes: PartIndex[], name: string): IndexEntry | undefined {
  for (const ix of indexes) for (const p of ix.parts) if (p.name === name) return p;
  return undefined;
}
export function checkEngines(entry: IndexEntry, tenonVersion = "0.1.0"): boolean {
  const want = entry.engines?.tenon;
  if (!want) return true;
  if (want.startsWith("^")) return satisfiesCaret(tenonVersion, want.slice(1));
  return tenonVersion === want;
}
export type SourceSpec = string | { url: string; ref: string; treeSha256: string } | { index: string; name: string };
export function validateSource(src: SourceSpec): void {
  if (typeof src === "string") {
    if (/^https?:\/\//.test(src)) throw new TenonError("E_SOURCE", "raw https:// URLs banned — pin git {url,ref,treeSha256} or use index");
    if (src.startsWith("npm:")) {
      if (!/^npm:[^@\s]+@[0-9]+\.[0-9]+\.[0-9]+(-[\w.-]+)?$/.test(src)) throw new TenonError("E_SOURCE", `npm source needs exact version: npm:pkg@1.2.3 (got ${src})`);
      return;
    }
    return; // local path
  }
  if ("index" in src) { if (!src.index || !src.name) throw new TenonError("E_SOURCE", "index source needs {index,name}"); return; }
  if (!src.url || !src.ref || !src.treeSha256 || src.treeSha256.length < 16) {
    throw new TenonError("E_SOURCE", "git source needs {url,ref,treeSha256}");
  }
}
export function requireMechanic(opts: { confirmed: boolean; isMcp: boolean; readOnly?: boolean }): void {
  if (opts.isMcp && !opts.readOnly) throw new TenonError("E_MCP_MUTATION", "mechanic verbs never mutate over MCP");
  if (!opts.readOnly && !opts.confirmed) throw new TenonError("E_CONFIRM_REQUIRED", "mechanic action needs explicit confirmation (--yes)");
}

// --- lockfile ---
export interface LockEntry {
  id: string; slot: string; version: string; source: string; file: string; sha256: string; disabled?: boolean; installedAt: string;
}
export interface LockFile { format: 1; parts: Record<string, LockEntry> }
export type LockOpts = { dir?: string; partsDir?: string; lockPath?: string };

export function lockFilePath(app: string, opts: LockOpts = {}): string {
  if (opts.lockPath) return resolve(opts.lockPath);
  if (opts.dir) return join(resolve(opts.dir), "tenon.lock.json");
  return join(appDir(app), "tenon.lock.json");
}
export function partsDirFor(app: string, opts: LockOpts = {}): string {
  if (opts.partsDir) return resolve(opts.partsDir);
  if (opts.dir) return join(resolve(opts.dir), "parts");
  return join(appDir(app), "parts");
}
export function readLock(app: string, opts: LockOpts = {}): LockFile {
  const p = lockFilePath(app, opts);
  try {
    const raw = readFileSync(p, "utf8");
    const o = JSON.parse(raw) as Record<string, unknown>;
    if (!o || typeof o !== "object") return { format: 1, parts: {} };
    if ((o as { format?: unknown }).format === 1 && typeof (o as { parts?: unknown }).parts === "object" &&
      (o as { parts?: unknown }).parts !== null) {
      return { format: 1, parts: (o as unknown as LockFile).parts };
    }
    // legacy flat map: { [id]: { source?, version?, sha256?, disabled?, file?, slot?, installedAt? } }
    const parts: Record<string, LockEntry> = {};
    for (const [k, v] of Object.entries(o)) {
      if (k === "format" || k === "parts") continue;
      if (!v || typeof v !== "object") continue;
      const e = v as Record<string, unknown>;
      const id = typeof e.id === "string" && e.id ? (e.id as string) : k;
      parts[k] = {
        id,
        slot: typeof e.slot === "string" ? (e.slot as string) : "",
        version: typeof e.version === "string" ? (e.version as string) : "0.0.0",
        source: typeof e.source === "string" ? (e.source as string) : "",
        file: typeof e.file === "string" ? (e.file as string) : "",
        sha256: typeof e.sha256 === "string" ? (e.sha256 as string) : "",
        installedAt: typeof e.installedAt === "string" ? (e.installedAt as string) : new Date(0).toISOString(),
        ...(e.disabled === true ? { disabled: true as const } : {}),
      };
    }
    return { format: 1, parts };
  } catch {
    return { format: 1, parts: {} };
  }
}
export function disabledPartIds(app: string, opts?: LockOpts): Set<string> {
  const lock = readLock(app, opts ?? {});
  const s = new Set<string>();
  for (const [id, e] of Object.entries(lock.parts)) if (e.disabled) s.add(id);
  return s;
}
export function removeInstalledPart(app: string, id: string, opts?: LockOpts): { removed: boolean; file?: string } {
  const lock = readLock(app, opts ?? {});
  const entry = lock.parts[id];
  const dir = partsDirFor(app, opts ?? {});
  const candidates: string[] = [];
  if (entry?.file) candidates.push(entry.file);
  candidates.push(join(dir, `${id}.ts`), join(dir, `${id}.js`));
  let foundFile: string | undefined;
  for (const c of candidates) {
    try { if (c && existsSync(c) && statSync(c).isFile() && !foundFile) foundFile = c; } catch { /* noop */ }
  }
  if (!entry && !foundFile) throw new TenonError("E_NO_PART", `no installed part ${id}`);
  for (const c of candidates) {
    try { if (existsSync(c) && statSync(c).isFile()) rmSync(c); } catch { /* noop */ }
  }
  if (entry) {
    delete lock.parts[id];
    writeLock(app, lock, opts ?? {});
  } else {
    try { writeLock(app, lock, opts ?? {}); } catch { /* noop */ }
  }
  return { removed: true, file: foundFile ?? entry?.file };
}
export function setPartEnabled(app: string, id: string, enabled: boolean, opts?: LockOpts): LockEntry {
  const lock = readLock(app, opts ?? {});
  let entry = lock.parts[id];
  if (!entry) {
    const dir = partsDirFor(app, opts ?? {});
    const ts = join(dir, `${id}.ts`); const js = join(dir, `${id}.js`);
    let file: string | undefined;
    try {
      if (existsSync(ts) && statSync(ts).isFile()) file = ts;
      else if (existsSync(js) && statSync(js).isFile()) file = js;
    } catch { /* noop */ }
    if (!file) throw new TenonError("E_NO_PART", `no installed part ${id}`);
    entry = {
      id, slot: "", version: "0.0.0", source: file, file,
      sha256: sha256Hex(readFileSync(file)), installedAt: new Date().toISOString(),
    };
    lock.parts[id] = entry;
  }
  if (enabled) delete (entry as { disabled?: boolean }).disabled;
  else entry.disabled = true;
  writeLock(app, lock, opts ?? {});
  return entry;
}
export function listInstalledParts(app: string, opts?: LockOpts): Array<{ id: string; slot?: string; version: string; source: string; file?: string; enabled: boolean }> {
  const lock = readLock(app, opts ?? {});
  const dir = partsDirFor(app, opts ?? {});
  const files = new Map<string, string>();
  try {
    if (existsSync(dir) && statSync(dir).isDirectory()) {
      for (const n of readdirSync(dir).sort()) {
        if (n.startsWith(".")) continue;
        if (!(n.endsWith(".ts") || n.endsWith(".js"))) continue;
        if (n.endsWith(".test.ts") || n.endsWith(".test.js")) continue;
        const full = join(dir, n);
        try { if (!statSync(full).isFile()) continue; } catch { continue; }
        const id = n.replace(/\.(ts|js)$/, "");
        if (!files.has(id)) files.set(id, full);
      }
    }
  } catch { /* noop */ }
  const out: Array<{ id: string; slot?: string; version: string; source: string; file?: string; enabled: boolean }> = [];
  const seen = new Set<string>();
  for (const [id, e] of Object.entries(lock.parts)) {
    seen.add(id);
    out.push({ id, slot: e.slot || undefined, version: e.version, source: e.source, file: files.get(id) ?? (e.file || undefined), enabled: !e.disabled });
  }
  for (const [id, f] of files) {
    if (seen.has(id)) continue;
    out.push({ id, version: "0.0.0", source: f, file: f, enabled: true });
  }
  out.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return out;
}
export function writeLock(app: string, lock: LockFile, opts: LockOpts = {}): void {
  const p = lockFilePath(app, opts);
  ensureDir700(dirname(p));
  const tmp = `${p}.tmp.${process.pid}.${Date.now()}`;
  writeFileSync(tmp, JSON.stringify(lock, null, 2));
  chmodSync(tmp, 0o600);
  renameSync(tmp, p);
  try { chmodSync(p, 0o600); } catch { /* noop */ }
}

export function sha256Hex(data: string | Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

export function computeTreeSha256(dir: string): string {
  const files: string[] = [];
  const walk = (base: string, rel: string) => {
    const full = rel ? join(base, rel) : base;
    let st: ReturnType<typeof statSync>;
    try { st = statSync(full); } catch { return; }
    if (st.isDirectory()) {
      const entries = readdirSync(full).sort();
      for (const e of entries) {
        if (rel === "" && (e === ".git" || e === "node_modules")) continue;
        const childRel = rel ? `${rel}/${e}` : e;
        // skip nested .git/node_modules too
        const segs = childRel.split("/");
        if (segs.includes(".git") || segs.includes("node_modules")) continue;
        walk(base, childRel);
      }
    } else if (st.isFile()) {
      files.push(rel);
    }
  };
  walk(resolve(dir), "");
  files.sort();
  const h = createHash("sha256");
  for (const rel of files) {
    const content = readFileSync(join(resolve(dir), rel));
    h.update(rel);
    h.update("\0");
    h.update(content);
    h.update("\0");
  }
  return h.digest("hex");
}

export async function fetchIndex(urlOrPath: string): Promise<PartIndex> {
  let text: string;
  if (urlOrPath.startsWith("file://")) {
    text = readFileSync(fileURLToPath(urlOrPath), "utf8");
  } else if (/^https?:\/\//.test(urlOrPath)) {
    const res = await fetch(urlOrPath);
    if (!res.ok) throw new TenonError("E_INDEX", `fetch index failed: ${res.status}`);
    text = await res.text();
  } else {
    text = readFileSync(resolve(urlOrPath), "utf8");
  }
  return parseIndex(JSON.parse(text));
}

export function resolveFromIndexes(indexes: PartIndex[], name: string, tenonVersion?: string): IndexEntry {
  const entry = lookupIndex(indexes, name);
  if (!entry) throw new TenonError("E_NO_PART", `no index entry for ${name}`);
  if (!checkEngines(entry, tenonVersion ?? "0.1.0")) {
    throw new TenonError("E_VERSION", `index entry ${name} engines mismatch`);
  }
  validateSource(entry.source as SourceSpec);
  return entry;
}

function pickEntryFile(dir: string): string {
  const cands = [join(dir, "part.ts"), join(dir, "index.ts"), join(dir, "part.js"), join(dir, "index.js")];
  for (const c of cands) if (existsSync(c) && statSync(c).isFile()) return c;
  // single .ts/.js entry
  const entries = readdirSync(dir).filter((f) => f.endsWith(".ts") || f.endsWith(".js")).sort();
  // filter out config-ish? prefer single
  const files = entries.filter((f) => {
    const full = join(dir, f);
    try { return statSync(full).isFile(); } catch { return false; }
  });
  if (files.length === 1) return join(dir, files[0]!);
  throw new TenonError("E_SOURCE", `cannot pick entry in ${dir}: need part.ts/index.ts or single .ts/.js`);
}

function sourceLabel(spec: SourceSpec): string {
  if (typeof spec === "string") return spec;
  if ("index" in spec) return `${spec.index}#${spec.name}`;
  return `${spec.url}#${spec.ref}`;
}

export interface InstallOpts {
  runtime?: TenonRuntime; partsDir?: string; lockPath?: string; dir?: string;
  expectedSha256?: string; tenonVersion?: string; force?: boolean;
}

export async function installPart(app: string, spec: SourceSpec, opts: InstallOpts = {}): Promise<LockEntry> {
  validateSource(spec);
  const lockOpts: LockOpts = { dir: opts.dir, partsDir: opts.partsDir, lockPath: opts.lockPath };
  const destDir = opts.partsDir ? resolve(opts.partsDir) : opts.dir ? join(resolve(opts.dir), "parts") : partsDirFor(app, lockOpts);
  const tmpBase = mkdtempSync(join(tmpdir(), "tenon-install-"));
  let stagedFile = "";
  let stagedSourceLabel = "";
  let stagedExpectedSha: string | undefined = opts.expectedSha256;
  try {
    const resolved = await stageSpec(spec, tmpBase, opts.tenonVersion);
    stagedFile = resolved.file;
    stagedSourceLabel = resolved.sourceLabel;
    if (resolved.entrySha256 && !stagedExpectedSha) stagedExpectedSha = resolved.entrySha256;
    // expected sha check (file content) — BEFORE pinning so static index hashes match upstream bytes
    const content = readFileSync(stagedFile);
    const fileSha = sha256Hex(content);
    if (stagedExpectedSha && fileSha !== stagedExpectedSha) {
      throw new TenonError("E_INTEGRITY", `sha256 mismatch: expected ${stagedExpectedSha} got ${fileSha}`);
    }
    const text = content.toString("utf8");
    const hits = scanSecretLiterals(text);
    if (hits.length > 0) throw new TenonError("E_SECRET_LITERAL", `secret literal in staged part`, { hits });
    // pin bare "@orkestrate/tenon" so staged import + installed copy resolve from /tmp or ~/.config
    const pinned = pinTenonImports(text);
    writeFileSync(stagedFile, pinned);
    try { chmodSync(stagedFile, 0o600); } catch { /* noop */ }
    const mod = await import(`${pathToFileURL(stagedFile).href}?t=${Date.now()}`) as { default?: unknown };
    const def = mod.default as Record<string, unknown> | undefined;
    if (!def || typeof def !== "object" || typeof def.id !== "string" || typeof def.slot !== "string" || typeof def.version !== "string" || typeof def.slotVersion !== "string") {
      throw new TenonError("E_PART", `staged part missing default PartDef export`);
    }
    if (opts.runtime) {
      opts.runtime.verifyPart(def as unknown as import("./types.ts").PartDef);
    }
    // success: move into partsDir, update lock
    ensureDir700(destDir);
    const ext = extname(stagedFile) || ".ts";
    const dest = join(destDir, `${def.id as string}${ext}`);
    if (existsSync(dest) && !opts.force) {
      // also check lock
      const existing = readLock(app, lockOpts);
      if (existing.parts[def.id as string] && !opts.force) throw new TenonError("E_EXISTS", `${dest} exists (pass force)`);
      if (!existing.parts[def.id as string]) throw new TenonError("E_EXISTS", `${dest} exists (pass force)`);
    }
    copyFileSync(stagedFile, dest);
    try { chmodSync(dest, 0o600); } catch { /* noop */ }
    const lock = readLock(app, lockOpts);
    const entry: LockEntry = {
      id: def.id as string,
      slot: def.slot as string,
      version: def.version as string,
      source: stagedSourceLabel || sourceLabel(spec),
      file: dest,
      sha256: fileSha,
      installedAt: new Date().toISOString(),
    };
    lock.parts[entry.id] = entry;
    writeLock(app, lock, lockOpts);
    return entry;
  } catch (err) {
    throw err;
  } finally {
    try { rmSync(tmpBase, { recursive: true, force: true }); } catch { /* noop */ }
  }
}

async function stageSpec(spec: SourceSpec, tmpBase: string, tenonVersion?: string): Promise<{ file: string; sourceLabel: string; entrySha256?: string }> {
  if (typeof spec === "string") {
    if (spec.startsWith("npm:")) {
      return stageNpm(spec, tmpBase);
    }
    const abs = resolve(spec);
    if (!existsSync(abs) || !statSync(abs).isFile()) throw new TenonError("E_NO_SOURCE", `missing local part ${spec}`);
    const staged = join(tmpBase, `staged${extname(abs) || ".ts"}`);
    copyFileSync(abs, staged);
    return { file: staged, sourceLabel: spec };
  }
  if ("index" in spec) {
    const ix = await fetchIndex(spec.index);
    const entry = resolveFromIndexes([ix], spec.name, tenonVersion);
    const inner = await stageSpec(entry.source as SourceSpec, tmpBase, tenonVersion);
    return { file: inner.file, sourceLabel: `${spec.index}#${spec.name}`, entrySha256: entry.sha256 ?? inner.entrySha256 };
  }
  // git pinned
  return stageGit(spec, tmpBase);
}

function stageGit(spec: { url: string; ref: string; treeSha256: string }, tmpBase: string): { file: string; sourceLabel: string } {
  const cloneDir = join(tmpBase, "git");
  execFileSync("git", ["clone", spec.url, cloneDir], { stdio: "pipe" });
  execFileSync("git", ["-C", cloneDir, "checkout", spec.ref], { stdio: "pipe" });
  const tree = computeTreeSha256(cloneDir);
  if (tree !== spec.treeSha256) throw new TenonError("E_INTEGRITY", `tree sha256 mismatch: expected ${spec.treeSha256} got ${tree}`);
  const entry = pickEntryFile(cloneDir);
  const staged = join(tmpBase, `staged${extname(entry) || ".ts"}`);
  copyFileSync(entry, staged);
  return { file: staged, sourceLabel: `${spec.url}#${spec.ref}` };
}

function stageNpm(spec: string, tmpBase: string): { file: string; sourceLabel: string } {
  // spec like npm:pkg@1.2.3
  const pkg = spec.slice("npm:".length);
  const packDir = join(tmpBase, "npm");
  ensureDir700(packDir);
  execFileSync("npm", ["pack", pkg, "--pack-destination", packDir], { stdio: "pipe" });
  const tars = readdirSync(packDir).filter((f) => f.endsWith(".tgz")).sort();
  if (tars.length === 0) throw new TenonError("E_SOURCE", `npm pack produced no tarball for ${pkg}`);
  const tgz = join(packDir, tars[0]!);
  const outDir = join(tmpBase, "pkg");
  ensureDir700(outDir);
  execFileSync("tar", ["-xzf", tgz, "-C", outDir], { stdio: "pipe" });
  // npm pack extracts to package/
  const pkgDir = join(outDir, "package");
  const base = existsSync(pkgDir) ? pkgDir : outDir;
  // try package.json main, else pick entry
  try {
    const pj = JSON.parse(readFileSync(join(base, "package.json"), "utf8")) as { main?: string };
    if (pj.main) {
      const m = resolve(base, pj.main);
      if (existsSync(m) && statSync(m).isFile()) {
        const staged = join(tmpBase, `staged${extname(m) || ".js"}`);
        copyFileSync(m, staged);
        return { file: staged, sourceLabel: spec };
      }
    }
  } catch { /* fall through */ }
  const entry = pickEntryFile(base);
  const staged = join(tmpBase, `staged${extname(entry) || ".js"}`);
  copyFileSync(entry, staged);
  return { file: staged, sourceLabel: spec };
}

export async function sharePart(rt: TenonRuntime, slotOrPartId: string, opts: { out?: string; force?: boolean } = {}): Promise<{ name: string; version: string; slot: string; slotVersion: string; sourceFile: string; sha256: string }> {
  const e = rt.parts.get(slotOrPartId) ?? [...rt.parts.values()].find((x) => x.def.slot === slotOrPartId);
  if (!e) throw new TenonError("E_NO_PART", `no part/slot ${slotOrPartId}`);
  const src = e.def.sourceFile;
  if (!src || !existsSync(src)) throw new TenonError("E_NO_SOURCE", `no source for ${e.def.id}`);
  const content = readFileSync(src);
  const sha256 = sha256Hex(content);
  const manifest = { name: e.def.id, version: e.def.version, slot: e.def.slot, slotVersion: e.def.slotVersion, sourceFile: src, sha256 };
  if (opts.out) {
    const dest = resolve(opts.out);
    if (existsSync(dest) && !opts.force) throw new TenonError("E_EXISTS", `${dest} exists (pass force)`);
    ensureDir700(dirname(dest));
    copyFileSync(src, dest);
  }
  return manifest;
}
