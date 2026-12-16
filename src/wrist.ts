import { isDeadToken, pushToDevice, wristTopic, type ApnsHeaders } from "./apns";
import { deadTokens, markDeadTokens, sha256 } from "./db";
import { messageRef } from "./missed";
import type { Account, Env, PushResult, Wrist, WristMode } from "./types";

/**
 * Apple Watch 自己收推送（手机关机、没电、没网时手表照样响）。
 *
 * 手表上没有账号 secret：手表 App 向 APNs 注册拿到令牌，经 WatchConnectivity 交给配对的 iPhone，
 * iPhone 用自己的凭据登记（POST /account/{id}/devices，platform=watchOS，见 routes/account.ts addWrist）。
 * 推给手表用哪个主题由服务端定（apns.ts wristTopic：主 App 的 bundle id 加 .watchkitapp），不收客户端给的。
 * 手表记在 Account.wrists 上，不在 devices 里：群发、实时活动、离线补收、到期撤回、设备列表都看不到它，
 * 只有这里照各块手表的投递方式推：
 *
 * - backup（默认，「手表作后备」）：先推 iPhone。iPhone 在身边时它的通知本来就会转到手表上，再推一份就响两次 ——
 *   所以等 iPhone 的通知扩展报「收到了」（复用离线补收的 POST …/received，见 recordWristReceipts），
 *   约 20 秒（WRIST_TIMING.backupDelayMs）没等到才推手表。推 iPhone 当场就失败了（令牌失效）的，不等，直接推手表。
 *   推给手表的那几条记个号（wsent:），之后撤回才知道要不要也撤手表上的
 * - both（「两边都提醒」）：和 iPhone 同时推，同一份内容
 * - sync（「手表只同步、不提醒」）：同时推一条静默推送（content-available），只更新手表上的收件箱和表盘
 *
 * 推给手表的就是推给配对的那台 iPhone 的那一份（同一拨：免打扰、分组静默、限流静默都一样），
 * 端到端加密的只有密文，手表用 iPhone 传过去的通道密钥自己解。通知体检不推手表。
 *
 * 等 20 秒不能挡着回应：每个入口（请求、cron 一轮、队列一批）开一个自己的登记处（wristWork，经 env.WRIST_WORK 传下去），
 * 回应之后、一轮做完之后只等自己登记的那几件（Workers 上交给 ctx.waitUntil）。大陆的 Node 运行时没有请求寿命的限制，照样在后台跑完；
 * cron 不等别的请求的手表推送，不然推送不断时一轮永远做不完
 *
 * 作后备时撤回赶在那 20 秒里：留个撤回记号（wsent: 的值是撤回时刻，2 分钟），等着的那边看到就不推了（retractedMeanwhile）
 */

export const WRIST_MODES = ["backup", "both", "sync"] as const satisfies readonly WristMode[];
export const DEFAULT_WRIST_MODE: WristMode = "backup";
/** 一个账号最多几块手表（一台 iPhone 同一时间只连一块，见 upsertWrist） */
export const MAX_WRISTS = 4;
/** 先推 iPhone，等它报收到最多等多久。测试里改小 */
export const WRIST_TIMING = { backupDelayMs: 20_000 };

/**
 * iPhone 刚收到的一条：`wrcpt:{账号 id}:{iPhone 令牌摘要}:{消息摘要}:{发出时刻}:{第几次提醒}`，值为空，2 分钟。
 * 只有通道和消息 id 的摘要，不含内容；等着推手表的那边读一次就过期
 */
export const WRIST_RECEIPT = "wrcpt:";
/** 手表替 iPhone 收了这一条（作后备时推了手表）：`wsent:{账号 id}:{手表令牌摘要}:{消息摘要}`，值为空，72 小时。撤回时据此也撤手表上的 */
export const WRIST_SENT = "wsent:";
/** KV 最短的过期是 60 秒；等的那边 20 秒后就读，2 分钟够了 */
const RECEIPT_TTL_SECONDS = 120;
const SENT_TTL_SECONDS = 72 * 3600;
/** 只记发出不到这么久的（重复提醒按第几次算，不看这个）：再早的，推不推手表早就定了 */
export const RECEIPT_WINDOW_MS = 60_000;
/** 一次最多记几条（iPhone 的通知扩展一次只报一条，赶上前一次还没回来的才合在一起报） */
export const MAX_WRIST_RECEIPTS = 10;
/** 验手表令牌的后台推送最多等这么久，慢了就放行（和 guard.ts 验 iPhone 令牌一样） */
const PROBE_TIMEOUT_MS = 5_000;
/** 每块手表推一条最多多花几个子请求：读失效墓碑、读回报、读撤回记号、推（含一次重试）、记号（见 push.ts deliveryCost） */
export const WRIST_COST = 6;

