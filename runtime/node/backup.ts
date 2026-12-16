import Database from "better-sqlite3";
import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from "node:crypto";
import { createReadStream, createWriteStream, mkdirSync, mkdtempSync, rmSync, renameSync, writeFileSync, appendFileSync, openSync, closeSync, readSync, statSync, readdirSync, existsSync, fsyncSync } from "node:fs";
import { dirname, join, resolve, isAbsolute } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGzip, createGunzip } from "node:zlib";
import { isMainModule } from "./entrypoint";
import { readKey } from "./config";
import { DeletionLedger, reconcileDeletions } from "./deletion-ledger";

const MAGIC = Buffer.from("PIGEONB1");
const FILES = ["business.sqlite", "audit.sqlite", "security.sqlite"];
const MAX_ARCHIVE = 1024 * 1024 * 1024;
interface Envelope { version: 1; createdAt: string; salt: string; nonce: string }
interface Manifest { version: 1; createdAt: string; files: { name: string; bytes: number; sha256: string }[]; consistency: string }
function derive(key: Buffer, salt: Buffer): Buffer { if (key.length !== 32) throw new Error("Backup key must be 32 bytes"); return Buffer.from(hkdfSync("sha256", key, salt, "pigeon-backup-v1", 32)); }
function sizePrefix(size: number): Buffer { const bytes = Buffer.alloc(4); bytes.writeUInt32BE(size); return bytes; }
function durable(path: string): void { const fd = openSync(path, "r"); try { fsyncSync(fd); } finally { closeSync(fd); } }
function boundedReader(path: string, offset: number, length: number): Buffer {
  const descriptor = openSync(path, "r"); const bytes = Buffer.alloc(length);
  try { if (readSync(descriptor, bytes, 0, length, offset) !== length) throw new Error("Truncated backup"); return bytes; } finally { closeSync(descriptor); }
}
function envelope(path: string): { header: Envelope; aad: Buffer; offset: number; size: number; tag: Buffer } {
  const prefix = boundedReader(path, 0, 12);
  if (!prefix.subarray(0, 8).equals(MAGIC)) throw new Error("Not a Pigeon encrypted backup");
  const length = prefix.readUInt32BE(8); if (length < 1 || length > 4096) throw new Error("Invalid backup envelope");
  const aad = boundedReader(path, 12, length); const header = JSON.parse(aad.toString("utf8")) as Envelope;
  if (header.version !== 1 || !Number.isFinite(Date.parse(header.createdAt)) || !/^[a-f0-9]{32}$/.test(header.salt) || !/^[a-f0-9]{24}$/.test(header.nonce)) throw new Error("Invalid backup envelope");
  const size = statSync(path).size; if (size <= 12 + length + 16) throw new Error("Truncated encrypted backup");
  return { header, aad, offset: 12 + length, size, tag: boundedReader(path, size - 16, 16) };
}
async function hashFile(path: string): Promise<string> { const digest = createHash("sha256"); for await (const chunk of createReadStream(path)) digest.update(chunk); return digest.digest("hex"); }

