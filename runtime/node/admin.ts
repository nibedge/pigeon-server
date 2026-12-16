import { lstatSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { isMainModule } from "./entrypoint";
import { readKey } from "./config";
import { AuditStore } from "./audit-store";
import { createSecurityService, type SecurityService } from "./security-service";

const COMMANDS = ["list-cases", "read-case", "resolve-case", "suspend-account", "restore-account", "verify-audit", "status", "overdue"] as const;
type CommandName = typeof COMMANDS[number];
interface Operator { actor: string; purpose: string }
export type AdminCommand = Operator & (
  | { name: "list-cases" | "verify-audit" | "status" | "overdue" }
  | { name: "read-case"; caseId: string }
  | { name: "resolve-case"; caseId: string; status: "reviewing" | "resolved" | "dismissed"; response: string }
  | { name: "suspend-account" | "restore-account"; accountId: string }
);
export interface AdminSettings {
  dataDir: string; origin: string; mode: "review" | "production"; registrationConfigured: boolean;
  auditKeyFile: string; dataKeyFile: string;
}
export interface AdminServices {
  security: Pick<SecurityService, "listCases" | "readCase" | "resolveCase" | "suspendAccount" | "overdue" | "auditAdminOperation">;
  audit: Pick<AuditStore, "checkpoint">;
  settings: Pick<AdminSettings, "mode" | "registrationConfigured">;
  close(): void;
}
export interface AdminIO { stdout(text: string): void; stderr(text: string): void }
class UsageError extends Error {}

export const ADMIN_HELP = `Pigeon local administrator CLI (SSH/local terminal only)

Commands:
  list-cases
  read-case --case-id ID
  resolve-case --case-id ID --status reviewing|resolved|dismissed --response TEXT
  suspend-account --account-id ID
  restore-account --account-id ID
  verify-audit
  status
  overdue

Every command requires --actor OPERATOR --purpose REASON.
Example: node dist/admin.mjs list-cases --actor operator-name --purpose "daily review"

Configuration: PIGEON_DATA_DIR, PIGEON_PUBLIC_ORIGIN, PIGEON_MODE,
PIGEON_REGISTRATION_ENABLED, PIGEON_AUDIT_KEY_FILE, PIGEON_DATA_KEY_FILE.
Keys are loaded only from existing private files using config.ts validation;
never provide keys via command arguments or stdin. APNs/SMS keys are not loaded.

list-cases prints metadata only. read-case explicitly decrypts evidence/history:
use a private administrator terminal; never forward stdout to shared logs.
Do not put phone numbers, credentials or confidential evidence in --purpose or --response.
status reports configuration, not live registration readiness or security-assessment approval.
This CLI does not expose an HTTP endpoint or enable registration.
`;

function bounded(value: string | undefined, limit: number, label: string): string {
  if (value === undefined || !value.trim() || value.length > limit || /[\u0000-\u001f\u007f]/u.test(value)) throw new UsageError(`Invalid or missing ${label}.`);
  return value.trim();
}
function identifier(value: string | undefined, label: string): string {
  const result = bounded(value, 128, label);
  if (!/^[A-Za-z0-9_-]+$/.test(result)) throw new UsageError(`Invalid ${label}.`);
  return result;
}

/** Parse completely before opening any database or reading any key. Input values are never echoed in errors. */
export function parseAdminArgs(argv: string[]): AdminCommand | null {
  if (argv.length === 0 || (argv.length === 1 && ["--help", "help", "-h"].includes(argv[0]!))) return null;
  const name = argv[0] as CommandName;
  if (!COMMANDS.includes(name)) throw new UsageError("Unknown administrator command. Use --help.");
  const allowed = new Set(["actor", "purpose"]);
  if (name === "read-case" || name === "resolve-case") allowed.add("case-id");
  if (name === "resolve-case") { allowed.add("status"); allowed.add("response"); }
  if (name === "suspend-account" || name === "restore-account") allowed.add("account-id");
  const options = new Map<string, string>();
  for (let index = 1; index < argv.length; index += 2) {
    const flag = argv[index]!; const value = argv[index + 1];
    const key = flag.startsWith("--") ? flag.slice(2) : "";
    if (!allowed.has(key) || options.has(key) || value === undefined || value.startsWith("--")) throw new UsageError("Unknown, duplicate or incomplete command option. Use --help.");
    options.set(key, value);
  }
  const actor = bounded(options.get("actor"), 128, "--actor");
  const purpose = bounded(options.get("purpose"), 1000, "--purpose");
  if (name === "read-case") return { name, actor, purpose, caseId: identifier(options.get("case-id"), "--case-id") };
  if (name === "resolve-case") {
    const status = options.get("status");
    if (status !== "reviewing" && status !== "resolved" && status !== "dismissed") throw new UsageError("Invalid --status. Use reviewing, resolved or dismissed.");
    return { name, actor, purpose, caseId: identifier(options.get("case-id"), "--case-id"), status, response: bounded(options.get("response"), 2000, "--response") };
  }
  if (name === "suspend-account" || name === "restore-account") return { name, actor, purpose, accountId: identifier(options.get("account-id"), "--account-id") };
  return { name, actor, purpose };
}

export function loadAdminSettings(env: NodeJS.ProcessEnv): AdminSettings {
  const dataDir = env.PIGEON_DATA_DIR ?? "/var/lib/pigeon";
  if (!isAbsolute(dataDir)) throw new Error("Administrator data directory must be absolute");
  const origin = new URL(env.PIGEON_PUBLIC_ORIGIN ?? "https://pigeon.fhr.cool");
  if (origin.protocol !== "https:" || origin.username || origin.password || origin.pathname !== "/" || origin.search || origin.hash) throw new Error("Invalid administrator origin");
  const mode = env.PIGEON_MODE ?? "review";
  if (mode !== "review" && mode !== "production") throw new Error("Invalid administrator mode");
  const registration = env.PIGEON_REGISTRATION_ENABLED ?? "false";
  if (registration !== "true" && registration !== "false") throw new Error("Invalid registration configuration");
  const auditKeyFile = env.PIGEON_AUDIT_KEY_FILE; const dataKeyFile = env.PIGEON_DATA_KEY_FILE;
  if (!auditKeyFile || !dataKeyFile) throw new Error("Administrator secret-file settings are required");
  return { dataDir: resolve(dataDir), origin: origin.origin, mode, registrationConfigured: registration === "true", auditKeyFile, dataKeyFile };
}

/** Never create an empty database when the operator selected a wrong or missing data directory. */
export function openAdminServices(settings: AdminSettings): AdminServices {
  const dir = lstatSync(settings.dataDir);
  if (!dir.isDirectory() || dir.isSymbolicLink() || (dir.mode & 0o077) !== 0) throw new Error("Administrator database directory must be private");
  for (const name of ["audit.sqlite", "security.sqlite"]) {
    const stat = lstatSync(join(settings.dataDir, name));
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size < 100 || (stat.mode & 0o077) !== 0) throw new Error("Administrator database file must be existing and private");
  }
  let auditKey: Buffer | undefined, dataKey: Buffer | undefined, audit: AuditStore | undefined, security: SecurityService | undefined;
  try {
    auditKey = readKey(settings.auditKeyFile); dataKey = readKey(settings.dataKeyFile);
    audit = new AuditStore(join(settings.dataDir, "audit.sqlite"), auditKey);
    const store = audit;
    security = createSecurityService({
      filename: join(settings.dataDir, "security.sqlite"), encryptionKey: dataKey,
      origin: settings.origin, registrationEnabled: false,
      audit: (event, context) => store.append(event, context),
    });
    const service = security;
    return { security: service, audit: store, settings,
      close() { try { service.close(); } finally { store.close(); } },
    };
  } catch (error) {
    try { security?.close(); } finally { audit?.close(); }
    throw error;
  } finally { auditKey?.fill(0); dataKey?.fill(0); }
}

