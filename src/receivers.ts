import { isMuted } from "./db";
import { isQuietNow } from "./policy";
import type { Account, Channel } from "./types";

/**
 * 接收方自己的控制：一条消息推给一群人时，每个人按自己的设置各拿一版。
 *
 * 通道的设置（免打扰时段、去重）由创建者定、对所有人一样；这里的每一项只影响这个人自己：
 * - 免打扰（prefs.mutes）：到他这里降成静默，不丢
 * - 最低提醒级别（prefs.minLevel）：低于它的降成静默。值班的人把生产告警群设成「时效性」，平常的播报就不再吵他
 * - 紧急授权（prefs.critical）：别人的群发来的 critical，只有他自己允许了才突破免打扰；
 *   没允许就按时效性送，免打扰、通道的免打扰时段照样管它
 * - 分组设置（prefs.groups）：推送带了 group，这个分组他设了免打扰（还没到点）或者「只静默送达」，到他这里降成静默，
 *   和通道免打扰一个规矩（能突破的 critical 照响）。只靠 App 的通知扩展照办的话，没升级的、还没同步到这条设置的设备
 *   照样响，离线补收存着的也是要响的那一版。服务端投递时就分好，他所有的设备、补收回来的都是静默的
 *
 * 原先 critical 对谁都突破免打扰：群主、或者任何拿到推送地址的人写一个 level=critical，就能把已经把群
 * 设成免打扰的成员吵醒，成员没法拒绝。会不会被一个群在半夜叫醒，该由被叫醒的人说了算。
 * 自己建的通道不受影响：地址是自己给出去的，critical 照旧突破自己的免打扰。
 */

/**
 * 每个人拿到的那一版：
 * - asis   原样
 * - capped critical 降成时效性（没授权的人）
 * - quiet  静默（免打扰、这个分组免打扰或只静默送达、低于最低级别）
 */
export type Tier = "asis" | "capped" | "quiet";

/** 级别的高低。认不出的（没写、拼错）按 active 算 —— buildPayload 对认不出的级别不写 interruption-level，系统按普通送 */
const LEVEL_RANK = new Map<string, number>([
  ["passive", 0],
  ["active", 1],
  ["timesensitive", 2],
  ["time-sensitive", 2],
  ["critical", 3],
]);

export function levelRank(level?: string): number {
  return LEVEL_RANK.get((level ?? "").toLowerCase()) ?? 1;
}

export function isCritical(level?: string): boolean {
  return levelRank(level) === 3;
}

export interface TierContext {
  now: number;
  /** 这条消息的分组设置键（见 groupSettingKey）。没带 group、分组名只在密文里的没有 */
  groupKey?: string;
}

/**
 * 分组名首尾去掉的空白：和 App 的 GroupSettings.normalizedGroup（Swift 的 whitespacesAndNewlines）去掉的是同一组字符。
 * 不用 String.prototype.trim()：它多去 U+FEFF，少去 U+0085、U+200B，两边算出的键就对不上。
 * 两边对得上靠共用样例 test/fixtures/group-keys.json（App 的 Tests/GroupSettingsTests.swift 读同一份）
 */
const GROUP_EDGE_SPACE = new Set([
  // 制表、换行、垂直制表、换页、回车，空格，U+0085 下一行，U+00A0 不换行空格，U+1680 欧甘空格
  0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x20, 0x85, 0xa0, 0x1680,
  // U+2000 到 U+200B 各种宽度的空格（含零宽空格），行分隔符、段分隔符，窄不换行空格，数学空格，全角空格
  0x2000, 0x2001, 0x2002, 0x2003, 0x2004, 0x2005, 0x2006, 0x2007, 0x2008, 0x2009, 0x200a, 0x200b,
  0x2028, 0x2029, 0x202f, 0x205f, 0x3000,
]);

export function normalizeGroupName(group: string): string {
  // 打头的一个 U+FEFF：iOS 解 JSON（JSONSerialization，App 读到的 payload、共用样例都经过它）当字节序标记吃掉，
  // App 手里的分组名就没有它。只吃一个、只在最前面，和它一样。U+FEFF 本身不算空白
  let start = group.charCodeAt(0) === 0xfeff ? 1 : 0;
  // 下面这些都在 BMP 里，按 UTF-16 码元比就行
  let end = group.length;
  while (start < end && GROUP_EDGE_SPACE.has(group.charCodeAt(start))) start++;
  while (end > start && GROUP_EDGE_SPACE.has(group.charCodeAt(end - 1))) end--;
  return group.slice(start, end);
}

