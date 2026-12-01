import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync, readdirSync, statSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, extname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { TenonError } from "./types.ts";
import type { Diagnostic, PartDef } from "./types.ts";
import { scanSecretLiterals } from "./context.ts";
import type { TenonRuntime } from "./parts.ts";
import type { LockOpts } from "./registry.ts";

export function appDir(app: string): string {
  const base = process.env.XDG_CONFIG_HOME || join(process.env.HOME || homedir(), ".config");
  return join(base, "orkestrate", app);
}
export function repoLayerDir(app: string, root = process.cwd()): string { return join(root, `.${app}`); }
export function ensureDir700(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { chmodSync(dir, 0o700); } catch { /* noop */ }
}
export function writeFile600(path: string, content: string | Buffer): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content, { mode: 0o600 });
  try { chmodSync(path, 0o600); } catch { /* noop */ }
}
export function ensureAppDirs(app: string): string {
  const d = appDir(app);
  ensureDir700(d); ensureDir700(join(d, "parts"));
  return d;
}
function readJson<T>(p: string, fb: T): T {
  try { return JSON.parse(readFileSync(p, "utf8")) as T; } catch { return fb; }
}
export function isRepoTrusted(app: string, root = process.cwd()): boolean {
  ensureAppDirs(app);
  const t = readJson<{ repos?: string[] }>(join(appDir(app), "trusted.json"), {});
  let real = root;
  try { real = realpathSync(root); } catch { return false; }
  return (t.repos ?? []).includes(real);
}
export function trustRepo(app: string, root = process.cwd()): void {
  ensureAppDirs(app);
  const p = join(appDir(app), "trusted.json");
  const t = readJson<{ repos?: string[] }>(p, {});
  const real = realpathSync(root);
  const repos = new Set(t.repos ?? []);
  repos.add(real);
  writeFile600(p, JSON.stringify({ repos: [...repos] }, null, 2));
}
export function guardRepoPart(app: string, filePath: string, root = process.cwd()): void {
  let layer = resolve(repoLayerDir(app, root));
  try { if (existsSync(layer)) layer = realpathSync(layer); } catch { /* keep resolved */ }
  let abs = resolve(filePath);
  try { if (existsSync(abs)) abs = realpathSync(abs); } catch { /* keep resolved */ }
  const inside = abs === layer || abs.startsWith(layer + "/");
  if (!inside) return;
  let trusted = false;
  try { trusted = isRepoTrusted(app, root); } catch { trusted = false; }
  if (!trusted) {
    throw new TenonError("E_UNTRUSTED_REPO_PART", `repo part ${abs} requires trust: tenon trust`);
  }
  if (!existsSync(abs)) throw new TenonError("E_NO_SOURCE", `missing repo part ${abs}`);
}

export function pinTenonImports(text: string): string {
  let entry: string;
  try {
    const im = import.meta as unknown as { url: string; resolve?: (s: string) => string };
    if (typeof im.resolve === "function") {
      try { entry = im.resolve("./index.ts"); }
      catch { entry = new URL("./index.ts", import.meta.url).href; }
    } else {
      entry = new URL("./index.ts", import.meta.url).href;
    }
  } catch {
    entry = new URL("./index.ts", import.meta.url).href;
  }
  const rep = `from ${JSON.stringify(entry)}`;
  return text.split('from "@orkestrate/tenon"').join(rep).split("from '@orkestrate/tenon'").join(rep);
}

export async function loadPartFile(file: string, opts?: { pinTenon?: boolean }): Promise<PartDef> {
  const abs = resolve(file);
  const text = readFileSync(abs, "utf8");
  const hits = scanSecretLiterals(text);
  if (hits.length > 0) throw new TenonError("E_SECRET_LITERAL", `secret literal in ${abs}`, { hits });
  const needsPin = opts?.pinTenon !== false &&
    (text.includes('from "@orkestrate/tenon"') || text.includes("from '@orkestrate/tenon'"));
  let importPath = abs;
  let tmpBase: string | undefined;
  try {
    if (needsPin) {
      tmpBase = mkdtempSync(join(tmpdir(), "tenon-part-"));
      const staged = join(tmpBase, `part${extname(abs) || ".ts"}`);
      writeFileSync(staged, pinTenonImports(text));
      try { chmodSync(staged, 0o600); } catch { /* noop */ }
      importPath = staged;
    }
    const mod = await import(`${pathToFileURL(importPath).href}?t=${Date.now()}`) as { default?: unknown };
    const def = mod.default as Record<string, unknown> | undefined;
    if (!def || typeof def.id !== "string" || !def.id || typeof def.slot !== "string" || !def.slot ||
      typeof def.version !== "string" || !def.version || typeof def.slotVersion !== "string" || !def.slotVersion) {
      throw new TenonError("E_PART", `${abs} missing default PartDef id/slot/version/slotVersion`);
    }
    return { ...(def as unknown as PartDef), sourceFile: abs };
  } finally {
    if (tmpBase) try { rmSync(tmpBase, { recursive: true, force: true }); } catch { /* noop */ }
  }
}