function metadata(row: unknown): Record<string, unknown> {
  if (!row || typeof row !== "object" || Array.isArray(row)) throw new Error("Invalid report metadata");
  const record = row as Record<string, unknown>;
  // Explicit whitelist remains safe if the service later adds evidence to its internal result.
  return Object.fromEntries(["id", "channel_id", "owner_id", "created_at", "updated_at", "status", "due_at"].map(key => [key, record[key]]));
}

export async function executeAdmin(command: AdminCommand, services: AdminServices): Promise<object> {
  const { security, audit, settings } = services; const { actor, purpose } = command;
  switch (command.name) {
    case "list-cases": {
      const cases = (await security.listCases(actor, purpose)).map(metadata);
      return { cases, returned: cases.length, limit: 100, may_have_more: cases.length === 100, includes_evidence: false };
    }
    case "read-case": {
      const record = await security.readCase(command.caseId, actor, purpose);
      if (!record) throw new Error("Case not found");
      return { case: record, includes_evidence: true };
    }
    case "resolve-case":
      await security.resolveCase(command.caseId, command.status, command.response, actor, purpose);
      return { case_id: command.caseId, status: command.status, updated: true };
    case "suspend-account":
    case "restore-account": {
      const suspended = command.name === "suspend-account";
      await security.suspendAccount(command.accountId, suspended, actor, purpose);
      return { account_id: command.accountId, suspended, updated: true };
    }
    case "verify-audit": {
      // Verify first: a failed integrity check must never be reported as success or overwritten.
      const checkpoint = audit.checkpoint();
      await security.auditAdminOperation(actor, purpose, "admin.audit.verify");
      return { verified: true, checkpoint_before_command_audit: checkpoint, external_anchor_checked: false };
    }
    case "overdue":
      await security.auditAdminOperation(actor, purpose, "admin.overdue");
      return { overdue_cases: security.overdue() };
    case "status": {
      const checkpoint = audit.checkpoint();
      await security.auditAdminOperation(actor, purpose, "admin.status");
      return {
        configured_mode: settings.mode, registration_configured: settings.registrationConfigured,
        live_registration_readiness: "not_checked", registration_changed: false,
        security_assessment_approval: "not_verified_by_cli", overdue_cases: security.overdue(),
        audit: { verified: true, checkpoint_before_command_audit: checkpoint, external_anchor_checked: false },
      };
    }
  }
}