/**
 * 分组设置的键（prefs.groups 的键）：「通道 id:摘要」，摘要是 SHA-256(UTF-8(通道 id + U+001F + 分组名)) 的前 16 字节，
 * 32 个小写十六进制。分组名去掉首尾空白，区分大小写，不做 Unicode 规范化。
 * 和 App 的 GroupSettings.key 一字不差（两边共用的样例：test/fixtures/group-keys.json）。只有空白的分组名没有键
 */
export async function groupSettingKey(channelId: string, group: string): Promise<string | undefined> {
  const name = normalizeGroupName(group);
  if (!name) return undefined;
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${channelId}\u001f${name}`));
  const hex = [...new Uint8Array(digest).slice(0, 16)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `${channelId}:${hex}`;
}

/** 这个人此刻把这个分组压成静默了吗：免打扰还没到点（0 = 一直），或者设了只静默送达 */
export function silencesGroup(account: Pick<Account, "prefs">, groupKey: string | undefined, now: number): boolean {
  if (!groupKey) return false;
  const setting = account.prefs?.groups?.[groupKey];
  if (!setting) return false;
  if (setting.quiet === true) return true;
  const until = setting.mute;
  return typeof until === "number" && (until === 0 || until > now);
}

/** 这批接收者里有没有人设过分组设置：没有就不必为这条消息算摘要 */
export function anyGroupSettings(recipients: Pick<Account, "prefs">[]): boolean {
  return recipients.some((account) => account.prefs?.groups !== undefined);
}

/** 这个人能不能被这个通道的 critical 突破免打扰：自己建的通道能；加入的群要他自己允许过 */
export function allowsCritical(account: Pick<Account, "id" | "prefs">, channel: Pick<Channel, "id" | "ownerId">): boolean {
  return account.id === channel.ownerId || account.prefs?.critical?.[channel.id] === true;
}

/**
 * 这个人拿哪一版。level 是过完通道策略之后的级别：通道正在免打扰时段的话，普通消息到这里已经是 passive 了；
 * critical 在那一步被放过（见 policy.ts applyPolicy），没授权的人在这里补上
 */
export function tierFor(
  account: Pick<Account, "id" | "prefs">,
  channel: Pick<Channel, "id" | "ownerId" | "policy">,
  level: string | undefined,
  ctx: TierContext,
): Tier {
  const critical = isCritical(level);
  if (critical && allowsCritical(account, channel)) return "asis";
  // 分组免打扰、只静默送达和通道免打扰一个规矩：能突破的 critical 上面已经放过去了，没授权的也压成静默 ——
  // 降成时效性送过去，App 照样按分组设置把它压成静默（它只放过级别是 critical 的），这里先办了，补收的、别的设备也一样
  if (isMuted(account, channel.id, ctx.now) || silencesGroup(account, ctx.groupKey, ctx.now)) return "quiet";
  if (critical) {
    const quietHours = channel.policy?.quietHours;
    if (quietHours && isQuietNow(quietHours, new Date(ctx.now))) return "quiet";
    // 降成时效性之后，谁的最低级别都拦不住它：它本来就是紧急，「只提醒紧急的」也放它过去
    return "capped";
  }
  // 已经是静默的不必再「降」：不然 muted 里会把本来就不响的消息也算进去
  const floor = account.prefs?.minLevel?.[channel.id];
  const rank = levelRank(level);
  if (floor && rank > 0 && rank < levelRank(floor)) return "quiet";
  return "asis";
}

/**
 * 只因为分组设置（免打扰、只静默送达）才静默的人：没有这条分组设置时他拿哪一版（asis / capped）。
 * 别的原因本来就静默的（通道免打扰、最低级别、通道免打扰时段里没授权的紧急）、分组没压他的，是 undefined。
 * 他那一份照样静默，只是另带原本那一版的样子（push.ts groupQuietPayload 的 ring）：
 * 历史里记原本的级别；这台设备刚在本机「恢复提醒」、服务端还没跟上时（改动还在路上，存储缓存最多约一分钟），App 照它响回来
 */
export function groupOnlyTier(
  account: Pick<Account, "id" | "prefs">,
  channel: Pick<Channel, "id" | "ownerId" | "policy">,
  level: string | undefined,
  ctx: TierContext,
): "asis" | "capped" | undefined {
  if (!silencesGroup(account, ctx.groupKey, ctx.now)) return undefined;
  const without = tierFor(account, channel, level, { now: ctx.now });
  return without === "quiet" ? undefined : without;
}

/** 按每个人的设置把接收者分成三拨。每拨各推一版，见 push.ts deliver */
export function splitRecipients(
  recipients: Account[],
  channel: Pick<Channel, "id" | "ownerId" | "policy">,
  level: string | undefined,
  ctx: TierContext,
): Record<Tier, Account[]> {
  const split: Record<Tier, Account[]> = { asis: [], capped: [], quiet: [] };
  for (const account of recipients) split[tierFor(account, channel, level, ctx)].push(account);
  return split;
}
