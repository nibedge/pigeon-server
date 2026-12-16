import { getAccount, isKvRateLimited, listEntries, sha256 } from "./db";
import { isGroupChannel } from "./group-security";
import type { Account, Channel, Device, Env } from "./types";

/**
 * 离线补收：手机关机、没信号、开着飞行模式的时候，APNs 只替每台设备留最后一条通知，之前的都丢了 ——
 * 历史里就缺了这几条，谁也不知道。开着「离线补收」的设备，服务端把个人通道推给它的每条消息另存一份，
 * 最多 72 小时：App 回到前台时来取（GET …/missed），收到了的报回来（POST …/received），服务端随即删掉。
 *
 * 每条一个键 `miss:{账号 id}:{设备摘要}:{消息摘要}`：
 *   值        推给这台设备的那份 APNs payload 原样（JSON）。端到端加密的消息里只有密文，和交给 APNs 的一样
 *   metadata  { at: 发出时刻（毫秒）, c: 通道 id }，撤回留下的再加 d: 1
 *   过期      72 小时；消息自己带 ttl、更早到期的，按它
 * 同一条消息（同通道同 id）的新一版、撤回都写同一把键：新一版顶掉旧的；撤回换成不带内容的撤回 payload，
 * 手机据此把离线期间被撤回的消息也从历史里删掉。哪一版更新只看发出时刻（毫秒）：同一毫秒的两版分不出先后，
 * 算同一版 —— 报收到其中一版，存着的那一版也删（App 那边也是同一毫秒的算收到过，见 OfflineCatchUp.merge）。
 *
 * 只存这些：个人通道（加入的群组、自己建的群都不存）；这台设备开着离线补收（Device.missed，旧版 App 从来不开）；
 * APNs 收下了（200）；发送方没关归档（isArchive=0 不存）；不是重复提醒的补发（原消息还在）、不是通知体检。
 * 每台设备最多 MAX_MISSED_PER_DEVICE 条，再来新的先删最早的。
 * 开过之后又装回旧版 App：存下的没人来取、没人报收到，到点自己过期，旧版照常收推送。
 *
 * 关掉、移除设备时当场删一遍，过一会儿 cron 再删一遍（见 deferMissedClear）：别的机房里正在推的那几条，
 * 读到的还是关掉之前的账号（KV 最多慢一分钟），会在第一遍之后又存进来，而 App 已经不会再来取、来报收到了。
 */
export const MISSED = "miss:";
/** 每条最多留多久（秒） */
export const MISSED_TTL_SECONDS = 72 * 3600;
/** 每台设备最多留几条。列的时候一页（1000）放得下，满了再来新的就删最早的 */
export const MAX_MISSED_PER_DEVICE = 200;
/** 一次最多取几条 */
export const MISSED_PAGE_MAX = 200;
/** 一次最多报几条「收到了」 */
export const MAX_RECEIPTS_PER_CALL = 500;
/** 列表里发现的已经不属于这个账号的通道（退出、删掉了）的条目，一次请求最多顺手删几条 */
const STALE_CLEANUP_PER_CALL = 50;
/** 每台开着离线补收的设备，推一条最多多花几个子请求：列一次、写一次、满了删一条（见 push.ts deliveryCost） */
export const MISSED_COST_PER_DEVICE = 3;
/** KV 同一个键每秒只能写一次：撞上了等这么久再试一次 */
const KV_WRITE_GAP_MS = 1100;

export interface MissedMeta {
  /** 发出时刻（毫秒）：同一条消息哪一版更新，靠它比 */
  at: number;
  /** 通道 id。退出、删掉的通道，存着的那些取的时候顺手删掉 */
  c: string;
  /** 1 = 撤回：值是不带内容的撤回 payload */
  d?: 1;
}

/** 推给一台设备的那一份 */
export interface MissedTarget {
  accountId: string;
  device: Device;
  payload: Record<string, unknown>;
}

/** 推给谁的哪台设备要另存一份：个人通道、开着离线补收的设备。群组（加入的、自己建的）一律不存 */
export function catchUpDevices(channel: Channel, recipients: Account[]): { accountId: string; device: Device }[] {
  if (channel.memberIds.length > 0 || isGroupChannel(channel)) return [];
  return recipients.flatMap((account) =>
    account.devices.filter((device) => Boolean(device.missed)).map((device) => ({ accountId: account.id, device })),
  );
}

