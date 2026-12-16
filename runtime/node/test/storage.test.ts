import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync, chmodSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { SqliteKV, EntityLocks } from "../kv-sqlite";
import { LocalRateLimiter } from "../limits";
import { AuditStore, auditExpiry } from "../audit-store";
import { readKey } from "../config";

test("KV persists values/metadata and excludes expiry from every read and page", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pigeon-kv-test-")); let now = 1_800_000_000_000;
  let kv = new SqliteKV(join(dir, "db.sqlite"), () => now);
  try {
    for (let i = 0; i < 7; i++) await kv.put(`x:${i}`, JSON.stringify({ i }), { metadata: { index: i } });
    await kv.put("x:expired", "transient", { expirationTtl: 60 });
    await kv.put("other", "other"); await kv.put("📬:one", "unicode");
    const first = await kv.list<{ index: number }>({ prefix: "x:", limit: 3 }); assert.equal(first.keys.length, 3); assert.equal(first.list_complete, false); assert.equal(first.keys[0]?.metadata?.index, 0);
    const second = await kv.list({ prefix: "x:", limit: 3, cursor: first.cursor }); assert.deepEqual(second.keys.map(k => k.name), ["x:3", "x:4", "x:5"]);
    await assert.rejects(kv.list({ prefix: "other", cursor: first.cursor }));
    now += 60_000; assert.equal(await kv.get("x:expired"), null); assert.equal((await kv.getWithMetadata("x:expired")).value, null);
    assert.equal((await kv.list({ prefix: "x:" })).keys.length, 7); assert.equal(kv.purgeExpired(), 1);
    assert.deepEqual(await kv.get("x:3", "json"), { i: 3 }); assert.equal((await kv.list({ prefix: "📬:" })).keys.length, 1);
    await assert.rejects(kv.put("short", "value", { expirationTtl: 1 }));
    kv.close(); kv = new SqliteKV(join(dir, "db.sqlite"), () => now); assert.equal(await kv.get("other"), "other");
    assert.deepEqual((await kv.getWithMetadata("x:5")).metadata, { index: 5 });
  } finally { kv.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("local rate limits have exact windows and reject new keys at capacity", async () => {
  let now = 0; const limit = new LocalRateLimiter(2, 60, () => now, 1);
  assert.equal((await limit.limit({ key: "a" })).success, true); assert.equal((await limit.limit({ key: "a" })).success, true);
  assert.equal((await limit.limit({ key: "a" })).success, false); assert.equal((await limit.limit({ key: "b" })).success, false);
  now = 60_000; assert.equal((await limit.limit({ key: "b" })).success, true);
});

test("entity locks serialize local mutation and allow independent keys and reentry", async () => {
  const locks = new EntityLocks(); let value = 0;
  await Promise.all(Array.from({ length: 30 }, () => locks.run("account", async () => {
    const previous = value; await new Promise(resolve => setImmediate(resolve));
    await locks.run("account", async () => { value = previous + 1; });
  })));
  assert.equal(value, 30);
});

test("audit keeps six calendar months plus a day, encrypts metadata and checks integrity", async () => {
  assert.equal(new Date(auditExpiry(Date.parse("2026-08-31T12:00:00Z"))).toISOString(), "2027-03-01T12:00:00.000Z");
  assert.equal(new Date(auditExpiry(Date.parse("2027-08-31T12:00:00Z"))).toISOString(), "2028-03-01T12:00:00.000Z");
  let now = Date.parse("2026-11-20T00:00:00Z"); const store = new AuditStore(":memory:", randomBytes(32), () => now);
  try {
    await store.append({ action: "publication.accepted", outcome: "allowed", messageId: "private-input-123456", accountId: "account123" }, { requestId: "test-id", startedAt: now, sourceIp: "8.8.8.8", sourcePort: null, sourceProvenance: "trusted-local-proxy", destination: "https://pigeon.fhr.cool", method: "POST", route: "/:push-or-unknown" });
    assert.deepEqual(store.verify(), { count: 1 });
    const row = store.db.prepare("SELECT ciphertext FROM audit").get() as { ciphertext: Buffer };
    assert.equal(row.ciphertext.includes(Buffer.from("private-input")), false);
    await assert.rejects(store.append({ action: "bad URL https://example.com/token", outcome: "failed" }));
    now = auditExpiry(now) - 1; assert.equal(store.purgeExpired(), 0); now++; assert.equal(store.purgeExpired(), 1);
    await store.append({ action: "runtime.started", outcome: "completed" }); assert.deepEqual(store.verify(), { count: 1 });
    store.db.prepare("UPDATE audit SET action='runtime.tampered'").run(); assert.throws(() => store.verify());
  } finally { store.close(); }
});

test("audit legal hold prevents expiry deletion and wrong keys fail closed", async () => {
  const directory = mkdtempSync(join(tmpdir(), "pigeon-audit-test-")); const key = randomBytes(32); let now = Date.now();
  const store = new AuditStore(join(directory, "audit.sqlite"), key, () => now);
  try {
    await store.append({ action: "case.created", outcome: "completed" });
    store.db.prepare("INSERT INTO audit_holds VALUES(?,?,?,?)").run("test-case", 1, 1, "approved_case");
    now = auditExpiry(now) + 1; assert.equal(store.purgeExpired(), 0);
    assert.throws(() => new AuditStore(join(directory, "audit.sqlite"), randomBytes(32)));
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("secret file permission check rejects public files and reads 32-byte encoded keys", () => {
  const directory = mkdtempSync(join(tmpdir(), "pigeon-key-test-")); const path = join(directory, "test.key"); const key = randomBytes(32);
  try { writeFileSync(path, key.toString("hex"), { mode: 0o600 }); assert.deepEqual(readKey(path), key); chmodSync(path, 0o644); assert.throws(() => readKey(path)); }
  finally { rmSync(directory, { recursive: true, force: true }); }
});
