import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { SecurityService } from "../security-service";
import { AliyunSmsVerification, type SmsVerificationProvider } from "../sms-provider";
import { SqliteKV } from "../kv-sqlite";
import { POLICY_VERSION } from "../mainland-pages";
import { createAccount, getChannel, recipientsOf } from "../../../src/db";
import { handleCreateAccount, handleDeleteAccount, handleReport, requireAuth } from "../../../src/routes/account";
import worker from "../../../src/index";
import type { Account, Env, Report } from "../../../src/types";
import type { SecurityContext, SecurityEvent } from "../../../src/security";

// Every external dependency is injected. An unexpected fallback must never send a real request.
const originalFetch = globalThis.fetch;
test.before(() => { globalThis.fetch = async () => { throw new Error("Unmocked network access is forbidden in security regressions"); }; });
test.after(() => { globalThis.fetch = originalFetch; });
const testPrivateKey = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const consent = { privacy_version: POLICY_VERSION, accept_privacy: true, accept_apns: true };
const origin = "https://pigeon.fhr.cool";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

function fixture(options: { sms?: SmsVerificationProvider; audit?: (event: SecurityEvent) => Promise<void> } = {}) {
  let now = Date.parse("2026-11-20T00:00:00Z");
  const events: SecurityEvent[] = [];
  const pushes: Record<string, unknown>[] = [];
  const sms = options.sms ?? {
    async send(_phone: string, id: string) { return { reference: `test-send-${id}` }; },
    async check(_phone: string, id: string, _code: string) { return { passed: true, reference: `test-check-${id}` }; },
  };
  const security = new SecurityService({
    filename: ":memory:", encryptionKey: randomBytes(32), origin,
    registrationEnabled: true, identityVerificationEnabled: true, groupsEnabled: true, sms, clock: () => now,
    audit: async event => { events.push(structuredClone(event)); await options.audit?.(event); },
  });
  const kv = new SqliteKV(":memory:");
  const env: Env = {
    PIGEON_KV: kv.asNamespace(), SECURITY: security, DEPLOYMENT_REGION: "mainland", PUBLIC_ORIGIN: origin,
    APNS_KEY_P8: testPrivateKey, APNS_KEY_ID: "TESTKEY123", APNS_TEAM_ID: "TESTTEAM12", APNS_TOPIC: "im.nfo.pigeon",
    APNS_FETCH: (async (_input: unknown, init?: RequestInit) => {
      const body = init?.body;
      assert.ok(typeof body === "string", "APNs capture must observe the actual JSON payload");
      pushes.push(JSON.parse(body));
      return new Response(null, { status: 200, headers: { "apns-id": randomUUID() } });
    }) as typeof fetch,
    OUTBOUND_FETCH: (async () => { throw new Error("No outbound callback is expected in this test"); }) as typeof fetch,
  };
  const context = (route: string): SecurityContext => ({ requestId: randomUUID(), startedAt: now, sourceIp: "192.0.2.10", sourcePort: 45678, sourceProvenance: "socket", destination: origin, method: "POST", route });
  async function post(path: string, body: object): Promise<Response> {
    const response = await security.handleRequest(new Request(origin + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }), context(path));
    assert.ok(response, "identity route must be handled");
    return response;
  }
  async function send(phone: string): Promise<string> {
    const response = await post("/identity/sms", { ...consent, phone });
    assert.equal(response.status, 200);
    const result = await response.json() as { data: { challenge_id: string } };
    assert.equal(typeof result.data.challenge_id, "string");
    return result.data.challenge_id;
  }
  async function proof(phone: string): Promise<string> {
    const challenge = await send(phone);
    const response = await post("/identity/verify", { challenge_id: challenge, code: "123456" });
    assert.equal(response.status, 200);
    const result = await response.json() as { data: { registration_token: string } };
    return result.data.registration_token;
  }
  async function bind(accountId: string, phone: string): Promise<void> {
    const registration = await security.registration({ ...consent, registration_token: await proof(phone) });
    assert.equal(typeof registration, "string");
    await security.bindIdentity(accountId, registration as string);
  }
  async function account(phone: string): Promise<{ account: Account; secret: string }> {
    const result = await createAccount(env, { token: randomBytes(32).toString("hex"), env: "sandbox", name: "Synthetic test device", addedAt: now });
    await bind(result.account.id, phone);
    return result;
  }
  return { security, kv, env, events, pushes, post, send, proof, bind, account, advance(ms: number) { now += ms; }, close() { security.close(); kv.close(); } };
}

