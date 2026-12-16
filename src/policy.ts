import type { Channel, Env, PushParams } from "./types";

/**
 * 免打扰时段。
 *
 * 时区存 IANA 名字而不是 UTC 偏移量 —— 偏移量会随夏令时变，存死了的话
 * 用户在半年后会发现免打扰早了或晚了一小时，而且完全想不到是这个原因。
 */
export interface QuietHours {
  /** "23:00" */
  start: string;
  /** "08:00" */
  end: string;
  /** IANA 时区名，如 "Asia/Shanghai" */
  timezone: string;
}

const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

export function parseQuietHours(raw: unknown): QuietHours | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const value = raw as Record<string, unknown>;
  const start = String(value.start ?? "");
  const end = String(value.end ?? "");
  const timezone = String(value.timezone ?? "");
  if (!TIME_RE.test(start) || !TIME_RE.test(end) || !timezone) return undefined;
  // 起止相同等于"全天免打扰"，那显然不是用户想要的，当没设
  if (start === end) return undefined;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: timezone });
  } catch {
    return undefined;
  }
  return { start, end, timezone };
}

function minutesInZone(now: Date, timezone: string): number | null {
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).formatToParts(now);
    const hour = Number(parts.find((p) => p.type === "hour")?.value);
    const minute = Number(parts.find((p) => p.type === "minute")?.value);
    if (Number.isNaN(hour) || Number.isNaN(minute)) return null;
    // 有些实现午夜会给 "24"，规范化掉
    return (hour % 24) * 60 + minute;
  } catch {
    return null;
  }
}

function toMinutes(time: string): number {
  const [h, m] = time.split(":");
  return Number(h) * 60 + Number(m);
}

/**
 * 现在是否处于免打扰时段。
 *
 * 跨午夜是常态（23:00–08:00），所以不能简单地比较 start <= now <= end。
 * 起点晚于终点时，区间是"从 start 到午夜"加"从午夜到 end"两段的并集。
 */
export function isQuietNow(quiet: QuietHours, now: Date = new Date()): boolean {
  const current = minutesInZone(now, quiet.timezone);
  if (current === null) return false;

  const start = toMinutes(quiet.start);
  const end = toMinutes(quiet.end);

  return start < end
    ? current >= start && current < end
    : current >= start || current < end;
}

/**
 * 免打扰期间把通知降级，而不是丢掉。
 *
 * 丢掉的话用户第二天早上根本不知道半夜发生过什么 —— 而这恰恰是监控告警最
 * 需要留痕的时刻。降成 passive：不响、不亮屏、不进横幅，但照常进通知中心
 * 和历史，醒来一眼就能看全。
 */
export function applyQuietHours(params: PushParams): PushParams {
  const quieted = { ...params, level: "passive" };
  delete quieted.sound;
  delete quieted.call;
  delete quieted.volume;
  // 链接铃声（一段语音）也是铃声：静默的消息不去下载、不播放
  delete quieted.soundUrl;
  return quieted;
}

// ── 去重 ────────────────────────────────────────────────────────────

/** 默认关闭：去重会丢消息，必须由用户明确开启 */
export const DEDUPE_MAX_SECONDS = 3600;

async function contentHash(channelKey: string, params: PushParams): Promise<string> {
  // 只取用户看得见的部分。带上 level 是因为同样的文案从 passive 升到
  // timeSensitive 是一次有意义的状态变化，不该被当成重复压掉。
  const material = [
    channelKey,
    params.title ?? "",
    params.subtitle ?? "",
    params.body ?? "",
    params.level ?? "",
    // 加密消息没有明文可比。不把密文算进来，窗口内的每一条加密消息都会被当成
    // 同一条压掉。密文每次随机，所以加密消息实际上不去重 —— 宁可多响，不能吞
    params.ciphertext ?? "",
    // status 和 id 也算：文案一样的「进行中」和「已恢复」是一件事的两个状态，
    // 文案一样、id 不同的是两件事。原先都被当成重复吞掉 —— 事件在 App 里永远停在「进行中」
    params.status ?? "",
    params.id ?? "",
  ].join("\u0000");
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(material));
  return [...new Uint8Array(digest)]
    .slice(0, 12)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * 窗口内是否已经推过一模一样的内容。
 *
 * 服务挂掉时监控会每分钟重复喊同一句话，几十条一模一样的通知既盖掉了别的
 * 消息，也让人开始无视这个通道。
 *
 * 用 KV 的 expirationTtl 做窗口，不必自己清理。KV 是最终一致的，理论上
 * 并发的两条可能都读到"没推过"而双双放行 —— 这里接受：去重漏一条只是多响
 * 一次，而误判成重复会**永久丢掉一条告警**，两者代价不对等。
 */
export async function isDuplicate(
  env: Env,
  channelKey: string,
  params: PushParams,
  windowSeconds: number,
): Promise<boolean> {
  if (windowSeconds <= 0) return false;
  return (await markOnce(env, await dedupeKeyOf(channelKey, params), windowSeconds)) === "duplicate";
}

const DEDUPE = "dedupe:";

