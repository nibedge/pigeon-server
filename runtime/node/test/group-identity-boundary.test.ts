import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { SecurityService, type SecurityServiceOptions } from "../security-service";
import { POLICY_VERSION } from "../mainland-pages";
import { EntityLocks, SqliteKV } from "../kv-sqlite";
import { AuditStore } from "../audit-store";
import { DeletionLedger } from "../deletion-ledger";
import { createBackup, restoreBackup } from "../backup";
import { createAccount, createInvite, getAccount, getChannel, joinChannel, promoteGroupChannel, putChannel, recipientsOf } from "../../../src/db";
import { authorizeChannelInteraction, eligibleRecipients } from "../../../src/group-security";
import { deliver, runReminders } from "../../../src/push";
import { createToken, senderOptions } from "../../../src/tokens";
import { fireCallback, initReceipt } from "../../../src/receipts";
import { requireAuth } from "../../../src/routes/account";
import worker from "../../../src/index";
import type { Account, Env } from "../../../src/types";
import type { SecurityContext, SecurityEvent } from "../../../src/security";

const origin = "https://boundary.example";
const consent = { privacy_version: POLICY_VERSION, accept_privacy: true, accept_apns: true };
const syntheticPrivateKey = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const originalFetch = globalThis.fetch;
test.before(() => { globalThis.fetch = async () => { throw new Error("Unexpected network request in isolated identity tests"); }; });
test.after(() => { globalThis.fetch = originalFetch; });

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

