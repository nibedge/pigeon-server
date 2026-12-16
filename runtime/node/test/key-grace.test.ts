import test from "node:test";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { SecurityService } from "../security-service";
import { POLICY_VERSION } from "../mainland-pages";
import { EntityLocks, SqliteKV } from "../kv-sqlite";
import { createAccount, getChannel, promoteGroupChannel, rotateChannelKey } from "../../../src/db";
import worker from "../../../src/index";
import type { Env } from "../../../src/types";
import type { SecurityContext } from "../../../src/security";

// 「旧地址再用 7 天」在大陆运行时上：这几天旧地址照常推、一天提醒一次；泄露了立即停用；
// 升级为群组当场停用并封死；「现在停用旧地址」提前结束；并发改通道不会把宽限写丢
const origin = "https://keygrace.example";
const consent = { privacy_version: POLICY_VERSION, accept_privacy: true, accept_apns: true };
const syntheticPrivateKey = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const originalFetch = globalThis.fetch;
test.before(() => { globalThis.fetch = async () => { throw new Error("Unexpected network request in key grace tests"); }; });
test.after(() => { globalThis.fetch = originalFetch; });

const sha256hex = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
const DAY = 86_400_000;

function fixture() {
  const now = Date.parse("2026-12-03T07:00:00Z");
  const security = new SecurityService({
    filename: ":memory:", encryptionKey: randomBytes(32), origin,
    registrationEnabled: true, identityVerificationEnabled: true, groupsEnabled: true,
    clock: () => now, audit: async () => {},
    sms: {
      send: async () => ({ reference: "synthetic-send" }),
      check: async () => ({ passed: true, reference: "synthetic-check" }),
    },
  });
  const kv = new SqliteKV(":memory:"), locks = new EntityLocks();
  const payloads: { aps?: { alert?: { title?: string; body?: string } } }[] = [];
  const env: Env = {
    PIGEON_KV: kv.asNamespace(), SECURITY: security, DEPLOYMENT_REGION: "mainland",
    WITH_MUTATION_LOCK: (key, work) => locks.run(key, work),
    APNS_KEY_P8: syntheticPrivateKey, APNS_KEY_ID: "TESTKEY123", APNS_TEAM_ID: "TESTTEAM12", APNS_TOPIC: "test.keygrace",
    APNS_FETCH: (async (_input: RequestInfo | URL, init?: RequestInit) => {
      payloads.push(JSON.parse(String(init?.body)));
      return new Response(null, { status: 200 });
    }) as typeof fetch,
  };
  const context = (): SecurityContext => ({ requestId: randomUUID(), startedAt: now, sourceIp: "192.0.2.47", sourcePort: 47002, sourceProvenance: "socket", destination: origin, method: "POST", route: "/account/:id" });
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
    const result = await createAccount(env, { token: randomBytes(32).toString("hex"), env: "sandbox", name: "Synthetic owner", addedAt: Date.now() });
    await security.createAnonymousAccount(result.account.id, context());
    await verified(result.account.id, phone);
    return { id: result.account.id, secret: result.secret, cid: result.account.channelIds[0]! };
  }
  const call = (method: string, path: string, secret: string, body?: object) => worker.fetch(new Request(origin + path, {
    method,
    headers: { authorization: `Bearer ${secret}`, ...(body ? { "content-type": "application/json" } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  }), { ...env, SECURITY_CONTEXT: context() });
  const push = (key: string) => worker.fetch(new Request(`${origin}/?title=Synthetic&body=grace`, { headers: { authorization: `Bearer ${key}`, "user-agent": "synthetic-cron/1.0" } }), env);
  const rotate = async (a: { id: string; cid: string; secret: string }, body?: object) =>
    (await (await call("POST", `/account/${a.id}/channels/${a.cid}/key`, a.secret, body)).json()) as { data: { key: string; grace_until?: number; grace_refused?: string } };
  const record = async (key: string) => kv.asNamespace().get<{ graceUntil?: number; until: number; sealed?: boolean; reason?: string }>(`oldkey:${sha256hex(key)}`, "json");
  const notices = () => payloads.filter(p => p.aps?.alert?.title === "旧地址还在用");
  const rejectedNotices = () => payloads.filter(p => p.aps?.alert?.title === "旧地址还有人在用");
  return { env, kv, owner, call, push, rotate, record, notices, rejectedNotices, close() { security.close(); kv.close(); } };
}

test("the old key keeps pushing for the grace days, warns the sender and reminds the owner once a day", async () => {
  const f = fixture();
  try {
    const a = await f.owner("13000000021");
    const old = (await getChannel(f.env, a.cid))!.key;
    const rotated = await f.rotate(a, { grace_days: 7 });
    assert.ok(rotated.data.key && rotated.data.key !== old);
    assert.ok(Math.abs(rotated.data.grace_until! - (Date.now() + 7 * DAY)) < 60_000);
    assert.equal((await getChannel(f.env, a.cid))!.keyGrace?.key, old);
    assert.equal((await f.record(old))?.graceUntil, rotated.data.grace_until);

    const first = await f.push(old);
    assert.equal(first.status, 200);
    const warnings = ((await first.json()) as { data: { warnings?: string[] } }).data.warnings ?? [];
    assert.ok(warnings.some(w => w.includes("换下来的旧推送地址")), JSON.stringify(warnings));
    assert.equal((await f.push(old)).status, 200);
    assert.equal((await f.push(rotated.data.key)).status, 200);
    assert.equal(f.notices().length, 1, "one reminder a day, however many pushes");
    assert.match(f.notices()[0]!.aps!.alert!.body!, /7 天后停用/);

    const status = await f.call("GET", `/account/${a.id}/channels/${a.cid}/key-status`, a.secret);
    const data = ((await status.json()) as { data: { grace_days: number; retired: { grace_until?: number }[] } }).data;
    assert.equal(data.grace_days, 7);
    assert.equal(data.retired[0]?.grace_until, rotated.data.grace_until);

    const ended = await f.call("DELETE", `/account/${a.id}/channels/${a.cid}/key-grace`, a.secret);
    assert.equal(ended.status, 200);
    assert.equal(((await ended.json()) as { data: { ended: boolean } }).data.ended, true);
    assert.equal((await f.push(old)).status, 410);
    // 宽限里刚提醒过：停用之后第一条被拒的照样马上提醒（两种提醒分开记），之后照旧一天一次
    assert.equal(f.rejectedNotices().length, 1, "the first rejected push after the stop reminds the owner at once");
    assert.equal((await f.push(old)).status, 410);
    assert.equal(f.rejectedNotices().length, 1);
    assert.equal((await getChannel(f.env, a.cid))!.keyGrace, undefined);
    assert.equal(await f.kv.asNamespace().get(`ch:${old}`), null);
    const again = await f.call("DELETE", `/account/${a.id}/channels/${a.cid}/key-grace`, a.secret);
    assert.equal(((await again.json()) as { data: { ended: boolean } }).data.ended, false);
  } finally { f.close(); }
});

test("a leaked address and an old app without a body both stop the old key at once", async () => {
  const f = fixture();
  try {
    const a = await f.owner("13000000022");
    const first = (await getChannel(f.env, a.cid))!.key;
    const leaked = await f.rotate(a, { grace_days: 7, leaked: true });
    assert.equal(leaked.data.grace_refused, "leaked");
    assert.equal(leaked.data.grace_until, undefined);
    assert.equal((await f.push(first)).status, 410);
    const second = leaked.data.key;
    const plain = await f.rotate(a);
    assert.deepEqual(Object.keys(plain.data), ["key"]);
    assert.equal((await f.push(second)).status, 410);
  } finally { f.close(); }
});

test("group promotion during the grace stops the old key at once and it can never be restored", async () => {
  const f = fixture();
  try {
    const a = await f.owner("13000000023");
    const old = (await getChannel(f.env, a.cid))!.key;
    await f.rotate(a, { grace_days: 7 });
    assert.equal((await f.push(old)).status, 200);
    await promoteGroupChannel(f.env, (await getChannel(f.env, a.cid))!);
    const group = (await getChannel(f.env, a.cid))!;
    assert.equal(group.keyGrace, undefined);
    assert.equal(await f.kv.asNamespace().get(`ch:${old}`), null);
    // 升级时清令牌会连换下地址的清单和墓碑一起删（同 key-restore.test.ts 里升级前换下的地址）：旧地址查不到了，
    // 回 404；墓碑若还在，必须是封死的
    const stopped = await f.push(old);
    assert.ok(stopped.status === 404 || stopped.status === 410, `the grace key must stop at the upgrade (got ${stopped.status})`);
    const sealed = await f.record(old);
    assert.ok(sealed === null || sealed.sealed === true, JSON.stringify(sealed));
    const refused = await f.call("POST", `/account/${a.id}/channels/${a.cid}/key-restore`, a.secret, { key: old });
    assert.ok(refused.status === 403 || refused.status === 400, `sealed grace key must stay retired (got ${refused.status})`);
    // 群组换地址：不给宽限
    const asGroup = await f.rotate(a, { grace_days: 7 });
    assert.equal(asGroup.data.grace_refused, "group");
    assert.equal((await f.push(group.key)).status, 410);
  } finally { f.close(); }
});

test("a channel edit after the rotation keeps the grace (record rebase keeps the field)", async () => {
  const f = fixture();
  try {
    const a = await f.owner("13000000024");
    const old = (await getChannel(f.env, a.cid))!.key;
    const rotated = await f.rotate(a, { grace_days: 3 });
    assert.ok(Math.abs(rotated.data.grace_until! - (Date.now() + 3 * DAY)) < 60_000);
    const renamed = await f.call("PATCH", `/account/${a.id}/channels/${a.cid}`, a.secret, { name: "Synthetic renamed" });
    assert.equal(renamed.status, 200);
    const channel = (await getChannel(f.env, a.cid))!;
    assert.equal(channel.name, "Synthetic renamed");
    assert.equal(channel.keyGrace?.key, old);
    assert.equal((await f.push(old)).status, 200);
    // 宽限里撤销更换：旧地址回来、宽限清掉，刚换出的新地址停用
    const undo = await f.call("POST", `/account/${a.id}/channels/${a.cid}/key-restore`, a.secret, { key: old });
    assert.equal(undo.status, 200);
    assert.equal((await getChannel(f.env, a.cid))!.key, old);
    assert.equal((await getChannel(f.env, a.cid))!.keyGrace, undefined);
    assert.equal((await f.push(rotated.data.key)).status, 410);
  } finally { f.close(); }
});

test("two devices changing the address at once: the tombstone and the grace land on the key actually replaced", async () => {
  const f = fixture();
  try {
    const a = await f.owner("13000000025");
    // 一台设备先读到 K0，另一台抢先把 K0 换成 K1；先读的那台再换（要宽限）：加锁后重读，换下的是 K1
    const stale = (await getChannel(f.env, a.cid))!;
    const k0 = stale.key;
    const k1 = (await f.rotate(a)).data.key;
    const out = await rotateChannelKey(f.env, stale, undefined, Date.now() + 7 * DAY);
    assert.equal(out.replaced, k1, "the key replaced under the lock is the one the other device just put in");
    assert.equal(stale.keyGrace?.key, k1);
    assert.notEqual(out.key, k1);
    assert.notEqual(out.key, k0);

    // 经由入口同时换两次：每个换下的地址都立了墓碑（不会有一个换下了却回 404、不能恢复），宽限只在真正换下的那个上
    const b = await f.owner("13000000026");
    const b0 = (await getChannel(f.env, b.cid))!.key;
    const [plain, kept] = await Promise.all([f.rotate(b), f.rotate(b, { grace_days: 7 })]);
    const final = (await getChannel(f.env, b.cid))!;
    const issued = [plain.data.key, kept.data.key];
    assert.ok(issued.includes(final.key));
    const middle = issued.find(k => k !== final.key)!;
    for (const replaced of [b0, middle]) assert.ok(await f.record(replaced), `replaced key ${replaced === b0 ? "K0" : "K1"} has a tombstone`);
    if (final.keyGrace) {
      assert.equal(final.key, kept.data.key, "a grace exists only when the grace request ran last");
      assert.equal((await f.record(final.keyGrace.key))?.graceUntil, final.keyGrace.until);
      assert.equal((await f.push(final.keyGrace.key)).status, 200);
    }
  } finally { f.close(); }
});
