import { pushToDevice } from "./apns";
import {
  dropGracePointer,
  getAccount,
  getChannel,
  isValidId,
  keyGraceOf,
  newId,
  newSecret,
  putChannel,
  recipientsOf,
  resolveChannel,
  rotateKey,
  sha256,
} from "./db";
import { buildPayload, pushHeaders, repeatMinutes } from "./push";
import { allow } from "./ratelimit";
import { levelRank } from "./receivers";
import type { Account, Channel, Env, KeyGrace, PushParams } from "./types";
import { authorizeChannelInteraction, isGroupChannel } from "./group-security";
import { refreshRecord, withStorageMutation } from "./mutation";

/**
 * 发送令牌：一个通道除了自己的推送地址（key），还能发出最多 10 个带名字的发送令牌 —— 给 NAS 一个、给 Grafana 一个、
 * 给家里人的网页发送链接一个。每个令牌可以单独停用、单独限级别和频率，推出去的消息带上「来自：NAS」。
 *
 * 为什么不只用一个 key：
 * - 一个 key 配在五六个地方，其中一处泄露了只能整个换掉，五六个地方一起改；令牌停用那一个就够了
 * - 给家里人的网页链接不该能发「紧急」、不该能一小时吵十几次；key 没法按来源设限
 * - 通知是谁发来的、哪个来源最吵，一眼看得出来
 *
 * 令牌只能推送。管理接口一律只认账号凭据：拿到令牌的人看不到通道收到的其他消息，也改不了任何设置。
 *
 * 存储（令牌相关的都在 stok: 下）：
 *   stok:{令牌的 SHA-256}   令牌本身：属于哪个通道、名字、限制。推送热路径只读这一个键。
 *                           令牌明文服务端不留，只在新建时回给创建者一次（和账号凭据一样）
 *   stok:ch:{通道 id}       这个通道的令牌清单（令牌 id 和摘要）和换下来的地址的摘要。列出令牌、删通道时靠它找全
 *   stok:use:{令牌 id}      用了几次、最近一次的时刻。按分钟攒着写，同 db.ts 的推送统计
 *   oldkey:{地址的 SHA-256} 换掉的推送地址、删掉的令牌，留 30 天：再有人用，回 410「地址已停用」，
 *                           并告诉创建者一声（一天最多一次）—— 原先只回「key 不存在，检查有没有拼错」，发送方以为是自己抄错了。
 *                           换掉的推送地址这 30 天里还能由创建者恢复（见「撤销更换、恢复旧地址」）。
 *                           换地址时选了「旧地址再用 7 天」的，换下那一刻就立好，30 天从宽限期满算起（见「旧地址再用 7 天」）
 *   rl:keyrestore:{账号 id}:{整点}  这个账号这一小时恢复了几次旧地址（2 小时后过期）
 */

const TOKEN = "stok:";
const TOKEN_INDEX = "stok:ch:";
const TOKEN_USE = "stok:use:";
const RETIRED = "oldkey:";

/** 每个通道最多几个发送令牌。再多就该想想是不是一个来源配了一个 —— 那是 id 和标签该干的事 */
export const MAX_TOKENS_PER_CHANNEL = 10;
/** 令牌名会出现在别人的通知卡片上（「来自：NAS」），和成员显示名一样短 */
export const TOKEN_NAME_MAX = 20;
/** 每分钟上限最多设到 60：再多通道自己的额度（每分钟 60 条）先拦住了 */
export const TOKEN_PER_MINUTE_MAX = 60;
/** 换掉的地址、删掉的令牌留多久的墓碑 */
export const RETIRED_TTL_SECONDS = 30 * 24 * 3600;
/** 旧地址还有人在用：隔多久才再告诉创建者一次 */
export const RETIRED_NOTICE_INTERVAL_MS = 24 * 3600 * 1000;
/** 换地址时「旧地址再用几天」最多几天（见「旧地址再用 7 天」） */
export const KEY_GRACE_DAYS = 7;
const DAY_MS = 86_400_000;
/** 清单里最多记几个换下来的地址。更早的照样回 410，只是删通道时找不到它们，由 30 天过期兜底 */
const MAX_RETIRED_INDEXED = 20;

/**
 * 令牌的样子：st_ 加 43 个 base64url 字符（256 bit）。和推送 key（22 个字符）一眼分得开，
 * 服务端也靠这个格式决定先查令牌 —— key 的查法一点没变，老地址不多读一次存储
 */
const TOKEN_RE = /^st_[A-Za-z0-9_-]{43}$/;

export function isTokenFormat(value: string): boolean {
  return TOKEN_RE.test(value);
}

function newTokenValue(): string {
  return `st_${newSecret()}`;
}

export type TokenLevel = "passive" | "active" | "timeSensitive";

export interface SendToken {
  /** Server-assigned audience at minting; missing legacy metadata is personal in mainland mode. */
  scope?: "personal" | "group";
  id: string;
  channelId: string;
  name: string;
  /** 最高级别：高于它的按它送。设在「普通」及以下的，也不能要求重复提醒 */
  maxLevel?: TokenLevel;
  /** 每分钟最多几条（1–60）。没设就只受通道每分钟 60 条的限制 */
  perMinute?: number;
  disabled?: boolean;
  createdAt: number;
  /** 令牌末四位：列表里认出是哪一个。令牌本身不存 */
  hint: string;
}

interface TokenUse {
  count: number;
  lastUsedAt: number;
}

interface TokenIndex {
  tokens: { id: string; hash: string }[];
  /** 换下来的推送地址、删掉的令牌的墓碑：删通道时一并删掉，不让它们在通道没了之后还挂 30 天 */
  retired?: { hash: string; until: number }[];
}

export interface RetiredRecord {
  channelId: string;
  /** key：换地址换下来的；token：删掉的发送令牌 */
  kind: "key" | "token";
  /** 删掉的令牌叫什么 */
  name?: string;
  at: number;
  /** 墓碑到期的时刻（毫秒）。KV 的过期最终一致，到点后可能还读得到一会儿 —— 自己再核一次 */
  until: number;
  /** 最近一次为它提醒创建者的时刻（停用之后「还有人在用、已拒收」的那种） */
  noticedAt?: number;
  /**
   * 「旧地址再用 7 天」里最近一次提醒「旧地址还在用」的时刻。和停用之后的提醒分开记：最后一天提醒过、几小时后到期停用，
   * 第一条被拒的推送照样要马上告诉创建者，不能因为一天之内提醒过就等到第二天（见 noteOldKeyUse、noticeRetiredUse）
   */
  graceNoticedAt?: number;
  /**
   * 换下的缘由，只有 key 才记：rotate 创建者自己换的；group 升级为群组时换的（永远不能恢复）；
   * restore 恢复旧地址时被换下的那个新地址。这一项上线之前留下的记录没有它（恢复时另有规矩，见 restoreRefusal）
   */
  reason?: RetireReason;
  /** 换下的那一刻通道是不是群组。个人通道时代的地址不能恢复进一个群（见 restoreRefusal） */
  group?: boolean;
  /** 不能再恢复：通道升级成了群组，之前换下的地址一律作废（见 sealRetiredKeys）。照样回 410「地址已停用」 */
  sealed?: boolean;
  /**
   * 换地址时选了「旧地址再用 7 天」：旧地址到这个时刻为止照常能推，之后才停用，until 也从这时算 30 天。
   * 宽限提前结束的（再换一次、升级为群组、点了「现在停用旧地址」）改成结束的那一刻（见 closeKeyGrace）。
   * 还在不在宽限里以通道上的 keyGrace 为准，这里只记停用的时刻
   */
  graceUntil?: number;
}