async function dedupeKeyOf(channelKey: string, params: PushParams): Promise<string> {
  return `${DEDUPE}${channelKey}:${await contentHash(channelKey, params)}`;
}

/** 窗口内见过 → duplicate；没见过就记下 → marked；去重本身出了错 → off（当作没开） */
async function markOnce(env: Env, key: string, windowSeconds: number): Promise<"duplicate" | "marked" | "off"> {
  const ttl = Math.min(windowSeconds, DEDUPE_MAX_SECONDS);
  try {
    if (await env.PIGEON_KV.get(key)) return "duplicate";
    // KV 的 expirationTtl 最小 60 秒，比这更短的窗口只能按 60 秒记
    await env.PIGEON_KV.put(key, "1", { expirationTtl: Math.max(60, ttl) });
    return "marked";
  } catch {
    // 去重机制自身出问题时，宁可多推一条也不能吞掉告警
    return "off";
  }
}

/**
 * 撤掉 applyPolicy 刚记下的去重标记（PolicyOutcome.dedupeKey）。一台都没送到时由投递方调用：
 * 发送方拿到 502 会重试，标记留着的话，窗口内的重试被当成重复压掉 —— 这条告警就再也发不出去了。
 * 标记仍在投递前写下，是为了挡住同时到的两条（比如几台 Alertmanager 一起发同一组告警）
 */
export async function releaseDedupe(env: Env, key: string): Promise<void> {
  try {
    await env.PIGEON_KV.delete(key);
  } catch {
    // 撤不掉也只是这一个窗口内的重试被压掉，和原先一样，不影响这次的响应
  }
}

// ── 通道策略 ────────────────────────────────────────────────────────

export interface ChannelPolicy {
  quietHours?: QuietHours;
  /** 去重窗口秒数，0 或缺省为关闭 */
  dedupeWindow?: number;
  /** 只接受端到端加密的消息。防的是「某个脚本忘了加密，明文就这么推出去了」 */
  e2eOnly?: boolean;
  /**
   * 高频通道：每分钟按高频那一档算（见 ratelimit.ts BURST_TIER）。只有个人通道能开，群组里不算数（见 push.ts pushLimits）。
   * 只存 true。保留、关掉看原始请求体里有没有 burst 这个键（见 routes/account.ts handleUpdateChannel）：
   * 1.1 (155) 的 App 整份交策略时不带它，不能因此被关掉
   */
  burst?: boolean;
}

export function parsePolicy(raw: unknown): ChannelPolicy {
  if (!raw || typeof raw !== "object") return {};
  const value = raw as Record<string, unknown>;
  const policy: ChannelPolicy = {};

  const quiet = parseQuietHours(value.quietHours);
  if (quiet) policy.quietHours = quiet;

  const window = Number(value.dedupeWindow);
  if (Number.isFinite(window) && window > 0) {
    policy.dedupeWindow = Math.min(Math.floor(window), DEDUPE_MAX_SECONDS);
  }
  // 只认严格的 true：这个开关一旦误开，所有明文推送都会被拒，不能被 "false" 这类字符串蒙混打开
  if (value.e2eOnly === true) policy.e2eOnly = true;
  // 同样只认严格的 true。这里看不出「没写」和「写了 false」的分别 —— 关掉高频由 handleUpdateChannel 看原始请求体决定
  if (value.burst === true) policy.burst = true;
  return policy;
}

/**
 * 请求体的 policy 里对高频开关说了什么：true 打开，false 关掉，没写（或者不是布尔）是 undefined —— 留着原来的。
 * 不是布尔的一律当没写：写坏的客户端既不该悄悄打开，也不该悄悄关掉
 */
export function requestedBurst(rawPolicy: unknown): boolean | undefined {
  if (!rawPolicy || typeof rawPolicy !== "object" || Array.isArray(rawPolicy)) return undefined;
  const burst = (rawPolicy as Record<string, unknown>).burst;
  return typeof burst === "boolean" ? burst : undefined;
}

/**
 * PATCH 通道的整个请求体对高频开关说了什么（同 requestedBurst 的三种结果）。可以写在两处：
 * - 顶层的 burst：只拨这个开关，免打扰、去重、「只接受加密消息」原样留着。App 这么交 —— 不用连整份策略一起交，
 *   也就不会拿手里旧的快照把别处刚存的设置冲回去
 * - policy.burst：整份替换策略时顺带
 * 两处都写了以顶层为准
 */
export function requestedBurstSwitch(body: Record<string, unknown>): boolean | undefined {
  return typeof body.burst === "boolean" ? body.burst : requestedBurst(body.policy);
}

/** 这些字段是消息内容本身，只收加密的通道里一个都不能以明文出现（它们本该加密进密文） */
const PLAINTEXT_FIELDS: [keyof PushParams, string][] = [
  ["title", "标题"],
  ["subtitle", "副标题"],
  ["body", "正文"],
  ["markdown", "markdown"],
  ["url", "链接"],
  ["tags", "标签"],
  ["copy", "复制内容"],
  // 链接铃声多半是这条消息念出来的语音，也是内容
  ["soundUrl", "链接铃声"],
];