/** Online SQLite backup per database; restore is always quarantined, never automatically published. */
export async function createBackup(dataDir: string, output: string, key: Buffer, now = Date.now()): Promise<{ files: number; bytes: number }> {
  if (!isAbsolute(dataDir) || !isAbsolute(output) || existsSync(output)) throw new Error("Absolute paths and a new backup filename are required");
  mkdirSync(dirname(output), { recursive: true, mode: 0o700 });
  const temporary = mkdtempSync(join(dataDir, ".backup-")); const partial = `${output}.partial`;
  try {
    const files: Manifest["files"] = [];
    for (const name of FILES) {
      const source = new Database(join(dataDir, name), { readonly: true, fileMustExist: true });
      try { await source.backup(join(temporary, name)); } finally { source.close(); }
      const bytes = statSync(join(temporary, name)).size;
      if (bytes > MAX_ARCHIVE) throw new Error("Backup exceeds the configured size limit");
      files.push({ name, bytes, sha256: await hashFile(join(temporary, name)) });
    }
    if (files.reduce((sum, file) => sum + file.bytes, 0) > MAX_ARCHIVE) throw new Error("Backup exceeds the configured size limit");
    const manifest: Manifest = { version: 1, createdAt: new Date(now).toISOString(), files, consistency: "Per-database SQLite snapshots. Reconcile identity bindings and deletion ledger before production restore." };
    const manifestBytes = Buffer.from(JSON.stringify(manifest));
    const salt = randomBytes(16); const nonce = randomBytes(12);
    const header: Envelope = { version: 1, createdAt: manifest.createdAt, salt: salt.toString("hex"), nonce: nonce.toString("hex") };
    const aad = Buffer.from(JSON.stringify(header)); const derived = derive(key, salt);
    const cipher = createCipheriv("aes-256-gcm", derived, nonce); cipher.setAAD(aad);
    const out = createWriteStream(partial, { flags: "wx", mode: 0o600 });
    out.write(Buffer.concat([MAGIC, sizePrefix(aad.length), aad]));
    async function* archive() {
      yield sizePrefix(manifestBytes.length); yield manifestBytes;
      for (const file of files) yield* createReadStream(join(temporary, file.name));
    }
    await pipeline(Readable.from(archive()), createGzip(), cipher, out);
    appendFileSync(partial, cipher.getAuthTag()); derived.fill(0); durable(partial);
    renameSync(partial, output); durable(dirname(output));
    return { files: files.length, bytes: statSync(output).size };
  } finally { rmSync(temporary, { recursive: true, force: true }); rmSync(partial, { force: true }); }
}

/** Authenticates before extracting, validates each database, and refuses any existing destination. */
export async function restoreBackup(input: string, destination: string, key: Buffer, options?: { ledger: DeletionLedger }): Promise<{ files: number; quarantined: true }> {
  if (!options?.ledger) throw new Error("The latest independent deletion ledger is required for restore");
  if (!isAbsolute(destination) || existsSync(destination)) throw new Error("Restore destination must be a new absolute directory");
  const meta = envelope(input); mkdirSync(dirname(destination), { recursive: true, mode: 0o700 });
  const temporary = mkdtempSync(join(dirname(destination), ".restore-")); const plain = join(temporary, "authenticated.archive"); const staging = join(temporary, "data");
  try {
    const derived = derive(key, Buffer.from(meta.header.salt, "hex"));
    const cipher = createDecipheriv("aes-256-gcm", derived, Buffer.from(meta.header.nonce, "hex")); cipher.setAAD(meta.aad); cipher.setAuthTag(meta.tag);
    let expanded = 0;
    const limit = new Transform({ transform(chunk: Buffer, _encoding, callback) { expanded += chunk.length; callback(expanded > MAX_ARCHIVE + 65536 ? new Error("Restored backup exceeds the size limit") : null, chunk); } });
    await pipeline(createReadStream(input, { start: meta.offset, end: meta.size - 17 }), cipher, createGunzip(), limit, createWriteStream(plain, { flags: "wx", mode: 0o600 }));
    derived.fill(0);
    const length = boundedReader(plain, 0, 4).readUInt32BE(); if (length > 65536 || length < 1) throw new Error("Invalid backup manifest");
    const manifest = JSON.parse(boundedReader(plain, 4, length).toString("utf8")) as Manifest;
    if (manifest.version !== 1 || manifest.createdAt !== meta.header.createdAt || manifest.files.length !== FILES.length || new Set(manifest.files.map(file => file.name)).size !== FILES.length) throw new Error("Invalid backup manifest");
    mkdirSync(staging, { mode: 0o700 }); let offset = 4 + length;
    for (const file of manifest.files) {
      if (!FILES.includes(file.name) || !Number.isInteger(file.bytes) || file.bytes < 1 || file.bytes > MAX_ARCHIVE || !/^[a-f0-9]{64}$/.test(file.sha256)) throw new Error("Invalid backup entry");
      const output = join(staging, file.name);
      await pipeline(createReadStream(plain, { start: offset, end: offset + file.bytes - 1 }), createWriteStream(output, { flags: "wx", mode: 0o600 })); offset += file.bytes;
      if (await hashFile(output) !== file.sha256) throw new Error("Backup checksum does not match");
      const database = new Database(output, { readonly: true, fileMustExist: true });
      try { if (database.pragma("integrity_check", { simple: true }) !== "ok") throw new Error("Restored database integrity check failed"); } finally { database.close(); }
    }
    if (offset !== statSync(plain).size) throw new Error("Unexpected backup archive data");
    writeFileSync(join(staging, "RESTORE_REVIEW_REQUIRED"), JSON.stringify({ restoredAt: new Date().toISOString(), sourceCreatedAt: manifest.createdAt, requirements: ["Apply the latest independently retained deletion ledger", "Reconcile account identity bindings; unknown bindings must fail closed", "Verify audit chain and run isolated delivery/permission checks", "Explicit operator approval before removing this marker and opening production"] }, null, 2), { mode: 0o600, flag: "wx" });
    await reconcileDeletions(staging, options.ledger, Date.parse(manifest.createdAt));
    for (const name of readdirSync(staging)) durable(join(staging, name)); durable(staging);
    renameSync(staging, destination); durable(dirname(destination));
    return { files: manifest.files.length, quarantined: true };
  } finally { rmSync(temporary, { recursive: true, force: true }); }
}