/** 换下推送地址的缘由（见 RetiredRecord.reason） */
export type RetireReason = "rotate" | "group" | "restore";

/** 级别的中文叫法，和 App、README 一致 */
export const LEVEL_LABELS: Record<TokenLevel, string> = {
  passive: "静默",
  active: "普通",
  timeSensitive: "时效性",
};

const TOKEN_LEVELS = new Map<string, TokenLevel>([
  ["passive", "passive"],
  ["active", "active"],
  ["timesensitive", "timeSensitive"],
  ["time-sensitive", "timeSensitive"],
]);

// ── 读写 ────────────────────────────────────────────────────────────

/** 存储里的令牌 → 规整过的样子。格式不对的当不存在 —— 它只可能是这里写的，坏了宁可推不进来也不能放宽限制 */
function parseToken(raw: unknown): SendToken | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Partial<Record<keyof SendToken, unknown>>;
  if (typeof r.id !== "string" || typeof r.channelId !== "string" || typeof r.name !== "string") return null;
  const token: SendToken = {
    id: r.id,
    channelId: r.channelId,
    name: r.name,
    createdAt: typeof r.createdAt === "number" ? r.createdAt : 0,
    hint: typeof r.hint === "string" ? r.hint : "",
  };
  const level = typeof r.maxLevel === "string" ? TOKEN_LEVELS.get(r.maxLevel.toLowerCase()) : undefined;
  if (level) token.maxLevel = level;
  if (typeof r.perMinute === "number" && Number.isInteger(r.perMinute) && r.perMinute > 0) {
    token.perMinute = Math.min(r.perMinute, TOKEN_PER_MINUTE_MAX);
  }
  if (r.disabled === true) token.disabled = true;
  if (r.scope === "personal" || r.scope === "group") token.scope = r.scope;
  return token;
}

async function readToken(env: Env, hash: string): Promise<SendToken | null> {
  return parseToken(await env.PIGEON_KV.get(TOKEN + hash, "json"));
}

async function putToken(env: Env, hash: string, token: SendToken): Promise<void> {
  await env.PIGEON_KV.put(TOKEN + hash, JSON.stringify(token));
}

async function readIndex(env: Env, channelId: string): Promise<TokenIndex> {
  const raw = await env.PIGEON_KV.get<Partial<TokenIndex>>(TOKEN_INDEX + channelId, "json");
  const tokens = Array.isArray(raw?.tokens)
    ? raw.tokens.filter((t): t is TokenIndex["tokens"][number] => typeof t?.id === "string" && typeof t?.hash === "string")
    : [];
  const retired = Array.isArray(raw?.retired)
    ? raw.retired.filter((t): t is NonNullable<TokenIndex["retired"]>[number] => typeof t?.hash === "string" && typeof t?.until === "number")
    : [];
  return { tokens, retired };
}

/** 写回时顺手丢掉过期的墓碑；什么都不剩就删键，不留空壳 */
async function writeIndex(env: Env, channelId: string, index: TokenIndex, now = Date.now()): Promise<void> {
  const retired = (index.retired ?? []).filter((r) => r.until > now).slice(-MAX_RETIRED_INDEXED);
  if (index.tokens.length === 0 && retired.length === 0) {
    await env.PIGEON_KV.delete(TOKEN_INDEX + channelId);
    return;
  }
  const next: TokenIndex = { tokens: index.tokens, ...(retired.length ? { retired } : {}) };
  await env.PIGEON_KV.put(TOKEN_INDEX + channelId, JSON.stringify(next));
}

/** 这个通道的全部令牌（按新建先后），带上用量。清单里有、令牌却读不到的（写到一半失败）跳过 */
export async function listTokens(env: Env, channelId: string): Promise<{ token: SendToken; use: TokenUse | null }[]> {
  const index = await readIndex(env, channelId);
  const found = await Promise.all(
    index.tokens.map(async (entry) => {
      const [token, use] = await Promise.all([readToken(env, entry.hash), readUse(env, entry.id)]);
      return token && token.id === entry.id && token.channelId === channelId ? { token, use } : null;
    }),
  );
  return found.filter((t): t is { token: SendToken; use: TokenUse | null } => t !== null);
}

// ── 新建、修改、删除（仅创建者，入口在 routes/tokens.ts）─────────────

export interface TokenInput {
  name?: string;
  /** null = 不限 */
  maxLevel?: TokenLevel | null;
  /** null = 不限 */
  perMinute?: number | null;
  disabled?: boolean;
}

/** 接口交上来的字段 → TokenInput；不合格返回说给人听的原因。creating：新建时名字必填 */
export function parseTokenInput(body: Record<string, unknown>, creating: boolean): TokenInput | string {
  const input: TokenInput = {};
  if (creating || "name" in body) {
    const name =
      typeof body.name === "string" ? body.name.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, TOKEN_NAME_MAX) : "";
    if (!name) return "令牌要有个名字，比如 NAS、Grafana、家人网页 —— 收到的通知上会写「来自：这个名字」";
    input.name = name;
  }
  if ("max_level" in body) {
    const raw = body.max_level;
    if (raw === null || raw === "" || raw === "critical") input.maxLevel = null;
    else {
      const level = typeof raw === "string" ? TOKEN_LEVELS.get(raw.toLowerCase()) : undefined;
      if (!level) return "max_level 只能是 passive、active、timeSensitive；不限就给 null";
      input.maxLevel = level;
    }
  }
  if ("per_minute" in body) {
    const raw = body.per_minute;
    if (raw === null || raw === 0) input.perMinute = null;
    else if (typeof raw === "number" && Number.isInteger(raw) && raw >= 1 && raw <= TOKEN_PER_MINUTE_MAX) {
      input.perMinute = raw;
    } else {
      return `per_minute 应为 1–${TOKEN_PER_MINUTE_MAX} 的整数；不限就给 null（仍受通道每分钟的额度限制）`;
    }
  }
  if ("disabled" in body) {
    if (typeof body.disabled !== "boolean") return "disabled 只收 true / false";
    input.disabled = body.disabled;
  }
  return input;
}

function applyInput(token: SendToken, input: TokenInput): void {
  if (input.name !== undefined) token.name = input.name;
  if (input.maxLevel === null) delete token.maxLevel;
  else if (input.maxLevel !== undefined) token.maxLevel = input.maxLevel;
  if (input.perMinute === null) delete token.perMinute;
  else if (input.perMinute !== undefined) token.perMinute = input.perMinute;
  if (input.disabled === true) token.disabled = true;
  else if (input.disabled === false) delete token.disabled;
}

function nameTaken(existing: SendToken[], name: string, except?: string): boolean {
  return existing.some((t) => t.id !== except && t.name === name);
}

/**
 * 新建一个令牌。返回令牌和它的明文 —— 明文只有这一次，之后服务端也拿不出来。
 * 先写令牌、再写清单：清单没写成就把令牌删掉、报错，创建者没拿到明文，也就不会有人用它
 */