/**
 * 推一条最多多花几个子请求（记进 push.ts deliveryCost）。只有个人通道存，个人通道只有一个接收者 ——
 * 多于一个人的就是群，不算
 */
export function missedCost(recipients: Pick<Account, "devices">[]): number {
  if (recipients.length !== 1) return 0;
  return MISSED_COST_PER_DEVICE * (recipients[0]?.devices.filter((d) => d.missed).length ?? 0);
}

/** 设备在键里只以推送令牌的摘要出现，令牌本身不进键名 */
async function deviceRef(token: string): Promise<string> {
  return (await sha256(`device\n${token}`)).slice(0, 20);
}

/** 消息 id 是发送方起的（什么字符都有、可以很长）：键里放通道和 id 的摘要 */
export async function messageRef(channelId: string, messageId: string): Promise<string> {
  return (await sha256(`${channelId}\n${messageId}`)).slice(0, 24);
}

async function devicePrefix(accountId: string, token: string): Promise<string> {
  return `${MISSED}${accountId}:${await deviceRef(token)}:`;
}

/** 剩下多久（秒）就该过期：72 小时，或者消息自己更早的到期时刻。不到一分钟（KV 最短的过期）返回 0：不存 */
export function missedTtl(sentAt: number, expiresAt: number | undefined, now = Date.now()): number {
  const until = Math.min(sentAt + MISSED_TTL_SECONDS * 1000, expiresAt ?? Infinity);
  const seconds = Math.floor((until - now) / 1000);
  return seconds >= 60 ? seconds : 0;
}

/** 等一秒再试一次：交给调用方放到回应之后去做（见 push.ts later），这一次推送不必等它 */
export type MissedRetry = () => Promise<void>;

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 推出去之后给每台开着离线补收的设备另存一份。出错只记日志、不抛：消息已经送到了，补收只是兜底。
 * 同一条消息已经存着更新的一版（或者撤回）就不写；满了先删最早的。
 * 返回撞上 KV 同键每秒一次上限的那几条的重试（同一个 id 一秒内连推两版时会这样）
 */
export async function storeMissed(
  env: Env,
  channelId: string,
  messageId: string,
  sentAt: number,
  expiresAt: number | undefined,
  targets: MissedTarget[],
  now = Date.now(),
): Promise<MissedRetry[]> {
  const ttl = missedTtl(sentAt, expiresAt, now);
  if (ttl === 0 || targets.length === 0) return [];
  const ref = await messageRef(channelId, messageId);
  const metadata: MissedMeta = { at: sentAt, c: channelId };
  const retries: MissedRetry[] = [];
  await Promise.all(targets.map(async (target) => {
    const prefix = await devicePrefix(target.accountId, target.device.token);
    const key = prefix + ref;
    const value = JSON.stringify(target.payload);
    try {
      const listed = await env.PIGEON_KV.list<MissedMeta>({ prefix, limit: 1000 });
      const others: { name: string; at: number }[] = [];
      for (const entry of listed.keys) {
        const at = entry.metadata?.at ?? 0;
        if (entry.name === key) {
          // 已经存着同一条消息更新的一版，或者它已经被撤回了：列表里看得到就不拿旧的盖回去
          if (at > sentAt) return;
        } else {
          others.push({ name: entry.name, at });
        }
      }
      // 满了：先删最早的，给这一条腾出位置。并发推送时列表可能稍旧，多出来的几条下一次再删
      if (others.length >= MAX_MISSED_PER_DEVICE) {
        others.sort((a, b) => a.at - b.at || (a.name < b.name ? -1 : 1));
        for (const victim of others.slice(0, others.length - MAX_MISSED_PER_DEVICE + 1)) {
          await env.PIGEON_KV.delete(victim.name);
        }
      }
      await env.PIGEON_KV.put(key, value, { expirationTtl: ttl, metadata });
    } catch (err) {
      if (!isKvRateLimited(err)) {
        console.error("离线补收存不进去", err);
        return;
      }
      retries.push(async () => {
        await pause(KV_WRITE_GAP_MS);
        try {
          const current = await env.PIGEON_KV.getWithMetadata<MissedMeta>(key);
          if ((current.metadata?.at ?? 0) > sentAt) return;
          await env.PIGEON_KV.put(key, value, { expirationTtl: missedTtl(sentAt, expiresAt), metadata });
        } catch (again) {
          console.error("离线补收重试也没存进去", again);
        }
      });
    }
  }));
  return retries;
}

