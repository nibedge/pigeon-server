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
import { MAX_BATCH_KEYS } from "../../../src/push";
import { MAX_QUEUED_KEYS } from "../../../src/batch";

// Mainland batch push: no subrequest limit and no queue, so POST /push takes up to 500 keys and answers synchronously
// with per-key results (the overseas Worker queues anything above the synchronous cap, see src/batch.ts).
const signingKey = generateKeyPairSync("ec", { namedCurve: "prime256v1", privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } }).privateKey;
function config(directory: string): RuntimeConfig {
  return { bindHost: "127.0.0.1", port: 0, publicOrigin: "https://pigeon.example", dataDir: join(directory, "data"), ledgerDir: join(directory, "ledger"), mode: "review", registrationEnabled: false, identityVerificationEnabled: false, groupsEnabled: false, reviewAllowlist: ["8.8.8.8"], trustLocalProxy: true, forbiddenAddresses: [], apnsKey: signingKey, apnsKeyId: "TESTKEY123", apnsTeamId: "TESTTEAM12", apnsTopic: "test.pigeon", auditKey: randomBytes(32), dataKey: randomBytes(32), gitCommit: "synthetic-test", smsDailyLimit: 0, smsMonthlyLimit: 0 };
}
const security = {
  groupsEnabled: true, createAnonymousAccount: async () => {}, cancelAccountCreation: async () => {}, handleIdentityRequest: async () => new Response(null, { status: 503 }), assertGroupAccess: async () => true,
  audit: async () => {}, registration: async () => new Response(null, { status: 503 }), cancelRegistration: async () => {}, bindIdentity: async () => {},
  identityStatus: async () => ({ verified: true, suspended: false, accountKnown: true, lifecycle: "active" }), deleteIdentity: async () => {}, storeReport: async () => {}, reportsFor: async () => [], appealReport: async () => false, handleRequest: async () => null, assertPublishing: async () => true,
} as unknown as SecurityServices;

test("mainland batch push: up to 500 keys pushed synchronously, never queued", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pigeon-batch-push-test-"));
  const payloads: any[] = [];
  const runtime = createRuntime(config(dir), { security, startScheduler: false, transport: { fetch: (async (_input: unknown, init?: RequestInit) => { payloads.push(JSON.parse(String(init?.body))); return new Response(null, { status: 200 }); }) as typeof fetch, close: async () => {} } });
  try {
    await runtime.listen();
    const address = runtime.server.address();
    assert.ok(address && typeof address !== "string");
    const base = `http://127.0.0.1:${address.port}`;
    const headers = { "x-pigeon-client-ip": "8.8.8.8", "x-pigeon-client-port": "41321", "content-type": "application/json" };
    assert.equal(runtime.env.PUSH_QUEUE, undefined, "the mainland runtime has no queue binding");

    // More keys than the overseas synchronous cap
    const count = MAX_BATCH_KEYS + 12;
    const keys: string[] = [];
    for (let i = 0; i < count; i++) {
      const { account } = await createAccount(runtime.env, { token: (i + 1).toString(16).padStart(64, "0"), env: "sandbox", name: "synthetic", addedAt: Date.now() });
      keys.push((await getChannel(runtime.env, account.channelIds[0]!))!.key);
    }
    const sent = await fetch(`${base}/push`, { method: "POST", headers, body: JSON.stringify({ device_keys: [...keys, "nosuchkey00001"], title: "synthetic", body: "batch" }) });
    assert.equal(sent.status, 200, await sent.clone().text());
    const data = ((await sent.json()) as any).data;
    assert.equal(data.delivered, count);
    assert.equal(data.results.length, count + 1);
    assert.deepEqual(data.results.map((r: any) => r.key), [...keys, "nosuchkey00001"], "per-key results keep the request order");
    assert.ok(data.results.slice(0, count).every((r: any) => r.code === 200 && r.delivered === 1));
    assert.equal(data.results.at(-1).code, 404);
    assert.equal(payloads.length, count);
    assert.equal(data.batch, undefined, "answered on the spot, no batch id");

    const tooMany = await fetch(`${base}/push`, { method: "POST", headers, body: JSON.stringify({ device_keys: Array.from({ length: MAX_QUEUED_KEYS + 1 }, (_, i) => `k${String(i).padStart(4, "0")}xxxx`), body: "x" }) });
    assert.equal(tooMany.status, 400);
    assert.ok(((await tooMany.json()) as any).message.includes(`${MAX_QUEUED_KEYS} 个`));
    assert.equal(payloads.length, count, "nothing pushed for a rejected batch");

    // There is no queued batch to look up on the mainland
    const status = await fetch(`${base}/push/batch/AAAAAAAAAAAAAAAAAAAAAA`, { headers: { ...headers, authorization: `Bearer ${keys[0]}` } });
    assert.equal(status.status, 404);
  } finally {
    await runtime.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