export async function createToken(
  env: Env,
  channel: Pick<Channel, "id">,
  input: TokenInput,
  now = Date.now(),
): Promise<{ token: SendToken; value: string } | string> {
  return withStorageMutation(env, async () => {
  const fresh = env.SECURITY ? await getChannel(env, channel.id) : null;
  if (env.SECURITY && !fresh) throw new Error("Channel unavailable");
  if (fresh) await authorizeChannelInteraction(env, fresh);
  const index = await readIndex(env, channel.id);
  if (index.tokens.length >= MAX_TOKENS_PER_CHANNEL) {
    return `一个通道最多 ${MAX_TOKENS_PER_CHANNEL} 个发送令牌，先删掉不用的再建`;
  }
  const name = input.name ?? "";
  const existing = (await listTokens(env, channel.id)).map((t) => t.token);
  if (nameTaken(existing, name)) return `已经有叫「${name}」的令牌了，换个名字 —— 通知上要靠它分出是谁发的`;

  const value = newTokenValue();
  const hash = await sha256(value);
  const token: SendToken = { id: newId(), channelId: channel.id, name, createdAt: now, hint: value.slice(-4) };
  if (fresh) token.scope = isGroupChannel(fresh) ? "group" : "personal";
  applyInput(token, input);
  await putToken(env, hash, token);
  try {
    index.tokens.push({ id: token.id, hash });
    await writeIndex(env, channel.id, index, now);
  } catch (err) {
    await env.PIGEON_KV.delete(TOKEN + hash).catch(() => {});
    throw err;
  }
  return { token, value };
  });
}

/** 改名、改限制、停用或恢复。没有这个令牌返回 null */
export async function updateToken(
  env: Env,
  channel: Pick<Channel, "id">,
  tokenId: string,
  input: TokenInput,
): Promise<SendToken | string | null> {
  const index = await readIndex(env, channel.id);
  const entry = index.tokens.find((t) => t.id === tokenId);
  if (!entry) return null;
  const token = await readToken(env, entry.hash);
  if (!token || token.id !== tokenId) return null;
  if (input.name !== undefined && input.name !== token.name) {
    const existing = (await listTokens(env, channel.id)).map((t) => t.token);
    if (nameTaken(existing, input.name, token.id)) return `已经有叫「${input.name}」的令牌了，换个名字`;
  }
  applyInput(token, input);
  await putToken(env, entry.hash, token);
  return token;
}

/**
 * 删掉一个令牌：立即不能再推，并留 30 天墓碑 —— 还在用它的来源收到 410「地址已停用」，而不是「不存在」。
 * 先删令牌再立墓碑、改清单：删到一半失败，至少它已经推不进来了
 */
export async function deleteToken(
  env: Env,
  channel: Pick<Channel, "id">,
  tokenId: string,
  now = Date.now(),
): Promise<boolean> {
  const index = await readIndex(env, channel.id);
  const entry = index.tokens.find((t) => t.id === tokenId);
  if (!entry) return false;
  const token = await readToken(env, entry.hash);
  await env.PIGEON_KV.delete(TOKEN + entry.hash);
  const until = await retire(env, channel.id, entry.hash, "token", token?.name, now);
  index.tokens = index.tokens.filter((t) => t.id !== tokenId);
  index.retired = [...(index.retired ?? []), { hash: entry.hash, until }];
  await writeIndex(env, channel.id, index, now);
  await env.PIGEON_KV.delete(TOKEN_USE + tokenId).catch(() => {});
  return true;
}

/**
 * 通道删掉了：它的令牌、用量、换下来的地址的墓碑一并删掉。通道都没了，墓碑也不必再替它说「地址已停用」。
 * 逐个删、出错不抛：删不掉的令牌指向一个不存在的通道，推送时当它不存在（见 resolveSender）
 */
export async function forgetTokens(env: Env, channelId: string): Promise<void> {
  const index = await readIndex(env, channelId);
  const keys = [
    ...index.tokens.flatMap((t) => [TOKEN + t.hash, TOKEN_USE + t.id]),
    ...(index.retired ?? []).map((r) => RETIRED + r.hash),
  ];
  for (const key of keys) await env.PIGEON_KV.delete(key).catch(() => {});
  await env.PIGEON_KV.delete(TOKEN_INDEX + channelId);
}

// ── 换下来的地址 ────────────────────────────────────────────────────

async function retire(
  env: Env,
  channelId: string,
  hash: string,
  kind: RetiredRecord["kind"],
  name: string | undefined,
  now: number,
  extra: Pick<RetiredRecord, "reason" | "group" | "sealed" | "graceUntil"> = {},
): Promise<number> {
  // 旧地址再用几天的：停用的时刻在宽限期满，30 天从那时算
  const stopped = extra.graceUntil !== undefined && extra.graceUntil > now ? extra.graceUntil : now;
  const until = stopped + RETIRED_TTL_SECONDS * 1000;
  const record: RetiredRecord = { channelId, kind, ...(name ? { name } : {}), at: now, until, ...extra };
  await env.PIGEON_KV.put(RETIRED + hash, JSON.stringify(record), { expirationTtl: Math.ceil((until - now) / 1000) });
  return until;
}

/**
 * 换了推送地址：旧地址留 30 天墓碑。在 db.ts rotateKey 之后调用 —— 旧指针已经删了，这里只负责
 * 「再有人用旧地址时说清楚发生了什么」。立不成不影响换地址本身：旧地址照样推不进来，只是回的是 404。
 * reason 记下为什么换（见 RetiredRecord.reason）：升级为群组时换下的（group）当场封死，永远不能恢复。
 * graceUntil：选了「旧地址再用 7 天」、通道上也记上了的（见 db.ts rotateKey）—— 墓碑这时就立好，30 天从宽限期满算
 */
export async function retireKey(
  env: Env,
  channel: Channel,
  oldKey: string,
  now = Date.now(),
  reason: RetireReason = "rotate",
  graceUntil?: number,
): Promise<number> {
  const hash = await sha256(oldKey);
  const until = await retire(env, channel.id, hash, "key", undefined, now, {
    reason,
    group: isGroupChannel(channel),
    ...(reason === "group" ? { sealed: true } : {}),
    ...(graceUntil !== undefined && graceUntil > now ? { graceUntil } : {}),
  });
  const index = await readIndex(env, channel.id);
  index.retired = [...(index.retired ?? []).filter((r) => r.hash !== hash), { hash, until }];
  await writeIndex(env, channel.id, index, now);
  return until;
}

function parseRetired(raw: unknown): RetiredRecord | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Partial<RetiredRecord>;
  if (typeof r.channelId !== "string" || typeof r.until !== "number" || typeof r.at !== "number") return null;
  return {
    channelId: r.channelId,
    kind: r.kind === "token" ? "token" : "key",
    ...(typeof r.name === "string" ? { name: r.name } : {}),
    at: r.at,
    until: r.until,
    ...(typeof r.noticedAt === "number" ? { noticedAt: r.noticedAt } : {}),
    ...(typeof r.graceNoticedAt === "number" ? { graceNoticedAt: r.graceNoticedAt } : {}),
    // 提醒创建者时整条写回（见 noticeRetiredUse）：这几项要原样带上，丢了就成了「旧记录」，恢复的规矩跟着变
    ...(r.reason === "rotate" || r.reason === "group" || r.reason === "restore" ? { reason: r.reason } : {}),
    ...(typeof r.group === "boolean" ? { group: r.group } : {}),
    ...(r.sealed === true ? { sealed: true } : {}),
    ...(typeof r.graceUntil === "number" ? { graceUntil: r.graceUntil } : {}),
  };
}

