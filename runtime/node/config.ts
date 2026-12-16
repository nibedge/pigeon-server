import { lstatSync, readFileSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { isIP } from "node:net";
import ipaddr from "ipaddr.js";

export interface RuntimeConfig {
  bindHost: string; port: number; publicOrigin: string; dataDir: string; ledgerDir: string;
  mode: "review" | "production"; registrationEnabled: boolean;
  identityVerificationEnabled: boolean; groupsEnabled: boolean; reviewAllowlist: string[];
  trustLocalProxy: boolean; forbiddenAddresses: string[];
  apnsKey: string; apnsKeyId: string; apnsTeamId: string; apnsTopic: string;
  auditKey: Buffer; dataKey: Buffer; gitCommit: string; smsDailyLimit: number; smsMonthlyLimit: number;
}
export function readPrivateFile(path: string): Buffer {
  if (!isAbsolute(path)) throw new Error("Secret file path must be absolute");
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o077) !== 0 || stat.size > 64 * 1024) throw new Error("Secret file permissions or type are unsafe");
  return readFileSync(path);
}
export function readKey(path: string): Buffer {
  const bytes = readPrivateFile(path); const text = bytes.toString("utf8").trim();
  const key = /^[a-f0-9]{64}$/i.test(text) ? Buffer.from(text, "hex") : /^[A-Za-z0-9+/]{43}=$/.test(text) ? Buffer.from(text, "base64") : bytes;
  if (key.length !== 32) throw new Error("Encryption key must contain exactly 32 bytes"); return key;
}
function bool(raw: string | undefined, fallback: boolean): boolean {
  if (raw === undefined) return fallback;
  if (raw === "true") return true; if (raw === "false") return false; throw new Error("Boolean configuration must be true or false");
}
export function loadConfig(env: NodeJS.ProcessEnv = process.env): RuntimeConfig {
  for (const key of ["PIGEON_TEST_ADMIN", "PIGEON_TEST_OUTBOUND", "NODE_TLS_REJECT_UNAUTHORIZED"]) if (env[key] !== undefined) throw new Error("Test or insecure transport settings are forbidden in the production runtime");
  const mode = env.PIGEON_MODE ?? "review";
  if (mode !== "review" && mode !== "production") throw new Error("Invalid runtime mode");
  const bindHost = env.PIGEON_BIND_HOST ?? "127.0.0.1";
  if (!["127.0.0.1", "::1"].includes(bindHost)) throw new Error("The application must bind to loopback behind the trusted HTTPS ingress");
  const port = Number(env.PIGEON_PORT ?? 18860);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error("Invalid application port");
  const origin = new URL(env.PIGEON_PUBLIC_ORIGIN ?? "https://pigeon.fhr.cool");
  if (origin.protocol !== "https:" || origin.username || origin.password || origin.pathname !== "/" || origin.search || origin.hash || isIP(origin.hostname)) throw new Error("A canonical HTTPS public origin is required");
  const dataDir = env.PIGEON_DATA_DIR ?? "/var/lib/pigeon";
  if (!isAbsolute(dataDir)) throw new Error("Data directory must be absolute");
  const ledgerDir = env.PIGEON_LEDGER_DIR ?? "/var/lib/pigeon-ledger";
  if (!isAbsolute(ledgerDir) || resolve(ledgerDir) === resolve(dataDir) || resolve(ledgerDir).startsWith(resolve(dataDir) + "/")) throw new Error("Deletion ledger must be independent of the business data directory");
  const smsDailyLimit = Number(env.PIGEON_SMS_DAILY_LIMIT ?? 20); const smsMonthlyLimit = Number(env.PIGEON_SMS_MONTHLY_LIMIT ?? 200);
  if (![smsDailyLimit, smsMonthlyLimit].every(value => Number.isInteger(value) && value >= 0 && value <= 100_000)) throw new Error("Invalid SMS hard limits");
  const reviewAllowlist = (env.PIGEON_REVIEW_IP_ALLOWLIST ?? "").split(",").map(v => v.trim()).filter(Boolean);
  for (const value of reviewAllowlist) { try { if (value.includes("/")) ipaddr.parseCIDR(value); else ipaddr.parse(value); } catch { throw new Error("Invalid review IP allowlist"); } }
  const keyPath = (name: string) => { const path = env[name]; if (!path) throw new Error(`Required secret-file setting is missing: ${name}`); return path; };
  const apnsKey = readPrivateFile(keyPath("PIGEON_APNS_KEY_FILE")).toString("utf8").trim();
  if (!apnsKey.includes("BEGIN PRIVATE KEY")) throw new Error("Invalid APNs signing key format");
  const apnsKeyId = env.APNS_KEY_ID ?? ""; const apnsTeamId = env.APNS_TEAM_ID ?? "";
  if (!/^[A-Z0-9]{10}$/.test(apnsKeyId) || !/^[A-Z0-9]{10}$/.test(apnsTeamId)) throw new Error("APNs key and team identifiers must be configured");
  const forbiddenAddresses = (env.PIGEON_SERVER_IPS ?? "").split(",").map(v => v.trim()).filter(Boolean);
  if (forbiddenAddresses.some(value => !isIP(value))) throw new Error("Invalid server IP list");
  return {
    bindHost, port, publicOrigin: origin.origin, dataDir: resolve(dataDir), ledgerDir: resolve(ledgerDir), mode, smsDailyLimit, smsMonthlyLimit,
    registrationEnabled: bool(env.PIGEON_REGISTRATION_ENABLED, false),
    identityVerificationEnabled: bool(env.PIGEON_IDENTITY_VERIFICATION_ENABLED, false),
    groupsEnabled: bool(env.PIGEON_GROUPS_ENABLED, false), reviewAllowlist,
    trustLocalProxy: bool(env.PIGEON_TRUST_LOCAL_PROXY, true), forbiddenAddresses,
    apnsKey, apnsKeyId, apnsTeamId, apnsTopic: env.APNS_TOPIC ?? "im.nfo.pigeon",
    auditKey: readKey(keyPath("PIGEON_AUDIT_KEY_FILE")), dataKey: readKey(keyPath("PIGEON_DATA_KEY_FILE")), gitCommit: env.GIT_COMMIT ?? "unknown",
  };
}
