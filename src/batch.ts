import { interactionRejection } from "./actions";
import { explainFailures } from "./apns";
import { contentRejection } from "./contentfilter";
import { isValidId, newId, sha256 } from "./db";
import { SecurityGateError } from "./group-security";
import { allowIp } from "./guard";
import type { LiveReport } from "./live";
import { StorageLimitError } from "./mutation";
import { plaintextNotes, plaintextRejection, suspensionRejection } from "./policy";
import {
  allowKeyMiss,
  BATCH_BUDGET,
  batchCost,
  deliver,
  hasContent,
  isRetraction,
  KEY_MISS_MESSAGE,
  MAX_BATCH_KEYS,
  PERSONAL_KEY_COST,
  pushGate,
  pushLimits,
  RETRACT_NEEDS_ID,
  throttledMessage,
  withDefaults,
  type DeliverOptions,
} from "./push";
import { allow, rateLimited } from "./ratelimit";
import { accepted, fail, ok, retryLater } from "./respond";
import { limitToToken, noteOldKeyUse, oldKeyNotes, resolveSender, retiredMessage, senderOptions, senderRefusal, type Sender } from "./tokens";
import type { Env, PushParams } from "./types";

/**
 * 批量推送：POST /push 一次推给几个 key（入口见 index.ts handleJsonPush）。
 *
 * 一批不超过 28 个、牵涉的人和设备在一次请求的子请求预算之内（见 push.ts BATCH_BUDGET）：当场推完，结果逐个列在响应里。
 * 更多的（最多 500 个）交给 Cloudflare Queues 在后台分段推：入口回 202 和批次编号，消费者（handleBatchQueue）
 * 每次调用推一段、照样按预算算，放不下的剩下几个再排一次队；每个 key 的结果存 24 小时，GET /push/batch/{编号} 查。
 * 部署里没有 PUSH_QUEUE 绑定（还没开通、自建）时照旧：超过 28 个回 400。
 * 大陆运行时没有子请求上限，也没有队列：最多 500 个当场推完（见 batchKeyLimit）
 */

/** 批量里一个 key 的结果。后台排队推的，GET /push/batch/{编号} 回的是同一个形状 */
export interface BatchOutcome {
  key: string;
  /**
   * 这个 key 的结果，按路径式推送单推它时会回的状态码：200 收下了（含被去重合并的）、400 请求有问题、
   * 403 通道或令牌停用、404 key 不存在、410 地址已停用或没有可用设备、413 太长、429 太频繁、502 Apple 或服务端的问题
   */
  code: number;
  id?: string;
  delivered: number;
  suppressed?: "duplicate";
  quieted?: true;
  muted?: number;
  repeat?: { every: number; until: number; id: string };
  repeat_skipped?: string;
  retracted?: true;
  truncated?: true;
  /** 这个通道这一分钟超过了照常响的额度：这条静默送达（同路径式，见 push.ts pushGate） */
  throttled?: "quiet";
  /** 带 live 的告警开了、更新了、结束了几台设备上的实时活动（见 live.ts） */
  live?: LiveReport;
  warnings?: string[];
  error?: string;
}

/** 批量里一个 key 没推成的原因分类：整批都是同一类时，状态码跟着它走。gone：换掉、删掉的地址 */
export type BatchFailure = "tooLarge" | "limited" | "gone" | "upstream" | "other";

/** key 或发送令牌背后的通道和接收者（见 tokens.ts resolveSender） */
type Resolved = Sender;

/** 查整批 key 时一次并发几个：太多了超预算时白读的多，太少了一批 28 个要排很久 */
const RESOLVE_CONCURRENCY = 5;

/**
 * 推一批时一次并发几个 key。不小于同步上限，28 个照旧一起推；大陆一次 500 个的，分几轮推，
 * 别一下子开出几百个对 APNs 的请求
 */
const PUSH_CONCURRENCY = 32;

/**
 * 先把整批 key 查一遍、估一遍开销，一条都不推。几个一组并发地查，查到超预算就停手 ——
 * 拿一堆大群的 key 来的请求，在这一步花掉的读取也有上限。
 * 开销按每个 key 的真实情况算（个人通道 22–32，群组按人数和设备数；这次的参数和通道默认值都没有 id 的，
 * 实时活动那一路不算，见 push.ts batchCost）；超了时 fit 是照顺序放得下的前几个。
 * budget 默认是一次请求的预算；大陆运行时没有子请求上限，给 Infinity。cost 是查过的这些估出来的总开销
 */
export async function resolveBatch(
  env: Env,
  keys: string[],
  own: PushParams,
  budget = BATCH_BUDGET,
): Promise<{ entries: { key: string; found: Resolved | null }[]; overBudget: boolean; fit: number; cost: number }> {
  const entries: { key: string; found: Resolved | null }[] = [];
  let cost = 0;
  let fit = 0;
  for (let i = 0; i < keys.length; i += RESOLVE_CONCURRENCY) {
    const chunk = keys.slice(i, i + RESOLVE_CONCURRENCY);
    const found = await Promise.all(chunk.map((key) => resolveSender(env, key)));
    chunk.forEach((key, j) => {
      const hit = found[j] ?? null;
      cost += hit ? batchCost(hit.channel, hit.recipients, { id: own.id ?? hit.channel.defaults?.id }) : 1;
      if (cost <= budget) fit += 1;
      entries.push({ key, found: hit });
    });
    if (cost > budget) return { entries, overBudget: true, fit, cost };
  }
  return { entries, overBudget: false, fit, cost };
}

