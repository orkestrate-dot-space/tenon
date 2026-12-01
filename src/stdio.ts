import { spawn, type ChildProcess } from "node:child_process";
import { TenonError } from "./types.ts";

export interface StdioOpts {
  slot: string; part: string; timeoutMs?: number; maxBytes?: number;
}
export interface StdioHandle {
  call(input?: unknown): Promise<unknown>;
  inspect(): Promise<unknown>;
  health(): Promise<unknown>;
  dispose(): Promise<void>;
  readonly proc: ChildProcess;
}
export function spawnStdio(exec: string[], opts: StdioOpts): StdioHandle {
  const maxBytes = opts.maxBytes ?? 1024 * 1024;
  const timeoutMs = opts.timeoutMs ?? 5000;
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    TENON_SLOT: opts.slot, TENON_PART: opts.part,
  };
  const proc = spawn(exec[0]!, exec.slice(1), { env, stdio: ["pipe", "pipe", "ignore"] });
  let seq = 0;
  const pending = new Map<number, { res: (v: unknown) => void; rej: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  let buf = ""; let dead = false;
  const failAll = (e: Error) => { for (const [, p] of pending) { clearTimeout(p.timer); p.rej(e); } pending.clear(); };
  const kill = () => {
    if (proc.exitCode !== null || proc.signalCode !== null) return;
    try { proc.kill("SIGTERM"); } catch { /* noop */ }
    setTimeout(() => { try { if (proc.exitCode === null) proc.kill("SIGKILL"); } catch { /* noop */ } }, 500);
  };
  proc.stdout!.on("data", (d: Buffer) => {
    buf += d.toString("utf8");
    let nl: number;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1);
      if (!line) continue;
      if (Buffer.byteLength(line, "utf8") > maxBytes) {
        failAll(new TenonError("E_OUTPUT_LIMIT", "stdio output exceeded maxBytes"));
        kill();
        return;
      }
      try {
        const msg = JSON.parse(line) as { id?: number; ok?: boolean; result?: unknown; error?: string };
        if (msg.id !== undefined && pending.has(msg.id)) {
          const p = pending.get(msg.id)!; pending.delete(msg.id); clearTimeout(p.timer);
          if (msg.ok) p.res(msg.result); else p.rej(new TenonError("E_STDIO", msg.error ?? "remote error"));
        }
      } catch { /* ignore partial */ }
    }
    if (Buffer.byteLength(buf, "utf8") > maxBytes) {
      failAll(new TenonError("E_OUTPUT_LIMIT", "stdio output exceeded maxBytes"));
      kill();
      return;
    }
  });
  proc.on("error", (e) => failAll(e instanceof Error ? e : new Error(String(e))));
  proc.on("exit", () => { dead = true; failAll(new TenonError("E_STDIO_EXIT", "child exited")); });
  const send = (type: string, params?: unknown): Promise<unknown> => {
    if (dead) return Promise.reject(new TenonError("E_STDIO_EXIT", "child dead"));
    const id = ++seq;
    return new Promise((res, rej) => {
      const timer = setTimeout(() => { pending.delete(id); rej(new TenonError("E_TIMEOUT", `stdio ${type} timeout`)); kill(); }, timeoutMs);
      pending.set(id, { res: res as (v: unknown) => void, rej, timer });
      proc.stdin!.write(JSON.stringify({ id, type, ...((params ?? {}) as object) }) + "\n");
    });
  };
  const ready = send("init", { slot: opts.slot, part: opts.part });
  return {
    proc,
    call: async (input?: unknown) => { await ready; return send("call", { input }); },
    inspect: async () => { await ready; return send("inspect"); },
    health: async () => { await ready; return send("health"); },
    dispose: async () => {
      try { await send("dispose"); } catch { /* noop */ }
      failAll(new TenonError("E_DISPOSED", "disposed"));
      kill();
    },
  };
}
