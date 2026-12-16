import Database from "better-sqlite3";
import { mkdirSync, chmodSync } from "node:fs";
import { dirname } from "node:path";
import { AsyncLocalStorage } from "node:async_hooks";

interface Row { key: string; value: Buffer; metadata: string | null; expires_at: number | null }
type ValueType = "text" | "json" | "arrayBuffer" | "stream";
type ReadOptions = ValueType | { type?: ValueType; cacheTtl?: number };
const MAX_VALUE = 25 * 1024 * 1024;

/** A local, strongly consistent implementation of the KV surface used by Pigeon. */
export class SqliteKV {
  readonly db: Database.Database;
  constructor(readonly filename: string, private readonly clock = Date.now) {
    if (filename !== ":memory:") mkdirSync(dirname(filename), { recursive: true, mode: 0o700 });
    this.db = new Database(filename);
    if (filename !== ":memory:") chmodSync(filename, 0o600);
    this.db.pragma("busy_timeout = 5000");
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("synchronous = FULL");
    const version = this.db.pragma("user_version", { simple: true }) as number;
    if (version > 1) { this.db.close(); throw new Error("Unsupported business database version"); }
    this.db.exec("CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY COLLATE BINARY, value BLOB NOT NULL, metadata TEXT, expires_at INTEGER) WITHOUT ROWID; CREATE INDEX IF NOT EXISTS kv_expiry ON kv(expires_at) WHERE expires_at IS NOT NULL;");
    this.db.pragma("user_version = 1");
  }
  private validateKey(key: string): void {
    if (!key || key === "." || key === ".." || Buffer.byteLength(key) > 512) throw new Error("Invalid KV key");
  }
  private row(key: string): Row | undefined {
    this.validateKey(key);
    return this.db.prepare("SELECT * FROM kv WHERE key = ? AND (expires_at IS NULL OR expires_at > ?)").get(key, this.clock() / 1000) as Row | undefined;
  }
  private decode(row: Row | undefined, options?: ReadOptions): unknown {
    if (!row) return null;
    const type = typeof options === "string" ? options : options?.type ?? "text";
    if (type === "json") return JSON.parse(row.value.toString("utf8"));
    if (type === "arrayBuffer") return Uint8Array.from(row.value).buffer;
    if (type === "stream") {
      const bytes = Uint8Array.from(row.value);
      return new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(bytes); controller.close(); } });
    }
    if (type !== "text") throw new Error("Unsupported KV value type");
    return row.value.toString("utf8");
  }
  async get<T = string>(key: string, options?: ReadOptions): Promise<T | null> {
    return this.decode(this.row(key), options) as T | null;
  }
  async getWithMetadata<M = unknown>(key: string, options?: ReadOptions): Promise<{ value: unknown; metadata: M | null; cacheStatus: null }> {
    const row = this.row(key);
    return { value: this.decode(row, options), metadata: row?.metadata ? JSON.parse(row.metadata) as M : null, cacheStatus: null };
  }
  async put(key: string, value: string | ArrayBuffer | ArrayBufferView | ReadableStream, options: { expiration?: number; expirationTtl?: number; metadata?: unknown } = {}): Promise<void> {
    this.validateKey(key);
    let bytes: Buffer;
    if (typeof value === "string") bytes = Buffer.from(value);
    else if (value instanceof ArrayBuffer) bytes = Buffer.from(value);
    else if (ArrayBuffer.isView(value)) bytes = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
    else {
      const reader = value.getReader(); const chunks: Buffer[] = []; let length = 0;
      try {
        for (;;) {
          const item = await reader.read(); if (item.done) break;
          const chunk = Buffer.from(item.value as Uint8Array); length += chunk.length;
          if (length > MAX_VALUE) { await reader.cancel(); throw new Error("KV value is too large"); }
          chunks.push(chunk);
        }
      } finally { reader.releaseLock(); }
      bytes = Buffer.concat(chunks);
    }
    if (bytes.length > MAX_VALUE) throw new Error("KV value is too large");
    const metadata = options.metadata === undefined ? null : JSON.stringify(options.metadata);
    if (metadata !== null && (metadata === undefined || Buffer.byteLength(metadata) > 1024)) throw new Error("KV metadata is too large");
    let expires: number | null = options.expiration ?? null;
    if (options.expirationTtl !== undefined) {
      if (!Number.isInteger(options.expirationTtl) || options.expirationTtl < 60) throw new Error("KV TTL must be at least 60 seconds");
      expires = Math.floor(this.clock() / 1000) + options.expirationTtl;
    }
    if (expires !== null && (!Number.isInteger(expires) || expires < Math.floor(this.clock() / 1000) + 60)) throw new Error("KV expiration must be at least 60 seconds ahead");
    this.db.prepare("INSERT INTO kv(key,value,metadata,expires_at) VALUES(?,?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,metadata=excluded.metadata,expires_at=excluded.expires_at").run(key, bytes, metadata, expires);
  }
  async delete(key: string): Promise<void> { this.validateKey(key); this.db.prepare("DELETE FROM kv WHERE key = ?").run(key); }
  async list<M = unknown>(options: { prefix?: string; cursor?: string; limit?: number } = {}): Promise<{ keys: { name: string; expiration?: number; metadata?: M }[]; list_complete: boolean; cursor: string; cacheStatus: null }> {
    const prefix = options.prefix ?? ""; const limit = options.limit ?? 1000;
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw new Error("Invalid KV list limit");
    let last = "";
    if (options.cursor) {
      try {
        const decoded = JSON.parse(Buffer.from(options.cursor, "base64url").toString("utf8"));
        if (decoded.v !== 1 || decoded.prefix !== prefix || typeof decoded.last !== "string") throw new Error();
        last = decoded.last;
      } catch { throw new Error("Invalid KV cursor"); }
    }
    const rows = this.db.prepare("SELECT key,metadata,expires_at FROM kv WHERE substr(key,1,length(?)) = ? AND key > ? AND (expires_at IS NULL OR expires_at > ?) ORDER BY key COLLATE BINARY LIMIT ?").all(prefix, prefix, last, this.clock() / 1000, limit + 1) as Pick<Row, "key" | "metadata" | "expires_at">[];
    const complete = rows.length <= limit; const shown = rows.slice(0, limit);
    return {
      keys: shown.map(row => ({ name: row.key, ...(row.expires_at === null ? {} : { expiration: row.expires_at }), ...(row.metadata === null ? {} : { metadata: JSON.parse(row.metadata) as M }) })),
      list_complete: complete, cursor: complete ? "" : Buffer.from(JSON.stringify({ v: 1, prefix, last: shown.at(-1)!.key })).toString("base64url"), cacheStatus: null,
    };
  }
  purgeExpired(): number { return this.db.prepare("DELETE FROM kv WHERE expires_at IS NOT NULL AND expires_at <= ?").run(this.clock() / 1000).changes; }
  async backup(path: string): Promise<void> { await this.db.backup(path); chmodSync(path, 0o600); }
  close(): void { this.db.close(); }
  /** Cast only at the runtime boundary; no Cloudflare SDK is used by storage. */
  asNamespace(): KVNamespace { return this as unknown as KVNamespace; }
}

/** Serialize only local read/modify/write sections, NEVER APNs or third-party requests. */
export class EntityLocks {
  private readonly tails = new Map<string, Promise<void>>();
  private readonly held = new AsyncLocalStorage<Set<string>>();
  private waiting = 0;
  async run<T>(key: string, operation: () => Promise<T>): Promise<T> {
    if (this.held.getStore()?.has(key)) return operation();
    if (this.waiting >= 1000) throw new Error("Mutation queue is full");
    this.waiting++;
    const previous = this.tails.get(key) ?? Promise.resolve();
    let release!: () => void; const next = new Promise<void>(resolve => { release = resolve; });
    this.tails.set(key, next);
    try {
      await previous;
      return await this.held.run(new Set([...(this.held.getStore() ?? []), key]), operation);
    } finally { release(); this.waiting--; if (this.tails.get(key) === next) this.tails.delete(key); }
  }
}