/**
 * 旧地址真正停用的时刻：选了「旧地址再用几天」的是宽限期满（最多换下之后 KEY_GRACE_DAYS 天，写坏了也不往后延），
 * 否则就是换下的时刻。「30 天内能恢复」从这时算
 */
function stoppedAt(record: RetiredRecord): number {
  if (record.graceUntil === undefined) return record.at;
  return Math.max(record.at, Math.min(record.graceUntil, record.at + KEY_GRACE_DAYS * DAY_MS));
}

async function readRetired(env: Env, key: string, now: number): Promise<RetiredRecord | null> {
  try {
    const record = parseRetired(await env.PIGEON_KV.get(key, "json"));
    return record && record.until > now ? record : null;
  } catch {
    return null;
  }
}

/** 这是不是一个换掉、删掉的地址。只查不提醒 —— 给网页用：有人打开链接看一眼，不算「还在用」 */
export async function isRetired(env: Env, credential: string, now = Date.now()): Promise<boolean> {
  if (!isValidId(credential)) return false;
  return (await readRetired(env, RETIRED + (await sha256(credential)), now)) !== null;
}

export const RETIRED_KEY_MESSAGE = "地址已停用：请到 App 里复制新地址";
export const RETIRED_TOKEN_MESSAGE = "地址已停用：这个发送令牌已被通道的创建者删除，请向他要新的地址";

/**
 * 查不到这个 key 或令牌时再问一句：是不是换掉、删掉的？是就返回 410 该说的话，并按需提醒创建者；不是返回 null。
 * 只在查不到时才走到这里，正常推送一次也不多读。via：从哪个入口来的（写进给创建者的提醒里）
 */
export async function retiredMessage(
  env: Env,
  credential: string,
  request: Request,
  via: string,
  now = Date.now(),
): Promise<string | null> {
  if (!isValidId(credential)) return null;
  const key = RETIRED + (await sha256(credential));
  const record = await readRetired(env, key, now);
  if (!record) return null;
  try {
    await noticeRetiredUse(env, key, record, sourceOf(request, via), now);
  } catch {
    // 提醒发不出去，410 照回
  }
  return record.kind === "token" ? RETIRED_TOKEN_MESSAGE : RETIRED_KEY_MESSAGE;
}

/**
 * 请求从哪来的：入口加上 User-Agent 的第一段（「/{key} · curl/8.4.0」「/hook/{key}/grafana · Grafana/10.2.0」）。
 * 创建者凭它找出是哪个脚本、哪个服务还没换地址。只进给创建者的这一条提醒，不落盘。
 * 它是提醒正文的一个参数（见 localized）：入口写成接口的路径（/{key}、/push、MCP……），不写中文的说法 ——
 * 参数原样进每种语言的译文，App 不翻译它
 */
function sourceOf(request: Request, via: string): string {
  const first = (request.headers.get("user-agent") ?? "").trim().split(/\s+/)[0] ?? "";
  const product = first.replace(/[^\w./+-]/g, "").slice(0, 40);
  return product ? `${via} · ${product}` : via;
}

/**
 * 告诉创建者：换掉的地址（删掉的令牌）还有人在用。一天最多一次 —— 先记下这次提醒的时刻再推，记不下就不推：
 * 宁可少提醒一次，也不能每一条被拒的推送都去吵他。静默送达：这是件该去处理、但不急的事
 */
async function noticeRetiredUse(
  env: Env,
  key: string,
  record: RetiredRecord,
  source: string,
  now: number,
): Promise<void> {
  if (record.noticedAt !== undefined && now - record.noticedAt < RETIRED_NOTICE_INTERVAL_MS) return;
  const ttl = Math.max(60, Math.ceil((record.until - now) / 1000));
  await env.PIGEON_KV.put(key, JSON.stringify({ ...record, noticedAt: now }), { expirationTtl: ttl });

  const channel = await getChannel(env, record.channelId);
  if (!channel) return;
  await notifyOwner(
    env,
    channel,
    record.kind === "token"
      ? record.name
        ? localized(RETIRED_TOKEN_NOTICE_TITLE, RETIRED_TOKEN_NOTICE_BODY, [channel.name, record.name, source])
        // 删的时候读不到令牌的名字（记录已经没了）：另一个键，不拿要翻译的「未命名」当参数
        : localized(RETIRED_TOKEN_NOTICE_TITLE, RETIRED_TOKEN_NOTICE_BODY_UNNAMED, [channel.name, source])
      : localized(RETIRED_KEY_NOTICE_TITLE, RETIRED_KEY_NOTICE_BODY, [channel.name, source]),
    now,
  );
}

/**
 * 给创建者的这几条提醒的文字。键就是中文原文，%@ 依次换成参数（见 PushParams.loc、servertext.ts）：App 按自己选的语言显示；
 * 旧版 App 的目录里没有这些键，iOS 拿键本身当格式串，显示的还是这句中文。来源（入口和程序）照原样放进参数
 */
const RETIRED_KEY_NOTICE_TITLE = "旧地址还有人在用";
const RETIRED_KEY_NOTICE_BODY = "「%@」换地址之前的旧地址又收到了推送，已拒收。来源：%@。把那边的地址换成 App 里的新地址。这个提醒一天最多一次";
const RETIRED_TOKEN_NOTICE_TITLE = "删掉的发送令牌还有人在用";
const RETIRED_TOKEN_NOTICE_BODY = "「%@」删掉的发送令牌「%@」又收到了推送，已拒收。来源：%@。那边还要发的话，新建一个令牌换上去。这个提醒一天最多一次";
const RETIRED_TOKEN_NOTICE_BODY_UNNAMED = "「%@」删掉的一个发送令牌又收到了推送，已拒收。来源：%@。那边还要发的话，新建一个令牌换上去。这个提醒一天最多一次";
const GRACE_NOTICE_TITLE = "旧地址还在用";
const GRACE_NOTICE_BODY_DAYS = "「%@」换下的旧地址还在推送，%@ 天后停用。来源：%@。趁这几天把那边的地址换成 App 里的新地址。这个提醒一天最多一次";
const GRACE_NOTICE_BODY_LAST_DAY = "「%@」换下的旧地址还在推送，一天之内停用。来源：%@。趁这几天把那边的地址换成 App 里的新地址。这个提醒一天最多一次";

/** 标题、正文连同本地化的键一起给：正文是键里的 %@ 依次换成参数（一次扫完原串，通道名里带 %@ 也不会串位），和 loc-args 一致 */
function localized(title: string, bodyKey: string, args: string[]): PushParams {
  let next = 0;
  return {
    title,
    body: bodyKey.replace(/%@/g, () => args[next++] ?? ""),
    loc: { title: [title], body: [bodyKey, ...args] },
  };
}

