import { apnsFetch } from "./outbound";
import type { ApnsEnv, Env, PushResult } from "./types";

/** 两套环境是完全独立的，token 只在签发它的那一套里有效 */
const HOSTS: Record<ApnsEnv, string> = {
  production: "api.push.apple.com",
  sandbox: "api.sandbox.push.apple.com",
};

/**
 * Apple 的规矩：provider token 有效期 1 小时，但刷新不得快于每 20 分钟一次。
 * 取 40 分钟续期，两头都留了余量。
 *
 * 缓存放模块作用域 —— Workers 的 isolate 会跨请求复用，热路径上零 KV 读写。
 */
const TOKEN_TTL_MS = 40 * 60 * 1000;

let cachedJwt: { value: string; expiresAt: number; kid: string } | null = null;
let cachedKey: { value: CryptoKey; pem: string } | null = null;
/**
 * 正在签的那一个。冷启动的 isolate 里，一次群发会同时对几十台设备调 pushToDevice：
 * 不合并的话每台都各签一个（ECDSA 带随机数，签出来各不相同），一瞬间就是几十次「换 token」，
 * 而 Apple 要求 20 分钟内最多换一次。都等同一个就好
 */
let signing: { kid: string; promise: Promise<string> } | null = null;

function b64url(bytes: ArrayBuffer | Uint8Array): string {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let bin = "";
  for (const b of view) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function b64urlText(text: string): string {
  return b64url(new TextEncoder().encode(text));
}

/** PEM → CryptoKey。secret 里可能是真换行也可能是字面量 \n，两种都吃。 */
async function importPrivateKey(pem: string): Promise<CryptoKey> {
  if (cachedKey?.pem === pem) return cachedKey.value;

  const body = pem
    .replace(/\\n/g, "\n")
    // 剥掉任意 -----XXX----- 头尾。Apple 的 .p8 是 PKCS#8（BEGIN PRIVATE KEY），
    // 但有人会先用 openssl 转过一道，落得 BEGIN EC PRIVATE KEY —— 一并吃掉，
    // 否则残留的 "EC" 会混进 base64 里，报一句看不懂的 atob 错。
    .replace(/-----[^-]+-----/g, "")
    // 只留 base64 字符。换行、回车、以及某些 .env 解析器没剥干净的包裹引号
    // 都会混进来，留着就是一句看不懂的 atob 报错。必须在剥掉 armor 之后做,
    // 因为 "BEGIN PRIVATE KEY" 这几个字母本身也在 base64 字符集里。
    .replace(/[^A-Za-z0-9+/=]/g, "");

  if (!body) throw new Error("APNS_KEY_P8 为空或格式不对");

  const bin = atob(body);
  const der = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) der[i] = bin.charCodeAt(i);

  let key: CryptoKey;
  try {
    key = await crypto.subtle.importKey(
      "pkcs8",
      der,
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["sign"],
    );
  } catch {
    // WebCrypto 这里只会甩一句 "Invalid keyData"，照着它排查能耗掉一下午
    throw new Error(
      "APNS_KEY_P8 不是有效的 P-256 私钥。应当是 Apple 开发者后台下载的 " +
        ".p8 文件全文（含 -----BEGIN PRIVATE KEY----- 头尾）；" +
        "设置方式：wrangler secret put APNS_KEY_P8 < AuthKey_XXXXXX.p8",
    );
  }

  cachedKey = { value: key, pem };
  return key;
}

/**
 * 签一个 ES256 的 provider token。
 *
 * WebCrypto 的 ECDSA 签名输出本来就是 r‖s 的 64 字节裸格式，
 * 正是 JWS 要的形状 —— 不需要像用 OpenSSL 那样再从 DER 解出来。
 */
