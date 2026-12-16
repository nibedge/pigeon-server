import type { Env } from "./types";

export class StorageLimitError extends Error {
  constructor(readonly resource: "channels" | "watches", readonly limit: number) {
    super(resource === "channels" ? `最多加入或创建 ${limit} 个通道` : `最多同时监控 ${limit} 个`);
    this.name = "StorageLimitError";
  }
}

/** Only local storage operations belong here. Never hold this across external HTTP/APNs calls. */
export function withStorageMutation<T>(env: Env, work: () => Promise<T>): Promise<T> {
  return env.WITH_MUTATION_LOCK ? env.WITH_MUTATION_LOCK("business-mutation", work) : work();
}
const baselines = new WeakMap<object, { value: object; existed: boolean }>();
export function rememberRecord<T extends object>(env: Env, record: T, existed = true): T {
  if (env.WITH_MUTATION_LOCK) baselines.set(record, { value: structuredClone(record), existed });
  return record;
}
const equal = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const setFields = new Set(["channelIds", "memberIds", "banned", "invites", "devices", "wrists", "blocked"]);
function merge(before: unknown, changed: unknown, latest: unknown, field = ""): unknown {
  if (field === "scope" && latest === "group") return "group";
  if (field === "invitesRevokedAt" && typeof latest === "number" && typeof changed === "number") return Math.max(latest, changed);
  if (equal(before, changed)) return latest;
  if (setFields.has(field) && (before === undefined || Array.isArray(before)) && Array.isArray(changed) && (latest === undefined || Array.isArray(latest))) {
    const key = (value: unknown) => object(value) && ["invites", "devices", "wrists", "blocked"].includes(field) ? String(value[field === "invites" ? "code" : field === "devices" || field === "wrists" ? "token" : "id"]) : JSON.stringify(value);
    const original = new Map((before ?? []).map(value => [key(value), value])); const edits = new Map(changed.map(value => [key(value), value]));
    const previous = new Set(original.keys()); const desired = new Set(edits.keys());
    const result = (latest ?? []).filter(value => !previous.has(key(value)) || desired.has(key(value))).map(value => previous.has(key(value)) && desired.has(key(value)) ? merge(original.get(key(value)), edits.get(key(value)), value) : value);
    const existing = new Set(result.map(key)); for (const value of changed) if (!previous.has(key(value)) && !existing.has(key(value))) { result.push(value); existing.add(key(value)); }
    return result;
  }
  if ((before === undefined || object(before)) && object(changed) && object(latest)) {
    const original = (before ?? {}) as Record<string, unknown>;
    const result = { ...latest };
    for (const key of new Set([...Object.keys(original), ...Object.keys(changed)])) {
      if (!Object.hasOwn(changed, key)) {
        if (setFields.has(key) && Array.isArray(original[key])) result[key] = merge(original[key], [], latest[key], key);
        else if (Object.hasOwn(original, key)) delete result[key];
      }
      else if (!equal(original[key], changed[key])) result[key] = merge(original[key], changed[key], latest[key], key);
    }
    return result;
  }
  return changed;
}

/** Rebase only the caller's edits onto a fresh record, preserving unrelated concurrent changes. */
export function rebaseRecord<T extends object>(env: Env, record: T, latest: T | null, allowEmptyState = false): T {
  if (!env.WITH_MUTATION_LOCK) return record;
  const baseline = baselines.get(record); if (!baseline) return record;
  if (!latest && baseline.existed && !allowEmptyState) throw new Error("Storage record was deleted during mutation");
  const next = merge(baseline.value, record, latest ?? {}) as T;
  for (const key of Object.keys(record)) delete (record as Record<string, unknown>)[key];
  Object.assign(record, next); return record;
}

export function refreshRecord<T extends object>(env: Env, record: T, latest: T): void {
  // Callers may already have edited this snapshot (e.g. block owner / accept terms).
  // Preserve that delta, but anchor later writes to the newly read storage state.
  rebaseRecord(env, record, latest);
  if (env.WITH_MUTATION_LOCK) baselines.set(record, { value: structuredClone(latest), existed: true });
}