/** 给通道的创建者推一条静默提醒（换下的地址还有人在用这一类）：只推他自己的设备，不进群 */
async function notifyOwner(env: Env, channel: Channel, params: PushParams, now: number): Promise<void> {
  const owner = await getAccount(env, channel.ownerId);
  if (!owner || owner.devices.length === 0) return;
  if (env.SECURITY && !await env.SECURITY.assertPublishing(owner.id)) return;
  params.level = "passive";
  params.id = newId();
  const payload = buildPayload(params, env.APNS_CATEGORY || "pigeonNotification", { id: channel.id, name: channel.name });
  payload.sent_at = now;
  const headers = await pushHeaders(channel.id, params);
  await Promise.all(owner.devices.map((device) => pushToDevice(env, device, payload, headers)));
}

// ── 撤销更换、恢复旧地址 ─────────────────────────────────────────────
//
// 换下来的推送地址 30 天里还能恢复：换地址的那台手机上一键撤销，别的设备粘贴旧地址。
// 服务端只认这个通道自己 30 天内换下来的地址 —— 墓碑里本来就记着它属于哪个通道、什么时候换下的，
// 存的只有摘要，所以必须由创建者交来地址原文，服务端核对摘要。不能自己编一个 key：好记的 key 也好猜。
// 入口在 routes/keyrestore.ts

/** 恢复旧地址：每个账号每小时最多试几次，成不成都算 */
export const KEY_RESTORES_PER_HOUR = 10;
const KEY_RESTORE_QUOTA = "rl:keyrestore:";
const HOUR_MS = 3_600_000;

/**
 * 占用一次恢复额度。放行返回 0（已经记上这一次）；超了返回还要等几秒。
 * 同 groups.ts takeReportQuota：按整点分桶存在 KV，键 2 小时后自动过期；计数写不进去也按超限处理
 */
export async function takeKeyRestoreQuota(env: Env, accountId: string, now = Date.now()): Promise<number> {
  return withStorageMutation(env, async () => {
    const hour = Math.floor(now / HOUR_MS);
    const key = `${KEY_RESTORE_QUOTA}${accountId}:${hour}`;
    const used = Number(await env.PIGEON_KV.get(key)) || 0;
    if (used >= KEY_RESTORES_PER_HOUR) return Math.max(1, Math.ceil(((hour + 1) * HOUR_MS - now) / 1000));
    try {
      await env.PIGEON_KV.put(key, String(used + 1), { expirationTtl: 2 * 3600 });
    } catch {
      return 60;
    }
    return 0;
  });
}

/**
 * 为什么不能恢复：
 * - unknown 不是这个通道 30 天内换下来的地址。别的通道的、编的、过期的、删掉的发送令牌都归这一类，不细分 ——
 *   否则拿它就能探测一个地址是不是别人通道用过的
 * - group   通道升级成了群组，升级之前换下的地址不能再恢复
 */
export type RestoreRefusal = "unknown" | "group";

/**
 * 这条墓碑能不能恢复成通道现在的地址。
 *
 * 群组的规矩：个人通道时代的地址可能早已配在别处、甚至是因为泄露才换的，不能借「恢复」变成往一群人手机上推的凭据。
 * - 升级那一刻换下的（大陆部署升级为群组会换地址）当场封死；升级时清单里之前换下的也都封死（见 sealRetiredKeys）
 * - 早于通道最近一次升级时刻的一律不行：清单只记最近 20 个，没封到的靠这条兜底
 * - 这一项上线之前留下、没记缘由的旧记录：通道现在是群组就不行，不是群组照常可以
 * - 新记录换下时还不是群、现在是群了的：也不行（通道变成群组的时刻没记上的，比如上线之前就已经是群）
 *
 * 30 天从旧地址停用那一刻算：选了「旧地址再用 7 天」的从宽限期满算（见 stoppedAt）。宽限里也能恢复，就是撤销更换
 */
export function restoreRefusal(record: RetiredRecord | null, channel: Channel, now: number): RestoreRefusal | null {
  if (!record || record.kind !== "key" || record.channelId !== channel.id) return "unknown";
  if (record.until <= now || now - stoppedAt(record) > RETIRED_TTL_SECONDS * 1000) return "unknown";
  if (record.sealed || record.reason === "group") return "group";
  if (channel.groupAt !== undefined && record.at < channel.groupAt) return "group";
  if (isGroupChannel(channel) && (record.reason === undefined || record.group !== true)) return "group";
  return null;
}

/** 通道设置里列出的一个换下来的地址（GET …/key-status）。地址本身服务端没有，只有摘要 */
export interface RetiredKeyView {
  /** 地址 SHA-256 的前 12 位：换地址的那台手机拿本机记着的旧地址算一遍，认出是哪一条。摘要推不回地址 */
  id: string;
  at: number;
  /** 到这个时刻为止还会回 410「地址已停用」，也还能恢复 */
  until: number;
  /** 最近一次提醒创建者「旧地址还有人在用」（宽限里是「旧地址还在用」）的时刻。一天最多记一次，不是每次被拒都记 */
  noticed_at?: number;
  reason?: RetireReason;
  restorable: boolean;
  /** 还在「再用 7 天」里：到这个时刻为止旧地址照常能推，之后停用（until 是停用之后再回 30 天「地址已停用」）。不在宽限里的没有 */
  grace_until?: number;
}

/** 这个通道 30 天内换下来的推送地址，新的在前。只看清单里记着的（最近 20 个）；删掉的发送令牌不在这里 */
export async function retiredKeys(env: Env, channel: Channel, now = Date.now()): Promise<RetiredKeyView[]> {
  const index = await readIndex(env, channel.id);
  // 恢复之后墓碑没删干净的：它已经是现在的地址了，不列
  const current = await sha256(channel.key);
  const grace = keyGraceOf(channel, now);
  const graceHash = grace ? await sha256(grace.key) : undefined;
  const rows = await Promise.all(
    (index.retired ?? [])
      .filter((r) => r.until > now && r.hash !== current)
      .map(async (r): Promise<RetiredKeyView | null> => {
        const record = await readRetired(env, RETIRED + r.hash, now);
        if (!record || record.kind !== "key" || record.channelId !== channel.id) return null;
        if (now - stoppedAt(record) > RETIRED_TTL_SECONDS * 1000) return null;
        // 宽限里的提醒和停用之后的提醒分开记（见 RetiredRecord.graceNoticedAt），这里说最近的那一次
        const noticed = Math.max(record.noticedAt ?? -Infinity, record.graceNoticedAt ?? -Infinity);
        return {
          id: r.hash.slice(0, 12),
          at: record.at,
          until: record.until,
          ...(Number.isFinite(noticed) ? { noticed_at: noticed } : {}),
          ...(record.reason ? { reason: record.reason } : {}),
          restorable: restoreRefusal(record, channel, now) === null,
          ...(grace && graceHash === r.hash ? { grace_until: grace.until } : {}),
        };
      }),
  );
  return rows.filter((r): r is RetiredKeyView => r !== null).sort((a, b) => b.at - a.at);
}

export type KeyRestoreResult =
  | { restored: true; key: string; replacedUntil: number }
  /** 交来的就是现在的地址：什么都不用做。撤销的请求发出去了、回应没收到，再点一次走到这里 */
  | { restored: false; key: string }
  | { refused: RestoreRefusal };