export async function loadPartsDir(rt: TenonRuntime, dir: string, opts?: { disabled?: Set<string> }): Promise<string[]> {
  const loaded: string[] = [];
  let entries: string[];
  try { entries = readdirSync(dir).sort(); } catch { return []; }
  for (const name of entries) {
    if (name.startsWith(".")) continue;
    if (!(name.endsWith(".ts") || name.endsWith(".js"))) continue;
    if (name.endsWith(".test.ts") || name.endsWith(".test.js")) continue;
    const full = join(dir, name);
    try {
      const st = statSync(full);
      if (!st.isFile()) continue;
      const def = await loadPartFile(full);
      if (opts?.disabled?.has(def.id)) continue;
      await rt.addPart(def);
      loaded.push(def.id);
    } catch (err) {
      const d: Diagnostic = {
        code: err instanceof TenonError ? err.code : "E_LAYER",
        message: err instanceof Error ? err.message : String(err),
        partId: name,
      };
      rt.diagnostics.push(d);
    }
  }
  return loaded;
}

export async function loadRepoParts(
  rt: TenonRuntime,
  app: string,
  opts?: { cwd?: string; repoDir?: string; disabled?: Set<string>; isTrusted?: (cwd: string) => boolean },
): Promise<string[]> {
  const cwd = opts?.cwd ? resolve(opts.cwd) : process.cwd();
  const repoDir = opts?.repoDir ? resolve(opts.repoDir) : join(repoLayerDir(app, cwd), "parts");
  let has = false;
  try {
    if (existsSync(repoDir) && statSync(repoDir).isDirectory()) {
      for (const n of readdirSync(repoDir)) {
        if (n.startsWith(".")) continue;
        if (!(n.endsWith(".ts") || n.endsWith(".js"))) continue;
        if (n.endsWith(".test.ts") || n.endsWith(".test.js")) continue;
        try { if (statSync(join(repoDir, n)).isFile()) { has = true; break; } } catch { continue; }
      }
    }
  } catch { /* treat as none */ }
  if (!has) return [];
  const trusted = opts?.isTrusted ? opts.isTrusted(cwd) : isRepoTrusted(app, cwd);
  if (!trusted) throw new TenonError("E_UNTRUSTED_REPO_PART", `repo parts in ${repoDir} require trust: tenon trust`);
  return loadPartsDir(rt, repoDir, { disabled: opts?.disabled });
}

export async function loadLayers(
  rt: TenonRuntime,
  app: string,
  opts?: { cwd?: string; userDir?: string; repoDir?: string; lockOpts?: LockOpts; isTrusted?: (cwd: string) => boolean },
): Promise<{ loaded: string[]; diagnostics: Diagnostic[] }> {
  const before = rt.diagnostics.length;
  const loaded: string[] = [];
  let disabled = new Set<string>();
  try {
    const reg = await import("./registry.ts");
    disabled = reg.disabledPartIds(app, opts?.lockOpts);
  } catch { disabled = new Set(); }
  const cwd = opts?.cwd ? resolve(opts.cwd) : process.cwd();
  const userDir = opts?.userDir ? resolve(opts.userDir) : join(appDir(app), "parts");
  try {
    const ids = await loadPartsDir(rt, userDir, { disabled });
    loaded.push(...ids);
  } catch (err) {
    rt.diagnostics.push({
      code: err instanceof TenonError ? err.code : "E_LAYER",
      message: err instanceof Error ? err.message : String(err),
    });
  }
  try {
    const ids = await loadRepoParts(rt, app, { cwd, repoDir: opts?.repoDir, disabled, isTrusted: opts?.isTrusted });
    loaded.push(...ids);
  } catch (err) {
    rt.diagnostics.push({
      code: err instanceof TenonError ? err.code : "E_LAYER",
      message: err instanceof Error ? err.message : String(err),
    });
  }
  return { loaded, diagnostics: rt.diagnostics.slice(before) };
}
