import { TenonError } from "./types.ts";
import type { SlotDef } from "./types.ts";

const ID_RE = /^[a-z0-9][a-z0-9.:_-]*$/;
const SEMVER_RE = /^\d+\.\d+\.\d+(-[\w.-]+)?(\+[\w.-]+)?$/;
export function assertSlotId(id: string): void {
  if (!ID_RE.test(id)) throw new TenonError("E_SLOT_ID", `bad slot id ${id}`);
}
export function assertSemver(v: string): void {
  if (!SEMVER_RE.test(v)) throw new TenonError("E_VERSION", `bad semver ${v}`);
}
export function defineSlot<TApi = unknown>(def: SlotDef<TApi>): SlotDef<TApi> {
  assertSlotId(def.id); assertSemver(def.version);
  return { ...def };
}
function parse(v: string): [number, number, number] {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(v)!;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}
function gte(a: string, b: string): boolean {
  const [a1, a2, a3] = parse(a); const [b1, b2, b3] = parse(b);
  return a1 !== b1 ? a1 > b1 : a2 !== b2 ? a2 > b2 : a3 >= b3;
}
/** true if have satisfies caret range of want: semver.satisfies(have, "^"+want) */
export function satisfiesCaret(have: string, want: string): boolean {
  assertSemver(have); assertSemver(want);
  const [w1, w2] = parse(want);
  const [h1, h2] = parse(have);
  if (w1 > 0) return h1 === w1 && gte(have, want);
  if (w2 > 0) return h1 === 0 && h2 === w2 && gte(have, want);
  return have === want;
}
