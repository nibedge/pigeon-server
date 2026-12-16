import Database from "better-sqlite3";
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, chmodSync } from "node:fs";
import { dirname } from "node:path";
import type { IdentityStatus, SecurityContext, SecurityEvent, SecurityServices } from "../../src/security";
import type { Report } from "../../src/types";
import { fail, ok, tooMany } from "../../src/respond";
import { readBodyText } from "../../src/body";
import { APNS_NOTICE, mainlandPage, POLICY_VERSION, REGISTRATION_NOTICE } from "./mainland-pages";
import type { SmsVerificationProvider } from "./sms-provider";

export interface SecurityServiceOptions {
  filename: string;
  encryptionKey: Buffer;
  audit: (event: SecurityEvent, context?: SecurityContext) => Promise<void>;
  origin: string;
  registrationEnabled: boolean;
  identityVerificationEnabled?: boolean;
  groupsEnabled?: boolean;
  sms?: SmsVerificationProvider;
  smsDailyLimit?: number;
  smsMonthlyLimit?: number;
  recordDeletion?: (entry: { accountId: string; deletedAt: number }) => Promise<void>;
  clock?: () => number;
}
interface Challenge { account_id: string | null; purpose: string; policy_version: string; id: string; phone_hash: string; phone: string; expires_at: number; attempts: number; state: string; receipt: string | null }
interface Registration { account_id: string | null; purpose: string; policy_version: string; consumed_by: string | null; token_hash: string; phone_hash: string; phone: string; verified_at: number; expires_at: number; used_at: number | null; receipt: string }
interface Identity { receipt: string; binding_state: string; account_id: string; phone_hash: string; phone: string; verified_at: number; policy_version: string; suspended: number; deleted_at: number | null }
interface Case { id: string; reporter_id: string; channel_id: string; owner_id: string; created_at: number; updated_at: number; status: string; payload: string; response: string | null; closed_at: number | null; hold_until: number | null; due_at: number }
const DAY = 86_400_000;
const tokenHash = (s: string) => createHash("sha256").update(s).digest("hex");
const identifier = (s: string) => /^[A-Za-z0-9_-]{1,128}$/.test(s);

export function afterSixMonths(at: number): number {
  const d = new Date(at); const day = d.getUTCDate();
  d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() + 6);
  const end = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, end));
  return d.getTime() + DAY;
}

