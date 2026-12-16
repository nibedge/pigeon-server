import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, chmodSync, existsSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomBytes } from "node:crypto";
import { AuditStore } from "../audit-store";
import { createSecurityService } from "../security-service";
import { POLICY_VERSION } from "../mainland-pages";
import { executeAdmin, loadAdminSettings, openAdminServices, parseAdminArgs, runAdmin } from "../admin";
import type { SecurityContext } from "../../../src/security";

const operator = ["--actor", "test-operator", "--purpose", "synthetic operations check"];
const origin = "https://pigeon.example";
const context: SecurityContext = { requestId: "synthetic-admin-test", startedAt: Date.now(), sourceIp: "203.0.113.10", sourcePort: null, sourceProvenance: "trusted-local-proxy", destination: origin, method: "POST", route: "/identity/sms" };
const request = (path: string, body: object) => new Request(origin + path, { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } });

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), "pigeon-admin-test-")); const dataDir = join(root, "data"); mkdirSync(dataDir, { mode: 0o700 });
  const auditKey = randomBytes(32), dataKey = randomBytes(32);
  const auditFile = join(root, "audit.key"), dataFile = join(root, "data.key");
  writeFileSync(auditFile, auditKey, { mode: 0o600 }); writeFileSync(dataFile, dataKey, { mode: 0o600 });
  const audit = new AuditStore(join(dataDir, "audit.sqlite"), auditKey);
  const security = createSecurityService({ filename: join(dataDir, "security.sqlite"), encryptionKey: dataKey, origin, registrationEnabled: true, identityVerificationEnabled: true, groupsEnabled: true,
    audit: (event, ctx) => audit.append(event, ctx),
    sms: { send: async () => ({ reference: "synthetic-send" }), check: async () => ({ passed: true, reference: "synthetic-check" }) },
  });
  const consent = { privacy_version: POLICY_VERSION, accept_privacy: true, accept_apns: true };
  const sent = await security.handleRequest(request("/identity/sms", { ...consent, phone: "13800000000" }), context);
  const challengeId = (await sent!.json() as any).data.challenge_id;
  const verified = await security.handleRequest(request("/identity/verify", { challenge_id: challengeId, code: "123456" }), context);
  const token = (await verified!.json() as any).data.registration_token;
  const proof = await security.registration({ ...consent, registration_token: token }); assert.equal(typeof proof, "string");
  await security.bindIdentity("synthetic-owner", proof as string);
  await security.storeReport({ channelId: "synthetic-channel", channelName: "Synthetic private group", ownerId: "synthetic-owner", reporterId: "synthetic-reporter", reason: "other", excerpt: "PRIVATE-SYNTHETIC-EVIDENCE", at: Date.now() }, context);
  const caseId = (await security.reportsFor("synthetic-reporter") as any[])[0].id as string;
  const env = { PIGEON_DATA_DIR: dataDir, PIGEON_PUBLIC_ORIGIN: origin, PIGEON_AUDIT_KEY_FILE: auditFile, PIGEON_DATA_KEY_FILE: dataFile, PIGEON_MODE: "review", PIGEON_REGISTRATION_ENABLED: "false" };
  const close = () => { security.close(); audit.close(); auditKey.fill(0); dataKey.fill(0); rmSync(root, { recursive: true, force: true }); };
  return { root, env, security, audit, caseId, close };
}
function output() {
  let stdout = "", stderr = "";
  return { io: { stdout: (text: string) => { stdout += text; }, stderr: (text: string) => { stderr += text; } }, out: () => stdout, err: () => stderr };
}

test("CLI requires named operator and purpose for every command and rejects unknown/duplicate flags", () => {
  for (const name of ["list-cases", "read-case", "resolve-case", "suspend-account", "restore-account", "verify-audit", "status", "overdue"]) {
    assert.throws(() => parseAdminArgs([name]), /actor/);
    assert.throws(() => parseAdminArgs([name, "--actor", "operator"]), /purpose/);
  }
  assert.throws(() => parseAdminArgs(["list-cases", ...operator, "--key", "DO-NOT-ECHO"]));
  assert.throws(() => parseAdminArgs(["list-cases", ...operator, "--actor", "another"]));
  assert.throws(() => parseAdminArgs(["status", "--actor", "\u001b[31moperator", "--purpose", "check"]));
  assert.throws(() => parseAdminArgs(["resolve-case", ...operator, "--case-id", "id", "--status", "open", "--response", "reason"]));
  assert.throws(() => parseAdminArgs(["read-case", ...operator, "--case-id", "../unsafe"]));
});

