import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { SecurityService } from "../security-service";
import { POLICY_VERSION } from "../mainland-pages";
import { EntityLocks, SqliteKV } from "../kv-sqlite";
import { createAccount, createWatch } from "../../../src/db";
import { parseWatchInput, recordHeartbeat, recordHeartbeatStart, runScheduled } from "../../../src/watch";
import type { Env } from "../../../src/types";
import type { SecurityContext } from "../../../src/security";

// 服务端自己写的话在大陆运行时上同样带本地化的键（见 src/servertext.ts）：心跳的标题、正文是键加参数，
// 时长另在 loc_dur 里记秒数，App 按自己选的语言显示；body 照旧是中文全文（旧版 App 兜底）
const origin = "https://servertext.example";
const consent = { privacy_version: POLICY_VERSION, accept_privacy: true, accept_apns: true };
const syntheticPrivateKey = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const originalFetch = globalThis.fetch;
test.before(() => { globalThis.fetch = async () => { throw new Error("Unexpected network request in server text tests"); }; });
test.after(() => { globalThis.fetch = originalFetch; });

type Alert = { title?: string; body?: string; "title-loc-key"?: string; "title-loc-args"?: string[]; "loc-key"?: string; "loc-args"?: string[] };
type Payload = { aps?: { alert?: Alert }; loc_dur?: (number | null)[] };

/** 键里的 %@ 依次换成参数：和推出去的 body 一字不差，旧版 App 显示的就是它 */
const fill = (key: string, args: string[] = []) => { let i = 0; return key.replace(/%@/g, () => args[i++] ?? ""); };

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
  const payloads: Payload[] = [];
  const env: Env = {
    PIGEON_KV: kv.asNamespace(), SECURITY: security, DEPLOYMENT_REGION: "mainland",
    WITH_MUTATION_LOCK: (key, work) => locks.run(key, work),
    APNS_KEY_P8: syntheticPrivateKey, APNS_KEY_ID: "TESTKEY123", APNS_TEAM_ID: "TESTTEAM12", APNS_TOPIC: "test.servertext",
    APNS_FETCH: (async (_input: RequestInfo | URL, init?: RequestInit) => {
      payloads.push(JSON.parse(String(init?.body)));
      return new Response(null, { status: 200 });
    }) as typeof fetch,
  };
  const context = (): SecurityContext => ({ requestId: randomUUID(), startedAt: now, sourceIp: "192.0.2.48", sourcePort: 47003, sourceProvenance: "socket", destination: origin, method: "POST", route: "/account/:id" });
  const post = (path: string, body: object) => new Request(origin + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const scoped = (id: string, operation: string | undefined, body: object) => security.handleIdentityRequest(post(`/account/${id}/identity${operation ? `/${operation}` : ""}`, body), id, operation, context());
  async function owner(phone: string) {
    const result = await createAccount(env, { token: randomBytes(32).toString("hex"), env: "sandbox", name: "Synthetic owner", addedAt: Date.now() });
    await security.createAnonymousAccount(result.account.id, context());
    const started = await scoped(result.account.id, "sms", { ...consent, phone }); assert.equal(started.status, 200);
    const challenge = (await started.json() as { data: { challenge_id: string } }).data.challenge_id;
    const checked = await scoped(result.account.id, "verify", { challenge_id: challenge, code: "123456" }); assert.equal(checked.status, 200);
    const token = (await checked.json() as { data: { identity_token: string } }).data.identity_token;
    assert.equal((await scoped(result.account.id, undefined, { identity_token: token })).status, 200);
    return { id: result.account.id, cid: result.account.channelIds[0]! };
  }
  return { env, owner, payloads, close() { security.close(); kv.close(); } };
}

test("heartbeat alerts carry localization keys, plain arguments and durations in seconds", async () => {
  const f = fixture();
  try {
    const a = await f.owner("13000000031");
    const input = parseWatchInput({ kind: "heartbeat", channelId: a.cid, intervalMinutes: 60, name: "Nightly backup" });
    assert.ok(typeof input === "object", String(input));
    const hb = await createWatch(f.env, a.id, input);
    const t0 = Date.now();
    assert.ok((await recordHeartbeat(f.env, hb.id, { failed: false }, t0)).ok);

    await recordHeartbeatStart(f.env, hb.id, t0 + 10 * 60_000);
    await recordHeartbeat(f.env, hb.id, { failed: true, code: 2 }, t0 + 10 * 60_000 + 95_000);
    const failed = f.payloads.at(-1)!;
    const alert = failed.aps!.alert!;
    assert.equal(alert["title-loc-key"], "🔴「%@」报告失败");
    assert.deepEqual(alert["title-loc-args"], ["Nightly backup"]);
    assert.equal(alert["loc-key"], "退出码 %@\n这次用时 %@。");
    assert.deepEqual(alert["loc-args"], ["2", "1 分 35 秒"]);
    assert.deepEqual(failed.loc_dur, [null, 95]);
    assert.equal(alert.body, fill(alert["loc-key"]!, alert["loc-args"]));
    assert.equal(alert.title, fill(alert["title-loc-key"]!, alert["title-loc-args"]));

    assert.ok((await recordHeartbeat(f.env, hb.id, { failed: false }, t0 + 20 * 60_000)).ok);
    const back = f.payloads.at(-1)!;
    assert.equal(back.aps!.alert!["loc-key"], "又收到正常上报了。");
    assert.equal(back.loc_dur, undefined);

    await runScheduled(f.env, t0 + 20 * 60_000 + 70 * 60_000);
    const down = f.payloads.at(-1)!;
    assert.equal(down.aps!.alert!["title-loc-key"], "🔴「%@」没有按时上报");
    assert.equal(down.aps!.alert!["loc-key"], "上次上报在 %@前，预期每 %@一次。");
    assert.deepEqual(down.aps!.alert!["loc-args"], ["1 小时 10 分钟", "1 小时"]);
    assert.deepEqual(down.loc_dur, [4200, 3600]);
    assert.equal(down.aps!.alert!.body, "上次上报在 1 小时 10 分钟前，预期每 1 小时一次。");
  } finally { f.close(); }
});
