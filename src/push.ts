import { authorizeChannelInteraction, eligibleRecipients, isGroupChannel, SecurityGateError } from "./group-security";
import { isDeadToken, pushToDevice, type ApnsHeaders } from "./apns";
import { readBody } from "./body";
import {
  clearAck,
  deadTokens,
  getChannel,
  isAcked,
  isMuted,
  listEntries,
  meteredEnv,
  newId,
  recipientsOf,
  recordPushOutcome,
  sha256,
} from "./db";
import { fieldLines, genericMessage } from "./compat/generic";
import { serviceParams } from "./compat/params";
import { markdownPlain } from "./compat/text";
import { ackSignature } from "./groups";
import { prepareInteraction } from "./actions";
import { initReceipt, onRepeatExpired } from "./receipts";
import { liveAfterDelivery, liveCost, liveOnAck, liveOnRetract, liveRequested, type LiveReport } from "./live";
import { catchUpDevices, missedCost, runMissedClears, storeMissed, tombstoneMissed, type MissedRetry, type MissedTarget } from "./missed";
import { wristCost, wristsAfterDelivery, wristsAfterRetraction } from "./wrist";
// 推手表的单元测试也只打包这一个入口：等候时长、后台工作要和这里用的是同一份
export { parseWrist, recordWristReceipts, upsertWrist, WRIST_COST, WRIST_TIMING, wristPush, wristReceiptsOnly, wristSteps, wristWork, wristWorkPending, wristWorkSettled } from "./wrist";
import { applyPolicy, applyQuietHours, isQuietNow, releaseDedupe } from "./policy";
import { allow, BURST_TIER, NORMAL_TIER, type PushTier } from "./ratelimit";
import { anyGroupSettings, groupOnlyTier, groupSettingKey, isCritical, normalizeGroupName, splitRecipients } from "./receivers";
// 按人分拨的规则在 receivers.ts；从这里再导出一次，推送的单元测试照旧只打包这一个入口
export { groupOnlyTier, groupSettingKey, normalizeGroupName, splitRecipients };
import type { Account, Channel, Device, Env, PushParams, PushResult, RepeatRecord, TextParam } from "./types";

/** 所有认识的推送参数名。既用于从 query / body 里挑字段，也是通道默认值的白名单 */
export const PARAM_KEYS = [
  "title", "subtitle", "body", "level", "volume", "badge", "call",
  "autoCopy", "copy", "sound", "soundUrl", "icon", "group", "ciphertext", "iv",
  "isArchive", "ttl", "url", "image", "images", "markdown", "action", "id", "delete",
  "tags", "status", "repeat", "actions", "callback", "live", "occurredAt",
] as const;

/**
 * 参数别名（按小写比）。
 *
 * 同一个含义历史上有多种写法（全小写、驼峰、下划线），这里统一收敛，
 * 让从别处迁过来的脚本不必逐个改写。别名只影响入参解析，
 * 不构成对外承诺 —— 规范写法以 README 的参数表为准。
 */
const ALIASES: Record<string, string> = {
  autocopy: "autoCopy",
  automaticallycopy: "autoCopy",
  isarchive: "isArchive",
  sound_url: "soundUrl",
  "images[]": "images",
  occurred_at: "occurredAt",
  device_key: "__ignored",
  device_keys: "__ignored",
};

/**
 * 装推送 key 的字段：device_key、device_keys、表单里的 device_keys[]，也认 deviceKey 这类写法（不分大小写）。
 * 它们是凭据，不是推送参数：批量接口 /push 摘出来当 key 用，别的入口直接丢掉 —— 一概不进推送内容，
 * 通用 JSON 兜底排「键：值」时也看不到它们（见 takeKeys）
 */
const KEY_FIELD = /^device_?keys?(?:\[\])?$/i;

/** 一串 key → 各个 key：逗号、空格、换行都能分隔（key 本身不含这些字符） */
export function splitKeys(raw: string): string[] {
  return raw.split(/[\s,]+/).filter(Boolean);
}

/** 一个装 key 的字段的值 → 各个 key：字符串按分隔符拆开，数组逐项拆（只收字符串）；别的类型不收 */
function keysOf(value: unknown): string[] {
  if (typeof value === "string") return splitKeys(value);
  if (Array.isArray(value)) return value.flatMap((item) => (typeof item === "string" ? splitKeys(item) : []));
  return [];
}

/** 这个字段名是不是 Pigeon 认得的参数（含别名） */
function isParamName(raw: string): boolean {
  return raw.toLowerCase() in SOFT_ALIASES || normalizeName(raw) !== null || raw.toLowerCase() in ALIASES;
}

function normalizeName(raw: string): string | null {
  const alias = ALIASES[raw.toLowerCase()];
  if (alias) return alias === "__ignored" ? null : alias;
  const hit = PARAM_KEYS.find((k) => k.toLowerCase() === raw.toLowerCase());
  return hit ?? null;
}

/**
 * 正文、副标题的常见别名。许多现成服务和脚本的 webhook 用 text、content、message、msg、
 * desp、description 装正文，用 summary 装摘要。原先只认 body：推送只剩标题，正文静默丢失，
 * 发送方毫无察觉 —— 实测一条 {"title", "text"} 的推送就这样只显示了标题。
 *
 * short（卡片上的一句摘要）也当副标题。
 *
 * 这是「软别名」：同一份来源里已经有正式字段时以正式字段为准，与字段先后无关；
 * 几个别名同时出现时取先写的那个。
 * 只收字符串和数字：有的服务把整个对象塞在 message 里，转成字符串只会得到 [object Object]。
 */
const SOFT_ALIASES: Record<string, "body" | "subtitle"> = {
  text: "body",
  message: "body",
  content: "body",
  msg: "body",
  desp: "body",
  description: "body",
  summary: "subtitle",
  short: "subtitle",
};

/**
 * 开关类参数。App 只认 "1" / "0"：原先 isArchive=false 照样存进历史（App 看的是「不等于 0」），
 * autoCopy=true 不生效（App 看的是「等于 1」）。true / yes / on 统一成 "1"，false / no / off 统一成 "0"
 */
const SWITCH_PARAMS = new Set<string>(["autoCopy", "isArchive", "call", "delete", "live"]);
const SWITCH_VALUES: Record<string, string> = {
  "1": "1", true: "1", yes: "1", on: "1",
  "0": "0", false: "0", no: "0", off: "0",
};

export function normalizeSwitch(value: string): string {
  return SWITCH_VALUES[value.trim().toLowerCase()] ?? value;
}

/**
 * 参数值只收字符串、数字和布尔 —— 对象、数组转成字符串只会得到 [object Object]、「a,b」这种东西，
 * 表单里的文件也一样。tags 例外：["warning", "prod"] 这种写法很自然，按逗号连起来。
 */
function scalar(name: string, raw: unknown): string | null {
  if (typeof raw === "string") return raw;
  if (typeof raw === "number") return Number.isFinite(raw) ? String(raw) : null;
  if (typeof raw === "boolean") return String(raw);
  if (name === "tags" && Array.isArray(raw) && raw.every((t) => typeof t === "string" || typeof t === "number")) {
    return raw.join(",");
  }
  // 几张图写成数组（"images": ["https://…", "https://…"]，image 写成数组的也收）：用换行连起来 ——
  // 地址里可能有逗号（图床的裁剪参数 w_100,h_100），不能像标签那样用逗号连。规整见 gatherImages
  if ((name === "images" || name === "image") && Array.isArray(raw) && raw.every((u) => typeof u === "string")) {
    return raw.join("\n");
  }
  // actions 在 JSON 请求体里常直接写成数组/对象；表单和 query 里是 JSON 字符串。两种都收进来，
  // 统一交给 parseActions 去认（它 JSON 和简写都吃）
  if (name === "actions" && raw !== null && typeof raw === "object") {
    return JSON.stringify(raw);
  }
  return null;
}

/**
 * 通道默认值（PATCH 通道的 defaults）里一项的值 → 存下来的字符串，和推送参数同一套规矩（见 scalar）：
 * 写成 JSON 数组的 actions 存 JSON 原文，不是 String() 出来的「[object Object]」；开关统一成 "1" / "0"。
 * 认不了的（对象、数组，actions、tags 除外）返回 null，当没写
 */
export function defaultParamValue(name: string, raw: unknown): string | null {
  const value = scalar(name, raw);
  if (value === null) return null;
  return SWITCH_PARAMS.has(name) ? normalizeSwitch(value) : value;
}

/** 把一份来源（query、表单、JSON）里认得的参数收进 into，返回认出了几个 */
function absorb(into: PushParams, source: Iterable<[string, unknown]>): number {
  const soft: Partial<Record<"body" | "subtitle", string>> = {};
  const repeated = new Set<string>();
  let recognised = 0;
  for (const [rawName, rawValue] of source) {
    if (rawValue === null || rawValue === undefined) continue;
    const alias = SOFT_ALIASES[rawName.toLowerCase()];
    if (alias) {
      if (typeof rawValue === "string" || typeof rawValue === "number") {
        const value = String(rawValue);
        if (value !== "") {
          soft[alias] ??= value;
          recognised += 1;
        }
      }
      continue;
    }
    const name = normalizeName(rawName);
    if (!name) continue;
    const value = scalar(name, rawValue);
    if (value === null || value === "") continue;
    // 同一份来源里写了好几个 images（?images=a&images=b、表单里的 images[]）：接着往后排，不是后一个盖掉前一个
    if (name === "images" && repeated.has(name) && into.images) {
      into.images += `\n${value}`;
      recognised += 1;
      continue;
    }
    repeated.add(name);
    (into as Record<string, string>)[name] = SWITCH_PARAMS.has(name) ? normalizeSwitch(value) : value;
    recognised += 1;
  }
  // 整份来源读完才落软别名：body 写在前还是写在后，都是 body 赢
  if (!into.body && soft.body) into.body = soft.body;
  if (!into.subtitle && soft.subtitle) into.subtitle = soft.subtitle;
  return recognised;
}

/**
 * 给了 markdown：原文留在 markdown 里，payload 带上 fmt=md；正文（aps 里的通知文字）是它去掉记号之后的纯文字。
 *
 * 锁屏和通知中心只会原样显示文字 —— 原先只给 markdown 时原文直接当正文，锁屏上一串 ** ## - ；
 * 和 body 一起给时 markdown 整个被当成不生效。现在 markdown 压过 body：新版 App 按原文渲染（加粗、列表、代码块），
 * 通知上是新版 App 自己算的纯文字。发送方另给了 body 的，它留作正文 —— 不认 markdown 的旧版 App 显示的就是它。
 * 原文里其实没有任何记号（纯文字）的，不另带一份原文，省 payload。
 * 去掉记号后什么都不剩（只有一条分隔线之类）的，正文用原文，免得被当成「没有内容」拒掉。
 * 会被调用好几次（请求自己的、合上默认值之后的），每次都从 markdown 重算，结果一样
 */
function promoteMarkdown(params: PushParams): PushParams {
  if (!params.markdown) return params;
  const plain = markdownPlain(params.markdown);
  if (plain === params.markdown.trim()) {
    params.body = plain;
    delete params.markdown;
    return params;
  }
  // 发送方另给了 body（和 markdown 原文不一样）：App 里显示 markdown，body 留给锁屏上的通知文字 ——
  // 不认 markdown 的旧版 App 显示、存进历史的就是它，发送方特意写的纯文字版不该被覆盖。
  // 没给、或者 body 就是同一段原文（MCP、加密工具把 markdown 抄进 body）：通知文字用去掉记号的纯文字
  const own = params.body?.trim();
  if (!own || own === params.markdown.trim()) params.body = plain || params.markdown.trim();
  return params;
}

/** 撤回（delete=1）：把同 id 的那条消息撤回来。只看 id，标题正文一概不推 */
export function isRetraction(params: PushParams): boolean {
  return params.delete === "1";
}

export const RETRACT_NEEDS_ID = "撤回要带上原消息的 id";

/**
 * 有没有可推的内容。端到端加密的消息只有密文、没有明文标题正文，也是一条合法的消息；
 * 撤回只要 id（没带 id 的撤回由入口单独回 400，说清楚缺的是什么）
 */
export function hasContent(params: PushParams): boolean {
  if (isRetraction(params)) return Boolean(params.id);
  return Boolean(params.title || params.subtitle || params.body || params.ciphertext);
}

/**
 * 通道默认值垫底，这次请求带来的覆盖在上面。
 * 默认值里的 delete 不算：撤回是针对某一条消息的动作，当成默认值的话每条推送都成了撤回。
 * 合上之后仍然没有标题的，Markdown 第一行的「# 标题」提成标题（见 promoteHeading）
 */
export function withDefaults(channel: Pick<Channel, "defaults">, own: PushParams): PushParams {
  // 原始发生时间同理：说的是这一条，当成默认值就是每条都写同一个时刻
  const { delete: _notADefault, occurredAt: _notADefaultEither, ...defaults } = channel.defaults ?? {};
  return promoteMarkdown(promoteHeading({ ...defaults, ...own }));
}

/** 一级标题的开头「# 」：# 后面要有空白（同 CommonMark，「#标签」不算）；「##」及更深的不认 */
const H1_OPEN = /^ {0,3}#[ \t]/;

/**
 * 第一行超过这么多字就不当标题看：锁屏上的标题本来就只显示一两行，几百字的「标题」提上去也没用。
 * 也给这一行上的处理（去链接、去记号）定个上限 —— 群机器人格式的请求体能到 1 MB，第一行可以几百 KB 长
 */
const HEADING_MAX_CHARS = 300;

/**
 * 第一行 → 一级标题的文字；不是一级标题回 undefined。末尾收尾的一串 #（前面隔着空白，同 CommonMark）不要。
 * 逐字处理，不用带回溯的正则：原先的 /(.*?)(?:[ \t]+#+)?[ \t]*$/ 遇上「# a」加一长串空格再加一个字，回溯是平方级的，
 * 60 KB 的一行就要几秒 CPU
 */
function h1Text(line: string): string | undefined {
  if (line.length > HEADING_MAX_CHARS) return undefined;
  const open = H1_OPEN.exec(line);
  if (!open) return undefined;
  let text = line.slice(open[0].length).trimEnd();
  let end = text.length;
  while (end > 0 && text[end - 1] === "#") end -= 1;
  if (end < text.length && (end === 0 || text[end - 1] === " " || text[end - 1] === "\t")) text = text.slice(0, end);
  return text.trim() || undefined;
}

/**
 * 标题里的链接、图片只留文字：「# [2.0.0](https://…/compare/v1.9.0...v2.0.0) (2026-12-01)」这种发版说明的开头，
 * 去记号时链接写成「文字（网址）」，锁屏标题上就是一长串网址
 */
function linkText(heading: string): string {
  return heading.replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1");
}

/** 开头的空行（连同换行）。只去整行空白，第一行有内容的缩进留着 —— Markdown 里缩进是有意思的 */
const LEADING_BLANK_LINES = /^(?:[ \t]*\r?\n)+/;

/** 正文去掉第一行（它就是提成标题的那一行时）：发送方另写的纯文字版里也常把标题写在第一行 */
function withoutHeadingLine(body: string, line: string, title: string): string {
  const text = body.replace(LEADING_BLANK_LINES, "");
  const newline = text.search(/\r?\n/);
  const first = (newline < 0 ? text : text.slice(0, newline)).trim();
  if (first !== line.trim() && first !== title) return body;
  return newline < 0 ? "" : text.slice(newline).replace(LEADING_BLANK_LINES, "");
}

/**
 * 没有标题、内容是 Markdown、第一行是一级标题「# 某某」：把「某某」提成通知标题，Markdown 原文和正文里都去掉这一行。
 * 不去掉的话，新版 App 在标题下面又渲染一遍同样的大标题，旧版 App（只认纯文字的正文）正文第一行也还是它。
 * 去掉之后正文什么都不剩（整条只有一个标题）的，正文就用标题，免得推出一条空正文。
 *
 * 只认一级：AI、CI 的报告常以「## Summary」「## 概述」开头，提出来的标题没有信息量。超过 300 字的一行不当标题。
 * 标题里的链接只留文字（见 linkText）。纯文字的 body 一概不猜（「# 3 号机」可能就是正文）；加密的内容服务端看不到，不动；撤回只看 id，也不动。
 * 合上通道默认值之后才做：通道设了默认标题的以默认标题为准，「# 某某」照旧留在正文里
 */
function promoteHeading(params: PushParams): PushParams {
  if (params.title || !params.markdown || params.ciphertext || isRetraction(params)) return params;
  const markdown = params.markdown;
  const source = markdown.replace(LEADING_BLANK_LINES, "");
  const newline = source.search(/\r?\n/);
  const line = newline < 0 ? source : source.slice(0, newline);
  const heading = h1Text(line);
  if (!heading) return params;
  const title = markdownPlain(linkText(heading)).trim() || heading;
  if (!title) return params;
  const rest = newline < 0 ? "" : source.slice(newline).replace(LEADING_BLANK_LINES, "");

  params.title = title;
  // 正文是从原文算出来的（没另给、给的就是同一段原文，或者是上一轮算好的纯文字）：去掉，下面按剩下的原文重算。
  // 发送方另写的纯文字版留着，只去掉和标题一样的第一行
  const body = params.body?.trim();
  const derived = !body || body === markdown.trim() || params.body === (markdownPlain(markdown) || markdown.trim());
  if (derived) delete params.body;
  else if (params.body) params.body = withoutHeadingLine(params.body, line, title);
  if (rest.trim()) {
    params.markdown = rest;
  } else {
    delete params.markdown;
  }
  if (!params.markdown && !params.body?.trim()) params.body = title;
  return params;
}

/** 折叠通知、认领和按钮接口都只收 64 字节以内的消息 id */
const MAX_MESSAGE_ID_BYTES = 64;

/**
 * 推送方给的 id → 这个令牌地盘里的 id。已经带着自己前缀的原样返回：响应里回的就是加过前缀的 id，
 * 发送方拿它再来（撤回、恢复、查回执）不会叠两层。加上前缀超过 64 字节的，前缀后面换成原 id 的摘要 ——
 * 同一个 id 每次算出来一样，也不至于因为长了一截就折叠不了、认领不了
 */
export async function scopedMessageId(scope: string, id: string): Promise<string> {
  if (id.startsWith(scope)) return id;
  const candidate = scope + id;
  if (new TextEncoder().encode(candidate).length <= MAX_MESSAGE_ID_BYTES) return candidate;
  return `${scope}#${(await sha256(id)).slice(0, 32)}`;
}

/**
 * 一个 JSON 对象 → 推送参数（群机器人地址上拼的参数、MCP 的工具参数）。和路径式推送同一套别名、开关和 markdown 规则；
 * 不做通用 JSON 兜底。批量接口 /push 走 collectBatch，和路径式推送整套一样
 */
export function paramsFromJson(payload: Record<string, unknown>): PushParams {
  const params: PushParams = {};
  absorb(params, Object.entries(payload));
  return promoteMarkdown(params);
}

// ── 请求头 ──────────────────────────────────────────────────────────

/**
 * 通用请求头：`curl -H "Title: 磁盘告警" -H "Priority: 4" -d "剩余 3%" …` 这种写法，
 * 正文放请求体、其余放头里，不必拼 JSON。只认这几个，别的头一概不看。路径式推送和批量接口 /push 都认
 */
const HEADER_PARAMS: [string, TextParam][] = [
  ["title", "title"],
  ["subtitle", "subtitle"],
  ["priority", "level"],
  ["tags", "tags"],
  ["click", "url"],
  ["id", "id"],
];

/**
 * Priority 头：1–5 或 min / low / default / high / max / urgent，也可以直接写级别名。
 * 最高一档只到 timeSensitive：critical 会穿透每个接收者自己设的免打扰，不该由一个通用的头触发。
 * 认不出的值（比如浏览器按 HTTP 规范自己带的 `u=1, i`）当没写。
 */
const PRIORITY_LEVELS: Record<string, string> = {
  "1": "passive", min: "passive",
  "2": "passive", low: "passive",
  "3": "active", default: "active", normal: "active",
  "4": "timeSensitive", high: "timeSensitive",
  "5": "timeSensitive", max: "timeSensitive", urgent: "timeSensitive",
};

function priorityLevel(value: string): string | undefined {
  const v = value.trim().toLowerCase();
  if (PRIORITY_LEVELS[v]) return PRIORITY_LEVELS[v];
  return interruptionLevel(v) ? value.trim() : undefined;
}

const strictUtf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });

/**
 * 请求头里的中文。HTTP 头按规范只有 ASCII：curl 把 UTF-8 原样发出来，到这里每个字节成了一个
 * Latin-1 字符（一个汉字成了三个乱码字符），按字节还原回 UTF-8；也认邮件式的 =?UTF-8?B?…?= / =?UTF-8?Q?…?=。
 * 还原不了的原样返回。
 */