export const WRIST_PAIRED_MISSING = "paired_with 不是这个账号里的 iPhone：先登记这台 iPhone，再替它的手表登记";
export const WRIST_TOKEN_INVALID = "手表的推送令牌无效：在手表上重新打开 Pigeon 再试";
export const WRIST_FULL = `一个账号最多登记 ${MAX_WRISTS} 块 Apple Watch，请先在别的 iPhone 上关掉手表推送`;
/**
 * 中国大陆服务的隐私政策（runtime/node/mainland-pages.ts）还没写手表这一项：在那之前不收手表登记，
 * 手表的令牌、和 iPhone 的配对、收到回报（wrcpt:）、替收记号（wsent:）一样都不在大陆服务上处理。
 * iPhone 上的通知照常由系统转到手表上。政策写好、POLICY_VERSION 升级之后再放开（见 routes/account.ts addWrist）
 */
export const WRIST_MAINLAND = "中国大陆服务暂不支持 Apple Watch 单独收推送：iPhone 收到的通知照常会转到手表上";

// ── 登记 ────────────────────────────────────────────────────────────

const text = (value: unknown): string => (typeof value === "string" ? value : "");

/** 是不是在替手表登记（旧版 App 从不带 platform） */
export function isWristRegistration(body: Record<string, unknown>): boolean {
  return text(body.platform).toLowerCase() === "watchos";
}

/**
 * 从登记请求里认出一块手表：{ platform: "watchOS", device_token, environment, device_name, paired_with, wrist_mode }。
 * paired_with 是替它登记的那台 iPhone 自己的推送令牌（完整的），必须已经在这个账号里。认不出返回原因
 */
export function parseWrist(body: Record<string, unknown>, account: Pick<Account, "devices">, now = Date.now()): Wrist | string {
  const token = text(body.device_token).trim();
  if (!token) return "缺少 device_token —— 手表 App 向 APNs 注册后拿到的那个值";
  if (token.length > 200 || !/^[A-Za-z0-9]+$/.test(token)) return "device_token 格式不对";
  const pairedWith = text(body.paired_with).trim();
  if (!pairedWith || !account.devices.some((d) => d.token === pairedWith)) return WRIST_PAIRED_MISSING;
  if (account.devices.some((d) => d.token === token)) return "这是一台 iPhone 的令牌，不是手表的";
  const env = text(body.environment).toLowerCase() === "sandbox" ? "sandbox" : "production";
  const name = text(body.device_name).trim().slice(0, 40) || "Apple Watch";
  const requested = text(body.wrist_mode);
  const mode = (WRIST_MODES as readonly string[]).includes(requested) ? (requested as WristMode) : DEFAULT_WRIST_MODE;
  return { token, env, name, addedAt: now, pairedWith, mode };
}

/**
 * 记上这块手表。同一个令牌：改环境、名字、投递方式、配对的 iPhone；同一台 iPhone 先前登记的别的手表顶掉
 * （一台 iPhone 同一时间只连着一块手表，换了表、手表重装了 App 都是新令牌）。
 * 返回 unchanged（一模一样，不必写）、changed、full（满了，什么都没改）
 */
export function upsertWrist(account: Account, wrist: Wrist): "unchanged" | "changed" | "full" {
  const list = account.wrists ?? [];
  const same = list.find((w) => w.token === wrist.token);
  const replaced = list.filter((w) => w.token !== wrist.token && w.pairedWith === wrist.pairedWith);
  if (same && replaced.length === 0 && same.env === wrist.env && same.name === wrist.name
    && same.mode === wrist.mode && same.pairedWith === wrist.pairedWith) {
    return "unchanged";
  }
  const kept = list.filter((w) => w.token !== wrist.token && w.pairedWith !== wrist.pairedWith);
  if (kept.length >= MAX_WRISTS) return "full";
  account.wrists = [...kept, same ? { ...wrist, addedAt: same.addedAt } : wrist];
  return "changed";
}