/**
 * 把一个换下来的地址恢复成通道现在的地址。现在在用的那个随之换下：同样留 30 天墓碑、回 410「地址已停用」，
 * 30 天里也还能再恢复回去。调用方已经核对过创建者身份。
 *
 * 换的顺序同 db.ts rotateKey：先写旧地址的指针、再改通道、最后删现在的指针 —— 中途失败时现在的地址照样能推。
 * 存储有缓存，各处最长约一分钟才都认（App 说「一分钟内生效」）。
 *
 * candidates：从粘贴来的地址里认出的几个可能是 key 的片段（见 routes/keyrestore.ts keyCandidates），挨个核对，
 * 第一个能恢复的就用它。一个都不行时，有一个是因为升级成群组才不行的就说 group，否则 unknown
 */
export async function restoreRetiredKey(env: Env, channel: Channel, candidates: string[], now = Date.now()): Promise<KeyRestoreResult> {
  return withStorageMutation(env, async () => {
    if (env.WITH_MUTATION_LOCK) {
      const fresh = await getChannel(env, channel.id);
      if (!fresh) return { refused: "unknown" };
      refreshRecord(env, channel, fresh);
    }
    if (candidates.includes(channel.key)) return { restored: false, key: channel.key };
    let candidate: string | null = null;
    let hash = "";
    let refused: RestoreRefusal = "unknown";
    for (const value of candidates) {
      // 发送令牌删了就是删了，要用再建一个；它不会是通道的地址
      if (!isValidId(value) || isTokenFormat(value)) continue;
      const digest = await sha256(value);
      const refusal = restoreRefusal(await readRetired(env, RETIRED + digest, now), channel, now);
      if (refusal === null) {
        candidate = value;
        hash = digest;
        break;
      }
      if (refusal === "group") refused = "group";
    }
    if (candidate === null) return { refused };

    const replaced = channel.key;
    await rotateKey(env, channel, candidate);
    // 下面几步失败不影响恢复本身：地址已经换回来了。墓碑没立成，换下的地址回 404 而不是 410
    let replacedUntil = now + RETIRED_TTL_SECONDS * 1000;
    try {
      const replacedHash = await sha256(replaced);
      replacedUntil = await retire(env, channel.id, replacedHash, "key", undefined, now, {
        reason: "restore",
        group: isGroupChannel(channel),
      });
      await env.PIGEON_KV.delete(RETIRED + hash);
      // 清单一次写完（加上换下的、去掉恢复的）：同一个键一秒内写两次会撞上 KV 的写入上限
      const index = await readIndex(env, channel.id);
      index.retired = [
        ...(index.retired ?? []).filter((r) => r.hash !== hash && r.hash !== replacedHash),
        { hash: replacedHash, until: replacedUntil },
      ];
      await writeIndex(env, channel.id, index, now);
    } catch {
      // 同上
    }
    return { restored: true, key: candidate, replacedUntil };
  });
}

/**
 * 通道升级成了群组：清单里之前换下的地址全部封死，再也不能恢复（照样回 410）。
 * 清单只记最近 20 个，更早的靠通道上记的升级时刻兜底（见 restoreRefusal）。逐个写、出错不抛
 */
export async function sealRetiredKeys(env: Env, channelId: string, now = Date.now()): Promise<void> {
  const index = await readIndex(env, channelId);
  for (const entry of index.retired ?? []) {
    const key = RETIRED + entry.hash;
    const record = await readRetired(env, key, now);
    if (!record || record.kind !== "key" || record.sealed) continue;
    const ttl = Math.max(60, Math.ceil((record.until - now) / 1000));
    await env.PIGEON_KV.put(key, JSON.stringify({ ...record, sealed: true }), { expirationTtl: ttl }).catch(() => {});
  }
}

/**
 * 通道这一刻从个人通道变成了群组（设为群组、第一个人加入、大陆部署的升级）：记下时刻，封死之前换下的地址。
 * 还在「旧地址再用 7 天」里的旧地址当场停用、一并封死：个人通道的旧地址不能借宽限往一群人手机上推。
 * 时刻和宽限只改在内存里，调用方随后写回通道
 */
export async function markGroupUpgrade(env: Env, channel: Channel, now = Date.now()): Promise<void> {
  channel.groupAt = now;
  const grace = channel.keyGrace;
  if (grace) {
    delete channel.keyGrace;
    await dropGracePointer(env, grace);
    // 先于下面的封死：同一条墓碑一次写完（停用时刻 + 封死），不在一秒里写两回
    if (grace.until > now) await closeKeyGrace(env, channel.id, grace, now, true).catch(() => {});
  }
  await sealRetiredKeys(env, channel.id, now).catch(() => {});
}

// ── 旧地址再用 7 天 ──────────────────────────────────────────────────
//
// 计划内的更换（换服务器、整理配置）不想让告警断一下：换地址时可以选「旧地址再用 7 天」。这几天里新旧两个地址都能推，
// 用旧地址推的照常送达，回应里多一条提示，创建者每天收到一条「旧地址还在用，X 天后停用」；到点自动停用，
// 之后和别的换下来的地址一样回 410、提醒、30 天内能恢复（30 天从停用那天算）。
// 默认不留（老 App 什么都不带，照旧立即停用）；说了地址泄露的一律立即停用；群组不给，同恢复的规矩（见 restoreRefusal）。
// 通道上记着旧地址和停用时刻（Channel.keyGrace），旧指针带着过期时间留到那时（见 db.ts rotateKey、resolveChannel）；
// 旧地址的墓碑换下时就立好，停用之前不会走到回 410 的那条路上

/** 为什么没留旧地址：说了泄露（leaked）、是群组（group） */
export type KeyGraceRefusal = "leaked" | "group";

/**
 * POST …/key 的请求体要不要让旧地址再用几天：{ "grace_days": 7 }，1–7（多给按 7）。没给、给 0 的立即停用。
 * { "leaked": true }（地址泄露了）一律立即停用。返回旧地址停用的时刻；不留的给原因（没要的什么都不给）
 */
export function keyGracePlan(
  body: Record<string, unknown>,
  channel: Channel,
  now = Date.now(),
): { until?: number; refused?: KeyGraceRefusal } {
  const raw = typeof body.grace_days === "string" ? Number(body.grace_days) : body.grace_days;
  const days = typeof raw === "number" && Number.isFinite(raw) ? Math.min(KEY_GRACE_DAYS, Math.floor(raw)) : 0;
  if (days < 1) return {};
  if (body.leaked === true) return { refused: "leaked" };
  if (isGroupChannel(channel)) return { refused: "group" };
  return { until: now + days * DAY_MS };
}

/**
 * 宽限提前结束（再换一次地址、恢复别的旧地址、升级为群组、点了「现在停用旧地址」）：旧地址的墓碑改成从现在停用、
 * 从现在算 30 天。seal：升级为群组时一并封死。通道上的 keyGrace 由调用方去掉；清单里那一项的到期时刻不改 ——
 * 晚几天才从清单里拿掉无妨（墓碑自己到期就读不到了），省得和随后的换地址在同一秒里写同一个键
 */
export async function closeKeyGrace(env: Env, channelId: string, grace: KeyGrace, now: number, seal = false): Promise<void> {
  const key = RETIRED + (await sha256(grace.key));
  const record = await readRetired(env, key, now);
  if (!record || record.kind !== "key" || record.channelId !== channelId) return;
  const next: RetiredRecord = {
    ...record,
    graceUntil: Math.min(now, record.graceUntil ?? now),
    until: now + RETIRED_TTL_SECONDS * 1000,
    ...(seal ? { sealed: true } : {}),
  };
  await env.PIGEON_KV.put(key, JSON.stringify(next), { expirationTtl: RETIRED_TTL_SECONDS });
}