function accountRequest(id: string, secret: string, method: string, suffix = "", body?: object): Request {
  return new Request(`${origin}/account/${id}${suffix}`, { method, headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
}

test("concurrent first reports retain one decryptable case and no orphan history", { timeout: 5000 }, async () => {
  const gate = deferred<void>(); let starts = 0;
  const f = fixture({ audit: async event => {
    if (event.action === "report.received" && event.outcome === "started") {
      if (++starts === 2) gate.resolve();
      await gate.promise;
    }
  } });
  try {
    const report: Report = { channelId: "test_channel", channelName: "Synthetic private group", ownerId: "test_owner", reporterId: "test_reporter", messageId: "test_message", reason: "other", detail: "Synthetic private detail", excerpt: "Synthetic private excerpt", at: Date.now() };
    await Promise.all([f.security.storeReport(report), f.security.storeReport(report)]);
    const cases = await f.security.reportsFor(report.reporterId) as { id: string }[];
    assert.equal(cases.length, 1);
    const view = await f.security.readCase(cases[0]!.id, "test-operator", "regression test") as { report: Report; history: unknown[] };
    assert.deepEqual(view.report, report);
    assert.equal(view.history.length, 2, "both submissions remain attributable to the canonical case");
    const orphan = f.security.db.prepare("SELECT count(*) AS n FROM case_history WHERE case_id NOT IN (SELECT id FROM cases)").get() as { n: number };
    assert.equal(orphan.n, 0);
    const payload = f.security.db.prepare("SELECT payload FROM cases").get() as { payload: string };
    assert.equal(payload.payload.includes(report.excerpt!), false);
  } finally { f.close(); }
});

test("failed business deletion can retry only its own DELETE and stops receiving immediately", { timeout: 5000 }, async () => {
  const f = fixture();
  try {
    const { account, secret } = await f.account("13000000001");
    const channel = await getChannel(f.env, account.channelIds[0]!); assert.ok(channel);
    const originalList = f.kv.list.bind(f.kv); let injected = false;
    f.kv.list = (async (...args: Parameters<SqliteKV["list"]>) => {
      if (!injected) { injected = true; throw new Error("Injected business cleanup failure"); }
      return originalList(...args);
    }) as typeof f.kv.list;
    await assert.rejects(handleDeleteAccount(accountRequest(account.id, secret, "DELETE"), f.env, account.id), /Injected business cleanup failure/);
    assert.ok(await f.kv.get(`acct:${account.id}`), "failure must leave the account so retry is a meaningful test");
    const status = await f.security.identityStatus(account.id);
    assert.equal(status.verified, false); assert.equal(status.deleting, true);
    assert.deepEqual(await recipientsOf(f.env, channel), [], "stale business membership must not retain a deleted recipient");
    for (const [method, suffix] of [["GET", ""], ["PATCH", ""], ["POST", "/channels"], ["DELETE", `/channels/${channel.id}`]]) {
      const result = await requireAuth(accountRequest(account.id, secret, method!, suffix!), f.env, account.id);
      assert.ok(result instanceof Response); assert.equal(result.status, 403, `${method} ${suffix} must remain blocked`);
    }
    const wrong = await handleDeleteAccount(accountRequest(account.id, "wrong-secret", "DELETE"), f.env, account.id);
    assert.equal(wrong.status, 401);
    const retry = await handleDeleteAccount(accountRequest(account.id, secret, "DELETE"), f.env, account.id);
    assert.equal(retry.status, 200);
    assert.equal(await f.kv.get(`acct:${account.id}`), null);
    assert.equal(await f.kv.get(`chan:${channel.id}`), null);
    assert.equal(f.security.deletionLedger().filter(entry => entry.account_id === account.id).length, 1);
  } finally { f.close(); }
});

test("resending invalidates a pending local SMS challenge even if provider accepts any OutId", { timeout: 5000 }, async () => {
  let checks = 0;
  const f = fixture({ sms: { async send() { return { reference: "test-send" }; }, async check() { checks++; return { passed: true, reference: "test-check" }; } } });
  try {
    const old = await f.send("13000000002"); f.advance(61_000);
    const current = await f.send("13000000002");
    const rejected = await f.post("/identity/verify", { challenge_id: old, code: "123456" });
    assert.notEqual(rejected.status, 200); assert.equal(checks, 0, "cancelled challenge must not reach the provider");
    const accepted = await f.post("/identity/verify", { challenge_id: current, code: "123456" });
    assert.equal(accepted.status, 200); assert.equal(checks, 1);
  } finally { f.close(); }
});

for (const passed of [true, false]) {
  test(`resend while verification is in flight cannot revive old challenge after provider ${passed ? "PASS" : "failure"}`, { timeout: 5000 }, async () => {
    const entered = deferred<void>(); const release = deferred<{ passed: boolean; reference: string }>(); let calls = 0;
    const f = fixture({ sms: { async send() { return { reference: "test-send" }; }, async check() { calls++; if (calls === 1) { entered.resolve(); return release.promise; } return { passed: true, reference: "test-current" }; } } });
    try {
      const old = await f.send("13000000003");
      const inFlight = f.post("/identity/verify", { challenge_id: old, code: "123456" });
      await entered.promise; f.advance(61_000);
      const current = await f.send("13000000003");
      release.resolve({ passed, reference: "test-old" });
      assert.notEqual((await inFlight).status, 200);
      const proofCount = f.security.db.prepare("SELECT COUNT(*) AS n FROM registrations").get() as { n: number };
      assert.equal(proofCount.n, 0, "superseded verification must not mint a registration proof");
      assert.notEqual((await f.post("/identity/verify", { challenge_id: old, code: "123456" })).status, 200);
      assert.equal(calls, 1, "late failure must not change cancelled back to pending");
      assert.equal((await f.post("/identity/verify", { challenge_id: current, code: "123456" })).status, 200);
      assert.equal(calls, 2);
    } finally { release.resolve({ passed: false, reference: "cleanup" }); f.close(); }
  });
}

test("one challenge and registration proof can each succeed at most once under concurrency", { timeout: 5000 }, async () => {
  const entered = deferred<void>(); const release = deferred<void>(); let providerCalls = 0;
  const f = fixture({ sms: { async send() { return { reference: "test-send" }; }, async check() { providerCalls++; entered.resolve(); await release.promise; return { passed: true, reference: "test-check" }; } } });
  try {
    const challenge = await f.send("13000000004");
    const first = f.post("/identity/verify", { challenge_id: challenge, code: "123456" });
    await entered.promise;
    assert.notEqual((await f.post("/identity/verify", { challenge_id: challenge, code: "123456" })).status, 200);
    release.resolve(); const response = await first; assert.equal(response.status, 200);
    assert.notEqual((await f.post("/identity/verify", { challenge_id: challenge, code: "123456" })).status, 200);
    assert.equal(providerCalls, 1);
    const result = await response.json() as { data: { registration_token: string } };
    const proof = await f.security.registration({ ...consent, registration_token: result.data.registration_token }); assert.equal(typeof proof, "string");
    const bindings = await Promise.allSettled([f.security.bindIdentity("account_one", proof as string), f.security.bindIdentity("account_two", proof as string)]);
    assert.equal(bindings.filter(r => r.status === "fulfilled").length, 1);
    assert.equal(bindings.filter(r => r.status === "rejected").length, 1);
    const rows = f.security.db.prepare("SELECT COUNT(*) AS n FROM identities").get() as { n: number }; assert.equal(rows.n, 1);
    assert.equal(JSON.stringify(f.events).includes("13000000004"), false);
    assert.equal(JSON.stringify(f.events).includes("123456"), false);
  } finally { release.resolve(); f.close(); }
});

test("mainland moderator push contains no submitted plaintext or private group name", { timeout: 5000 }, async () => {
  const f = fixture();
  try {
    const owner = await f.account("13000000005");
    const reporter = await f.account("13000000006");
    const moderator = await f.account("13000000007");
    const group = await getChannel(f.env, owner.account.channelIds[0]!); assert.ok(group);
    const sensitive = { name: "SYNTHETIC_PRIVATE_GROUP_781", detail: "SYNTHETIC_PRIVATE_REPORT_782", excerpt: "SYNTHETIC_DECRYPTED_MESSAGE_783" };
    group.name = sensitive.name; group.memberIds.push(reporter.account.id);
    reporter.account.channelIds.push(group.id);
    await f.kv.put(`chan:${group.id}`, JSON.stringify(group));
    await f.kv.put(`acct:${reporter.account.id}`, JSON.stringify(reporter.account));
    await f.kv.put("config:mod_channel", moderator.account.channelIds[0]!);
    const response = await handleReport(accountRequest(reporter.account.id, reporter.secret, "POST", `/channels/${group.id}/report`, { reason: "other", detail: sensitive.detail, excerpt: sensitive.excerpt, message_id: "synthetic_message" }), f.env, reporter.account.id, group.id);
    assert.equal(response.status, 200);
    assert.ok(f.pushes.length > 0, "absence of a push must not make the privacy assertion pass vacuously");
    const outgoing = JSON.stringify(f.pushes);
    for (const value of Object.values(sensitive)) assert.equal(outgoing.includes(value), false);
    assert.match(outgoing, /待处理举报/);
    const cases = await f.security.reportsFor(reporter.account.id) as { id: string }[]; assert.equal(cases.length, 1);
    const view = await f.security.readCase(cases[0]!.id, "test-operator", "regression evidence inspection") as { report: Report };
    assert.equal(view.report.detail, sensitive.detail); assert.equal(view.report.excerpt, sensitive.excerpt);
    for (const value of Object.values(sensitive)) assert.equal(JSON.stringify(f.events).includes(value), false);
  } finally { f.close(); }
});

test("PNVS uses integer retry policy, platform-generated OTP and strict PASS result", { timeout: 5000 }, async () => {
  const calls: URLSearchParams[] = []; let verification = "UNKNOWN";
  const provider = new AliyunSmsVerification({
    accessKeyId: "synthetic-key-id", accessKeySecret: "synthetic-secret", signName: "synthetic-sign", templateCode: "synthetic-template", schemeName: "regression",
    fetcher: (async (_input: unknown, init?: RequestInit) => {
      const fields = new URLSearchParams(String(init?.body)); calls.push(fields);
      return Response.json({ Code: "OK", Success: true, RequestId: "synthetic-request", Model: fields.get("Action") === "SendSmsVerifyCode" ? { BizId: "synthetic-send" } : { VerifyResult: verification } });
    }) as typeof fetch,
  });
  assert.deepEqual(await provider.send("13000000008", "synthetic-challenge"), { reference: "synthetic-send" });
  const sent = calls[0]!;
  assert.equal(sent.get("CodeType"), "1"); assert.equal(sent.get("AutoRetry"), "0"); assert.equal(sent.get("ReturnVerifyCode"), "false");
  assert.deepEqual(JSON.parse(sent.get("TemplateParam")!), { code: "##code##", min: "5" });
  assert.equal((await provider.check("13000000008", "synthetic-challenge", "123456")).passed, false);
  verification = "PASS"; assert.equal((await provider.check("13000000008", "synthetic-challenge", "123456")).passed, true);
  assert.equal(calls[1]!.get("CaseAuthPolicy"), "1"); assert.equal(calls[1]!.has("BizId"), false);
});

test("failed registration audit frees its binding and allows the same proof to retry", { timeout: 5000 }, async () => {
  let failCreation = true;
  const f = fixture({ audit: async event => { if (failCreation && event.action === "account.created") throw new Error("Injected account audit failure"); } });
  try {
    const registrationToken = await f.proof("13000000009");
    const body = { ...consent, registration_token: registrationToken, device_token: randomBytes(32).toString("hex"), environment: "sandbox", device_name: "Synthetic registration device" };
    const request = () => new Request(`${origin}/account`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    await assert.rejects(handleCreateAccount(request(), f.env), /Injected account audit failure/);
    assert.equal((f.security.db.prepare("SELECT COUNT(*) AS n FROM identities WHERE deleted_at IS NULL").get() as { n: number }).n, 0);
    assert.equal((await f.kv.list({ prefix: "acct:" })).keys.length, 0);
    assert.equal((await f.kv.list({ prefix: "chan:" })).keys.length, 0);
    assert.equal(typeof await f.security.registration({ ...consent, registration_token: registrationToken }), "string");
    failCreation = false;
    const response = await handleCreateAccount(request(), f.env); assert.equal(response.status, 200);
    const result = await response.json() as { data: { account_id: string; secret: string } };
    assert.equal(typeof result.data.secret, "string");
    assert.equal((await f.security.identityStatus(result.data.account_id)).verified, true);
    assert.equal((await f.kv.list({ prefix: "acct:" })).keys.length, 1);
  } finally { f.close(); }
});

test("cancelling a losing registration cannot release another account's consumed proof", { timeout: 5000 }, async () => {
  const f = fixture();
  try {
    const token = await f.proof("13000000010");
    const proof = await f.security.registration({ ...consent, registration_token: token }); assert.equal(typeof proof, "string");
    await f.security.bindIdentity("winning_account", proof as string);
    await assert.rejects(f.security.bindIdentity("losing_account", proof as string));
    await f.security.cancelRegistration("losing_account", proof as string);
    assert.equal((await f.security.identityStatus("winning_account")).verified, true);
    const replay = await f.security.registration({ ...consent, registration_token: token });
    assert.ok(replay instanceof Response); assert.equal(replay.status, 403);
  } finally { f.close(); }
});

test("resubmitting a resolved report preserves old evidence and clears stale resolution", { timeout: 5000 }, async () => {
  const f = fixture();
  try {
    const first: Report = { channelId: "test_channel", channelName: "Synthetic group", ownerId: "test_owner", reporterId: "test_reporter", messageId: "test_message", reason: "other", excerpt: "old synthetic evidence", at: Date.now() };
    await f.security.storeReport(first);
    const initial = await f.security.reportsFor(first.reporterId) as { id: string }[];
    const id = initial[0]!.id;
    await f.security.resolveCase(id, "resolved", "Old synthetic decision", "test-operator", "test resolution");
    f.advance(1000);
    await f.security.storeReport({ ...first, reason: "harassment", excerpt: "new synthetic evidence" });
    const current = await f.security.reportsFor(first.reporterId) as { id: string; status: string; resolution?: string }[];
    assert.equal(current.length, 1); assert.equal(current[0]!.id, id); assert.equal(current[0]!.status, "open");
    assert.equal(Object.hasOwn(current[0]!, "resolution"), false);
    const view = await f.security.readCase(id, "test-operator", "test historical evidence") as { history: { action: string; note: { report?: Report } }[] };
    const submitted = view.history.filter(item => item.action === "submitted").map(item => item.note.report?.excerpt);
    assert.deepEqual(submitted, ["old synthetic evidence", "new synthetic evidence"]);
  } finally { f.close(); }
});

test("Bearer GET root remains a real audited push while anonymous GET serves the page", { timeout: 5000 }, async () => {
  const f = fixture();
  try {
    const { account } = await f.account("13000000011");
    const channel = await getChannel(f.env, account.channelIds[0]!); assert.ok(channel);
    const page = await worker.fetch(new Request(origin), f.env);
    assert.equal(page.status, 200); assert.match(page.headers.get("content-type") ?? "", /text\/html/);
    const mark = f.events.length;
    const response = await worker.fetch(new Request(`${origin}/?title=Synthetic+GET+push&body=Test&id=get-root-regression`, { headers: { authorization: `Bearer ${channel.key}` } }), f.env);
    assert.equal(response.status, 200); assert.match(response.headers.get("content-type") ?? "", /application\/json/);
    const result = await response.json() as { data: { delivered: number } };
    assert.ok(result.data.delivered > 0); assert.ok(f.pushes.length > 0);
    assert.ok(f.events.slice(mark).some(event => event.action === "request" && event.outcome === "started"));
    assert.ok(f.events.slice(mark).some(event => event.action === "message.publish" && event.outcome === "completed"));
  } finally { f.close(); }
});

test("publication audit failure rejects a valid push before APNs and recovers after storage returns", { timeout: 5000 }, async t => {
  let failAudit = true;
  const f = fixture({ audit: async event => { if (failAudit && event.action === "message.publish" && event.outcome === "started") throw new Error("Injected publication audit failure"); } });
  t.mock.method(console, "error", () => {});
  try {
    const { account } = await f.account("13000000012");
    const channel = await getChannel(f.env, account.channelIds[0]!); assert.ok(channel);
    const request = () => new Request(`${origin}/?title=Synthetic+audit+push&body=Test&id=audit-regression`, { headers: { authorization: `Bearer ${channel.key}` } });
    assert.equal((await worker.fetch(request(), f.env)).status, 503);
    assert.equal(f.pushes.length, 0, "mandatory publication audit must precede external delivery");
    failAudit = false;
    assert.equal((await worker.fetch(request(), f.env)).status, 200);
    assert.equal(f.pushes.length, 1, "same valid request is deliverable once audit storage works");
  } finally { f.close(); }
});
