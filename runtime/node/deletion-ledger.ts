import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes } from "node:crypto";
import { mkdirSync, existsSync, readFileSync, writeFileSync, renameSync, openSync, closeSync, writeSync, fsyncSync, unlinkSync, readdirSync, lstatSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import { SqliteKV } from "./kv-sqlite";
import { auditExpiry } from "./audit-store";
import { getAccount, listChannels, deleteAccount } from "../../src/db";
import { forgetAccountDevices } from "../../src/guard";
import { forgetGroup } from "../../src/groups";
import { forgetTokens } from "../../src/tokens";
import type { Env } from "../../src/types";

export interface DeletionEntry { accountId: string; deletedAt: number }
interface State { version: 1; startedAt: number; coverageFrom: number; heads: Record<string, { count: number; last: string }>; mac: string }
interface Sealed { version: 1; previous: string; iv: string; ciphertext: string; tag: string; mac: string }
const EMPTY = "0".repeat(64); const DAY = 86_400_000;

/** Independent encrypted, fsynced deletion journal. It is never overwritten by a database restore. */
export class DeletionLedger {
  private readonly key: Buffer;
  private readonly statePath: string;
  constructor(readonly directory: string, key: Buffer, private readonly clock = Date.now, requireExisting = false) {
    if (key.length !== 32) throw new Error("Deletion ledger requires a 32-byte key");
    this.key = Buffer.from(hkdfSync("sha256", key, "pigeon-deletion-ledger-v1", "encryption-and-integrity", 32));
    this.statePath = join(directory, "ledger-state.json");
    if (requireExisting && !existsSync(this.statePath)) throw new Error("The latest independent deletion ledger is required");
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    if (!existsSync(this.statePath)) this.writeState({ version: 1, startedAt: this.clock(), coverageFrom: this.clock(), heads: {} });
    this.entries();
  }
  private mac(text: string): string { return createHmac("sha256", this.key).update(text).digest("hex"); }
  private syncDirectory(): void { const fd = openSync(this.directory, "r"); try { fsyncSync(fd); } finally { closeSync(fd); } }
  private writeAll(fd: number, text: string): void { const bytes = Buffer.from(text); let at = 0; while (at < bytes.length) { const written = writeSync(fd, bytes, at); if (!written) throw new Error("Incomplete ledger write"); at += written; } }
  private locked<T>(operation: () => T): T {
    const lock = join(this.directory, ".writer.lock"); const fd = openSync(lock, "wx", 0o600);
    try { return operation(); } finally { closeSync(fd); unlinkSync(lock); }
  }
  private writeState(value: Omit<State, "mac">): void {
    const path = `${this.statePath}.new`; const content = JSON.stringify({ ...value, mac: this.mac(JSON.stringify(value)) });
    const fd = openSync(path, "wx", 0o600);
    try { this.writeAll(fd, content); fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(path, this.statePath); this.syncDirectory();
  }
  private state(): State {
    const stat = lstatSync(this.statePath); if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o077) !== 0 || stat.size > 2 * 1024 * 1024) throw new Error("Unsafe deletion ledger state");
    const state = JSON.parse(readFileSync(this.statePath, "utf8")) as State; const { mac, ...plain } = state;
    if (state.version !== 1 || !Number.isFinite(state.startedAt) || !Number.isFinite(state.coverageFrom) || !state.heads || this.mac(JSON.stringify(plain)) !== mac) throw new Error("Deletion ledger state integrity failed");
    return state;
  }
  private decode(line: string, previous: string, day: string): { value: DeletionEntry; mac: string } {
    const record = JSON.parse(line) as Sealed; const { mac, ...plain } = record;
    if (record.version !== 1 || record.previous !== previous || mac !== this.mac(JSON.stringify(plain))) throw new Error("Deletion ledger integrity failed");
    const cipher = createDecipheriv("aes-256-gcm", this.key, Buffer.from(record.iv, "hex")); cipher.setAAD(Buffer.from(`${day}|${previous}`)); cipher.setAuthTag(Buffer.from(record.tag, "hex"));
    const value = JSON.parse(Buffer.concat([cipher.update(Buffer.from(record.ciphertext, "hex")), cipher.final()]).toString("utf8")) as DeletionEntry;
    if (!/^[A-Za-z0-9_-]{6,128}$/.test(value.accountId) || !Number.isFinite(value.deletedAt)) throw new Error("Invalid deletion ledger entry");
    return { value, mac };
  }
  private readDay(name: string, expected?: { count: number; last: string }): { entries: DeletionEntry[]; last: string } {
    const path = join(this.directory, name); if (!existsSync(path)) { if (expected?.count) throw new Error("Deletion journal partition is missing"); return { entries: [], last: EMPTY }; }
    const stat = lstatSync(path); if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o077) !== 0 || stat.size > 64 * 1024 * 1024) throw new Error("Unsafe deletion journal file");
    const text = readFileSync(path, "utf8"); if (text && !text.endsWith("\n")) throw new Error("Incomplete deletion ledger write; operator recovery required");
    let previous = EMPTY; const entries: DeletionEntry[] = []; const day = name.slice(10, 20);
    for (const line of text.split("\n").filter(Boolean)) { const decoded = this.decode(line, previous, day); entries.push(decoded.value); previous = decoded.mac; if (expected && entries.length === expected.count && previous !== expected.last) throw new Error("Deletion journal checkpoint mismatch"); }
    if (expected && entries.length < expected.count) throw new Error("Deletion journal was truncated");
    return { entries, last: previous };
  }
  async record(entry: DeletionEntry): Promise<void> {
    if (!/^[A-Za-z0-9_-]{6,128}$/.test(entry.accountId) || !Number.isFinite(entry.deletedAt)) throw new Error("Invalid deletion request");
    const day = new Date(this.clock()).toISOString().slice(0, 10); const name = `deletions-${day}.enc`; const path = join(this.directory, name);
    this.locked(() => {
      const state = this.state(); const current = this.readDay(name, state.heads[name]); const previous = current.last; const iv = randomBytes(12); const cipher = createCipheriv("aes-256-gcm", this.key, iv); cipher.setAAD(Buffer.from(`${day}|${previous}`));
      const ciphertext = Buffer.concat([cipher.update(JSON.stringify(entry)), cipher.final()]);
      const plain: Omit<Sealed, "mac"> = { version: 1, previous, iv: iv.toString("hex"), ciphertext: ciphertext.toString("hex"), tag: cipher.getAuthTag().toString("hex") };
      const mac = this.mac(JSON.stringify(plain)); const record = JSON.stringify({ ...plain, mac }) + "\n";
      const fd = openSync(path, "a", 0o600); try { this.writeAll(fd, record); fsyncSync(fd); } finally { closeSync(fd); }
      this.syncDirectory();
      this.writeState({ version: 1, startedAt: state.startedAt, coverageFrom: state.coverageFrom, heads: { ...state.heads, [name]: { count: current.entries.length + 1, last: mac } } });
    });
  }
  entries(snapshotCreatedAt?: number): DeletionEntry[] {
    const state = this.state(); if (snapshotCreatedAt !== undefined && snapshotCreatedAt < state.coverageFrom) throw new Error("Snapshot is older than available deletion-ledger coverage");
    const latest = new Map<string, DeletionEntry>();
    const files = new Set([...Object.keys(state.heads), ...readdirSync(this.directory).filter(name => /^deletions-\d{4}-\d{2}-\d{2}\.enc$/.test(name))]);
    for (const name of [...files].sort()) for (const entry of this.readDay(name, state.heads[name]).entries) {
      if ((latest.get(entry.accountId)?.deletedAt ?? 0) < entry.deletedAt) latest.set(entry.accountId, entry);
    }
    return [...latest.values()];
  }
  purgeExpired(): number {
    return this.locked(() => {
    const state = this.state(); let count = 0; let coverageFrom = state.coverageFrom;
    for (const name of readdirSync(this.directory).filter(name => /^deletions-\d{4}-\d{2}-\d{2}\.enc$/.test(name))) {
      const endOfDay = Date.parse(`${name.slice(10, 20)}T00:00:00Z`) + DAY;
      if (auditExpiry(endOfDay) <= this.clock()) {
        this.readDay(name, state.heads[name]); // Corruption must be investigated, not silently pruned.
        coverageFrom = Math.max(coverageFrom, endOfDay);
        delete state.heads[name];
        this.writeState({ version: 1, startedAt: state.startedAt, coverageFrom, heads: state.heads });
        unlinkSync(join(this.directory, name)); count++;
      }
    }
    if (count) this.syncDirectory(); return count;
    });
  }
  close(): void { this.key.fill(0); }
}

