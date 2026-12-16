import { isValidId } from "../db";
import { fail, ok, tooMany } from "../respond";
import {
  endKeyGrace,
  KEY_GRACE_DAYS,
  KEY_RESTORES_PER_HOUR,
  restoreRetiredKey,
  RETIRED_TTL_SECONDS,
  retiredKeys,
  takeKeyRestoreQuota,
} from "../tokens";
import type { Env } from "../types";
import { readJSON, requireAuth, requireChannel } from "./account";

/**
 * 撤销更换、恢复旧地址。仅创建者。
 *
 *   GET  /account/{id}/channels/{cid}/key-status    30 天内换下来的地址：到哪天为止回「地址已停用」、最近一次提醒、能不能恢复
 *   POST /account/{id}/channels/{cid}/key-restore   { key } 或 { keys: [...] } —— 恢复成通道现在的地址
 *   DELETE /account/{id}/channels/{cid}/key-grace   「旧地址再用 7 天」提前结束：还在宽限里的旧地址现在就停用
 *
 * 刻意不放在 …/key 下面：还没更新的服务端（晚一步上线的大陆服务、没更新的自建）原先只看第五段是不是 key，
 * POST …/key/restore 会被当成「更换地址」，把用户刚换出来的新地址也换掉。新路径在老服务端上一定回 404，
 * App 遇到 404 或 405 就当服务端不支持，不显示撤销和恢复。…/key 后面多一段现在一律 404（见 index.ts）
 *
 * 能恢复的只有这个通道自己 30 天内换下来的推送地址，规矩见 tokens.ts restoreRefusal。
 * 不能自己指定一个新 key：好记的 key 也好猜
 */

/** 恢复之后，各处最长多久才都认新的地址：存储的缓存约一分钟 */
export const KEY_RESTORE_EFFECTIVE_SECONDS = 60;
/** 一次请求最多核对几个片段：每个都要读一次存储 */
const MAX_CANDIDATES = 6;
/** 粘贴来的东西最长看多少：推送地址带着标题正文也不会更长 */
const MAX_ADDRESS_LENGTH = 4096;

export const RESTORE_UNKNOWN_MESSAGE =
  "这不是这个通道 30 天内换下来的地址，没法恢复。请完整粘贴当初的推送地址；超过 30 天的、别的通道的地址都不行";
export const RESTORE_GROUP_MESSAGE = "这个通道升级成了群组，升级之前换下来的地址不能再恢复";

function decode(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/**
 * 地址路径里哪一段是 key：按入口的样子只取那一段。标题、正文、适配器名那几段一概不碰 ——
 * 原先取头两段和最后一段，/{key}/backup_failed/disk-95pct 这种英文标题正文也会被当成候选发上来
 *   /{key}/标题/正文、/{key}.send     第一段
 *   /hook/{key}/{适配器}、/mcp/{key}  第二段
 *   /open-apis/…、/api/…、/services/… 最后一段（群机器人格式，见 routes/robot.ts）
 *   /cgi-bin/…、/robot/…、/push、/send、/s/… 路径里没有 key（在查询串或 # 后面；/s/ 后面是发送令牌，不能恢复）
 */
export function pathKey(segments: string[]): string | undefined {
  const [head, second] = segments;
  switch (head) {
    case undefined:
      return undefined;
    case "hook":
    case "mcp":
      return second;
    case "open-apis":
    case "api":
    case "services":
      return segments.length > 1 ? segments[segments.length - 1] : undefined;
    case "cgi-bin":
    case "robot":
    case "push":
    case "send":
    case "s":
      return undefined;
    default:
      return head;
  }
}

/**
 * 粘贴来的一段文字里可能是 key 的片段：整段就是 key 的，原样；是个地址的，按 Pigeon 各种入口的样子找 ——
 * 路径里 key 所在的那一段（见 pathKey），?device_key= / ?key= / ?access_token=，网页发送页 /send# 后面的。
 * 别的一概不认，找不到返回空数组。
 * App 在本机做同样的事（AddressRestore.candidates），只把片段发上来：标题、正文和别的查询参数不出手机
 */
export function keyCandidates(input: unknown): string[] {
  if (typeof input !== "string") return [];
  const text = input.trim();
  if (!text || text.length > MAX_ADDRESS_LENGTH) return [];
  if (isValidId(text)) return [text];
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return [];
  }
  const found: string[] = [];
  for (const name of ["device_key", "key", "access_token"]) {
    const value = url.searchParams.get(name);
    if (value) found.push(value.trim());
  }
  const segments = url.pathname
    .split("/")
    .filter(Boolean)
    .map((s) => decode(s).replace(/\.send$/, ""));
  if (segments[0] === "send") {
    const fragment = /^[A-Za-z0-9_-]+/.exec(url.hash.slice(1))?.[0];
    if (fragment) found.push(fragment);
  }
  const fromPath = pathKey(segments);
  if (fromPath) found.push(fromPath);
  return [...new Set(found)].filter(isValidId);
}

