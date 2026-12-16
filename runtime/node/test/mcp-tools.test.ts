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

// Mainland parity for the MCP tools: the local SQLite KV is strongly consistent, so an answer tapped
// while ask is waiting is read on the next poll; check, resolve and retract pass the same security gates.
const signingKey = generateKeyPairSync("ec", { namedCurve: "prime256v1", privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } }).privateKey;
function config(directory: string): RuntimeConfig {
  return { bindHost: "127.0.0.1", port: 0, publicOrigin: "https://pigeon.example", dataDir: join(directory, "data"), ledgerDir: join(directory, "ledger"), mode: "review", registrationEnabled: false, identityVerificationEnabled: false, groupsEnabled: false, reviewAllowlist: ["8.8.8.8"], trustLocalProxy: true, forbiddenAddresses: [], apnsKey: signingKey, apnsKeyId: "TESTKEY123", apnsTeamId: "TESTTEAM12", apnsTopic: "test.pigeon", auditKey: randomBytes(32), dataKey: randomBytes(32), gitCommit: "synthetic-test", smsDailyLimit: 0, smsMonthlyLimit: 0 };
}
const security = {
  groupsEnabled: true, createAnonymousAccount: async () => {}, cancelAccountCreation: async () => {}, handleIdentityRequest: async () => new Response(null, { status: 503 }), assertGroupAccess: async () => true,
  audit: async () => {}, registration: async () => new Response(null, { status: 503 }), cancelRegistration: async () => {}, bindIdentity: async () => {},
  identityStatus: async () => ({ verified: true, suspended: false, accountKnown: true, lifecycle: "active" }), deleteIdentity: async () => {}, storeReport: async () => {}, reportsFor: async () => [], appealReport: async () => false, handleRequest: async () => null, assertPublishing: async () => true,
} as unknown as SecurityServices;

test("mainland MCP: ask waits for the tapped answer, check reads it, resolve and retract work, critical is capped", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pigeon-mcp-test-"));
  const payloads: any[] = [];
  const runtime = createRuntime(config(dir), { security, startScheduler: false, transport: { fetch: (async (_input: unknown, init?: RequestInit) => { payloads.push(JSON.parse(String(init?.body))); return new Response(null, { status: 200 }); }) as typeof fetch, close: async () => {} } });
  try {
    await runtime.listen();
    const address = runtime.server.address();
    assert.ok(address && typeof address !== "string");
    const base = `http://127.0.0.1:${address.port}`;
    const { account, secret } = await createAccount(runtime.env, { token: "0".repeat(64), env: "sandbox", name: "synthetic", addedAt: Date.now() });
    const channel = (await getChannel(runtime.env, account.channelIds[0]!))!;
    const headers = { "x-pigeon-client-ip": "8.8.8.8", "x-pigeon-client-port": "41321", "content-type": "application/json", accept: "application/json, text/event-stream" };
    const tool = async (name: string, args: Record<string, unknown>) => {
      const r = await fetch(`${base}/mcp/${channel.key}`, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) });
      const json = (await r.json()) as any;
      return json.result ?? json;
    };

    let res = await tool("notify", { title: "synthetic", level: "critical", icon: "https://example.com/i.png" });
    assert.equal(res.isError, undefined, JSON.stringify(res));
    assert.equal(payloads.at(-1).aps["interruption-level"], "time-sensitive");

    const before = payloads.length;
    const asking = tool("ask", { question: "deploy?", options: ["yes", "no"], wait: 8 });
    for (let i = 0; i < 200 && payloads.length === before; i++) await new Promise((resolve) => setTimeout(resolve, 10));
    const asked = payloads.at(-1);
    assert.ok(asked.act_sig, JSON.stringify(asked));
    // options need an unlocked phone by default: someone holding the locked phone cannot approve
    assert.ok(JSON.parse(asked.actions).every((b: { a?: number }) => b.a === 1), asked.actions);
    const tap = await fetch(`${base}/account/${account.id}/channels/${channel.id}/actions`, { method: "POST", headers: { ...headers, authorization: `Bearer ${secret}` }, body: JSON.stringify({ message_id: asked.id, index: 1, actions: asked.actions, act_sig: asked.act_sig }) });
    assert.equal(tap.status, 200, await tap.clone().text());
    const tappedAt = Date.now();
    res = await asking;
    assert.equal(res.structuredContent?.answer, "no", JSON.stringify(res));
    assert.ok(Date.now() - tappedAt < 5000);
    res = await tool("check", { id: asked.id });
    assert.equal(res.structuredContent?.answer, "no", JSON.stringify(res));

    res = await tool("notify", { title: "synthetic", id: "repeating", repeat: 5 });
    assert.equal(res.isError, undefined, JSON.stringify(res));
    res = await tool("resolve", { id: "repeating" });
    assert.equal(res.structuredContent?.repeat_stopped, true, JSON.stringify(res));
    res = await tool("retract", { id: "repeating" });
    assert.equal(res.structuredContent?.retracted, true, JSON.stringify(res));
    assert.equal(payloads.at(-1).delete, "1");
  } finally {
    await runtime.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