export function pruneBackups(directory: string, days = 14, now = Date.now()): number {
  if (!Number.isInteger(days) || days < 1 || days > 365) throw new Error("Invalid backup retention");
  let removed = 0;
  for (const name of readdirSync(directory)) {
    if (!/^pigeon-\d{8}T\d{6}Z\.enc$/.test(name)) continue;
    const path = join(directory, name); const meta = envelope(path);
    if (Date.parse(meta.header.createdAt) <= now - days * 86_400_000) { rmSync(path); removed++; }
  }
  return removed;
}

if (isMainModule(import.meta.url)) {
  try {
    const [command, first, second] = process.argv.slice(2);
    if (command === "prune") { console.log(JSON.stringify({ removed: pruneBackups(resolve(first ?? "/var/lib/pigeon-backups")) })); }
    else {
      const keyFile = process.env.PIGEON_BACKUP_KEY_FILE; if (!keyFile) throw new Error("Backup key is required"); const key = readKey(keyFile);
      try {
        if (command === "create") {
          const output = resolve(first ?? `/var/lib/pigeon-backups/pigeon-${new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z")}.enc`);
          console.log(JSON.stringify(await createBackup(process.env.PIGEON_DATA_DIR ?? "/var/lib/pigeon", output, key)));
        } else if (command === "restore" && first && second) {
          const dataKeyFile = process.env.PIGEON_DATA_KEY_FILE; if (!dataKeyFile) throw new Error("Latest deletion ledger key is required");
          const dataKey = readKey(dataKeyFile); const ledger = new DeletionLedger(process.env.PIGEON_LEDGER_DIR ?? "/var/lib/pigeon-ledger", dataKey, Date.now, true);
          try { console.log(JSON.stringify(await restoreBackup(resolve(first), resolve(second), key, { ledger }))); } finally { ledger.close(); dataKey.fill(0); }
        }
        else throw new Error("Use create [output], restore input new-directory, or prune [directory]");
      } finally { key.fill(0); }
    }
  } catch { process.stderr.write("Backup operation failed; no data values were logged. Check paths, key, free space and operator procedure.\n"); process.exitCode = 1; }
}