/**
 * 创建者点了「现在停用旧地址」（DELETE …/key-grace，见 routes/keyrestore.ts）：还在宽限里的旧地址当场停用，
 * 之后和别的换下来的地址一样。返回墓碑到期的时刻；没有在宽限里的返回 null。存储有缓存，各处最长约一分钟才都认
 */
export async function endKeyGrace(env: Env, channel: Channel, now = Date.now()): Promise<number | null> {
  return withStorageMutation(env, async () => {
    if (env.WITH_MUTATION_LOCK) {
      const fresh = await getChannel(env, channel.id);
      if (!fresh) return null;
      refreshRecord(env, channel, fresh);
    }
    const grace = keyGraceOf(channel, now);
    if (!grace) return null;
    delete channel.keyGrace;
    await putChannel(env, channel);
    await dropGracePointer(env, grace);
    await closeKeyGrace(env, channel.id, grace, now).catch(() => {});
    return now + RETIRED_TTL_SECONDS * 1000;
  });
}

/** 宽限还剩多久，说给人听：「3 天后停用」「一天之内停用」 */
function graceLeft(until: number, now: number): string {
  const days = Math.ceil((until - now) / DAY_MS);
  return days > 1 ? `${days} 天后停用` : "一天之内停用";
}

/**
 * 这台机器上最近确认过「今天已经提醒过」的宽限（通道 id + 停用时刻 → 那次提醒的时刻）：宽限里的每条推送不必都去读一次墓碑。
 * 不拿地址本身当键：这张表在内存里留得比请求久
 */
const graceNoticed = new Map<string, number>();

/**
 * 有人用还在宽限里的旧地址推送（resolveSender 给了 oldKey）：照常收下，再告诉创建者一声「旧地址还在用，X 天后停用」，
 * 写明入口和程序（同停用之后的提醒，见 sourceOf）。一天最多一次：提醒的时刻记在旧地址的墓碑上（graceNoticedAt），
 * 和停用之后的提醒（noticedAt）分开记 —— 到期停用后第一条被拒的推送照样马上提醒。
 * 先记下再推，记不下就不推。墓碑没立成的不提醒。出错不抛：推送照常
 */
export async function noteOldKeyUse(env: Env, sender: Pick<Sender, "channel" | "oldKey">, request: Request, via: string, now = Date.now()): Promise<void> {
  const grace = sender.oldKey;
  if (!grace) return;
  const memo = `${sender.channel.id}:${grace.until}`;
  try {
    if (now - (graceNoticed.get(memo) ?? -Infinity) < RETIRED_NOTICE_INTERVAL_MS) return;
    const key = RETIRED + (await sha256(grace.key));
    const record = await readRetired(env, key, now);
    if (!record || record.kind !== "key" || record.channelId !== sender.channel.id) return;
    if (graceNoticed.size > 1000) graceNoticed.clear();
    if (record.graceNoticedAt !== undefined && now - record.graceNoticedAt < RETIRED_NOTICE_INTERVAL_MS) {
      graceNoticed.set(memo, record.graceNoticedAt);
      return;
    }
    const ttl = Math.max(60, Math.ceil((record.until - now) / 1000));
    await env.PIGEON_KV.put(key, JSON.stringify({ ...record, graceNoticedAt: now }), { expirationTtl: ttl });
    graceNoticed.set(memo, now);
    const channel = sender.channel;
    // 正文同 graceLeft：还剩一天以上说「X 天后停用」，最后一天说「一天之内停用」（两个键，天数是参数）
    const days = Math.ceil((grace.until - now) / DAY_MS);
    const source = sourceOf(request, via);
    await notifyOwner(
      env,
      channel,
      days > 1
        ? localized(GRACE_NOTICE_TITLE, GRACE_NOTICE_BODY_DAYS, [channel.name, String(days), source])
        : localized(GRACE_NOTICE_TITLE, GRACE_NOTICE_BODY_LAST_DAY, [channel.name, source]),
      now,
    );
  } catch {
    // 提醒发不出去，推送照常
  }
}

/** 用还在宽限里的旧地址推的：回应里多一条提示，看日志的人也知道该换了 */
export function oldKeyNotes(sender: Pick<Sender, "oldKey">, now = Date.now()): string[] {
  return sender.oldKey
    ? [`这是换下来的旧推送地址，${graceLeft(sender.oldKey.until, now)}，之后回「地址已停用」：请改成 App 里的新地址`]
    : [];
}

// ── 推送入口 ────────────────────────────────────────────────────────

/** 推送地址背后是谁：通道、接收者，用令牌推的还有令牌本身 */
export interface Sender {
  channel: Channel;
  recipients: Account[];
  token?: SendToken;
  /** 用的是还在「再用 7 天」里的旧地址（见 db.ts resolveChannel）：入口照常推，再提醒创建者（noteOldKeyUse） */
  oldKey?: KeyGrace;
}

/**
 * 推送入口认凭据：像令牌的先查令牌，其余照旧按 key 查（db.ts resolveChannel）。
 * 格式像令牌却查不到的，再按 key 查一遍 —— 万一哪个早年的 key 恰好长这样，也不至于从此推不进来。
 * 停用的令牌照样返回（不读接收者），由 senderRefusal 回 403 说清楚，而不是一句「不存在」
 */
export async function resolveSender(env: Env, credential: string): Promise<Sender | null> {
  if (isTokenFormat(credential)) {
    const token = await readToken(env, await sha256(credential));
    if (token) {
      const channel = await getChannel(env, token.channelId);
      // 通道删掉了、令牌还没清干净：当它不存在
      if (!channel) return null;
      return { channel, recipients: token.disabled ? [] : await recipientsOf(env, channel), token };
    }
  }
  return resolveChannel(env, credential);
}

export const TOKEN_DISABLED_MESSAGE = "这个发送地址已被通道的创建者停用，推不进来了。要恢复，请找他在 App 里重新启用";

/**
 * 令牌自己的关卡：停用了回 403，超了每分钟上限回 429。放行时记一笔用量。用 key 推的不经过这里。
 * 放在通道限流之前：一个吵闹的令牌自己先被拦下，不占通道每分钟 60 条的额度，别的来源照常推得进来
 */
export async function senderRefusal(
  env: Env,
  sender: Sender,
  now = Date.now(),
): Promise<{ status: 403 | 429; message: string } | null> {
  const token = sender.token;
  if (!token) return null;
  if (token.disabled) return { status: 403, message: TOKEN_DISABLED_MESSAGE };
  if (!(await allowTokenPush(env, token, now))) {
    return {
      status: 429,
      message: `推送太频繁：发送令牌「${token.name}」每分钟最多 ${token.perMinute} 条，请一分钟后再试`,
    };
  }
  try {
    await noteTokenUse(env, token, now);
  } catch {
    // 用量记漏一笔无所谓
  }
  return null;
}

/**
 * 按令牌的限制收一收这条消息：级别高于上限的按上限送；上限在「普通」及以下的，不能要求重复提醒 ——
 * 重复提醒是「一直吵到有人处理」，给家里人网页链接设成「最多普通」，就是不想被它吵。
 * 照限制改了什么都写进 warnings，发送方知道这条和他要的不一样
 */
