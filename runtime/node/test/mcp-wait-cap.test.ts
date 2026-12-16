import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { createRuntime } from "../server";
import type { RuntimeConfig } from "../config";
import type { SecurityServices } from "../../../src/security";
import { createAccount, getChannel } from "../../../src/db";
import { ASK_WAIT_MAX_SECONDS, askParams, askWaitMax, MAINLAND_ASK_WAIT_MAX_SECONDS } from "../../../src/mcptools";

// nginx in front of the mainland runtime drops an upstream that sends nothing for proxy_read_timeout and answers 504.
// ask/check send their whole answer only when the wait is over, after the question is already on the phone, so on
// mainland they must finish well inside that timeout, including the 30 s of nginx configs installed before this change.
const LEGACY_PROXY_READ_TIMEOUT = 30;
const PUSH_HEADROOM = 5;

const signingKey = generateKeyPairSync("ec", { namedCurve: "prime256v1", privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } }).privateKey;
function config(directory: string): RuntimeConfig {
  return { bindHost: "127.0.0.1", port: 0, publicOrigin: "https://pigeon.example", dataDir: join(directory, "data"), ledgerDir: join(directory, "ledger"), mode: "review", registrationEnabled: false, identityVerificationEnabled: false, groupsEnabled: false, reviewAllowlist: ["8.8.8.8"], trustLocalProxy: true, forbiddenAddresses: [], apnsKey: signingKey, apnsKeyId: "TESTKEY123", apnsTeamId: "TESTTEAM12", apnsTopic: "test.pigeon", auditKey: randomBytes(32), dataKey: randomBytes(32), gitCommit: "synthetic-test", smsDailyLimit: 0, smsMonthlyLimit: 0 };
}
const security = {
  groupsEnabled: true, createAnonymousAccount: async () => {}, cancelAccountCreation: async () => {}, handleIdentityRequest: async () => new Response(null, { status: 503 }), assertGroupAccess: async () => true,
  audit: async () => {}, registration: async () => new Response(null, { status: 503 }), cancelRegistration: async () => {}, bindIdentity: async () => {},
  identityStatus: async () => ({ verified: true, suspended: false, accountKnown: true, lifecycle: "active" }), deleteIdentity: async () => {}, storeReport: async () => {}, reportsFor: async () => [], appealReport: async () => false, handleRequest: async () => null, assertPublishing: async () => true,
} as unknown as SecurityServices;

test("mainland ask/check wait stays inside the nginx proxy timeout, old and new config", () => {
  assert.ok(MAINLAND_ASK_WAIT_MAX_SECONDS + PUSH_HEADROOM <= LEGACY_PROXY_READ_TIMEOUT, `${MAINLAND_ASK_WAIT_MAX_SECONDS}`);
  const nginx = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../../../deploy/mainland/nginx.conf.example"), "utf8");
  const timeouts = [...nginx.matchAll(/^\s*proxy_read_timeout\s+(\d+)s;/gm)].map((m) => Number(m[1]));
  assert.ok(timeouts.length > 0, "nginx example sets proxy_read_timeout");
  for (const seconds of timeouts) assert.ok(MAINLAND_ASK_WAIT_MAX_SECONDS + PUSH_HEADROOM <= seconds, `proxy_read_timeout ${seconds}s`);

  assert.equal(askWaitMax({ DEPLOYMENT_REGION: "mainland" }), MAINLAND_ASK_WAIT_MAX_SECONDS);
  assert.equal(askWaitMax({ DEPLOYMENT_REGION: "overseas" }), ASK_WAIT_MAX_SECONDS);
  assert.equal(askWaitMax({}), ASK_WAIT_MAX_SECONDS);
  const mainland = askWaitMax({ DEPLOYMENT_REGION: "mainland" });
  const byDefault = askParams({ question: "q", options: ["a", "b"] }, mainland);
  const tooLong = askParams({ question: "q", options: ["a", "b"], wait: ASK_WAIT_MAX_SECONDS }, mainland);
  assert.ok(!("problem" in byDefault) && byDefault.wait === MAINLAND_ASK_WAIT_MAX_SECONDS, JSON.stringify(byDefault));
  assert.ok(!("problem" in tooLong) && tooLong.wait === MAINLAND_ASK_WAIT_MAX_SECONDS, JSON.stringify(tooLong));
});

test("mainland MCP tools/list states the shorter ask/check wait", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pigeon-mcp-wait-test-"));
  const runtime = createRuntime(config(dir), { security, startScheduler: false, transport: { fetch: (async () => new Response(null, { status: 200 })) as typeof fetch, close: async () => {} } });
  try {
    await runtime.listen();
    const address = runtime.server.address();
    assert.ok(address && typeof address !== "string");
    const { account } = await createAccount(runtime.env, { token: "0".repeat(64), env: "sandbox", name: "synthetic", addedAt: Date.now() });
    const channel = (await getChannel(runtime.env, account.channelIds[0]!))!;
    const r = await fetch(`http://127.0.0.1:${address.port}/mcp/${channel.key}`, {
      method: "POST",
      headers: { "x-pigeon-client-ip": "8.8.8.8", "x-pigeon-client-port": "41321", "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    const tools = ((await r.json()) as any).result?.tools as any[];
    assert.deepEqual(tools.map((t) => t.name), ["notify", "ask", "check", "retract", "resolve"]);
    for (const name of ["ask", "check"]) {
      const tool = tools.find((t) => t.name === name);
      assert.equal(tool.inputSchema.properties.wait.maximum, MAINLAND_ASK_WAIT_MAX_SECONDS, name);
      assert.ok(tool.description.includes(String(MAINLAND_ASK_WAIT_MAX_SECONDS)) && !tool.description.includes(String(ASK_WAIT_MAX_SECONDS)), tool.description);
    }
  } finally {
    await runtime.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
