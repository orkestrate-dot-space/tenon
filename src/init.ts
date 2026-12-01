import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { TenonError } from "./types.ts";

const NAME_RE = /^[a-z0-9][a-z0-9_-]*$/;
export function initApp(name: string, dest = process.cwd()): string {
  if (!NAME_RE.test(name)) throw new TenonError("E_NAME", `bad app name ${name}`);
  const dir = join(dest, name);
  if (existsSync(dir)) throw new TenonError("E_EXISTS", `${dir} exists`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "tenon.ts"), `import { defineApp } from "@orkestrate/tenon";\nexport default defineApp({ name: "${name}", slots: [], parts: [] });\n`);
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name, type: "module", dependencies: {} }, null, 2));
  return dir;
}