/**
 * 撤回：存着的那条换成撤回本身（不带标题正文的那份 payload），72 小时。
 * 手机在线时撤回早就到了；离线期间撤回的，App 取的时候看到它，就把历史里的那条也删掉。
 * 到期撤回（reason=expired）不写：存着的那份本来就按到期时刻过期，手机也按 expires 自己清理
 */
export async function tombstoneMissed(
  env: Env,
  channelId: string,
  messageId: string,
  sentAt: number,
  targets: MissedTarget[],
): Promise<MissedRetry[]> {
  if (targets.length === 0) return [];
  const ref = await messageRef(channelId, messageId);
  const metadata: MissedMeta = { at: sentAt, c: channelId, d: 1 };
  const retries: MissedRetry[] = [];
  await Promise.all(targets.map(async (target) => {
    const key = (await devicePrefix(target.accountId, target.device.token)) + ref;
    const value = JSON.stringify(target.payload);
    const write = () => env.PIGEON_KV.put(key, value, { expirationTtl: MISSED_TTL_SECONDS, metadata });
    try {
      await write();
    } catch (err) {
      if (!isKvRateLimited(err)) {
        console.error("离线补收的撤回记号写不进去", err);
        return;
      }
      retries.push(async () => {
        await pause(KV_WRITE_GAP_MS);
        await write().catch((again) => console.error("离线补收的撤回记号重试也没写进去", again));
      });
    }
  }));
  return retries;
}

export interface MissedItem {
  /** 发出时刻（毫秒） */
  at: number;
  payload: Record<string, unknown>;
}

export interface MissedPage {
  messages: MissedItem[];
  /** 发出时刻晚于 since 的还有更多：拿最后一条的 at 当 since 再取 */
  more: boolean;
  /** 服务端此刻的时间（毫秒）。App 下一次拿它（往回留一点余量）当 since */
  now: number;
}

/**
 * 取一台设备存着的：发出时刻晚于 since 的，最早的在前，最多 limit 条。
 * 已经不在这个账号里的通道（退出了、删掉了）的条目不给，顺手删掉
 */
export async function listMissed(
  env: Env,
  account: Pick<Account, "id" | "channelIds">,
  token: string,
  since: number,
  limit: number,
  now = Date.now(),
): Promise<MissedPage> {
  const prefix = await devicePrefix(account.id, token);
  const channels = new Set(account.channelIds);
  const fresh: { name: string; at: number }[] = [];
  const stale: string[] = [];
  for (const entry of await listEntries<MissedMeta>(env, prefix)) {
    const meta = entry.metadata;
    if (!meta || typeof meta.at !== "number") continue;
    if (!channels.has(meta.c)) stale.push(entry.name);
    else if (meta.at > since) fresh.push({ name: entry.name, at: meta.at });
  }
  fresh.sort((a, b) => a.at - b.at || (a.name < b.name ? -1 : 1));
  const page = fresh.slice(0, Math.max(1, Math.min(limit, MISSED_PAGE_MAX)));
  const values = await Promise.all(page.map((entry) => env.PIGEON_KV.get(entry.name)));
  const messages: MissedItem[] = [];
  page.forEach((entry, i) => {
    const raw = values[i];
    // 列出来之后、读之前被删掉了（App 刚报了收到、过期了）：跳过
    if (raw === null || raw === undefined) return;
    try {
      const payload = JSON.parse(raw) as unknown;
      if (payload && typeof payload === "object" && !Array.isArray(payload)) {
        messages.push({ at: entry.at, payload: payload as Record<string, unknown> });
      }
    } catch {
      // 坏了的值不给，等它过期
    }
  });
  for (const name of stale.slice(0, STALE_CLEANUP_PER_CALL)) {
    await env.PIGEON_KV.delete(name).catch(() => undefined);
  }
  return { messages, more: fresh.length > page.length, now };
}

