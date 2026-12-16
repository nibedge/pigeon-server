import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { mkdtempSync, mkdirSync, rmSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomBytes } from "node:crypto";
import { createBackup, restoreBackup, pruneBackups } from "../backup";
import { DeletionLedger } from "../deletion-ledger";

test("backup encrypts, restores only to quarantine, and rejects corruption/wrong keys", async () => {
  const directory = mkdtempSync(join(tmpdir(), "pigeon-backup-test-")); const data = join(directory, "data"); mkdirSync(data);
  const key = randomBytes(32); const now = Date.parse("2026-11-20T04:30:00Z"); const backup = join(directory, "pigeon-20261120T043000Z.enc");
  const ledger = new DeletionLedger(join(directory, "ledger"), randomBytes(32), () => now - 1000);
  try {
    for (const name of ["business.sqlite", "audit.sqlite", "security.sqlite"]) { const db = new Database(join(data, name)); db.exec("CREATE TABLE sample(value TEXT)"); db.prepare("INSERT INTO sample VALUES(?)").run("synthetic-private-value"); db.close(); }
    assert.equal((await createBackup(data, backup, key, now)).files, 3);
    assert.equal(readFileSync(backup).includes(Buffer.from("synthetic-private-value")), false);
    const target = join(directory, "restored"); assert.deepEqual(await restoreBackup(backup, target, key, { ledger }), { files: 3, quarantined: true });
    assert.equal(existsSync(join(target, "RESTORE_REVIEW_REQUIRED")), true);
    const db = new Database(join(target, "business.sqlite"), { readonly: true }); assert.deepEqual(db.prepare("SELECT * FROM sample").get(), { value: "synthetic-private-value" }); db.close();
    await assert.rejects(restoreBackup(backup, target, key, { ledger })); await assert.rejects(restoreBackup(backup, join(directory, "wrong-key"), randomBytes(32), { ledger })); assert.equal(existsSync(join(directory, "wrong-key")), false);
    const broken = join(directory, "corrupt.enc"); const bytes = readFileSync(backup); bytes[bytes.length - 1] = bytes[bytes.length - 1]! ^ 1; writeFileSync(broken, bytes);
    await assert.rejects(restoreBackup(broken, join(directory, "corrupt-data"), key, { ledger })); assert.equal(existsSync(join(directory, "corrupt-data")), false);
    assert.equal(pruneBackups(directory, 14, now + 13 * 86_400_000), 0); assert.equal(pruneBackups(directory, 14, now + 14 * 86_400_000), 1);
  } finally { ledger.close(); rmSync(directory, { recursive: true, force: true }); }
});