/**
 * 只收加密的通道里以明文带着的图片地址：不拒收（旧脚本一直这么发，旧版 App 也只认明文的图片），
 * 但说一声 —— 服务器和图片所在的服务器都看得到这个地址。新版 App 能从密文里取图片、图标
 */
export function plaintextNotes(channel: Pick<Channel, "policy">, own: PushParams): string[] {
  if (!channel.policy?.e2eOnly || !own.ciphertext) return [];
  return (["image", "images", "icon"] as const)
    .filter((field) => own[field])
    .map((field) => `这个通道只收加密消息，${field} 却是明文：服务器看得到这个地址。新版 App 支持把它一起加密进密文`);
}

/**
 * 通道要求端到端加密、而这条消息带着明文 —— 返回拒收的理由；没问题返回 null。
 *
 * params 是合上通道默认值之后的全部参数，own 是这次请求自己带来的。明文字段只查 own：
 * 默认值是创建者自己在 App 里设的，不是哪个脚本忘了加密带出来的。
 *
 * 原先只看有没有密文：「密文 + 明文标题」照样放行，锁屏上显示的正是那个明文标题，
 * 「只收加密」的承诺在这里落空。
 */
export function plaintextRejection(channel: Channel, params: PushParams, own: PushParams = params): string | null {
  if (!channel.policy?.e2eOnly) return null;
  // 撤回只看 id：没有内容可加密，带来的标题正文也一个字都不会推出去
  if (params.delete === "1") return null;
  if (!params.ciphertext) {
    return "这个通道只收加密消息。请用加密工具（如 pigeon-send）加密后再发，或在 App 里关掉「只接受加密消息」";
  }
  const leaked = PLAINTEXT_FIELDS.filter(([field]) => own[field]).map(([, label]) => label);
  if (leaked.length === 0) return null;
  return `这个通道只收加密消息：带了密文，就不能再带明文的${leaked.join("、")}。把它们一起加密进密文，或者去掉`;
}

export const SUSPENDED_MESSAGE = "这个通道因违反《使用条款》已被停用，推送和邀请都不再可用";

/** 被停用的通道：推送、webhook、邀请、认领一律拒绝。返回拒绝理由；没停用返回 null */
export function suspensionRejection(channel: Pick<Channel, "suspended">): string | null {
  return channel.suspended ? SUSPENDED_MESSAGE : null;
}

export interface PolicyOutcome {
  params: PushParams;
  /** 被去重压掉了，不推 */
  suppressed: boolean;
  /** 被免打扰降级了 */
  quieted: boolean;
  /** 这次记下的去重标记。一台都没送到时交给 releaseDedupe 撤掉，好让发送方的重试能推出去 */
  dedupeKey?: string;
}

export interface PolicyOptions {
  /**
   * 跳过去重。重复提醒的补发和原消息一字不差 —— 按内容去重的话，第二次提醒就会被当成
   * 重复压掉，「一直提醒到有人处理」就成了「提醒一次」。免打扰时段照常生效。
   */
  skipDedupe?: boolean;
  /**
   * params.id 是服务端补的（发送方没给）。它每条都不一样，算进去重的话，
   * 不给 id 的发送方就永远去不了重 —— 这时按没有 id 算
   */
  generatedId?: boolean;
}

/**
 * 不参与去重的消息：它们是状态变化，不是噪音。
 * 「已恢复」被当成重复吞掉，这件事在 App 里就永远停在「进行中」；撤回被吞掉，原消息就撤不回来。
 */
function exemptFromDedupe(params: PushParams): boolean {
  return params.status === "resolved" || params.delete === "1";
}

/** 推送前统一过一遍通道策略 */
export async function applyPolicy(
  env: Env,
  channel: Channel,
  params: PushParams,
  now: Date = new Date(),
  options: PolicyOptions = {},
): Promise<PolicyOutcome> {
  const policy = channel.policy ?? {};

  // 按 id 分区而不是 key：换 key 不该让去重状态丢失，
  // 也没必要把推送凭据写进 KV 的键名里
  let dedupeKey: string | undefined;
  const windowSeconds = policy.dedupeWindow ?? 0;
  if (!options.skipDedupe && !exemptFromDedupe(params) && windowSeconds > 0) {
    const { id: _generated, ...withoutId } = params;
    const key = await dedupeKeyOf(channel.id, options.generatedId ? withoutId : params);
    const mark = await markOnce(env, key, windowSeconds);
    if (mark === "duplicate") return { params, suppressed: true, quieted: false };
    if (mark === "marked") dedupeKey = key;
  }

  // critical 级别是给"突破静音"用的，免打扰不该把它也压下去 ——
  // 会用到这个级别的场景（生产挂了、家里进水了）正是半夜最需要吵醒人的。
  if (policy.quietHours && params.level !== "critical" && isQuietNow(policy.quietHours, now)) {
    return { params: applyQuietHours(params), suppressed: false, quieted: true, dedupeKey };
  }

  return { params, suppressed: false, quieted: false, dedupeKey };
}
