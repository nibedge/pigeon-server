import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { createRuntime } from "../server";
import type { RuntimeConfig } from "../config";
import type { SecurityServices } from "../../../src/security";
import { createAccount, getChannel } from "../../../src/db";
import { groupSettingKey } from "../../../src/receivers";

// Mainland parity for synced group settings: the account keeps prefs.groups (digest of the group name only),
// and a push whose group the recipient muted or set to always-silent is delivered quietly by the server.
const signingKey = generateKeyPairSync("ec", { namedCurve: "prime256v1", privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } }).privateKey;
function config(directory: string): RuntimeConfig {
  return { bindHost: "127.0.0.1", port: 0, publicOrigin: "https://pigeon.example", dataDir: join(directory, "data"), ledgerDir: join(directory, "ledger"), mode: "review", registrationEnabled: false, identityVerificationEnabled: false, groupsEnabled: false, reviewAllowlist: ["8.8.8.8"], trustLocalProxy: true, forbiddenAddresses: [], apnsKey: signingKey, apnsKeyId: "TESTKEY123", apnsTeamId: "TESTTEAM12", apnsTopic: "test.pigeon", auditKey: randomBytes(32), dataKey: randomBytes(32), gitCommit: "synthetic-test", smsDailyLimit: 0, smsMonthlyLimit: 0 };
}
const security = {
  groupsEnabled: true, createAnonymousAccount: async () => {}, cancelAccountCreation: async () => {}, handleIdentityRequest: async () => new Response(null, { status: 503 }), assertGroupAccess: async () => true,
  audit: async () => {}, registration: async () => new Response(null, { status: 503 }), cancelRegistration: async () => {}, bindIdentity: async () => {},
  identityStatus: async () => ({ verified: true, suspended: false, accountKnown: true, lifecycle: "active" }), deleteIdentity: async () => {}, storeReport: async () => {}, reportsFor: async () => [], appealReport: async () => false, handleRequest: async () => null, assertPublishing: async () => true,
} as unknown as SecurityServices;

test("mainland group settings: stored as digests, muted and always-silent groups are delivered quietly", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pigeon-group-settings-test-"));
  const payloads: any[] = [];
  const runtime = createRuntime(config(dir), { security, startScheduler: false, transport: { fetch: (async (_input: unknown, init?: RequestInit) => { payloads.push(JSON.parse(String(init?.body))); return new Response(null, { status: 200 }); }) as typeof fetch, close: async () => {} } });
  try {
    await runtime.listen();
    const address = runtime.server.address();
    assert.ok(address && typeof address !== "string");
    const base = `http://127.0.0.1:${address.port}`;
    const { account, secret } = await createAccount(runtime.env, { token: "0".repeat(64), env: "sandbox", name: "synthetic", addedAt: Date.now() });
    const channel = (await getChannel(runtime.env, account.channelIds[0]!))!;
    const headers = { "x-pigeon-client-ip": "8.8.8.8", "x-pigeon-client-port": "41321", "content-type": "application/json" };
    const patch = async (prefsPatch: Record<string, unknown>) => {
      const r = await fetch(`${base}/account/${account.id}`, { method: "PATCH", headers: { ...headers, authorization: `Bearer ${secret}` }, body: JSON.stringify({ prefs_patch: prefsPatch }) });
      assert.equal(r.status, 200, await r.clone().text());
      const data = ((await r.json()) as any).data;
      // the account view says outright that this server keeps receiver rules (the app no longer guesses from the echo)
      assert.equal(data.receiver_rules, true);
      return data.prefs;
    };
    const push = async (body: Record<string, unknown>) => {
      const r = await fetch(`${base}/push`, { method: "POST", headers, body: JSON.stringify({ device_key: channel.key, ...body }) });
      assert.equal(r.status, 200, await r.clone().text());
      // /push answers per key; this test sends one key
      return { report: ((await r.json()) as any).data.results[0], payload: payloads.at(-1) };
    };

    const backup = (await groupSettingKey(channel.id, "backup"))!;
    const nightly = (await groupSettingKey(channel.id, "nightly"))!;
    const prefs = await patch({
      groups: { [backup]: { mute: Date.now() + 3600_000 }, [nightly]: { quiet: true, sound: "alert_siren.caf" } },
      levelSounds: { critical: "alert_siren.caf" },
    });
    assert.ok(prefs.groups?.[backup]?.mute > Date.now(), JSON.stringify(prefs));
    assert.deepEqual(prefs.groups?.[nightly], { quiet: true, sound: "alert_siren.caf" });
    assert.deepEqual(prefs.levelSounds, { critical: "alert_siren.caf" });
    assert.ok(!JSON.stringify(prefs).includes("backup"), "only the digest of the group name is stored");

    let sent = await push({ title: "synthetic", group: "backup", sound: "alert_siren.caf", id: "g-1" });
    assert.equal(sent.payload.aps["interruption-level"], "passive");
    assert.equal(sent.payload.aps.sound, undefined);
    assert.equal(sent.report.muted, 1, JSON.stringify(sent.report));
    // silenced only by the group setting: carries how it would have rung (history keeps the level; a phone that just unmuted rings)
    assert.deepEqual(sent.payload.ring, { sound: "alert_siren.caf" });

    sent = await push({ title: "synthetic", group: "nightly", level: "timeSensitive", id: "g-2" });
    assert.equal(sent.payload.aps["interruption-level"], "passive");
    assert.equal(sent.payload.ring?.level, "timeSensitive");

    sent = await push({ title: "synthetic", group: "nightly", level: "critical", id: "g-3" });
    assert.equal(sent.payload.aps["interruption-level"], "time-sensitive", "own channel: critical still rings");

    sent = await push({ title: "synthetic", group: "other", id: "g-4" });
    assert.equal(sent.payload.aps.sound, "default");
    assert.equal(sent.report.muted ?? 0, 0);

    await patch({ groups: { [backup]: null } });
    sent = await push({ title: "synthetic", group: "backup", id: "g-5" });
    assert.equal(sent.payload.aps.sound, "default", "unmuted group rings again");
  } finally {
    await runtime.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