/** 批量里一个 key 没推成的状态码 → 整批的失败分类（见 BatchFailure） */
export function failureKind(code: number): BatchFailure {
  switch (code) {
    case 413:
      return "tooLarge";
    case 429:
      return "limited";
    case 502:
      return "upstream";
    default:
      return "other";
  }
}

/** 这一批要推的内容：请求自己带来的参数、解析请求时的提示、收到请求的域名（按钮和回调地址不能指回 Pigeon，见 actions.ts urlProblem） */
export interface BatchJob {
  own: PushParams;
  warnings: string[];
  host: string;
  /** 后台排队推的：收下这一批的时刻（毫秒）。有效期从这时算起，没写发生时间的记成这时（见 queuedParams） */
  acceptedAt?: number;
}

/**
 * 这一批从哪来：查不到的 key 按来源 IP 计数（见 push.ts allowKeyMiss），换掉的地址还有人在用时，
 * 给创建者的提醒里写明入口和程序（见 tokens.ts retiredMessage）。
 * 后台排队推的手里没有原请求（来源 IP、User-Agent 都不进队列）：收下时按 IP 限过、抽查过（见 enqueueBatch），
 * 推的时候查不到的 key 按这一批计数（missBucket，限流绑定里的计数键，不含 IP），一批里查不到的多了，其余的回 429
 */
export interface BatchSource {
  request: Request;
  via: string;
  missBucket?: string;
}

type Defer = DeliverOptions["defer"];

/**
 * 推一个 key：合上它自己通道的默认值、各自检查、投递，结果是单推这个 key 时会回的状态码。
 * 被去重压掉的算收下了，不算失败 —— 和路径式一样：回 4xx 的话发送方会一直重试，越重试越重复
 */
export async function pushKey(
  env: Env,
  key: string,
  found: Resolved | null,
  job: BatchJob,
  source: BatchSource,
  defer?: Defer,
): Promise<{ outcome: BatchOutcome; failure?: BatchFailure }> {
  const { own, warnings, host } = job;
  const failed = (error: string, code: number, kind: BatchFailure = failureKind(code)) =>
    ({ outcome: { key, code, delivered: 0, error }, failure: kind });

  if (!found) {
    const allowed = source.missBucket ? await allow(env.RL_IP, `nokey:${source.missBucket}`) : await allowKeyMiss(env, source.request);
    if (!allowed) return failed(KEY_MISS_MESSAGE, 429);
    const gone = await retiredMessage(env, key, source.request, source.via);
    if (gone) return failed(gone, 410, "gone");
    return failed("key 不存在", 404);
  }
  const { channel, recipients } = found;
  // 换下来、还在「再用 7 天」里的旧地址：照常推，提醒创建者（一天最多一次，见 tokens.ts）
  await noteOldKeyUse(env, found, source.request, source.via);
  const suspended = suspensionRejection(channel);
  if (suspended) return failed(suspended, 403);
  // 发送令牌自己的关卡：停用、每分钟上限（见 tokens.ts）。用 key 推的直接放过
  const refused = await senderRefusal(env, found);
  if (refused) return failed(refused.message, refused.status);
  const limited = limitToToken(withDefaults(channel, own), found.token);
  // 后台排队推的：排队期间就过了有效期的不推，也不占通道的额度（见 queuedParams）
  const merged = job.acceptedAt === undefined ? limited.params : queuedParams(limited.params, job.acceptedAt);
  if (!merged) return failed(QUEUED_EXPIRED, 410);
  const gate = await pushGate(env, channel, recipients);
  if (gate === "hard") return failed(throttledMessage(channel, pushLimits(env, channel)), 429);

  if (isRetraction(merged) && !merged.id) return failed(RETRACT_NEEDS_ID, 400);
  if (!hasContent(merged)) {
    // 请求体不为空却没认出正文：把原因说出来（同路径式）
    return failed(warnings.length ? `没有内容可推：${warnings.join("；")}` : "没有内容可推 —— 给个 body（或 title）", 400);
  }
  const rejection = plaintextRejection(channel, merged, own);
  if (rejection) return failed(rejection, 400);
  // 自定义按钮 / 回调地址写错了：当场回绝，别推一条没有按钮的通知让发送方到手机上才发现
  const badAction = interactionRejection(channel, own, host, found.token);
  if (badAction) return failed(badAction, 400);
  // 群组的明文推送过一遍违禁词表（见 contentfilter.ts）
  const blocked = await contentRejection(env, channel, merged);
  if (blocked) return failed(blocked, 400);

  const report = await deliver(env, channel, recipients, merged, {
    ...senderOptions(found.token, channel),
    ...(gate === "soft" ? { throttled: true } : {}),
    defer,
  });
  // 解析请求时的提示排在前面：它们说的是「你发来的东西」（同路径式）
  report.warnings = [...warnings, ...limited.warnings, ...plaintextNotes(channel, own), ...oldKeyNotes(found), ...(report.warnings ?? [])];
  if (report.rejection) return failed(report.rejection.message, report.rejection.status);
  const common = {
    key,
    ...(report.messageId ? { id: report.messageId } : {}),
    ...(report.truncated ? { truncated: true as const } : {}),
    ...(report.retracted ? { retracted: true as const } : {}),
    ...(report.repeatSkipped ? { repeat_skipped: `${report.repeatSkipped}_limit` } : {}),
    ...(report.warnings?.length ? { warnings: report.warnings } : {}),
    ...(report.live ? { live: report.live } : {}),
    ...(report.throttled ? { throttled: report.throttled } : {}),
  };
  if (report.suppressed) return { outcome: { ...common, code: 200, delivered: 0, suppressed: "duplicate" } };
  const { delivered, results } = report;
  if (delivered === 0) {
    // 没有可用设备：路径式回 410（在手机上重新打开 App 即可恢复）；整批的分类照旧算「其他」
    const explained = results.length ? explainFailures(results) : null;
    const code = explained?.status ?? 410;
    return {
      outcome: { ...common, code, delivered, error: explained?.message ?? "没有可用设备" },
      failure: code === 502 ? "upstream" : "other",
    };
  }
  return {
    outcome: {
      ...common,
      code: 200,
      delivered,
      ...(report.quieted ? { quieted: true as const } : {}),
      ...(report.muted ? { muted: report.muted } : {}),
      ...(report.repeat ? { repeat: report.repeat } : {}),
    },
  };
}