/** 配对的 iPhone 已经不在账号里的手表摘掉（那台被移除、删了 App 令牌失效被摘掉）。返回摘没摘到 */
export function pruneWrists(account: Account): boolean {
  if (!account.wrists) return false;
  const phones = new Set(account.devices.map((d) => d.token));
  const kept = account.wrists.filter((w) => phones.has(w.pairedWith));
  if (kept.length === account.wrists.length) return false;
  if (kept.length > 0) account.wrists = kept;
  else delete account.wrists;
  return true;
}

/** 按完整令牌或不少于 12 位的前缀摘掉一块手表（和移除设备一个规矩）。返回摘掉的那块；没有、或者前缀对上不止一块，返回 null */
export function removeWrist(account: Account, token: string): Wrist | null {
  const matches = (account.wrists ?? []).filter((w) => w.token === token || (token.length >= 12 && w.token.startsWith(token)));
  const [removed] = matches;
  if (!removed || matches.length > 1) return null;
  const kept = (account.wrists ?? []).filter((w) => w !== removed);
  if (kept.length > 0) account.wrists = kept;
  else delete account.wrists;
  return removed;
}

/** 账号视图里的手表：令牌只回前 12 位（和设备一样），配对的 iPhone 也只回前 12 位 */
export function wristView(account: Pick<Account, "wrists">): Record<string, unknown>[] {
  return (account.wrists ?? []).map((w) => ({
    token_prefix: w.token.slice(0, 12),
    environment: w.env,
    name: w.name,
    mode: w.mode,
    paired_prefix: w.pairedWith.slice(0, 12),
    added_at: w.addedAt,
  }));
}

/**
 * 推一条要多花的子请求（见 push.ts deliveryCost）。没有手表是 0。
 * 只算配对的 iPhone 还在账号里的：iPhone 因令牌失效被摘掉之后（db.ts pruneDeadDevices），它的手表要等下次登记手表时
 * 才清掉（pruneWrists），这期间 wristSteps 本来就不推给它，不该再占一批推送的子请求预算
 */
export function wristCost(recipients: ReadonlyArray<Pick<Account, "devices"> & { wrists?: Wrist[] }>): number {
  return WRIST_COST * recipients.reduce((sum, account) => {
    if (!account.wrists?.length) return sum;
    const phones = new Set(account.devices.map((d) => d.token));
    return sum + account.wrists.filter((w) => phones.has(w.pairedWith)).length;
  }, 0);
}

const PROBE_PAYLOAD = { aps: { "content-available": 1 }, probe: "1" };

function probeHeaders(env: Pick<Env, "APNS_TOPIC">): ApnsHeaders {
  return { "apns-push-type": "background", "apns-priority": "5", "apns-expiration": "0", "apns-topic": wristTopic(env) };
}

/**
 * 登记之前验一下手表的令牌：用手表 App 的主题推一条不显示的后台推送。Apple 回令牌无效（包括「不是这个主题的」）就不收；
 * 慢了、Apple 出故障就放行 —— 宁可放进一个验不了的，不能把真用户卡在这一步。没配 APNs 密钥（本地测试）不验
 */
