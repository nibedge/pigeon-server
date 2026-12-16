import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { SqliteKV } from "../kv-sqlite";
import { createAccount, getChannel, joinChannel, putAccount, putChannel } from "../../../src/db";
import { SecurityService } from "../security-service";
import worker from "../../../src/index";
import type { Env, RateLimiter } from "../../../src/types";

// Groups only receive messages from their push URL and send tokens. These checks replace the old member-message tests.
const key = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const origin = "https://retired.example";
const RETIRED = "群组只接收推送，不能在群里发消息。";
const originalFetch = globalThis.fetch;
test.before(() => { globalThis.fetch = async () => { throw new Error("Unexpected network in retired group message tests"); }; });
test.after(() => { globalThis.fetch = originalFetch; });

async function fixture() {
  const kv = new SqliteKV(":memory:");
  const namespace = kv.asNamespace();
  let storageCalls = 0, limiterCalls = 0;
  // Counts every storage and rate-limit call so the tombstone can prove it spends neither.
  const counted = new Proxy(namespace, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? (...args: unknown[]) => { storageCalls++; return value.apply(target, args); } : value;
    },
  });
  const limiter: RateLimiter = { limit: async () => { limiterCalls++; return { success: true }; } };
  const payloads: Record<string, unknown>[] = [];
  const env: Env = {
    PIGEON_KV: counted, APNS_KEY_P8: key, APNS_KEY_ID: "RETIRED001", APNS_TEAM_ID: "TESTTEAM12", APNS_TOPIC: "test.retired",
    RL_ACCOUNT: limiter, RL_PUSH: limiter, RL_IP: limiter, RL_TOKEN: limiter,
    APNS_FETCH: (async (_input: RequestInfo | URL, init?: RequestInit) => {
      payloads.push(JSON.parse(String(init?.body)));
      return new Response(null, { status: 200 });
    }) as typeof fetch,
  };
  let sequence = 0;
  const account = (name: string) => createAccount(env, { token: (++sequence).toString(16).padStart(64, "0"), env: "sandbox", name, addedAt: Date.now() });
  const owner = await account("Synthetic owner"), member = await account("Synthetic member");
  owner.account.name = "Synthetic owner"; member.account.name = "Synthetic member";
  await putAccount(env, owner.account); await putAccount(env, member.account);
  const channel = (await getChannel(env, owner.account.channelIds[0]!))!;
  channel.group = true; await putChannel(env, channel);
  await joinChannel(env, channel, member.account);
  const call = (method: string, path: string, secret?: string, body?: unknown) => worker.fetch(new Request(origin + path, {
    method,
    headers: { ...(secret ? { authorization: `Bearer ${secret}` } : {}), ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }), env);
  return {
    kv, env, payloads, owner, member, channel, call,
    get storageCalls() { return storageCalls; }, get limiterCalls() { return limiterCalls; },
    close() { kv.close(); },
  };
}

async function expectRetired(response: Response) {
  assert.equal(response.status, 403);
  const json = await response.json() as { code: number; message: string; data: { reason: string } };
  assert.equal(json.code, 403); assert.equal(json.message, RETIRED); assert.equal(json.data.reason, "group_messages_retired");
}

test("/info no longer advertises group replies on the Worker or the mainland runtime", async () => {
  const f = await fixture();
  const security = new SecurityService({ filename: ":memory:", encryptionKey: Buffer.alloc(32, 9), origin, registrationEnabled: false, groupsEnabled: false, audit: async () => {} });
  try {
    for (const mainland of [false, true]) {
      if (mainland) f.env.SECURITY = security;
      const response = await worker.fetch(new Request(`${origin}/info`), f.env);
      assert.equal(response.status, 200);
      const text = await response.text();
      const result = JSON.parse(text) as { data: Record<string, unknown> };
      assert.equal("features" in result.data, false); assert.equal(text.includes("group_replies"), false);
      assert.equal(result.data.topic, f.env.APNS_TOPIC); assert.equal(typeof result.data.version, "string");
    }
  } finally { security.close(); f.close(); }
});