/** 推一批时一个 key 中途出了没接住的异常：这个 key 记成 502，别连累同一批的其他 key、也别让发送方整批重推 */
const KEY_CRASHED = "服务端处理这个 key 时出了问题，没有推出去，请稍后单独重发";

/** 后台排队推的、带 ttl 的消息：轮到它时已经过了有效期 */
const QUEUED_EXPIRED = "排队期间已过有效期（ttl），没有推送";

/**
 * 后台排队推的消息，推的时刻比收下时晚（排队、重试，几秒到几分钟）：
 * - 有效期（ttl，秒）从收下这一批时算起，扣掉排队的时间；已经到期的返回 null，不推
 * - 发送方没写发生时间（occurredAt）的，记成收下的时刻：卡片上照实显示「几点发出 · 几点才送达」
 * 撤回原样推，不看有效期
 */
export function queuedParams(params: PushParams, acceptedAt: number, now = Date.now()): PushParams | null {
  if (isRetraction(params)) return params;
  const out: PushParams = { ...params };
  const waited = Math.max(0, Math.floor((now - acceptedAt) / 1000));
  const ttl = out.ttl?.trim();
  if (ttl) {
    const seconds = Math.floor(Number(ttl));
    // 认不出、≤ 0（不存历史）的原样交给 deliver 去说
    if (Number.isFinite(seconds) && seconds > 0) {
      if (seconds <= waited) return null;
      out.ttl = String(seconds - waited);
    }
  }
  if (!out.occurredAt?.trim()) out.occurredAt = String(acceptedAt);
  return out;
}

/** 一个 key 出了没接住的异常时，它自己的结果：权限关卡、存储上限按各自的状态码，其余 502 */
function crashedOutcome(env: Env, key: string, err: unknown): { outcome: BatchOutcome; failure: BatchFailure } {
  if (err instanceof SecurityGateError) return { outcome: { key, code: err.status, delivered: 0, error: err.message }, failure: failureKind(err.status) };
  if (err instanceof StorageLimitError) return { outcome: { key, code: 400, delivered: 0, error: err.message }, failure: "other" };
  // 大陆运行时：异常的文字里可能有对外的地址或凭据，不进日志（同 index.ts 的兜底）
  if (env.DEPLOYMENT_REGION === "mainland") console.error("batch_key_failed");
  else console.error("批量推送：一个 key 出错", err);
  return { outcome: { key, code: 502, delivered: 0, error: KEY_CRASHED }, failure: "upstream" };
}

/**
 * 推查好的这一批，结果按原来的顺序。contain：一个 key 出了异常只算它自己失败（见 crashedOutcome）——
 * 后台排队推的、当场推不止一个 key 的都这样：不然整批回 5xx，其余的却已经推出去了，发送方照着重试，每个人收两遍。
 * 只推一个 key 的照旧抛给入口（大陆运行时按异常的种类回不同的状态码）
 */
export async function pushEntries(
  env: Env,
  entries: { key: string; found: Resolved | null }[],
  job: BatchJob,
  source: BatchSource,
  defer?: Defer,
  options: { contain?: boolean } = {},
): Promise<{ outcomes: BatchOutcome[]; failures: Map<string, BatchFailure> }> {
  const failures = new Map<string, BatchFailure>();
  const outcomes = await mapLimit(entries, PUSH_CONCURRENCY, async ({ key, found }) => {
    let pushed: { outcome: BatchOutcome; failure?: BatchFailure };
    try {
      pushed = await pushKey(env, key, found, job, source, defer);
    } catch (err) {
      if (!options.contain) throw err;
      pushed = crashedOutcome(env, key, err);
    }
    if (pushed.failure) failures.set(key, pushed.failure);
    return pushed.outcome;
  });
  return { outcomes, failures };
}

