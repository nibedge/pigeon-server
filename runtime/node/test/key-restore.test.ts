import test from "node:test";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { SecurityService } from "../security-service";
import { POLICY_VERSION } from "../mainland-pages";
import { EntityLocks, SqliteKV } from "../kv-sqlite";
import { createAccount, getChannel, promoteGroupChannel } from "../../../src/db";
import worker from "../../../src/index";
import type { Env } from "../../../src/types";
import type { SecurityContext, SecurityEvent } from "../../../src/security";

// 撤销更换、恢复旧地址在大陆运行时上：升级为群组会换地址，换下的个人地址和升级前换下的都不能再恢复；
// …/key 后面多一段一律 404，不会被当成再换一次地址
const origin = "https://keyrestore.example";
const consent = { privacy_version: POLICY_VERSION, accept_privacy: true, accept_apns: true };
const syntheticPrivateKey = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const originalFetch = globalThis.fetch;
test.before(() => { globalThis.fetch = async () => { throw new Error("Unexpected network request in key restore tests"); }; });
test.after(() => { globalThis.fetch = originalFetch; });

const sha256hex = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

function fixture() {
  const now = Date.parse("2026-12-02T07:00:00Z");
  const events: SecurityEvent[] = [];
  const security = new SecurityService({
    filename: ":memory:", encryptionKey: randomBytes(32), origin,
    registrationEnabled: true, identityVerificationEnabled: true, groupsEnabled: true,
    clock: () => now, audit: async event => { events.push(structuredClone(event)); },
    sms: {
      send: async () => ({ reference: "synthetic-send" }),
      check: async () => ({ passed: true, reference: "synthetic-check" }),
    },
  });
  const kv = new SqliteKV(":memory:"), locks = new EntityLocks();
  const env: Env = {
    PIGEON_KV: kv.asNamespace(), SECURITY: security, DEPLOYMENT_REGION: "mainland",
    WITH_MUTATION_LOCK: (key, work) => locks.run(key, work),
    APNS_KEY_P8: syntheticPrivateKey, APNS_KEY_ID: "TESTKEY123", APNS_TEAM_ID: "TESTTEAM12", APNS_TOPIC: "test.keyrestore",
    APNS_FETCH: (async () => new Response(null, { status: 200 })) as typeof fetch,
  };
  const context = (): SecurityContext => ({ requestId: randomUUID(), startedAt: now, sourceIp: "192.0.2.46", sourcePort: 47001, sourceProvenance: "socket", destination: origin, method: "POST", route: "/account/:id" });
  const post = (path: string, body: object) => new Request(origin + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const scoped = (id: string, operation: string | undefined, body: object) => security.handleIdentityRequest(post(`/account/${id}/identity${operation ? `/${operation}` : ""}`, body), id, operation, context());
  async function verified(id: string, phone: string) {
    const started = await scoped(id, "sms", { ...consent, phone }); assert.equal(started.status, 200);
    const challenge = (await started.json() as { data: { challenge_id: string } }).data.challenge_id;
    const checked = await scoped(id, "verify", { challenge_id: challenge, code: "123456" }); assert.equal(checked.status, 200);
    const token = (await checked.json() as { data: { identity_token: string } }).data.identity_token;
    assert.equal((await scoped(id, undefined, { identity_token: token })).status, 200);
  }
  async function owner(phone: string) {
    const result = await createAccount(env, { token: randomBytes(32).toString("hex"), env: "sandbox", name: "Synthetic owner", addedAt: now });
    await security.createAnonymousAccount(result.account.id, context());
    await verified(result.account.id, phone);
    return { id: result.account.id, secret: result.secret, cid: result.account.channelIds[0]! };
  }
  const call = (method: string, path: string, secret: string, body?: object) => worker.fetch(new Request(origin + path, {
    method,
    headers: { authorization: `Bearer ${secret}`, ...(body ? { "content-type": "application/json" } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  }), { ...env, SECURITY_CONTEXT: context() });
  const record = async (key: string) => kv.asNamespace().get<{ reason?: string; sealed?: boolean; group?: boolean }>(`oldkey:${sha256hex(key)}`, "json");
  return { env, events, owner, call, record, close() { security.close(); kv.close(); } };
}

test("an unknown segment after …/key is a 404 and never rotates the address", async () => {
  const f = fixture();
  try {
    const a = await f.owner("13000000011");
    const before = (await getChannel(f.env, a.cid))!.key;
    const response = await f.call("POST", `/account/${a.id}/channels/${a.cid}/key/restore`, a.secret, { key: before });
    assert.equal(response.status, 404);
    assert.equal((await getChannel(f.env, a.cid))!.key, before);
  } finally { f.close(); }
});

test("undo restores the old key and retires the new one on the mainland runtime", async () => {
  const f = fixture();
  try {
    const a = await f.owner("13000000012");
    const old = (await getChannel(f.env, a.cid))!.key;
    const rotated = await f.call("POST", `/account/${a.id}/channels/${a.cid}/key`, a.secret);
    const fresh = (await rotated.json() as { data: { key: string } }).data.key;
    const restored = await f.call("POST", `/account/${a.id}/channels/${a.cid}/key-restore`, a.secret, { key: old });
    assert.equal(restored.status, 200);
    assert.equal((await getChannel(f.env, a.cid))!.key, old);
    assert.equal((await f.record(fresh))?.reason, "restore");
    assert.equal(await f.record(old), null);
    assert.ok(f.events.some(e => e.action === "channel.key_restore" && e.outcome === "completed"));
  } finally { f.close(); }
});

test("group promotion seals the personal key it replaces and every key retired before it", async () => {
  const f = fixture();
  try {
    const a = await f.owner("13000000013");
    const first = (await getChannel(f.env, a.cid))!.key;
    await f.call("POST", `/account/${a.id}/channels/${a.cid}/key`, a.secret);
    const personal = (await getChannel(f.env, a.cid))!;
    const atUpgrade = personal.key;
    await promoteGroupChannel(f.env, personal);
    const group = (await getChannel(f.env, a.cid))!;
    assert.notEqual(group.key, atUpgrade, "promotion rotates the address");
    assert.equal(typeof group.groupAt, "number");
    const sealed = await f.record(atUpgrade);
    assert.equal(sealed?.reason, "group"); assert.equal(sealed?.sealed, true);
    for (const key of [atUpgrade, first]) {
      const refused = await f.call("POST", `/account/${a.id}/channels/${a.cid}/key-restore`, a.secret, { key });
      assert.ok(refused.status === 403 || refused.status === 400, `pre-upgrade key must stay retired (got ${refused.status})`);
      assert.equal((await getChannel(f.env, a.cid))!.key, group.key);
    }
    assert.ok(f.events.some(e => e.action === "channel.key_restore" && e.outcome === "denied"));
    // 升级之后作为群换下的，可以恢复
    await f.call("POST", `/account/${a.id}/channels/${a.cid}/key`, a.secret);
    assert.equal((await f.record(group.key))?.group, true);
    const ok = await f.call("POST", `/account/${a.id}/channels/${a.cid}/key-restore`, a.secret, { key: group.key });
    assert.equal(ok.status, 200);
    assert.equal((await getChannel(f.env, a.cid))!.key, group.key);
  } finally { f.close(); }
});
