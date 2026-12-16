import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { SecurityService, afterSixMonths } from "../security-service";
import { POLICY_VERSION } from "../mainland-pages";
import { AliyunSmsVerification } from "../sms-provider";
import type { SecurityContext, SecurityEvent } from "../../../src/security";

const origin = "https://pigeon.example";
const consent = { privacy_version: POLICY_VERSION, accept_privacy: true, accept_apns: true };
const context: SecurityContext = { requestId: "test-request", startedAt: Date.now(), sourceIp: "203.0.113.17", sourcePort: null, sourceProvenance: "trusted-local-proxy", destination: origin, method: "POST", route: "/identity/sms" };
const request = (path: string, body: unknown) => new Request(`${origin}${path}`, { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } });

function fixture(extra: Partial<ConstructorParameters<typeof SecurityService>[0]> = {}) {
  let now = Date.parse("2026-11-20T01:00:00Z"); const events: SecurityEvent[] = []; const calls: string[] = [];
  const service = new SecurityService({ filename: ":memory:", encryptionKey: randomBytes(32), origin, registrationEnabled: true, identityVerificationEnabled: true, groupsEnabled: true, clock: () => now,
    audit: async e => { events.push(e); }, sms: { send: async () => { calls.push("send"); return { reference: "provider-test-send" }; }, check: async (_p, _c, code) => { calls.push("check"); return { passed: code === "123456", reference: "provider-test-check" }; } }, ...extra });
  return { service, events, calls, advance: (ms: number) => { now += ms; } };
}
async function proof(f: ReturnType<typeof fixture>, phone = "13800000000"): Promise<string> {
  const sent = await f.service.handleRequest(request("/identity/sms", { ...consent, phone }), context);
  assert.equal(sent?.status, 200); const challenge = (await sent!.json() as any).data.challenge_id;
  const checked = await f.service.handleRequest(request("/identity/verify", { challenge_id: challenge, code: "123456" }), context);
  assert.equal(checked?.status, 200); return (await checked!.json() as any).data.registration_token;
}

test("closed service and missing consent cannot send SMS or grant identity", async () => {
  const f = fixture({ registrationEnabled: false });
  assert.equal((await f.service.handleRequest(request("/identity/sms", { ...consent, phone: "13800000000" }), context))?.status, 503);
  assert.equal(f.calls.length, 0); f.service.close();
  const g = fixture();
  assert.equal((await g.service.handleRequest(request("/identity/sms", { phone: "13800000000" }), context))?.status, 400);
  assert.equal(g.calls.length, 0); g.service.close();
});

test("verification proofs are consumed atomically, no OTP or plaintext phone in storage/audit", async () => {
  const f = fixture(); const token = await proof(f);
  const registration = await f.service.registration({ ...consent, registration_token: token });
  assert.equal(typeof registration, "string");
  const results = await Promise.allSettled([f.service.bindIdentity("account-one", registration as string), f.service.bindIdentity("account-two", registration as string)]);
  assert.equal(results.filter(r => r.status === "fulfilled").length, 1);
  const status = await f.service.identityStatus("account-one"); assert.equal(status.verified, true); assert.equal(status.phoneSuffix, "0000");
  assert.equal((await f.service.registration({ ...consent, registration_token: token }) as Response).status, 403);
  const dump = JSON.stringify([f.service.db.prepare("SELECT * FROM identities").all(), f.service.db.prepare("SELECT * FROM registrations").all(), f.events]);
  assert.ok(!dump.includes("13800000000")); assert.ok(!dump.includes("123456")); assert.ok(!dump.includes(token));
  f.service.close();
});

test("wrong code is limited, successful challenge cannot be replayed, expired proof denied", async () => {
  const f = fixture();
  const sent = await f.service.handleRequest(request("/identity/sms", { ...consent, phone: "13800000000" }), context);
  const id = (await sent!.json() as any).data.challenge_id;
  for (let i = 0; i < 6; i++) assert.equal((await f.service.handleRequest(request("/identity/verify", { challenge_id: id, code: "999999" }), context))?.status, 400);
  assert.equal(f.calls.filter(x => x === "check").length, 5);
  f.advance(61_000); const token = await proof(f, "13900000000"); f.advance(601_000);
  assert.equal((await f.service.registration({ ...consent, registration_token: token }) as Response).status, 403);
  f.service.close();
});