async function signToken(env: Env): Promise<string> {
  const now = Date.now();
  const header = b64urlText(JSON.stringify({ alg: "ES256", kid: env.APNS_KEY_ID }));
  const claims = b64urlText(
    JSON.stringify({ iss: env.APNS_TEAM_ID, iat: Math.floor(now / 1000) }),
  );
  const signingInput = `${header}.${claims}`;

  const key = await importPrivateKey(env.APNS_KEY_P8);
  const signature = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    key,
    new TextEncoder().encode(signingInput),
  );

  const jwt = `${signingInput}.${b64url(signature)}`;
  cachedJwt = { value: jwt, expiresAt: now + TOKEN_TTL_MS, kid: env.APNS_KEY_ID };
  return jwt;
}

/** 缓存里有就用；正在签就等那一个；都没有才签。签失败不留痕迹，下一次调用重新签 */
function authToken(env: Env): Promise<string> {
  if (cachedJwt && cachedJwt.expiresAt > Date.now() && cachedJwt.kid === env.APNS_KEY_ID) {
    return Promise.resolve(cachedJwt.value);
  }
  if (signing?.kid === env.APNS_KEY_ID) return signing.promise;

  const promise = signToken(env).finally(() => {
    if (signing?.promise === promise) signing = null;
  });
  signing = { kid: env.APNS_KEY_ID, promise };
  return promise;
}

/** 这个 token 被 Apple 拒了：从缓存里拿掉，下一次推送重新签。别的请求已经换上新的就不动它 */
function forgetToken(jwt: string): void {
  if (cachedJwt?.value === jwt) cachedJwt = null;
}

export interface ApnsHeaders {
  "apns-push-type"?: string;
  "apns-collapse-id"?: string;
  "apns-priority"?: string;
  "apns-expiration"?: string;
  "apns-id"?: string;
  /**
   * 缺省是 env.APNS_TOPIC。实时活动的推送要换成 {APNS_TOPIC}.push-type.liveactivity（见 live.ts），
   * 推给手表 App 的换成 {APNS_TOPIC}.watchkitapp（见 wristTopic）。只认 TOPIC_SUFFIXES 里的几种
   */
  "apns-topic"?: string;
}

/**
 * 推送主题的白名单：主 App 的 bundle id（APNS_TOPIC）加上这几种后缀，写死在这里。
 * 主题从不取自客户端：登记手表时 App 只交令牌和 platform，推给它用哪个主题由服务端按 platform 定。
 * 别的 App 的令牌拿来登记，验令牌时 Apple 就回 DeviceTokenNotForTopic，登记不上
 */
export const WATCH_TOPIC_SUFFIX = ".watchkitapp";
const TOPIC_SUFFIXES = ["", WATCH_TOPIC_SUFFIX, ".push-type.liveactivity"] as const;

/** 手表 App（im.nfo.pigeon.watchkitapp）的推送主题 */
export function wristTopic(env: Pick<Env, "APNS_TOPIC">): string {
  return env.APNS_TOPIC + WATCH_TOPIC_SUFFIX;
}

/** 这个主题在不在白名单里 */
export function topicAllowed(env: Pick<Env, "APNS_TOPIC">, topic: string): boolean {
  return Boolean(env.APNS_TOPIC) && TOPIC_SUFFIXES.some((suffix) => topic === env.APNS_TOPIC + suffix);
}

/** 主题不在白名单里时的 reason（不走到 Apple） */
export const TOPIC_REFUSED = "TopicNotAllowed";

/** 这两种失败出在我们这边、没走到 Apple：reason 以它们开头，explainFailure 据此分辨 */
const SIGNING_FAILED = "签发 APNs token 失败";
const CONNECT_FAILED = "连接 APNs 失败";

/**
 * 瞬时失败重试一次前等多久：300–600 毫秒，带随机抖动 ——
 * 群发时几十台设备同时撞上同一次 503，不该在同一毫秒一起再撞一次。
 * 加上两次请求本身，一条推送最多多花一两秒
 */
const RETRY_BASE_MS = 300;
const RETRY_JITTER_MS = 300;

