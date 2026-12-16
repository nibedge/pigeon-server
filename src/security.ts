import type { Report } from "./types";

/** Populated by the trusted runtime, never from a client-supplied audit header. */
export interface SecurityContext {
  requestId: string;
  startedAt: number;
  sourceIp: string | null;
  sourcePort: number | null;
  sourceProvenance: "socket" | "trusted-local-proxy" | "scheduled";
  sourcePortUnavailableReason?: string;
  destination: string;
  method: string;
  route: string;
  actorId?: string;
}

/** No URLs, credentials, device tokens, message bodies or arbitrary request values. */
export interface SecurityEvent {
  action: string;
  outcome: "started" | "allowed" | "denied" | "completed" | "failed";
  accountId?: string;
  channelId?: string;
  messageId?: string;
  reportId?: string;
  contentKind?: "plaintext" | "ciphertext" | "retraction";
  status?: number;
  reasonCode?: string;
  delivered?: number;
  durationMs?: number;
}

export interface IdentityStatus {
  verified: boolean;
  suspended: boolean;
  accountKnown?: boolean;
  lifecycle?: "active" | "provisioning" | "deleting" | "unknown";
  deleting?: boolean;
  method?: "mobile_phone";
  verifiedAt?: number;
  phoneSuffix?: string;
  policyVersion?: string;
}

/** Mainland-only services; absent in the existing overseas Worker. */
export interface SecurityServices {
  readonly groupsEnabled: boolean;
  audit(event: SecurityEvent, context?: SecurityContext): Promise<void>;
  registration(body: Record<string, unknown>, context?: SecurityContext): Promise<string | undefined | Response>;
  createAnonymousAccount(accountId: string, context?: SecurityContext): Promise<void>;
  cancelAccountCreation(accountId: string): Promise<void>;
  handleIdentityRequest(request: Request, accountId: string, operation: string | undefined, context?: SecurityContext): Promise<Response>;
  bindIdentity(accountId: string, registrationId: string): Promise<void>;
  cancelRegistration(accountId: string, registrationId: string): Promise<void>;
  identityStatus(accountId: string): Promise<IdentityStatus>;
  deleteIdentity(accountId: string, context?: SecurityContext): Promise<void>;
  storeReport(report: Report, context?: SecurityContext): Promise<void>;
  reportsFor(accountId: string): Promise<unknown[]>;
  appealReport(accountId: string, reportId: string, reason: string, context?: SecurityContext): Promise<boolean>;
  handleRequest(request: Request, context?: SecurityContext): Promise<Response | null>;
  assertPublishing(accountId: string, context?: SecurityContext): Promise<boolean>;
  assertGroupAccess(accountId: string, context?: SecurityContext): Promise<boolean>;
}

export class SecurityUnavailable extends Error {
  constructor() { super("Required security service unavailable"); this.name = "SecurityUnavailable"; }
}

/** Keep route names finite; path-style pushes can contain credentials and private text. */
export function auditRoute(pathname: string): string {
  const segments = pathname.split("/").filter(Boolean);
  const head = segments[0] ?? "";
  if (["", "healthz", "ping", "info", "privacy", "terms", "support", "service-capabilities"].includes(head)) return `/${head}`;
  if (head === "identity") return ["sms", "verify"].includes(segments[1] ?? "") ? `/identity/${segments[1]}` : "/identity/:unknown";
  if (head === "account") {
    if (segments.length === 1) return "/account";
    const operations = new Set(["channels", "devices", "prefs", "invites", "members", "messages", "report", "reports", "block", "unblock", "tokens", "watches", "ack", "encryption", "keys", "read-through", "live", "identity", "sms", "verify", "key", "key-status", "key-restore", "key-grace"]);
    return segments.slice(0, 7).map((s, i) => i === 0 ? "/account" : operations.has(s) ? s : ":id").join("/");
  }
  if (["push", "hook", "heartbeat", "action", "actions", "ack", "invite", "mcp", "robot", "alertmanager", "selftest"].includes(head)) return `/${head}/:resource`;
  return "/:push-or-unknown";
}