/** 并发不超过 limit 地跑完，结果和 items 一一对应 */
async function mapLimit<T, R>(items: readonly T[], limit: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array<R>(items.length);
  let next = 0;
  const lane = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await work(items[index] as T);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane));
  return results;
}

// ── 后台排队 ────────────────────────────────────────────────────────

/** 一次最多收几个 key（去重之后数）：后台排队的、大陆当场推的都是这个数 */
export const MAX_QUEUED_KEYS = 500;

/** 批次和每个 key 的结果存多久；排队的消息过了这么久还没推，也不再推 */
export const BATCH_TTL_SECONDS = 24 * 60 * 60;

/**
 * 排队推送的批次：`batch:{批次编号的摘要}` 是这一批的概况（建立时刻、几个 key、凭据的摘要），
 * `batch:{摘要}:{序号}` 是从第几个 key 起推了的那一段的结果。都用批次编号加密（见 seal），24 小时后自动删除。
 * 不含推送内容：内容只在队列里，推完即删
 */
const BATCH = "batch:";

/**
 * 队列里一条消息最大 128 KB，留出余量；一次 sendBatch 最多 100 条、合计 256 KB。
 * 消息按 JSON 送（QUEUE_CONTENT_TYPE）：大小就是 JSON 的字节数，这里量得准。默认的 v8 序列化里，
 * 带一个表情的英文长文会按每字两个字节存，量出来的会比实际小一半
 */
const QUEUE_MESSAGE_LIMIT = 120 * 1024;
const QUEUE_CONTENT_TYPE = "json" as const;
const QUEUE_SEND_BYTES = 240 * 1024;
const QUEUE_SEND_COUNT = 100;

/** 排队时每段几个 key：一段正好是一次同步推的上限，个人通道的一段一次调用推得完；大群放不下的，消费者再拆 */
export const QUEUE_CHUNK_KEYS = MAX_BATCH_KEYS;

/** 结果里查不到的那几个算「还在排队」：过了这么久还没有结果，多半是推到一半出了错，结果没写下来 */
const STALLED_AFTER_MS = 30 * 60 * 1000;

/** 查结果时一次并发读几段。一批最多几百段（大群一段只推得下一两个），一下子全发出去没有必要 */
const READ_CONCURRENCY = 20;

/**
 * 队列里的一条消息：这一批里连着的一段 key。推送参数（含标题正文）每段各带一份 ——
 * 消费者在离发送方很远的节点上跑，KV 刚写下的东西那边可能一分钟后才读得到，内容不能靠 KV 转交
 */
export interface BatchMessage {
  v: 1;
  /** 批次编号。只在这里和回给发送方的 202 里出现，服务端别处只存它的摘要 */
  b: string;
  /** 收下这一批的时刻（毫秒） */
  at: number;
  /** 这一段第一个 key 在整批里的序号（从 0 起） */
  s: number;
  k: string[];
  p: PushParams;
  /** 解析请求时的提示，每个 key 的 warnings 里都带上（同当场推的） */
  w: string[];
  /** 收到请求的域名 */
  h: string;
}

/** 这个部署开没开后台排队（wrangler.toml 的 PUSH_QUEUE）。大陆运行时从来没有 */
export function hasBatchQueue(env: Pick<Env, "PUSH_QUEUE">): boolean {
  return typeof env.PUSH_QUEUE?.send === "function" && typeof env.PUSH_QUEUE.sendBatch === "function";
}

/** POST /push 一次最多带几个 key：开了后台排队、或者是大陆运行时（没有子请求上限）是 500，否则是同步上限 28 */
export function batchKeyLimit(env: Pick<Env, "PUSH_QUEUE" | "DEPLOYMENT_REGION">): number {
  return env.DEPLOYMENT_REGION === "mainland" || hasBatchQueue(env) ? MAX_QUEUED_KEYS : MAX_BATCH_KEYS;
}

export function tooManyKeysMessage(limit: number): string {
  return `一次最多推 ${limit} 个 key（去重之后数），请分批发送。要推给一群人，用群组的推送地址：一个地址就推到全组，不受这个上限`;
}

const BATCH_NOT_FOUND = "没有这个批次：编号不对、已经过了 24 小时，或者带的 key 不在这一批里";
const BATCH_NEEDS_KEY = "查批次要带上这一批里的任意一个 key：Authorization: Bearer {key}，或者 ?device_key={key}";
const BATCH_IP_LIMITED = "这一分钟从同一个地址收下的排队推送太多了，请一分钟后再试";
const BATCH_POLL_LIMITED = "查批次太频繁了，请隔几秒再查";
const QUEUE_DOWN = "排队推送暂时不可用，这一批一条都没有推，请稍后重试";
const QUEUE_LOST = "排队失败，这个 key 没有推出去，请稍后单独重发";
const QUEUE_TOO_LARGE = "这一批排队时太大了（推送参数太长）：请缩短内容，或者分几批发送";

