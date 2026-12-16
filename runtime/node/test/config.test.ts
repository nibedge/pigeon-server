import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadConfig } from "../config";

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "pigeon-config-"));
  const apns = join(directory, "synthetic-apns.p8");
  const audit = join(directory, "audit.key");
  const data = join(directory, "data.key");
  // Parsing fixtures only: this text cannot sign or send an APNs request.
  writeFileSync(apns, "-----BEGIN PRIVATE KEY-----\nSYNTHETIC\n-----END PRIVATE KEY-----", { mode: 0o600 });
  writeFileSync(audit, Buffer.alloc(32, 11), { mode: 0o600 });
  writeFileSync(data, Buffer.alloc(32, 12), { mode: 0o600 });
  const env: NodeJS.ProcessEnv = {
    PIGEON_APNS_KEY_FILE: apns,
    PIGEON_AUDIT_KEY_FILE: audit,
    PIGEON_DATA_KEY_FILE: data,
    APNS_KEY_ID: "SYNTHETIC1",
    APNS_TEAM_ID: "SYNTHETIC2",
  };
  return { env, cleanup: () => rmSync(directory, { recursive: true, force: true }) };
}

test("new capability switches stay closed even with provider settings or production mode", () => {
  const f = fixture();
  try {
    for (const mode of ["review", "production"]) {
      const config = loadConfig({ ...f.env, PIGEON_MODE: mode,
        PIGEON_SMS_CREDENTIALS_FILE: "/not-read-by-config/sms.json",
        PIGEON_SMS_SIGN_NAME: "synthetic", PIGEON_SMS_TEMPLATE_CODE: "synthetic" });
      assert.equal(config.registrationEnabled, false);
      assert.equal(config.identityVerificationEnabled, false);
      assert.equal(config.groupsEnabled, false);
    }
  } finally { f.cleanup(); }
});

test("personal registration, identity enrollment and groups are independent opt-ins", () => {
  const f = fixture();
  try {
    for (let mask = 0; mask < 8; mask++) {
      const registration = !!(mask & 1), identity = !!(mask & 2), groups = !!(mask & 4);
      const config = loadConfig({ ...f.env,
        PIGEON_REGISTRATION_ENABLED: String(registration),
        PIGEON_IDENTITY_VERIFICATION_ENABLED: String(identity),
        PIGEON_GROUPS_ENABLED: String(groups) });
      assert.deepEqual([config.registrationEnabled, config.identityVerificationEnabled, config.groupsEnabled],
        [registration, identity, groups]);
    }
  } finally { f.cleanup(); }
});

test("ambiguous switch values cannot silently enable a restricted capability", () => {
  const f = fixture();
  try {
    for (const key of ["PIGEON_REGISTRATION_ENABLED", "PIGEON_IDENTITY_VERIFICATION_ENABLED", "PIGEON_GROUPS_ENABLED"]) {
      for (const value of ["1", "yes", "TRUE", "false ", ""]) {
        assert.throws(() => loadConfig({ ...f.env, [key]: value }), /Boolean configuration must be true or false/);
      }
    }
  } finally { f.cleanup(); }
});
