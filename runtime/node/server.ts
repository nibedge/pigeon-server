import http, { type IncomingMessage, type ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import { mkdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { isMainModule } from "./entrypoint";
import { installSafeConsole } from "./safe-console";
import { isIP } from "node:net";
import ipaddr from "ipaddr.js";
import worker from "../../src/index";
import { auditRoute, type SecurityContext, type SecurityServices } from "../../src/security";
import type { Env } from "../../src/types";
import { SqliteKV, EntityLocks } from "./kv-sqlite";
import { LocalRateLimiter } from "./limits";
import { BURST_TIER, NORMAL_TIER } from "../../src/ratelimit";
import { Scheduler } from "./scheduler";
import { createApnsTransport } from "./apns-http2";
import { createSafeFetch, canonicalIp } from "./safe-fetch";
import { AuditStore } from "./audit-store";
import { loadConfig, type RuntimeConfig } from "./config";
import { createSecurityService } from "./security-service";
import { createSmsProviderFromEnv } from "./sms-provider";
import { DeletionLedger } from "./deletion-ledger";

// /connect: the "connect a tool to Pigeon" fallback page for browsers without the app. Static HTML, no cookies,
// no store; the query string is the third-party tool's and must not reach audit records (src/connect.ts).
const PUBLIC_PATHS = new Set(["/", "/healthz", "/ping", "/info", "/privacy", "/terms", "/support", "/docs", "/robots.txt", "/sitemap.xml", "/favicon.ico", "/favicon.png", "/apple-touch-icon.png", "/service-capabilities", "/.well-known/apple-app-site-association", "/connect"]);
const MAINLAND_PUBLIC_PAGE = /^\/(?:en(?:\/(?:privacy|terms|support|docs(?:\/[A-Za-z0-9_/-]*)?))?|privacy|terms|support|docs(?:\/[A-Za-z0-9_/-]*)?)\/?$/;
const READ_METHODS = new Set(["GET", "HEAD"]);
export function sourceContext(req: IncomingMessage, config: Pick<RuntimeConfig, "trustLocalProxy" | "publicOrigin">, pathname: string): SecurityContext {
  const peer = req.socket.remoteAddress ? canonicalIp(req.socket.remoteAddress) : null;
  const local = peer === "127.0.0.1" || peer === "::1";
  let sourceIp = peer; let sourcePort = req.socket.remotePort ?? null;
  let sourceProvenance: SecurityContext["sourceProvenance"] = "socket";
  if (config.trustLocalProxy) {
    if (!local) throw new Error("Untrusted ingress peer");
    const ip = req.headers["x-pigeon-client-ip"]; const port = req.headers["x-pigeon-client-port"];
    if (typeof ip !== "string" || !isIP(ip)) { sourceIp = null; sourcePort = null; }
    else { sourceIp = canonicalIp(ip); sourcePort = typeof port === "string" && /^\d{1,5}$/.test(port) && Number(port) > 0 && Number(port) <= 65535 ? Number(port) : null; }
    sourceProvenance = "trusted-local-proxy";
  }
  return {
    requestId: randomUUID(), startedAt: Date.now(), sourceIp, sourcePort, sourceProvenance,
    ...(sourcePort === null ? { sourcePortUnavailableReason: "not_observed_at_trusted_ingress" } : {}),
    destination: config.publicOrigin, method: req.method ?? "GET", route: auditRoute(pathname),
  };
}
export function isAllowedSource(source: string | null, allowlist: string[]): boolean {
  if (!source) return false;
  try {
    const address = ipaddr.parse(canonicalIp(source));
    return allowlist.some(value => {
      if (!value.includes("/")) return canonicalIp(value) === address.toString();
      const [network, prefix] = ipaddr.parseCIDR(value);
      return address.kind() === network.kind() && address.match(network as never, prefix);
    });
  } catch { return false; }
}
function respond(res: ServerResponse, status: number, body: object): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }); res.end(JSON.stringify(body));
}

/** Metadata-only operational output. Never log the original error object or a request URL. */
function operational(action: string, outcome: string): void { process.stderr.write(JSON.stringify({ at: new Date().toISOString(), action, outcome }) + "\n"); }