/** 批次在 KV 里的名字：编号的摘要。KV 里看不出编号，拿着 KV 的内容也解不开结果（见 seal） */
async function batchName(id: string): Promise<string> {
  return BATCH + (await sha256(`pigeon-batch-name\n${id}`)).slice(0, 32);
}

/** 一段结果的键：序号补齐三位，按名字排就是按序号排 */
function partName(name: string, start: number): string {
  return `${name}:${String(start).padStart(3, "0")}`;
}

/** 凭据（key 或发送令牌）在这一批里的摘要：加了批次编号，和别处存的摘要（换掉的地址、令牌）对不上 */
async function credentialProof(id: string, credential: string): Promise<string> {
  return (await sha256(`${id}\n${credential}`)).slice(0, 32);
}

/**
 * 批次的记录用批次编号派生的密钥加密（AES-GCM）。编号只回给发送方、只在排队期间随消息待在队列里，
 * 服务端别处不存：结果里有 key 和发送令牌的原文，没有编号的人（包括翻看 KV、备份的人）读不出来
 */
async function sealKey(id: string): Promise<CryptoKey> {
  const raw = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`pigeon-batch-seal\n${id}`));
  return crypto.subtle.importKey("raw", raw, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

async function seal(id: string, value: unknown): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plain = new TextEncoder().encode(JSON.stringify(value));
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await sealKey(id), plain));
  return `${toBase64(iv)}.${toBase64(sealed)}`;
}

async function unseal<T>(id: string, text: string | null): Promise<T | null> {
  if (!text) return null;
  const [iv, sealed] = text.split(".");
  if (!iv || !sealed) return null;
  try {
    const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: fromBase64(iv) }, await sealKey(id), fromBase64(sealed));
    return JSON.parse(new TextDecoder().decode(plain)) as T;
  } catch {
    return null;
  }
}

function toBase64(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

function fromBase64(text: string): Uint8Array {
  return Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
}

/** 批次概况（加密后存在 batch:{摘要}） */
interface BatchRecord {
  v: 1;
  at: number;
  total: number;
  /** 这一批每个 key（发送令牌）的 credentialProof：查结果时带的凭据要在里面 */
  proofs: string[];
  /** 别家推送服务特有、这里不用的参数（同当场推的 ignored） */
  ignored: string[];
}

/** 一段的结果（加密后存在 batch:{摘要}:{序号}） */
interface BatchPart {
  s: number;
  r: BatchOutcome[];
  /** 这一段没推完、剩下的交回了队列：剩下那一段的起始序号（见 runPart） */
  n?: number;
}

/** 到 at 起 24 小时为止还剩几秒；KV 的过期时间最少 60 秒 */
function ttlLeft(at: number, now = Date.now()): number | null {
  const left = Math.floor((at + BATCH_TTL_SECONDS * 1000 - now) / 1000);
  return left >= 60 ? left : null;
}

/** 写一段的结果。写不下来再试一次；还不行就算了 —— 推已经推出去了，整段重来只会让这些人再收一遍 */
async function writePart(env: Env, message: Pick<BatchMessage, "b" | "at" | "s">, outcomes: BatchOutcome[], next?: number): Promise<void> {
  const ttl = ttlLeft(message.at);
  if (ttl === null) return;
  const name = partName(await batchName(message.b), message.s);
  const value = await seal(message.b, { s: message.s, r: outcomes, ...(next === undefined ? {} : { n: next }) } satisfies BatchPart);
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await env.PIGEON_KV.put(name, value, { expirationTtl: ttl });
      return;
    } catch (err) {
      if (attempt === 1) console.error("批量推送：一段结果没写下来", err);
    }
  }
}

/** 把一串 key 切成排队的几段，每段带上整批的参数 */
function chunkMessages(id: string, at: number, keys: string[], job: BatchJob): BatchMessage[] {
  const messages: BatchMessage[] = [];
  for (let s = 0; s < keys.length; s += QUEUE_CHUNK_KEYS) {
    messages.push({ v: 1, b: id, at, s, k: keys.slice(s, s + QUEUE_CHUNK_KEYS), p: job.own, w: job.warnings, h: job.host });
  }
  return messages;
}

function messageBytes(message: BatchMessage): number {
  return new TextEncoder().encode(JSON.stringify(message)).length;
}

/** 按 sendBatch 的上限（条数、合计大小）分几次送 */
function sendGroups(messages: BatchMessage[]): BatchMessage[][] {
  const groups: BatchMessage[][] = [];
  let current: BatchMessage[] = [];
  let bytes = 0;
  for (const message of messages) {
    const size = messageBytes(message);
    if (current.length > 0 && (current.length >= QUEUE_SEND_COUNT || bytes + size > QUEUE_SEND_BYTES)) {
      groups.push(current);
      current = [];
      bytes = 0;
    }
    current.push(message);
    bytes += size;
  }
  if (current.length > 0) groups.push(current);
  return groups;
}

/** 收下一批之前随机抽查几个 key */
const PROBE_KEYS = 8;

