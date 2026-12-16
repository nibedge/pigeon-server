import { updateAccount } from "../db";
import {
  cancelMissedClear,
  clearMissed,
  deferMissedClear,
  forgetReceived,
  listMissed,
  MAX_MISSED_PER_DEVICE,
  MAX_RECEIPTS_PER_CALL,
  MISSED_PAGE_MAX,
  MISSED_TTL_SECONDS,
  parseReceipts,
} from "../missed";
import { allow } from "../ratelimit";
import { fail, ok, tooMany } from "../respond";
import type { Account, Device, Env } from "../types";
import { readJSON, requireAuth } from "./account";

/**
 * 离线补收的接口，只给 App 用（见 missed.ts）：
 *
 *   PUT    /account/{id}/devices/{token}/missed             打开：之后个人通道推给这台设备的消息另存一份，最多 72 小时
 *   DELETE /account/{id}/devices/{token}/missed             关掉：不再存，存着的当场删掉（过一会儿 cron 再删一遍）
 *   GET    /account/{id}/devices/{token}/missed?since=毫秒   取：发出时刻晚于 since 的，最早的在前
 *   POST   /account/{id}/devices/{token}/received           收到了：{ messages: [{ channel_id, id, sent_at }] }，服务端删掉这些
 *
 * {token} 和移除设备、实时活动的接口一样：完整的推送令牌，或者不少于 12 位的前缀。
 */

/** 同一台设备一分钟最多来这么多次（RL_ACCOUNT 的上限），取和报各算各的。App 回到前台一次各一下，够用 */
function limited(env: Env, account: Account, device: Device, kind: string): Promise<boolean> {
  return allow(env.RL_ACCOUNT, `missed:${kind}:${account.id}:${device.token.slice(0, 16)}`).then((ok) => !ok);
}

/** 按完整推送令牌或 ≥12 位前缀找本账号的设备，和移除设备同一个规矩 */
function findDevice(account: Account, token: string): Device | "none" | "ambiguous" {
  if (!token) return "none";
  const matches = account.devices.filter((d) => d.token === token || (token.length >= 12 && d.token.startsWith(token)));
  if (matches.length > 1) return "ambiguous";
  return matches[0] ?? "none";
}

const NOT_HERE = "这台设备不在账号里";
const AMBIGUOUS = "这个前缀对应了不止一台设备，请给出完整 token";
const TOO_OFTEN = "离线补收请求太频繁了，请过一分钟再试";

/** 打开、关掉之后回给 App 的：开没开、最多留多久、最多几条 */
function state(on: boolean): Record<string, unknown> {
  return { missed: on, keep_hours: MISSED_TTL_SECONDS / 3600, max_messages: MAX_MISSED_PER_DEVICE };
}

/** GET / PUT / DELETE /account/{id}/devices/{token}/missed */
export async function handleMissed(request: Request, env: Env, accountId: string, deviceToken: string): Promise<Response> {
  const method = request.method;
  if (method !== "GET" && method !== "PUT" && method !== "DELETE") return fail(405, "只支持 GET、PUT 或 DELETE");
  const auth = await requireAuth(request, env, accountId);
  if (auth instanceof Response) return auth;
  const device = findDevice(auth, deviceToken);
  if (device === "none") return fail(404, NOT_HERE);
  if (device === "ambiguous") return fail(400, AMBIGUOUS);
  if (await limited(env, auth, device, method === "GET" ? "get" : "set")) return tooMany(TOO_OFTEN);

  if (method === "GET") {
    const url = new URL(request.url);
    const since = Number(url.searchParams.get("since") ?? 0);
    const limit = Number(url.searchParams.get("limit") ?? MISSED_PAGE_MAX);
    const page = await listMissed(
      env,
      auth,
      device.token,
      Number.isFinite(since) && since > 0 ? since : 0,
      Number.isInteger(limit) && limit > 0 ? limit : MISSED_PAGE_MAX,
    );
    return ok({ missed: Boolean(device.missed), messages: page.messages, more: page.more, now: page.now });
  }

  // 改的是这台设备的一条记录。撞上账号记录每秒一次的写入上限时 updateAccount 重读再改（见 db.ts），
  // 那时按推送令牌重新找这台设备
  const onDevice = (account: Account, change: (d: Device) => boolean): boolean => {
    const found = account.devices.find((d) => d.token === device.token);
    return found ? change(found) : false;
  };

  if (method === "PUT") {
    // 已经开着就不写：App 每次回到前台都可能来核对一遍
    const { result: turnedOn } = await updateAccount(
      env,
      auth,
      (account) =>
        onDevice(account, (d) => {
          if (d.missed) return false;
          d.missed = Date.now();
          return true;
        }),
      (changed) => changed,
    );
    // 刚关掉又打开：关的时候记下的「过一会儿再删一遍」作废，不然重新打开之后存下的也被它删了
    if (turnedOn) await cancelMissedClear(env, auth.id, device.token);
    return ok(state(true));
  }

  await updateAccount(
    env,
    auth,
    (account) =>
      onDevice(account, (d) => {
        if (!d.missed) return false;
        delete d.missed;
        return true;
      }),
    (changed) => changed,
  );
  // 关掉之前存下的一并删掉，不等它们过期。别的机房里正在推的几条还会照旧存进来（读到的账号是关掉之前的）：
  // 过一会儿 cron 再删一遍（见 missed.ts deferMissedClear）
  const deleted = await clearMissed(env, auth.id, device.token);
  await deferMissedClear(env, auth.id, device.token);
  return ok({ ...state(false), deleted });
}

/** POST /account/{id}/devices/{token}/received */
export async function handleReceived(request: Request, env: Env, accountId: string, deviceToken: string): Promise<Response> {
  if (request.method !== "POST") return fail(405, "只支持 POST");
  const auth = await requireAuth(request, env, accountId);
  if (auth instanceof Response) return auth;
  const device = findDevice(auth, deviceToken);
  if (device === "none") return fail(404, NOT_HERE);
  if (device === "ambiguous") return fail(400, AMBIGUOUS);
  if (await limited(env, auth, device, "ack")) return tooMany(TOO_OFTEN);
  const body = await readJSON(request);
  if (!Array.isArray(body.messages)) return fail(400, `请求体要有 messages：[{ channel_id, id, sent_at }]，一次最多 ${MAX_RECEIPTS_PER_CALL} 条`);
  const removed = await forgetReceived(env, auth.id, device.token, parseReceipts(body));
  return ok({ removed });
}