export function createRuntime(config: RuntimeConfig, options: { security?: SecurityServices & { close?(): void; purgeExpired?(): number }; startScheduler?: boolean; transport?: ReturnType<typeof createApnsTransport> } = {}) {
  if (config.mode === "production" && existsSync(join(config.dataDir, "RESTORE_REVIEW_REQUIRED"))) throw new Error("Restored data requires deletion reconciliation and review before production");
  mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
  const kv = new SqliteKV(join(config.dataDir, "business.sqlite"));
  const audit = new AuditStore(join(config.dataDir, "audit.sqlite"), config.auditKey);
  const ledger = new DeletionLedger(config.ledgerDir, config.dataKey);
  const sms = options.security ? undefined : createSmsProviderFromEnv(process.env);
  if (config.identityVerificationEnabled && !sms && !options.security) { kv.close(); audit.close(); ledger.close(); throw new Error("Identity verification requires a configured verification provider"); }
  const security = options.security ?? createSecurityService({ filename: join(config.dataDir, "security.sqlite"), encryptionKey: config.dataKey, audit: (event, context) => audit.append(event, context), origin: config.publicOrigin, registrationEnabled: config.registrationEnabled, identityVerificationEnabled: config.identityVerificationEnabled, groupsEnabled: config.groupsEnabled, sms, smsDailyLimit: config.smsDailyLimit, smsMonthlyLimit: config.smsMonthlyLimit, recordDeletion: entry => ledger.record(entry) });
  const transport = options.transport ?? createApnsTransport();
  const locks = new EntityLocks();
  const env: Env = {
    PIGEON_KV: kv.asNamespace(), APNS_KEY_P8: config.apnsKey, APNS_KEY_ID: config.apnsKeyId, APNS_TEAM_ID: config.apnsTeamId,
    APNS_TOPIC: config.apnsTopic, GIT_COMMIT: config.gitCommit, DEPLOYMENT_REGION: "mainland", PUBLIC_ORIGIN: config.publicOrigin,
    APNS_FETCH: transport.fetch,
    OUTBOUND_FETCH: createSafeFetch({ forbiddenAddresses: config.forbiddenAddresses, forbiddenHosts: [new URL(config.publicOrigin).hostname, "nfo.im"] }),
    // Same two tiers as wrangler.toml (src/ratelimit.ts NORMAL_TIER / BURST_TIER, src/push.ts countPush): the first `ring`
    // pushes a minute alert normally, the rest up to `max` are delivered silently, beyond that 429. Each *_HARD limiter only
    // counts pushes past `ring`, so it holds max - ring. High-volume (personal channels with policy.burst) counts separately.
    RL_PUSH: new LocalRateLimiter(NORMAL_TIER.ring), RL_PUSH_HARD: new LocalRateLimiter(NORMAL_TIER.max - NORMAL_TIER.ring),
    RL_PUSH_BURST: new LocalRateLimiter(BURST_TIER.ring), RL_PUSH_BURST_HARD: new LocalRateLimiter(BURST_TIER.max - BURST_TIER.ring),
    RL_IP: new LocalRateLimiter(30), RL_ACCOUNT: new LocalRateLimiter(20), RL_TOKEN: new LocalRateLimiter(1), SECURITY: security,
    WITH_MUTATION_LOCK: (key, work) => locks.run(key, work),
  };
  const cronContext = (): SecurityContext => ({ requestId: randomUUID(), startedAt: Date.now(), sourceIp: null, sourcePort: null, sourceProvenance: "scheduled", sourcePortUnavailableReason: "not_network_request", destination: config.publicOrigin, method: "SCHEDULED", route: "/scheduled" });
  const scheduledWorker = {
    async scheduled(event: ScheduledController, original: Env, context: ExecutionContext) {
      const metadata = cronContext(); const pending: Promise<unknown>[] = [];
      await audit.append({ action: "scheduler.started", outcome: "started" }, metadata);
      const local = { ...original, SECURITY_CONTEXT: metadata };
      try {
        await worker.scheduled(event, local, { ...context, waitUntil(p: Promise<unknown>) { pending.push(p); } } as ExecutionContext);
        await Promise.all(pending); await audit.append({ action: "scheduler.completed", outcome: "completed" }, metadata);
      } catch { await audit.append({ action: "scheduler.failed", outcome: "failed" }, metadata); throw new Error("Scheduled task failed"); }
    },
  };
  const scheduler = new Scheduler(scheduledWorker, env, () => operational("scheduler", "failed"));
  let shuttingDown = false;
  const server = http.createServer({ maxHeaderSize: 16 * 1024, requestTimeout: 30_000, headersTimeout: 10_000 }, async (req, res) => {
    if (shuttingDown) { respond(res, 503, { error: "service_restarting" }); return; }
    let context: SecurityContext | undefined;
    try {
      if (!req.url?.startsWith("/") || req.url.startsWith("//")) { respond(res, 400, { error: "invalid_request_target" }); return; }
      const url = new URL(req.url, config.publicOrigin);
      context = sourceContext(req, config, url.pathname);
      if (url.pathname === "/healthz" && READ_METHODS.has(req.method ?? "GET")) {
        respond(res, 200, { status: "ok", mode: config.mode, registration_enabled: config.registrationEnabled, identity_verification_enabled: config.identityVerificationEnabled, groups_enabled: config.groupsEnabled, region: "mainland" }); return;
      }
      const publicRead = READ_METHODS.has(req.method ?? "GET") && (PUBLIC_PATHS.has(url.pathname) || MAINLAND_PUBLIC_PAGE.test(url.pathname)) && !req.headers.authorization;
      if (!publicRead && (context.sourceIp === null || (config.mode === "review" && !isAllowedSource(context.sourceIp, config.reviewAllowlist)))) {
        await audit.append({ action: "ingress.denied", outcome: "denied", reasonCode: "review_or_source_unavailable", status: 503 }, context);
        respond(res, 503, { error: "mainland_service_under_review", message: "大陆服务尚在验证，暂未向公众开放。" }); return;
      }
      const headers = new Headers();
      for (const [name, value] of Object.entries(req.headers)) {
        if (value === undefined || ["host", "connection", "transfer-encoding", "content-length", "forwarded"].includes(name) || name.startsWith("x-forwarded-") || name.startsWith("x-pigeon-client-") || name.startsWith("cf-")) continue;
        headers.set(name, Array.isArray(value) ? value.join(", ") : value);
      }
      if (context.sourceIp) headers.set("cf-connecting-ip", context.sourceIp);
      const controller = new AbortController();
      req.once("aborted", () => controller.abort()); res.once("close", () => { if (!res.writableEnded) controller.abort(); });
      const hasBody = !["GET", "HEAD"].includes(req.method ?? "GET");
      const declared = Number(req.headers["content-length"] ?? 0);
      if (declared > 1024 * 1024) { respond(res, 413, { error: "body_too_large" }); req.resume(); return; }
      let bytes = 0; let inputEnded = false;
      const input = hasBody ? new ReadableStream<Uint8Array>({
        start(output) {
          req.on("data", (chunk: Buffer) => { if (inputEnded) return; bytes += chunk.length; if (bytes > 1024 * 1024) { inputEnded = true; output.error(new Error("Request body too large")); req.resume(); controller.abort(); return; } output.enqueue(Uint8Array.from(chunk)); if ((output.desiredSize ?? 0) <= 0) req.pause(); });
          req.once("end", () => { if (!inputEnded) { inputEnded = true; output.close(); } }); req.once("error", () => { if (!inputEnded) { inputEnded = true; output.error(new Error("Request stream failed")); } });
        }, pull() { req.resume(); }, cancel() { inputEnded = true; req.resume(); },
      }) : undefined;
      const request = new Request(url, { method: req.method, headers, body: input, signal: controller.signal, ...(input ? { duplex: "half" } : {}) } as RequestInit);
      const result = await worker.fetch(request, { ...env, SECURITY_CONTEXT: context });
      const outgoing = Object.fromEntries(result.headers.entries()); outgoing["x-content-type-options"] = "nosniff";
      res.writeHead(result.status, outgoing);
      if (!result.body || req.method === "HEAD") { res.end(); await result.body?.cancel(); return; }
      const reader = result.body.getReader();
      for (;;) {
        const chunk = await reader.read(); if (chunk.done) break;
        if (!res.write(Buffer.from(chunk.value))) await new Promise<void>(resolve => { const done = () => { res.off("drain", done); res.off("close", done); resolve(); }; res.once("drain", done); res.once("close", done); });
        if (res.destroyed) { await reader.cancel(); break; }
      }
      res.end();
    } catch {
      operational("request", "failed");
      if (!res.headersSent) respond(res, 503, { error: "service_temporarily_unavailable" }); else res.destroy();
    }
  });
  server.maxRequestsPerSocket = 1000; server.keepAliveTimeout = 5000;
  server.on("clientError", (_error, socket) => { socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n"); });
  const maintenance = setInterval(() => {
    try { kv.purgeExpired(); audit.purgeExpired(); ledger.purgeExpired(); security.purgeExpired?.(); }
    catch { operational("retention_maintenance", "failed"); }
  }, 60_000); maintenance.unref();
  return { server, env, kv, audit, security, ledger, locks,
    async listen() {
      await audit.append({ action: "runtime.started", outcome: "completed" }, cronContext());
      await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(config.port, config.bindHost, () => { server.off("error", reject); resolve(); }); });
      if (options.startScheduler !== false) scheduler.start();
    },
    async close() {
      shuttingDown = true; clearInterval(maintenance);
      await new Promise<void>(resolve => { server.close(() => resolve()); server.closeIdleConnections(); const timer = setTimeout(() => server.closeAllConnections(), 15_000); timer.unref(); });
      await scheduler.stop(); await transport.close();
      try { await audit.append({ action: "runtime.stopped", outcome: "completed" }, cronContext()); } finally { security.close?.(); kv.close(); audit.close(); ledger.close(); }
    },
  };
}

if (isMainModule(import.meta.url)) {
  installSafeConsole();
  try {
    const config = loadConfig(); const runtime = createRuntime(config); await runtime.listen();
    operational("runtime", config.mode === "review" ? "review_only" : "started");
    let stopping = false;
    for (const signal of ["SIGTERM", "SIGINT"] as const) process.on(signal, () => { if (stopping) return; stopping = true; void runtime.close().then(() => process.exit(0), () => process.exit(1)); });
  } catch { operational("startup", "failed_check_configuration_and_secret_files"); process.exitCode = 1; }
}