function fixture(extra: Partial<SecurityServiceOptions> = {}) {
  let now = Date.parse("2026-11-20T07:00:00Z");
  const events: SecurityEvent[] = [], calls: string[] = [], pushedTokens: string[] = [];
  const security = new SecurityService({
    filename: ":memory:", encryptionKey: randomBytes(32), origin,
    registrationEnabled: true, identityVerificationEnabled: true, groupsEnabled: true,
    clock: () => now, audit: async event => { events.push(structuredClone(event)); },
    sms: {
      send: async () => { calls.push("send"); return { reference: "synthetic-send" }; },
      check: async () => { calls.push("check"); return { passed: true, reference: "synthetic-check" }; },
    }, ...extra,
  });
  const kv = new SqliteKV(":memory:"), locks = new EntityLocks();
  const env: Env = {
    PIGEON_KV: kv.asNamespace(), SECURITY: security, DEPLOYMENT_REGION: "mainland",
    WITH_MUTATION_LOCK: (key, work) => locks.run(key, work),
    APNS_KEY_P8: syntheticPrivateKey, APNS_KEY_ID: "TESTKEY123", APNS_TEAM_ID: "TESTTEAM12", APNS_TOPIC: "test.boundary",
    APNS_FETCH: (async (input: RequestInfo | URL) => { pushedTokens.push(new URL(String(input)).pathname.split("/").at(-1)!); return new Response(null, { status: 200 }); }) as typeof fetch,
    OUTBOUND_FETCH: (async () => { throw new Error("Unexpected callback in identity boundary tests"); }) as typeof fetch,
  };
  const context = (): SecurityContext => ({ requestId: randomUUID(), startedAt: now, sourceIp: "192.0.2.45", sourcePort: 47000, sourceProvenance: "socket", destination: origin, method: "POST", route: "/account/:id/identity" });
  const request = (path: string, body: object) => new Request(origin + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const scoped = (id: string, operation: string | undefined, body: object) => security.handleIdentityRequest(request(`/account/${id}/identity${operation ? `/${operation}` : ""}`, body), id, operation, context());
  const legacy = async (operation: string, body: object) => {
    const response = await security.handleRequest(request(`/identity/${operation}`, body), context()); assert.ok(response); return response;
  };
  async function start(id: string, phone = "13000000001") {
    const response = await scoped(id, "sms", { ...consent, phone }); assert.equal(response.status, 200);
    return (await response.json() as { data: { challenge_id: string } }).data.challenge_id;
  }
  async function proof(id: string, phone = "13000000001") {
    const challenge = await start(id, phone);
    const response = await scoped(id, "verify", { challenge_id: challenge, code: "123456" }); assert.equal(response.status, 200);
    const data = (await response.json() as { data: { identity_token: string; registration_token?: string } }).data;
    assert.equal(data.registration_token, undefined); return data.identity_token;
  }
  async function verified(id: string, phone = "13000000001") {
    assert.equal((await scoped(id, undefined, { identity_token: await proof(id, phone) })).status, 200);
  }
  async function anonymous(supports?: string[]) {
    const result = await createAccount(env, { token: randomBytes(32).toString("hex"), env: "sandbox", name: "Synthetic boundary device", addedAt: now, ...(supports ? { supports } : {}) });
    await security.createAnonymousAccount(result.account.id, context()); return result;
  }
  return { security, kv, env, events, calls, pushedTokens, context, scoped, legacy, start, proof, verified, anonymous,
    advance(ms: number) { now += ms; }, close() { security.close(); kv.close(); } };
}

test("known anonymous accounts can use personal services while missing, suspended and deleting controls fail closed", async () => {
  const f = fixture();
  try {
    const { account, secret } = await f.anonymous();
    assert.equal(await f.security.assertPublishing(account.id), true);
    const savedConsent = f.security.db.prepare("SELECT policy_version,apns_consent FROM account_controls WHERE account_id=?").get(account.id) as { policy_version: string; apns_consent: number };
    assert.equal(savedConsent.policy_version, POLICY_VERSION); assert.equal(savedConsent.apns_consent, 1);
    assert.equal(await f.security.assertGroupAccess(account.id), false);
    assert.equal(await f.security.assertPublishing("unknown_account"), false);
    assert.deepEqual(await f.security.identityStatus("unknown_account"), { verified: false, suspended: false, accountKnown: false, lifecycle: "unknown" });
    const auth = (method: string, suffix = "") => requireAuth(new Request(`${origin}/account/${account.id}${suffix}`, { method, headers: { authorization: `Bearer ${secret}` } }), f.env, account.id);
    assert.ok(!(await auth("GET") instanceof Response));
    await f.security.suspendAccount(account.id, true, "synthetic-operator", "test suspension");
    assert.equal(await f.security.assertPublishing(account.id), false);
    assert.ok(!(await auth("POST", "/reports") instanceof Response), "suspended accounts retain their own reporting/appeal access");
    assert.equal((await auth("POST", "/channels") as Response).status, 403);
    await f.security.deleteIdentity(account.id, f.context());
    assert.equal((await f.security.identityStatus(account.id)).lifecycle, "deleting");
    assert.ok(!(await auth("DELETE") instanceof Response), "deletion can retry after partial business cleanup");
    assert.equal((await auth("GET") as Response).status, 403);
    f.security.db.prepare("DELETE FROM account_controls WHERE account_id=?").run(account.id);
    assert.equal((await auth("GET") as Response).status, 403, "missing controls cannot silently become anonymous consent");
  } finally { f.close(); }
});

test("personal registration is independent of phone provider and group capability switches", async () => {
  const f = fixture({ sms: undefined, identityVerificationEnabled: false, groupsEnabled: false });
  try {
    assert.equal(await f.security.registration(consent), undefined);
    const account = await f.anonymous();
    assert.equal(await f.security.assertPublishing(account.account.id), true);
    assert.equal(await f.security.assertGroupAccess(account.account.id), false);
    assert.equal((await f.scoped(account.account.id, "sms", { ...consent, phone: "13000000001" })).status, 503);
    assert.equal(f.calls.length, 0);
  } finally { f.close(); }
});

test("failed creation audit leaves a provisioning account unable to publish", async () => {
  const f = fixture({ audit: async event => { if (event.action === "account.created" && event.outcome === "completed") throw new Error("Synthetic audit outage"); } });
  try {
    await assert.rejects(f.security.createAnonymousAccount("pending_account"), /Synthetic audit outage/);
    assert.equal((await f.security.identityStatus("pending_account")).lifecycle, "provisioning");
    assert.equal(await f.security.assertPublishing("pending_account"), false);
    assert.equal(await f.security.assertGroupAccess("pending_account"), false);
  } finally { f.close(); }
});

test("scoped challenges and proofs reject another account and legacy registration endpoints", async () => {
  const f = fixture();
  try {
    const a = (await f.anonymous()).account.id, b = (await f.anonymous()).account.id;
    const challenge = await f.start(a);
    assert.equal((await f.scoped(b, "verify", { challenge_id: challenge, code: "123456" })).status, 400);
    assert.equal((await f.legacy("verify", { challenge_id: challenge, code: "123456" })).status, 400);
    assert.equal(f.calls.filter(call => call === "check").length, 0, "foreign scopes must not consume provider verification attempts");
    const checked = await f.scoped(a, "verify", { challenge_id: challenge, code: "123456" }); assert.equal(checked.status, 200);
    const token = (await checked.json() as { data: { identity_token: string } }).data.identity_token;
    assert.equal((await f.scoped(b, undefined, { identity_token: token })).status, 403);
    assert.equal((await f.security.registration({ ...consent, registration_token: token }) as Response).status, 403);
    assert.equal((await f.scoped(a, undefined, { identity_token: token })).status, 200);
    assert.equal(await f.security.assertGroupAccess(a), true); assert.equal(await f.security.assertGroupAccess(b), false);
    assert.equal((await f.scoped(a, undefined, { identity_token: token })).status, 200, "same-account response-loss retry is idempotent");
    assert.equal((f.security.db.prepare("SELECT COUNT(*) AS n FROM identities").get() as { n: number }).n, 1);
    const recorded = JSON.stringify([f.security.db.prepare("SELECT * FROM registrations").all(), f.events]);
    for (const secret of [token, "13000000001", "123456"]) assert.equal(recorded.includes(secret), false);
  } finally { f.close(); }
});

for (const field of ["purpose", "policy_version"] as const) {
  test(`an outdated or mismatched ${field} cannot verify a challenge or bind a group proof`, async () => {
    const f = fixture();
    try {
      const id = (await f.anonymous()).account.id, challenge = await f.start(id);
      f.security.db.prepare(`UPDATE challenges SET ${field}=? WHERE id=?`).run("invalid-scope", challenge);
      assert.equal((await f.scoped(id, "verify", { challenge_id: challenge, code: "123456" })).status, 400);
      assert.equal(f.calls.filter(call => call === "check").length, 0);
      f.advance(61_000); const token = await f.proof(id);
      f.security.db.prepare(`UPDATE registrations SET ${field}=?`).run("invalid-scope");
      assert.equal((await f.scoped(id, undefined, { identity_token: token })).status, 403);
      assert.equal(await f.security.assertGroupAccess(id), false);
    } finally { f.close(); }
  });
}

test("legacy new-account verification cannot upgrade an existing anonymous account", async () => {
  const f = fixture();
  try {
    const id = (await f.anonymous()).account.id;
    const sent = await f.legacy("sms", { ...consent, phone: "13000000001" }); assert.equal(sent.status, 200);
    const challenge = (await sent.json() as { data: { challenge_id: string } }).data.challenge_id;
    assert.equal((await f.scoped(id, "verify", { challenge_id: challenge, code: "123456" })).status, 400);
    const checked = await f.legacy("verify", { challenge_id: challenge, code: "123456" });
    const token = (await checked.json() as { data: { registration_token: string } }).data.registration_token;
    assert.equal((await f.scoped(id, undefined, { identity_token: token })).status, 403);
    assert.equal(await f.security.assertGroupAccess(id), false);
  } finally { f.close(); }
});

test("routed identity upgrades authenticate the account in the URL before invoking SMS", async () => {
  const f = fixture();
  try {
    const a = await f.anonymous(), b = await f.anonymous();
    const routed = (secret: string, suffix = "sms") => worker.fetch(new Request(`${origin}/account/${a.account.id}/identity/${suffix}`, {
      method: "POST", headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" }, body: JSON.stringify({ ...consent, phone: "13000000001" }),
    }), { ...f.env, SECURITY_CONTEXT: f.context() });
    assert.equal((await routed(b.secret)).status, 401);
    assert.equal((await routed("")).status, 401);
    assert.equal((await routed(a.secret, "sms/unexpected")).status, 404);
    assert.equal(f.calls.length, 0, "invalid credentials and route segments never reach the provider");
    assert.equal((await routed(a.secret)).status, 200); assert.deepEqual(f.calls, ["send"]);
  } finally { f.close(); }
});

test("simultaneous checks of one scoped challenge call the provider once", { timeout: 5000 }, async () => {
  const entered = deferred<void>(), release = deferred<void>(); let checks = 0;
  const f = fixture({ sms: { send: async () => ({ reference: "synthetic-send" }), check: async () => { checks++; entered.resolve(); await release.promise; return { passed: true, reference: "synthetic-check" }; } } });
  try {
    const id = (await f.anonymous()).account.id, challenge = await f.start(id);
    const first = f.scoped(id, "verify", { challenge_id: challenge, code: "123456" }); await entered.promise;
    assert.notEqual((await f.scoped(id, "verify", { challenge_id: challenge, code: "123456" })).status, 200);
    release.resolve(); assert.equal((await first).status, 200); assert.equal(checks, 1);
    assert.notEqual((await f.scoped(id, "verify", { challenge_id: challenge, code: "123456" })).status, 200);
  } finally { release.resolve(); f.close(); }
});

test("audit failure retains a pending binding that only the same account can retry", async () => {
  let failCompletion = true;
  const f = fixture({ audit: async event => { if (event.action === "identity.bind" && event.outcome === "completed" && failCompletion) throw new Error("Synthetic binding audit failure"); } });
  try {
    const a = (await f.anonymous()).account.id, b = (await f.anonymous()).account.id, token = await f.proof(a);
    assert.equal((await f.scoped(a, undefined, { identity_token: token })).status, 503);
    assert.equal(await f.security.assertPublishing(a), true, "phone binding failure does not delete the existing personal account");
    assert.equal(await f.security.assertGroupAccess(a), false);
    assert.equal((f.security.db.prepare("SELECT binding_state FROM identities WHERE account_id=?").get(a) as { binding_state: string }).binding_state, "pending");
    assert.equal((await f.scoped(b, undefined, { identity_token: token })).status, 403);
    failCompletion = false;
    assert.equal((await f.scoped(a, undefined, { identity_token: token })).status, 200);
    assert.equal(await f.security.assertGroupAccess(a), true);
    assert.equal(await f.security.assertGroupAccess(b), false);
  } finally { f.close(); }
});

test("simultaneous proof binds produce one usable identity without deleting the personal account", { timeout: 5000 }, async () => {
  const entered = deferred<void>(), release = deferred<void>(); let started = 0;
  const f = fixture({ audit: async event => {
    if (event.action === "identity.bind" && event.outcome === "started") { if (++started === 2) entered.resolve(); await release.promise; }
  } });
  try {
    const { account, secret } = await f.anonymous(), token = await f.proof(account.id);
    const first = f.scoped(account.id, undefined, { identity_token: token }), second = f.scoped(account.id, undefined, { identity_token: token });
    await entered.promise; release.resolve();
    const results = await Promise.all([first, second]); assert.ok(results.some(result => result.status === 200));
    assert.equal(await f.security.assertGroupAccess(account.id), true);
    assert.equal((f.security.db.prepare("SELECT COUNT(*) AS n FROM identities WHERE account_id=? AND binding_state='active'").get(account.id) as { n: number }).n, 1);
    assert.equal((await getAccount(f.env, account.id))?.secretHash, account.secretHash);
    const authorized = await requireAuth(new Request(`${origin}/account/${account.id}`, { headers: { authorization: `Bearer ${secret}` } }), f.env, account.id);
    assert.ok(!(authorized instanceof Response));
    assert.equal((await f.scoped(account.id, undefined, { identity_token: token })).status, 200);
  } finally { release.resolve(); f.close(); }
});

test("deletion while binding waits for audit cannot activate the pending identity", { timeout: 5000 }, async () => {
  const entered = deferred<void>(), release = deferred<void>();
  const f = fixture({ audit: async event => { if (event.action === "identity.bind" && event.outcome === "completed") { entered.resolve(); await release.promise; } } });
  try {
    const id = (await f.anonymous()).account.id, token = await f.proof(id);
    const binding = f.scoped(id, undefined, { identity_token: token }); await entered.promise;
    await f.security.deleteIdentity(id); release.resolve();
    assert.notEqual((await binding).status, 200);
    assert.equal(await f.security.assertPublishing(id), false); assert.equal(await f.security.assertGroupAccess(id), false);
    assert.equal((await f.security.identityStatus(id)).lifecycle, "deleting");
    assert.equal((f.security.db.prepare("SELECT COUNT(*) AS n FROM registrations WHERE account_id=?").get(id) as { n: number }).n, 0);
  } finally { release.resolve(); f.close(); }
});

test("restoring a v1 verified identity migrates known controls but a missing v2 control never regenerates", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pigeon-scope-migration-")), filename = join(dir, "security.sqlite"), key = randomBytes(32);
  const f = fixture({ filename, encryptionKey: key, recordDeletion: async () => {} }); let closed = false;
  try {
    const active = (await f.anonymous()).account.id, suspended = (await f.anonymous()).account.id, deleted = (await f.anonymous()).account.id;
    await f.verified(active, "13000000001"); await f.verified(suspended, "13000000002"); await f.verified(deleted, "13000000003");
    await f.security.suspendAccount(suspended, true, "synthetic-operator", "legacy suspension"); await f.security.deleteIdentity(deleted);
    // Recreate the actual v1 column surface, not only its version number.
    f.security.db.exec("DROP TABLE account_controls; ALTER TABLE identities DROP COLUMN binding_state; ALTER TABLE registrations DROP COLUMN consumed_by;");
    for (const table of ["challenges", "registrations"]) {
      for (const column of ["account_id", "purpose", "policy_version"]) f.security.db.exec(`ALTER TABLE ${table} DROP COLUMN ${column}`);
    }
    f.security.db.pragma("user_version=1"); f.close(); closed = true;
    const options: SecurityServiceOptions = { filename, encryptionKey: key, origin, registrationEnabled: false, groupsEnabled: true, audit: async () => {} };
    let migrated = new SecurityService(options);
    assert.equal(await migrated.assertPublishing(active), true); assert.equal(await migrated.assertGroupAccess(active), true);
    assert.equal(await migrated.assertPublishing(suspended), false); assert.equal(await migrated.assertPublishing(deleted), false);
    assert.equal((await migrated.identityStatus(deleted)).lifecycle, "deleting");
    assert.equal((await migrated.identityStatus("missing_account")).accountKnown, false);
    migrated.db.prepare("DELETE FROM account_controls WHERE account_id=?").run(active); migrated.close();
    migrated = new SecurityService(options);
    try { assert.equal((await migrated.identityStatus(active)).accountKnown, false); assert.equal(await migrated.assertGroupAccess(active), false); }
    finally { migrated.close(); }
  } finally { if (!closed) f.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("personal delivery filters forged cross-account recipients, while retained group scope cannot be downgraded", async () => {
  const f = fixture();
  try {
    const owner = await f.anonymous(), other = await f.anonymous();
    let channel = (await getChannel(f.env, owner.account.channelIds[0]!))!;
    const injected = { ...channel, memberIds: [other.account.id], group: true };
    assert.deepEqual((await eligibleRecipients(f.env, injected, [owner.account, other.account])).map(a => a.id), [owner.account.id]);
    const personal = await deliver(f.env, injected, [owner.account, other.account], { title: "Synthetic personal alert", body: "Boundary regression" });
    assert.equal(personal.delivered, 1); assert.deepEqual(f.pushedTokens, [owner.account.devices[0]!.token]);
    await assert.rejects(createInvite(f.env, channel, owner.account.id), /手机号/);
    await f.verified(owner.account.id, "13000000001"); await f.verified(other.account.id, "13000000002");
    const oldKey = channel.key; await createInvite(f.env, channel, owner.account.id);
    channel = (await getChannel(f.env, channel.id))!; assert.equal(channel.scope, "group"); assert.notEqual(channel.key, oldKey);
    await joinChannel(f.env, channel, other.account);
    channel = (await getChannel(f.env, channel.id))!;
    channel.group = false; channel.memberSend = false; channel.memberIds = []; channel.scope = "personal";
    await putChannel(f.env, channel); channel = (await getChannel(f.env, channel.id))!;
    assert.equal(channel.scope, "group", "emptying members and clearing UI classification do not lower server-owned scope");
    await f.security.suspendAccount(owner.account.id, true, "synthetic-operator", "group scope regression");
    await assert.rejects(authorizeChannelInteraction(f.env, channel), /手机号/);
    assert.deepEqual(await recipientsOf(f.env, channel), []);
  } finally { f.close(); }
});

test("actual cross-account fanout authorizes as the owner, skips unverified or stale recipients and denies a suspended owner", async () => {
  const f = fixture();
  try {
    const owner = await f.anonymous(), verifiedMember = await f.anonymous(), anonymousMember = await f.anonymous();
    await f.verified(owner.account.id, "13000000001"); await f.verified(verifiedMember.account.id, "13000000002");
    const channel = (await getChannel(f.env, owner.account.channelIds[0]!))!;
    channel.group = true; channel.memberIds = [verifiedMember.account.id, anonymousMember.account.id]; await putChannel(f.env, channel);
    const candidates: Account[] = [owner.account, verifiedMember.account, anonymousMember.account];
    const allowed = await deliver(f.env, channel, candidates, { title: "Synthetic group" });
    assert.equal(allowed.delivered, 2);
    assert.deepEqual(new Set(f.pushedTokens), new Set([owner.account.devices[0]!.token, verifiedMember.account.devices[0]!.token]));
    await f.security.deleteIdentity(verifiedMember.account.id);
    assert.deepEqual((await eligibleRecipients(f.env, channel, candidates)).map(a => a.id), [owner.account.id]);
    await f.security.suspendAccount(owner.account.id, true, "synthetic-operator", "owner delivery regression");
    const blocked = await deliver(f.env, channel, candidates, { title: "Synthetic denied group" });
    assert.equal(blocked.rejection?.status, 403); assert.equal(f.pushedTokens.length, 2);
  } finally { f.close(); }
});

test("closed group capability blocks previously verified groups while personal service stays usable", async () => {
  const f = fixture({ groupsEnabled: false });
  try {
    const owner = await f.anonymous(); await f.verified(owner.account.id);
    const personal = (await getChannel(f.env, owner.account.channelIds[0]!))!;
    assert.equal(await f.security.assertPublishing(owner.account.id), true); assert.equal(await f.security.assertGroupAccess(owner.account.id), false);
    const result = await deliver(f.env, personal, [owner.account], { title: "Synthetic personal while groups closed" }); assert.equal(result.delivered, 1);
    // A restored group retains its scope even when the feature switch is now off.
    await f.kv.put(`chan:${personal.id}`, JSON.stringify({ ...personal, scope: "group", group: false, memberIds: [] }));
    const denied = await deliver(f.env, personal, [owner.account], { title: "Synthetic closed group" });
    assert.equal(denied.rejection?.status, 403); assert.equal(f.pushedTokens.length, 1);
    await assert.rejects(createInvite(f.env, personal, owner.account.id), /暂未开放/);
  } finally { f.close(); }
});

test("an independently recorded anonymous deletion defeats a backup containing a pending group proof", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pigeon-anonymous-restore-")), data = join(dir, "data"), key = randomBytes(32), backupKey = randomBytes(32);
  let now = Date.now() - 10_000;
  const ledger = new DeletionLedger(join(dir, "ledger"), key, () => now);
  const kv = new SqliteKV(join(data, "business.sqlite")), audit = new AuditStore(join(data, "audit.sqlite"), randomBytes(32));
  const security = new SecurityService({ filename: join(data, "security.sqlite"), encryptionKey: key, origin, registrationEnabled: true, identityVerificationEnabled: true, groupsEnabled: true, clock: () => now,
    audit: (event, context) => audit.append(event, context), recordDeletion: entry => ledger.record(entry),
    sms: { send: async () => ({ reference: "synthetic-send" }), check: async () => ({ passed: true, reference: "synthetic-check" }) } });
  const env: Env = { PIGEON_KV: kv.asNamespace(), SECURITY: security, APNS_KEY_P8: "", APNS_KEY_ID: "", APNS_TEAM_ID: "", APNS_TOPIC: "test.boundary" };
  try {
    const { account } = await createAccount(env, { token: "0".repeat(64), env: "sandbox", name: "Synthetic restore", addedAt: now }); await security.createAnonymousAccount(account.id);
    const context: SecurityContext = { requestId: "synthetic-restore", startedAt: now, sourceIp: "192.0.2.45", sourcePort: 47000, sourceProvenance: "socket", destination: origin, method: "POST", route: "/account/:id/identity" };
    const scoped = (operation: string, body: object) => security.handleIdentityRequest(new Request(`${origin}/account/${account.id}/identity/${operation}`, { method: "POST", body: JSON.stringify(body) }), account.id, operation, context);
    const sent = await scoped("sms", { ...consent, phone: "13000000001" }); assert.equal(sent.status, 200);
    const challenge = (await sent.json() as { data: { challenge_id: string } }).data.challenge_id;
    assert.equal((await scoped("verify", { challenge_id: challenge, code: "123456" })).status, 200);
    now += 1_000; const backup = join(dir, "snapshot.enc"); await createBackup(data, backup, backupKey, now);
    now += 1_000; await security.deleteIdentity(account.id);
    assert.equal(ledger.entries().some(entry => entry.accountId === account.id), true, "anonymous deletion has its own durable record");
    const target = join(dir, "restored"); await restoreBackup(backup, target, backupKey, { ledger });
    assert.equal(existsSync(join(target, "RESTORE_REVIEW_REQUIRED")), true);
    const restoredKV = new SqliteKV(join(target, "business.sqlite"));
    try { assert.equal(await getAccount({ ...env, PIGEON_KV: restoredKV.asNamespace() }, account.id), null); } finally { restoredKV.close(); }
    const restored = new Database(join(target, "security.sqlite"), { readonly: true });
    try {
      assert.equal((restored.prepare("SELECT lifecycle FROM account_controls WHERE account_id=?").get(account.id) as { lifecycle: string }).lifecycle, "deleting");
      assert.equal((restored.prepare("SELECT state FROM challenges WHERE account_id=?").get(account.id) as { state: string }).state, "cancelled");
      assert.equal((restored.prepare("SELECT COUNT(*) AS n FROM registrations WHERE account_id=?").get(account.id) as { n: number }).n, 0);
      assert.equal((restored.prepare("SELECT COUNT(*) AS n FROM identities WHERE account_id=?").get(account.id) as { n: number }).n, 0);
    } finally { restored.close(); }
  } finally { security.close(); audit.close(); kv.close(); ledger.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("personal token and main-key snapshots cannot gain group scope when the channel is promoted", async () => {
  const f = fixture();
  try {
    const owner = await f.anonymous(); await f.verified(owner.account.id);
    const personal = (await getChannel(f.env, owner.account.channelIds[0]!))!;
    const oldToken = await createToken(f.env, personal, { name: "Synthetic personal sender" }); assert.notEqual(typeof oldToken, "string");
    if (typeof oldToken === "string") throw new Error(oldToken);
    const keyOptions = senderOptions(undefined, structuredClone(personal));
    const tokenOptions = senderOptions(oldToken.token, personal);
    assert.equal(tokenOptions.credentialScope, "personal");
    await promoteGroupChannel(f.env, personal);
    const group = (await getChannel(f.env, personal.id))!;
    for (const options of [keyOptions, tokenOptions]) {
      const result = await deliver(f.env, group, [owner.account], { title: "Synthetic stale credential" }, options);
      assert.equal(result.rejection?.status, 403);
    }
    assert.equal(f.pushedTokens.length, 0);
    const fresh = await createToken(f.env, group, { name: "Synthetic group sender" }); assert.notEqual(typeof fresh, "string");
    if (typeof fresh === "string") throw new Error(fresh);
    assert.equal(fresh.token.scope, "group");
    assert.equal((await deliver(f.env, group, [owner.account], { title: "Synthetic valid group credential" }, senderOptions(fresh.token, group))).delivered, 1);
    assert.equal(f.pushedTokens.length, 1);
  } finally { f.close(); }
});

test("a personal repeat stops after group promotion and never expands its original audience", async () => {
  const f = fixture();
  try {
    const owner = await f.anonymous(), member = await f.anonymous();
    const personal = (await getChannel(f.env, owner.account.channelIds[0]!))!;
    const first = await deliver(f.env, personal, [owner.account], { title: "Synthetic personal repeat", id: "personal-repeat", repeat: "5" });
    assert.equal(first.delivered, 1); assert.ok(first.repeat);
    const stored = await f.kv.get<{ originScope: string; nextAt: number }>(`repeat:${personal.id}:personal-repeat`, "json"); assert.ok(stored); assert.equal(stored.originScope, "personal");
    await f.verified(owner.account.id, "13000000001"); await f.verified(member.account.id, "13000000002");
    await promoteGroupChannel(f.env, personal); await joinChannel(f.env, personal, member.account);
    const result = await runReminders(f.env, stored.nextAt + 1);
    assert.equal(result.sent, 0); assert.equal(result.stopped, 1); assert.equal(result.errors, 0);
    assert.equal(f.pushedTokens.length, 1); assert.equal(await f.kv.get(`repeat:${personal.id}:personal-repeat`), null);
  } finally { f.close(); }
});

// 到期撤回只推给当初收到了原消息、报了 expiry 的设备：旧版 App 当它是发送方撤回，之后才加入、已被移出的成员不推
test("a group expiry retraction reaches only the declared devices that received the message and are still members", async () => {
  const f = fixture();
  try {
    const owner = await f.anonymous(["expiry"]), member = await f.anonymous(["expiry"]), removed = await f.anonymous(["expiry"]);
    const legacy = await f.anonymous(), late = await f.anonymous(["expiry"]);
    const people = [owner, member, removed, legacy, late];
    for (const [i, person] of people.entries()) await f.verified(person.account.id, `1300000000${i + 1}`);
    let group = (await getChannel(f.env, owner.account.channelIds[0]!))!;
    await promoteGroupChannel(f.env, group);
    for (const person of [member, removed, legacy]) { group = (await getChannel(f.env, group.id))!; await joinChannel(f.env, group, person.account); }
    group = (await getChannel(f.env, group.id))!;
    const first = await deliver(f.env, group, [owner.account, member.account, removed.account, legacy.account], { title: "Synthetic expiring code", id: "otp", ttl: "600" });
    assert.equal(first.delivered, 4);
    const stored = await f.kv.getWithMetadata<{ at: number; scope?: string }>(`expire:${group.id}:otp`);
    assert.ok(stored.metadata); assert.equal(stored.metadata.scope, "group");
    assert.equal((JSON.parse(String(stored.value)) as string[]).length, 3, "the legacy device is not recorded");
    group = (await getChannel(f.env, group.id))!; await joinChannel(f.env, group, late.account);
    group = (await getChannel(f.env, group.id))!; group.memberIds = group.memberIds.filter(id => id !== removed.account.id); await putChannel(f.env, group);
    const before = f.pushedTokens.length;
    const result = await runReminders(f.env, stored.metadata.at + 1000);
    assert.equal(result.errors, 0); assert.equal(result.expired, 1);
    assert.deepEqual(f.pushedTokens.slice(before).sort(), [owner.account.devices[0]!.token, member.account.devices[0]!.token].sort());
    assert.equal(await f.kv.get(`expire:${group.id}:otp`), null);
  } finally { f.close(); }
});

// Groups only receive: every repeat is the owner's (push URL or send token), stored without a sender and re-authorized as the owner.
for (const change of ["owner_suspended", "member_left"] as const) {
  test(`a group repeat re-authorizes as the owner when ${change.replace("_", " ")}`, async () => {
    const f = fixture();
    try {
      const owner = await f.anonymous(), member = await f.anonymous();
      await f.verified(owner.account.id, "13000000001"); await f.verified(member.account.id, "13000000002");
      let group = (await getChannel(f.env, owner.account.channelIds[0]!))!;
      await promoteGroupChannel(f.env, group); await joinChannel(f.env, group, member.account);
      group = (await getChannel(f.env, group.id))!;
      const first = await deliver(f.env, group, [owner.account, member.account], { title: "Synthetic group repeat", id: "group-repeat", repeat: "5" });
      assert.equal(first.delivered, 2); assert.ok(first.repeat);
      const stored = await f.kv.get<{ originScope: string; nextAt: number }>(`repeat:${group.id}:group-repeat`, "json"); assert.ok(stored);
      assert.equal(stored.originScope, "group"); assert.equal("senderId" in stored, false);
      if (change === "owner_suspended") await f.security.suspendAccount(owner.account.id, true, "synthetic-operator", "repeat regression");
      else { group = (await getChannel(f.env, group.id))!; group.memberIds = []; await putChannel(f.env, group); }
      const result = await runReminders(f.env, stored.nextAt + 1);
      assert.equal(result.errors, 0);
      if (change === "owner_suspended") {
        assert.equal(result.sent, 0); assert.equal(result.stopped, 1);
        assert.equal(f.pushedTokens.length, 2); assert.equal(await f.kv.get(`repeat:${group.id}:group-repeat`), null);
      } else {
        assert.equal(result.sent, 1); assert.equal(result.stopped, 0);
        assert.deepEqual(f.pushedTokens.slice(2), [owner.account.devices[0]!.token], "the departed member is not reminded");
      }
    } finally { f.close(); }
  });
}

test("callback receipts keep their original personal scope after group promotion", async () => {
  const f = fixture(); let outbound = 0;
  f.env.OUTBOUND_FETCH = (async () => { outbound++; return new Response(null, { status: 200 }); }) as typeof fetch;
  try {
    const owner = await f.anonymous(); await f.verified(owner.account.id);
    const channel = (await getChannel(f.env, owner.account.channelIds[0]!))!, callback = "https://callbacks.example.com/events";
    await initReceipt(f.env, channel.id, "personal-receipt", callback, Date.now(), "personal");
    await promoteGroupChannel(f.env, channel);
    const context = { ...f.context(), actorId: owner.account.id }, env = { ...f.env, SECURITY_CONTEXT: context };
    assert.equal(await fireCallback(env, channel.id, callback, { event: "ack", channel_id: channel.id, id: "personal-receipt", at: Date.now() }), false);
    assert.equal(outbound, 0);
    await initReceipt(f.env, channel.id, "group-receipt", callback, Date.now(), "group");
    assert.equal(await fireCallback(env, channel.id, callback, { event: "ack", channel_id: channel.id, id: "group-receipt", at: Date.now() }), true);
    assert.equal(outbound, 1);
  } finally { f.close(); }
});

test("routed key and activity updates reject unverified or suspended group members but retain key deletion", async () => {
  const f = fixture();
  try {
    const owner = await f.anonymous(), member = await f.anonymous(); await f.verified(owner.account.id);
    const group = (await getChannel(f.env, owner.account.channelIds[0]!))!;
    group.group = true; group.memberIds = [member.account.id]; await putChannel(f.env, group);
    const route = (section: string, method = "PUT") => worker.fetch(new Request(`${origin}/account/${member.account.id}/${section}/${group.id}${section === "activities" ? "/synthetic-message" : ""}`, {
      method, headers: { authorization: `Bearer ${member.secret}`, "content-type": "application/json" }, ...(method === "PUT" ? { body: JSON.stringify({ wrapped: "synthetic", token: "a".repeat(64) }) } : {}),
    }), { ...f.env, SECURITY_CONTEXT: f.context() });
    for (const section of ["keys", "activities"]) assert.equal((await route(section)).status, 403);
    assert.equal((await route("keys", "DELETE")).status, 200);
    await f.verified(member.account.id, "13000000002"); await f.security.suspendAccount(member.account.id, true, "synthetic-operator", "routing regression");
    for (const section of ["keys", "activities"]) assert.equal((await route(section)).status, 403);
    assert.equal((await route("keys", "DELETE")).status, 200);
    assert.equal(f.pushedTokens.length, 0);
  } finally { f.close(); }
});

test("the retired member-send switch never promotes a channel, and clearing a legacy flag keeps group scope", async () => {
  const f = fixture();
  try {
    const owner = await f.anonymous(); await f.verified(owner.account.id);
    const patch = (body: object) => worker.fetch(new Request(`${origin}/account/${owner.account.id}/channels/${owner.account.channelIds[0]}`, {
      method: "PATCH", headers: { authorization: `Bearer ${owner.secret}`, "content-type": "application/json" }, body: JSON.stringify(body),
    }), { ...f.env, SECURITY_CONTEXT: f.context() });
    const personal = (await getChannel(f.env, owner.account.channelIds[0]!))!;
    const refused = await patch({ member_send: true, name: "Synthetic renamed" });
    assert.equal(refused.status, 403);
    assert.equal((await refused.json() as { data: { reason: string } }).data.reason, "group_messages_retired");
    const unchanged = (await getChannel(f.env, personal.id))!;
    assert.equal(unchanged.key, personal.key, "no group promotion or key rotation"); assert.notEqual(unchanged.scope, "group");
    assert.equal(unchanged.memberSend, undefined); assert.equal(unchanged.name, personal.name);
    // A record written before the retirement whose only group signal is memberSend.
    await f.kv.put(`chan:${personal.id}`, JSON.stringify({ ...unchanged, memberSend: true, group: undefined, scope: undefined }));
    const view = async () => ((await (await worker.fetch(new Request(`${origin}/account/${owner.account.id}`, { headers: { authorization: `Bearer ${owner.secret}` } }), { ...f.env, SECURITY_CONTEXT: f.context() })).json()) as { data: { channels: Record<string, unknown>[] } }).data.channels.find(c => c.id === personal.id)!;
    assert.equal("member_send" in await view(), false);
    assert.equal((await patch({ member_send: false })).status, 200);
    const cleared = (await getChannel(f.env, personal.id))!;
    assert.equal(cleared.memberSend, undefined); assert.equal(cleared.scope, "group", "legacy memberSend still classifies the record as a group");
    assert.equal(f.pushedTokens.length, 0);
  } finally { f.close(); }
});

test("routed identity binding returns the current iOS snake_case contract", async () => {
  const f = fixture();
  try {
    const { account, secret } = await f.anonymous(), proof = await f.proof(account.id);
    const response = await worker.fetch(new Request(`${origin}/account/${account.id}/identity`, { method: "POST", headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" }, body: JSON.stringify({ identity_token: proof }) }), { ...f.env, SECURITY_CONTEXT: f.context() });
    assert.equal(response.status, 200);
    const data = (await response.json() as { data: Record<string, unknown> }).data;
    assert.equal(data.verified, true); assert.equal(data.suspended, false); assert.equal(data.method, "mobile_phone");
    assert.equal(typeof data.verified_at, "number"); assert.equal(data.phone_suffix, "0001"); assert.equal(data.policy_version, POLICY_VERSION);
    for (const camel of ["verifiedAt", "phoneSuffix", "policyVersion"]) assert.equal(camel in data, false);
  } finally { f.close(); }
});