export function decodeHeaderValue(raw: string): string {
  const value = raw.trim();
  const encoded = /^=\?utf-8\?([bq])\?(.*)\?=$/i.exec(value);
  if (encoded) {
    try {
      const [, kind = "", text = ""] = encoded;
      const binary =
        kind.toLowerCase() === "b"
          ? atob(text)
          : text.replace(/_/g, " ").replace(/=([0-9a-f]{2})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
      return strictUtf8.decode(Uint8Array.from(binary, (c) => c.charCodeAt(0)));
    } catch {
      return value;
    }
  }
  if (/[\u0080-\u00ff]/.test(value) && !/[^\u0000-\u00ff]/.test(value)) {
    try {
      return strictUtf8.decode(Uint8Array.from(value, (c) => c.charCodeAt(0)));
    } catch {
      return value;
    }
  }
  return value;
}

export function headerParams(headers: Headers): PushParams {
  const params: PushParams = {};
  for (const [header, name] of HEADER_PARAMS) {
    const raw = headers.get(header);
    if (!raw) continue;
    const value = name === "level" ? priorityLevel(raw) : decodeHeaderValue(raw);
    if (value) params[name] = value;
  }
  return params;
}

// ── 请求体 ──────────────────────────────────────────────────────────

const NOT_JSON = "请求体不是合法的 JSON，已忽略";
const UNRECOGNISED = "请求体里没有认得的字段，已忽略：正文请放在 body（或 text、message）里，或者直接发纯文字";

interface ParsedBody {
  params: PushParams;
  /** 请求体不为空，却什么也没认出来；或者认不出正文、按通用 JSON 推了 */
  warning?: string;
  /** 别家推送服务特有、Pigeon 用不上的参数名（见 compat/params.ts） */
  ignored?: string[];
  /** 通用 JSON 兜底猜出来的字段：query、请求头里明写了的，以明写的为准 */
  guessed?: (keyof PushParams)[];
  /** 整个请求不收（批量接口收到了顶层是数组的 JSON），由入口回 400 */
  rejected?: string;
}

/** 解析请求体时的附加要求 */
interface BodyOptions {
  /** 批量接口 /push：装 key 的字段（见 KEY_FIELD）里的 key 收进这里。不给就丢掉 —— 别的入口的 key 在地址里 */
  keys?: string[];
}

export const BATCH_ARRAY = "请求体是 JSON 数组：/push 一次推一条消息，要推给几个 key 就把它们写进 device_keys";

/** 摘掉装 key 的字段（key 收进 keys），剩下的字段原样返回。返回摘掉了几个 */
function takeKeys(entries: [string, unknown][], keys?: string[]): { rest: [string, unknown][]; took: number } {
  const rest: [string, unknown][] = [];
  let took = 0;
  for (const [name, value] of entries) {
    if (!KEY_FIELD.test(name)) {
      rest.push([name, value]);
      continue;
    }
    took += 1;
    keys?.push(...keysOf(value));
  }
  return { rest, took };
}

const GENERIC_JSON =
  "请求体里没有认得的字段，已按通用 JSON 推送：标题取 title、name、event、status 这类常见字段，正文是前 6 个字段。想自己定标题正文，请用 title、body";
const GENERIC_FIELDS = "请求体里有标题、没有认得的正文字段：其余字段按「键：值」排成了正文。想自己定正文，请用 body";

/** 正文、标题这类「看得见的内容」一样都没有 */
function lacksContent(params: PushParams): boolean {
  return !(params.title || params.subtitle || params.body || params.markdown || params.ciphertext || params.delete);
}

/** 通用 JSON 兜底用了哪一种（整条都靠猜 / 只补了正文），猜出来的是哪几个字段 */
interface Fallback {
  kind: "full" | "fields";
  guessed: (keyof PushParams)[];
}

/**
 * 认不出正文的 JSON：按通用规则取标题和前几个字段（见 compat/generic.ts），至少推出一条看得懂的消息。
 * 已经认出来的 Pigeon 参数（id、level、url……）不再排进正文；别家的令牌之类一概不进推送。
 *
 * 认出了标题、却没有正文（{"title":"备份失败","host":"nas","error":"disk full"}）：其余字段排成正文 ——
 * 原先只推一个标题，出了什么事、在哪台机器上全丢了，发送方毫无察觉
 */
function genericFallback(parsed: unknown, params: PushParams, skip: (key: string) => boolean): Fallback | null {
  if (!lacksContent(params)) {
    if (params.body || params.markdown || params.ciphertext || params.delete || !parsed || typeof parsed !== "object") return null;
    const body = fieldLines(parsed, skip);
    if (!body) return null;
    params.body = body;
    return { kind: "fields", guessed: ["body"] };
  }
  const generic = genericMessage(parsed, { skipTopLevel: skip });
  if (!generic.title && !generic.body) return null;
  const guessed: (keyof PushParams)[] = [];
  const fill = (name: "title" | "body" | "url" | "image" | "level", value: string | undefined, overwrite: boolean) => {
    if (!value || (!overwrite && params[name])) return;
    params[name] = value;
    guessed.push(name);
  };
  fill("title", generic.title, true);
  fill("body", generic.body, true);
  fill("url", generic.url, false);
  fill("image", generic.image, false);
  fill("level", generic.level, false);
  return { kind: "full", guessed };
}

/**
 * subject：邮件式的通知（{"subject","message"}）拿它装标题。只在认出了正文、却没有标题时用 ——
 * 不当普通别名，免得一个只有 subject 和一堆字段的请求体被当成「只有标题」，错过通用 JSON 的兜底
 */
function subjectTitle(params: PushParams, object: Record<string, unknown>): void {
  // desp、HTML 这类按 Markdown 读的正文这时还在 markdown 里，没变成 body（见 promoteMarkdown）
  if (params.title || !(params.body || params.markdown)) return;
  const subject = Object.entries(object).find(([k, v]) => k.toLowerCase() === "subject" && typeof v === "string" && v.trim());
  if (subject) params.title = String(subject[1]).trim();
}

/** 一个 JSON 值 → 参数：对象按字段、认不出正文的按通用 JSON；数组按通用 JSON */
function absorbJson(params: PushParams, parsed: unknown): { recognised: number; generic: Fallback | null; ignored: string[] } {
  if (Array.isArray(parsed)) {
    return { recognised: 0, generic: genericFallback(parsed, params, () => false), ignored: [] };
  }
  const object = parsed as Record<string, unknown>;
  const styled = serviceParams(Object.entries(object));
  const recognised = absorb(params, styled.entries);
  subjectTitle(params, object);
  const foreign = new Set(styled.ignored);
  const kept = new Set(styled.entries.map(([name]) => name));
  // 被 absorb 认出来的（Pigeon 自己的参数）和别家的参数都不排进正文
  const skip = (key: string) => foreign.has(key) || (kept.has(key) && isParamName(key));
  return { recognised, generic: genericFallback(object, params, skip), ignored: styled.ignored };
}

function formDecode(text: string): string {
  try {
    return decodeURIComponent(text.replace(/\+/g, "%20"));
  } catch {
    return text;
  }
}

/** 一个 JSON 对象（不是数组）。纯文字请求体里偶尔装的是 JSON，要先认一下 */
function jsonObject(text: string): Record<string, unknown> | null {
  if (!text.trimStart().startsWith("{")) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** 整个请求体是一个 JSON 数组 */
function isJsonArray(text: string): boolean {
  if (!text.trimStart().startsWith("[")) return false;
  try {
    return Array.isArray(JSON.parse(text));
  } catch {
    return false;
  }
}

/**
 * 请求体 → 参数。
 *
 * 认不出字段时不再静默丢掉：发它的往往是一行 shell，`curl -d "磁盘满了"` 默认按表单编码发出，
 * 整句话被当成一个没有值的字段名，按表单解析就只剩空白 —— 推出去只有标题，或者干脆 400。
 * 所以纯文字（text/*、没写类型）和「字段全都没有值的表单」都把原文当正文，
 * 思路同心跳的失败说明（routes/heartbeat.ts）。
 *
 * 先看内容再看类型：以「{」开头、解析得出一个 JSON 对象的，不管声明的是什么类型都按 JSON 读。
 * `curl -d '{"title":…}'` 不加 -H 时类型是表单，按表单读的话整段 JSON 成了一个没有值的字段名，被当成一句话原样推出去。
 *
 * 装 key 的字段（device_key、device_keys……）先摘掉，再交给参数解析和通用 JSON 兜底：key 是凭据，绝不进推送内容
 */
async function parseBody(raw: Uint8Array, contentType: string, options: BodyOptions = {}): Promise<ParsedBody> {
  const text = new TextDecoder().decode(raw);
  if (text.trim() === "") return { params: {} };
  const type = contentType.toLowerCase();
  const params: PushParams = {};
  let rawText: string | null = null;
  let recognised = 0;
  let generic: Fallback | null = null;
  let ignored: string[] = [];
  // 一个 JSON 对象：摘掉 key 再按字段读。摘下来的 key 也算认出来了 —— 只带 key 和请求头的请求体不该说「没有认得的字段」
  const fromObject = (object: Record<string, unknown>) => {
    const { rest, took } = takeKeys(Object.entries(object), options.keys);
    ({ recognised, generic, ignored } = absorbJson(params, Object.fromEntries(rest)));
    recognised += took;
  };
  const fromForm = (entries: [string, unknown][]) => {
    const { rest, took } = takeKeys(entries, options.keys);
    const styled = serviceParams(rest);
    ignored = styled.ignored;
    recognised = absorb(params, styled.entries) + took;
  };

  const object = jsonObject(text);
  // 批量接口一次推一条消息：顶层是数组的整个不收（路径式推送照旧按通用 JSON 取第一项）
  if (!object && options.keys && isJsonArray(text)) return { params, rejected: BATCH_ARRAY };
  if (object) {
    fromObject(object);
  } else if (type.includes("json")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      // 声称是 JSON 却解析不了：像 JSON 的（花括号开头）多半是写坏了，推出去只会是一坨乱码；
      // 不像的是 `-H 'content-type: application/json' -d "磁盘满了"`，当纯文字
      if (/^\s*[[{]/.test(text)) return { params, warning: NOT_JSON };
      parsed = text;
    }
    if (typeof parsed === "string" || typeof parsed === "number") rawText = String(parsed);
    else if (parsed && typeof parsed === "object") ({ recognised, generic, ignored } = absorbJson(params, parsed));
  } else if (type.includes("form-urlencoded")) {
    const form = [...new URLSearchParams(text).entries()];
    // 没有一个字段有值、也没有等号：这不是表单，是一句话（里面带 & 的会被拆成好几个「字段」）
    if (!text.includes("=") && form.every(([, value]) => value === "")) {
      // 原文用了百分号编码（--data-urlencode）就解码；没编码的取原文 —— 表单解码会把 + 变成空格
      rawText = /%[0-9a-f]{2}/i.test(text) ? formDecode(text) : text;
    } else {
      fromForm(form);
    }
  } else if (type.includes("multipart/form-data")) {
    try {
      const form = await new Response(raw, { headers: { "content-type": contentType } }).formData();
      fromForm([...form.entries()] as [string, unknown][]);
    } catch {
      // 多部分表单坏了：当没认出来
    }
  } else if (type === "" || type.startsWith("text/")) {
    // fetch() 直接传字符串时类型是 text/plain，里面装的常常是 JSON（上面已经认过了）
    rawText = text;
  }

  if (rawText !== null) {
    const body = rawText.trimEnd();
    if (body) {
      params.body = body;
      return { params };
    }
  }
  const extra = ignored.length ? { ignored } : {};
  if (generic) return { params, warning: generic.kind === "full" ? GENERIC_JSON : GENERIC_FIELDS, guessed: generic.guessed, ...extra };
  return recognised > 0 ? { params, ...extra } : { params, warning: UNRECOGNISED, ...extra };
}

// ── 路径段 ──────────────────────────────────────────────────────────

export const PATH_REJOINED = "路径里有没编码的 /，已把多出来的部分拼回正文；建议用 POST 发，或者先把内容编码";

/** 一段路径以「http:」这类协议名结尾：后面跟着的是一个没编码的网址 */
const SCHEME_END = /(?:^|\s)[a-z][a-z0-9+.-]{1,15}:$/i;
/** 常见的网址协议：这一段就算被代理把「//」压成了「/」，也认得出后面是网址 */
const KNOWN_SCHEME = /(?:^|\s)(?:https?|ftp|wss?|file):$/i;

/**
 * 路径段 → 标题、副标题、正文。pathText 是 key 之后的各段，已经解码，**保留空段**（「//」中间那段）。
 *
 * 规矩：一段是正文，两段是标题 + 正文，三段是标题 + 副标题 + 正文。
 * 正文里有没编码的「/」时原先只取前三段，第四段起悄悄丢掉，还回 200：
 * `/{key}/构建完成 https://ci.x.com/job/42` 推出去标题是「构建完成 https:」、副标题是「ci.x.com」、正文是「job」。
 * 现在：某一段以「https:」这类协议名结尾、后面跟着「//」（或者就是常见协议名本身），从这一段起的剩余部分按原样拼回去当正文，
 * 前面的段依次当标题、副标题；没有网址、但超过三段的，第一段当标题、其余拼回正文。拼过的在 warnings 里说一声。
 */
export function pathFields(pathText: string[]): { fields: PushParams; rejoined: boolean } {
  const segments = [...pathText];
  // 末尾的「/」不算一段
  while (segments.length > 0 && segments.at(-1) === "") segments.pop();
  const fields: PushParams = {};
  const schemeAt = segments.findIndex((s, i) => SCHEME_END.test(s) && (segments[i + 1] === "" || KNOWN_SCHEME.test(s)));
  if (schemeAt >= 0) {
    const head = segments.slice(0, schemeAt).filter(Boolean);
    let body = segments.slice(schemeAt).join("/");
    const [title, subtitle, ...more] = head;
    if (more.length > 0) body = `${more.join("/")}/${body}`;
    if (title) fields.title = title;
    if (subtitle) fields.subtitle = subtitle;
    fields.body = body;
    // 只有一段、就是整个网址的（/{key}/https://x.com/a）也是拼回来的，照样提示
    return { fields, rejoined: true };
  }
  const parts = segments.filter(Boolean);
  const [a, b, c] = parts;
  if (parts.length === 1 && a) {
    fields.body = a;
  } else if (parts.length === 2 && a && b) {
    fields.title = a;
    fields.body = b;
  } else if (parts.length === 3 && a && b && c) {
    fields.title = a;
    fields.subtitle = b;
    fields.body = c;
  } else if (parts.length > 3 && a) {
    // 从第一段之后按原样拼回（保留「//」）
    const first = segments.indexOf(a);
    fields.title = a;
    fields.body = segments.slice(first + 1).join("/").replace(/^\/+/, "");
    return { fields, rejoined: true };
  }
  return { fields, rejoined: false };
}

/**
 * 路径式推送的路径 → key 之后的各段，按原样保留空段（「https://」中间那段），各段分别解码。
 * 第一段非空的是 key；地址末尾的 .send 后缀由调用方另行去掉
 */
export function rawPathText(pathname: string): string[] {
  const parts = pathname.split("/");
  const keyAt = parts.findIndex(Boolean);
  if (keyAt < 0) return [];
  return parts.slice(keyAt + 1).map((s) => {
    try {
      return decodeURIComponent(s);
    } catch {
      return s;
    }
  });
}

// ── 收集一次推送的参数 ──────────────────────────────────────────────

export interface CollectedRequest {
  /** 通道默认值 + 这次请求带来的，推送用它 */
  params: PushParams;
  /** 只有这次请求自己带来的。只收加密、不生效的参数都只看它 —— 默认值是创建者自己设的 */
  own: PushParams;
  /** 给发送方的中文提示：请求体没认出来之类 */
  warnings: string[];
  /** 别家推送服务特有、Pigeon 用不上的参数名：入口把它们并进响应的 ignored（见 compat/params.ts） */
  ignored: string[];
}

/**
 * 收集一次推送的参数，后面的覆盖前面的：
 *   通道默认值 → query string → 请求头（Title、Priority…）→ 请求体 → URL 路径段
 *
 * 路径段优先级最高，因为 `/{key}/标题/内容` 是最显式的写法。
 * 请求体超过 64 KB 抛 BodyTooLarge（见 body.ts），由入口回 413。
 */
export async function collectRequest(
  request: Request,
  url: URL,
  pathText: string[],
  channel: Pick<Channel, "defaults">,
): Promise<CollectedRequest> {
  const { own, warnings, ignored } = await gather(request, url, pathText);
  return { params: withDefaults(channel, own), own, warnings, ignored };
}

/** 一次请求自己带来的参数（还没合上通道默认值），以及收集时的提示 */
interface Gathered {
  own: PushParams;
  warnings: string[];
  ignored: string[];
  /** 整个请求不收的原因（见 ParsedBody.rejected） */
  rejected?: string;
}

/**
 * query → 请求头 → 请求体 → 路径段，后面的覆盖前面的（见 collectRequest）。
 * keys 给了（批量接口）：query 和请求体里装 key 的字段收进去，请求体里的在前；没给就丢掉
 */
async function gather(request: Request, url: URL, pathText: string[], keys?: string[]): Promise<Gathered> {
  const warnings: string[] = [];
  const fromQuery: PushParams = {};
  const queryKeys: string[] = [];
  const query = serviceParams(takeKeys([...url.searchParams.entries()], queryKeys).rest);
  absorb(fromQuery, query.entries);
  const ignored = [...query.ignored];
  const fromHeaders = headerParams(request.headers);

  let fromBody: PushParams = {};
  if (request.method !== "GET" && request.method !== "HEAD") {
    // 先按上限把原文读下来，再按类型解析：request.json() / formData() 不看大小，
    // 几十 MB 的请求体会被整个收进内存
    const parsed = await parseBody(await readBody(request), request.headers.get("content-type") ?? "", { keys });
    if (parsed.rejected) return { own: {}, warnings, ignored, rejected: parsed.rejected };
    fromBody = parsed.params;
    // 兜底猜出来的标题正文不盖过 query、请求头里明写的
    for (const k of parsed.guessed ?? []) if (fromQuery[k] !== undefined || fromHeaders[k] !== undefined) delete fromBody[k];
    if (parsed.warning) warnings.push(parsed.warning);
    for (const name of parsed.ignored ?? []) if (!ignored.includes(name)) ignored.push(name);
  }
  keys?.push(...queryKeys);

  // 路径段：/{key}/body · /{key}/title/body · /{key}/title/subtitle/body
  const { fields: fromPath, rejoined } = pathFields(pathText);
  if (rejoined) warnings.push(PATH_REJOINED);

  const own = promoteMarkdown({ ...fromQuery, ...fromHeaders, ...fromBody, ...fromPath });
  return { own, warnings, ignored };
}

/** POST /push 收下的一次请求：要推给哪些 key，和这次请求自己带来的参数（每个 key 再各自合上自己通道的默认值） */
export interface BatchRequest {
  /** 去重之后、按出现顺序的 key：请求体里的在前，地址上 ?device_key= 的在后。Authorization: Bearer 由入口另补 */
  keys: string[];
  own: PushParams;
  warnings: string[];
  ignored: string[];
  /** 整个请求不收的原因（顶层是数组的 JSON），入口回 400 */
  rejected?: string;
}

/**
 * 批量接口 /push：和路径式推送同一套解析 —— JSON、表单、multipart、纯文字里装着的 JSON 都收，
 * query 和请求头（Title、Subtitle、Priority、Tags、Click、Id）照样生效，优先级 query < 请求头 < 请求体。
 *
 * key 可以写在请求体的 device_key、device_keys 里（列表；逗号、空格、换行分隔的一串；表单里重复写或写成 device_keys[]），
 * 也可以写在地址上 ?device_key=。各处的合在一起、去掉重复的，保留第一次出现的顺序。
 * 装 key 的字段先摘掉再解析参数，key 绝不会被当成正文推出去。
 * 请求体超过 64 KB 抛 BodyTooLarge（见 body.ts），由入口回 413
 */
export async function collectBatch(request: Request, url: URL): Promise<BatchRequest> {
  const keys: string[] = [];
  const gathered = await gather(request, url, [], keys);
  return { ...gathered, keys: [...new Set(keys)] };
}

/** 只要参数的简便写法（测试和旧调用方用） */
export async function collectParams(
  request: Request,
  url: URL,
  pathText: string[],
  channel: Pick<Channel, "defaults">,
): Promise<PushParams> {
  return (await collectRequest(request, url, pathText, channel)).params;
}

// ── payload ─────────────────────────────────────────────────────────

/** 推送携带的通道身份。只放公开的 id 和名称，绝不放 key —— payload 会落到每个成员手机上 */
export interface Origin {
  id: string;
  name: string;
}

const INTERRUPTION_LEVELS: Record<string, string> = {
  passive: "passive",
  active: "active",
  timesensitive: "time-sensitive",
  "time-sensitive": "time-sensitive",
  // 真正的 critical 需要 Apple 单独审批的 critical-alerts 权限，拿到之前系统不认。
  // 在那之前按 time-sensitive 送 —— 这是实际能做到的最强级别，不承诺做不到的。
  critical: "time-sensitive",
};

/**
 * level → APNs 的 interruption-level。
 *
 * 这一步曾经整个漏掉：level 只被当成普通字段塞进 payload 顶层，而系统只看
 * aps 里的 interruption-level —— 于是 passive 照样亮屏弹横幅，免打扰的
 * 「降级」只去掉了声音。没有任何报错，只有半夜被横幅照醒的人知道。
 */
export function interruptionLevel(level?: string): string | undefined {
  return level ? INTERRUPTION_LEVELS[level.toLowerCase()] : undefined;
}

/**
 * 「不出声」的几种写法：none 是 Pigeon 自己的；silence、silent、mute 是从别处迁过来的脚本常写的
 * （有的推送工具用一个叫 silence 的空白铃声来静音）。原先只认 none，写 silence 的推送在这里反而按默认铃声响了，
 * 比原来更吵。带不带 .caf 都认
 */
const SILENT_SOUNDS = new Set(["none", "silence", "silent", "mute"]);

export function isSilentSound(sound?: string): boolean {
  if (!sound) return false;
  return SILENT_SOUNDS.has(sound.trim().toLowerCase().replace(/\.caf$/, ""));
}

/**
 * App 自带的铃声（不带 .caf 也认），和 iOS 端 SoundStore.builtins 一致、顺序也一样：告警类、提示类、轻柔类。
 * 只用来判断要不要提醒发送方「没有这个铃声」，不拦推送：接收者自己录的、导入的铃声服务端不知道文件名。
 * 写在一行里：iOS 的测试（ios/Tests）按这一行读出来和 App 的表对照
 */
export const BUILTIN_SOUNDS = ["alert_urgent", "alert_siren", "alert_radar", "alert_ringer", "alert_klaxon", "alert_whistle", "alert_morse", "alert_digital", "alert_bulletin", "alert_buzz", "alert_heartbeat", "alert_fail", "chime_soft", "chime_rise", "chime_bell", "chime_windbell", "chime_crystal", "chime_marimba", "chime_harp", "chime_sparkle", "chime_steps", "chime_fall", "chime_door", "chime_success", "chime_fanfare", "chime_gong", "soft_whoosh", "soft_night", "soft_drop", "soft_tick", "soft_chirp", "soft_flute"] as const;

type BuiltinSound = (typeof BUILTIN_SOUNDS)[number];

/**
 * 别的 iOS 推送工具常写的铃声名 → 听起来最接近的内置铃声。从那边迁过来的脚本照旧写 sound=bell、sound=alarm.caf，
 * 原先手机上没有这个文件，只能响默认铃声，还收到一句「没有这个铃声」。
 * 按名字的意思找最像的：闹铃归电铃、喇叭归喇叭、电报归电码……尽量一个名字一个铃声，
 * 不同的名字原先响的就是不同的声音，换过来也该听得出区别。只有几个泛泛的提示音名字合用清铃、水滴。
 * 不在表里的照旧原样下发（接收者自己录的、导入的铃声服务端不知道文件名）
 */
const SOUND_ALIASES = new Map<string, BuiltinSound>([
  ["alarm", "alert_ringer"], ["horn", "alert_klaxon"], ["choo", "alert_whistle"], ["telegraph", "alert_morse"],
  ["electronic", "alert_digital"], ["newsflash", "alert_bulletin"], ["shake", "alert_buzz"], ["suspense", "alert_heartbeat"],
  ["typewriters", "alert_urgent"],
  ["bell", "chime_bell"], ["chime", "chime_windbell"], ["glass", "chime_crystal"], ["calypso", "chime_marimba"],
  ["minuet", "chime_harp"], ["spell", "chime_sparkle"], ["ladder", "chime_steps"], ["descent", "chime_fall"],
  ["multiwayinvitation", "chime_door"], ["paymentsuccess", "chime_success"], ["fanfare", "chime_fanfare"], ["noir", "chime_gong"],
  ["anticipate", "chime_rise"], ["healthnotification", "chime_soft"], ["newmail", "chime_soft"],
  ["mailsent", "soft_whoosh"], ["gotosleep", "soft_night"], ["bloom", "soft_drop"], ["update", "soft_drop"],
  ["tiptoes", "soft_tick"], ["birdsong", "soft_chirp"], ["sherwoodforest", "soft_flute"],
]);

/** 1.1 (155) 及更早的 App 里只有这 5 个内置铃声 */
type FirstSound = "alert_urgent" | "alert_siren" | "alert_radar" | "chime_soft" | "chime_rise";

/**
 * 后加的内置铃声 → 最早那 5 个里听起来最接近的。推给还没更新的旧版 App 时换上（见 soundForDevice）：
 * 它手机上没有新铃声的文件，原样推过去只会响默认声 —— 别家铃声名换过来的、文档里写的 sound=chime_bell、
 * 群主设的通道默认铃声都一样，发送方还收不到「没有这个铃声」的提醒。
 * 写成 Record：BUILTIN_SOUNDS 里再加一个，这里不跟着加就过不了类型检查
 */
const FOR_OLD_APP: Record<Exclude<BuiltinSound, FirstSound>, FirstSound> = {
  alert_ringer: "alert_urgent", alert_klaxon: "alert_siren", alert_whistle: "alert_siren", alert_morse: "alert_urgent",
  alert_digital: "alert_radar", alert_bulletin: "alert_urgent", alert_buzz: "alert_radar", alert_heartbeat: "alert_radar",
  alert_fail: "alert_radar",
  chime_bell: "chime_soft", chime_windbell: "chime_soft", chime_crystal: "chime_soft", chime_marimba: "chime_rise",
  chime_harp: "chime_rise", chime_sparkle: "chime_rise", chime_steps: "chime_rise", chime_fall: "chime_soft",
  chime_door: "chime_soft", chime_success: "chime_rise", chime_fanfare: "chime_rise", chime_gong: "chime_soft",
  soft_whoosh: "chime_soft", soft_night: "chime_soft", soft_drop: "chime_soft", soft_tick: "chime_soft",
  soft_chirp: "chime_rise", soft_flute: "chime_rise",
};
const OLD_APP_SOUNDS = new Map<string, FirstSound>(Object.entries(FOR_OLD_APP));

/**
 * 推给这台设备的 aps.sound：旧版 App 没有的内置铃声换成它有的、最接近的那个（带 .caf），别的原样。
 * 带这些新铃声的 App 和认得到期撤回的是同一版：登记时报了 expiry 的就有这些文件（见 knowsExpiry）。
 * 换上的名字最多长一个字节，在 PAYLOAD_BUDGET 留的余量里
 */
export function soundForDevice(sound: unknown, device: Pick<Device, "supports">): unknown {
  if (typeof sound !== "string" || knowsExpiry(device)) return sound;
  const older = OLD_APP_SOUNDS.get(soundName(sound));
  return older ? `${older}.caf` : sound;
}

/**
 * 推给这台设备的 payload：铃声要换（见 soundForDevice）、旧版 App 的 http 图片和链接铃声要换成 https（见 legacyMediaPayload）
 * 才另复制一份，其余设备共用同一份。member：群组里创建者以外的成员（旧版 App 的成员另拿掉局域网地址，见 legacyMediaPayload）
 */
function payloadForDevice(payload: Record<string, unknown>, device: Device, member = false): Record<string, unknown> {
  const media = knowsHttpMedia(device) ? payload : legacyMediaPayload(payload, member);
  const aps = media.aps as Record<string, unknown> | undefined;
  if (!aps) return media;
  const sound = soundForDevice(aps.sound, device);
  return sound === aps.sound ? media : { ...media, aps: { ...aps, sound } };
}

/** 铃声名去掉首尾空白、.caf，统一小写：服务端只拿它来比对 */
function soundName(sound: string): string {
  return sound.trim().toLowerCase().replace(/\.caf$/, "");
}

/** 接收者里有人把这个名字的铃声选给了某个通道、或者设成了默认（只同步文件名，见 Account.prefs） */
function chosenByRecipient(name: string, recipients: Pick<Account, "prefs">[]): boolean {
  return recipients.some((account) => {
    const chosen = [...Object.values(account.prefs?.sounds ?? {}), account.prefs?.defaultSound ?? ""];
    return chosen.some((file) => soundName(file) === name);
  });
}

/**
 * 别家的铃声名换成内置铃声的文件名（带 .caf，系统按文件名找）；不是别家的名字返回 undefined。
 * 接收者手机上真有同名的铃声（选进了某个通道、设成了默认）就不换：那是他自己录的、导入的。
 * 只比得了同步上来的文件名 —— App 录的、导入的都叫 rec_/import_ 加时间戳，碰不上这张表；
 * 接收者给铃声起的名字（App 按名字也找得到）服务端看不到，所以这些名字实际上一律换，文档也这么写
 */
export function builtinForAlias(sound: string | undefined, recipients: Pick<Account, "prefs">[] = []): string | undefined {
  if (!sound) return undefined;
  const name = soundName(sound);
  const builtin = SOUND_ALIASES.get(name);
  if (!builtin || chosenByRecipient(name, recipients)) return undefined;
  return `${builtin}.caf`;
}

/** 这个铃声名接收者手机上多半没有：不是内置的、不是 default、不是静音，也不在接收者同步过的铃声选择里 */
export function unknownSound(sound: string | undefined, recipients: Pick<Account, "prefs">[] = []): boolean {
  if (!sound || isSilentSound(sound)) return false;
  const name = soundName(sound);
  if (name === "default" || (BUILTIN_SOUNDS as readonly string[]).includes(name)) return false;
  return !chosenByRecipient(name, recipients);
}

/**
 * 铃声。APNs 的规矩是 aps 里没有 sound 就**不出声** —— 不指定铃声的推送原先
 * 全是静音的，和 App 里「留空为系统默认」的说法对不上。
 *
 * passive 不补默认铃声：它本来就不该出声，免打扰降级也正是靠去掉铃声来压低。
 * 发送方可以用 sound=none（或 silence、silent、mute）显式静音。
 */
function soundFor(params: PushParams): string | undefined {
  if (isSilentSound(params.sound)) return undefined;
  if (params.sound) return params.sound;
  return interruptionLevel(params.level) === "passive" ? undefined : "default";
}

/**
 * 通知中心里的分组（aps 的 thread-id）。带了 group 的按「通道 id:group」分：原先只取 group，
 * 两个通道里同名的分组（都叫 nas、backup）在通知中心叠成一堆。没带 group 的按通道分。
 * 顶层的 group 字段原样不变，App 的历史、筛选看它
 */
export function threadIdFor(group: string | undefined, origin?: Pick<Origin, "id">): string | undefined {
  if (group && origin) return `${origin.id}:${group}`;
  return group ?? origin?.id;
}

/**
 * 服务端自己写的文字带上本地化的键（见 PushParams.loc）：aps.alert 里加 title-loc-key / title-loc-args、
 * loc-key / loc-args，原来的 title、body 照旧留着
 */
function localize(alert: Record<string, unknown>, loc: PushParams["loc"]): void {
  if (loc?.title?.[0]) {
    alert["title-loc-key"] = loc.title[0];
    if (loc.title.length > 1) alert["title-loc-args"] = loc.title.slice(1);
  }
  if (loc?.body?.[0]) {
    alert["loc-key"] = loc.body[0];
    if (loc.body.length > 1) alert["loc-args"] = loc.body.slice(1);
  }
}

/**
 * 正文参数里哪几个是时长（PushParams.loc.durations）→ payload 顶层的 loc_dur：和 loc-args 一样长，时长的位置是秒数，
 * 别的是 null。没有时长不带。旧版 App 不认它，照样显示参数里按中文写好的时长
 */
function locDurations(loc: PushParams["loc"]): (number | null)[] | undefined {
  const count = (loc?.body?.length ?? 0) - 1;
  if (!loc?.body?.[0] || count <= 0 || !loc.durations) return undefined;
  const list = Array.from({ length: count }, (_, i) => {
    const n = loc.durations?.[i];
    return typeof n === "number" && Number.isFinite(n) ? Math.max(0, Math.round(n)) : null;
  });
  return list.some((n) => n !== null) ? list : undefined;
}

/**
 * 组装 APNs payload。
 *
 * 顶层扩展字段（icon / url / copy …）不放在 aps 里，是因为 aps 是 Apple 保留的
 * 命名空间，自定义键必须与它平级；App 的 Notification Service Extension 从顶层读。
 * 反过来，系统要认的东西（级别、铃声）必须进 aps，放在顶层等于没写。
 * 角标是有意不进 aps 的：发送方给的 badge 放在顶层，由通知扩展按接收方的设置决定用不用（见下面 badge）。
 */
export function buildPayload(
  params: PushParams,
  category: string,
  origin?: Origin,
): Record<string, unknown> {
  if (isRetraction(params)) return retractionPayload(params, category, origin);

  const hasText = Boolean(params.title || params.subtitle || params.body);
  // 端到端加密的消息，服务端手里只有密文。系统先显示占位文字，真正的标题和正文由
  // App 的通知扩展解密后替换 —— 这台设备没有密钥、解不开时，用户看到的就是这一句
  const alert: Record<string, unknown> =
    params.ciphertext && !hasText
      ? { title: origin?.name ?? "Pigeon", body: SEALED_BODY, "loc-key": SEALED_BODY }
      : { title: params.title, subtitle: params.subtitle, body: hasText ? params.body : "Empty Message" };
  localize(alert, params.loc);
  const sound = soundFor(params);
  const aps: Record<string, unknown> = {
    alert,
    sound,
    // 没指定分组时按通道归组：通知中心里同一个通道的消息叠在一起，
    // 不同来源的告警不会混成一长串。指定了的按「通道 id:分组」，见 threadIdFor
    "thread-id": threadIdFor(params.group, origin),
    // iOS 里 UNNotificationCategory 的标识符。操作按钮靠它注册，对不上按钮就不出现
    // （通知本身照常送达，所以很容易漏看）。
    category,
    // 必须为 1，否则 NSE 不会被唤起，图标下载和历史归档都不会发生
    "mutable-content": 1,
  };

  const level = interruptionLevel(params.level);
  if (level) aps["interruption-level"] = level;

  const payload: Record<string, unknown> = { aps };
  // 服务端写的正文里的时长：新版 App 按所选语言重写（见 locDurations）
  const durations = locDurations(params.loc);
  if (durations) payload.loc_dur = durations;

  // 图标上的数字不进 aps.badge：系统会直接拿 aps.badge 设图标，通知扩展没跑成（崩了、被系统收走）时，
  // 图标就成了发送方的数。放在顶层，由 App 的通知扩展按接收方的设置决定用不用 ——
  // 只有接收方在「图标上的数字」里选了由这个通道设才生效（见 shapeParams 的提示）。旧版 App 从来不照它设，不受影响
  const badge = badgeValue(params.badge);
  if (badge !== undefined) payload.badge = badge;

  // App 端从 payload 顶层读这些。repeat 到这里已经由 deliver 规整成分钟数。
  // ttl 不原样下发：deliver 把它换算成到期时刻 expires（Unix 秒），见 deliverInternal 的 finish
  const ext: (keyof PushParams)[] = [
    "group", "isArchive", "icon", "ciphertext", "iv", "level",
    "volume", "url", "copy", "autoCopy", "action", "image",
    "markdown", "id", "repeat", "actions",
  ];
  const wireName: Partial<Record<keyof PushParams, string>> = {
    isArchive: "isarchive",
    autoCopy: "autocopy",
  };
  for (const k of ext) {
    const v = params[k];
    if (typeof v === "string" && v !== "") payload[wireName[k] ?? k] = v;
  }
  // 第 2 张起的图：字符串数组（image 是第一张）。旧版 App 不认，推给它们时拿掉（见 legacyMediaPayload）
  const images = mediaList(params.images);
  if (images.length > 0) payload.images = images;
  // 原文是 Markdown：正文已经是去掉记号的纯文字（见 promoteMarkdown），App 凭 fmt 知道按 markdown 原文渲染
  if (params.markdown) payload.fmt = "md";
  // 连响和链接铃声只跟着出声的通知走：静默的、免打扰降级的（applyQuietHours 已去掉它们）、sound=none 的，
  // 不能因为带了 call 或 soundUrl 反而响起来
  if (sound) {
    if (params.call === "1") payload.call = "1";
    if (params.soundUrl) payload.sound_url = params.soundUrl;
  }

  const tags = normalizeTags(params.tags);
  if (tags) payload.tags = tags;
  if (params.status === "firing" || params.status === "resolved") payload.status = params.status;
  // 监控告警才有：App 凭它打开监控详情（发送方给不了，见 PushParams.watchId）
  if (params.watchId) payload.watch_id = params.watchId;

  // App 靠这两个字段把历史按通道归类
  if (origin) {
    payload.channel_id = origin.id;
    payload.channel_name = origin.name;
  }

  return payload;
}

/** 撤回之后锁屏和通知中心里显示的那一句 */
export const RETRACTED_TITLE = "此消息已撤回";
/** 带 ttl 的消息到期后，服务端替换掉锁屏上那条时显示的一句（见 runExpiries） */
export const EXPIRED_TITLE = "此消息已过期";
/** 加密消息解不开时的占位正文 */
export const SEALED_BODY = "🔒 加密消息";

/**
 * 撤回：一条静默（passive）的普通通知，沿用原消息的 id 作 collapse-id，
 * 锁屏和通知中心里的原通知被原地替换成「此消息已撤回」，原文不再露出来。
 *
 * 原先发的是后台推送：App 没开后台模式，通知扩展也不会为后台推送运行 —— 手机上什么都没发生，
 * 发送方却拿到 200，以为误发的口令已经撤回了。普通通知一定会经过通知扩展：
 * 新版 App 看到 delete 就从历史里删掉这条、撤掉同 id 的其它通知，撤回通知本身不进历史；
 * 旧版 App 不认 delete，把它当成同 id 的新一版存进历史 —— 原文照样被「此消息已撤回」盖掉。
 * 发送方给的标题正文一概不带。
 */
function retractionPayload(params: PushParams, category: string, origin?: Origin): Record<string, unknown> {
  const expired = params.reason === "expired";
  const title = expired ? EXPIRED_TITLE : RETRACTED_TITLE;
  const payload: Record<string, unknown> = {
    aps: {
      alert: { title, "title-loc-key": title },
      "thread-id": threadIdFor(params.group, origin),
      category,
      "mutable-content": 1,
      "interruption-level": "passive",
    },
    delete: "1",
    id: params.id,
    // 旧版 App 按顶层的 level 归档；撤回不该算成一条要紧的新消息
    level: "passive",
  };
  // 到期撤回（ttl）：新版 App 看到它就直接把原通知从通知中心拿掉，不显示「此消息已撤回」
  if (expired) payload.reason = "expired";
  if (origin) {
    payload.channel_id = origin.id;
    payload.channel_name = origin.name;
  }
  return payload;
}

/** 标签：逗号或竖线分隔（中英文逗号都认；竖线是别家常见的写法），去重，最多 5 个、每个 24 字以内 —— 照单全收会把通知撑爆 */
export function normalizeTags(raw?: string): string | undefined {
  if (!raw) return undefined;
  const tags = [
    ...new Set(
      raw.split(/[,，|]/).map((t) => t.trim()).filter(Boolean).map((t) => t.slice(0, 24)),
    ),
  ].slice(0, 5);
  return tags.length ? tags.join(",") : undefined;
}

export async function pushHeaders(channelId: string, params: PushParams): Promise<ApnsHeaders> {
  // 撤回也是普通通知、立即送达：原文正亮在别人锁屏上，晚一刻撤就多一刻被看见
  const headers: ApnsHeaders = {
    "apns-push-type": "alert",
    "apns-priority": "10",
  };
  // 超过 64 字节的 id 不折叠：App 的认领和按钮接口也只收 64 字节以内的 id，这种消息本来就没法替换
  if (params.id && new TextEncoder().encode(params.id).length <= MAX_MESSAGE_ID_BYTES) {
    headers["apns-collapse-id"] = await collapseId(channelId, params.id);
  }
  return headers;
}

/**
 * apns-collapse-id 在手机上是全 App 范围的通知标识，而消息 id 是发送方自己起的（nightly、backup），
 * 不同通道很容易撞上：直接用 id 的话，staging 的一条静默通知会把 prod 的告警替换掉，加入的群也能撤回你自己通道里的通知。
 * 摘要里带上通道，同一通道同一 id 每次算出来一样；id 里的中文、换行也进不了请求头。App 认消息看 payload 里的 id，不看这个标识
 */
async function collapseId(channelId: string, id: string): Promise<string> {
  return (await sha256(`${channelId}/${id}`)).slice(0, 32);
}

// ── 载荷预算 ────────────────────────────────────────────────────────

/** Apple 对单条普通推送 payload 的硬上限，超了整条回 413 PayloadTooLarge，一台设备都送不到 */
export const APNS_PAYLOAD_LIMIT = 4096;

/**
 * 我们自己按这个预算量（UTF-8 字节，按 JSON.stringify 之后算，转义多出来的也算进去）。
 * 比 4096 少留约 300 字节：截断标记、补发时的 reminder、以后加进 payload 的小字段都从这里出，
 * 不必每加一个字段就回来重算一遍。中文一个字 3 字节，扣掉其它字段，正文大约放得下 1100 字。
 */
export const PAYLOAD_BUDGET = 3800;

/** 截短的文字末尾加上它，让看的人知道后面还有 */
export const TRUNCATION_MARK = "…（已截断）";

/**
 * 超了预算按这个顺序截：先截最不影响理解的。markdown 是正文的带格式原文，最先让位 ——
 * 它不截短、整个拿掉（截一半的 Markdown 会剩下没闭合的代码块，而且比完整的纯文字正文还短），App 显示纯文字的正文；
 * 正文最长、最常超；标题最短、最要紧，放到最后。
 */
const TRUNCATE_ORDER = ["markdown", "images", "body", "copy", "subtitle", "title"] as const;
type TruncatableField = (typeof TRUNCATE_ORDER)[number];

const FIELD_LABELS: Record<TruncatableField, string> = {
  markdown: "markdown",
  images: "第 2 张起的图",
  body: "正文",
  copy: "复制内容",
  subtitle: "副标题",
  title: "标题",
};

const utf8 = new TextEncoder();

/** payload 发出去时的字节数 —— pushToDevice 也是这样 JSON.stringify 的 */
export function payloadBytes(payload: unknown): number {
  return utf8.encode(JSON.stringify(payload)).length;
}

export interface FittedParams {
  params: PushParams;
  /** 截短了哪些字段，按截的先后；没截是空数组 */
  truncated: TruncatableField[];
  /** 截完之后量出来的字节数。仍大于预算说明截不动（密文、超长链接），只能拒收 */
  bytes: number;
}

/**
 * 把文字字段截到 payload 放得下。
 *
 * 原先不做任何长度控制：`-d body="$(tail -50 app.log)"` 这种最常见的用法整条失败，
 * 群里每台设备都白打一次 APNs，发送方只拿到一句 PayloadTooLarge —— 而超长的往往正是
 * 最需要送到的那条告警。截掉一截送到，远好过一条都不送。
 *
 * measure 给出这组参数最终发出去的字节数（由调用方组装，含 sent_at 等后加的字段）。
 * 每个字段二分找「最多保留几个字还放得下」，按码点截，不会截出半个 emoji。
 */
export function fitPayload(
  params: PushParams,
  measure: (p: PushParams) => number,
  budget = PAYLOAD_BUDGET,
): FittedParams {
  let bytes = measure(params);
  if (bytes <= budget) return { params, truncated: [], bytes };

  const fitted: PushParams = { ...params };
  const truncated: TruncatableField[] = [];
  for (const field of TRUNCATE_ORDER) {
    const text = fitted[field];
    if (!text) continue;
    // 服务端写的话带着本地化的键（loc）：它只是正文、标题的另一种说法，参数里还有一遍网址、名字，截正文、标题管不到它。
    // 截之前先拿掉对应的那份 —— 新版、旧版 App 都退回显示中文原文，一个字没少，不算截短；还放不下再截
    if ((field === "body" || field === "title") && fitted.loc?.[field]) {
      fitted.loc = withoutLoc(fitted.loc, field);
      bytes = measure(fitted);
      if (bytes <= budget) break;
    }
    // markdown、第 2 张起的图：整个拿掉（截一半的 Markdown、截一半的地址都没用）。图在文字之前让位：正文比多出来的几张图要紧
    if (field === "markdown" || field === "images") {
      delete fitted[field];
      truncated.push(field);
      bytes = measure(fitted);
      if (bytes <= budget) break;
      continue;
    }
    const chars = Array.from(text);
    const cut = (keep: number) => chars.slice(0, keep).join("").trimEnd() + TRUNCATION_MARK;
    const sizeWith = (value: string) => measure({ ...fitted, [field]: value });

    // 每个字至少 1 字节，保留的字数不会超过预算本身
    let lo = 0;
    let hi = Math.min(chars.length - 1, budget);
    let best = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (sizeWith(cut(mid)) <= budget) {
        best = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    // 整个字段只剩标记都放不下：先截成标记，接着截下一个字段。
    // 但字段本来就比标记还短时，换成标记反而更长 —— 那就不动它
    const candidate = cut(Math.max(best, 0));
    const after = sizeWith(candidate);
    if (after >= bytes) continue;
    fitted[field] = candidate;
    truncated.push(field);
    bytes = after;
    if (bytes <= budget) break;
  }
  return { params: fitted, truncated, bytes };
}

/** 拿掉正文（连同它参数里的时长）或标题的本地化键；什么都不剩就整个不要 */
function withoutLoc(loc: NonNullable<PushParams["loc"]>, field: "body" | "title"): PushParams["loc"] {
  const rest = { ...loc };
  delete rest[field];
  if (field === "body") delete rest.durations;
  return rest.title || rest.body ? rest : undefined;
}

/**
 * 认得、但这一版 App 不照办的参数：发送方以为设上了，其实没有任何效果。
 * 响应里列出来（ignored），免得有人对着一个不生效的参数调半天。
 * volume：只对真正的 critical 有用，而 critical 在拿到 Apple 的授权之前按时效性送。
 * call、ttl、action、markdown 以前也在这里，现在都生效了（新版 App）：见 buildPayload 和 deliverInternal。
 * badge 也挪走了：接收方在 App 里选了由这个通道设图标数字时生效，响应的 warnings 里提醒一句（见 shapeParams）
 */
export const NOOP_PARAMS = ["volume"] as const;

/** 这次请求带了哪些不生效的参数。和通道默认值一模一样的不算 —— 那不是这次请求带来的 */
export function ignoredParams(params: PushParams, defaults?: Partial<PushParams>): string[] {
  return NOOP_PARAMS.filter((name) => {
    const value = params[name];
    return value !== undefined && value !== "" && value !== defaults?.[name];
  });
}

/** markdown 原文放不下、整个拿掉时回给发送方的话 */
export const MARKDOWN_DROPPED = "Markdown 原文太长放不下，只推了纯文字的正文：加粗、列表这些格式没了";
export const IMAGES_DROPPED = "内容太长放不下第 2 张起的图，只推了第一张：单条推送最多 4KB";

/** 截不动、放不下时回给发送方的话。密文和链接截了就坏了，只能请发送方自己缩短 */
function tooLarge(bytes: number, params: PushParams): Rejection {
  const message = params.ciphertext
    ? `内容太长：加密后的推送有 ${bytes} 字节，超过上限 ${PAYLOAD_BUDGET} 字节（Apple 单条推送最多 4KB）。密文没法截短，请缩短正文后重新加密发送`
    : `内容太长：截短文字之后推送仍有 ${bytes} 字节，超过上限 ${PAYLOAD_BUDGET} 字节（Apple 单条推送最多 4KB）。请缩短链接、图片地址、分组或 id`;
  return { status: 413, message, bytes, limit: PAYLOAD_BUDGET };
}

// ── 投递 ────────────────────────────────────────────────────────────

/**
 * 通知的 category，决定长按通知时出现哪些按钮：
 * - 群组带「我来处理」（.group）。重复提醒在群里也用它 —— 有人接手，提醒随之停下
 * - 个人通道的重复提醒带「知道了，别再提醒」（.remind），点它走的是同一个认领接口
 * - 其余不带按钮：一个人的通道不存在「谁来接手」的问题
 */
export function categoryFor(
  env: Pick<Env, "APNS_CATEGORY">,
  channel: Pick<Channel, "memberIds">,
  repeating = false,
): string {
  const base = env.APNS_CATEGORY || "pigeonNotification";
  if (channel.memberIds.length > 0) return `${base}.group`;
  return repeating ? `${base}.remind` : base;
}

interface Target {
  accountId: string;
  device: Device;
}

function targetsOf(recipients: Account[]): Target[] {
  return recipients.flatMap((account) =>
    account.devices.map((device) => ({ accountId: account.id, device })),
  );
}

function originOf(channel: Channel): Origin {
  return { id: channel.id, name: channel.name };
}

/**
 * 没授权「紧急」的接收者拿到的那一版：critical 按时效性送（见 receivers.ts）。
 * 顶层的 level 也跟着改 —— App 按它归档，他那里记下的就是一条时效性消息。
 * 不是 critical 的原样返回：量载荷时三版都量，平白多出一个级别字段，贴着 4KB 的消息就会被白白截短
 */
function capCritical(params: PushParams): PushParams {
  return isCritical(params.level) ? { ...params, level: "timeSensitive" } : params;
}

/**
 * 只因为接收者自己的分组设置（免打扰、只静默送达）静默送达的那一版（见 receivers.ts groupOnlyTier）：
 * 和别的静默版一模一样（applyQuietHours），另带 ring —— 原本那一版的级别（level，发送方没写就没有）、aps.sound 原样（sound）、连响（call）。
 * - 新版 App 历史里照 ring.level 记，不记成「静默」：和只在 App 里静默时一样，详情、卡片上看得出这条原本是时效性的
 * - 这台设备刚在本机点了「恢复提醒」、服务端还没跟上时（改动还在路上，存储缓存最多约一分钟），通知扩展照它响回来
 *   （App 的 GroupSettings.ringsAgainHere）。别的情况一律照静默：别的设备刚设的免打扰，这台的镜像可能还没更新
 * - 旧版 App 不认，照静默送达
 * 原本那一版本来就不响（passive）、撤回：不带 ring，和别的静默版一样
 */
export function groupQuietPayload(params: PushParams, category: string, origin?: Origin): Record<string, unknown> {
  const quiet = buildPayload(applyQuietHours(params), category, origin);
  if (isRetraction(params) || interruptionLevel(params.level) === "passive") return quiet;
  const loud = buildPayload(params, category, origin);
  const ring: Record<string, string> = {};
  if (typeof loud.level === "string") ring.level = loud.level;
  const sound = (loud.aps as Record<string, unknown>).sound;
  if (typeof sound === "string") ring.sound = sound;
  if (loud.call === "1") ring.call = "1";
  quiet.ring = ring;
  return quiet;
}

/**
 * 并发推给每台设备，死 token 按各自的账号归堆，交给 recordPushOutcome 分别清理。
 * ownerId：通道创建者。给了的，别的账号就是群成员（推给旧版 App 的成员时拿掉局域网的图片、图标，见 payloadForDevice）
 */
async function fanOut(
  env: Env,
  targets: Target[],
  payload: Record<string, unknown>,
  headers: ApnsHeaders,
  ownerId?: string,
): Promise<{ results: PushResult[]; delivered: number; deadByAccount: Map<string, string[]> }> {
  // APNs 早先报过失效的 token 立了墓碑、还挂在账号上（等本人来访才摘，见 recordPushOutcome），这里跳过
  const dead = await deadTokens(env, targets.map((t) => t.device));
  if (dead.size > 0) targets = targets.filter((t) => !dead.has(t.device.token));
  // 旧版 App 没有的内置铃声，推给它时换成它有的（见 soundForDevice）
  const results = await Promise.all(
    targets.map((t) => pushToDevice(env, t.device, payloadForDevice(payload, t.device, ownerId !== undefined && t.accountId !== ownerId), headers)),
  );
  const deadByAccount = new Map<string, string[]>();
  results.forEach((result, i) => {
    const target = targets[i];
    if (!target || !isDeadToken(result)) return;
    const list = deadByAccount.get(target.accountId) ?? [];
    list.push(result.deviceToken);
    deadByAccount.set(target.accountId, list);
  });
  return { results, delivered: results.filter((r) => r.status === 200).length, deadByAccount };
}

/** 推送在发出之前就被拒了：截不动、放不下（413），或者撤回没带 id（400）。入口按 status 和 message 回给发送方 */
export interface Rejection {
  status: number;
  message: string;
  /** 放不下时：量出来的 payload 字节数和上限，发送方据此知道要缩短多少 */
  bytes?: number;
  limit?: number;
}

/**
 * 推给通道的所有接收者：创建者和每个成员名下的每一台设备。
 *
 * 通道决定「这条消息长什么样」（默认铃声、级别、策略），
 * 接收者名单决定「推给谁」。群组就是在后者上多几个人。
 */
export interface DeliveryReport {
  /** 因接收者开了免打扰（通道的、分组的）、设了最低级别而静默送达（不响、不亮屏）的设备数 */
  muted?: number;
  results: PushResult[];
  delivered: number;
  /** 被通道的去重窗口压掉了 */
  suppressed?: boolean;
  /** 被免打扰时段降级成 passive 了 */
  quieted?: boolean;
  /** 这条消息的 id。认领要靠它在各人手机上对上号 */
  messageId?: string;
  /** 排上了重复提醒：间隔分钟数、截止时刻（毫秒）、消息 id —— 发送方拿这个 id 推一条 status=resolved 就能提前停下 */
  repeat?: { every: number; until: number; id: string };
  /** 为了塞进 4KB 截短过文字 */
  truncated?: boolean;
  /** 给发送方的中文提示：截短了什么、id 太长当不了折叠标识…… */
  warnings?: string[];
  /** 没有发出去：内容截不动也放不下，或者撤回没带 id */
  rejection?: Rejection;
  /** 这是一次撤回（delete=1） */
  retracted?: boolean;
  /** 要求了重复提醒、但同时在响的已经满额，这条只推这一次：满的是这个通道，还是创建者名下全部通道 */
  repeatSkipped?: RepeatLimit;
  /** 实时活动这一路：开了、更新了、结束了几个（见 live.ts） */
  live?: LiveReport;
  /**
   * 这一分钟通道推得太多（超过照常响的额度、没到上限，见 pushGate）：这条静默送达了。
   * 响应里原样给出 throttled: "quiet"，脚本不用解析 warnings 的中文就知道该放慢
   */
  throttled?: "quiet";
}

/**
 * 一台都没送到，而且不是接收方的问题（APNs 5xx、403、限流、连不上）：等一等再推还有用。
 * 全是失效 token、payload 被拒这种，再推多少次都一样
 */
export function failedTransiently(report: DeliveryReport): boolean {
  if (report.suppressed || report.delivered > 0 || report.rejection) return false;
  return report.results.some((r) => r.status < 400 || r.status >= 500 || r.status === 403 || r.status === 429);
}

export interface DeliverOptions {
  /** Internal credential/scheduled-task audience; never copied from user PushParams. */
  credentialScope?: "personal" | "group";
  /** cron 补发重复提醒时给出：这是第几次（≥ 2）。补发绕过去重、不重新排期、不计入推送统计 */
  reminder?: number;
  /** 发出时刻（毫秒）。补发时给原消息的，默认是现在 */
  sentAt?: number;
  /** 补发时给出：原消息截短过（存下来的已是截短后的内容，这里量不出来了） */
  truncated?: boolean;
  /**
   * 用发送令牌推的：令牌的名字，payload 带 from，App 显示「来自：NAS」（见 tokens.ts）。
   * 没用令牌、从适配器或群机器人格式进来的：来源名（见 withSource）
   */
  from?: string;
  /**
   * 用发送令牌推的：消息 id 的前缀（见 tokens.ts tokenIdScope）。推送方给的 id、服务端补的 id 都加上，
   * 替换、撤回、了结、改回调都只碰得到这个令牌自己推的消息。补发的提醒不带：存下来的 id 已经加过了
   */
  idScope?: string;
  /**
   * 告警演练（见 routes/selftest.ts）：第一次补发提早到 firstAt、提醒到 until 为止。
   * 真告警隔 every 分钟才补第一次、响满一小时；演练要在几分钟里走完，只补一次
   */
  reminderPlan?: { firstAt: number; until: number };
  /** 通知体检的 nonce：原样放进 payload 的 selftest 字段，NSE 据此记下送达时刻、不归档 */
  selftest?: string;
  /**
   * 这一分钟这个通道推得太多（超过软上限，没到硬上限，见 pushGate）：这条静默送达 —— 不响、不亮屏，
   * 照样进通知中心和历史，也不排重复提醒
   */
  throttled?: boolean;
  /**
   * 回应发出之后再做的事交给它（入口的 ctx.waitUntil）：推送统计、失效 token 的墓碑不必挡着回应。
   * 没给（cron、测试）就当场等它做完
   */
  defer?: (work: Promise<unknown>) => void;
  /**
   * ttl 到期的撤回（见 runExpiries）：到期记录由 cron 自己删，这里不再去读一遍。
   * 只推给认得它的设备（Device.supports 里有 expiry）
   */
  expiry?: boolean;
  /** 到期撤回再只推给其中的这几台（推送令牌）：当初收到了原消息的（见 runExpiries） */
  expiryDevices?: ReadonlySet<string>;
}

/** 回应之后再做；没有 defer 就当场做完。出错只记日志：统计这类事不能连累推送本身 */
async function later(options: DeliverOptions, work: () => Promise<unknown>): Promise<void> {
  const run = work().catch((err) => console.error("推送之后的收尾出错", err));
  if (options.defer) options.defer(run);
  else await run;
}

/** 离线补收撞上 KV 同键每秒一次上限的那几条（同一个 id 一秒内连推两版）：等一秒再写，放到回应之后 */
async function retryMissed(options: DeliverOptions, retries: MissedRetry[]): Promise<void> {
  if (retries.length > 0) await later(options, () => Promise.all(retries.map((retry) => retry())));
}

// ── 参数的规整与提示 ────────────────────────────────────────────────

/**
 * 真正的 critical（突破静音键）要 Apple 单独批的 critical-alerts 权限。批下来之前 critical 按时效性送（见 INTERRUPTION_LEVELS），
 * 响应里说一声，免得发送方以为能把静音的手机叫响。批下来之后把它改成 true，连同 INTERRUPTION_LEVELS 一起改
 */
export const CRITICAL_ENTITLED = false;
export const CRITICAL_PENDING = "level=critical：暂时按时效性送达，手机调成静音时不会响（还没拿到 Apple 的紧急提醒权限）";
export const CALL_NOTE = "call=1：铃声会连响约 30 秒（需要新版 App；静默送达的不响）";
export const CALL_SILENT = "call=1 没有生效：这条消息本来就不出声（passive 或 sound=none）";
export const GROUP_AUTOCOPY = "autoCopy=1：群成员的手机不会自动改写剪贴板，只留复制按钮；群主自己的手机照常自动复制";
/** 群里的 action=copy：和 autoCopy 一个规矩，成员点通知弹出复制、分享等操作，复制不复制由成员自己点 */
export const GROUP_ACTION_COPY = "action=copy：群成员点通知不会自动复制，弹出复制、分享等操作由成员自己点；群主自己的手机照常复制";
export const GROUP_SOUND_URL = "soundUrl：群成员的手机不下载链接铃声，响的是成员给这个群选的铃声（没选过就按 sound）；群主自己的手机照常";
/** 个人通道带了 badge：接收方不选这个通道，图标上照旧是 App 自己算的数（服务端不知道接收方选了哪个，每次都提一句） */
export const BADGE_NEEDS_CHOICE = "badge：接收方要在设置里选这个通道来设图标数字（新版 App 的「设置 → 通知与铃声 → 图标上的数字 → 由某个通道设」），没选时图标上照旧是 App 自己算的数";
/** 群组带了 badge：群主不能改成员图标上的数，成员也选不了群来设 */
export const GROUP_BADGE = "badge：群组里不生效，成员图标上的数字由各自的 App 管，已忽略";
/** 撤回带了 badge：撤回推出去的只有「此消息已撤回」，不带它 */
export const RETRACT_BADGE = "badge：撤回不改图标上的数字，已忽略（要改就另推一条带 badge 的消息）";

/** 推送参数 badge 规整成图标上的数：不小于 0 的整数，别的写法不认 */
export function badgeValue(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const text = raw.trim();
  if (!/^\d+$/.test(text)) return undefined;
  const value = Number(text);
  return value <= 2_147_483_647 ? value : undefined;
}

/** ttl 的上限：30 天。再长就和不设一样了，到期撤回的记录也不该在 KV 里躺几个月 */
export const TTL_MAX_SECONDS = 30 * 86_400;
/** 链接铃声地址的长度上限（字节）。它也占 payload 的 4KB */
export const SOUND_URL_MAX_BYTES = 512;

/** 原始发生时间最早能早到多久以前：自建加密中继最多排队 24 小时，留足余量；再早的多半是写错了单位 */
export const OCCURRED_AT_MAX_AGE_MS = 72 * 3600_000;
/** 发送方的钟比服务端快这么多以内的，按现在算；再快就当写错了 */
const OCCURRED_AT_SKEW_MS = 5 * 60_000;
export const OCCURRED_AT_IGNORED = "occurred_at 没有生效：只认 72 小时之内、不晚于现在的时刻（Unix 秒、毫秒或 ISO 8601），这条按服务端收下的时刻算";

/**
 * 原始发生时间（occurredAt）→ 毫秒。没给是 undefined；给了但认不出、超出范围是 null（调用方在 warnings 里说一声）。
 *
 * 只放进 payload 的 occurred_at，不改 sent_at：多设备已读（readthrough）按 sent_at 比「读到哪」、离线补收按它取「之后漏掉的」，
 * 拿一个早几个小时的时刻当 sent_at，补发的消息一到就会被别的设备的水位算成已读，补收也取不到它。
 * 不早于 sentAt - 72 小时、不晚于 sentAt（快了 5 分钟以内的按 sentAt 算）
 */
export function occurredAtMillis(raw: string | undefined, sentAt: number): number | null | undefined {
  const text = raw?.trim();
  if (!text) return undefined;
  let millis: number;
  if (/^\d+(?:\.\d+)?$/.test(text)) {
    const value = Number(text);
    // 1e11 秒是 5138 年，1e11 毫秒是 1973 年：小于它的按秒算
    millis = value < 1e11 ? value * 1000 : value;
  } else {
    millis = Date.parse(text);
  }
  if (!Number.isFinite(millis)) return null;
  millis = Math.floor(millis);
  if (millis > sentAt + OCCURRED_AT_SKEW_MS || millis < sentAt - OCCURRED_AT_MAX_AGE_MS) return null;
  return Math.min(millis, sentAt);
}

/**
 * 局域网、本机的地址：家里的摄像头、NAS 截图常是 http://192.168.x.x、http://nas/ 或 xxx.local。
 * 和 App 的 MediaURL.isLocal 一样：私有、链路本地的 IPv4 / IPv6 地址，.local 结尾的，不带点的名字（localhost、nas）。
 * 1.1 (155) 不加载任何 http 图片（局域网的也不，它只认 https）。.lan、.home.arpa 这类另见 isLanLike
 */
export function isLocalHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (host.endsWith(".local") && host.length > ".local".length) return true;
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (v4) {
    if (v4.slice(1).some((part) => Number(part) > 255)) return false;
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
  }
  if (host.includes(":")) {
    if (host === "::1") return true;
    // 第一组：fe80::/10 链路本地、fc00::/7 唯一本地。:: 开头的第一组是 0，不算
    const first = host.split(":")[0] ?? "";
    if (!/^[0-9a-f]{1,4}$/.test(first)) return false;
    const value = parseInt(first, 16);
    return (value & 0xffc0) === 0xfe80 || (value & 0xfe00) === 0xfc00;
  }
  // 不带点的名字要以字母开头：一串数字（2130706433）系统会当成 IP 地址去连，可能是公网的
  return /^[a-z][a-z0-9-]*$/.test(host);
}

/** 家里、公司内网常用的后缀（和 App 的 MediaURL.privateSuffixes 一致）：解析出来多半是内网地址 */
const LAN_SUFFIXES = [".lan", ".home.arpa", ".home", ".internal", ".intranet", ".localdomain", ".corp", ".private"];

/** 一条推送最多带几张图（image 加 images，和 App 的 MediaURL.maxImages 一致） */
export const MAX_IMAGES = 4;

/** 写在地址里的主机名，不经 new URL 规整（它会把 http://2130706433/、http://127.1/ 规整成 127.0.0.1，App 照写的认） */
function writtenHost(raw: string): string {
  return /^https?:\/\/(?:[^/?#]*@)?(\[[^\]/?#]*\]|[^/?#:]*)/i.exec(raw.trim())?.[1] ?? "";
}

/**
 * 系统会当成 IPv4 地址去连、又不是规整的四段十进制的名字：2130706433、0x7f000001、127.1。
 * 连到哪里要解析了才知道（可能是 192.168.1.1），和 App 的 MediaURL.isNumericShorthand 一样当局域网看
 */
function numericShorthand(host: string): boolean {
  const parts = host.toLowerCase().split(".");
  if (!parts.every((part) => /^(?:\d+|0x[0-9a-f]+)$/.test(part))) return false;
  const canonical = parts.length === 4 && parts.every((part) => /^(?:0|[1-9]\d{0,2})$/.test(part) && Number(part) <= 255);
  return !canonical;
}

/**
 * 看得出是家里、内网的设备：isLocalHost 认的，.lan、.home.arpa 这类后缀的，一串数字的 IP 写法。
 * 和 App 的 MediaURL.isLocalNetwork + isNumericShorthand 一样：加入的群里不换 https、不加载，旧版 App 也不替它换
 */
export function isLanLike(raw: string): boolean {
  let parsed = "";
  try {
    parsed = new URL(raw.trim()).hostname;
  } catch {
    return false;
  }
  return [parsed, writtenHost(raw)].some((name) => {
    const bare = name.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
    return isLocalHost(bare) || numericShorthand(bare) || LAN_SUFFIXES.some((suffix) => bare.endsWith(suffix) && bare.length > suffix.length);
  });
}

/**
 * http 的地址换成同一个地址的 https（写明了 80 端口的去掉端口）。局域网的（isLanLike）不换，给 undefined；
 * 不是 http 的原样给回。App 的 MediaURL.upgraded 同一个规矩：加入的群、旧版 App 只认 https 时都这样换。
 * 照写的改，不经 new URL 规整：它把中文域名换成 punycode、中文路径换成 %XX（一个字 3 字节变 9 字节），
 * 推给旧版 App 的 payload 在量过 4KB 之后才换（见 payloadForDevice），变长了就可能超
 */
export function upgradeToHttps(raw: string): string | undefined {
  const text = raw.trim();
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return undefined;
  }
  if (url.protocol !== "http:") return raw;
  if (isLanLike(text)) return undefined;
  return text
    .replace(/^http:\/\//i, "https://")
    .replace(/^(https:\/\/(?:[^/?#@]*@)?(?:\[[^\]/?#]*\]|[^/?#:]*)):0*80(?=[/?#]|$)/i, "$1");
}

/** http 或 https 的网址，有主机名 */
function mediaScheme(raw: string): "http" | "https" | null {
  try {
    const url = new URL(raw.trim());
    if (!url.hostname) return null;
    return url.protocol === "https:" ? "https" : url.protocol === "http:" ? "http" : null;
  } catch {
    return null;
  }
}

/**
 * 图片、图标、链接铃声的地址（2026-12-02 起，机主定的）：http、https 都收，公网的、局域网的都行 ——
 * 家里的摄像头、NAS、Home Assistant 多半只有 http。新版 App 在自己建的通道里原样加载（ATS 开了 NSAllowsArbitraryLoads）；
 * 旧版 App（登记时没报 httpmedia）推过去之前把公网的 http 换成 https（见 payloadForDevice）。
 * 群里（有成员）：成员的 App 只认 https —— http 先换成 https 试；局域网的地址（http、https 都算）不加载
 * （群主写的地址会让成员的手机去请求成员自己家里的设备），群主自己的手机照原样。不是网址的、别的协议的去掉
 */
function checkImage(params: PushParams, field: "image" | "icon", group: boolean, warnings: string[]): void {
  const raw = params[field]?.trim();
  if (!raw) return;
  const scheme = mediaScheme(raw);
  if (!scheme) {
    delete params[field];
    warnings.push(`${field} 不是 http 或 https 网址，已忽略`);
    return;
  }
  params[field] = raw;
  const lan = isLanLike(raw);
  if (scheme === "https") {
    if (group && lan) warnings.push(groupHttpNote(field, true));
    return;
  }
  if (lan) warnings.push(`${field} 是局域网里的 http 地址：手机连着同一个网络时才显示（第一次要在 App 里允许「本地网络」）`);
  if (group) warnings.push(groupHttpNote(field, lan));
}

/** 群里的 http 地址、局域网的地址：成员那里怎样 */
function groupHttpNote(field: string, lan: boolean): string {
  return lan
    ? `${field}：群成员的手机不加载局域网里的地址，只有群主自己的手机显示；要让成员也看到，请换成公网的 https 地址`
    : `${field}：群成员的手机只加载 https，会换成同一个地址的 https 去取，取不到就不显示；群主自己的手机照 http 加载`;
}

/**
 * 写在一起的几个地址：JSON 数组的原文、换行分开的、空格或逗号后面紧跟 http(s):// 的。
 * 地址里本身的空格（NAS 共享、摄像头名字里常有，「https://x/Front Door/snap.jpg」）、逗号（图床的裁剪参数 w_100,h_100）不拆 ——
 * 拆了就成了去取一个截断的地址。和 App 的 MediaURL.candidates 一样
 */
export function mediaList(raw: string | undefined): string[] {
  const text = raw?.trim();
  if (!text) return [];
  if (text.startsWith("[")) {
    try {
      const list: unknown = JSON.parse(text);
      if (Array.isArray(list)) return list.filter((u): u is string => typeof u === "string").flatMap((u) => mediaList(u));
    } catch {
      // 不是 JSON：按下面的分隔符拆
    }
  }
  return text.split(/[\r\n]+|\s+(?=https?:\/\/)|,(?=\s*https?:\/\/)/i).map((u) => u.trim()).filter(Boolean);
}

/**
 * 几张图（images）：image 是第一张（旧版 App 只看它），images 接着，一共最多 MAX_IMAGES 张。
 * image 写成数组、写了好几个的，第一个留在 image，其余排到 images 前面；只给了 images 的，第一张挪进 image。
 * 每一张和 image 同一个规矩（checkImage）；重复的、不是网址的去掉，多出来的去掉并说一声
 */
function gatherImages(params: PushParams, group: boolean, warnings: string[]): void {
  // 拆开后一个网址都没有的（「not a url」）不拆：当一个写错的 image，只说一句
  const parts = mediaList(params.image);
  const fromImage = parts.length > 1 && parts.some((u) => mediaScheme(u) !== null) ? parts : [];
  if (fromImage.length > 1) params.image = fromImage[0];
  const listed = [...fromImage.slice(1), ...mediaList(params.images)];
  delete params.images;
  checkImage(params, "image", group, warnings);
  if (listed.length === 0) return;
  const seen = new Set<string>(params.image ? [params.image] : []);
  const kept: string[] = [];
  let invalid = 0;
  let over = 0;
  for (const raw of listed) {
    if (!mediaScheme(raw)) {
      invalid += 1;
      continue;
    }
    if (seen.has(raw)) continue;
    if (seen.size >= MAX_IMAGES) {
      over += 1;
      continue;
    }
    seen.add(raw);
    kept.push(raw);
  }
  if (invalid > 0) warnings.push(`images 里有 ${invalid} 个不是 http 或 https 网址，已忽略`);
  if (over > 0) warnings.push(`一条推送最多 ${MAX_IMAGES} 张图（image 加 images），多出来的 ${over} 张已忽略`);
  const http = kept.filter((u) => mediaScheme(u) === "http");
  if (http.some((u) => isLanLike(u))) warnings.push("images 里有局域网的 http 地址：手机连着同一个网络时才显示（第一次要在 App 里允许「本地网络」）");
  // 成员那里和群主看到的不一样的：http 的（换成 https 去取），局域网的（https 的也不加载）
  const forMembers = kept.filter((u) => mediaScheme(u) === "http" || isLanLike(u));
  if (group && forMembers.length > 0) warnings.push(groupHttpNote("images", forMembers.every((u) => isLanLike(u))));
  if (!params.image && kept.length > 0) params.image = kept.shift();
  if (kept.length > 0) params.images = kept.join("\n");
}

/**
 * 推给旧版 App（登记时没报 httpmedia，1.1 (155)）的样子：它只加载 https 的图片、图标（局域网的 http 也不加载），
 * 不认链接铃声（sound_url）、不认 images。公网的 http 换成 https（大多数网站两样都有，见 upgradeToHttps）；
 * 局域网的原样（换不了 https，它也不加载 —— 发送方在 legacyMediaWarnings 里看得到）；sound_url 一并换（它不看，换了无妨）；
 * images 拿掉（省 payload，它也不看）。都不用改时原样给回同一份。
 * member（群里创建者以外的成员）：它不分局域网、https 的都加载 —— 群主写的局域网地址（https://192.168.1.1/…、
 * https://nas.local/…，http 的也算）推给它之前拿掉，不让成员的手机去请求成员自己网络里的设备（新版 App 自己不加载，见 checkImage）
 */
export function legacyMediaPayload(payload: Record<string, unknown>, member = false): Record<string, unknown> {
  let out = payload;
  for (const key of ["image", "icon", "sound_url"] as const) {
    const value = payload[key];
    if (member && key !== "sound_url" && typeof value === "string" && isLanLike(value)) {
      if (out === payload) out = { ...payload };
      delete out[key];
      continue;
    }
    if (typeof value !== "string" || mediaScheme(value) !== "http") continue;
    const upgraded = upgradeToHttps(value);
    if (upgraded === undefined || upgraded === value) continue;
    if (out === payload) out = { ...payload };
    out[key] = upgraded;
  }
  if ("images" in payload) {
    if (out === payload) out = { ...payload };
    delete out.images;
  }
  return out;
}

/** 这台设备上的 App 原样加载 http 的图片、链接铃声，认得 images（登记时报了 httpmedia，见 routes/account.ts DEVICE_FEATURES） */
export function knowsHttpMedia(device: Pick<Device, "supports">): boolean {
  return device.supports?.includes("httpmedia") === true;
}

/**
 * 这次推送里有没有设备是旧版 App（没报 httpmedia，1.1 (155)）、会和发送方以为的不一样：
 * 公网的 http 图片、图标给它们换成了 https；局域网的 http 图片、图标它们不显示；链接铃声它们不播；第 2 张起的图它们不显示。
 * 没有这种设备、或者用不到这些参数时是空的。补发的提醒不再说
 */
export function legacyMediaWarnings(params: PushParams, devices: Pick<Device, "supports">[]): string[] {
  const legacy = devices.filter((device) => !knowsHttpMedia(device)).length;
  if (legacy === 0) return [];
  const warnings: string[] = [];
  // images 推给旧版时整个拿掉，只看 image、icon
  const http = [params.image, params.icon].filter((u): u is string => u !== undefined && mediaScheme(u) === "http");
  if (http.some((u) => !isLanLike(u))) {
    warnings.push(`有 ${legacy} 台设备上是旧版 Pigeon，只加载 https 的图片：公网的 http 图片已为它们换成同一个地址的 https（取不到就不显示）。更新 App 后按 http 原样加载`);
  }
  if (http.some((u) => isLanLike(u))) warnings.push(`有 ${legacy} 台设备上是旧版 Pigeon：局域网的 http 图片它们不显示，更新 App 后才显示`);
  // 不出声的这条本来就不带链接铃声（见 buildPayload），不必说
  if (params.soundUrl && soundFor(params) !== undefined) {
    warnings.push(`有 ${legacy} 台设备上是旧版 Pigeon：不播链接铃声，响的是 sound，更新 App 后才播`);
  }
  if (params.images) warnings.push(`有 ${legacy} 台设备上是旧版 Pigeon：只显示第一张图，更新 App 后能看到全部`);
  return warnings;
}

export interface ShapedParams {
  params: PushParams;
  /** 给发送方的提示 */
  warnings: string[];
  /** 到期时刻（毫秒）：带了有效的 ttl 才有 */
  expiresAt?: number;
}

/**
 * 推出去之前把参数规整一遍，顺带说明哪里和发送方以为的不一样：
 * - action 只认 none / alert / copy（群里的 copy 成员当 alert）；image、images、icon、soundUrl 要 http 或 https 网址（soundUrl 还不能太长），
 *   几张图一共最多 MAX_IMAGES 张（见 gatherImages）；群里的 http 地址成员那里只按 https 加载
 * - ttl 换算成到期时刻，最长 30 天；≤ 0 表示不存进历史（没写 isArchive 时）
 * - call 只在出声的通知上有意义；critical 还没拿到 Apple 授权；sound 不是内置铃声（别家常用的铃声名换成最接近的内置铃声）；
 *   群组的 autoCopy 只留复制按钮，局域网 http 图片、soundUrl 只有群主自己的手机用
 * - badge 要不小于 0 的整数；群组里去掉；个人通道的提醒一句：接收方要在 App 里选这个通道来设图标数字
 * 不改 params 本身，返回新的一份。补发提醒时再走一遍，结果一样（到期时刻按原消息的发出时刻算）
 */
export function shapeParams(
  input: PushParams,
  context: {
    sentAt: number;
    group: boolean;
    recipients?: Pick<Account, "prefs">[];
    /**
     * badge 按群组算（见 isGroupChannel）：刚建好、还没人加入的群（channel.group）光看人数不算群，
     * 可 App 里它是群、选不了，badge 也照群组的规矩去掉
     */
    badgeGroup?: boolean;
  },
): ShapedParams {
  const params: PushParams = { ...input };
  const warnings: string[] = [];

  if (params.action !== undefined) {
    const action = params.action.trim().toLowerCase();
    if (action === "none" || action === "alert" || action === "copy") params.action = action;
    else {
      delete params.action;
      warnings.push(`action 只认 none（只打开 App）、alert（弹出复制、分享等操作）或 copy（点了就复制好），「${input.action}」已忽略`);
    }
    // 群里不替成员写剪贴板（同 autoCopy）：成员的 App 当 alert 处理。原样下发，群主自己的手机照常复制
    if (context.group && params.action === "copy") warnings.push(GROUP_ACTION_COPY);
  }

  gatherImages(params, context.group, warnings);
  checkImage(params, "icon", context.group, warnings);

  if (params.soundUrl !== undefined) {
    const raw = params.soundUrl.trim();
    // http 也收（家里 Home Assistant 合成的语音多半是局域网的 http）：新版 App 在自己建的通道里原样下载，旧版换成 https（见 payloadForDevice）
    if (!mediaScheme(raw)) {
      delete params.soundUrl;
      warnings.push("soundUrl 不是 http 或 https 网址，已忽略");
    } else if (utf8.encode(raw).length > SOUND_URL_MAX_BYTES) {
      delete params.soundUrl;
      warnings.push(`soundUrl 太长（超过 ${SOUND_URL_MAX_BYTES} 字节），已忽略`);
    } else params.soundUrl = raw;
  }
  // 群里的链接铃声只有群主自己的手机下载：成员的 App 不让群主拿一段音频换掉成员给这个群选的铃声。
  // 不出声的这条本来就不带它（见 buildPayload），不必说。call=1 成员那里照样连响，不在此列
  if (context.group && params.soundUrl && soundFor(params) !== undefined) warnings.push(GROUP_SOUND_URL);

  let expiresAt: number | undefined;
  if (params.ttl !== undefined) {
    const seconds = Math.floor(Number(params.ttl.trim()));
    if (params.ttl.trim() === "" || !Number.isFinite(seconds)) {
      delete params.ttl;
      warnings.push(`ttl 要写秒数，「${input.ttl}」已忽略`);
    } else if (seconds <= 0) {
      // 有效期为 0：不存进历史。明写了 isArchive 的以明写的为准
      delete params.ttl;
      params.isArchive ??= "0";
    } else {
      const capped = Math.min(seconds, TTL_MAX_SECONDS);
      if (capped < seconds) warnings.push("ttl 最长 30 天，已按 30 天算");
      params.ttl = String(capped);
      expiresAt = context.sentAt + capped * 1000;
    }
  }

  if (params.call !== undefined && params.call !== "1") delete params.call;
  if (params.call === "1") {
    if (soundFor(params) === undefined) {
      delete params.call;
      warnings.push(CALL_SILENT);
    } else warnings.push(CALL_NOTE);
  }

  if (!CRITICAL_ENTITLED && isCritical(params.level)) warnings.push(CRITICAL_PENDING);
  // 别家的铃声名（bell、alarm.caf……）换成听起来最接近的内置铃声，见 SOUND_ALIASES
  const builtin = builtinForAlias(params.sound, context.recipients);
  if (builtin) params.sound = builtin;
  if (unknownSound(params.sound, context.recipients)) {
    warnings.push(`没有叫「${params.sound}」的内置铃声：接收者手机上没有这个铃声时，响默认铃声。内置铃声见文档的「铃声」一节`);
  }
  if (context.group && params.autoCopy === "1") warnings.push(GROUP_AUTOCOPY);

  // 图标上的数字：只有接收方选了由这个通道设才生效（见 buildPayload）。群组里一律不生效，不往成员手机上带
  if (params.badge !== undefined && params.badge.trim() !== "") {
    if (badgeValue(params.badge) === undefined) {
      delete params.badge;
      warnings.push(`badge 要写不小于 0 的整数，「${input.badge}」已忽略`);
    } else if (context.group || context.badgeGroup) {
      delete params.badge;
      warnings.push(GROUP_BADGE);
    } else {
      params.badge = String(badgeValue(params.badge));
      warnings.push(BADGE_NEEDS_CHOICE);
    }
  } else delete params.badge;

  return { params, warnings, ...(expiresAt ? { expiresAt } : {}) };
}

/**
 * 推送响应里各入口共用的几项：这次用的消息 id、不生效的参数、中文提示，截短了再带 truncated。
 * 发送方没给 id 时 id 是服务端生成的 —— 之后要替换、撤回、提前停下重复提醒都靠它。
 */
export function reportFields(report: DeliveryReport, ignored: string[] = []): Record<string, unknown> {
  return {
    ...(report.messageId ? { id: report.messageId } : {}),
    ignored,
    warnings: report.warnings ?? [],
    ...(report.truncated ? { truncated: true } : {}),
    ...(report.retracted ? { retracted: true } : {}),
    // 给脚本看的：warnings 是说给人听的中文，这个字段不用解析文字就知道提醒没排上
    ...(report.repeatSkipped ? { repeat_skipped: `${report.repeatSkipped}_limit` } : {}),
    // 实时活动开了几个（要了 live 却是 0：接收者都没在手机上打开它，或者被免打扰压低了）
    ...(report.live ? { live: report.live } : {}),
    // 超过了照常响的额度、这条静默送达（见 pushGate）
    ...(report.throttled ? { throttled: report.throttled } : {}),
  };
}

/** 入口按额度要求了静默送达、而且这条真推出去了（没被拒、没被去重压掉、不是撤回）：报告里记上 throttled: "quiet" */
function markThrottled(report: DeliveryReport, options: DeliverOptions): DeliveryReport {
  if (options.throttled && !report.rejection && !report.suppressed && !report.retracted) report.throttled = "quiet";
  return report;
}

/** 推送一律以群主的身份过检查：群组只接收推送地址和发送令牌推来的消息，没有成员发的 */
async function authorizeDelivery(env: Env, channel: Channel, options: DeliverOptions): Promise<Channel> {
  const fresh = await authorizeChannelInteraction(env, channel, channel.ownerId);
  if (options.credentialScope === "personal" && isGroupChannel(fresh)) throw new SecurityGateError("credential_scope_changed", "通道已转换为群组，请重新获取群组发送凭据");
  return fresh;
}

export async function deliver(
  env: Env,
  channel: Channel,
  recipients: Account[],
  incoming: PushParams,
  options: DeliverOptions = {},
): Promise<DeliveryReport> {
  if (!env.SECURITY) return markThrottled(await deliverInternal(env, channel, recipients, incoming, options), options);
  options = { ...options, credentialScope: options.credentialScope ?? (isGroupChannel(channel) ? "group" : "personal") };
  const accountId = channel.ownerId;
  const context = env.SECURITY_CONTEXT;
  try {
    channel = await authorizeDelivery(env, channel, options);
    recipients = await eligibleRecipients(env, channel, recipients);
  } catch (error) {
    if (!(error instanceof SecurityGateError)) throw error;
    await env.SECURITY.audit({ action: "message.publish", outcome: "denied", accountId, channelId: channel.id, reasonCode: error.reason }, context);
    return { results: [], delivered: 0, warnings: [], rejection: { status: error.status, message: error.message } };
  }
  const contentKind = isRetraction(incoming) ? "retraction" : incoming.ciphertext ? "ciphertext" : "plaintext";
  // Persist a publication attempt before external delivery. No plaintext, ciphertext or keys enter the audit log.
  await env.SECURITY.audit({ action: "message.publish", outcome: "started", accountId, channelId: channel.id, messageId: incoming.id, contentKind }, context);
  try {
    const report = markThrottled(await deliverInternal(env, channel, recipients, incoming, options), options);
    await env.SECURITY.audit({ action: "message.publish", outcome: report.rejection ? "denied" : "completed", accountId, channelId: channel.id, messageId: report.messageId, contentKind, delivered: report.delivered, status: report.rejection?.status ?? 200 }, context);
    return report;
  } catch (error) {
    await env.SECURITY.audit({ action: "message.publish", outcome: "failed", accountId, channelId: channel.id, contentKind }, context);
    throw error;
  }
}

async function deliverInternal(
  env: Env,
  channel: Channel,
  recipients: Account[],
  incoming: PushParams,
  options: DeliverOptions = {},
): Promise<DeliveryReport> {
  // 发出时刻：服务端收下这次推送的时刻。送达可能晚得多（手机没信号、APNs 排队），
  // App 拿它和送达时刻对比，才分得清「12:30 出的事」和「14:32 才收到」
  const sentAt = options.sentAt ?? Date.now();
  // 令牌推的：先把 id 换进这个令牌的地盘，下面的替换、撤回、了结、回执都按换过的 id 来
  if (options.idScope && incoming.id) incoming = { ...incoming, id: await scopedMessageId(options.idScope, incoming.id) };
  // 这一分钟推得太多（见 pushGate）：静默送达，不响、不亮屏，也不排重复提醒。
  // 发送方原本要的样子留一份：要不要停掉之前排下的提醒，按它算（见下面 cancelRepeat）
  const asSent = incoming;
  if (options.throttled) incoming = applyQuietHours(incoming);
  const retraction = isRetraction(incoming);
  if (retraction && !incoming.id) {
    return { results: [], delivered: 0, warnings: [], rejection: { status: 400, message: RETRACT_NEEDS_ID } };
  }
  // 同一个 id 的新一版没带 ttl（或者撤回了）：之前排下的到期撤回作废，不然到点会把新的这一版撤掉
  if (incoming.id && !options.reminder && !options.expiry && (retraction || !incoming.ttl)) {
    await cancelExpiry(env, channel.id, incoming.id);
  }
  const requested = repeatEvery(incoming);
  // 同一个 id 的最新一版决定这条消息还提不提醒：恢复了、撤回了、或者新的一版没要求重复，
  // 之前排下的提醒一律作废 —— 否则补发的会是旧内容，把手机上更新过的那条又盖回去。
  // 放在最前面：被去重压掉的「已恢复」、没有可用设备的通道，照样要停。
  // 看的是发送方原本要的（asSent）：告警风暴里被限流压成静默的重发，自己不排新提醒，
  // 但也不能把这件事正在响的提醒停掉 —— 那正是最需要提醒的时候
  if (incoming.id && !options.reminder && !repeatEvery(asSent)) await cancelRepeat(env, channel.id, incoming.id);
  // 事件结束了（恢复、撤回）：这一次的认领也到此为止。同一个 id 下次再触发是新的一件事，
  // 得重新有人接手、重新提醒。同一次触发的重发（firing 或没写 status）不清 —— 已经有人在处理了
  if (incoming.id && !options.reminder && (retraction || incoming.status === "resolved")) {
    await clearAck(env, channel.id, incoming.id);
  }

  if (env.SECURITY) {
    channel = await authorizeDelivery(env, channel, options);
    recipients = await eligibleRecipients(env, channel, recipients);
  }
  // 到期撤回：旧版 App 认不得，只推给报了 expiry 的、当初收到了原消息的那几台（见 runExpiries）
  if (options.expiry) recipients = expiryRecipients(recipients, options.expiryDevices);
  const targets = targetsOf(recipients);
  if (targets.length === 0) return { results: [], delivered: 0 };
  if (retraction && incoming.id) return retract(env, channel, recipients, targets, incoming, incoming.id, sentAt, options);

  // 每条消息都要有 id：同一条通知落在群里不同人的手机上，靠它对上号；
  // apns-collapse-id 也由它算出来，之后的「正在处理」才能原地替换掉原通知。
  const messageId = incoming.id || `${options.idScope ?? ""}${newId()}`;
  // 规整参数（action、图片地址、链接铃声、ttl、call……），顺带记下和发送方以为的不一样的地方。
  // 补发的提醒也走一遍（结果一样），只是提示不再回给谁
  const prepared = shapeParams(
    { ...incoming, id: messageId },
    { sentAt, group: channel.memberIds.length > 0, recipients, badgeGroup: isGroupChannel(channel) },
  );
  const shaped: PushParams = prepared.params;
  // 重复提醒的补发不带 badge：它是原消息那时的数，不能把接收方图标上之后推来的新数字盖回去
  if (options.reminder) delete shaped.badge;
  const expiresAt = prepared.expiresAt;
  // 认领凭据：只有真从这个通道推出去的消息，才认领得了（见 groups.ts）。签不出来（本地没有私钥、
  // 私钥格式不对）就不带 —— 推送照常，认领按旧 App 的过渡规则放行
  const ackSig = await ackSignature(env, channel.id, messageId).catch(() => undefined);
  const headers = await pushHeaders(channel.id, shaped);
  // 带了有效期（ttl）：到期时刻也交给 APNs（apns-expiration，Unix 秒）。手机离线时 APNs 替它存着的那一条，
  // 过了这个时刻就不再投递 —— 不然过期的验证码在开机时照样弹出来（不带这个头，Apple 最多替它存 30 天）
  if (expiresAt !== undefined) headers["apns-expiration"] = String(Math.floor(expiresAt / 1000));
  const warnings: string[] = options.reminder ? [] : [...prepared.warnings];
  // 旧版 App（没报 httpmedia）收到的和发送方写的不一样：公网的 http 换成了 https、只看第一张图（见 payloadForDevice）
  if (!options.reminder) warnings.push(...legacyMediaWarnings(shaped, targets.map((t) => t.device)));
  if (options.throttled) warnings.push(throttledQuiet(pushLimits(env, channel)));
  // 原始发生时间：只进 payload 的 occurred_at，sent_at 不动（见 occurredAtMillis）
  const occurredAt = occurredAtMillis(incoming.occurredAt, sentAt);
  if (occurredAt === null) warnings.push(OCCURRED_AT_IGNORED);
  // 自定义按钮 / 回调地址：把 actions 规整成紧凑写法、验一遍 callback，给出按钮凭据 act_sig（思路同 ack_sig）。
  // 有错（多半来自通道默认值、适配器或监控的推送）就去掉，说明进 warnings。放在量 payload 之前 —— 按钮也占 4KB。
  // 群组不带「回一句」：推送自己带的、通道默认的（withDefaults 已经并进 shaped）一样去掉
  const actSig = await prepareInteraction(env, channel, messageId, shaped, warnings, isGroupChannel(channel));
  // 每次提醒靠 collapse-id 原地替换上一次。id 太长当不了 collapse-id（App 也没法认领它），
  // 再提醒就是在通知中心里摞一串 —— 这种只推这一次
  let every = headers["apns-collapse-id"] ? requested : 0;
  // 消息在下一次提醒之前就到期了：提醒不了，只推这一次
  if (every && !options.reminder && expiresAt !== undefined && expiresAt < sentAt + every * 60_000) {
    every = 0;
    warnings.push("ttl 比重复提醒的间隔还短：这条到期前提醒不到下一次，只推这一次");
  }
  let repeatSkipped: RepeatLimit | undefined;
  if (every && !options.reminder) {
    // 同时在响的提醒满额了：这条照常送达，只是不再重复（payload 里也就不带 repeat，App 不会说「会重复提醒」）
    repeatSkipped = (await repeatLimitReached(env, channel, messageId, sentAt)) ?? undefined;
    if (repeatSkipped) {
      every = 0;
      // 同一个 id 之前排下的也作废：新的一版不重复，就不能再拿旧内容来响
      if (incoming.id) await cancelRepeat(env, channel.id, messageId);
    }
  }
  if (every) shaped.repeat = String(every);
  else delete shaped.repeat;
  const category = categoryFor(env, channel, every > 0);
  const origin = originOf(channel);

  // 原先这里静默：用长 id 要求重复提醒的人拿到 200，却从来收不到提醒
  if (incoming.id && !headers["apns-collapse-id"]) {
    warnings.push(
      requested
        ? "id 超过 64 字节：重复提醒未启用，同 id 的新消息也不会替换旧通知"
        : "id 超过 64 字节：同 id 的新消息不会替换旧通知",
    );
  }

  // 按最终发出去的样子量：免打扰的那一版级别字段不同，两版都量，取大的
  const finish = (payload: Record<string, unknown>): Record<string, unknown> => {
    payload.sent_at = sentAt;
    if (typeof occurredAt === "number") payload.occurred_at = occurredAt;
    // 放在这里一起量：它也占 payload 的 4KB（约 35 字节）
    if (ackSig) payload.ack_sig = ackSig;
    // 按钮凭据。App 点了要经服务端的按钮时原样带回，服务端据此确认按钮真是这条消息推出去的、没被改过
    if (actSig) payload.act_sig = actSig;
    // 第几次提醒只出现在补发里。它不是推送参数 —— 发送方不能自己冒充「第 5 次提醒」
    if (options.reminder) payload.reminder = String(options.reminder);
    // 谁发的也不是推送参数：令牌名由服务端按凭据填，用令牌推的冒充不了别的来源（sender、sender_id、reply_to 同样不收）。
    // 没用令牌的，适配器和群机器人格式的入口填来源名（见 withSource）
    if (options.from) payload.from = options.from;
    // 同理：体检的 nonce 只有服务端自己的演练会带
    if (options.selftest) payload.selftest = options.selftest;
    // 到期时刻（Unix 秒）：新版 App 到点把这条从历史和通知中心删掉（ttl 换算来的，见 shapeParams）
    if (expiresAt !== undefined) payload.expires = Math.floor(expiresAt / 1000);
    return payload;
  };
  // 每个人拿到的几版（原样、critical 降成时效性、静默；有人设过分组设置时还有只因分组设置静默的那两版）都量，取大的
  const mayRing = Boolean(shaped.group) && anyGroupSettings(recipients);
  const fitted = fitPayload(shaped, (p) =>
    Math.max(
      payloadBytes(finish(buildPayload(p, category, origin))),
      payloadBytes(finish(buildPayload(capCritical(p), category, origin))),
      payloadBytes(finish(buildPayload(applyQuietHours(p), category, origin))),
      mayRing ? payloadBytes(finish(groupQuietPayload(p, category, origin))) : 0,
      mayRing ? payloadBytes(finish(groupQuietPayload(capCritical(p), category, origin))) : 0,
    ),
  );
  // 截不动还放不下（密文、超长链接）：一台都不推。推出去也是被 APNs 整条拒掉，
  // 还白白让每台设备各打一次。放在去重之前，被拒的内容不会占住去重窗口
  if (fitted.bytes > PAYLOAD_BUDGET) {
    return { results: [], delivered: 0, messageId, warnings, rejection: tooLarge(fitted.bytes, shaped) };
  }
  // markdown 放不下是整个拿掉（文字都还在纯文字的正文里），不算内容被截短
  const cut = fitted.truncated.filter((f) => f !== "markdown" && f !== "images");
  if (fitted.truncated.includes("images")) warnings.push(IMAGES_DROPPED);
  const truncated = cut.length > 0 || Boolean(options.truncated);
  if (fitted.truncated.includes("markdown")) warnings.push(MARKDOWN_DROPPED);
  if (cut.length > 0) {
    const fields = cut.map((f) => FIELD_LABELS[f]).join("、");
    warnings.push(`内容太长，已截短${fields}：单条推送最多 4KB，中文约 1100 字`);
  }

  const outcome = await applyPolicy(env, channel, fitted.params, new Date(), {
    skipDedupe: Boolean(options.reminder),
    generatedId: !incoming.id,
  });
  // 去重压掉的也要记一笔统计 —— 否则用户看到"这个通道很安静"，
  // 实际上它正在疯狂重复，只是被挡住了。
  if (outcome.suppressed) {
    await later(options, () => recordPushOutcome(env, channel.id, new Map(), true));
    // 没发出去的消息没有 id 可言；发送方自己给了的照样回带
    return { results: [], delivered: 0, suppressed: true, messageId: incoming.id, warnings };
  }
  const params = outcome.params;

  const stamp = (payload: Record<string, unknown>): Record<string, unknown> => {
    finish(payload);
    // App 据此在详情里注明「内容过长，发送时已截断」
    if (truncated) payload.truncated = "1";
    return payload;
  };
  // 每个人按自己的设置拿一版：免打扰、低于自己设的最低级别、这个分组免打扰或只静默送达的拿静默版本，
  // 没授权「紧急」的拿降成时效性的，其他人拿原样（见 receivers.ts）。几拨并发推，结果合并
  if (env.SECURITY) {
    channel = await authorizeDelivery(env, channel, options);
    recipients = await eligibleRecipients(env, channel, recipients);
  }
  // 分组设置按 payload 里的 group 算键（App 收到时照同一个 group 算）。分组名只在密文里的这里没有 group，
  // 服务端对不上，交给 App 在本机办。没人设过分组设置就不算摘要
  const groupKey = params.group && anyGroupSettings(recipients) ? await groupSettingKey(channel.id, params.group) : undefined;
  const tierContext = { now: Date.now(), groupKey };
  const tiers = splitRecipients(recipients, channel, params.level, tierContext);
  // 静默的那一拨里，只因为分组设置静默的另推一版：一样静默，另带原本那一版的样子（ring，见 groupQuietPayload）
  const quietRest: Account[] = [];
  const groupQuiet: Record<"asis" | "capped", Account[]> = { asis: [], capped: [] };
  for (const account of tiers.quiet) {
    const without = groupKey ? groupOnlyTier(account, channel, params.level, tierContext) : undefined;
    if (without) groupQuiet[without].push(account);
    else quietRest.push(account);
  }
  // 没人拿的那一版不组装
  const batches = [
    { quiet: false, targets: targetsOf(tiers.asis), build: () => buildPayload(params, category, origin) },
    { quiet: false, targets: targetsOf(tiers.capped), build: () => buildPayload(capCritical(params), category, origin) },
    { quiet: true, targets: targetsOf(quietRest), build: () => buildPayload(applyQuietHours(params), category, origin) },
    { quiet: true, targets: targetsOf(groupQuiet.asis), build: () => groupQuietPayload(params, category, origin) },
    { quiet: true, targets: targetsOf(groupQuiet.capped), build: () => groupQuietPayload(capCritical(params), category, origin) },
  ]
    .filter((batch) => batch.targets.length > 0)
    .map(({ quiet, targets, build }) => ({ quiet, targets, payload: stamp(build()) }));
  const outcomes = await Promise.all(
    batches.map((batch) => fanOut(env, batch.targets, batch.payload, headers, channel.ownerId)),
  );

  const results = outcomes.flatMap((o) => o.results);
  const delivered = outcomes.reduce((sum, o) => sum + o.delivered, 0);
  // Apple Watch 自己的推送（见 wrist.ts）：照各块手表的投递方式推，作后备的等 iPhone 报收到。不挡着回应；通知体检不推手表
  if (!options.selftest) {
    wristsAfterDelivery(env, {
      recipients, channelId: channel.id, messageId, sentAt, headers, reminder: options.reminder, defer: options.defer,
      batches: batches.map((batch, i) => ({
        payload: batch.payload,
        targets: batch.targets.map((t) => t.device.token),
        results: outcomes[i]?.results ?? [],
      })),
    });
  }
  // 离线补收（见 missed.ts）：个人通道推给开着它的设备、APNs 收下了的，另存一份，手机离线漏掉的回到前台再取。
  // 补发的提醒（原消息还存着）、通知体检、发送方关了归档的（isArchive=0，ttl ≤ 0 也是）不存。
  // 回应之前就存好：发送方紧接着撤回时，撤回记号一定写在它后面
  if (!options.reminder && !options.selftest && params.isArchive !== "0") {
    const keep = catchUpDevices(channel, recipients);
    if (keep.length > 0) {
      const targets: MissedTarget[] = batches.flatMap((batch, i) => {
        const sent = new Set((outcomes[i]?.results ?? []).filter((r) => r.status === 200).map((r) => r.deviceToken));
        return keep
          .filter((k) => sent.has(k.device.token) && batch.targets.some((t) => t.device.token === k.device.token))
          .map((k) => ({ ...k, payload: batch.payload }));
      });
      await retryMissed(options, await storeMissed(env, channel.id, messageId, sentAt, expiresAt, targets));
    }
  }
  // 一台都没送到：撤掉刚记下的去重标记。发送方拿到失败会重试，标记留着的话重试被当成重复压掉，告警就丢了
  if (delivered === 0 && outcome.dedupeKey) await releaseDedupe(env, outcome.dedupeKey);
  // 因接收者开了免打扰（或设了最低级别、把这个分组设成免打扰或只静默送达）而静默送达的设备数。发送方问「为什么没响」时，这是第一个该看的数
  const muted = outcomes.reduce((sum, o, i) => sum + (batches[i]?.quiet ? o.delivered : 0), 0);
  const deadByAccount = new Map<string, string[]>();
  for (const o of outcomes) {
    for (const [accountId, tokens] of o.deadByAccount) {
      deadByAccount.set(accountId, [...(deadByAccount.get(accountId) ?? []), ...tokens]);
    }
  }
  // 补发的提醒是同一条消息再响一次，不算新的一条 —— 否则一条没人理的告警一小时能把条数刷上去十几。
  // 这是记账，不挡着回应：入口给了 defer 就放到回应之后（见 index.ts 的 ctx.waitUntil）
  await later(options, () => recordPushOutcome(env, channel.id, deadByAccount, delivered > 0 && !options.reminder));

  const report: DeliveryReport = {
    results, delivered, muted, quieted: outcome.quieted, messageId, warnings,
    ...(truncated ? { truncated: true } : {}),
  };
  // 带了 callback：把它连同发出时刻记进回执，认领和点按钮时才找得到往哪发事件。
  // 补发不重记（同一条），一台都没送到也不记（本来就没人收得到、点得了）
  if (params.callback && delivered > 0 && !options.reminder) {
    await initReceipt(env, channel.id, messageId, params.callback, sentAt, env.SECURITY ? (isGroupChannel(channel) ? "group" : "personal") : undefined);
  }
  // 实时活动（见 live.ts）：跟在普通推送之后，只开给响着送到了的设备（原样的和 critical 降成时效性的；按接收方设置压成静默的不开，见 receivers.ts）；补发的提醒不再开。出了错不影响这条消息
  if (!options.reminder) {
    const loudDelivered = new Set(
      outcomes.flatMap((o, i) => (batches[i]?.quiet ? [] : o.results.filter((r) => r.status === 200).map((r) => r.deviceToken))),
    );
    const live = await liveAfterDelivery(env, {
      channel, recipients, params, messageId, sentAt, hadId: Boolean(incoming.id), ackSig, loudDelivered,
      passive: interruptionLevel(params.level) === "passive",
    });
    if (live) report.live = live;
  }
  // 满额的说明只跟着真推出去的消息走：被去重压掉、被拒的，本来就没有提醒可言
  if (repeatSkipped) {
    report.repeatSkipped = repeatSkipped;
    warnings.push(REPEAT_LIMIT_MESSAGES[repeatSkipped]);
  }
  // 一台都没送到就不排提醒：发送方拿到的是失败，由它决定要不要重试；这边若在背后接着推，
  // 一条「推送失败」的消息过几分钟又响了，谁也说不清是怎么回事。
  // 存的是截短之后、免打扰降级之前的参数：补发内容和原消息一致，天亮之后的那几次照常响
  if (every && !options.reminder && delivered > 0) {
    report.repeat = await scheduleRepeat(env, channel, { ...fitted.params, id: messageId }, every, {
      sentAt,
      truncated,
      from: options.from,
      expiresAt,
    }, options.reminderPlan);
  }
  // 带了 ttl：到点由 cron 推一条到期撤回，锁屏上的这条不必等人打开 App 才消失（见 runExpiries）。
  // 太短的（cron 5 分钟一轮赶不上）和当不了折叠标识的长 id 只靠手机自己按 expires 清理
  if (expiresAt !== undefined && !options.reminder && delivered > 0 && headers["apns-collapse-id"] && expiresAt - sentAt >= EXPIRY_MIN_SECONDS * 1000) {
    // 记下这一次真送到了、认得到期撤回的设备，到点只推给它们：之后才加入的成员没收到过这条，旧版 App 认不得到期撤回
    const sentTo = new Map(batches.flatMap((batch) => batch.targets.map((t) => [t.device.token, t.device] as const)));
    const reached = results.filter((r) => r.status === 200).map((r) => sentTo.get(r.deviceToken))
      .filter((device): device is Device => device !== undefined && knowsExpiry(device));
    if (reached.length > 0) {
      const devices = [...new Set(await Promise.all(reached.map((device) => expiryDeviceRef(device.token))))];
      const scheduled = await scheduleExpiry(env, channel, messageId, expiresAt, sentAt, devices);
      if (scheduled === "full") warnings.push(EXPIRY_FULL);
    } else if (incoming.id) {
      // 一台都没有：同一个 id 之前排下的那一版也作废，不然到点会把这一版撤掉
      await cancelExpiry(env, channel.id, messageId);
    }
  }
  return report;
}

/**
 * 撤回同 id 的消息（delete=1）：推一条「此消息已撤回」原地替换原通知，见 retractionPayload。
 * 不去重（两次撤回不同的消息，文案一模一样）、不看免打扰（本来就是静默的）、不计入推送条数 ——
 * 它不是一条新消息。提醒和认领已经在 deliver 开头清掉了。
 */
async function retract(
  env: Env,
  channel: Channel,
  recipients: Account[],
  targets: Target[],
  incoming: PushParams,
  messageId: string,
  sentAt: number,
  options: DeliverOptions = {},
): Promise<DeliveryReport> {
  const params: PushParams = { ...incoming, id: messageId };
  const headers = await pushHeaders(channel.id, params);
  const warnings: string[] = [];
  if (!headers["apns-collapse-id"]) {
    warnings.push("id 超过 64 字节：锁屏上的原通知替换不掉，新版 App 的历史里照样会删掉这条");
  }
  // 撤回推出去的只有「此消息已撤回」（见 retractionPayload），带的 badge 不生效：说一声，不让发送方以为图标改了
  if (incoming.badge !== undefined && incoming.badge.trim() !== "") warnings.push(RETRACT_BADGE);
  // 撤回不带按钮：群组的「我来处理」、个人通道的「知道了」对它都没有意义
  const payload = buildPayload(params, env.APNS_CATEGORY || "pigeonNotification", originOf(channel));
  payload.sent_at = sentAt;
  // 能撑大它的只有 id 和分组。放不下的推出去也会被 APNs 整条拒掉
  const bytes = payloadBytes(payload);
  if (bytes > PAYLOAD_BUDGET) {
    return { results: [], delivered: 0, messageId, warnings, retracted: true, rejection: tooLarge(bytes, params) };
  }
  const { results, delivered, deadByAccount } = await fanOut(env, targets, payload, headers);
  // 收过这条的 Apple Watch 上也撤（见 wrist.ts）
  wristsAfterRetraction(env, { recipients, phones: targets.map((t) => t.device.token), channelId: channel.id, messageId, payload, headers, defer: options.defer });
  await later(options, () => recordPushOutcome(env, channel.id, deadByAccount, false));
  // 离线补收：存着的那条换成撤回记号（不带内容），离线期间被撤回的，手机取的时候也从历史里删掉。
  // 不看这次送没送到 —— 没送到的更要靠它。到期撤回不写：存着的那份本来就按到期时刻过期（见 missed.ts）
  if (incoming.reason !== "expired") {
    const keep = catchUpDevices(channel, recipients).map((k): MissedTarget => ({ ...k, payload }));
    await retryMissed(options, await tombstoneMissed(env, channel.id, messageId, sentAt, keep));
  }
  // 这件事开着实时活动的话，立即收起
  const live = await liveOnRetract(env, channel, recipients, messageId, sentAt, liveRequested(incoming));
  return { results, delivered, messageId, warnings, retracted: true, ...(live ? { live } : {}) };
}

/**
 * 有人认领之后，告诉群里每个人。
 *
 * 用原消息的 id 作 collapse-id：通知中心里那条带「我来处理」按钮的原通知会被
 * 原地替换成「张三 正在处理」—— 按钮随之消失，别人不会再重复接手。
 * 级别是 passive：认领是状态更新，不是新告警，不该再吵一遍。
 *
 * 正文固定是「一条消息」，不带原消息的标题：原先用的是 App 传上来的标题，而加密消息的标题
 * 在 App 里已经解密 —— 等于把明文经服务端和 APNs 广播给全群。各台设备的通知扩展按 id
 * 在本机历史里找回原标题，自己换上去。
 *
 * 个人通道只有自己一个人，能认领的只有重复提醒（「知道了，别再提醒」）。
 * 「张三 正在处理」是说给别人听的，这里换成对自己说的那句。
 */
export async function announceAck(
  env: Env,
  channel: Channel,
  recipients: Account[],
  messageId: string,
  who: string,
): Promise<{ delivered: number; devices: number }> {
  if (env.SECURITY) {
    channel = await authorizeChannelInteraction(env, channel, env.SECURITY_CONTEXT?.actorId ?? channel.ownerId);
    recipients = await eligibleRecipients(env, channel, recipients);
    await env.SECURITY.audit({ action: "group.ack", outcome: "started", accountId: env.SECURITY_CONTEXT?.actorId ?? channel.ownerId, channelId: channel.id }, env.SECURITY_CONTEXT);
  }
  const personal = channel.memberIds.length === 0;
  const params: PushParams = {
    title: personal ? "已确认，不再提醒" : `${who} 正在处理`,
    body: "一条消息",
    level: "passive",
    id: messageId,
    // 服务端写的文字带上本地化的键，英文界面的 App 显示英文（见 localize）
    loc: { title: personal ? ["已确认，不再提醒"] : ["%@ 正在处理", who], body: ["一条消息"] },
  };
  const payload = buildPayload(
    params,
    env.APNS_CATEGORY || "pigeonNotification",
    originOf(channel),
  );
  // NSE 看到这个字段，就去历史里把原消息标成「已认领」，而不是另存一条
  payload.ack_by = who;
  // 认领是一件新发生的事，用它自己的时刻
  payload.sent_at = Date.now();

  const { results, delivered, deadByAccount } = await fanOut(
    env, targetsOf(recipients), payload, await pushHeaders(channel.id, params),
  );
  // 认领不计入通道的推送统计，但顺手清理死 token
  await recordPushOutcome(env, channel.id, deadByAccount, false);
  // 开着实时活动的，换成「某某 正在处理」（见 live.ts）
  await liveOnAck(env, channel, recipients, messageId, who);
  return { delivered, devices: results.length };
}

// ── 限流 ────────────────────────────────────────────────────────────

/** 普通通道每分钟照常推几条，与 wrangler.toml 里 RL_PUSH 的 limit 一致。只用来说给人听；各通道实际的数见 pushLimits */
export const PUSH_RATE_PER_MINUTE = NORMAL_TIER.ring;
/**
 * 普通通道每分钟最多收几条：超过 PUSH_RATE_PER_MINUTE 之后的静默送达，到这个数才拒收。
 * wrangler.toml 里 RL_PUSH_HARD 的 limit 是两者之差（只在超过软上限之后才数）
 */
export const PUSH_HARD_PER_MINUTE = NORMAL_TIER.max;

/**
 * 这个通道每分钟的额度（见 ratelimit.ts 的两档）。burst：真按高频那一档算。
 * 提示文字、RateLimit-Policy 头、给创建者的提醒都从这里取数 —— 原先写死 60、300，开了高频的通道说的数就不对了
 */
export interface PushLimits extends PushTier {
  burst: boolean;
  /**
   * 打开「高频通道」后会是哪一档：个人通道、还没开、部署里也有高频的绑定才有，否则 null。
   * 被限流时回给发送方的话、给创建者的提醒据此指一下这个开关 —— 短信转发这类正常的高峰，
   * 不该只被告知「多半是脚本在循环重发」，开关又藏在通道设置里没人找得到
   */
  upgrade: PushTier | null;
}

/**
 * 按通道算额度。高频（policy.burst）只对个人通道算数：有人加入、变成群组之后照普通通道算 ——
 * 群里每条推送都响在每个成员的手机上。部署里没有高频的绑定（旧的 wrangler.toml、自建）也照普通通道算，
 * 说出去的数和实际拦的一致。没有硬上限的绑定时 max 就是 ring：超过就拒收（见 countPush）
 */
export function pushLimits(
  env: Pick<Env, "RL_PUSH_HARD" | "RL_PUSH_BURST" | "RL_PUSH_BURST_HARD">,
  channel: Channel,
): PushLimits {
  const personal = !isGroupChannel(channel);
  const burstTier = env.RL_PUSH_BURST
    ? { ring: BURST_TIER.ring, max: env.RL_PUSH_BURST_HARD ? BURST_TIER.max : BURST_TIER.ring }
    : null;
  if (channel.policy?.burst === true && personal && burstTier) return { ...burstTier, burst: true, upgrade: null };
  return {
    ring: NORMAL_TIER.ring,
    max: env.RL_PUSH_HARD ? NORMAL_TIER.max : NORMAL_TIER.ring,
    burst: false,
    upgrade: personal ? burstTier : null,
  };
}

/**
 * 推送回应头里报给发送方的额度（RateLimit-Policy，见 ratelimit.ts withRateLimit）。
 * 部署里根本没有 RL_PUSH（本地、没配限流的自建）时谁也不拦，就不报 —— 报了反而让脚本白白放慢
 */
export function advertisedLimits(env: Pick<Env, "RL_PUSH">, limits: PushLimits): PushLimits | undefined {
  return env.RL_PUSH ? limits : undefined;
}

/** 被限流的是还能打开高频的个人通道：顺带指一下开关（数是打开后的那一档） */
function upgradeHint(up: PushTier | null | undefined, which: "ring" | "max"): string {
  if (!up) return "";
  return which === "ring"
    ? `。要是短信转发这类正常的高峰，可以在 App 里这个通道的设置中打开「高频通道」：每分钟约 ${up.ring} 条照常响`
    : `；要是短信转发这类正常的高峰，可以在 App 里这个通道的设置中打开「高频通道」：每分钟最多约 ${up.max} 条`;
}

/** 超过软上限、静默送达的那条推送回给发送方的话。数是这个通道照常响的额度 */
export function throttledQuiet(limits: Pick<PushTier, "ring"> & Partial<Pick<PushLimits, "upgrade">>): string {
  return `这一分钟推得太多（超过约 ${limits.ring} 条）：这条静默送达，不响铃、不亮屏，照样进通知中心和历史${upgradeHint(limits.upgrade, "ring")}`;
}
/** 普通通道的那一句 */
export const THROTTLED_QUIET = throttledQuiet(NORMAL_TIER);
/**
 * 通道被限流过的标记：有它就不再提醒创建者。一小时后自动过期。
 * 静默送达（soft）和拒收（hard）各记各的：失控的脚本总是先过软上限，共用一个标记的话，
 * 创建者只收到「多出来的静默送达了」，之后被拒收、真丢了的那些一小时里都没人告诉他
 */
const THROTTLE_NOTICE = "rlnote:";
const THROTTLE_NOTICE_TTL_SECONDS = 3600;
/** 限流提醒的文字。正文的键里第一个 %@ 是通道名、第二个是每分钟条数（见 PushParams.loc） */
const THROTTLE_HARD_TITLE = "推送太频繁，已暂时拒收";
const THROTTLE_HARD_BODY = "「%@」一分钟内收到超过 %@ 条推送，多出来的被拒收了。检查一下发送脚本是不是在循环重发。这个提醒一小时内不再重复";
const THROTTLE_SOFT_TITLE = "推送太频繁，多出来的静默送达";
const THROTTLE_SOFT_BODY = "「%@」一分钟内收到超过 %@ 条推送，多出来的静默送达了（不响铃，照样在历史里）。检查一下发送脚本是不是在循环重发。这个提醒一小时内不再重复";
/**
 * 还能打开高频的个人通道（见 PushLimits.upgrade）用这两句：先指一下开关，再说查脚本。
 * 新的键，旧版 App 的目录里没有 —— iOS 找不到键时拿键本身当格式串，显示的就是这句中文
 */
const THROTTLE_HARD_BODY_UPGRADE = "「%@」一分钟内收到超过 %@ 条推送，多出来的被拒收了。如果是短信转发这类正常的高峰，可以在这个通道的设置里打开「高频通道」；不然检查一下发送脚本是不是在循环重发。这个提醒一小时内不再重复";
const THROTTLE_SOFT_BODY_UPGRADE = "「%@」一分钟内收到超过 %@ 条推送，多出来的静默送达了（不响铃，照样在历史里）。如果是短信转发这类正常的高峰，可以在这个通道的设置里打开「高频通道」；不然检查一下发送脚本是不是在循环重发。这个提醒一小时内不再重复";

/** 超过硬上限、拒收（429）时回给发送方的话。数是这个通道每分钟最多收的条数（见 pushLimits） */
export function throttledMessage(channel: Pick<Channel, "name">, limits: Pick<PushTier, "max"> & Partial<Pick<PushLimits, "upgrade">>): string {
  return `推送太频繁：「${channel.name}」每分钟最多约 ${limits.max} 条，请一分钟后再试。多半是发送脚本在循环重发${upgradeHint(limits.upgrade, "max")}`;
}

export const KEY_MISS_MESSAGE = "查询不存在的 key 太频繁，请一分钟后再试。先检查推送地址有没有抄错";

/**
 * 按通道限流，放行返回 true。
 *
 * 一个死循环的脚本能把群里每个人的手机刷爆，还会让 Apple 对这些设备限流 —— 真正的告警反而送不到。
 * 按通道 id 计、不按 key：换了 key，额度不该跟着清零。超了回 429，顺手告诉创建者一声（每小时最多一次），
 * 不然发送方的日志没人看，创建者只觉得「这个通道怎么不响了」。
 */
export async function allowPush(env: Env, channel: Channel, recipients: Account[]): Promise<boolean> {
  return (await pushGate(env, channel, recipients)) !== "hard";
}

/**
 * 这一条按通道的额度怎么处理（数见 pushLimits：普通通道 60 / 300，高频通道 300 / 1200）：
 * - ok    照常推
 * - soft  这一分钟已经超过照常响的条数：照样送到，但静默（不响、不亮屏，进通知中心和历史），见 DeliverOptions.throttled
 * - hard  超过最多收的条数：拒收，回 429
 *
 * 原先第 61 条起一律 429：告警风暴、短信转发一下子涌来几十条时，后面的消息就丢了。
 * 现在多出来的照样留痕、只是不吵；真正失控的循环脚本才拒收。
 * 没配硬上限的绑定（旧的 wrangler.toml、自建）照旧：超过软上限就拒收 —— 不能因为少一个绑定就变成不设上限。
 * 两种情况都会告诉创建者一声（每小时最多一次，见 noticeThrottled）
 */
export type PushGate = "ok" | "soft" | "hard";

export async function pushGate(env: Env, channel: Channel, recipients: Account[]): Promise<PushGate> {
  const gate = await countPush(env, channel);
  if (gate !== "ok") await noticeThrottled(env, channel, recipients, Date.now(), gate);
  return gate;
}

/**
 * 只数额度、不提醒创建者：一次请求里推好几条的（Alertmanager 一组告警）从第二条起用它，提醒入口已经给过了。
 * 高频通道数在另两个绑定上（RL_PUSH_BURST、RL_PUSH_BURST_HARD），键一样是 push:{通道 id}
 */
export async function countPush(
  env: Pick<Env, "RL_PUSH" | "RL_PUSH_HARD" | "RL_PUSH_BURST" | "RL_PUSH_BURST_HARD">,
  channel: Channel,
): Promise<PushGate> {
  const burst = pushLimits(env, channel).burst;
  const ring = burst ? env.RL_PUSH_BURST : env.RL_PUSH;
  const quiet = burst ? env.RL_PUSH_BURST_HARD : env.RL_PUSH_HARD;
  // 限流绑定的计数键，不是 KV 的键
  const counter = `push:${channel.id}`;
  if (await allow(ring, counter)) return "ok";
  if (quiet && (await allow(quiet, counter))) return "soft";
  return "hard";
}

/**
 * 告诉创建者他的通道被限流了。每种（静默送达、拒收）一小时最多一次：先记标记再推，记不下标记就不推 ——
 * 宁可少提醒一次，也不能每一条被拒的推送都去吵他。返回推没推。
 *
 * 只推给创建者：群成员管不了发送脚本。创建者给这个通道开了免打扰、或者正在免打扰时段，就静默送达。
 */
export async function noticeThrottled(
  env: Env,
  channel: Channel,
  recipients: Account[],
  now = Date.now(),
  kind: "soft" | "hard" = "hard",
): Promise<boolean> {
  const owner = recipients.find((account) => account.id === channel.ownerId);
  if (!owner || owner.devices.length === 0) return false;
  if (env.SECURITY && !await env.SECURITY.assertPublishing(owner.id)) return false;
  const marker = THROTTLE_NOTICE + (kind === "soft" ? "soft:" : "") + channel.id;
  try {
    if ((await env.PIGEON_KV.get(marker)) !== null) return false;
    await env.PIGEON_KV.put(marker, String(now), { expirationTtl: THROTTLE_NOTICE_TTL_SECONDS });
  } catch {
    return false;
  }

  // 按这个通道的额度说：静默送达是超过照常响的条数，拒收是超过最多收的条数（没配硬上限的两者相同，见 pushLimits）
  const limits = pushLimits(env, channel);
  const limit = kind === "hard" ? limits.max : limits.ring;
  // 还能打开高频的个人通道：提醒里指一下开关（见 PushLimits.upgrade）
  const bodyKey = kind === "soft"
    ? (limits.upgrade ? THROTTLE_SOFT_BODY_UPGRADE : THROTTLE_SOFT_BODY)
    : (limits.upgrade ? THROTTLE_HARD_BODY_UPGRADE : THROTTLE_HARD_BODY);
  const title = kind === "soft" ? THROTTLE_SOFT_TITLE : THROTTLE_HARD_TITLE;
  const args = [channel.name, String(limit)];
  let next = 0;
  const params: PushParams = {
    title,
    // 键里的两个 %@ 依次换成通道名和条数，和 loc-args 一致。一次扫完原串：通道名里带 %@ 或 $& 也不会串位
    body: bodyKey.replace(/%@/g, () => args[next++] ?? ""),
    id: newId(),
    loc: { title: [title], body: [bodyKey, ...args] },
  };
  const quiet =
    isMuted(owner, channel.id, now) ||
    Boolean(channel.policy?.quietHours && isQuietNow(channel.policy.quietHours, new Date(now)));
  const payload = buildPayload(
    quiet ? applyQuietHours(params) : params,
    env.APNS_CATEGORY || "pigeonNotification",
    originOf(channel),
  );
  payload.sent_at = now;
  const { deadByAccount } = await fanOut(env, targetsOf([owner]), payload, await pushHeaders(channel.id, params));
  // 不计入推送统计，但顺手清理死 token
  await recordPushOutcome(env, channel.id, deadByAccount, false);
  return true;
}

/**
 * 查了一个不存在的 key：按来源 IP 计数（nokey:{ip}），放行返回 true。
 * 只在查不到时才计 —— 正常的推送从不受它影响，挡的是拿一堆编出来的 key 来回试的。
 * 本地开发没有来源 IP，不限。
 */
export async function allowKeyMiss(env: Env, request: Request): Promise<boolean> {
  const ip = request.headers.get("cf-connecting-ip");
  if (!ip) return true;
  return allow(env.RL_IP, `nokey:${ip}`);
}

// ── 批量推送的预算 ──────────────────────────────────────────────────

/**
 * 推给这些人一次，最多要用多少个子请求。Workers 一次调用最多 1000 个，KV 操作和对外的 fetch 都算。
 *
 * 每台设备：读一次失效墓碑、打一次 APNs，再加上失败时的一次重试（或者立一块失效墓碑）—— 按 3 个算。
 * 开着离线补收的设备再加 3 个（列一次、存一份、满了删一条，见 missed.ts）。
 * 固定开销：去重、推送统计、重复提醒的占位与记录、撤回和结束时清认领、到期撤回的查、列、记，按 DELIVERY_OVERHEAD 算。
 * 接收人账号的读取不在这里：那是查通道时花掉的，调用方自己算。
 *
 * 原先只按人数估：一个人两台设备、APNs 再抖一下，预算之内的一批照样超过 1000，推到一半中断
 */
export const DELIVERY_OVERHEAD = 14;
export const SUBREQUESTS_PER_DEVICE = 3;

export function deliveryCost(recipients: Pick<Account, "devices">[]): number {
  const devices = recipients.reduce((sum, account) => sum + account.devices.length, 0);
  // 登记了实时活动的设备另算（开始、结束各要推一次、删一条令牌）；离线补收另算（只有个人通道）。没有的话都是 0
  // 替 iPhone 登记了 Apple Watch 的另算（见 wrist.ts）；没有是 0
  return DELIVERY_OVERHEAD + SUBREQUESTS_PER_DEVICE * devices + liveCost(recipients) + missedCost(recipients) + wristCost(recipients);
}

/**
 * POST /push 一批的子请求预算。每个 key 按「查通道 + 每人读一次账号 + 投递」估（见 deliveryCost），
 * 超了整个请求中途报错 —— 前面的人已经收到、后面的没收到，发送方一重试，前面的人又收一遍。
 * 所以超预算的一批在推之前就整批拒掉。离 1000 留出的余量给入口自己：限流、查不到的 key、违禁词表
 */
export const BATCH_BUDGET = 900;

/** 查一个通道（key 指针、通道记录、停用标记、推送统计）的读取 */
const RESOLVE_COST = 4;

/**
 * 一个 key 在一批里最多要用多少个子请求：查通道、每人读一次账号、投递（见 deliveryCost）。
 * 实时活动那一路只有带 id 的推送才走（开、结束、撤回时结束都按 id 找，见 live.ts liveAfterDelivery、push.ts deliver 的 hadId）：
 * 给了这次的参数、又没有 id 的，不算它。不给参数的按最坏的算
 */
export function batchCost(
  channel: Pick<Channel, "memberIds">,
  recipients: Pick<Account, "devices">[],
  params?: Pick<PushParams, "id">,
): number {
  const noLive = params && !params.id ? liveCost(recipients) : 0;
  return RESOLVE_COST + 1 + channel.memberIds.length + deliveryCost(recipients) - noLive;
}

/**
 * 一个个人通道的 key 在一批里最多要多少（见 batchCost）：一个人一台设备，离线补收、实时活动都开着（新版 App 默认都开），
 * 推的又是带 id 的消息 —— 19 + 设备 3 + 补收 3 + 实时活动 7 = 32。按它定数量上限（900 / 32 = 28），这样：
 * 每人一台设备的 28 个 key 怎么推都放得下；每人两台、开着补收（31）的，不带 id 的推送也放得下。
 * 实际开销仍按每个 key 的真实情况逐个算（见 index.ts resolveBatch），放不下时说清楚放得下前几个
 */
export const PERSONAL_KEY_COST = 32;

/** 数量上限的保底：原先固定一次 20 个，按预算算出来的不会比它少 */
export const MIN_BATCH_KEYS = 20;

/**
 * POST /push 一次最多带几个 key（去重之后数）：按子请求预算算，28 个个人通道。
 * 群组的 key 按人数和设备数算真实开销，大群占得多，一批放不下时整批拒掉（见 OVER_BUDGET_MESSAGE）。
 * 想推给一群人，用群组地址：一个地址推到全组，不受这个上限
 */
export const MAX_BATCH_KEYS = Math.max(MIN_BATCH_KEYS, Math.floor(BATCH_BUDGET / PERSONAL_KEY_COST));

export const OVER_BUDGET_MESSAGE =
  `这一批牵涉的人和设备太多，一次推不完（估算的存储读写和推送请求超过 ${BATCH_BUDGET} 个）：请分几批发送。群组的 key 按人数和设备数算，大群占得多`;

/** 超预算时的说明，带上照这一批的样子一次放得下前几个 */
export function overBudgetMessage(fit: number): string {
  return fit > 0 ? `${OVER_BUDGET_MESSAGE}；照这一批的样子，一次放得下前 ${fit} 个` : OVER_BUDGET_MESSAGE;
}

// ── 来源：通知上的「来自」 ──────────────────────────────────────────

/** 来源名最多这么长：和发送令牌的名字一样（tokens.ts TOKEN_NAME_MAX），App 也按这个长度显示 */
const SOURCE_MAX_CHARS = 20;

/**
 * 适配器、群机器人格式这类入口推来的：通知上写「来自：Uptime Kuma」（payload 的 from，App 显示在副标题和卡片上）。
 * 用发送令牌推的以令牌名为准 —— 令牌名是通道创建者自己起的，比服务名更具体。
 * 来源名由服务端按入口定（适配器的 source），或者取请求里写明的发送方名字（群机器人格式的 username）：
 * 去掉控制字符、截到 20 个字，同令牌名的规矩
 */
export function withSource<T extends { from?: string }>(options: T, source?: string): T {
  if (options.from) return options;
  const name = source?.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  return name ? { ...options, from: Array.from(name).slice(0, SOURCE_MAX_CHARS).join("").trim() } : options;
}

// ── 重复提醒 ────────────────────────────────────────────────────────

const REPEAT = "repeat:";
/** 提醒间隔的下限：cron 5 分钟一轮，比这更密做不到 */
export const REPEAT_MIN_MINUTES = 5;
/** 上限：再稀就出了一小时的提醒窗口，一次也响不了 */
export const REPEAT_MAX_MINUTES = 60;
/** 从原消息算起最多提醒这么久。一小时没人理，再响下去只会让人把这个通道静音 */
export const REPEAT_WINDOW_MS = 60 * 60_000;
/** KV 自动过期比截止时刻多留一会儿：cron 在截止之后的一轮内处理掉它，处理不到的由 KV 兜底删掉 */
const REPEAT_TTL_MARGIN_SECONDS = 10 * 60;

/**
 * 同时在响的重复提醒：每个通道最多 10 条，通道创建者名下所有通道加起来最多 30 条。
 *
 * cron 每轮逐条补发，每条要五六次存储读写，而一次 cron 调用全站共用 1000 次的额度 ——
 * 原先不设上限，一个人用一个 key 推两百条不同 id、带 repeat 的消息，就能让全站的提醒和监控整轮停摆。
 * 值班场景同时没人处理的告警超过十条，再多响几条也不会有人多看一眼。
 * 满额之后的推送照常送达，只是不再重复，响应里说明。
 */
export const MAX_REPEATS_PER_CHANNEL = 10;
export const MAX_REPEATS_PER_ACCOUNT = 30;

/**
 * 每条在响的提醒一个占位：`rptslot:{创建者 id}:{通道 id}:{消息 id}`，值为空，截止时刻放在 metadata 里。
 * 数一个人名下有几条，list 一下这个人的前缀就够了，不用读通道记录、也不用挨个读提醒记录。
 *
 * 不用一个计数器：KV 同一个键每秒最多写一次，一次告警风暴里同一个人的几条提醒几乎同时排上，
 * 计数器写不进去，要么漏数、要么只能把提醒丢掉；每条一个键就没有这个问题，过期了也不会漏减。
 * 只有 id，不含任何推送内容。
 */
const REPEAT_SLOT = "rptslot:";

export type RepeatLimit = "channel" | "account";

export const REPEAT_LIMIT_MESSAGES: Record<RepeatLimit, string> = {
  channel: `重复提醒没排上：这个通道同时最多 ${MAX_REPEATS_PER_CHANNEL} 条消息在重复提醒。这条照常送达，只是不再重复；先认领几条，或者推 status=resolved 结束它们`,
  account: `重复提醒没排上：这个通道的创建者名下，同时最多 ${MAX_REPEATS_PER_ACCOUNT} 条消息在重复提醒。这条照常送达，只是不再重复；先认领几条，或者推 status=resolved 结束它们`,
};

interface SlotMeta {
  /** 这条提醒的截止时刻（毫秒）。过了就不算数，不等 KV 真正删掉 */
  until: number;
}

function slotPrefix(ownerId: string, channelId?: string): string {
  return `${REPEAT_SLOT}${ownerId}:${channelId ? `${channelId}:` : ""}`;
}

function slotKey(ownerId: string, channelId: string, messageId: string): string {
  return `${slotPrefix(ownerId, channelId)}${messageId}`;
}

/**
 * 这条消息要排提醒的话，会不会超额；不超返回 null。
 * 同一个 id 再推一版是覆盖原来那条，不多占一个。查不了（KV 出错）就放行：少挡一次，好过把正经的提醒丢掉
 */
export async function repeatLimitReached(
  env: Env,
  channel: Pick<Channel, "id" | "ownerId">,
  messageId: string,
  now = Date.now(),
): Promise<RepeatLimit | null> {
  let keys: { name: string; metadata?: unknown }[];
  try {
    // 名下超过一页（1000 条）早就远超上限了，不必翻页
    keys = (await env.PIGEON_KV.list<SlotMeta>({ prefix: slotPrefix(channel.ownerId) })).keys;
  } catch {
    return null;
  }
  const self = slotKey(channel.ownerId, channel.id, messageId);
  const live = keys.filter((key) => {
    if (key.name === self) return false;
    const until = (key.metadata as SlotMeta | undefined)?.until;
    // 没有截止时刻的按在响算，由 KV 的过期兜底
    return typeof until !== "number" || until > now;
  });
  const inChannel = slotPrefix(channel.ownerId, channel.id);
  if (live.filter((key) => key.name.startsWith(inChannel)).length >= MAX_REPEATS_PER_CHANNEL) return "channel";
  if (live.length >= MAX_REPEATS_PER_ACCOUNT) return "account";
  return null;
}

/**
 * 补发完这一次，提醒还算不算数。补发要等 APNs（超时加重试最坏二十多秒），这期间同一个 id 可能推来了
 * resolved / delete（cancelRepeat 删掉记录和占位），或者推来了新的一版（scheduleRepeat 重排，占位的截止时刻跟着变）。
 * 原先照旧写回：撤掉的提醒复活，下一轮拿旧的「进行中」把手机上的「已恢复」原地换回去，一直响到截止。
 *
 * 看占位不看记录本身：记录这一轮刚读过，边缘缓存里还是旧的；占位这一轮没读过，读到的是新的。
 * 占位到截止时刻自己过期，快到截止时读不到不算撤销。旧记录没记创建者、没有占位，只能照旧写回；查不了也照旧
 */
async function stillScheduled(env: Env, record: RepeatRecord): Promise<boolean> {
  if (!record.ownerId) return true;
  try {
    const slot = await env.PIGEON_KV.getWithMetadata<SlotMeta>(slotKey(record.ownerId, record.channelId, record.messageId));
    if (slot.value === null) return Date.now() >= record.until - 60_000;
    return slot.metadata?.until === record.until;
  } catch {
    return true;
  }
}

/** 提醒结束，腾出占位。旧记录没记创建者，也就没有占位。出错不抛：占位最晚到截止时刻自己失效 */
async function releaseSlot(env: Env, record: Pick<RepeatRecord, "ownerId" | "channelId" | "messageId">): Promise<void> {
  if (!record.ownerId) return;
  try {
    await env.PIGEON_KV.delete(slotKey(record.ownerId, record.channelId, record.messageId));
  } catch {
    // 腾不掉就等它过期
  }
}

/**
 * repeat 参数 → 间隔分钟数，0 表示不重复。
 * "1" / "true" / "yes" 是「要重复」的开关写法，按最密的 5 分钟；数字取整后夹到 [5, 60]；
 * 缺省、0、乱写一律当没要求 —— 猜错成「要重复」的代价是一小时里被吵十几次。
 */
export function repeatMinutes(raw?: string): number {
  const value = (raw ?? "").trim().toLowerCase();
  if (value === "1" || value === "true" || value === "yes") return REPEAT_MIN_MINUTES;
  const minutes = Math.floor(Number(value));
  if (!Number.isFinite(minutes) || minutes <= 0) return 0;
  return Math.min(REPEAT_MAX_MINUTES, Math.max(REPEAT_MIN_MINUTES, minutes));
}

/**
 * 这条消息要不要重复提醒、隔几分钟；0 = 不要。
 *
 * 看的是发送方给的级别，不是免打扰降级之后的：半夜被降成静默的告警，天亮之后的那几次
 * 提醒就该照常响。passive 本来就是「别打扰」，删除和已恢复也没有什么可提醒的。
 */
export function repeatEvery(params: PushParams): number {
  if (params.delete === "1" || params.status === "resolved") return 0;
  if (interruptionLevel(params.level) === "passive") return 0;
  return repeatMinutes(params.repeat);
}

function repeatKey(channelId: string, messageId: string): string {
  return `${REPEAT}${channelId}:${messageId}`;
}

/**
 * 重复提醒记录的 metadata：下一次该响的时刻。cron 列键时就挑得出哪些到点了、先补最早到点的，
 * 没到点的一条也不读。这一版之前写下的记录没有它，读一次才知道 —— 下次写回时补上
 */
interface RepeatMeta {
  nextAt: number;
}

async function putRepeat(env: Env, record: RepeatRecord, now: number): Promise<void> {
  // KV 的 expirationTtl 最短 60 秒
  const ttl = Math.max(60, Math.ceil((record.until - now) / 1000) + REPEAT_TTL_MARGIN_SECONDS);
  const metadata: RepeatMeta = { nextAt: record.nextAt };
  await env.PIGEON_KV.put(repeatKey(record.channelId, record.messageId), JSON.stringify(record), {
    expirationTtl: ttl,
    metadata,
  });
}

/**
 * 原消息送到之后排上第一次补发。同一个 id 已经排过的整条覆盖：发送方又推了一遍同一件事，
 * 提醒从这一刻重新算，用的也是最新的内容。
 * 写失败不抛 —— 消息已经送到了，少了提醒也好过让发送方以为推送失败。
 */
async function scheduleRepeat(
  env: Env,
  channel: Channel,
  params: PushParams & { id: string },
  every: number,
  original: { sentAt: number; truncated: boolean; from?: string; expiresAt?: number },
  plan?: DeliverOptions["reminderPlan"],
  now = Date.now(),
): Promise<DeliveryReport["repeat"]> {
  // 带了 ttl 的：到期之后不再提醒
  const window = plan?.until ?? now + REPEAT_WINDOW_MS;
  const record: RepeatRecord = {
    channelId: channel.id,
    messageId: params.id,
    params,
    every,
    nextAt: plan?.firstAt ?? now + every * 60_000,
    until: original.expiresAt !== undefined ? Math.min(window, original.expiresAt) : window,
    count: 1,
    sentAt: original.sentAt,
    ...(original.truncated ? { truncated: true } : {}),
    ownerId: channel.ownerId,
    ...(env.SECURITY ? { originScope: isGroupChannel(channel) ? "group" as const : "personal" as const } : {}),
    ...(original.from ? { from: original.from } : {}),
  };
  try {
    await putRepeat(env, record, now);
  } catch {
    return undefined;
  }
  // 占位写不进去不影响提醒本身：少数一条，好过丢掉一条已经排上的提醒
  try {
    const meta: SlotMeta = { until: record.until };
    await env.PIGEON_KV.put(slotKey(channel.ownerId, channel.id, params.id), "", {
      expirationTtl: Math.max(60, Math.ceil((record.until - now) / 1000)),
      metadata: meta,
    });
  } catch {
    // 见上
  }
  return { every, until: record.until, id: record.messageId };
}

/**
 * 撤掉一条消息的重复提醒，返回撤没撤到。
 *
 * 先读后删：绝大多数带 id 的推送根本没排过提醒，而 KV 的删除按写入计费、额度比读少得多。
 * 出错不抛 —— 撤不掉不能连累推送或认领本身；cron 每次补发前还会查认领记录，
 * 最坏也只是响到一小时的截止为止。
 */
export async function cancelRepeat(env: Env, channelId: string, messageId: string): Promise<boolean> {
  const key = repeatKey(channelId, messageId);
  try {
    const record = await env.PIGEON_KV.get<RepeatRecord>(key, "json");
    if (record === null) return false;
    await env.PIGEON_KV.delete(key);
    await releaseSlot(env, { ownerId: record.ownerId, channelId, messageId });
    return true;
  } catch {
    return false;
  }
}

/**
 * 一轮补发用到这么多子请求（KV 操作加上 APNs 请求）就不再开始新的一条。
 * Workers 一次调用最多 1000 个：原先不数，排到一百多条之后每次 KV 操作都抛错、被逐条吞掉，
 * 键名排在后面的通道每一轮都补发不出来，巡检记录却照样写着 ok
 */
export const REMINDER_SOFT_LIMIT = 700;
/**
 * 补发一条之前按人和设备估一遍开销（见 deliveryCost），加上已经用掉的超过这个数，就这一轮到此为止，
 * 剩下的顺延到下一轮。留出的一截给收尾：记下这一轮、必要时通知运营者
 */
export const REMINDER_LIMIT = 900;

/** 一轮补发做了什么。也原样记进 sweep:reminders（见 watch.ts sweepReminders） */
export interface ReminderReport {
  /** 补发出去的 */
  sent: number;
  /** APNs 这一轮没接、留到下一轮再响的 */
  retrying: number;
  /** 认领了、停用了、通道没了、过了截止，撤掉的 */
  stopped: number;
  /** 到点了、但这一轮额度用完没轮上，顺延到下一轮的 */
  deferred: number;
  /** 处理时抛了异常的（日志里有） */
  errors: number;
  /** ttl 到期、推了到期撤回的（见 runExpiries） */
  expired: number;
  /** 到期了、但这一轮额度用完没轮上的到期撤回 */
  expiryDeferred: number;
  kvOps: number;
  fetches: number;
}

/**
 * cron 每轮：把到点的重复提醒补发一次，直到有人认领、消息恢复或过了截止时刻。
 *
 * 补发沿用原消息的 id —— apns-collapse-id 由它算出来，新的一次原地替换上一次，通知中心里
 * 始终只有一条；payload 带上 reminder（第几次），App 据此显示「第 N 次提醒」。
 *
 * 先列键，按 metadata 挑出到点的、最早到点的排前面（没有 metadata 的旧记录读一次才知道，排最前）；
 * 数着子请求，额度快用完就停，剩下的顺延 —— 下一轮它们到点最早，排在最前面，不会总是同一批补不上。
 * 每条独立 try/catch，一条出错不影响其它；补发成功之后才推进计数，中途失败下轮重来。
 */
export async function runReminders(raw: Env, now: number = Date.now()): Promise<ReminderReport> {
  const meter = meteredEnv(raw);
  const env = meter.env;
  // 推 Apple Watch 的那一份在后台做（作后备的 20 秒后才推，见 wrist.ts），用的子请求这时还没数进 meter：
  // 先记在账上，免得这一轮把额度先花光、手表那一份到时候超额推不出去（偏保守：做完之后 meter 又数一遍）
  let wristReserved = 0;
  const used = (): number => meter.used() + wristReserved;
  const report: ReminderReport = { sent: 0, retrying: 0, stopped: 0, deferred: 0, errors: 0, expired: 0, expiryDeferred: 0, kvOps: 0, fetches: 0 };
  const due = (await listEntries<RepeatMeta>(env, REPEAT))
    .filter((entry) => !(typeof entry.metadata?.nextAt === "number" && now < entry.metadata.nextAt))
    .map((entry) => ({ name: entry.name, at: entry.metadata?.nextAt ?? 0 }))
    .sort((a, b) => a.at - b.at);

  for (let i = 0; i < due.length; i++) {
    const { name } = due[i] as { name: string };
    if (used() >= REMINDER_SOFT_LIMIT) {
      report.deferred += due.length - i;
      break;
    }
    try {
      const record = await env.PIGEON_KV.get<RepeatRecord>(name, "json");
      if (!record || now < record.nextAt) continue;

      // 截止看的是「这一次本该在什么时候响」，不是 cron 实际跑到的时刻：间隔 60 分钟的提醒
      // 本该正好在截止那一刻响，而 cron 总要晚到几分钟 —— 按实际时刻比，它一次也响不了
      const expired = record.nextAt > record.until;
      const channel = expired ? null : await getChannel(env, record.channelId);
      if (!channel || channel.suspended || (await isAcked(env, record.channelId, record.messageId))) {
        await env.PIGEON_KV.delete(name);
        // 过了截止的占位已经不算数，省一次删除；认领、停用、删通道停下的要腾出来，不然白占到截止
        if (!expired) await releaseSlot(env, record);
        report.stopped += 1;
        continue;
      }

      // 读这群人的账号、再推一遍，这一轮还够不够。第一条例外：单独一条就超过上限的（人多、设备多），
      // 永远等不到够的那一轮 —— 让它在一轮开头推，推得出去多少算多少
      const first = report.sent === 0;
      if (!first && used() + 1 + channel.memberIds.length > REMINDER_LIMIT) {
        report.deferred += due.length - i;
        break;
      }
      const recipients = await recipientsOf(env, channel);
      // 收尾三次：查占位、写回（或删掉）、腾占位
      if (!first && used() + deliveryCost(recipients) + 3 > REMINDER_LIMIT) {
        report.deferred += due.length - i;
        break;
      }
      wristReserved += wristCost(recipients);

      const count = record.count + 1;
      const delivery = await deliver(env, channel, recipients, record.params, {
        reminder: count,
        // 补发是同一件事再响一次，发出时刻沿用原消息的。旧记录没存，按截止时刻倒推回原消息那一刻
        sentAt: record.sentAt ?? record.until - REPEAT_WINDOW_MS,
        truncated: record.truncated,
        from: record.from,
        ...(env.SECURITY ? { credentialScope: record.originScope ?? "personal" } : {}),
      });
      if (env.SECURITY && delivery.rejection) {
        if (await stillScheduled(env, record)) { await env.PIGEON_KV.delete(name); await releaseSlot(env, record); }
        report.stopped += 1;
        continue;
      }
      // APNs 这一轮没接：不算响过，记录原样留着，下一轮还是这一次。过了截止就不再等，照常收尾
      const failed = failedTransiently(delivery);
      if (failed && now <= record.until) {
        report.retrying += 1;
        continue;
      }
      if (!failed) report.sent += 1;
      // 推的这几秒里被撤了（恢复、撤回）或者重排了（新的一版）：不再写回，也不发「响到头」的回调
      if (!(await stillScheduled(env, record))) continue;
      const next: RepeatRecord = { ...record, count, nextAt: now + record.every * 60_000 };
      // 下一次已经落在截止之后：现在就删，不必留着等下一轮来删
      if (next.nextAt > next.until) {
        await env.PIGEON_KV.delete(name);
        await releaseSlot(env, record);
        // 最后一次也响过了、还是没人认领：推送时带了 callback 的，告诉发送方（见 receipts.ts）
        await onRepeatExpired(env, record.channelId, record.messageId, count);
      } else {
        await putRepeat(env, next, now);
      }
    } catch (err) {
      // 单条提醒的任何异常都不该影响其它提醒。但要记下来：原先一声不吭地吞掉，额度用完之后整片失败也没人知道
      report.errors += 1;
      console.error("重复提醒补发出错", err);
    }
  }
  // 同一轮接着做到期撤回，用剩下的额度（见 runExpiries）
  await runExpiries(env, used, report, now);
  // 再接着做关掉离线补收、移除设备之后的第二遍删除（见 missed.ts deferMissedClear），额度不够就留到下一轮
  try {
    await runMissedClears(env, used, REMINDER_SOFT_LIMIT, now);
  } catch (err) {
    report.errors += 1;
    console.error("离线补收的第二遍删除出错", err);
  }
  report.kvOps = meter.ops();
  report.fetches = meter.fetches();
  return report;
}

// ── 到期撤回（ttl）──────────────────────────────────────────────────

/**
 * 带 ttl 的消息到期时，由服务端推一条到期撤回把锁屏、通知中心里的那条换掉（payload 带 reason=expired，
 * 新版 App 直接拿掉它、从历史里删掉，收藏的、稍后处理的留着）。验证码这类东西到点就消失，不必等人打开 App。
 *
 * 只推给当初真收到了这条、并且登记时报了认得到期撤回的设备（Device.supports 里有 expiry），到点还得仍是这个通道的接收者：
 * - 旧版 App（1.1 (155) 及更早）不认 ttl，也认不得 reason=expired —— 推给它会被当成发送方撤回，显示「此消息已撤回」，
 *   连收藏的、稍后处理的一起从历史里删掉、提醒也取消。所以一条都不给它推：在它那里 ttl 不起作用，这条照常留着
 * - 之后才加入的成员没收到过原消息，退出、被移出的成员不再是接收者，都不推
 *
 * 每条一个键 `expire:{通道 id}:{消息 id}`，到期时刻、发出时刻在 metadata 里；值是收到了的那几台设备的摘要（见 expiryDeviceRef），
 * 不存任何内容。一台认得它的设备都没送到就不排。cron 5 分钟一轮，比这更短的 ttl 赶不上，只靠手机按 payload 里的 expires 自己清理。
 */
const EXPIRE = "expire:";
/** 到期撤回最短的 ttl（秒）：cron 5 分钟一轮 */
export const EXPIRY_MIN_SECONDS = 300;
/** 每个通道同时等着到期撤回的消息最多这么多条：cron 每条要推一遍，不能让一个通道占满全站的额度 */
export const MAX_EXPIRIES_PER_CHANNEL = 100;
/** KV 自动过期比到期时刻多留一天：cron 出了问题，也有一天的时间补上 */
const EXPIRY_TTL_MARGIN_SECONDS = 86_400;
/** 到期之后 APNs 一直不接，最多再试这么久就放弃 */
const EXPIRY_RETRY_MS = 60 * 60_000;

export const EXPIRY_FULL = `到期撤回没排上：这个通道同时最多 ${MAX_EXPIRIES_PER_CHANNEL} 条消息在等到期。新版 App 照样会按 ttl 自己删掉这条`;

interface ExpiryMeta {
  /** 到期时刻（毫秒） */
  at: number;
  /** 这一版的发出时刻（毫秒）：cron 推之前再读一遍，对不上就是已经换成新的一版了 */
  sentAt: number;
  channelId: string;
  messageId: string;
  /** 大陆部署：推的时候按哪种凭据范围（见 DeliverOptions.credentialScope） */
  scope?: "personal" | "group";
}

function expiryKey(channelId: string, messageId: string): string {
  return `${EXPIRE}${channelId}:${messageId}`;
}

/**
 * 这台设备认得到期撤回（登记时报了 expiry，见 routes/account.ts DEVICE_FEATURES）。
 * 报了它的是 1.1 (155) 之后的新版 App，也就带着全部 32 个内置铃声（soundForDevice 靠它分）
 */
export function knowsExpiry(device: Pick<Device, "supports">): boolean {
  return device.supports?.includes("expiry") === true;
}

/** 到期记录里的设备只以推送令牌的摘要出现：16 个十六进制字符，一个群几十台设备也只有几百字节 */
async function expiryDeviceRef(token: string): Promise<string> {
  return (await sha256(`expire\n${token}`)).slice(0, 16);
}

/** 到期记录的值：收到了这条的设备摘要。读不出来（不该有）就当没有，一台都不推 */
function expiryDevicesOf(value: string | null): Set<string> {
  try {
    const parsed: unknown = JSON.parse(value ?? "");
    return new Set(Array.isArray(parsed) ? parsed.filter((ref): ref is string => typeof ref === "string") : []);
  } catch {
    return new Set();
  }
}

/** 到期撤回的接收者：每人只留认得它的设备，给了 only 的再只留其中的；一台不剩的人去掉 */
function expiryRecipients(recipients: Account[], only?: ReadonlySet<string>): Account[] {
  return recipients
    .map((account) => ({ ...account, devices: account.devices.filter((d) => knowsExpiry(d) && (!only || only.has(d.token))) }))
    .filter((account) => account.devices.length > 0);
}

/** 排上到期撤回，devices 是这一次送到了的、认得它的设备摘要。满额返回 full；写不进去返回 error（不抛：消息已经送到了，手机自己也会按 expires 清理） */
async function scheduleExpiry(
  env: Env,
  channel: Channel,
  messageId: string,
  at: number,
  sentAt: number,
  devices: string[],
  now = Date.now(),
): Promise<"ok" | "full" | "error"> {
  const key = expiryKey(channel.id, messageId);
  try {
    const listed = await env.PIGEON_KV.list<ExpiryMeta>({ prefix: `${EXPIRE}${channel.id}:`, limit: MAX_EXPIRIES_PER_CHANNEL + 1 });
    const pending = listed.keys.filter((k) => k.name !== key && (k.metadata?.at ?? Infinity) > now - EXPIRY_RETRY_MS);
    if (pending.length >= MAX_EXPIRIES_PER_CHANNEL) return "full";
    const metadata: ExpiryMeta = {
      at, sentAt, channelId: channel.id, messageId,
      ...(env.SECURITY ? { scope: isGroupChannel(channel) ? "group" as const : "personal" as const } : {}),
    };
    await env.PIGEON_KV.put(key, JSON.stringify(devices), { expirationTtl: Math.max(60, Math.ceil((at - now) / 1000) + EXPIRY_TTL_MARGIN_SECONDS), metadata });
    return "ok";
  } catch {
    return "error";
  }
}

/** 撤掉一条消息的到期撤回。先读后删，理由同 cancelRepeat。出错不抛 */
export async function cancelExpiry(env: Env, channelId: string, messageId: string): Promise<boolean> {
  const key = expiryKey(channelId, messageId);
  try {
    if ((await env.PIGEON_KV.get(key)) === null) return false;
    await env.PIGEON_KV.delete(key);
    return true;
  } catch {
    return false;
  }
}

/**
 * cron（补发提醒那一轮，见 runReminders）：把到期了的消息挨个撤回。和补发一样按 metadata 挑到点的、最早的先做，
 * 数着子请求，快用完就顺延到下一轮。APNs 没接的留到下一轮再试，最多试一小时。
 * 通道没了、停用了的直接删掉记录：没有人可推，也不该再推。
 * 只推给记录里的设备（当初收到了、认得到期撤回的），并且现在还挂在这个通道的接收者账号上；一台不剩也删掉记录
 */
export async function runExpiries(env: Env, used: () => number, report: ReminderReport, now: number = Date.now()): Promise<void> {
  let due: { name: string; meta: ExpiryMeta }[];
  try {
    due = (await listEntries<ExpiryMeta>(env, EXPIRE))
      .filter((entry): entry is { name: string; metadata: ExpiryMeta } => typeof entry.metadata?.at === "number" && entry.metadata.at <= now)
      .map((entry) => ({ name: entry.name, meta: entry.metadata }))
      .sort((a, b) => a.meta.at - b.meta.at);
  } catch (err) {
    report.errors += 1;
    console.error("列到期撤回出错", err);
    return;
  }
  let done = 0;
  for (let i = 0; i < due.length; i++) {
    const { name, meta } = due[i] as { name: string; meta: ExpiryMeta };
    if (used() >= REMINDER_SOFT_LIMIT) {
      report.expiryDeferred += due.length - i;
      break;
    }
    try {
      // 列表可能是旧的：推之前再读一遍，这一版已经被新的一版（没带 ttl）或者撤回换掉了就不推
      const fresh = await env.PIGEON_KV.getWithMetadata<ExpiryMeta>(name);
      if (fresh.value === null || fresh.metadata?.sentAt !== meta.sentAt) continue;
      const channel = await getChannel(env, meta.channelId);
      if (!channel || channel.suspended) {
        await env.PIGEON_KV.delete(name);
        continue;
      }
      // 额度不够推这一条：顺延。第一条例外，理由同 runReminders
      const first = done === 0;
      if (!first && used() + 1 + channel.memberIds.length > REMINDER_LIMIT) {
        report.expiryDeferred += due.length - i;
        break;
      }
      // 接收者按现在的算（退出、被移出的不推），设备只留记录里的：之后才加入的成员、旧版 App 不推
      const recorded = expiryDevicesOf(fresh.value);
      const current = await recipientsOf(env, channel);
      const devices = new Set<string>();
      for (const account of current) {
        for (const device of account.devices) {
          if (knowsExpiry(device) && recorded.has(await expiryDeviceRef(device.token))) devices.add(device.token);
        }
      }
      if (devices.size === 0) {
        await env.PIGEON_KV.delete(name);
        continue;
      }
      const recipients = expiryRecipients(current, devices);
      if (!first && used() + deliveryCost(recipients) + 1 > REMINDER_LIMIT) {
        report.expiryDeferred += due.length - i;
        break;
      }
      done += 1;
      const delivery = await deliver(env, channel, recipients, { id: meta.messageId, delete: "1", reason: "expired" }, {
        expiry: true,
        expiryDevices: devices,
        ...(env.SECURITY ? { credentialScope: meta.scope ?? "personal" } : {}),
      });
      if (failedTransiently(delivery) && now - meta.at < EXPIRY_RETRY_MS) continue;
      await env.PIGEON_KV.delete(name);
      report.expired += 1;
    } catch (err) {
      report.errors += 1;
      console.error("到期撤回出错", err);
    }
  }
}