/** 从 0..n-1 里随机挑 count 个不重复的序号。用 Math.random 就够：只是抽查，不是密钥 */
function samplePositions(n: number, count: number): number[] {
  const order = Array.from({ length: n }, (_, i) => i);
  const picked: number[] = [];
  for (let i = 0; i < Math.min(count, n); i++) {
    const j = i + Math.floor(Math.random() * (n - i));
    const chosen = order[j] as number;
    order[j] = order[i] as number;
    order[i] = chosen;
    picked.push(chosen);
  }
  return picked;
}

function probeMissed(count: number): string {
  return `抽查了这一批里的 ${count} 个 key，都不存在：这一批没有收下，一条都没推。请先检查 key 有没有抄错、去掉已经失效的；或者分成每批 ${MAX_BATCH_KEYS} 个以内当场推，逐个看结果`;
}

/**
 * 排队之前随机抽查几个 key，查到一个存在的就收下；抽查的全不存在，整批不收（404）。抽查里查不到的照样按来源 IP 计数
 * （同当场推的，见 push.ts allowKeyMiss），超了回 429。
 * 不然一个匿名请求带 500 个随手编的字符串就能换来一条队列消息、十几次 KV 写入，还能绕开按 IP 数「查不到的 key」。
 * 位置随机：发送方没法把唯一一个真 key 摆在抽查的位置上
 */
async function probeBatch(env: Env, request: Request, keys: string[]): Promise<Response | null> {
  const positions = samplePositions(keys.length, PROBE_KEYS);
  for (const i of positions) {
    if (await resolveSender(env, keys[i] as string)) return null;
    if (!(await allowKeyMiss(env, request))) return rateLimited(KEY_MISS_MESSAGE);
  }
  return fail(404, probeMissed(positions.length));
}

/**
 * 收下一批、排进队列，回 202 和批次编号。一条都还没推：每个 key 的检查（存不存在、停没停用、额度、内容）
 * 都在消费者那边逐个做，结果和当场推的一样逐个记下。
 * 按来源 IP 限流（每分钟几十批），再随机抽查几个 key（见 probeBatch）。probed：入口已经把整批查过、知道有存在的 key
 * （一批放不下才排队的那种），不必再抽查
 */
export async function enqueueBatch(
  env: Env,
  request: Request,
  url: URL,
  keys: string[],
  job: BatchJob,
  ignored: string[],
  options: { probed?: boolean } = {},
): Promise<Response> {
  const queue = env.PUSH_QUEUE;
  if (!queue) return fail(400, tooManyKeysMessage(MAX_BATCH_KEYS));
  if (!(await allowIp(env.RL_IP, request, "batch"))) return rateLimited(BATCH_IP_LIMITED);

  const id = newId();
  const at = Date.now();
  const messages = chunkMessages(id, at, keys, job);
  if (messages.some((m) => messageBytes(m) > QUEUE_MESSAGE_LIMIT)) return fail(413, QUEUE_TOO_LARGE);
  if (!options.probed) {
    const refused = await probeBatch(env, request, keys);
    if (refused) return refused;
  }

  const name = await batchName(id);
  const record: BatchRecord = {
    v: 1,
    at,
    total: keys.length,
    proofs: await Promise.all(keys.map((key) => credentialProof(id, key))),
    ignored,
  };
  try {
    await env.PIGEON_KV.put(name, await seal(id, record), { expirationTtl: BATCH_TTL_SECONDS });
  } catch (err) {
    console.error("批量推送：批次记录没写下来", err);
    return retryLater(QUEUE_DOWN, null);
  }

  // 一组一组送进队列。送不进去的那几段：每个 key 记成没推出去，发送方查结果时看得到，单独重发这几个
  const lost: BatchMessage[] = [];
  for (const group of sendGroups(messages)) {
    try {
      await queue.sendBatch(group.map((body) => ({ body, contentType: QUEUE_CONTENT_TYPE })));
    } catch (err) {
      console.error("批量推送：送进队列失败", err);
      lost.push(...group);
    }
  }
  if (lost.length === messages.length) {
    await env.PIGEON_KV.delete(name).catch(() => {});
    return retryLater(QUEUE_DOWN, null);
  }
  for (const message of lost) {
    await writePart(env, message, message.k.map((key) => ({ key, code: 502, delivered: 0, error: QUEUE_LOST })));
  }

  const lostKeys = lost.reduce((sum, m) => sum + m.k.length, 0);
  const statusUrl = `https://${url.host}/push/batch/${id}`;
  return accepted(
    lostKeys
      ? `已收下 ${keys.length} 个 key，其中 ${lostKeys} 个排队失败、没有推出去（结果里是 502，请单独重发）。其余在后台分批推送，结果用 GET ${statusUrl} 查（带上这一批里任意一个 key），保留 24 小时`
      : `已收下 ${keys.length} 个 key，正在后台分批推送。结果用 GET ${statusUrl} 查（带上这一批里任意一个 key），保留 24 小时`,
    {
      batch: id,
      status_url: statusUrl,
      total: keys.length,
      queued: keys.length - lostKeys,
      expires_at: at + BATCH_TTL_SECONDS * 1000,
      ignored,
      ...(job.warnings.length ? { warnings: job.warnings } : {}),
    },
  );
}

