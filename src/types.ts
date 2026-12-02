export type SlotKind = "internal" | "action";
export type FiberState = "PENDING" | "LOADING" | "ACTIVE" | "UNLOADING" | "DISPOSED";
export type DispatchMode = "emit" | "serial" | "waterfall" | "parallel";
export interface ScopePolicy { allow?: string[]; deny?: string[] }
export type SlotCardinality = "single" | "multi";
export interface SlotDef<TApi = unknown> {
  id: string; version: string; kind?: SlotKind;
  cardinality?: SlotCardinality;
  verify?: (api: unknown) => void | Promise<void>;
}
export type UndoFn = () => void | Promise<void>;
export type EffectFn = () => UndoFn | void | Promise<UndoFn | void>;
export interface Disposer { (): void | Promise<void>; dispose: () => Promise<void>; then: PromiseLike<void>["then"]; readonly disposed: boolean }
export interface DispatchOpts { timeoutMs?: number; signal?: AbortSignal }
export interface TenonContext {
  effect(fn: EffectFn): Disposer;
  use<T = unknown>(slotId: string): T;
  useAll<T = unknown>(slotId: string): T[];
  provide<T = unknown>(slotId: string, api: T): Disposer;
  isolate(slotId: string, label?: string): TenonContext;
  scope(policy: ScopePolicy): TenonContext;
  suspend(reason: string, meta?: unknown): never;
  dispatch(slotId: string, mode?: DispatchMode, input?: unknown, opts?: DispatchOpts): Promise<unknown>;
  secrets: { get(name: string): string | undefined };
  dispose(): Promise<void>;
}
export interface StdioPartSpec { cmd: string[]; timeoutMs?: number; maxBytes?: number; }
export interface PartDef<TApi = unknown> {
  id: string; slot: string; version: string; slotVersion: string;
  kind: SlotKind; replaces?: string[]; requires?: string[];
  sourceFile?: string;
  create?: (ctx: TenonContext) => TApi | Promise<TApi>;
  run?: (ctx: TenonContext) => TApi | Promise<TApi>;
  exec?: (args: Record<string, string>, ctx: TenonContext) => unknown | Promise<unknown>;
  stdio?: StdioPartSpec;
}
export interface AppDef {
  name: string; version?: string;
  slots: SlotDef[]; parts: PartDef[];
  allowInspect?: boolean;
}
export interface Diagnostic { code: string; message: string; partId?: string; slotId?: string; detail?: unknown }
export interface IndexFormat { format: 1 }
export class SuspendSignal extends Error {
  code = "E_SUSPENDED";
  meta: unknown;
  constructor(reason: string, meta?: unknown) { super(reason); this.name = "SuspendSignal"; this.meta = meta; }
}
export class TenonError extends Error {
  code: string; detail?: unknown;
  constructor(code: string, message: string, detail?: unknown) {
    super(message); this.name = "TenonError"; this.code = code; this.detail = detail;
  }
}
export function isSuspend(e: unknown): e is SuspendSignal { return e instanceof SuspendSignal; }