/**
 * 值得原样再试一次的失败：Apple 那边 5xx、连不上、发往这台设备太频繁（429 TooManyRequests）。
 * 4xx 是请求本身或配置的问题，再发一遍结果一样。
 *
 * 同是 429 的 TooManyProviderTokenUpdates 不算：它嫌我们换 token 太勤，
 * 半秒后换个新 token 再试，正是它在抱怨的事
 */
function isTransient(result: PushResult): boolean {
  if (result.reason === "TooManyProviderTokenUpdates") return false;
  if (result.reason?.startsWith(SIGNING_FAILED)) return false;
  return result.status === 429 || result.status >= 500;
}

/**
 * 这些拒收说明手上这个 token 不能再用了，从缓存里拿掉、下次推送重签：只有过期（ExpiredProviderToken）。
 *
 * TooManyProviderTokenUpdates 不在其中：Apple 要求 20 分钟内最多换一次 token，这个错正是嫌换得太勤 ——
 * 多半是几个 isolate 各签各的。原先一收到就丢掉缓存、下一条立刻重签，只会换得更勤、越换越被拒。
 * 留着手上这个，等缓存自然到期（见 TOKEN_TTL_MS）。InvalidProviderToken 是密钥配置的问题，重签也没用
 */
const STALE_TOKEN_REASONS = new Set(["ExpiredProviderToken"]);
/** 最近一次因为 TooManyProviderTokenUpdates 记过日志的 token */
let warnedJwt: string | undefined;

/** 单条推送等 APNs 回话的上限 */
const APNS_TIMEOUT_MS = 10_000;

/**
 * 打一条推送给一台设备。不抛异常，失败信息在返回值里。
 *
 * 瞬时失败（5xx、连不上、429）等一小会儿再试一次。原先一次 503 就算失败：
 * 心跳失联、网站掉线这种只推一次的告警，碰上 Apple 抖一下就这么丢了。
 * token 过期（ExpiredProviderToken）换一个新签的立刻再试；只试一次，不会越试越多。
 */
export async function pushToDevice(
  env: Env,
  device: { token: string; env: ApnsEnv },
  payload: unknown,
  headers: ApnsHeaders = {},
): Promise<PushResult> {
  const result = await sendWithRetry(env, device, JSON.stringify(payload), headers);
  logFailure(result);
  return result;
}

/** 同一个原因多久记一条日志：Apple 出故障时每台设备都失败一遍，全记下来没人看得完 */
const FAILURE_LOG_INTERVAL_MS = 60_000;
/** 原因里可能带着连接错误的原文，种类不封顶：记太多就清掉重来 */
const MAX_LOGGED_REASONS = 50;
const lastLogged = new Map<string, number>();

/**
 * 推不出去的原因记进 Workers 日志（设备令牌不进日志）。invocation_logs 是关着的，这里不记就谁也看不到。
 * 失效的令牌不记：用户删 App 是日常，不是故障
 */
function logFailure(result: PushResult): void {
  if (result.status === 200 || isDeadToken(result)) return;
  const reason = (result.reason ?? "").replaceAll(result.deviceToken, "…").slice(0, 120);
  const label = `${result.status} ${reason}`;
  const now = Date.now();
  if (now - (lastLogged.get(label) ?? 0) < FAILURE_LOG_INTERVAL_MS) return;
  if (lastLogged.size >= MAX_LOGGED_REASONS) lastLogged.clear();
  lastLogged.set(label, now);
  console.warn(`APNs 没接：${label}`);
}

/** 探测用的设备令牌：全 0，不对应任何设备 */
const PROBE_TOKEN = "0".repeat(64);

/**
 * 不靠真实设备，看推送这条路通不通。APNs 先验 provider token 再看设备，
 * 回 BadDeviceToken（或 200）说明连接和签名都是好的；.p8 被吊销、Team 出问题、Apple 故障都会在这里露出来。
 * 通的话返回 null，否则返回原因。不抛错
 */