/** 别人的 key 在结果里只露后四位 */
function maskKey(key: string): string {
  return key.length >= 12 ? `…${key.slice(-4)}` : "…";
}

const OTHER_KEY_ERROR = "没有推出去：要看完整原因，带上这个 key 查这一批";

/**
 * 查结果的人看到的这一项：i 是它在这一批里的序号（从 0 起）。查的人自己带的那个 key 原样、完整；
 * 别的 key 只露后四位，原因只给状态码（code）和一句通用的话，不带提示、静音人数和实时活动的细节 ——
 * key 就是推送凭据，原因里有别人通道、令牌的名字：一个服务推给几百个订阅者，其中一位拿到查询地址，
 * 用自己的 key 来查，看不到同一批里别人的推送地址。发送方手里有整批的 key 和顺序，按 i 对得上；
 * 要看某一个的完整原因，带上那个 key 再查一次
 */
function viewFor(outcome: BatchOutcome, index: number, credential: string): BatchOutcome & { i: number } {
  if (outcome.key === credential) return { i: index, ...outcome };
  const { key, error, warnings: _warnings, live: _live, muted: _muted, ...rest } = outcome;
  return { i: index, ...rest, key: maskKey(key), ...(error ? { error: OTHER_KEY_ERROR } : {}) };
}

/**
 * GET /push/batch/{编号}：后台排队推的这一批，每个 key 的结果（和当场推的 results 同一个形状，多一个序号 i），按原来的顺序。
 * 还没推到的不列，pending 是还剩几个。只有查的人自己带的那个 key 是完整的，别的只露后四位（见 viewFor）。
 *
 * 只有发出这一批的人看得到：要带这一批里任意一个 key（或发送令牌）。编号不对、过期了、带的 key 不在这一批里，
 * 一律回同一句 404 —— 不让人拿编号或 key 试出别人的批次、试出哪些 key 存在。
 * 结果是消费者在别的节点写下的，KV 同步到这边可能要几十秒：刚推完的那一段晚一会儿才看得到
 */