export async function probeWrist(env: Env, wrist: Pick<Wrist, "token" | "env">): Promise<"valid" | "invalid" | "unknown"> {
  if (!env.APNS_KEY_P8) return "unknown";
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), PROBE_TIMEOUT_MS);
  });
  try {
    const result = await Promise.race([pushToDevice(env, wrist, PROBE_PAYLOAD, probeHeaders(env)), timeout]);
    if (!result) return "unknown";
    if (result.status === 200) return "valid";
    return isDeadToken(result) || result.reason === "DeviceTokenNotForTopic" ? "invalid" : "unknown";
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

// ── iPhone 报收到 ───────────────────────────────────────────────────

/** 手表和 iPhone 在键里只以令牌的摘要出现 */
async function ref(kind: string, token: string): Promise<string> {
  return (await sha256(`${kind}\n${token}`)).slice(0, 20);
}

/** iPhone 报来的一条：哪个通道的哪条消息、哪一版（发出时刻）、第几次提醒（原消息没有） */
export interface WristReceipt {
  channelId: string;
  messageId: string;
  at: number;
  reminder?: number;
}

/**
 * 从 POST …/received 的请求体里认出要给手表看的那几条：{ messages: [{ channel_id, id, sent_at, reminder? }] }。
 * 只要发出不到 RECEIPT_WINDOW_MS 的（重复提醒的 sent_at 是原消息的，按 reminder 认），最多 MAX_WRIST_RECEIPTS 条
 */
export function parseWristReceipts(body: Record<string, unknown>, now = Date.now()): WristReceipt[] {
  const list = Array.isArray(body.messages) ? body.messages : [];
  const out: WristReceipt[] = [];
  for (const raw of list) {
    if (out.length >= MAX_WRIST_RECEIPTS) break;
    if (!raw || typeof raw !== "object") continue;
    const item = raw as Record<string, unknown>;
    const channelId = item.channel_id;
    const messageId = item.id;
    const at = typeof item.sent_at === "string" ? Number(item.sent_at) : item.sent_at;
    const rawReminder = typeof item.reminder === "string" ? Number(item.reminder) : item.reminder;
    const reminder = typeof rawReminder === "number" && Number.isInteger(rawReminder) && rawReminder >= 2 && rawReminder <= 100 ? rawReminder : undefined;
    if (typeof channelId !== "string" || !channelId || channelId.length > 64) continue;
    if (typeof messageId !== "string" || !messageId || messageId.length > 1024) continue;
    if (typeof at !== "number" || !Number.isFinite(at) || at <= 0) continue;
    // 原消息只认刚发出的；提醒按第几次认，发出时刻是原消息的（最多两小时前，见 push.ts REPEAT_WINDOW_MS）
    const age = now - at;
    if (age < -5 * 60_000 || age > (reminder ? 3 * 3600_000 : RECEIPT_WINDOW_MS)) continue;
    out.push({ channelId, messageId, at, ...(reminder ? { reminder } : {}) });
  }
  return out;
}

/** 这台 iPhone 配着一块「手表作后备」的手表 */
function backsUp(account: Pick<Account, "wrists">, phone: string): boolean {
  return (account.wrists ?? []).some((w) => w.pairedWith === phone && w.mode === "backup");
}

/**
 * 这一次是不是只替手表报收到（iPhone 通知扩展的 WristReceipts 发的）：这台 iPhone 配着作后备的手表，
 * 一次不超过 MAX_WRIST_RECEIPTS 条，每一条都是刚发出、本账号通道里的。是的话限流另算（见 routes/missed.ts）：
 * iPhone 每收到一条就报一次，和离线补收的每分钟 20 次挤在一起，告警一密，超出的那几条手表就会再响一次
 */
export function wristReceiptsOnly(account: Pick<Account, "wrists" | "channelIds">, phone: string, body: Record<string, unknown>, now = Date.now()): boolean {
  if (!backsUp(account, phone) || !Array.isArray(body.messages)) return false;
  const count = body.messages.length;
  if (count === 0 || count > MAX_WRIST_RECEIPTS) return false;
  const owned = new Set(account.channelIds);
  return parseWristReceipts(body, now).filter((r) => owned.has(r.channelId)).length === count;
}

async function receiptKey(accountId: string, phone: string, channelId: string, messageId: string, at: number, reminder?: number): Promise<string> {
  return `${WRIST_RECEIPT}${accountId}:${await ref("phone", phone)}:${await messageRef(channelId, messageId)}:${at}:${reminder ?? 0}`;
}

/**
 * iPhone 报收到（routes/missed.ts handleReceived）：这台 iPhone 配着一块「手表作后备」的手表时，刚收到的几条各记一笔，
 * 等着推手表的那边看到就不推了。别的设备、别的投递方式什么都不记。返回记了几条
 */
export async function recordWristReceipts(env: Env, account: Pick<Account, "id" | "wrists" | "channelIds">, phone: string, body: Record<string, unknown>, now = Date.now()): Promise<number> {
  if (!backsUp(account, phone)) return 0;
  // 只记本账号通道里的：报来的通道不归这个账号，就是乱写的，不替它写 KV
  const owned = new Set(account.channelIds);
  const receipts = parseWristReceipts(body, now).filter((r) => owned.has(r.channelId));
  await Promise.all(receipts.map(async (r) => {
    try {
      await env.PIGEON_KV.put(await receiptKey(account.id, phone, r.channelId, r.messageId, r.at, r.reminder), "", { expirationTtl: RECEIPT_TTL_SECONDS });
    } catch (err) {
      // 记不下：那边会推手表，最多响两次，不会漏
      console.error("手表后备的回报记不下", err);
    }
  }));
  return receipts.length;
}

// ── 投递 ────────────────────────────────────────────────────────────

/** 推给 iPhone 的一拨：那一份 payload、推给了哪些令牌、Apple 收下了哪些 */
export interface WristBatch {
  payload: Record<string, unknown>;
  targets: string[];
  results: Pick<PushResult, "deviceToken" | "status">[];
}

export interface WristDelivery {
  recipients: ReadonlyArray<Pick<Account, "id" | "devices" | "wrists">>;
  channelId: string;
  messageId: string;
  sentAt: number;
  /** 推给 iPhone 的请求头（折叠标识、有效期）：手表照用，换个主题 */
  headers: ApnsHeaders;
  /** 补发的重复提醒是第几次 */
  reminder?: number;
  batches: WristBatch[];
  /** 入口的 ctx.waitUntil（有就也交给它） */
  defer?: (work: Promise<unknown>) => void;
}

/** 一块手表这一次怎么推 */
export interface WristStep {
  accountId: string;
  wrist: Wrist;
  payload: Record<string, unknown>;
  /** now：马上推；wait：等 iPhone 报收到，没报才推 */
  when: "now" | "wait";
}

/**
 * 每块手表这一次怎么推（纯函数，测试直接核对）。找不到配对的 iPhone 在哪一拨里的不推（它不在账号里了、或者这次没推给它）；
 * 作后备的，iPhone 那一份 Apple 当场没收下（失效、被拒）就不等了
 */
export function wristSteps(delivery: Pick<WristDelivery, "recipients" | "batches">): WristStep[] {
  const steps: WristStep[] = [];
  for (const account of delivery.recipients) {
    for (const wrist of account.wrists ?? []) {
      const batch = delivery.batches.find((b) => b.targets.includes(wrist.pairedWith));
      if (!batch) continue;
      const phoneTook = batch.results.some((r) => r.deviceToken === wrist.pairedWith && r.status === 200);
      steps.push({
        accountId: account.id,
        wrist,
        payload: batch.payload,
        when: wrist.mode === "backup" && phoneTook ? "wait" : "now",
      });
    }
  }
  return steps;
}

/**
 * 推给手表的那一份：提醒的（backup、both）就是推给 iPhone 的那一份原样，换个主题；
 * 只同步的（sync）换成静默推送 —— aps 只留 content-available，标题正文挪到顶层的 wrist_alert，手表 App 在后台收下
 */
export function wristPush(mode: WristMode, payload: Record<string, unknown>, headers: ApnsHeaders, env: Pick<Env, "APNS_TOPIC">): { payload: Record<string, unknown>; headers: ApnsHeaders } {
  if (mode !== "sync") return { payload, headers: { ...headers, "apns-topic": wristTopic(env) } };
  const { aps, ...rest } = payload;
  const alert = (aps as Record<string, unknown> | undefined)?.alert;
  const silent: Record<string, unknown> = { ...rest, aps: { "content-available": 1 } };
  if (alert && typeof alert === "object") silent.wrist_alert = alert;
  const quiet: ApnsHeaders = { "apns-push-type": "background", "apns-priority": "5", "apns-topic": wristTopic(env) };
  if (headers["apns-expiration"]) quiet["apns-expiration"] = headers["apns-expiration"];
  return { payload: silent, headers: quiet };
}

/**
 * 推完 iPhone 之后（push.ts deliverInternal）：照各块手表的投递方式推手表。不挡着回应 ——
 * 登记成后台工作，入口和 cron 等它做完（见文件开头）。没有手表的账号什么都不做，一次 KV 都不读
 */
export function wristsAfterDelivery(env: Env, delivery: WristDelivery): void {
  const steps = wristSteps(delivery);
  if (steps.length === 0) return;
  track(env, deliverToWrists(env, steps, delivery), delivery.defer);
}

async function deliverToWrists(env: Env, steps: WristStep[], delivery: WristDelivery): Promise<void> {
  const dead = await deadTokens(env, steps.map((s) => s.wrist));
  const live = steps.filter((s) => !dead.has(s.wrist.token));
  const waiting = live.filter((s) => s.when === "wait");
  await Promise.all([
    ...live.filter((s) => s.when === "now").map((s) => sendToWrist(env, s, delivery)),
    waiting.length === 0 ? Promise.resolve() : (async () => {
      await pause(WRIST_TIMING.backupDelayMs);
      await Promise.all(waiting.map(async (s) => {
        if (await phoneReceived(env, s, delivery)) return;
        // 等的这 20 秒里发送方撤回了（见 wristsAfterRetraction）：手表上就别再冒出这条
        if (await retractedMeanwhile(env, s, delivery)) return;
        await sendToWrist(env, s, delivery);
      }));
    })(),
  ]);
}

/** iPhone 报过收到了没有。读不出来当没报：多推一次手表最多响两次，不推可能就漏了 */
async function phoneReceived(env: Env, step: WristStep, delivery: WristDelivery): Promise<boolean> {
  try {
    const key = await receiptKey(step.accountId, step.wrist.pairedWith, delivery.channelId, delivery.messageId, delivery.sentAt, delivery.reminder);
    return (await env.PIGEON_KV.get(key)) !== null;
  } catch {
    return false;
  }
}

async function sentKey(accountId: string, wrist: string, channelId: string, messageId: string): Promise<string> {
  return `${WRIST_SENT}${accountId}:${await ref("wrist", wrist)}:${await messageRef(channelId, messageId)}`;
}

/**
 * wsent: 的值：空的是「推过手表」；RETRACTED_MARK 开头的是「还没推手表就撤回了」，后面跟撤回的时刻（毫秒），
 * RETRACTED_TTL_SECONDS 后过期 —— 等着的那边（最多等 20 秒）读到它就不推了
 */
const RETRACTED_MARK = "retracted@";
const RETRACTED_TTL_SECONDS = 120;

/**
 * 作后备的手表还没推、发送方就撤回了：撤回的时刻不早于这一版发出的时刻才算（撤回之后又用同一个 id 推了新的一版，新的照推）。
 * 读不出来当没撤回：多推一次最多手表上多一条，不推可能就漏了
 */
async function retractedMeanwhile(env: Env, step: WristStep, delivery: WristDelivery): Promise<boolean> {
  try {
    const value = await env.PIGEON_KV.get(await sentKey(step.accountId, step.wrist.token, delivery.channelId, delivery.messageId));
    if (!value?.startsWith(RETRACTED_MARK)) return false;
    return Number(value.slice(RETRACTED_MARK.length)) >= delivery.sentAt;
  } catch {
    return false;
  }
}

async function sendToWrist(env: Env, step: WristStep, delivery: WristDelivery): Promise<PushResult> {
  const { payload, headers } = wristPush(step.wrist.mode, step.payload, delivery.headers, env);
  const result = await pushToDevice(env, step.wrist, payload, headers);
  if (isDeadToken(result)) {
    // 手表上删了 Pigeon：立墓碑，之后跳过。手机下次交来新令牌时重新登记、墓碑作废
    await markDeadTokens(env, [step.wrist.token]);
  } else if (result.status === 200 && step.wrist.mode === "backup") {
    try {
      await env.PIGEON_KV.put(await sentKey(step.accountId, step.wrist.token, delivery.channelId, delivery.messageId), "", { expirationTtl: SENT_TTL_SECONDS });
    } catch {
      // 记不下：之后撤回时手表上那条撤不掉，手表 App 打开、iPhone 同步过来时照样删
    }
  }
  return result;
}

/** 撤回（push.ts retract）：撤回那一份推给 iPhone 之后，手表上收过这条的也撤 */
export interface WristRetraction {
  recipients: ReadonlyArray<Pick<Account, "id" | "devices" | "wrists">>;
  /** 撤回推给了哪些 iPhone（令牌）：只撤配着它们的手表（到期撤回只推给当初收到了的，见 push.ts runExpiries） */
  phones: readonly string[];
  channelId: string;
  messageId: string;
  payload: Record<string, unknown>;
  headers: ApnsHeaders;
  defer?: (work: Promise<unknown>) => void;
}

/**
 * 撤回、到期撤回：都提醒的、只同步的手表一定收过，照推；作后备的只有替 iPhone 收过这条（记着号）才推，推完去掉记号 ——
 * 手表没收过的不必在手表上冒出一条「此消息已撤回」
 */
export function wristsAfterRetraction(env: Env, retraction: WristRetraction): void {
  const paired = new Set(retraction.phones);
  const steps = retraction.recipients.flatMap((account) =>
    (account.wrists ?? []).filter((w) => paired.has(w.pairedWith)).map((wrist) => ({ accountId: account.id, wrist })));
  if (steps.length === 0) return;
  const retractedAt = Date.now();
  track(env, (async () => {
    const dead = await deadTokens(env, steps.map((s) => s.wrist));
    await Promise.all(steps.filter((s) => !dead.has(s.wrist.token)).map(async ({ accountId, wrist }) => {
      if (wrist.mode === "backup") {
        const key = await sentKey(accountId, wrist.token, retraction.channelId, retraction.messageId);
        const sent = await env.PIGEON_KV.get(key).catch(() => null);
        if (sent === null) {
          // 手表还没替 iPhone 收这条：可能正等着那 20 秒。留个记号，等着的那边看到就不推了（见 retractedMeanwhile）
          await env.PIGEON_KV.put(key, `${RETRACTED_MARK}${retractedAt}`, { expirationTtl: RETRACTED_TTL_SECONDS }).catch(() => undefined);
          return;
        }
        // 撤回过一次了
        if (sent.startsWith(RETRACTED_MARK)) return;
        await env.PIGEON_KV.delete(key).catch(() => undefined);
      }
      const { payload, headers } = wristPush(wrist.mode, retraction.payload, retraction.headers, env);
      const result = await pushToDevice(env, wrist, payload, headers);
      if (isDeadToken(result)) await markDeadTokens(env, [wrist.token]);
    }));
  })(), retraction.defer);
}

// ── 后台工作 ────────────────────────────────────────────────────────

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 一次调用自己的手表推送（index.ts 的 fetch、scheduled、queue 各开一个，经 env.WRIST_WORK 传下去）。
 * 只等自己登记的：大陆的 Node 运行时是一个常驻进程，cron 一轮要是等「进程里所有手表推送」，
 * 别人的推送源源不断时就永远等不完，下一轮 cron 也开不了（调度器不让同一个 cron 叠着跑）。
 * Workers 上同理：一个请求不该替同一个 isolate 里别的请求等到 waitUntil 的上限
 */
export interface WristWork {
  /** 交给 env.WRIST_WORK */
  add: (work: Promise<unknown>) => void;
  /** 还没做完的几件 */
  pending: () => number;
  /** 等这一次登记的都做完。出错不抛 */
  settled: () => Promise<void>;
}

export function wristWork(): WristWork {
  const jobs = new Set<Promise<unknown>>();
  return {
    add(work) {
      jobs.add(work);
      void work.finally(() => jobs.delete(work)).catch(() => undefined);
    },
    pending: () => jobs.size,
    async settled() {
      // 这一次的推送都在 runCron、请求处理返回之前登记完，之后不会再加：循环只是保险，一定走得完
      while (jobs.size > 0) await Promise.allSettled([...jobs]);
    },
  };
}

/** 没有入口给的登记处（测试直接调 deliver）时，手表推送记在这里，测试用 wristWorkSettled 等 */
const running = new Set<Promise<void>>();

function track(env: Pick<Env, "WRIST_WORK">, work: Promise<unknown>, defer?: (work: Promise<unknown>) => void): void {
  const job: Promise<void> = work.then(() => undefined, (err) => console.error("推给 Apple Watch 出错", err));
  if (env.WRIST_WORK) {
    env.WRIST_WORK(job);
  } else {
    running.add(job);
    void job.finally(() => running.delete(job));
  }
  defer?.(job);
}

/** 眼下还有没做完、又没有入口登记处的手表推送（测试用） */
export function wristWorkPending(): number {
  return running.size;
}

/** 等没有入口登记处的手表推送都做完（测试用）。出错不抛 */
export async function wristWorkSettled(): Promise<void> {
  while (running.size > 0) await Promise.allSettled([...running]);
}