export async function probeApns(env: Env): Promise<string | null> {
  const result = await pushToDevice(
    env,
    { token: PROBE_TOKEN, env: "production" },
    { aps: { "content-available": 1 } },
    { "apns-push-type": "background", "apns-priority": "5", "apns-expiration": "0" },
  );
  if (result.status === 200 || isDeadToken(result)) return null;
  return result.reason ?? `HTTP ${result.status}`;
}

async function sendWithRetry(
  env: Env,
  device: { token: string; env: ApnsEnv },
  body: string,
  headers: ApnsHeaders,
): Promise<PushResult> {
  const first = await attempt(env, device, body, headers);
  if (first.result.status === 200) return first.result;

  const reason = first.result.reason ?? "";
  if (first.jwt && STALE_TOKEN_REASONS.has(reason)) forgetToken(first.jwt);
  if (reason === "TooManyProviderTokenUpdates" && first.jwt !== warnedJwt) {
    // 同一个 token 只记一次：群发时几十台设备会一起撞上
    warnedJwt = first.jwt;
    console.warn("APNs 嫌 provider token 换得太勤（TooManyProviderTokenUpdates），沿用手上的 token，等它自然到期");
  }
  if (reason === "ExpiredProviderToken") {
    return (await attempt(env, device, body, headers)).result;
  }
  if (!isTransient(first.result)) return first.result;

  await new Promise((resolve) => setTimeout(resolve, RETRY_BASE_MS + Math.random() * RETRY_JITTER_MS));
  return (await attempt(env, device, body, headers)).result;
}

/** 发一次。jwt 带回去，调用方据此判断被拒的是哪一个 token */
async function attempt(
  env: Env,
  device: { token: string; env: ApnsEnv },
  body: string,
  headers: ApnsHeaders,
): Promise<{ result: PushResult; jwt?: string }> {
  const deviceToken = device.token;
  let jwt: string;
  try {
    jwt = await authToken(env);
  } catch (err) {
    return {
      result: {
        deviceToken,
        env: device.env,
        status: 500,
        reason: `${SIGNING_FAILED}: ${err instanceof Error ? err.message : String(err)}`,
      },
    };
  }

  const host = env.APNS_HOST || HOSTS[device.env];
  const topic = headers["apns-topic"] || env.APNS_TOPIC;
  // 换了主题的（实时活动、手表）只认白名单里的：只可能是代码写错了，发出去也只是白打一次 Apple
  if (headers["apns-topic"] && !topicAllowed(env, topic)) {
    return { jwt, result: { deviceToken, env: device.env, status: 400, reason: TOPIC_REFUSED } };
  }
  const outbound: Record<string, string> = {
    authorization: `bearer ${jwt}`,
    "apns-topic": topic,
    "apns-push-type": headers["apns-push-type"] || "alert",
    "content-type": "application/json",
  };
  for (const k of ["apns-collapse-id", "apns-priority", "apns-expiration", "apns-id"] as const) {
    const v = headers[k];
    if (v) outbound[k] = v;
  }

  let res: Response;
  env.countFetch?.();
  try {
    res = await apnsFetch(env, `https://${host}/3/device/${deviceToken}`, {
      method: "POST",
      headers: outbound,
      body,
      // APNs 平时一秒内就回。连上了却迟迟不回（网络半断、对端挂住）时，不设上限这条推送会一直占着请求，
      // 发送方干等到自己超时、什么也不知道；到点放弃，按连不上处理（会走一次重试，再不行就如实报 502）
      signal: AbortSignal.timeout(APNS_TIMEOUT_MS),
    });
  } catch (err) {
    return {
      jwt,
      result: {
        deviceToken,
        env: device.env,
        status: 502,
        reason: `${CONNECT_FAILED}: ${err instanceof Error ? err.message : String(err)}`,
      },
    };
  }

  if (res.status === 200) return { jwt, result: { deviceToken, env: device.env, status: 200 } };

  const text = await res.text();
  let reason = text;
  try {
    reason = (JSON.parse(text) as { reason?: string }).reason ?? text;
  } catch {
    // APNs 出错时未必返回 JSON，原样带回去
  }
  return { jwt, result: { deviceToken, env: device.env, status: res.status, reason } };
}