export async function handleBatchStatus(
  request: Request,
  env: Env,
  id: string,
  credential: string | null,
): Promise<Response> {
  if (request.method !== "GET") return fail(405, "/push/batch/{编号} 只接受 GET");
  if (!credential) return fail(401, BATCH_NEEDS_KEY);
  if (!(await allowIp(env.RL_IP, request, "batchget"))) return rateLimited(BATCH_POLL_LIMITED);
  if (!isValidId(id)) return fail(404, BATCH_NOT_FOUND);

  const name = await batchName(id);
  const record = await unseal<BatchRecord>(id, await env.PIGEON_KV.get(name));
  if (!record || !Array.isArray(record.proofs) || !record.proofs.includes(await credentialProof(id, credential))) {
    return fail(404, BATCH_NOT_FOUND);
  }

  // 各段的结果。一段是从某个序号起连着的几个 key；消费者重复跑了同一段时，同一个序号取先列出来的那一份
  const byIndex = new Map<number, BatchOutcome>();
  let cursor: string | undefined;
  do {
    const page = await env.PIGEON_KV.list({ prefix: `${name}:`, ...(cursor ? { cursor } : {}) });
    const parts = await mapLimit(page.keys, READ_CONCURRENCY, async ({ name: part }) => unseal<BatchPart>(id, await env.PIGEON_KV.get(part)));
    for (const part of parts) {
      if (!part) continue;
      part.r.forEach((outcome, j) => {
        const index = part.s + j;
        if (index < record.total && !byIndex.has(index)) byIndex.set(index, outcome);
      });
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);

  const results = [...byIndex.entries()].sort(([a], [b]) => a - b).map(([index, outcome]) => viewFor(outcome, index, credential));
  const pending = record.total - results.length;
  return ok({
    batch: id,
    status: pending === 0 ? "done" : "pending",
    total: record.total,
    done: results.length,
    pending,
    delivered: results.reduce((sum, r) => sum + r.delivered, 0),
    created_at: record.at,
    expires_at: record.at + BATCH_TTL_SECONDS * 1000,
    // 半小时还没推完：多半是推到一半出了错、结果没写下来。这几个 key 推没推出去说不准，看手机上收没收到再决定要不要重发
    ...(pending > 0 && Date.now() - record.at > STALLED_AFTER_MS ? { stalled: true } : {}),
    results,
    ignored: record.ignored,
  });
}

/** 队列里的消息原样读回来要核对一遍：形状对不上的（别的版本写的、坏了的）丢掉 */
function readMessage(body: unknown): BatchMessage | null {
  if (!body || typeof body !== "object") return null;
  const m = body as Partial<BatchMessage>;
  const valid =
    m.v === 1 &&
    typeof m.b === "string" && isValidId(m.b) &&
    typeof m.at === "number" &&
    typeof m.s === "number" && Number.isInteger(m.s) && m.s >= 0 && m.s < MAX_QUEUED_KEYS &&
    Array.isArray(m.k) && m.k.length > 0 && m.k.every((key) => typeof key === "string") &&
    !!m.p && typeof m.p === "object" &&
    Array.isArray(m.w) && m.w.every((w) => typeof w === "string") &&
    typeof m.h === "string";
  return valid ? (m as BatchMessage) : null;
}

/** 后台排队推的来源：没有原请求（不进队列），给创建者的提醒里写这个入口（各种语言都一样的写法，见 tokens.ts sourceOf） */
const QUEUED_SOURCE_VIA = "/push";

/**
 * 推队列里的一段，返回估算用掉的子请求。budget 是这次调用还剩的；force：这次调用还什么都没推，
 * 第一个 key 再大也推（一个大群的 key 自己就超过预算时，和路径式推送一样照推，不然它永远排不出去）。
 *
 * 顺序刻意：先查、算出这次推得下前几个；推；记下结果（连同剩下那几个从哪个序号起）；最后才把剩下的交回队列。
 * 同一段被重复投递时，看到已经有结果就不再推：剩下的那一段要是还没有结果（上次记下结果之后、交回队列之前断了），
 * 再交一次，不会丢。反过来先交回去再推的话，推到一半断了重来，剩下的那段会进队两份、两份都推，没推过的人也收两遍。
 * 还剩的风险：推到一半断了（结果没记下），这一段重推时已经收到的人会再收一次；交回队列之后、确认之前断了，
 * 剩下的那段会多一份，两份几乎同时跑时（结果还没写下）那几个人也可能收两次
 */
async function runPart(env: Env, message: BatchMessage, budget: number, force: boolean, defer: Defer): Promise<number> {
  if (ttlLeft(message.at) === null) {
    console.error("批量推送：排了 24 小时还没推的一段，不再推");
    return 0;
  }
  const name = await batchName(message.b);
  const requeue = async (start: number) => {
    if (!env.PUSH_QUEUE) throw new Error("没有 PUSH_QUEUE 绑定，剩下的 key 送不回队列");
    const keys = message.k.slice(start - message.s);
    await env.PUSH_QUEUE.send({ ...message, s: start, k: keys } satisfies BatchMessage, { contentType: QUEUE_CONTENT_TYPE });
  };

  const done = await env.PIGEON_KV.get(partName(name, message.s));
  if (done !== null) {
    const part = await unseal<BatchPart>(message.b, done);
    const next = part?.n;
    if (typeof next === "number" && next > message.s && next < message.s + message.k.length &&
        (await env.PIGEON_KV.get(partName(name, next))) === null) {
      await requeue(next);
    }
    return 1;
  }

  // 这次调用的预算已经用得差不多了：整段原样送回队列，下一次调用再推
  if (!force && budget < PERSONAL_KEY_COST) {
    await requeue(message.s);
    return 1;
  }

  const { entries, overBudget, fit, cost } = await resolveBatch(env, message.k, message.p, budget);
  const take = overBudget ? (fit === 0 && force ? 1 : fit) : entries.length;
  if (take === 0) {
    await requeue(message.s);
    return budget;
  }
  const next = take < message.k.length ? message.s + take : undefined;

  const { outcomes } = await pushEntries(
    env,
    entries.slice(0, take),
    { own: message.p, warnings: message.w, host: message.h, acceptedAt: message.at },
    // 查不到的 key 按这一批计数（计数键是批次名字，本身是摘要，不含 IP 和编号）
    { request: new Request(`https://${message.h}/push`), via: QUEUED_SOURCE_VIA, missBucket: name },
    defer,
    { contain: true },
  );
  await writePart(env, message, outcomes, next);
  // 剩下的交回队列。交不回去就抛出、这一段稍后重来：那时看到已有结果，不再推，只把剩下的再交一次（见上）
  if (next !== undefined) await requeue(next);
  return cost;
}

/**
 * 队列的消费者（wrangler.toml 的 [[queues.consumers]]，max_batch_size = 1：一次调用一段，预算整份给它）。
 * 配大了也不出错：同一次调用里的几段共用一份预算，用完了的整段送回队列。
 * 某一段抛了异常（KV、队列出错）只让那一段稍后重来；认不出的消息丢掉
 */
export async function handleBatchQueue(batch: MessageBatch<unknown>, env: Env, ctx?: ExecutionContext): Promise<void> {
  const defer: Defer = typeof ctx?.waitUntil === "function" ? (work) => ctx.waitUntil(work) : undefined;
  let budget = BATCH_BUDGET;
  let started = false;
  for (const item of batch.messages) {
    const message = readMessage(item.body);
    if (!message) {
      console.error("批量推送：认不出的排队消息，丢掉");
      item.ack();
      continue;
    }
    try {
      const used = await runPart(env, message, budget, !started, defer);
      budget -= used;
      // 跳过的（已经推过、过期了）、原样送回队列的不算开了头：后面那段的第一个 key 照样能「再大也推」
      if (used > 1) started = true;
      item.ack();
    } catch (err) {
      console.error("批量推送：这一段没推完，稍后重来", err);
      item.retry({ delaySeconds: 30 });
    }
  }
}