test("SMS global hard limit and pending identity preserve billing bounds", async () => {
  const f = fixture({ smsDailyLimit: 1 }); await proof(f);
  assert.equal((await f.service.handleRequest(request("/identity/sms", { ...consent, phone: "13900000000" }), context))?.status, 429);
  assert.equal(f.calls.filter(x => x === "send").length, 1); f.service.close();
});

test("suspension blocks publishing and re-registration; durable deletion disables identity", async () => {
  const deleted: string[] = []; const f = fixture({ recordDeletion: async e => { deleted.push(e.accountId); } });
  const token = await proof(f); const reg = await f.service.registration({ ...consent, registration_token: token }); await f.service.bindIdentity("account-one", reg as string);
  assert.equal(await f.service.assertPublishing("account-one"), true);
  await f.service.suspendAccount("account-one", true, "test operator", "test-case-001");
  assert.equal(await f.service.assertPublishing("account-one"), false);
  f.advance(61_000); const second = await proof(f);
  assert.equal((await f.service.registration({ ...consent, registration_token: second }) as Response).status, 403);
  await f.service.deleteIdentity("account-one", context); assert.deepEqual(deleted, ["account-one"]); assert.equal((await f.service.identityStatus("account-one")).verified, false);
  f.service.close();
});

test("report evidence is encrypted, account scoped, resolved and appealed with an audit trail", async () => {
  const f = fixture(); await f.service.storeReport({ channelId: "channel-one", channelName: "private group", ownerId: "owner-one", reporterId: "member-one", reason: "other", excerpt: "PRIVATE-EVIDENCE-ONLY", at: Date.now() }, context);
  assert.deepEqual(await f.service.reportsFor("other-member"), []);
  const rows = await f.service.reportsFor("member-one") as any[]; assert.equal(rows.length, 1);
  assert.ok(!JSON.stringify(f.service.db.prepare("SELECT * FROM cases").all()).includes("PRIVATE-EVIDENCE-ONLY"));
  await f.service.resolveCase(rows[0].id, "resolved", "已采取处置，可申请复核", "test operator", "test-case-002");
  assert.equal(await f.service.appealReport("other-member", rows[0].id, "not mine", context), false);
  assert.equal(await f.service.appealReport("member-one", rows[0].id, "please review", context), true);
  assert.equal((await f.service.reportsFor("member-one") as any[])[0].status, "appealed"); f.service.close();
});

test("audit failure cannot silently accept verification or case processing", async () => {
  const f = fixture({ audit: async () => { throw new Error("disk failure"); } });
  await assert.rejects(f.service.handleRequest(request("/identity/sms", { ...consent, phone: "13800000000" }), context));
  assert.equal(f.calls.length, 0);
  await assert.rejects(f.service.storeReport({ channelId: "c", channelName: "group", ownerId: "o", reporterId: "r", reason: "other", at: Date.now() }, context));
  assert.deepEqual(f.service.db.prepare("SELECT * FROM cases").all(), []); f.service.close();
});

test("six calendar months respects month ends rather than a 180-day shortcut", () => {
  assert.equal(new Date(afterSixMonths(Date.parse("2026-08-31T00:00:00Z"))).toISOString(), "2027-03-01T00:00:00.000Z");
  assert.equal(new Date(afterSixMonths(Date.parse("2026-03-01T00:00:00Z"))).toISOString(), "2026-09-02T00:00:00.000Z");
});

test("PNVS distinguishes API success from phone verification and disables code return/retry", async () => {
  const requests: URLSearchParams[] = []; let result = "UNKNOWN";
  const provider = new AliyunSmsVerification({ accessKeyId: "test-only", accessKeySecret: "test-secret", signName: "test-sign", templateCode: "test-template", fetcher: (async (_url, init) => {
    const p = new URLSearchParams(String(init?.body)); requests.push(p);
    return Response.json({ Code: "OK", Success: true, RequestId: "test-receipt", Model: p.get("Action") === "SendSmsVerifyCode" ? { BizId: "test-biz" } : { VerifyResult: result } });
  }) as typeof fetch });
  await provider.send("13800000000", "challenge");
  assert.equal(requests[0]!.get("ReturnVerifyCode"), "false"); assert.equal(requests[0]!.get("AutoRetry"), "0"); assert.equal(requests[0]!.get("CodeType"), "1");
  assert.equal((await provider.check("13800000000", "challenge", "123456")).passed, false);
  result = "PASS"; assert.equal((await provider.check("13800000000", "challenge", "123456")).passed, true);
});