/** App 报回来的一条：哪个通道的哪条消息、收到的是哪一版（发出时刻） */
export interface Receipt {
  channelId: string;
  messageId: string;
  at: number;
}

/** 从请求体里认出收据：{ messages: [{ channel_id, id, sent_at }] }。认不出的条目跳过，最多 MAX_RECEIPTS_PER_CALL 条 */
export function parseReceipts(body: Record<string, unknown>): Receipt[] {
  const list = Array.isArray(body.messages) ? body.messages : [];
  const receipts: Receipt[] = [];
  for (const raw of list.slice(0, MAX_RECEIPTS_PER_CALL)) {
    if (!raw || typeof raw !== "object") continue;
    const item = raw as Record<string, unknown>;
    const channelId = item.channel_id;
    const messageId = item.id;
    const at = typeof item.sent_at === "string" ? Number(item.sent_at) : item.sent_at;
    if (typeof channelId !== "string" || !channelId || channelId.length > 64) continue;
    if (typeof messageId !== "string" || !messageId || messageId.length > 1024) continue;
    if (typeof at !== "number" || !Number.isFinite(at) || at <= 0) continue;
    receipts.push({ channelId, messageId, at });
  }
  return receipts;
}

/**
 * 收到了：删掉这些。只删不晚于报来那一版的 —— 报的是旧的一版，之后又存进来的新一版、撤回记号留着。
 * 返回删了几条
 */
export async function forgetReceived(env: Env, accountId: string, token: string, receipts: Receipt[]): Promise<number> {
  if (receipts.length === 0) return 0;
  const prefix = await devicePrefix(accountId, token);
  const stored = new Map<string, number>();
  for (const entry of await listEntries<MissedMeta>(env, prefix)) {
    stored.set(entry.name, typeof entry.metadata?.at === "number" ? entry.metadata.at : 0);
  }
  if (stored.size === 0) return 0;
  const doomed = new Set<string>();
  for (const receipt of receipts) {
    const key = prefix + (await messageRef(receipt.channelId, receipt.messageId));
    const at = stored.get(key);
    if (at !== undefined && at <= receipt.at) doomed.add(key);
  }
  for (const key of doomed) await env.PIGEON_KV.delete(key);
  return doomed.size;
}

/** 关掉离线补收、设备移出账号：这台设备存着的全删。返回删了几条 */
export async function clearMissed(env: Env, accountId: string, token: string): Promise<number> {
  return clearPrefix(env, await devicePrefix(accountId, token));
}

/** 前缀底下的删掉；给了 before 的只删发出时刻早于它的（没记时刻的也删） */
async function clearPrefix(env: Env, prefix: string, before = Infinity): Promise<number> {
  const names = (await listEntries<MissedMeta>(env, prefix))
    .filter((entry) => !(typeof entry.metadata?.at === "number" && entry.metadata.at >= before))
    .map((entry) => entry.name);
  for (const name of names) await env.PIGEON_KV.delete(name);
  return names.length;
}

/**
 * 「过一会儿再删一遍」的标记：`missclear:{账号 id}:{设备摘要}`（删账号时是 `missclear:{账号 id}`，整个账号），
 * 值为空，metadata { at: 记下的时刻 }。
 * 只有 id 和摘要，不含内容；cron 清完就删，最长留 MISSED_CLEAR_TTL_SECONDS
 */
export const MISSED_CLEAR = "missclear:";
/**
 * 拿着关掉之前的账号推的那几条，发出时刻都在记下标记之后这么久以内：KV 的缓存最多慢一分钟，
 * 再留半分钟给读完账号到发出之间。第二遍只删这段时间以内发出的，晚于它的不可能是晚到的那几条
 */
export const MISSED_STALE_WINDOW_MS = 90_000;
/**
 * 记下之后至少等这么久再删第二遍：上面那段时间里发出的都写完了（推完才存），
 * 再等 KV 的列表最多慢的一分钟 —— 别的机房刚写进来的要过一会儿才列得出来，第一遍之后标记就删了
 */