test("every method on the retired group-message route is refused before auth, storage and rate limits", async () => {
  const f = await fixture();
  const security = new SecurityService({ filename: ":memory:", encryptionKey: Buffer.alloc(32, 7), origin, registrationEnabled: false, groupsEnabled: true, audit: async () => {} });
  try {
    for (const mainland of [false, true]) {
      if (mainland) f.env.SECURITY = security;
      const storage = f.storageCalls, limits = f.limiterCalls;
      for (const method of ["POST", "GET", "PUT", "PATCH", "DELETE"]) {
        const body = method === "GET" || method === "DELETE" ? undefined : { body: "Synthetic reply", reply_to: { message_id: "quoted", channel_id: f.channel.id } };
        for (const who of [f.member, f.owner]) await expectRetired(await f.call(method, `/account/${who.account.id}/channels/${f.channel.id}/messages`, who.secret, body));
        await expectRetired(await f.call(method, `/account/${f.member.account.id}/channels/${f.channel.id}/messages`, "wrong-secret", body));
        await expectRetired(await f.call(method, `/account/${f.member.account.id}/channels/${f.channel.id}/messages`, undefined, body));
        await expectRetired(await f.call(method, `/account/${"A".repeat(22)}/channels/${"B".repeat(22)}/messages`, "wrong-secret", body));
      }
      assert.equal(f.storageCalls, storage, "the tombstone reads and writes no storage");
      assert.equal(f.limiterCalls, limits, "the tombstone spends no rate limit");
    }
    assert.equal(f.payloads.length, 0);
    // Control: the counters do move for routes that still work, so the checks above are not vacuous.
    delete f.env.SECURITY;
    const storage = f.storageCalls, limits = f.limiterCalls;
    assert.equal((await f.call("GET", `/account/${f.owner.account.id}`, f.owner.secret)).status, 200);
    assert.ok(f.storageCalls > storage);
    assert.equal((await f.call("POST", `/${f.channel.key}`, undefined, { body: "Synthetic push from the push URL" })).status, 200);
    assert.ok(f.limiterCalls > limits); assert.equal(f.payloads.length, 2, "pushes from the push URL still reach owner and member");
  } finally { security.close(); f.close(); }
});

test("the retired member-send switch: true is refused before any write, false clears a legacy flag, and no view shows member_send", async () => {
  const f = await fixture();
  try {
    const legacy = (await getChannel(f.env, f.channel.id))!; legacy.memberSend = true; await putChannel(f.env, legacy);
    const stored = async () => (await f.kv.asNamespace().get(`chan:${f.channel.id}`, "json")) as Record<string, unknown>;
    const viewOf = async (who: typeof f.owner) => {
      const json = await (await f.call("GET", `/account/${who.account.id}`, who.secret)).json() as { data: { channels: Record<string, unknown>[] } };
      return json.data.channels.find(c => c.id === f.channel.id)!;
    };
    for (const who of [f.owner, f.member]) {
      const view = await viewOf(who);
      assert.equal(view.group, true); assert.equal("member_send" in view, false, "a legacy memberSend record is never shown as member_send");
    }

    const before = JSON.stringify(await stored());
    const path = `/account/${f.owner.account.id}/channels/${f.channel.id}`;
    await expectRetired(await f.call("PATCH", path, f.owner.secret, { member_send: true }));
    await expectRetired(await f.call("PATCH", path, f.owner.secret, { member_send: true, name: "Synthetic renamed" }));
    await expectRetired(await f.call("PATCH", `/account/${f.member.account.id}/channels/${f.channel.id}`, f.member.secret, { member_send: true }));
    assert.equal(JSON.stringify(await stored()), before, "a refused switch writes nothing");

    const ignored = await f.call("PATCH", path, f.owner.secret, { member_send: "yes" });
    assert.equal(ignored.status, 200, "a non-boolean value is ignored, as before");
    assert.equal((await stored()).memberSend, true);
    assert.equal("member_send" in await viewOf(f.owner), false);

    const off = await f.call("PATCH", path, f.owner.secret, { member_send: false });
    assert.equal(off.status, 200);
    const cleared = await stored();
    assert.equal("memberSend" in cleared, false); assert.equal(cleared.group, true);
    assert.equal((await f.call("PATCH", path, f.owner.secret, { member_send: false })).status, 200, "turning it off again stays a no-op");
    assert.equal(f.payloads.length, 0);
  } finally { f.close(); }
});
