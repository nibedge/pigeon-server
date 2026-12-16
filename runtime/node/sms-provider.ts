import { createHmac, randomUUID } from "node:crypto";
import { readPrivateFile } from "./config";

export interface SmsVerificationProvider {
  send(phone: string, challengeId: string): Promise<{ reference: string }>;
  check(phone: string, challengeId: string, code: string): Promise<{ passed: boolean; reference: string }>;
}

interface Credentials { accessKeyId: string; accessKeySecret: string; securityToken?: string }
export interface PnvsOptions extends Credentials {
  signName: string;
  templateCode: string;
  schemeName?: string;
  fetcher?: typeof fetch;
  clock?: () => number;
}
const encode = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

/** RPC signing contains no credentials in the URL and never logs request/response bodies. */
export function signedRpcBody(params: Record<string, string>, secret: string): string {
  const canonical = Object.keys(params).sort().map(k => `${encode(k)}=${encode(params[k]!)}`).join("&");
  const signature = createHmac("sha1", `${secret}&`).update(`POST&%2F&${encode(canonical)}`).digest("base64");
  return `${canonical}&Signature=${encode(signature)}`;
}

export class AliyunSmsVerification implements SmsVerificationProvider {
  constructor(private readonly options: PnvsOptions) {}
  private async rpc(action: string, fields: Record<string, string>): Promise<Record<string, unknown>> {
    const p: Record<string, string> = {
      AccessKeyId: this.options.accessKeyId, Action: action, Format: "JSON", Version: "2017-05-25",
      SignatureMethod: "HMAC-SHA1", SignatureVersion: "1.0", SignatureNonce: randomUUID(),
      Timestamp: new Date((this.options.clock ?? Date.now)()).toISOString().replace(/\.\d{3}Z$/, "Z"),
      ...fields,
    };
    if (this.options.securityToken) p.SecurityToken = this.options.securityToken;
    let response: Response;
    try {
      response = await (this.options.fetcher ?? fetch)("https://dypnsapi.aliyuncs.com/", {
        method: "POST", headers: { "content-type": "application/x-www-form-urlencoded;charset=utf-8" },
        body: signedRpcBody(p, this.options.accessKeySecret), signal: AbortSignal.timeout(10_000), redirect: "error",
      });
    } catch { throw new Error("SMS verification provider unavailable"); }
    if (!response.ok || !response.body) throw new Error("SMS verification provider rejected request");
    const reader = response.body.getReader(); const chunks: Uint8Array[] = []; let size = 0;
    try {
      for (;;) { const { done, value } = await reader.read(); if (done) break; size += value.length; if (size > 65_536) { await reader.cancel(); throw new Error("SMS response too large"); } chunks.push(value); }
    } finally { reader.releaseLock(); }
    const result = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
    if (result.Code !== "OK" || result.Success !== true) throw new Error("SMS verification provider rejected request");
    return result;
  }
  async send(phone: string, challengeId: string): Promise<{ reference: string }> {
    const result = await this.rpc("SendSmsVerifyCode", {
      PhoneNumber: phone, CountryCode: "86", SignName: this.options.signName, TemplateCode: this.options.templateCode,
      TemplateParam: JSON.stringify({ code: "##code##", min: "5" }), OutId: challengeId,
      CodeType: "1", CodeLength: "6", ValidTime: "300", Interval: "60", DuplicatePolicy: "1", ReturnVerifyCode: "false", AutoRetry: "0",
      ...(this.options.schemeName ? { SchemeName: this.options.schemeName } : {}),
    });
    const model = result.Model as Record<string, unknown> | undefined;
    if (typeof model?.BizId !== "string" || !model.BizId) throw new Error("Missing SMS provider receipt");
    return { reference: model.BizId };
  }
  async check(phone: string, challengeId: string, code: string): Promise<{ passed: boolean; reference: string }> {
    const result = await this.rpc("CheckSmsVerifyCode", {
      PhoneNumber: phone, CountryCode: "86", OutId: challengeId, VerifyCode: code, CaseAuthPolicy: "1",
      ...(this.options.schemeName ? { SchemeName: this.options.schemeName } : {}),
    });
    const model = result.Model as Record<string, unknown> | undefined;
    return { passed: model?.VerifyResult === "PASS", reference: typeof result.RequestId === "string" ? result.RequestId : "" };
  }
}

export function createSmsProviderFromEnv(env: NodeJS.ProcessEnv): SmsVerificationProvider | undefined {
  const file = env.PIGEON_SMS_CREDENTIALS_FILE;
  if (!file || !env.PIGEON_SMS_SIGN_NAME || !env.PIGEON_SMS_TEMPLATE_CODE) return undefined;
  const credentials = JSON.parse(readPrivateFile(file).toString("utf8")) as Credentials;
  if (!credentials.accessKeyId || !credentials.accessKeySecret) throw new Error("Incomplete SMS credentials");
  return new AliyunSmsVerification({ ...credentials, signName: env.PIGEON_SMS_SIGN_NAME, templateCode: env.PIGEON_SMS_TEMPLATE_CODE, schemeName: env.PIGEON_SMS_SCHEME_NAME });
}
