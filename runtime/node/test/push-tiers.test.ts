import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { createRuntime } from "../server";
import type { RuntimeConfig } from "../config";
import { countPush, pushLimits, type PushGate } from "../../../src/push";
import type { Channel } from "../../../src/types";

// Mainland parity for the per-channel push tiers: the local limiters must hold the same numbers as wrangler.toml
// (normal: 60 ring, up to 300 quiet; high-volume personal channels: 300 ring, up to 1200 quiet; then 429).
const signingKey = generateKeyPairSync("ec", { namedCurve: "prime256v1", privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } }).privateKey;
function config(directory: string): RuntimeConfig {
  return { bindHost: "127.0.0.1", port: 0, publicOrigin: "https://pigeon.example", dataDir: join(directory, "data"), ledgerDir: join(directory, "ledger"), mode: "review", registrationEnabled: false, identityVerificationEnabled: false, groupsEnabled: false, reviewAllowlist: ["8.8.8.8"], trustLocalProxy: true, forbiddenAddresses: [], apnsKey: signingKey, apnsKeyId: "TESTKEY123", apnsTeamId: "TESTTEAM12", apnsTopic: "test.pigeon", auditKey: randomBytes(32), dataKey: randomBytes(32), gitCommit: "synthetic-test", smsDailyLimit: 0, smsMonthlyLimit: 0 };
}

const channel = (id: string, extra: Partial<Channel> = {}): Channel => ({ id, key: `key-${id}`, name: id, ownerId: "owner", memberIds: [], createdAt: 0, count: 0, ...extra });

async function tally(env: Parameters<typeof countPush>[0], target: Channel, pushes: number): Promise<Record<PushGate, number>> {
  const seen: Record<PushGate, number> = { ok: 0, soft: 0, hard: 0 };
  for (let i = 0; i < pushes; i++) seen[await countPush(env, target)]++;
  return seen;
}

test("mainland push tiers: normal 60/300, high-volume personal 300/1200, groups never high-volume", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pigeon-tiers-test-"));
  const runtime = createRuntime(config(dir), { startScheduler: false, transport: { fetch: async () => { throw new Error("unexpected APNs"); }, close: async () => {} } });
  try {
    const plain = channel("plain");
    // A personal channel that is not high-volume yet is pointed at the switch (upgrade = the tier it would get)
    assert.deepEqual(pushLimits(runtime.env, plain), { ring: 60, max: 300, burst: false, upgrade: { ring: 300, max: 1200 } });
    assert.deepEqual(await tally(runtime.env, plain, 301), { ok: 60, soft: 240, hard: 1 });

    const burst = channel("burst", { policy: { burst: true } });
    assert.deepEqual(pushLimits(runtime.env, burst), { ring: 300, max: 1200, burst: true, upgrade: null });
    assert.deepEqual(await tally(runtime.env, burst, 1201), { ok: 300, soft: 900, hard: 1 });

    // A group keeps the switch stored but is counted on the normal tiers
    const group = channel("group", { policy: { burst: true }, memberIds: ["member"], scope: "group" });
    assert.equal(pushLimits(runtime.env, group).burst, false);
    assert.equal(pushLimits(runtime.env, group).upgrade, null);
    assert.deepEqual(await tally(runtime.env, group, 61), { ok: 60, soft: 1, hard: 0 });
  } finally {
    await runtime.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
