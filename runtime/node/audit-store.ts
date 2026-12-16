import Database from "better-sqlite3";
import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdirSync, chmodSync } from "node:fs";
import { dirname } from "node:path";
import { isIP } from "node:net";
import type { SecurityContext, SecurityEvent } from "../../src/security";

const DAY = 86_400_000;
export function auditExpiry(timestamp: number): number {
  const original = new Date(timestamp);
  const target = new Date(timestamp);
  target.setUTCDate(1); target.setUTCMonth(target.getUTCMonth() + 6);
  const lastDay = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(original.getUTCDate(), lastDay));
  return target.getTime() + DAY;
}
interface AuditRow { id: number; created_at: number; expires_at: number; action: string; previous_hash: string; hash: string; nonce: Buffer; ciphertext: Buffer; tag: Buffer }
const ACTION = /^[a-z][a-z0-9._-]{0,95}$/;
const ID = /^[A-Za-z0-9_-]{1,128}$/;
const OUTCOMES = new Set(["started", "allowed", "denied", "completed", "failed"]);
const METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS", "SCHEDULED", "ADMIN"]);

/** Only necessary metadata is accepted. No unstructured extras can be persisted. */
export class AuditStore {
  readonly db: Database.Database;
  private readonly encryptionKey: Buffer;
  private readonly integrityKey: Buffer;
  constructor(readonly filename: string, key: Buffer, private readonly clock = Date.now) {
    if (key.length !== 32) throw new Error("Audit encryption requires a 32-byte key");
    this.encryptionKey = Buffer.from(hkdfSync("sha256", key, "pigeon-audit-v1", "encryption", 32));
    this.integrityKey = Buffer.from(hkdfSync("sha256", key, "pigeon-audit-v1", "integrity", 32));
    if (filename !== ":memory:") mkdirSync(dirname(filename), { recursive: true, mode: 0o700 });
    this.db = new Database(filename);
    if (filename !== ":memory:") chmodSync(filename, 0o600);
    this.db.pragma("busy_timeout = 5000"); this.db.pragma("journal_mode = WAL"); this.db.pragma("synchronous = FULL");
    this.db.exec("CREATE TABLE IF NOT EXISTS audit (id INTEGER PRIMARY KEY AUTOINCREMENT, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, action TEXT NOT NULL, previous_hash TEXT NOT NULL, hash TEXT NOT NULL, nonce BLOB NOT NULL, ciphertext BLOB NOT NULL, tag BLOB NOT NULL); CREATE INDEX IF NOT EXISTS audit_expiry ON audit(expires_at); CREATE TABLE IF NOT EXISTS audit_meta (key TEXT PRIMARY KEY,value TEXT NOT NULL); CREATE TABLE IF NOT EXISTS audit_holds (case_id TEXT PRIMARY KEY, first_id INTEGER NOT NULL, last_id INTEGER NOT NULL, reason_code TEXT NOT NULL);");
    this.db.prepare("INSERT OR IGNORE INTO audit_meta(key,value) VALUES('anchor',?)").run("0".repeat(64));
    // Opening an existing database with the wrong key must stop startup.
    const last = this.db.prepare("SELECT * FROM audit ORDER BY id DESC LIMIT 1").get() as AuditRow | undefined;
    if (last) { try { this.decrypt(last); } catch (error) { this.close(); throw error; } }
  }
  private mac(value: string | Buffer): string { return createHmac("sha256", this.integrityKey).update(value).digest("hex"); }
  private clean(event: SecurityEvent, context?: SecurityContext): object {
    if (!ACTION.test(event.action) || !OUTCOMES.has(event.outcome)) throw new Error("Invalid audit event");
    const cleaned: Record<string, unknown> = { action: event.action, outcome: event.outcome };
    for (const field of ["accountId", "channelId"] as const) {
      const value = event[field]; if (value !== undefined) { if (!ID.test(value)) throw new Error("Invalid audit identifier"); cleaned[field] = value; }
    }
    // Message/report identifiers can contain caller-controlled text; retain a keyed correlation tag only.
    for (const field of ["messageId", "reportId"] as const) if (event[field] !== undefined) cleaned[`${field}Hmac`] = this.mac(`${field}\0${event[field]}`);
    if (event.contentKind !== undefined) { if (!["plaintext", "ciphertext", "retraction"].includes(event.contentKind)) throw new Error("Invalid content kind"); cleaned.contentKind = event.contentKind; }
    if (event.reasonCode !== undefined) { if (!/^[A-Za-z0-9_.:-]{1,96}$/.test(event.reasonCode)) throw new Error("Invalid audit reason code"); cleaned.reasonCode = event.reasonCode; }
    for (const field of ["status", "delivered", "durationMs"] as const) if (event[field] !== undefined) {
      if (!Number.isFinite(event[field]) || event[field]! < 0) throw new Error("Invalid audit quantity"); cleaned[field] = event[field];
    }
    if (context) {
      if (!ID.test(context.requestId) || !Number.isFinite(context.startedAt) || !METHODS.has(context.method) || !/^\/[A-Za-z0-9_:/.-]{0,200}$/.test(context.route)) throw new Error("Invalid audit context");
      if (!["socket", "trusted-local-proxy", "scheduled"].includes(context.sourceProvenance)) throw new Error("Invalid source provenance");
      if (context.sourceIp !== null && !isIP(context.sourceIp)) throw new Error("Invalid source IP");
      if (context.sourcePort !== null && (!Number.isInteger(context.sourcePort) || context.sourcePort < 1 || context.sourcePort > 65535)) throw new Error("Invalid source port");
      const destination = new URL(context.destination);
      if (destination.protocol !== "https:" || destination.username || destination.password || destination.pathname !== "/" || destination.search || destination.hash) throw new Error("Invalid audit destination");
      cleaned.context = {
        requestId: context.requestId, startedAt: context.startedAt, sourceIp: context.sourceIp, sourcePort: context.sourcePort,
        sourceProvenance: context.sourceProvenance, destination: destination.origin, method: context.method, route: context.route,
        ...(context.actorId && ID.test(context.actorId) ? { actorId: context.actorId } : {}),
        ...(context.sourcePort === null ? { sourcePortUnavailableReason: context.sourceProvenance === "scheduled" ? "not_network_request" : "not_observed_at_trusted_ingress" } : {}),
      };
    }
    return cleaned;
  }
  private hash(row: Omit<AuditRow, "id" | "hash">): string {
    return this.mac(JSON.stringify([row.created_at, row.expires_at, row.action, row.previous_hash, row.nonce.toString("hex"), row.ciphertext.toString("hex"), row.tag.toString("hex")]));
  }
  private decrypt(row: AuditRow): object {
    const expected = Buffer.from(this.hash(row), "hex"); const actual = Buffer.from(row.hash, "hex");
    if (actual.length !== expected.length || !timingSafeEqual(expected, actual)) throw new Error("Audit integrity check failed");
    const cipher = createDecipheriv("aes-256-gcm", this.encryptionKey, row.nonce);
    cipher.setAAD(Buffer.from(`${row.created_at}|${row.expires_at}|${row.action}|${row.previous_hash}`)); cipher.setAuthTag(row.tag);
    return JSON.parse(Buffer.concat([cipher.update(row.ciphertext), cipher.final()]).toString("utf8")) as object;
  }
  async append(event: SecurityEvent, context?: SecurityContext): Promise<void> {
    const payload = JSON.stringify(this.clean(event, context));
    const created_at = this.clock(); const expires_at = auditExpiry(created_at);
    this.db.transaction(() => {
      const previous = this.db.prepare("SELECT hash FROM audit ORDER BY id DESC LIMIT 1").get() as { hash: string } | undefined;
      const anchor = this.db.prepare("SELECT value FROM audit_meta WHERE key='anchor'").get() as { value: string };
      const previous_hash = previous?.hash ?? anchor.value;
      const nonce = randomBytes(12); const cipher = createCipheriv("aes-256-gcm", this.encryptionKey, nonce);
      cipher.setAAD(Buffer.from(`${created_at}|${expires_at}|${event.action}|${previous_hash}`));
      const ciphertext = Buffer.concat([cipher.update(payload), cipher.final()]); const tag = cipher.getAuthTag();
      const row = { created_at, expires_at, action: event.action, previous_hash, nonce, ciphertext, tag };
      this.db.prepare("INSERT INTO audit(created_at,expires_at,action,previous_hash,hash,nonce,ciphertext,tag) VALUES(?,?,?,?,?,?,?,?)").run(created_at, expires_at, event.action, previous_hash, this.hash(row), nonce, ciphertext, tag);
    })();
  }
  verify(): { count: number } {
    let previous = (this.db.prepare("SELECT value FROM audit_meta WHERE key='anchor'").get() as { value: string }).value;
    let count = 0;
    for (const row of this.db.prepare("SELECT * FROM audit ORDER BY id").iterate() as IterableIterator<AuditRow>) {
      if (row.previous_hash !== previous) throw new Error("Audit chain check failed"); this.decrypt(row); previous = row.hash; count++;
    }
    return { count };
  }
  /** Retain the full prefix when a legal hold would otherwise break the verifiable chain. */
  purgeExpired(): number {
    return this.db.transaction(() => {
      const boundary = this.db.prepare("SELECT MIN(id) AS id FROM audit WHERE expires_at > ? OR EXISTS (SELECT 1 FROM audit_holds h WHERE audit.id BETWEEN h.first_id AND h.last_id)").get(this.clock()) as { id: number | null };
      const last = this.db.prepare("SELECT id,hash FROM audit WHERE (? IS NULL OR id < ?) ORDER BY id DESC LIMIT 1").get(boundary.id, boundary.id) as { id: number; hash: string } | undefined;
      if (!last) return 0;
      this.db.prepare("UPDATE audit_meta SET value = ? WHERE key='anchor'").run(last.hash);
      return this.db.prepare("DELETE FROM audit WHERE id <= ?").run(last.id).changes;
    })();
  }
  checkpoint(): { lastId: number; hash: string; count: number } {
    const verified = this.verify(); const last = this.db.prepare("SELECT id,hash FROM audit ORDER BY id DESC LIMIT 1").get() as { id: number; hash: string } | undefined;
    return { lastId: last?.id ?? 0, hash: last?.hash ?? (this.db.prepare("SELECT value FROM audit_meta WHERE key='anchor'").get() as { value: string }).value, count: verified.count };
  }
  async backup(path: string): Promise<void> { await this.db.backup(path); chmodSync(path, 0o600); }
  close(): void { this.db.close(); this.encryptionKey.fill(0); this.integrityKey.fill(0); }
}