test("help and invalid input never require credentials and do not echo argument values", async () => {
  const help = output(); assert.equal(await runAdmin(["--help"], {}, help.io), 0);
  assert.match(help.out(), /private administrator terminal/); assert.match(help.out(), /not live registration readiness/);
  const bad = output(); assert.equal(await runAdmin(["status", ...operator, "--data-key", "SUPER-SECRET-SENTINEL"], {}, bad.io), 2);
  assert.equal(bad.out(), ""); assert.ok(!bad.err().includes("SUPER-SECRET-SENTINEL"));
});

test("list is metadata-only, evidence requires explicit read-case, and both reads are audited", async () => {
  const f = await fixture();
  try {
    const before = f.security.db.prepare("SELECT COUNT(*) AS n FROM compliance_actions").get() as { n: number };
    const listed = output(); assert.equal(await runAdmin(["list-cases", ...operator], f.env, listed.io), 0);
    const result = JSON.parse(listed.out()); assert.equal(result.includes_evidence, false); assert.equal(result.cases[0].id, f.caseId);
    assert.ok(!listed.out().includes("PRIVATE-SYNTHETIC-EVIDENCE")); assert.ok(!listed.out().includes("Synthetic private group"));
    const read = output(); assert.equal(await runAdmin(["read-case", ...operator, "--case-id", f.caseId], f.env, read.io), 0);
    assert.equal(JSON.parse(read.out()).case.report.excerpt, "PRIVATE-SYNTHETIC-EVIDENCE"); assert.match(read.err(), /Sensitive evidence/);
    const after = f.security.db.prepare("SELECT COUNT(*) AS n FROM compliance_actions").get() as { n: number };
    assert.equal(after.n - before.n, 2); assert.doesNotThrow(() => f.audit.verify());
  } finally { f.close(); }
});

test("case decisions reach user feedback; account suspend/restore gates publishing", async () => {
  const f = await fixture();
  try {
    const resolved = output(); assert.equal(await runAdmin(["resolve-case", ...operator, "--case-id", f.caseId, "--status", "resolved", "--response", "Synthetic reviewer response"], f.env, resolved.io), 0);
    const report = (await f.security.reportsFor("synthetic-reporter") as any[])[0]; assert.equal(report.status, "resolved"); assert.equal(report.resolution, "Synthetic reviewer response");
    assert.ok(!resolved.out().includes("Synthetic reviewer response"));
    const suspended = output(); assert.equal(await runAdmin(["suspend-account", ...operator, "--account-id", "synthetic-owner"], f.env, suspended.io), 0);
    assert.equal(await f.security.assertPublishing("synthetic-owner"), false);
    const restored = output(); assert.equal(await runAdmin(["restore-account", ...operator, "--account-id", "synthetic-owner"], f.env, restored.io), 0);
    assert.equal(await f.security.assertPublishing("synthetic-owner"), true);
  } finally { f.close(); }
});

test("status/overdue/verify-audit record operator actions and never imply public opening or official approval", async () => {
  const f = await fixture();
  try {
    f.security.db.prepare("UPDATE cases SET due_at=?").run(Date.now() - 1);
    for (const name of ["overdue", "status", "verify-audit"]) {
      const io = output(); assert.equal(await runAdmin([name, ...operator], f.env, io.io), 0);
      const result = JSON.parse(io.out());
      if (name === "overdue" || name === "status") assert.equal(result.overdue_cases, 1);
      if (name === "status") {
        assert.equal(result.registration_configured, false); assert.equal(result.registration_changed, false);
        assert.equal(result.security_assessment_approval, "not_verified_by_cli"); assert.equal(result.live_registration_readiness, "not_checked");
      }
      if (name === "verify-audit") { assert.equal(result.verified, true); assert.equal(result.external_anchor_checked, false); }
    }
    const actions = f.security.db.prepare("SELECT kind FROM compliance_actions").all() as { kind: string }[];
    assert.equal(actions.length, 3); assert.ok(actions.some(row => row.kind.endsWith("overdue"))); assert.ok(actions.some(row => row.kind.endsWith("audit.verify")));
  } finally { f.close(); }
});