/** No APNs or outbound calls occur in these storage cleanup functions. Keep quarantine marker intact. */
export async function reconcileDeletions(dataDirectory: string, ledger: DeletionLedger, snapshotCreatedAt: number): Promise<{ deletedAccounts: number; ledgerEntries: number }> {
  if (!existsSync(join(dataDirectory, "RESTORE_REVIEW_REQUIRED"))) throw new Error("Deletion reconciliation only operates on quarantined restores");
  const entries = ledger.entries(snapshotCreatedAt); const kv = new SqliteKV(join(dataDirectory, "business.sqlite"));
  const security = new Database(join(dataDirectory, "security.sqlite"), { fileMustExist: true });
  const env: Env = { PIGEON_KV: kv.asNamespace(), APNS_KEY_P8: "", APNS_KEY_ID: "", APNS_TEAM_ID: "", APNS_TOPIC: "im.nfo.pigeon" };
  let deletedAccounts = 0;
  try {
    for (const entry of entries) {
      const account = await getAccount(env, entry.accountId);
      if (account) {
        const owned = (await listChannels(env, account)).filter(channel => channel.ownerId === account.id).map(channel => channel.id);
        await forgetAccountDevices(env, account); await deleteAccount(env, account);
        for (const channelId of owned) { await forgetGroup(env, channelId); await forgetTokens(env, channelId); }
        deletedAccounts++;
      }
      security.transaction(() => {
        security.exec("CREATE TABLE IF NOT EXISTS account_controls(account_id TEXT PRIMARY KEY,lifecycle TEXT NOT NULL,suspended INTEGER NOT NULL DEFAULT 0,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,deleted_at INTEGER,delete_after INTEGER)");
        security.prepare("INSERT INTO account_controls(account_id,lifecycle,suspended,created_at,updated_at,deleted_at,delete_after) VALUES(?,'deleting',1,?,?,?,?) ON CONFLICT(account_id) DO UPDATE SET lifecycle='deleting',suspended=1,deleted_at=MAX(COALESCE(deleted_at,0),excluded.deleted_at),delete_after=MAX(COALESCE(delete_after,0),excluded.delete_after)").run(entry.accountId, entry.deletedAt, entry.deletedAt, entry.deletedAt, auditExpiry(entry.deletedAt));
        const challengeColumns = security.pragma("table_info(challenges)") as { name: string }[];
        if (challengeColumns.some(c => c.name === "account_id")) { security.prepare("UPDATE challenges SET state='cancelled' WHERE account_id=?").run(entry.accountId); security.prepare("DELETE FROM registrations WHERE account_id=?").run(entry.accountId); }
        security.prepare("UPDATE identities SET suspended=1, deleted_at=?, delete_after=? WHERE account_id=?").run(entry.deletedAt, auditExpiry(entry.deletedAt), entry.accountId);
        security.prepare("INSERT INTO deletion_ledger(account_id,deleted_at,delete_after) VALUES(?,?,?) ON CONFLICT(account_id) DO UPDATE SET deleted_at=MAX(deleted_at,excluded.deleted_at),delete_after=MAX(delete_after,excluded.delete_after)").run(entry.accountId, entry.deletedAt, auditExpiry(entry.deletedAt));
      })();
    }
    writeFileSync(join(dataDirectory, "deletion-reconciliation.json"), JSON.stringify({ checkedAt: new Date().toISOString(), snapshotCreatedAt: new Date(snapshotCreatedAt).toISOString(), deletedAccounts, ledgerEntries: entries.length, productionStillRequiresReview: true }, null, 2), { mode: 0o600 });
    return { deletedAccounts, ledgerEntries: entries.length };
  } finally { security.close(); kv.close(); }
}