export class SecurityService implements SecurityServices {
  readonly db: Database.Database;
  private readonly clock: () => number;
  private readonly key: Buffer;
  readonly registrationEnabled: boolean;
  readonly identityVerificationEnabled: boolean;
  readonly groupsEnabled: boolean;
  constructor(private readonly options: SecurityServiceOptions) {
    if (options.encryptionKey.length !== 32) throw new Error("Security data key must contain 32 bytes");
    this.key = Buffer.from(options.encryptionKey); this.clock = options.clock ?? Date.now;
    this.registrationEnabled = options.registrationEnabled;
    this.identityVerificationEnabled = options.identityVerificationEnabled === true && !!options.sms;
    this.groupsEnabled = options.groupsEnabled === true;
    if (new URL(options.origin).protocol !== "https:") throw new Error("Mainland origin requires HTTPS");
    if (options.filename !== ":memory:") mkdirSync(dirname(options.filename), { recursive: true, mode: 0o700 });
    this.db = new Database(options.filename);
    if (options.filename !== ":memory:") chmodSync(options.filename, 0o600);
    this.db.pragma("journal_mode = WAL"); this.db.pragma("synchronous = FULL"); this.db.pragma("busy_timeout = 5000");
    const version = this.db.pragma("user_version", { simple: true }) as number;
    if (version > 2) { this.db.close(); throw new Error("Unsupported security database version"); }
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS challenges(id TEXT PRIMARY KEY,phone_hash TEXT NOT NULL,phone TEXT NOT NULL,created_at INTEGER NOT NULL,expires_at INTEGER NOT NULL,attempts INTEGER NOT NULL DEFAULT 0,state TEXT NOT NULL,receipt TEXT);
      CREATE INDEX IF NOT EXISTS challenge_phone ON challenges(phone_hash,created_at);
      CREATE TABLE IF NOT EXISTS registrations(token_hash TEXT PRIMARY KEY,phone_hash TEXT NOT NULL,phone TEXT NOT NULL,verified_at INTEGER NOT NULL,expires_at INTEGER NOT NULL,used_at INTEGER,receipt TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS identities(account_id TEXT PRIMARY KEY,phone_hash TEXT NOT NULL,phone TEXT NOT NULL,verified_at INTEGER NOT NULL,policy_version TEXT NOT NULL,suspended INTEGER NOT NULL DEFAULT 0,deleted_at INTEGER,delete_after INTEGER,receipt TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS identity_phone ON identities(phone_hash);
      CREATE TABLE IF NOT EXISTS counters(bucket TEXT PRIMARY KEY,count INTEGER NOT NULL,expires_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS cases(id TEXT PRIMARY KEY,reporter_id TEXT NOT NULL,channel_id TEXT NOT NULL,owner_id TEXT NOT NULL,dedupe TEXT NOT NULL UNIQUE,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,status TEXT NOT NULL,payload TEXT NOT NULL,response TEXT,closed_at INTEGER,hold_until INTEGER,due_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS cases_reporter ON cases(reporter_id,updated_at);
      CREATE TABLE IF NOT EXISTS case_history(id TEXT PRIMARY KEY,case_id TEXT NOT NULL,at INTEGER NOT NULL,actor TEXT NOT NULL,action TEXT NOT NULL,note TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS deletion_ledger(account_id TEXT PRIMARY KEY,deleted_at INTEGER NOT NULL,delete_after INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS compliance_actions(id TEXT PRIMARY KEY,at INTEGER NOT NULL,kind TEXT NOT NULL,actor TEXT NOT NULL,request_id TEXT NOT NULL,details TEXT NOT NULL,delete_after INTEGER NOT NULL);

    `);
    // A stable encrypted sentinel prevents a mistyped data key from creating mixed-key data.
    this.db.exec("CREATE TABLE IF NOT EXISTS security_meta(key TEXT PRIMARY KEY,value TEXT NOT NULL)");
    try {
      const sentinel = this.db.prepare("SELECT value FROM security_meta WHERE key='key-check'").get() as { value: string } | undefined;
      if (sentinel) {
        if (this.open<string>(sentinel.value, "key-check") !== "pigeon-security-v1") throw new Error("Wrong security key");
      } else {
        // Migration from the initial unreleased runtime also authenticates existing ciphertext.
        for (const table of ["identities", "registrations", "challenges"]) {
          const row = this.db.prepare(`SELECT phone FROM ${table} LIMIT 1`).get() as { phone: string } | undefined;
          if (row) this.open(row.phone, "phone");
        }
        const row = this.db.prepare("SELECT id,payload FROM cases LIMIT 1").get() as { id: string; payload: string } | undefined;
        if (row) this.open(row.payload, `case:${row.id}`);
        const action = this.db.prepare("SELECT actor FROM compliance_actions LIMIT 1").get() as { actor: string } | undefined;
        if (action) this.open(action.actor, "operator");
        this.db.prepare("INSERT INTO security_meta VALUES('key-check',?)").run(this.seal("pigeon-security-v1", "key-check"));
      }
    } catch { this.db.close(); this.key.fill(0); throw new Error("Security database key verification failed"); }
    // Migration happens only after authenticating the existing encrypted sentinel.
    this.db.transaction(() => {
      const add = (table: string, column: string, declaration: string) => {
        const columns = this.db.pragma(`table_info(${table})`) as { name: string }[];
        if (!columns.some(c => c.name === column)) this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${declaration}`);
      };
      for (const table of ["challenges", "registrations"]) {
        add(table, "account_id", "TEXT"); add(table, "purpose", "TEXT NOT NULL DEFAULT 'account_registration'");
        add(table, "policy_version", "TEXT NOT NULL DEFAULT ''");
      }
      add("registrations", "consumed_by", "TEXT");
      add("identities", "binding_state", "TEXT NOT NULL DEFAULT 'active'");
      this.db.exec("CREATE TABLE IF NOT EXISTS account_controls(account_id TEXT PRIMARY KEY,lifecycle TEXT NOT NULL,suspended INTEGER NOT NULL DEFAULT 0,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,deleted_at INTEGER,delete_after INTEGER)");
      if (version < 2) {
        // Only previous verified/deleted identities establish known accounts. Missing rows are NOT anonymous consent.
        this.db.exec("INSERT OR IGNORE INTO account_controls(account_id,lifecycle,suspended,created_at,updated_at,deleted_at,delete_after) SELECT account_id,CASE WHEN deleted_at IS NULL THEN 'active' ELSE 'deleting' END,suspended,verified_at,verified_at,deleted_at,delete_after FROM identities");
      }
      const controlColumns = this.db.prepare("PRAGMA table_info(account_controls)").all() as { name: string }[];
      if (!controlColumns.some(c => c.name === "policy_version")) this.db.exec("ALTER TABLE account_controls ADD COLUMN policy_version TEXT");
      if (!controlColumns.some(c => c.name === "apns_consent")) this.db.exec("ALTER TABLE account_controls ADD COLUMN apns_consent INTEGER");
      this.db.pragma("user_version = 2");
    })();
  }
  private seal(value: unknown, purpose: string): string {
    const iv = randomBytes(12); const cipher = createCipheriv("aes-256-gcm", this.key, iv); cipher.setAAD(Buffer.from(purpose));
    const data = Buffer.concat([cipher.update(JSON.stringify(value), "utf8"), cipher.final()]);
    return ["v1", iv.toString("base64"), cipher.getAuthTag().toString("base64"), data.toString("base64")].join(".");
  }
  private open<T>(sealed: string, purpose: string): T {
    const [version, iv, tag, bytes] = sealed.split(".");
    if (version !== "v1" || !iv || !tag || !bytes) throw new Error("Invalid encrypted record");
    const decipher = createDecipheriv("aes-256-gcm", this.key, Buffer.from(iv, "base64")); decipher.setAAD(Buffer.from(purpose)); decipher.setAuthTag(Buffer.from(tag, "base64"));
    return JSON.parse(Buffer.concat([decipher.update(Buffer.from(bytes, "base64")), decipher.final()]).toString("utf8")) as T;
  }
  private digest(value: string): string { return createHmac("sha256", this.key).update(value).digest("hex"); }
  audit(event: SecurityEvent, context?: SecurityContext): Promise<void> { return this.options.audit(event, context); }
  private consent(body: Record<string, unknown>): boolean { return body.privacy_version === POLICY_VERSION && body.accept_privacy === true && body.accept_apns === true; }
  private async json(request: Request): Promise<Record<string, unknown> | null> {
    try { const parsed: unknown = JSON.parse(await readBodyText(request, 4096)); return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null; } catch { return null; }
  }
  async handleRequest(request: Request, context?: SecurityContext): Promise<Response | null> {
    const path = new URL(request.url).pathname;
    if (["GET", "HEAD"].includes(request.method)) {
      if (path === "/service-capabilities") return ok({ region: "cn-mainland", registration_enabled: this.registrationEnabled, identity_verification: "mobile_phone", identity_verification_scope: "group", identity_verification_enabled: this.identityVerificationEnabled, groups_enabled: this.groupsEnabled, policy_version: POLICY_VERSION, privacy_url: `${this.options.origin}/privacy`, terms_url: `${this.options.origin}/terms`, registration_notice: REGISTRATION_NOTICE, apns_notice: APNS_NOTICE, reports: true });
      const page = path === "/" && request.headers.has("authorization") ? null : mainlandPage(path, this.registrationEnabled); if (page) return page;
    }
    if (path !== "/identity/sms" && path !== "/identity/verify") return null;
    if (request.method !== "POST") return fail(405, "请使用 POST");
    if (!this.registrationEnabled || !this.identityVerificationEnabled) return fail(503, "手机号验证暂未开放");
    if (!context?.sourceIp) return fail(503, "无法验证请求入口，请稍后再试");
    const body = await this.json(request); if (!body) return fail(400, "请求格式不正确");
    return path.endsWith("/sms") ? this.sendSms(body, context) : this.verifySms(body, context);
  }
  private takeLimit(bucket: string, limit: number, expires: number): boolean {
    if (limit <= 0) return false;
    const current = this.db.prepare("SELECT count,expires_at FROM counters WHERE bucket=?").get(bucket) as { count: number; expires_at: number } | undefined;
    const count = current && current.expires_at > this.clock() ? current.count : 0;
    if (count >= limit) return false;
    this.db.prepare("INSERT INTO counters VALUES(?,?,?) ON CONFLICT(bucket) DO UPDATE SET count=excluded.count,expires_at=excluded.expires_at").run(bucket, count + 1, expires);
    return true;
  }
  private async sendSms(body: Record<string, unknown>, context: SecurityContext, accountId: string | null = null): Promise<Response> {
    if (!this.consent(body)) return fail(400, "请阅读并确认本服务的隐私政策和 Apple 推送说明");
    const phone = typeof body.phone === "string" ? body.phone.replace(/^\+86/, "").trim() : "";
    if (!/^1[3-9]\d{9}$/.test(phone)) return fail(400, "请输入有效的中国大陆手机号");
    const phoneHash = this.digest(`phone:${phone}`); const now = this.clock();
    const latest = this.db.prepare("SELECT created_at FROM challenges WHERE phone_hash=? ORDER BY created_at DESC LIMIT 1").get(phoneHash) as { created_at: number } | undefined;
    if (latest && now - latest.created_at < 60_000) return tooMany("请稍后再获取验证码", Math.ceil((60_000 - (now - latest.created_at)) / 1000));
    const local = new Date(now + 8 * 3600_000).toISOString(); const day = local.slice(0, 10); const month = local.slice(0, 7);
    const limits = this.db.transaction(() => {
      const checks: [string, number, number][] = [
        [`ip:${this.digest(context.sourceIp!)}:${Math.floor(now / 3600_000)}`, 10, now + 3600_000],
        [`phone:${phoneHash}:${day}`, 5, now + DAY],
        [`global-day:${day}`, this.options.smsDailyLimit ?? 20, now + DAY],
        [`global-month:${month}`, this.options.smsMonthlyLimit ?? 200, now + 32 * DAY],
      ];
      for (const [key, limit, expires] of checks) if (!this.takeLimit(key, limit, expires)) throw new Error("limit");
    });
    try { limits(); } catch { return tooMany("验证码请求已达到限额，请稍后再试", 3600); }
    const challenge = randomUUID();
    this.db.transaction(() => {
      this.db.prepare("UPDATE challenges SET state='cancelled' WHERE phone_hash=? AND state IN ('sending','pending','checking')").run(phoneHash);
      this.db.prepare("INSERT INTO challenges(id,phone_hash,phone,created_at,expires_at,state,account_id,purpose,policy_version) VALUES(?,?,?,?,?,'sending',?,?,?)").run(challenge, phoneHash, this.seal(phone, "phone"), now, now + 300_000, accountId, accountId ? "group_access" : "account_registration", POLICY_VERSION);
    })();
    await this.audit({ action: "identity.sms", outcome: "started" }, context);
    try {
      const receipt = await this.options.sms!.send(phone, challenge);
      const saved = this.db.prepare("UPDATE challenges SET state='pending',receipt=? WHERE id=? AND state='sending'").run(this.seal(receipt, "sms-receipt"), challenge);
      if (saved.changes !== 1) throw new Error("SMS challenge was superseded");
      await this.audit({ action: "identity.sms", outcome: "completed" }, context);
      return ok({ challenge_id: challenge, expires_in: 300, retry_after: 60 });
    } catch {
      this.db.prepare("UPDATE challenges SET state='failed' WHERE id=?").run(challenge);
      await this.audit({ action: "identity.sms", outcome: "failed", reasonCode: "provider_failed" }, context);
      return fail(503, "验证码暂时无法发送，请稍后再试");
    }
  }
  private async verifySms(body: Record<string, unknown>, context: SecurityContext, accountId: string | null = null): Promise<Response> {
    const id = typeof body.challenge_id === "string" ? body.challenge_id : ""; const code = typeof body.code === "string" ? body.code : "";
    if (!identifier(id) || !/^\d{6}$/.test(code)) return fail(400, "验证码或请求格式不正确");
    const challenge = this.db.prepare("SELECT * FROM challenges WHERE id=?").get(id) as Challenge | undefined;
    if (!challenge || challenge.account_id !== accountId || challenge.purpose !== (accountId ? "group_access" : "account_registration") || challenge.policy_version !== POLICY_VERSION || challenge.expires_at <= this.clock() || challenge.state !== "pending" || challenge.attempts >= 5) return fail(400, "验证码已失效，请重新获取");
    const reserved = this.db.prepare("UPDATE challenges SET attempts=attempts+1,state='checking' WHERE id=? AND state='pending' AND attempts<5 AND expires_at>?").run(id, this.clock());
    if (reserved.changes !== 1) return fail(409, "正在验证，请稍后再试");
    await this.audit({ action: "identity.verify", outcome: "started" }, context);
    try {
      const result = await this.options.sms!.check(this.open<string>(challenge.phone, "phone"), id, code);
      if (!result.passed || challenge.expires_at <= this.clock()) {
        this.db.prepare("UPDATE challenges SET state='pending' WHERE id=? AND state='checking'").run(id);
        await this.audit({ action: "identity.verify", outcome: "denied", reasonCode: "invalid_or_expired_code" }, context);
        return fail(400, "验证码不正确或已失效");
      }
      if (accountId && !await this.assertPublishing(accountId)) throw new Error("Account unavailable");
      const token = randomBytes(32).toString("base64url"); const now = this.clock();
      this.db.transaction(() => {
        const used = this.db.prepare("UPDATE challenges SET state='used' WHERE id=? AND state='checking' AND expires_at>?").run(id, now);
        if (used.changes !== 1) throw new Error("SMS challenge was superseded or consumed");
        this.db.prepare("INSERT INTO registrations(token_hash,phone_hash,phone,verified_at,expires_at,used_at,receipt,account_id,purpose,policy_version) VALUES(?,?,?,?,?,NULL,?,?,?,?)").run(tokenHash(token), challenge.phone_hash, challenge.phone, now, now + 600_000, this.seal({ send: challenge.receipt, check: result.reference, consentVersion: POLICY_VERSION, apnsConsent: true }, "verification-receipt"), accountId, accountId ? "group_access" : "account_registration", POLICY_VERSION);
      })();
      await this.audit({ action: "identity.verify", outcome: "completed" }, context);
      return ok({ ...(accountId ? { identity_token: token } : { registration_token: token }), expires_in: 600 });
    } catch {
      this.db.prepare("UPDATE challenges SET state=CASE WHEN state='checking' THEN 'pending' ELSE state END WHERE id=?").run(id);
      await this.audit({ action: "identity.verify", outcome: "failed", reasonCode: "provider_or_storage_failed" }, context);
      return fail(503, "验证服务暂时不可用，请稍后再试");
    }
  }
  async registration(body: Record<string, unknown>): Promise<string | undefined | Response> {
    if (!this.registrationEnabled) return fail(503, "中国大陆服务暂未开放注册");
    if (!this.consent(body)) return fail(400, "请确认当前隐私政策及 Apple 推送说明");
    if (body.registration_token === undefined) return undefined;
    if (!this.identityVerificationEnabled) return fail(503, "手机号验证暂未开放");
    if (typeof body.registration_token !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(body.registration_token)) return fail(403, "请先完成手机号验证");
    const hash = tokenHash(body.registration_token);
    const row = this.db.prepare("SELECT * FROM registrations WHERE token_hash=? AND expires_at>? AND used_at IS NULL").get(hash, this.clock()) as Registration | undefined;
    if (!row || row.account_id !== null || row.purpose !== "account_registration" || row.policy_version !== POLICY_VERSION) return fail(403, "手机号验证已失效，请重新验证");
    const count = this.db.prepare("SELECT COUNT(*) AS n FROM identities WHERE phone_hash=? AND deleted_at IS NULL").get(row.phone_hash) as { n: number };
    const banned = this.db.prepare("SELECT 1 FROM identities WHERE phone_hash=? AND suspended=1 LIMIT 1").get(row.phone_hash);
    if (count.n >= 3 || banned) return fail(403, "此手机号暂不能创建新账号，请联系支持");
    return hash;
  }
  async bindIdentity(accountId: string, registrationId: string): Promise<void> {
    if (!identifier(accountId)) throw new Error("Invalid account identity");
    this.db.transaction(() => {
      const r = this.db.prepare("SELECT * FROM registrations WHERE token_hash=? AND expires_at>? AND used_at IS NULL").get(registrationId, this.clock()) as Registration | undefined;
      if (!r || r.account_id !== null || r.purpose !== "account_registration" || r.policy_version !== POLICY_VERSION) throw new Error("Registration proof already consumed or expired");
      const count = this.db.prepare("SELECT COUNT(*) AS n FROM identities WHERE phone_hash=? AND deleted_at IS NULL").get(r.phone_hash) as { n: number };
      if (count.n >= 3 || this.db.prepare("SELECT 1 FROM identities WHERE phone_hash=? AND suspended=1 LIMIT 1").get(r.phone_hash)) throw new Error("Registration not permitted");
      this.db.prepare("UPDATE registrations SET used_at=?,consumed_by=? WHERE token_hash=?").run(this.clock(), accountId, registrationId);
      this.db.prepare("INSERT INTO account_controls(account_id,lifecycle,created_at,updated_at,policy_version,apns_consent) VALUES(?,'active',?,?,?,1) ON CONFLICT(account_id) DO NOTHING").run(accountId, this.clock(), this.clock(), POLICY_VERSION);
      this.db.prepare("INSERT INTO identities(account_id,phone_hash,phone,verified_at,policy_version,receipt) VALUES(?,?,?,?,?,?)").run(accountId, r.phone_hash, r.phone, r.verified_at, POLICY_VERSION, r.receipt);
    })();
  }
  async cancelRegistration(accountId: string, registrationId: string): Promise<void> {
    this.db.transaction(() => {
      // A failed competing registration must not release another account's successful proof.
      const removed = this.db.prepare("DELETE FROM identities WHERE account_id=? AND receipt=(SELECT receipt FROM registrations WHERE token_hash=? AND purpose='account_registration' AND account_id IS NULL)").run(accountId, registrationId);
      if (removed.changes === 1) { this.db.prepare("UPDATE registrations SET used_at=NULL,consumed_by=NULL WHERE token_hash=?").run(registrationId); this.db.prepare("DELETE FROM account_controls WHERE account_id=?").run(accountId); }
    })();
  }
  async identityStatus(accountId: string): Promise<IdentityStatus> {
    const control = this.db.prepare("SELECT lifecycle,suspended FROM account_controls WHERE account_id=?").get(accountId) as { lifecycle: "active" | "provisioning" | "deleting"; suspended: number } | undefined;
    if (!control) return { verified: false, suspended: false, accountKnown: false, lifecycle: "unknown" };
    const base = { verified: false, suspended: control.suspended === 1, accountKnown: true, lifecycle: control.lifecycle, ...(control.lifecycle === "deleting" ? { deleting: true } : {}) };
    const row = this.db.prepare("SELECT * FROM identities WHERE account_id=?").get(accountId) as Identity | undefined;
    if (control.lifecycle !== "active" || !row || row.deleted_at !== null || row.binding_state !== "active") return base;
    return { ...base, verified: true, method: "mobile_phone", verifiedAt: row.verified_at, phoneSuffix: this.open<string>(row.phone, "phone").slice(-4), policyVersion: row.policy_version };
  }
  async assertPublishing(accountId: string): Promise<boolean> { const s = await this.identityStatus(accountId); return s.accountKnown === true && s.lifecycle === "active" && !s.suspended; }
  async assertGroupAccess(accountId: string): Promise<boolean> { const s = await this.identityStatus(accountId); return this.groupsEnabled && s.verified && s.lifecycle === "active" && !s.suspended; }
  async createAnonymousAccount(accountId: string, context?: SecurityContext): Promise<void> {
    await this.audit({ action: "account.created", outcome: "started", accountId }, context);
    this.db.prepare("INSERT INTO account_controls(account_id,lifecycle,created_at,updated_at,policy_version,apns_consent) VALUES(?,'provisioning',?,?,?,1)").run(accountId, this.clock(), this.clock(), POLICY_VERSION);
    await this.audit({ action: "account.created", outcome: "completed", accountId }, context);
    this.db.prepare("UPDATE account_controls SET lifecycle='active' WHERE account_id=? AND lifecycle='provisioning'").run(accountId);
  }
  async cancelAccountCreation(accountId: string): Promise<void> {
    this.db.prepare("UPDATE account_controls SET lifecycle='deleting',deleted_at=?,delete_after=? WHERE account_id=?").run(this.clock(), afterSixMonths(this.clock()), accountId);
  }
  async handleIdentityRequest(request: Request, accountId: string, operation: string | undefined, context?: SecurityContext): Promise<Response> {
    if (request.method !== "POST") return fail(405, "请使用 POST");
    if (!this.identityVerificationEnabled) return fail(503, "手机号验证暂未开放", { reason: "identity_verification_disabled" });
    if (!context?.sourceIp || !await this.assertPublishing(accountId)) return fail(403, "账号当前不可验证", { reason: "account_unavailable" });
    const body = await this.json(request); if (!body) return fail(400, "请求格式不正确");
    if (operation === "sms") return this.sendSms(body, context, accountId);
    if (operation === "verify") return this.verifySms(body, context, accountId);
    if (operation !== undefined) return fail(404, "没有这个接口");
    return this.bindExistingIdentity(accountId, body.identity_token, context);
  }
  private async bindExistingIdentity(accountId: string, token: unknown, context: SecurityContext): Promise<Response> {
    const response = async () => {
      const status = await this.identityStatus(accountId);
      return ok({ verified: status.verified, suspended: status.suspended, method: status.method, verified_at: status.verifiedAt, phone_suffix: status.phoneSuffix, policy_version: status.policyVersion });
    };
    if (typeof token !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(token)) return fail(403, "验证凭据无效", { reason: "identity_proof_invalid" });
    const hash = tokenHash(token);
    const read = () => this.db.prepare("SELECT * FROM registrations WHERE token_hash=?").get(hash) as Registration | undefined;
    const proof = read();
    if (!proof || proof.account_id !== accountId || proof.purpose !== "group_access" || proof.policy_version !== POLICY_VERSION || proof.expires_at <= this.clock()) return fail(403, "验证凭据无效", { reason: "identity_proof_invalid" });
    const prior = this.db.prepare("SELECT * FROM identities WHERE account_id=?").get(accountId) as Identity | undefined;
    if (prior?.binding_state === "active") {
      if (proof.used_at !== null && proof.consumed_by === accountId && prior.receipt === proof.receipt) return response();
      return fail(409, "该账号已完成验证", { reason: "identity_already_bound" });
    }
    await this.audit({ action: "identity.bind", outcome: "started", accountId }, context);
    try {
      this.db.transaction(() => {
        const p = read(); const control = this.db.prepare("SELECT lifecycle,suspended FROM account_controls WHERE account_id=?").get(accountId) as { lifecycle: string; suspended: number } | undefined;
        if (!p || p.expires_at <= this.clock() || p.account_id !== accountId || p.purpose !== "group_access" || p.policy_version !== POLICY_VERSION || (p.used_at !== null && p.consumed_by !== accountId) || !control || control.lifecycle !== "active" || control.suspended) throw new Error("Binding denied");
        const existing = this.db.prepare("SELECT binding_state,receipt FROM identities WHERE account_id=?").get(accountId) as { binding_state: string; receipt: string } | undefined;
        if (existing?.binding_state === "active" || (p.used_at !== null && existing?.receipt !== p.receipt)) throw new Error("Proof already consumed");
        const n = this.db.prepare("SELECT COUNT(*) AS n FROM identities WHERE phone_hash=? AND deleted_at IS NULL AND account_id!=?").get(p.phone_hash, accountId) as { n: number };
        if (n.n >= 3 || this.db.prepare("SELECT 1 FROM identities WHERE phone_hash=? AND suspended=1 LIMIT 1").get(p.phone_hash)) throw new Error("Phone unavailable");
        this.db.prepare("UPDATE registrations SET used_at=COALESCE(used_at,?),consumed_by=? WHERE token_hash=?").run(this.clock(), accountId, hash);
        this.db.prepare("INSERT INTO identities(account_id,phone_hash,phone,verified_at,policy_version,receipt,binding_state) VALUES(?,?,?,?,?,?,'pending') ON CONFLICT(account_id) DO UPDATE SET phone_hash=excluded.phone_hash,phone=excluded.phone,verified_at=excluded.verified_at,policy_version=excluded.policy_version,receipt=excluded.receipt,binding_state='pending'").run(accountId,p.phone_hash,p.phone,p.verified_at,POLICY_VERSION,p.receipt);
      })();
      // Pending identities never authorize group use. Audit failure retains a consumed proof for same-account retry only.
      await this.audit({ action: "identity.bind", outcome: "completed", accountId }, context);
      const changed = this.db.prepare("UPDATE identities SET binding_state='active' WHERE account_id=? AND receipt=? AND binding_state='pending' AND deleted_at IS NULL AND EXISTS(SELECT 1 FROM account_controls WHERE account_id=? AND lifecycle='active' AND suspended=0)").run(accountId, proof.receipt, accountId);
      if (changed.changes !== 1) return fail(403, "账号当前不可验证", { reason: "account_unavailable" });
      return response();
    } catch { return fail(503, "身份绑定未完成，请稍后重试", { reason: "identity_binding_unavailable" }); }
  }
  async deleteIdentity(accountId: string, context?: SecurityContext): Promise<void> {
    await this.audit({ action: "account.delete", outcome: "started", accountId }, context);
    const now = this.clock(); const until = afterSixMonths(now);
    if (!this.options.recordDeletion && this.options.filename !== ":memory:") throw new Error("Durable deletion ledger unavailable");
    if (this.options.recordDeletion) await this.options.recordDeletion({ accountId, deletedAt: now });
    this.db.transaction(() => {
      this.db.prepare("INSERT INTO account_controls(account_id,lifecycle,created_at,updated_at,deleted_at,delete_after) VALUES(?,'deleting',?,?,?,?) ON CONFLICT(account_id) DO UPDATE SET lifecycle='deleting',updated_at=excluded.updated_at,deleted_at=excluded.deleted_at,delete_after=excluded.delete_after").run(accountId, now, now, now, until);
      this.db.prepare("UPDATE challenges SET state='cancelled' WHERE account_id=?").run(accountId);
      this.db.prepare("DELETE FROM registrations WHERE account_id=?").run(accountId);
      this.db.prepare("INSERT INTO deletion_ledger VALUES(?,?,?) ON CONFLICT(account_id) DO NOTHING").run(accountId, now, until);
      this.db.prepare("UPDATE identities SET deleted_at=?,delete_after=? WHERE account_id=? AND deleted_at IS NULL").run(now, until, accountId);
    })();
  }
  async storeReport(report: Report, context?: SecurityContext): Promise<void> {
    const dedupe = this.digest(JSON.stringify([report.channelId, report.reporterId, report.messageId ?? ""]));
    const now = this.clock(); let id = "";
    await this.audit({ action: "report.received", outcome: "started", accountId: report.reporterId, channelId: report.channelId }, context);
    this.db.transaction(() => {
      // Resolve the canonical id inside the same transaction as encryption/history writes.
      const old = this.db.prepare("SELECT id FROM cases WHERE dedupe=?").get(dedupe) as { id: string } | undefined;
      id = old?.id ?? randomUUID();
      this.db.prepare("INSERT INTO cases(id,reporter_id,channel_id,owner_id,dedupe,created_at,updated_at,status,payload,due_at) VALUES(?,?,?,?,?,?,?,'open',?,?) ON CONFLICT(dedupe) DO UPDATE SET payload=excluded.payload,updated_at=excluded.updated_at,status='open',response=NULL,closed_at=NULL,due_at=excluded.due_at").run(id, report.reporterId, report.channelId, report.ownerId, dedupe, now, now, this.seal(report, `case:${id}`), now + DAY);
      this.db.prepare("INSERT INTO case_history VALUES(?,?,?,?,?,?)").run(randomUUID(), id, now, report.reporterId, "submitted", this.seal({ report }, `history:${id}`));
    })();
    await this.audit({ action: "report.received", outcome: "completed", reportId: id, accountId: report.reporterId, channelId: report.channelId }, context);
  }
  async reportsFor(accountId: string): Promise<unknown[]> {
    const rows = this.db.prepare("SELECT * FROM cases WHERE reporter_id=? ORDER BY updated_at DESC LIMIT 100").all(accountId) as Case[];
    return rows.map(r => ({ id: r.id, channel_id: r.channel_id, created_at: r.created_at, updated_at: r.updated_at, status: r.status, ...(r.response ? { resolution: this.open<string>(r.response, `response:${r.id}`) } : {}) }));
  }
  async appealReport(accountId: string, reportId: string, reason: string, context?: SecurityContext): Promise<boolean> {
    const row = this.db.prepare("SELECT * FROM cases WHERE id=? AND reporter_id=?").get(reportId, accountId) as Case | undefined;
    if (!row || !["resolved", "dismissed"].includes(row.status)) return false;
    await this.audit({ action: "report.appeal", outcome: "started", reportId, accountId }, context);
    this.db.transaction(() => {
      this.db.prepare("UPDATE cases SET status='appealed',updated_at=?,closed_at=NULL,due_at=? WHERE id=?").run(this.clock(), this.clock() + DAY, reportId);
      this.db.prepare("INSERT INTO case_history VALUES(?,?,?,?,?,?)").run(randomUUID(), reportId, this.clock(), accountId, "appealed", this.seal({ reason }, `history:${reportId}`));
    })();
    return true;
  }
  /** Administrator operations require a named operator and purpose; there is no public admin API. */
  async listCases(actor: string, purpose: string): Promise<unknown[]> {
    await this.adminAudit(actor, purpose, "case.list");
    return this.db.prepare("SELECT id,channel_id,owner_id,created_at,updated_at,status,due_at FROM cases ORDER BY updated_at DESC LIMIT 100").all();
  }
  async readCase(id: string, actor: string, purpose: string): Promise<unknown> {
    await this.adminAudit(actor, purpose, "case.read", id);
    const row = this.db.prepare("SELECT * FROM cases WHERE id=?").get(id) as Case | undefined;
    return row ? { id, status: row.status, report: this.open<Report>(row.payload, `case:${id}`), history: this.db.prepare("SELECT at,actor,action,note FROM case_history WHERE case_id=? ORDER BY at").all(id).map((r: unknown) => { const h = r as { note: string }; return { ...h, note: this.open(h.note, `history:${id}`) }; }) } : null;
  }
  private async adminAudit(actor: string, purpose: string, action: string, caseId?: string): Promise<void> {
    if (!actor.trim() || !purpose.trim()) throw new Error("A real operator and purpose are required");
    await this.audit({ action: `admin.${action}`, outcome: "started", reportId: caseId, reasonCode: "documented_operator_action" });
    const now = this.clock();
    this.db.prepare("INSERT INTO compliance_actions VALUES(?,?,?,?,?,?,?)").run(randomUUID(), now, action, this.seal(actor.trim(), "operator"), this.digest(purpose), this.seal({ purpose, caseId }, "compliance-action"), afterSixMonths(now));
  }
  async auditAdminOperation(actor: string, purpose: string, action: string): Promise<void> {
    if (!["admin.status", "admin.overdue", "admin.audit.verify"].includes(action)) throw new Error("Unsupported admin operation");
    await this.adminAudit(actor, purpose, action.slice(6));
  }
  async resolveCase(id: string, status: "reviewing" | "resolved" | "dismissed", response: string, actor: string, purpose: string): Promise<void> {
    if (!["reviewing", "resolved", "dismissed"].includes(status) || !response.trim() || response.length > 2000) throw new Error("Valid case status and a bounded explanation are required");
    if (!this.db.prepare("SELECT 1 FROM cases WHERE id=?").get(id)) throw new Error("Case not found");
    await this.adminAudit(actor, purpose, "case.resolve", id);
    this.db.transaction(() => {
      this.db.prepare("UPDATE cases SET status=?,response=?,updated_at=?,closed_at=? WHERE id=?").run(status, this.seal(response, `response:${id}`), this.clock(), status === "reviewing" ? null : this.clock(), id);
      this.db.prepare("INSERT INTO case_history VALUES(?,?,?,?,?,?)").run(randomUUID(), id, this.clock(), actor, status, this.seal({ response, purpose }, `history:${id}`));
    })();
    await this.audit({ action: "admin.case.resolve", outcome: "completed", reportId: id, reasonCode: status });
  }
  async suspendAccount(accountId: string, suspended: boolean, actor: string, purpose: string): Promise<void> {
    if (!identifier(accountId)) throw new Error("Invalid account id");
    await this.adminAudit(actor, purpose, suspended ? "account.suspend" : "account.restore");
    const changed = this.db.prepare("UPDATE account_controls SET suspended=?,updated_at=? WHERE account_id=? AND lifecycle='active'").run(suspended ? 1 : 0, this.clock(), accountId);
    this.db.prepare("UPDATE identities SET suspended=? WHERE account_id=?").run(suspended ? 1 : 0, accountId);
    if (changed.changes !== 1) throw new Error("Account identity not found");
    await this.audit({ action: "admin.account.status", outcome: "completed", accountId, reasonCode: suspended ? "suspended" : "restored" });
  }
  overdue(): number { return (this.db.prepare("SELECT COUNT(*) AS n FROM cases WHERE status IN ('open','reviewing','appealed') AND due_at<?").get(this.clock()) as { n: number }).n; }
  deletionLedger(): { account_id: string; deleted_at: number }[] { return this.db.prepare("SELECT account_id,deleted_at FROM deletion_ledger").all() as { account_id: string; deleted_at: number }[]; }
  purgeExpired(): number {
    const now = this.clock(); let count = 0;
    this.db.transaction(() => {
      for (const sql of ["DELETE FROM challenges WHERE expires_at<?", "DELETE FROM registrations WHERE expires_at<?", "DELETE FROM counters WHERE expires_at<?", "DELETE FROM identities WHERE deleted_at IS NOT NULL AND delete_after<?", "DELETE FROM deletion_ledger WHERE delete_after<?", "DELETE FROM compliance_actions WHERE delete_after<?", "DELETE FROM account_controls WHERE deleted_at IS NOT NULL AND delete_after<?"]) count += this.db.prepare(sql).run(now).changes;
      const expired = this.db.prepare("SELECT id FROM cases WHERE closed_at IS NOT NULL AND closed_at<? AND (hold_until IS NULL OR hold_until<?)").all(now - 90 * DAY, now) as { id: string }[];
      for (const { id } of expired) { count += this.db.prepare("DELETE FROM case_history WHERE case_id=?").run(id).changes; count += this.db.prepare("DELETE FROM cases WHERE id=?").run(id).changes; }
    })();
    return count;
  }
  close(): void { this.db.close(); this.key.fill(0); }
}

export function createSecurityService(options: SecurityServiceOptions): SecurityService { return new SecurityService(options); }