test("audit tampering fails without success output or exposing an error payload", async () => {
  const f = await fixture();
  try {
    f.audit.db.prepare("UPDATE audit SET action='tampered' WHERE id=(SELECT MIN(id) FROM audit)").run();
    const result = output(); assert.equal(await runAdmin(["verify-audit", ...operator], f.env, result.io), 1);
    assert.equal(result.out(), ""); assert.match(result.err(), /no error data was printed/);
  } finally { f.close(); }
});

test("CLI refuses missing/private-file violations and never silently creates a data directory", async () => {
  const root = mkdtempSync(join(tmpdir(), "pigeon-admin-path-test-"));
  try {
    const key = join(root, "key"); writeFileSync(key, randomBytes(32), { mode: 0o600 });
    const data = join(root, "missing"); const settings = loadAdminSettings({ PIGEON_DATA_DIR: data, PIGEON_AUDIT_KEY_FILE: key, PIGEON_DATA_KEY_FILE: key });
    assert.throws(() => openAdminServices(settings)); assert.equal(existsSync(data), false);
    mkdirSync(data, { mode: 0o700 });
    for (const name of ["audit.sqlite", "security.sqlite"]) writeFileSync(join(data, name), "", { mode: 0o600 });
    assert.throws(() => openAdminServices(settings));
  } finally { rmSync(root, { recursive: true, force: true }); }
  const f = await fixture();
  try {
    chmodSync(f.env.PIGEON_DATA_KEY_FILE, 0o644); const bad = output();
    assert.equal(await runAdmin(["status", ...operator], f.env, bad.io), 1); assert.equal(bad.out(), "");
    chmodSync(f.env.PIGEON_DATA_KEY_FILE, 0o600);
    const link = join(f.root, "key-link"); symlinkSync(f.env.PIGEON_DATA_KEY_FILE, link);
    const linked = output(); assert.equal(await runAdmin(["status", ...operator], { ...f.env, PIGEON_DATA_KEY_FILE: link }, linked.io), 1);
    assert.equal(linked.out(), "");
  } finally { f.close(); }
});

test("metadata projection refuses future accidental evidence fields and audit failures block all output", async () => {
  const listed = parseAdminArgs(["list-cases", ...operator])!;
  const services = { security: { listCases: async () => [{ id: "id", status: "open", excerpt: "SECRET", report: { secret: "SECRET" } }] }, audit: {}, settings: { mode: "review", registrationConfigured: false }, close() {} } as any;
  const result = JSON.stringify(await executeAdmin(listed, services)); assert.ok(!result.includes("SECRET"));
  services.security.listCases = async () => { throw new Error("private error containing SECRET"); };
  await assert.rejects(executeAdmin(listed, services));
});


test("wrong data or audit key refuses all operations without modifying existing records", async () => {
  const f = await fixture();
  try {
    const badKey = join(f.root, "wrong.key"); writeFileSync(badKey, randomBytes(32), { mode: 0o600 });
    const count = () => (f.security.db.prepare("SELECT COUNT(*) AS n FROM compliance_actions").get() as { n: number }).n;
    const before = count(); const auditBefore = f.audit.verify().count;
    for (const setting of ["PIGEON_DATA_KEY_FILE", "PIGEON_AUDIT_KEY_FILE"]) {
      const result = output();
      assert.equal(await runAdmin(["list-cases", ...operator], { ...f.env, [setting]: badKey }, result.io), 1);
      assert.equal(result.out(), ""); assert.match(result.err(), /no error data was printed/);
      assert.equal(count(), before); assert.equal(f.audit.verify().count, auditBefore);
    }
    const correct = output(); assert.equal(await runAdmin(["list-cases", ...operator], f.env, correct.io), 0);
    assert.equal(JSON.parse(correct.out()).cases[0].id, f.caseId);
  } finally { f.close(); }
});