/** GET …/key-status */
export async function handleKeyStatus(
  request: Request,
  env: Env,
  accountId: string,
  channelId: string,
): Promise<Response> {
  const auth = await requireAuth(request, env, accountId);
  if (auth instanceof Response) return auth;
  const channel = await requireChannel(env, auth, channelId, true);
  if (channel instanceof Response) return channel;
  return ok({
    retired: await retiredKeys(env, channel),
    restore_days: RETIRED_TTL_SECONDS / 86400,
    effective_within: KEY_RESTORE_EFFECTIVE_SECONDS,
    // 换地址时能让旧地址再用几天（POST …/key 带 grace_days）。App 凭它决定给不给这个选项：
    // 只有恢复、没有宽限的服务端不回这一项，App 就不提，免得说了「旧地址再用 7 天」、服务端却当场停用了
    grace_days: KEY_GRACE_DAYS,
  });
}

/**
 * DELETE …/key-grace —— 换地址时选了「旧地址再用 7 天」，提前结束：旧地址现在就停用，之后和别的换下来的地址一样
 * （回 410、每天提醒、30 天内能恢复，30 天从现在算）。服务改完了、或者发现地址其实泄露了时用。
 * 路径同样不在 …/key 下面：老服务端回 404。没有在宽限里的回 ended: false
 */
export async function handleEndKeyGrace(
  request: Request,
  env: Env,
  accountId: string,
  channelId: string,
): Promise<Response> {
  const auth = await requireAuth(request, env, accountId);
  if (auth instanceof Response) return auth;
  const channel = await requireChannel(env, auth, channelId, true);
  if (channel instanceof Response) return channel;
  const until = await endKeyGrace(env, channel);
  return ok({
    ended: until !== null,
    ...(until !== null ? { retired_until: until } : {}),
    effective_within: KEY_RESTORE_EFFECTIVE_SECONDS,
  });
}

/** POST …/key-restore */
export async function handleKeyRestore(
  request: Request,
  env: Env,
  accountId: string,
  channelId: string,
): Promise<Response> {
  const auth = await requireAuth(request, env, accountId);
  if (auth instanceof Response) return auth;
  const channel = await requireChannel(env, auth, channelId, true);
  if (channel instanceof Response) return channel;

  const body = await readJSON(request);
  const inputs = Array.isArray(body.keys) ? body.keys.slice(0, MAX_CANDIDATES) : [body.key ?? body.address];
  const candidates = [...new Set(inputs.flatMap(keyCandidates))].slice(0, MAX_CANDIDATES);
  if (candidates.length === 0) {
    return fail(400, "没认出地址：请粘贴完整的旧推送地址，例如 https://域名/xxxx", { reason: "bad_address" });
  }
  // 成不成都算一次：挡住拿各种地址来试的
  const wait = await takeKeyRestoreQuota(env, auth.id);
  if (wait > 0) {
    return tooMany(`恢复旧地址太频繁了：每小时最多 ${KEY_RESTORES_PER_HOUR} 次，请 ${Math.ceil(wait / 60)} 分钟后再试`, wait);
  }

  const result = await restoreRetiredKey(env, channel, candidates);
  if ("refused" in result) {
    await env.SECURITY?.audit(
      { action: "channel.key_restore", outcome: "denied", accountId: auth.id, channelId: channel.id, reasonCode: result.refused },
      env.SECURITY_CONTEXT,
    );
    return result.refused === "group"
      ? fail(403, RESTORE_GROUP_MESSAGE, { reason: "group_upgrade" })
      : fail(400, RESTORE_UNKNOWN_MESSAGE, { reason: "not_restorable" });
  }
  if (result.restored) {
    await env.SECURITY?.audit(
      { action: "channel.key_restore", outcome: "completed", accountId: auth.id, channelId: channel.id },
      env.SECURITY_CONTEXT,
    );
  }
  return ok({
    key: result.key,
    restored: result.restored,
    ...(result.restored ? { replaced_until: result.replacedUntil } : {}),
    effective_within: KEY_RESTORE_EFFECTIVE_SECONDS,
  });
}