/** Safe entrypoint: evidence is only output by explicit read-case; errors never echo secrets or raw error objects. */
export async function runAdmin(argv: string[], env: NodeJS.ProcessEnv = process.env, io: AdminIO = {
  stdout: text => { process.stdout.write(text); }, stderr: text => { process.stderr.write(text); },
}): Promise<number> {
  let services: AdminServices | undefined;
  try {
    const command = parseAdminArgs(argv);
    if (!command) { io.stdout(ADMIN_HELP); return 0; }
    services = openAdminServices(loadAdminSettings(env));
    if (command.name === "read-case") io.stderr("Sensitive evidence/history follows. Use a private administrator terminal; do not forward stdout to shared logs.\n");
    const result = await executeAdmin(command, services);
    io.stdout(JSON.stringify(result) + "\n");
    return 0;
  } catch (error) {
    io.stderr(error instanceof UsageError ? error.message + "\n" : "Administrator operation failed. Check private file access, keys, audit integrity, identifiers and operator procedure; no error data was printed.\n");
    return error instanceof UsageError ? 2 : 1;
  } finally {
    try { services?.close(); }
    catch { io.stderr("Administrator database cleanup failed; no internal error data was printed.\n"); return 1; }
  }
}

if (isMainModule(import.meta.url)) {
  process.exitCode = await runAdmin(process.argv.slice(2));
}