/** token 是否已经废了 —— 用户删了 App 或重装，该把它从 channel 里摘掉 */
export function isDeadToken(result: PushResult): boolean {
  return (
    result.status === 410 ||
    (result.status === 400 && (result.reason ?? "").includes("BadDeviceToken"))
  );
}

/** 回给发送方的失败：HTTP 状态码 + 中文说明（末尾括号里是原始 reason，对照 Apple 文档排查用） */
export interface FailureExplanation {
  status: number;
  message: string;
  /** APNs 或本服务给的原始 reason */
  reason: string;
}

/** 这些 reason 说明是服务端的推送配置出了问题（密钥、证书、App 标识），发送方改请求没用 */
const CONFIG_REASONS = new Set([
  "InvalidProviderToken",
  "ExpiredProviderToken",
  "MissingProviderToken",
  "TooManyProviderTokenUpdates",
  "BadCertificate",
  "BadCertificateEnvironment",
  "Forbidden",
  "BadTopic",
  "TopicDisallowed",
  "MissingTopic",
  "DeviceTokenNotForTopic",
  TOPIC_REFUSED,
]);

/**
 * 把一台设备的失败翻成发送方看得懂的话。
 *
 * 原先 APNs 的状态码和英文 reason 原样甩回去：403 InvalidProviderToken 很容易被读成
 * 「我的 key 没权限」，发送方分不清是自己写错了还是服务端出了问题。按责任归类：
 * - 设备失效 → 410：之后不再推给它，重新打开 App 就好
 * - 内容太长 → 413、发得太频繁 → 429：发送方能改
 * - 其余（配置、Apple 故障、连不上）→ 502：不是发送方的错，改请求没用
 */
export function explainFailure(result: PushResult): FailureExplanation {
  const reason = result.reason ?? `HTTP ${result.status}`;
  const said = (status: number, text: string): FailureExplanation => ({
    status,
    message: `推送失败：${text}（${reason}）`,
    reason,
  });
  if (isDeadToken(result)) {
    // 不说「已清理」：这里只立了失效墓碑、之后跳过它，令牌要等账号本人下次来访才从账号上摘掉（见 db.ts recordPushOutcome）
    return said(410, "设备已失效（App 被删除或重装过），之后不再推给它。在那台设备上重新打开 App 即可恢复接收");
  }
  if (result.status === 413 || reason === "PayloadTooLarge") {
    return said(413, "内容太长，超过了 Apple 单条推送 4KB 的上限");
  }
  if (reason === "TooManyProviderTokenUpdates") {
    return said(502, "服务端推送连接暂时受限，请稍后再试");
  }
  if (result.status === 429) {
    return said(429, "发得太频繁，Apple 暂时拒收发往这台设备的推送，请稍后再试");
  }
  if (reason.startsWith(SIGNING_FAILED) || CONFIG_REASONS.has(reason)) {
    return said(502, "服务端的推送配置有问题，不是你的请求出错，请稍后再试");
  }
  if (reason.startsWith(CONNECT_FAILED)) {
    return said(502, "暂时连不上 Apple 的推送服务，请稍后再试");
  }
  if (result.status >= 500) {
    return said(502, "Apple 的推送服务暂时不可用，请稍后再试");
  }
  return said(502, "Apple 拒收了这条推送，不是你的请求出错，请稍后再试");
}

/**
 * 一台都没送到时，挑哪台的失败说给发送方听：
 * 全是失效设备才报失效（之后的推送都跳过它们，下次就是「没有可用设备」）；
 * 混着别的失败时报别的 —— 失效的已经记下了，剩下的才是发送方要知道的。
 */
export function explainFailures(results: PushResult[]): FailureExplanation {
  const failed = results.filter((r) => r.status !== 200);
  const pick = failed.find((r) => !isDeadToken(r)) ?? failed[0];
  if (!pick) return { status: 500, message: "推送失败：未知原因", reason: "" };
  return explainFailure(pick);
}