export function limitToToken(params: PushParams, token?: SendToken): { params: PushParams; warnings: string[] } {
  if (!token?.maxLevel) return { params, warnings: [] };
  const cap = token.maxLevel;
  const label = LEVEL_LABELS[cap];
  const limited: PushParams = { ...params };
  const warnings: string[] = [];
  if (levelRank(params.level) > levelRank(cap)) {
    limited.level = cap;
    warnings.push(`发送令牌「${token.name}」最高只能发「${label}」，这条按「${label}」送达`);
  }
  if (levelRank(cap) < levelRank("timeSensitive") && repeatMinutes(limited.repeat) > 0) {
    delete limited.repeat;
    warnings.push(`发送令牌「${token.name}」最高只到「${label}」，不能要求重复提醒，这条只推一次`);
  }
  return { params: limited, warnings };
}

// ── 消息 id 的作用域 ────────────────────────────────────────────────

/**
 * 令牌推的消息 id 前面加的前缀：~ + 令牌 id 的前 8 位 + ~。令牌 id 是随机的 base64url，不含 ~。
 *
 * 为什么要有：消息 id 是推送方自己起的（db-01、deploy-42 这种，文档也这么教），同一个 id 的新一版会替换旧的、
 * 停掉它的重复提醒，status=resolved、delete=1 还了结认领、收起实时活动，带 callback 的会改掉回调地址，
 * 回执也按 id 查。不分来源的话，一个「只能推送」的令牌（给家人网页、NAS 的那种）拿着猜得到的 id，
 * 就能替换、撤回、了结群主或别的来源的消息，劫走回调、读别人的回执（谁认领、回了什么）。
 * 加上前缀，各个令牌的 id 落在各自的地盘里，互相碰不着；推送 key 是创建者的，不加前缀，哪条都管得了。
 * 怎么加见 push.ts scopedMessageId
 */
export function tokenIdScope(token?: Pick<SendToken, "id">): string | undefined {
  return token ? `~${token.id.slice(0, 8)}~` : undefined;
}

/** 用令牌推的，deliver 要带上的两样：通知上的「来自」和 id 的前缀。用 key 推的两样都没有 */
export function senderOptions(token?: SendToken, channel?: Channel): { from?: string; idScope?: string; credentialScope?: "personal" | "group" } {
  return {
    ...(token ? { from: token.name, idScope: tokenIdScope(token), credentialScope: token.scope ?? "personal" } : {}),
    ...(!token && channel ? { credentialScope: isGroupChannel(channel) ? "group" as const : "personal" as const } : {}),
  };
}

// ── 每分钟上限 ──────────────────────────────────────────────────────

/** 各令牌下一次从哪个格子试起。按实例记，只是为了少试几次 —— 不准也不影响对错 */
const nextSlot = new Map<string, number>();
/** 各令牌格子全满到什么时候：这段时间里直接拒，不再挨个去试 */
const fullUntil = new Map<string, number>();
/** 满了之后多久内不再试 */
const FULL_BACKOFF_MS = 5_000;

/**
 * 令牌的每分钟上限。Workers 的限流绑定每个绑定只有一个固定的上限，令牌的上限却是创建者自己定的 ——
 * 所以用一个「每个键一分钟只放一次」的绑定（RL_TOKEN），给上限是 N 的令牌 N 个格子，轮着用，N 个都用过了就拒。
 * 不用 KV 计数：同一个键每秒最多写一次，一阵连发根本数不过来，还每条推送都多一次写入。
 * 和别的限流一样是各节点各自的近似值；绑定缺失（本地单元测试、自建环境没配）时放行
 */
async function allowTokenPush(env: Env, token: SendToken, now: number): Promise<boolean> {
  const limit = token.perMinute;
  if (!limit || !env.RL_TOKEN) return true;
  if ((fullUntil.get(token.id) ?? 0) > now) return false;
  const start = nextSlot.get(token.id) ?? 0;
  for (let i = 0; i < limit; i++) {
    const slot = (start + i) % limit;
    if (await allow(env.RL_TOKEN, `stok:${token.id}:${slot}`)) {
      nextSlot.set(token.id, (slot + 1) % limit);
      return true;
    }
  }
  // 两张表只增不减：一个实例见过的令牌本来就不多，涨到上限就整个清掉重来
  if (fullUntil.size > 1000) fullUntil.clear();
  if (nextSlot.size > 1000) nextSlot.clear();
  fullUntil.set(token.id, now + FULL_BACKOFF_MS);
  return false;
}

// ── 用量 ────────────────────────────────────────────────────────────

/** 同 db.ts 的推送统计：攒在内存里，每个令牌最多每 60 秒落一次盘 */
const USE_FLUSH_MS = 60_000;
const unflushedUses = new Map<string, number>();
const usesFlushedAt = new WeakMap<object, Map<string, number>>();

export async function readUse(env: Env, tokenId: string): Promise<TokenUse | null> {
  try {
    const raw = await env.PIGEON_KV.get<Partial<TokenUse>>(TOKEN_USE + tokenId, "json");
    if (!raw || typeof raw.count !== "number" || typeof raw.lastUsedAt !== "number") return null;
    return { count: raw.count, lastUsedAt: raw.lastUsedAt };
  } catch {
    return null;
  }
}

async function noteTokenUse(env: Env, token: SendToken, now: number): Promise<void> {
  unflushedUses.set(token.id, (unflushedUses.get(token.id) ?? 0) + 1);
  let mine = usesFlushedAt.get(env.PIGEON_KV);
  if (!mine) usesFlushedAt.set(env.PIGEON_KV, (mine = new Map()));
  const last = mine.get(token.id);
  if (last !== undefined && now - last < USE_FLUSH_MS) return;
  const stored = await readUse(env, token.id);
  // 别的实例一分钟内刚写过：这几条先攒着，下次再一起写
  if (stored && now - stored.lastUsedAt < USE_FLUSH_MS) return;
  const pending = unflushedUses.get(token.id) ?? 0;
  if (pending === 0) return;
  unflushedUses.delete(token.id);
  mine.set(token.id, now);
  const next: TokenUse = { count: (stored?.count ?? 0) + pending, lastUsedAt: now };
  try {
    await env.PIGEON_KV.put(TOKEN_USE + token.id, JSON.stringify(next));
  } catch (err) {
    unflushedUses.set(token.id, (unflushedUses.get(token.id) ?? 0) + pending);
    mine.delete(token.id);
    throw err;
  }
}

/** 给创建者看的样子。令牌明文从不出现在这里 */
export function tokenView(token: SendToken, use: TokenUse | null) {
  return {
    id: token.id,
    name: token.name,
    hint: token.hint,
    ...(token.maxLevel ? { max_level: token.maxLevel } : {}),
    ...(token.perMinute ? { per_minute: token.perMinute } : {}),
    disabled: Boolean(token.disabled),
    created_at: token.createdAt,
    count: use?.count ?? 0,
    ...(use ? { last_used_at: use.lastUsedAt } : {}),
  };
}

/** 给 /s/{令牌} 网页用：查令牌和通道，不读接收者 */
export async function lookupToken(
  env: Env,
  value: string,
): Promise<{ token: SendToken; channel: Channel } | null> {
  if (!isTokenFormat(value)) return null;
  const token = await readToken(env, await sha256(value));
  if (!token) return null;
  const channel = await getChannel(env, token.channelId);
  return channel ? { token, channel } : null;
}