export const MISSED_CLEAR_DELAY_MS = 150_000;
/** cron 5 分钟一轮，一轮额度不够还会顺延：标记留半小时，够它赶上好几轮 */
const MISSED_CLEAR_TTL_SECONDS = 30 * 60;

interface MissedClearMeta {
  at: number;
}

async function clearMarker(accountId: string, token: string): Promise<string> {
  return `${MISSED_CLEAR}${accountId}:${await deviceRef(token)}`;
}

async function putClearMarker(env: Env, key: string, now: number): Promise<void> {
  try {
    const metadata: MissedClearMeta = { at: now };
    await env.PIGEON_KV.put(key, "", { expirationTtl: MISSED_CLEAR_TTL_SECONDS, metadata });
  } catch (err) {
    console.error("离线补收记不下第二遍删除", err);
  }
}

/**
 * 关掉离线补收、移除设备之后：记下这台设备，cron 过一会儿再删一遍（见文件开头）。
 * 写不进去只记日志：第一遍已经删过了，漏网的最多 72 小时自己过期
 */
export async function deferMissedClear(env: Env, accountId: string, token: string, now = Date.now()): Promise<void> {
  await putClearMarker(env, await clearMarker(accountId, token), now);
}

/** 删账号：整个账号记一个 `missclear:{账号 id}`，cron 过一会儿把 miss:{账号 id}: 底下的再删一遍 */
export async function deferAccountMissedClear(env: Env, accountId: string, now = Date.now()): Promise<void> {
  await putClearMarker(env, `${MISSED_CLEAR}${accountId}`, now);
}

/** 又打开了：之前记下的第二遍删除作废，不然会把重新打开之后存下的也删掉 */
export async function cancelMissedClear(env: Env, accountId: string, token: string): Promise<void> {
  await env.PIGEON_KV.delete(await clearMarker(accountId, token)).catch((err) => console.error("离线补收的第二遍删除撤不掉", err));
}

/** 这台设备眼下开着离线补收的话，是什么时候打开的（Device.missed）；没开、不在账号里、账号没了返回 undefined */
async function enabledAt(env: Env, accountId: string, ref: string): Promise<number | undefined> {
  const account = await getAccount(env, accountId);
  for (const device of account?.devices ?? []) {
    if (typeof device.missed === "number" && (await deviceRef(device.token)) === ref) return device.missed;
  }
  return undefined;
}

/**
 * cron（补发提醒那一轮，见 push.ts runReminders）：记下满 MISSED_CLEAR_DELAY_MS 的设备，存着的再删一遍，删完去掉标记。
 * 单台设备的只删记下之后 MISSED_STALE_WINDOW_MS 以内发出的；这台之后又打开了的，只删打开之前发出的 ——
 * KV 的列表也会慢：又打开时撤掉的标记，别的机房可能还列得出来，不能拿它把重新打开之后存下的删了。
 * 这里读到的账号也可能是旧的、看不出又打开了：那它是一分钟以内才打开的，已经晚过那段时间（DELAY 比 WINDOW 多出一分钟），
 * 打开之后存下的本来就不在要删的范围里。删账号的整个账号都删。
 * used 是这一轮已经用了多少子请求，到了 limit 就停，剩下的下一轮再做。返回删了几条
 */
export async function runMissedClears(env: Env, used: () => number, limit: number, now = Date.now()): Promise<number> {
  const due = (await listEntries<MissedClearMeta>(env, MISSED_CLEAR)).flatMap((entry) => {
    const at = entry.metadata?.at;
    return typeof at === "number" && now - at >= MISSED_CLEAR_DELAY_MS ? [{ name: entry.name, at }] : [];
  });
  let deleted = 0;
  for (const entry of due) {
    if (used() >= limit) break;
    const rest = entry.name.slice(MISSED_CLEAR.length);
    const [accountId = "", ref] = rest.split(":");
    let before = Infinity;
    if (ref) {
      before = entry.at + MISSED_STALE_WINDOW_MS;
      const enabled = await enabledAt(env, accountId, ref);
      if (enabled !== undefined && enabled >= entry.at) before = Math.min(before, enabled);
    }
    deleted += await clearPrefix(env, `${MISSED}${rest}:`, before);
    await env.PIGEON_KV.delete(entry.name);
  }
  return deleted;
}
