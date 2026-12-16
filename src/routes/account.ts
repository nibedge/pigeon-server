import { isGroupChannel, requireGroupIdentity, authorizeChannelInteraction, eligibleRecipients, SecurityGateError } from "../group-security";
import {
  addChannel,
  authenticate,
  blockOwner,
  claimAck,
  clearDeadToken,
  clearRemovedDevice,
  createAccount,
  deleteAccount,
  createInvite,
  deleteChannel,
  displayName,
  fileReport,
  getAccount,
  getChannel,
  getModChannelId,
  getPushStat,
  getPushStats,
  isBlocked,
  isRemovedDevice,
  isValidId,
  joinChannel,
  leaveChannel,
  listChannels,
  markRemovedDevice,
  MAX_MEMBERS,
  newId,
  patchPrefs,
  pushStatOf,
  putAccount,
  putChannel,
  recipientsOf,
  promoteGroupChannel,
  removeMember,
  replacePrefs,
  REPORT_REASONS,
  roleOf,
  rotateChannelKey,
  sanitizePrefs,
  unblockOwner,
  updateAccount,
  upsertDevice,
  type PushStat,
} from "../db";
import { pushToDevice } from "../apns";
import { readBodyText } from "../body";
import {
  ackSigValid,
  ban,
  forgetGroup,
  getGroupState,
  isBanned,
  liveInvites,
  moderatorNotice,
  openInvite,
  recordInvite,
  REPORTS_PER_HOUR,
  revokeAllInvites,
  revokeInvite,
  saveGroupState,
  takeReportQuota,
  unban,
} from "../groups";
import { admitDevice, allowIp, forgetAccountDevices } from "../guard";
import { forgetTokens, keyGracePlan, markGroupUpgrade, retireKey } from "../tokens";
import { parsePolicy, requestedBurstSwitch, suspensionRejection } from "../policy";
import { announceAck, buildPayload, cancelRepeat, defaultParamValue, deliver, PARAM_KEYS, pushHeaders } from "../push";
import { saidBy, serverMessage } from "../servertext";
import { onAckCallback } from "../receipts";
import { clearMissed, deferAccountMissedClear, deferMissedClear } from "../missed";
import { defaultsRejection, MAX_DEFAULT_VALUE } from "../actions";
import { publicOrigin } from "../entrances";
import { allow } from "../ratelimit";
import { fail, ok, tooMany } from "../respond";
import {
  cancelWatchRepeats,
  countWatches,
  createWatch,
  deleteWatch,
  getWatch,
  listWatches,
  MAX_WATCHES,
  parseWatchInput,
} from "../watch";
import type { Account, ApnsEnv, Channel, Device, Env, PushParams, Report, Watch } from "../types";
import { watchDetails } from "../watchview";
import { withStorageMutation } from "../mutation";
import { isWristRegistration, parseWrist, probeWrist, pruneWrists, removeWrist, upsertWrist, WRIST_FULL, WRIST_MAINLAND, WRIST_TOKEN_INVALID, wristView } from "../wrist";

/** 一个账号最多创建或加入的通道数 */
const MAX_CHANNELS = 100;
/** 显示名上限。它会出现在别人的通知标题里，太长会把正文挤没 */
const MAX_NAME = 20;
const DEFAULT_KEYS = new Set<string>(PARAM_KEYS);
/**
 * 老版 App 不认识的通道默认值：它整份交 defaults 时压根不带这几项（见 handleUpdateChannel）。
 * 以后再加老版 App 不认识的默认参数也加进来
 */
export const DEFAULTS_KEPT_ON_REPLACE = ["live", "callback", "actions"] as const;

interface DeviceInput {
  device_token?: string;
  environment?: string;
  device_name?: string;
  /** 这一版 App 认得的推送（见 DEVICE_FEATURES）。旧版 App 不带 */
  supports?: unknown;
}

/**
 * 登记设备时 App 可以报的、旧版 App 不认得的推送（Device.supports）。别的一律不存：
 * - expiry：到期撤回（reason=expired）。认得它的 App 到点只拿掉过期的，收藏的、稍后处理的留着；
 *   1.1 (155) 把它当成发送方撤回，连收藏的一起删，所以只推给报了它的设备（见 push.ts runExpiries）
 * - httpmedia：自己建的通道里 http 的图片、图标、链接铃声原样加载（App 开了 ATS 的 NSAllowsArbitraryLoads）。
 *   1.1 (155) 只加载 https 的图片（局域网的 http 也不加载）、不播链接铃声：推给它的公网 http 地址换成 https，
 *   局域网的、链接铃声在响应的 warnings 里告诉发送方（见 push.ts payloadForDevice、legacyMediaWarnings）
 */
export const DEVICE_FEATURES = ["expiry", "httpmedia"] as const;

function parseDevice(input: DeviceInput): Device | string {
  const token = (input.device_token ?? "").trim();
  if (!token) return "缺少 device_token —— App 向 APNs 注册后拿到的那个值";
  // APNs token 长度会变，但不该这么长，也不该含非十六进制字符
  if (token.length > 200 || !/^[A-Za-z0-9]+$/.test(token)) {
    return "device_token 格式不对";
  }
  // 不申报就按 production：正式发布的包占绝大多数，而把生产设备误判成
  // sandbox 会让真实用户彻底收不到推送，反过来只影响开发期调试。
  const env: ApnsEnv =
    (input.environment ?? "").toLowerCase() === "sandbox" ? "sandbox" : "production";
  const name = (input.device_name ?? "").trim().slice(0, 40) || "未命名设备";
  const declared = Array.isArray(input.supports) ? input.supports : [];
  const supports: string[] = DEVICE_FEATURES.filter((feature) => declared.includes(feature));
  return { token, env, name, addedAt: Date.now(), ...(supports.length > 0 ? { supports } : {}) };
}

/**
 * 读 JSON 请求体。和推送入口一样封顶 64 KB，超了抛 BodyTooLarge，由顶层回 413（见 index.ts）。
 * 原先直接 request.json()：不用登录的 POST /account 塞一个几十 MB 的 JSON，就能把这个 isolate 的内存撑爆，
 * 同一个 isolate 上别人的推送一起失败
 */
export async function readJSON(request: Request): Promise<Record<string, unknown>> {
  const text = await readBodyText(request);
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** stat 是这个通道在 stat: 里的推送统计（见 db.ts recordPushStat）；刚建的通道还没有 */
function channelView(channel: Channel, viewerId: string, stat?: PushStat | null) {
  const role = roleOf(channel, viewerId);
  const pushes = pushStatOf(channel, stat);
  const view = {
    id: channel.id,
    name: channel.name,
    icon: channel.icon,
    role,
    member_count: channel.memberIds.length + 1,
    defaults: channel.defaults,
    policy: channel.policy,
    count: pushes.count,
    last_push_at: pushes.lastPushAt,
    created_at: channel.createdAt,
    // 停用状态两种身份都看得到：群主要知道为什么推不进去，成员要知道为什么不响了
    ...(channel.suspended ? { suspended: true } : {}),
    // 作为群建的：成员还没加入时，App 也要把它放在群组里
    ...((channel.group || channel.scope === "group") ? { group: true } : {}),
    // 不再给 member_send：群组只接收推送。旧记录上留着的 memberSend 也不给 —— 1.1 (155) 的 App 据此给成员显示发消息的入口
    // 加密密钥换过才给版本号（没有 = 1）。只是个数字，不是秘密；旧版 App 不认识，忽略
    ...(channel.e2eVersion && channel.e2eVersion > 1 ? { e2e_version: channel.e2eVersion } : {}),
  };
  // key 是推送凭据。成员只接收，不给他看 —— 否则任何成员都能冒用这个地址
  // 往群里推消息，「只有创建者能管理这个地址」就成了空话。
  if (role === "owner") return { ...view, key: channel.key };
  // 换群密钥的包裹只给在册成员：他们拿手里的旧密钥解开、换上新的（见 handleRotateE2eKey）。
  // 群主的设备由主密钥直接派生，用不着；被移出的人看不到这个通道，也就拿不到
  return channel.e2eSteps?.length
    ? { ...view, e2e_steps: channel.e2eSteps.map((s) => ({ v: s.v, wrapped: s.w })) }
    : view;
}

/** 对外只暴露必要字段 —— secretHash 绝不能出现在任何响应里 */
async function accountView(env: Env, account: Account) {
  const channels = await listChannels(env, account);
  const stats = await getPushStats(env, channels.map((c) => c.id));
  const visible = new Set(channels.map((c) => c.id));
  const identity = env.SECURITY ? await env.SECURITY.identityStatus(account.id) : undefined;
  return {
    ...(identity ? { identity: { verified: identity.verified, suspended: identity.suspended, method: identity.method, verified_at: identity.verifiedAt, phone_suffix: identity.phoneSuffix, policy_version: identity.policyVersion } } : {}),
    account_id: account.id,
    name: account.name,
    prefs: account.prefs ?? {},
    // 这台服务端存、也照办接收方的规则（prefs.groups、levelSounds、channelSoundsFirst）。新版 App 凭它认，不再从回来的偏好里猜：
    // 补丁里的条目被清洗掉（免打扰按服务端的钟已经到点、通道已经不在账号里）时偏好里一项都不剩，猜的话会把这台服务端当成不支持
    receiver_rules: true,
    // 只回还在列表里的通道的密钥；已经退出的群，它的密钥没有理由再发给设备
    wrapped_keys: Object.fromEntries(
      Object.entries(account.wrappedKeys ?? {}).filter(([id]) => visible.has(id)),
    ),
    e2e_fingerprint: account.e2eFingerprint,
    blocked: (account.blocked ?? []).map((b) => ({ account_id: b.id, name: b.name, at: b.at })),
    terms_accepted_at: account.termsAcceptedAt,
    devices: account.devices.map((d) => ({
      // token 只回前 12 位：足够认出是哪台，又不至于把可用凭据摊在响应里
      token_prefix: d.token.slice(0, 12),
      environment: d.env,
      name: d.name,
      added_at: d.addedAt,
      // 登记了实时活动的开始令牌：只回前 12 位，App 据此核对服务端记着的是不是本机现在这个（见 live.ts）
      ...(d.activityStartToken ? { activity_start_token_prefix: d.activityStartToken.slice(0, 12) } : {}),
      // 开着离线补收（见 missed.ts）。没开、旧 App 登记的设备没有这个字段
      ...(d.missed ? { missed: true } : {}),
    })),
    // 替 iPhone 登记了的 Apple Watch（见 wrist.ts）。没有就不带这个字段：旧版 App 看到的响应和原来一样
    ...(account.wrists?.length ? { wrists: wristView(account) } : {}),
    channels: channels.map((c) => channelView(c, account.id, stats.get(c.id))),
  };
}

/**
 * 请求里带了 accept_terms: true 就记下「同意了使用条款」。只记第一次。
 * 返回这次有没有新记上 —— 调用方据此决定要不要多写一次账号。不带也放行：旧版 App 不知道这个字段
 */
function acceptTerms(account: Account, body: Record<string, unknown>): boolean {
  if (body.accept_terms !== true || account.termsAcceptedAt) return false;
  account.termsAcceptedAt = Date.now();
  return true;
}

/** 从 Authorization: Bearer 里取出 secret 并验明账号 */
export async function requireAuth(
  request: Request,
  env: Env,
  accountId: string,
): Promise<Account | Response> {
  const header = request.headers.get("authorization") ?? "";
  const secret = header.toLowerCase().startsWith("bearer ") ? header.slice(7).trim() : "";
  if (!secret) return fail(401, "缺少 Authorization: Bearer <secret>");
  if (!isValidId(accountId)) return fail(400, "account id 格式不对");

  const account = await authenticate(env, accountId, secret);
  // 账号不存在和 secret 不对回同一个错，免得把「这个 id 存在」这件事漏出去
  if (!account) return fail(401, "账号不存在或凭据不正确");
  if (env.SECURITY_CONTEXT) env.SECURITY_CONTEXT.actorId = account.id;
  if (env.SECURITY) {
    const identity = await env.SECURITY.identityStatus(account.id);
    const path = new URL(request.url).pathname;
    const retryDeletion = identity.deleting && request.method === "DELETE" && path === `/account/${accountId}`;
    if ((identity.accountKnown !== true || identity.lifecycle !== "active") && !retryDeletion) return fail(403, "账号安全状态不可用，请联系支持", { reason: "account_unavailable" });
    const mayAccessWhileSuspended = request.method === "GET" || request.method === "DELETE" || /\/reports(?:\/|$)|\/report$|\/block$/.test(path);
    if (identity.suspended && !mayAccessWhileSuspended) {
      await env.SECURITY.audit({ action: "account.authorization", outcome: "denied", accountId: account.id, reasonCode: "account_suspended" }, env.SECURITY_CONTEXT);
      return fail(403, "账号的发布权限已暂停，可在举报反馈或支持页面申请复核");
    }
  }
  return account;
}

/** 载入通道并核对调用者的身份。创建者专属的操作传 needOwner */
export async function requireChannel(
  env: Env,
  account: Account,
  channelId: string,
  needOwner: boolean,
): Promise<Channel | Response> {
  if (!isValidId(channelId)) return fail(400, "通道 id 格式不对");
  const channel = await getChannel(env, channelId);
  const role = channel ? roleOf(channel, account.id) : null;
  // 不存在和无权查看回同一个 404 —— 否则就能拿任意 id 探测别人的通道是否存在
  if (!channel || !role) return fail(404, "没有这个通道");
  if (needOwner && role !== "owner") return fail(403, "只有通道的创建者能做这个操作");
  return channel;
}

// ── 账号与设备 ──────────────────────────────────────────────────────

/**
 * POST /account —— 新建账号并登记第一台设备。
 * secret 只在这里返回一次，服务端只留 SHA-256。
 */
export async function handleCreateAccount(request: Request, env: Env): Promise<Response> {
  // 建账号不要凭据：按来源 IP 限流，挡住成批注册
  if (!(await allowIp(env.RL_IP, request, "acct"))) {
    return tooMany("注册太频繁了，请过一分钟再试");
  }
  const body = await readJSON(request);
  const device = parseDevice(body);
  if (typeof device === "string") return fail(400, device);
  const registration = env.SECURITY ? await env.SECURITY.registration(body, env.SECURITY_CONTEXT) : undefined;
  if (registration instanceof Response) return registration;
  // 这个推送令牌得是真的、属于本 App，而且这台设备挂的账号还没到上限（见 guard.ts）
  const admission = await admitDevice(env, device, null);
  if (typeof admission === "string") return fail(400, admission);
  const { account, secret } = await createAccount(env, device);
  if (env.SECURITY) {
    try {
      if (registration) {
        await env.SECURITY.bindIdentity(account.id, registration);
        await env.SECURITY.audit({ action: "account.created", outcome: "completed", accountId: account.id }, env.SECURITY_CONTEXT);
      } else await env.SECURITY.createAnonymousAccount(account.id, env.SECURITY_CONTEXT);
      if (env.SECURITY_CONTEXT) env.SECURITY_CONTEXT.actorId = account.id;
      await admission.commit(account.id);
    } catch (error) {
      if (registration) await env.SECURITY.cancelRegistration(account.id, registration);
      await env.SECURITY.cancelAccountCreation(account.id);
      await deleteAccount(env, account);
      throw error;
    }
  } else await admission.commit(account.id);
  return ok({ ...(await accountView(env, account)), secret });
}

export async function handleGetAccount(
  request: Request,
  env: Env,
  accountId: string,
): Promise<Response> {
  const auth = await requireAuth(request, env, accountId);
  if (auth instanceof Response) return auth;
  return ok(await accountView(env, auth));
}

/**
 * PATCH /account/{id} —— 显示名、个人偏好、加密主密钥指纹。
 *
 * 偏好两种交法：prefs 整份替换（老 App 这么交，它不认识的项没提到就保留，见 db.ts replacePrefs），
 * prefs_patch 只交改了的（见 db.ts patchPrefs）。两个都带时先整份替换、再合并补丁
 */
export async function handleUpdateAccount(
  request: Request,
  env: Env,
  accountId: string,
): Promise<Response> {
  const auth = await requireAuth(request, env, accountId);
  if (auth instanceof Response) return auth;
  const body = await readJSON(request);
  // 改法写成一个函数：撞上 KV 同键每秒一次的上限（同一个账号的已读水位、开始令牌、紧急授权常挤在一两秒里）时，
  // updateAccount 重读账号、在最新的记录上再改一遍（见 db.ts）。返回 Response 就是这次不写、原样回给 App
  const apply = (account: Account): Response | null => {
    if ("name" in body) {
      const name =
        typeof body.name === "string"
          ? body.name.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, MAX_NAME)
          : "";
      if (name) account.name = name;
      else delete account.name;
    }
    if ("prefs" in body) {
      const prefs = sanitizePrefs(replacePrefs(account.prefs, body.prefs), account.channelIds);
      if (Object.keys(prefs).length > 0) account.prefs = prefs;
      else delete account.prefs;
    }
    if ("prefs_patch" in body && body.prefs_patch !== null) {
      const patch = body.prefs_patch;
      // 不像 prefs 那样把坏数据洗成空：补丁交错了就明说，App 好把这次改动退回去，而不是以为存上了
      if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
        return fail(400, "prefs_patch 应为对象：偏好项 → 新值，null 表示删掉");
      }
      const prefs = sanitizePrefs(patchPrefs(account.prefs, patch as Record<string, unknown>), account.channelIds);
      if (Object.keys(prefs).length > 0) account.prefs = prefs;
      else delete account.prefs;
    }
    if ("e2e_fingerprint" in body) {
      const fingerprint = typeof body.e2e_fingerprint === "string" ? body.e2e_fingerprint : "";
      if (!/^[0-9a-f]{16}$/.test(fingerprint)) return fail(400, "e2e_fingerprint 应为 16 位十六进制");
      // 指纹只能设一次。换成别的主密钥，这个账号其他设备上的加密消息就全部解不开了 ——
      // 新设备该做的是从已有设备扫码配对，把原来的主密钥带过来
      if (account.e2eFingerprint && account.e2eFingerprint !== fingerprint) {
        return fail(409, "这个账号已经有加密主密钥了。请在已登录的设备上出示配对码，用这台设备扫码，把密钥带过来");
      }
      account.e2eFingerprint = fingerprint;
    }
    return null;
  };
  const { account, result } = await updateAccount(env, auth, apply, (refused) => refused === null);
  if (result) return result;
  return ok(await accountView(env, account));
}

/**
 * DELETE /account/{id} —— 删除账号。服务端上和这个人有关的记录立即清掉：
 * 账号、设备令牌、自己建的监控和心跳（报到地址随之作废）、自己建的通道（成员一起失去，地址立即失效）、
 * 加入的群组里的名字。
 */
export async function handleDeleteAccount(
  request: Request,
  env: Env,
  accountId: string,
): Promise<Response> {
  const auth = await requireAuth(request, env, accountId);
  if (auth instanceof Response) return auth;
  return withStorageMutation(env, async () => {
  // 自己建的群的管控状态（邀请索引、禁入名单）随群一起删 —— 隐私政策写的是「连同邀请码和禁入名单」。
  // 只挑自己是创建者的：加入的群的管控状态是别人的
  const owned = (await listChannels(env, auth)).filter((c) => c.ownerId === auth.id).map((c) => c.id);
  await forgetAccountDevices(env, auth);
  if (env.SECURITY) await env.SECURITY.deleteIdentity(auth.id, env.SECURITY_CONTEXT);
  await deleteAccount(env, auth);
  // 离线补收存着的 deleteAccount 已经删了一遍；别处正在推的几条读到的还是删之前的账号，会再存进来：过一会儿 cron 再删一遍
  if (auth.devices.some((d) => d.missed)) await deferAccountMissedClear(env, auth.id);
  // 地址已经失效了，这一步失败只留下一条没人读的记录
  await Promise.all(owned.map((id) => forgetGroup(env, id).catch(() => {})));
  await Promise.all(owned.map((id) => forgetTokens(env, id).catch(() => {})));
  return ok({ deleted: true });
  });
}

export async function handleReportStatus(request: Request, env: Env, accountId: string, reportId?: string, operation?: string): Promise<Response> {
  if (!env.SECURITY) return fail(404, "当前服务尚未提供举报反馈查询");
  const account = await requireAuth(request, env, accountId);
  if (account instanceof Response) return account;
  if (request.method === "GET" && !reportId) return ok({ reports: await env.SECURITY.reportsFor(account.id) });
  if (request.method === "POST" && reportId && operation === "appeal") {
    const body = await readJSON(request);
    const reason = typeof body.reason === "string" ? body.reason.trim().slice(0, 1000) : "";
    if (!reason) return fail(400, "请填写复核说明");
    if (!await env.SECURITY.appealReport(account.id, reportId, reason, env.SECURITY_CONTEXT)) return fail(404, "没有可复核的举报记录");
    return ok({ appealed: true });
  }
  return fail(405, "不支持的举报反馈操作");
}

/**
 * DELETE /account/{id}/e2e —— 重置加密：清掉主密钥指纹和保管的群密钥。
 *
 * 最后的办法：持有主密钥的设备全都丢了，账号却还在（比如只剩一台从没拿到过主密钥的设备）。
 * 重置之后旧的加密消息再也解不开，发送端要换新密钥，加入的加密群要重新邀请 —— App 会讲清楚再让人点。
 */
export async function handleResetEncryption(
  request: Request,
  env: Env,
  accountId: string,
): Promise<Response> {
  const auth = await requireAuth(request, env, accountId);
  if (auth instanceof Response) return auth;
  delete auth.e2eFingerprint;
  delete auth.wrappedKeys;
  await putAccount(env, auth);
  return ok(await accountView(env, auth));
}

/** 包裹后的群密钥：base64 / base64url，长度有上限 —— 服务端只保管，不解析 */
const WRAPPED_RE = /^[A-Za-z0-9_\-+/=]{16,200}$/;

/**
 * PUT /account/{id}/keys/{cid} —— 替这个账号的各台设备保管一份包裹后的群密钥。
 * 密文是用这个账号的主密钥加密的，主密钥从不离开设备，服务端解不开。
 */
export async function handleSetWrappedKey(
  request: Request,
  env: Env,
  accountId: string,
  channelId: string,
): Promise<Response> {
  const auth = await requireAuth(request, env, accountId);
  if (auth instanceof Response) return auth;
  const channel = await requireChannel(env, auth, channelId, false);
  if (channel instanceof Response) return channel;
  const body = await readJSON(request);
  const wrapped = typeof body.wrapped === "string" ? body.wrapped : "";
  if (!WRAPPED_RE.test(wrapped)) return fail(400, "wrapped 格式不对");
  auth.wrappedKeys = { ...(auth.wrappedKeys ?? {}), [channel.id]: wrapped };
  await putAccount(env, auth);
  return ok(await accountView(env, auth));
}

/** DELETE /account/{id}/keys/{cid} */
export async function handleRemoveWrappedKey(
  request: Request,
  env: Env,
  accountId: string,
  channelId: string,
): Promise<Response> {
  const auth = await requireAuth(request, env, accountId);
  if (auth instanceof Response) return auth;
  if (auth.wrappedKeys) delete auth.wrappedKeys[channelId];
  await putAccount(env, auth);
  return ok(await accountView(env, auth));
}

/** 静默重新登记撞上移除墓碑时的说明。iOS 收到 410 会自己退出登录、给出提示 */
const REMOVED_ELSEWHERE = "这台设备已在别处被移出账号";

/**
 * POST /account/{id}/devices —— 换手机时新机加入同一账号，通道全部保留；App 每次启动也静默来登记一次
 * （token 可能变了）。
 *
 * 机主在别的设备上移除过这台（见 handleRemoveDevice）：静默登记回 410，不让它悄悄回到账号里。
 * 用户亲手扫码加入、点「继续使用」时 App 带 reclaim: true —— 这是本人要回来，墓碑作废、照常登记
 */
export async function handleAddDevice(
  request: Request,
  env: Env,
  accountId: string,
): Promise<Response> {
  const auth = await requireAuth(request, env, accountId);
  if (auth instanceof Response) return auth;
  const body = await readJSON(request);
  // iPhone 替配对的 Apple Watch 登记（platform: watchOS）：手表另记一处，不进设备列表（见 wrist.ts）
  if (isWristRegistration(body)) return addWrist(env, auth, body);
  const device = parseDevice(body);
  if (typeof device === "string") return fail(400, device);
  const reclaim = body.reclaim === true;
  if (!reclaim && (await isRemovedDevice(env, auth, device.token))) {
    // 老版 App 不会带 reclaim，扫码加入也一样被拦：告诉它怎么回来。新版带 X-Pigeon-Client，走自己的提示
    const legacy = !request.headers.get("x-pigeon-client");
    return fail(410, legacy ? `${REMOVED_ELSEWHERE}。把 App 更新到最新版，就能重新加入` : REMOVED_ELSEWHERE);
  }
  // 墓碑之后才验令牌、数账号：被移走的设备不必白打一次 APNs。验不过就什么都不动 ——
  // 带 reclaim 的墓碑也留着，免得一次失败的登记把它悄悄作废
  const admission = await admitDevice(env, device, auth);
  if (typeof admission === "string") return fail(400, admission);
  if (reclaim) await clearRemovedDevice(env, auth.id, device.token);
  // 重新登记就是这个 token 又能用了：APNs 早先报它失效时立的墓碑作废
  await clearDeadToken(env, device.token);
  upsertDevice(auth, device, { renew: reclaim });
  await putAccount(env, auth);
  await admission.commit(auth.id);
  return ok(await accountView(env, auth));
}

/**
 * 替手表登记：令牌是新的、或者换了环境，先用手表的主题验一下（Apple 说无效就不收）；
 * 和记着的一模一样就不写账号（App 每次启动都会来一次）。手表不占设备名额、不过设备准入（guard.ts）：
 * 它跟着一台已经在账号里的 iPhone，账号 secret 也只在那台 iPhone 上
 */
async function addWrist(env: Env, auth: Account, body: Record<string, unknown>): Promise<Response> {
  // 大陆服务的隐私政策还没写手表：不收、不验、不存（App 把 403 当登记失败，设置里显示这句原因）
  if (env.DEPLOYMENT_REGION === "mainland") return fail(403, WRIST_MAINLAND, { reason: "wrist_unavailable" });
  const wrist = parseWrist(body, auth);
  if (typeof wrist === "string") return fail(400, wrist);
  const pruned = pruneWrists(auth);
  const known = auth.wrists?.find((w) => w.token === wrist.token);
  if ((!known || known.env !== wrist.env) && (await probeWrist(env, wrist)) === "invalid") {
    return fail(400, WRIST_TOKEN_INVALID);
  }
  const change = upsertWrist(auth, wrist);
  if (change === "full") return fail(409, WRIST_FULL);
  if (change === "changed") await clearDeadToken(env, wrist.token);
  if (change === "changed" || pruned) await putAccount(env, auth);
  return ok(await accountView(env, auth));
}

/**
 * DELETE /account/{id}/devices/{token} —— 把一台设备移出账号：不再推给它，并立 30 天墓碑，
 * 它下次打开 App 静默重新登记会收到 410（见 handleAddDevice、db.ts markRemovedDevice）。
 * App 退出账号前也用它把本机摘掉。
 *
 * 只有新版 App（带 X-Pigeon-Client）删的才立墓碑。TestFlight 1.0 (15) 及更早的版本在设备列表里
 * 连本机也能删，删完下次启动靠静默登记自己回来 —— 它们不认识 reclaim、也不处理 410，立了墓碑
 * 那台手机就一声不响地断推送 30 天，重新扫码也回不来。所以老版本发起的删除沿用原来的语义：只摘设备
 */
export async function handleRemoveDevice(
  request: Request,
  env: Env,
  accountId: string,
  token: string,
): Promise<Response> {
  const auth = await requireAuth(request, env, accountId);
  if (auth instanceof Response) return auth;
  // App 手里只有 12 位前缀 —— 完整 token 从不回给客户端（见 accountView）。
  // 原先这里只认完整 token，App 里删设备永远是 404，删不掉。
  const matches = auth.devices.filter(
    (d) => d.token === token || (token.length >= 12 && d.token.startsWith(token)),
  );
  const [removed] = matches;
  if (!removed) {
    // 不是 iPhone，可能是替它登记的手表（关掉手表推送、手表上删了 App）：只摘掉，不立墓碑 —— 手表没有账号凭据，回不来
    if (removeWrist(auth, token)) {
      await putAccount(env, auth);
      return ok(await accountView(env, auth));
    }
    return fail(404, "这台设备不在账号里");
  }
  if (matches.length > 1) return fail(400, "这个前缀对应了不止一台设备，请给出完整 token");
  // 先立墓碑再摘设备：墓碑没立成就整个报错，用户重试一次两样都做全；反过来的话，
  // 摘成了、墓碑没立成，重试只会得到 404，而那台设备下次打开 App 又静默回来了
  if (request.headers.get("x-pigeon-client")) await markRemovedDevice(env, auth.id, removed.token);
  auth.devices = auth.devices.filter((d) => d !== removed);
  // 替这台 iPhone 登记的手表一起摘掉
  pruneWrists(auth);
  await putAccount(env, auth);
  // 离线补收替它存着的消息：设备都不在账号里了，不等它们过期。删不掉也不影响移除（最多 72 小时自己过期）。
  // 正在别处推的几条读到的还是移除之前的账号，会再存进来：过一会儿 cron 再删一遍（见 missed.ts deferMissedClear）
  if (removed.missed) {
    await clearMissed(env, auth.id, removed.token).catch((err) => console.error("移除设备时清离线补收出错", err));
    await deferMissedClear(env, auth.id, removed.token);
  }
  return ok(await accountView(env, auth));
}

// ── 通道 ────────────────────────────────────────────────────────────

export async function handleAddChannel(
  request: Request,
  env: Env,
  accountId: string,
): Promise<Response> {
  const auth = await requireAuth(request, env, accountId);
  if (auth instanceof Response) return auth;
  if (auth.channelIds.length >= MAX_CHANNELS) {
    return fail(400, `一个账号最多 ${MAX_CHANNELS} 个通道`);
  }
  const body = await readJSON(request);
  // 建群时 App 先请人确认使用条款。记在账号上，随建通道那一次写入落盘
  acceptTerms(auth, body);
  const channel = await addChannel(
    env,
    auth,
    String(body.name ?? "").slice(0, 40),
    body.icon ? String(body.icon).slice(0, 40) : undefined,
    body.group === true,
  );
  return ok({ channel: channelView(channel, auth.id) });
}

/**
 * 群里发消息、「允许成员发消息」都已停用：群组只接收推送地址和发送令牌推来的消息，谁都不能在群里发。
 * 1.1 (155) 及更早的 App 还留着这两个入口，服务端在这里拒掉。用 403 不用 410：那版 App 收到 403 会刷新账号，
 * 成员那边发消息的入口随之消失（通道视图不再给 member_send）；message 原样显示给人看，reason 给程序认
 */
export function groupMessagesRetired(): Response {
  return fail(403, "群组只接收推送，不能在群里发消息。", { reason: "group_messages_retired" });
}

/** 想给群组开高频通道。reason 给程序认（burst_personal_only），message 原样显示给人看 */
export const BURST_PERSONAL_ONLY = "高频通道只能在自己的个人通道上开：群里的每条推送都会响在每个成员的手机上";

/** PATCH /account/{id}/channels/{cid} —— 仅创建者 */
export async function handleUpdateChannel(
  request: Request,
  env: Env,
  accountId: string,
  channelId: string,
): Promise<Response> {
  const auth = await requireAuth(request, env, accountId);
  if (auth instanceof Response) return auth;
  const body = await readJSON(request);
  // 「允许成员发消息」已停用（1.1 (155) 的 App 还有这个开关）：要打开的整个请求拒掉，
  // 放在读通道、升级成群和任何写入之前。member_send 不是布尔的照旧不认、不报错
  if (body.member_send === true) return groupMessagesRetired();
  return withStorageMutation(env, async () => {
  const channel = await requireChannel(env, auth, channelId, true);
  if (channel instanceof Response) return channel;

  // 默认的按钮、回调地址先验一遍：错了当场说，不等推送时才悄悄丢掉（见 actions.ts）。
  // 放在升级成群之前 —— 大陆部署升级成群会换推送 key、清掉发送令牌，撤不回来，不能升完了才说这个请求不行。
  // 只收加密、是不是群组都看这次请求之后：同一个请求里一边打开「只收加密」或设成群组、一边设默认按钮的也要拦下。
  // 群组的默认按钮不能带「回一句」；但原样交回已存的那份不拦 —— App 存级别、铃声时会把整份默认值带回来，
  // 通道还是个人通道时存下的「回一句」不该让群主从此什么设置都存不了（投递时照样会去掉，见 prepareInteraction）
  if (body.defaults && typeof body.defaults === "object") {
    const submitted = body.defaults as Record<string, unknown>;
    const e2eOnly = "policy" in body ? parsePolicy(body.policy).e2eOnly === true : channel.policy?.e2eOnly === true;
    const willBeGroup = body.group === true || (body.group !== false && isGroupChannel(channel));
    const sentActions = submitted.actions === undefined ? null : defaultParamValue("actions", submitted.actions);
    const unchangedActions = sentActions !== null && sentActions === channel.defaults?.actions;
    const rejected = defaultsRejection(submitted, new URL(request.url).host, e2eOnly, willBeGroup && !unchangedActions);
    if (rejected) return fail(400, rejected);
  }
  // 高频开关：只有个人通道能开。看这次请求之后是不是群（同一个请求里一边设成群组、一边打开的也拦下），
  // 同样放在升级成群之前。关掉（burst: false）谁都拦不着。开关可以写在顶层或 policy 里（见 requestedBurstSwitch）
  const asked = requestedBurstSwitch(body);
  const groupAfter = body.group === true || isGroupChannel(body.group === false ? { ...channel, group: undefined } : channel);
  if (asked === true && groupAfter) return fail(400, BURST_PERSONAL_ONLY, { reason: "burst_personal_only" });
  // 部署里没有高频的限流绑定（旧的 wrangler.toml、没配的自建）：开了也照普通通道算（见 push.ts pushLimits），
  // 所以不存，当关掉办 —— 存下了 App 就显示开着、说约 300 / 1200，实际却按 60 / 300 拦。
  // 回去的通道视图里没有它，App 照「服务器暂不支持高频通道」说一声
  const burst = asked === true && !env.RL_PUSH_BURST ? false : asked;

  if (env.SECURITY) {
    if (body.group === false && isGroupChannel(channel)) throw new SecurityGateError("group_scope_permanent", "群组不能改回个人通道，请另建个人通道");
    if (body.group === true) { await requireGroupIdentity(env, auth.id); await promoteGroupChannel(env, channel); }
    else if (isGroupChannel(channel)) await requireGroupIdentity(env, auth.id);
  }
  // 这次是不是把个人通道设成了群组（大陆部署上面已经升级过，这里看到的已经是群）：是的话之前换下的地址不能再恢复
  const wasGroup = isGroupChannel(channel);
  if (typeof body.name === "string") {
    channel.name = body.name.trim().slice(0, 40) || channel.name;
  }
  if (typeof body.icon === "string") channel.icon = body.icon.slice(0, 40);
  // 把已有的通道设为群组 / 取消。只收布尔：只影响 App 把它放在哪、怎么显示，不改任何权限
  if (typeof body.group === "boolean") {
    if (body.group) channel.group = true;
    else delete channel.group;
  }
  // 关掉「允许成员发消息」：功能已停用，顺手清掉旧记录上的标记。群的身份不受影响 ——
  // 大陆部署按已存的 scope 只升不降（见 db.ts putChannel），Workers 上这个标记本来就不决定任何权限
  if (body.member_send === false) delete channel.memberSend;
  if (body.defaults && typeof body.defaults === "object") {
    // 已经在上面（升级成群之前）验过了
    const cleaned: Record<string, string> = {};
    for (const [k, v] of Object.entries(body.defaults as Record<string, unknown>)) {
      // 只收推送参数认识的名字，否则默认值就成了往 payload 里夹带任意字段的后门
      if (!DEFAULT_KEYS.has(k)) continue;
      // 和推送参数同一套取值：写成 JSON 数组的 actions 存 JSON 原文 —— 原先 String() 出来是「[object Object]」，
      // 校验却是按 JSON 原文过的，回 200，之后每条推送的按钮都悄悄丢掉
      const value = defaultParamValue(k, v);
      if (value === null || value === "") continue;
      // 按字形截（同 defaultsRejection 量长度的算法）：按 UTF-16 截会把 200 字以内、带 emoji 的按钮定义截坏
      cleaned[k] = Array.from(value).slice(0, MAX_DEFAULT_VALUE).join("");
    }
    // 老版 App（TestFlight 1.0 (15) 及更早，请求不带 X-Pigeon-Client）存默认级别、铃声时整份只交这两项：
    // 照整份替换办，同一个群主另一台新版设备设的实时活动、默认回调、默认按钮会被悄悄清掉。
    // 所以不带这个头的整份提交里没提到的这几项原样留着，要清空得明说（给 null 或空字符串）。同 db.ts 的 PREFS_KEPT_ON_REPLACE
    if (!request.headers.get("x-pigeon-client")) {
      const submitted = body.defaults as Record<string, unknown>;
      for (const k of DEFAULTS_KEPT_ON_REPLACE) {
        const old = channel.defaults?.[k];
        if (!(k in submitted) && old !== undefined) cleaned[k] = old;
      }
    }
    channel.defaults = cleaned;
  }
  if ("policy" in body) {
    // 显式传 null 表示清空，传对象表示替换 —— 不做深合并，
    // 否则用户没法把已经设过的免打扰时段取消掉。
    const policy = parsePolicy(body.policy);
    // 高频开关不随整份替换走：请求里没写 burst（1.1 (155) 的 App 存免打扰、去重时从来不带它，传 null 清空策略的也一样）
    // 就留着原来的；写了 false 才关。parsePolicy 只认得出 true，「没写」和「写了 false」在它那里是一回事
    if (burst ?? (channel.policy?.burst === true)) policy.burst = true;
    else delete policy.burst;
    channel.policy = Object.keys(policy).length > 0 ? policy : undefined;
  } else if (burst !== undefined) {
    // 只拨开关（顶层的 burst）：别的策略一项不动
    const { burst: _old, ...rest } = channel.policy ?? {};
    const policy = burst ? { ...rest, burst: true } : rest;
    channel.policy = Object.keys(policy).length > 0 ? policy : undefined;
  }
  // 变成了群组（这次设成群组，或者早就有人加入）：留着的高频开关一并去掉。投递时群组本来就不按它算（见 push.ts pushLimits），
  // 去掉是为了不让它在成员都退出之后又悄悄生效
  if (groupAfter && channel.policy?.burst) {
    const { burst: _off, ...rest } = channel.policy;
    channel.policy = Object.keys(rest).length > 0 ? rest : undefined;
  }
  if (!wasGroup && isGroupChannel(channel)) await markGroupUpgrade(env, channel);
  await putChannel(env, channel);
  // 设为群组时 App 先请人确认使用条款
  if (acceptTerms(auth, body)) await putAccount(env, auth);
  return ok(await accountView(env, auth));
  });
}

/**
 * DELETE /account/{id}/channels/{cid}
 *
 * 对创建者是「删除通道」—— 所有成员一起失去它，地址立即失效；
 * 对成员是「退出」—— 只影响自己。同一个动作「把它从我的列表里拿掉」，
 * 按身份落到不同的后果，App 里会给两种截然不同的确认提示。
 */
export async function handleRemoveChannel(
  request: Request,
  env: Env,
  accountId: string,
  channelId: string,
): Promise<Response> {
  const auth = await requireAuth(request, env, accountId);
  if (auth instanceof Response) return auth;
  const channel = await requireChannel(env, auth, channelId, false);
  if (channel instanceof Response) return channel;

  if (roleOf(channel, auth.id) === "member") {
    await leaveChannel(env, channel, auth);
    return ok({ left: true, ...(await accountView(env, auth)) });
  }

  // 留一个自己名下的通道，否则用户会把自己删到没有任何可用地址
  const owned = (await listChannels(env, auth)).filter((c) => c.ownerId === auth.id);
  if (owned.length <= 1) return fail(400, "至少要保留一个自己创建的通道");

  await deleteChannel(env, channel);
  // 邀请索引和禁入名单随通道一起删。地址已经失效了，这一步失败只留下一条没人读的记录
  await forgetGroup(env, channel.id).catch(() => {});
  // 发送令牌、换下来的旧地址的墓碑也一样
  await forgetTokens(env, channel.id).catch(() => {});
  // deleteChannel 改的是存储里的账号，内存里这份 auth 已经过时了，重读一次
  const fresh = (await getAccount(env, auth.id)) ?? auth;
  return ok({ deleted: true, ...(await accountView(env, fresh)) });
}

/**
 * POST /account/{id}/channels/{cid}/key —— 换 key，旧地址立即作废。仅创建者。
 * 旧地址留 30 天墓碑：还在用它的来源收到 410「地址已停用」，创建者一天最多收到一次提醒（见 tokens.ts）。
 * 这 30 天里还能撤销更换、恢复旧地址（见 routes/keyrestore.ts）
 *
 * 请求体可选 { "grace_days": 7 }：旧地址再用 7 天（个人通道才给，说了 "leaked": true 的不给，见 tokens.ts keyGracePlan）。
 * 留了的回 grace_until（旧地址停用的时刻）；要了却没留的回 grace_refused 说为什么。老 App 什么都不带，照旧立即停用
 */
export async function handleRotateKey(
  request: Request,
  env: Env,
  accountId: string,
  channelId: string,
): Promise<Response> {
  const auth = await requireAuth(request, env, accountId);
  if (auth instanceof Response) return auth;
  const channel = await requireChannel(env, auth, channelId, true);
  if (channel instanceof Response) return channel;
  const now = Date.now();
  const plan = keyGracePlan(await readJSON(request), channel, now);
  // 换下的以加锁之后真正换下的为准：另一台设备同时在换时，它不是这里先前读到的 channel.key（见 db.ts rotateChannelKey）
  const { key, replaced } = await rotateChannelKey(env, channel, undefined, plan.until);
  // 留没留以换完的通道为准：换的那一刻通道可能刚变成群组（见 db.ts rotateKey）
  const kept = channel.keyGrace?.until;
  // 墓碑立不成不影响换地址：旧地址照样推不进来，只是回的是 404
  await retireKey(env, channel, replaced, now, "rotate", kept).catch(() => {});
  const refused = plan.refused ?? (plan.until !== undefined && kept === undefined ? "group" : undefined);
  return ok({ key, ...(kept !== undefined ? { grace_until: kept } : {}), ...(refused ? { grace_refused: refused } : {}) });
}

/** 一个通道最多留几步换群密钥的包裹。成员的设备隔了这么多次都没打开过 App，就只能请群主重新邀请 */
export const MAX_E2E_STEPS = 10;
/** 版本号的上限：防一个写坏的客户端把数字推到不像样 */
const MAX_E2E_VERSION = 1_000_000;

/**
 * POST /account/{id}/channels/{cid}/e2e —— 换端到端加密密钥（密钥泄露之后）。仅创建者。
 *
 * 请求体 { from: 当前版本号, wrapped?: 新密钥用当前密钥包好的 base64url }。
 * 服务端只做三件事，碰不到任何密钥：
 * - 版本号加一（App 据此派生新密钥，见 types.ts Channel.e2eVersion）。from 对不上回 409：
 *   同一个人的两台设备前后脚各换一次，后一台拿着过时的版本号，再加一就跳过了一版
 * - 给了 wrapped 就记成一步（群组用）：在册成员的设备拿旧密钥解开换上，见 channelView。
 *   已经有成员的通道不带 wrapped 回 409：成员手里只有旧密钥，换完就再也解不开新消息。
 *   App 按自己看到的通道决定带不带，看到的是还没人加入时的样子就会漏带 —— 409 让它刷新一下再换
 * - 作废现有的全部邀请，不只是群组的：个人通道也能发邀请（国际服务发邀请不会把通道标成群组），
 *   旧邀请链接 # 后面带的是旧密钥 —— 拿着它进来的人要么顺着包裹换到新密钥，要么只有旧密钥、什么都解不开；
 *   密钥泄露多半就是链接泄露，留着它等于留着门
 */
export async function handleRotateE2eKey(
  request: Request,
  env: Env,
  accountId: string,
  channelId: string,
): Promise<Response> {
  const auth = await requireAuth(request, env, accountId);
  if (auth instanceof Response) return auth;
  const body = await readJSON(request);
  const from = body.from;
  if (typeof from !== "number" || !Number.isInteger(from) || from < 1 || from >= MAX_E2E_VERSION) {
    return fail(400, "from 应为通道现在的密钥版本号（正整数）");
  }
  const wrapped = body.wrapped;
  if (wrapped !== undefined && wrapped !== null && (typeof wrapped !== "string" || !WRAPPED_RE.test(wrapped))) {
    return fail(400, "wrapped 格式不对");
  }
  return withStorageMutation(env, async () => {
    const channel = await requireChannel(env, auth, channelId, true);
    if (channel instanceof Response) return channel;
    const current = channel.e2eVersion ?? 1;
    if (from !== current) {
      return fail(409, "加密密钥刚在别的设备上换过了。刷新一下再看要不要再换", { e2e_version: current });
    }
    // 有成员（群主以外的人）却没带包裹：在册成员换不到新密钥
    if (typeof wrapped !== "string" && channel.memberIds.some((id) => id !== channel.ownerId)) {
      return fail(409, "这个通道已经有成员了，换密钥要连同给成员的新密钥一起交。刷新一下再换", { e2e_version: current });
    }
    const next = current + 1;
    channel.e2eVersion = next;
    if (typeof wrapped === "string") {
      channel.e2eSteps = [...(channel.e2eSteps ?? []), { v: next, w: wrapped }].slice(-MAX_E2E_STEPS);
    }
    await putChannel(env, channel);
    const state = await getGroupState(env, channel.id);
    const revoked = await revokeAllInvites(env, state);
    await saveGroupState(env, channel.id, state);
    return ok({ e2e_version: next, revoked_invites: revoked, ...(await accountView(env, auth)) });
  });
}

// ── 群组 ────────────────────────────────────────────────────────────

/** POST /account/{id}/channels/{cid}/invites —— 生成邀请码。仅创建者 */
export async function handleCreateInvite(
  request: Request,
  env: Env,
  accountId: string,
  channelId: string,
): Promise<Response> {
  const auth = await requireAuth(request, env, accountId);
  if (auth instanceof Response) return auth;
  const channel = await requireChannel(env, auth, channelId, true);
  if (channel instanceof Response) return channel;
  const suspended = suspensionRejection(channel);
  if (suspended) return fail(403, suspended);
  if (channel.memberIds.length >= MAX_MEMBERS) {
    return fail(400, `群组最多 ${MAX_MEMBERS + 1} 人`);
  }
  // 第一次生成邀请之前 App 先请人确认使用条款
  if (acceptTerms(auth, await readJSON(request))) await putAccount(env, auth);
  const invite = await createInvite(env, channel, auth.id);
  // 记进索引，之后才列得出、撤得掉
  await recordInvite(env, invite);
  return ok({
    code: invite.code,
    expires_at: invite.expiresAt,
    // 发到聊天软件里用网页链接：pigeon:// 在聊天软件里不会变成可点的链接。
    // App 经备用入口来要的也写主地址：通用链接只挂在主域名上，旧版 App 也只认得主地址的邀请（见 entrances.ts）
    link: `${publicOrigin(new URL(request.url))}/i/${invite.code}`,
    app_link: `pigeon://invite?c=${invite.code}`,
  });
}

/**
 * GET /account/{id}/channels/{cid}/invites —— 还有效的邀请，按生成先后。仅创建者。
 * 上线这个功能之前生成的邀请不在索引里，列不出来；「全部作废」照样能让它们失效
 */
export async function handleListInvites(
  request: Request,
  env: Env,
  accountId: string,
  channelId: string,
): Promise<Response> {
  const auth = await requireAuth(request, env, accountId);
  if (auth instanceof Response) return auth;
  const channel = await requireChannel(env, auth, channelId, true);
  if (channel instanceof Response) return channel;
  const invites = liveInvites(await getGroupState(env, channel.id));
  return ok({
    invites: invites.map((i) => ({ code: i.code, expires_at: i.expiresAt, created_at: i.createdAt })),
  });
}

/**
 * DELETE /account/{id}/channels/{cid}/invites/{code} —— 作废一个邀请码。仅创建者。
 * 邀请链接转到了不该去的地方，群主不必删掉整个群（连带所有集成一起失效）才能止损
 */
export async function handleRevokeInvite(
  request: Request,
  env: Env,
  accountId: string,
  channelId: string,
  code: string,
): Promise<Response> {
  const auth = await requireAuth(request, env, accountId);
  if (auth instanceof Response) return auth;
  const channel = await requireChannel(env, auth, channelId, true);
  if (channel instanceof Response) return channel;
  const revoked = await revokeInvite(env, channel.id, code);
  if (!revoked) return fail(404, "没有这个邀请码，或者它已经失效了");
  return ok({ revoked });
}

/** DELETE /account/{id}/channels/{cid}/invites —— 作废这个群的全部邀请。仅创建者 */
export async function handleRevokeAllInvites(
  request: Request,
  env: Env,
  accountId: string,
  channelId: string,
): Promise<Response> {
  const auth = await requireAuth(request, env, accountId);
  if (auth instanceof Response) return auth;
  const channel = await requireChannel(env, auth, channelId, true);
  if (channel instanceof Response) return channel;
  const state = await getGroupState(env, channel.id);
  const revoked = await revokeAllInvites(env, state);
  await saveGroupState(env, channel.id, state);
  return ok({ revoked });
}

/** GET /account/{id}/channels/{cid}/members —— 仅创建者 */
export async function handleListMembers(
  request: Request,
  env: Env,
  accountId: string,
  channelId: string,
): Promise<Response> {
  const auth = await requireAuth(request, env, accountId);
  if (auth instanceof Response) return auth;
  const channel = await requireChannel(env, auth, channelId, true);
  if (channel instanceof Response) return channel;

  const state = await getGroupState(env, channel.id);
  const [members, banned] = await Promise.all([
    Promise.all(channel.memberIds.map((id) => getAccount(env, id))),
    Promise.all((state.banned ?? []).map((id) => getAccount(env, id))),
  ]);
  return ok({
    members: members
      .filter((m): m is Account => m !== null)
      .map((m) => ({
        account_id: m.id,
        name: displayName(m),
        devices: m.devices.map((d) => d.name),
      })),
    // 禁入名单只存账号 id，名字现查：改过名的显示新名字，注销了的自然消失（反正也进不来了）
    banned: banned
      .filter((m): m is Account => m !== null)
      .map((m) => ({ account_id: m.id, name: displayName(m) })),
  });
}

/** query 里的开关：1 / true / yes 算打开 */
function flag(url: URL, name: string): boolean {
  return ["1", "true", "yes"].includes((url.searchParams.get(name) ?? "").toLowerCase());
}

/**
 * DELETE /account/{id}/channels/{cid}/members/{mid}?revoke_invites=1&ban=1 —— 仅创建者
 *
 * 只移除的话，对方凭手里的邀请链接马上就能回来。两个开关补上这个口子：
 * revoke_invites 作废这个群现有的全部邀请，ban 让这个人以后凭任何邀请都进不来。
 * 两样先落盘、再移除：移除到一半失败，至少人已经回不来了，群主重试一次就好
 */
export async function handleRemoveMember(
  request: Request,
  env: Env,
  accountId: string,
  channelId: string,
  memberId: string,
): Promise<Response> {
  const auth = await requireAuth(request, env, accountId);
  if (auth instanceof Response) return auth;
  const channel = await requireChannel(env, auth, channelId, true);
  if (channel instanceof Response) return channel;
  if (!channel.memberIds.includes(memberId)) return fail(404, "这个人不在群组里");

  const url = new URL(request.url);
  const banning = flag(url, "ban");
  const revoking = flag(url, "revoke_invites");
  let revokedInvites = 0;
  if (banning || revoking) {
    const state = await getGroupState(env, channel.id);
    if (banning) ban(state, memberId);
    if (revoking) revokedInvites = await revokeAllInvites(env, state);
    await saveGroupState(env, channel.id, state);
  }
  if (!(await removeMember(env, channel, memberId))) return fail(404, "这个人不在群组里");
  return ok({
    removed: memberId,
    member_count: channel.memberIds.length + 1,
    revoked_invites: revokedInvites,
    banned: banning,
  });
}

/** DELETE /account/{id}/channels/{cid}/bans/{mid} —— 解除禁入，对方又能凭邀请加入。仅创建者 */
export async function handleUnban(
  request: Request,
  env: Env,
  accountId: string,
  channelId: string,
  memberId: string,
): Promise<Response> {
  const auth = await requireAuth(request, env, accountId);
  if (auth instanceof Response) return auth;
  const channel = await requireChannel(env, auth, channelId, true);
  if (channel instanceof Response) return channel;
  const state = await getGroupState(env, channel.id);
  if (!unban(state, memberId)) return fail(404, "这个人不在禁入名单里");
  await saveGroupState(env, channel.id, state);
  return ok({ unbanned: memberId });
}

/**
 * 预览、加入、网页邀请页共用一个按 IP 的计数（invite:{ip}）：邀请码只有 8 位，
 * 不限的话就能拿脚本成批地撞别人的群
 */
function tooManyInviteTries(): Response {
  return tooMany("打开邀请太频繁了，请过一分钟再试");
}

/**
 * GET /account/{id}/invites/{code} —— 加入之前先看看是什么群。
 *
 * App 收到邀请链接不会直接加入，而是先给用户看群名、人数，确认了再加 ——
 * 否则任何人发一个链接，点一下就被拉进陌生群里收推送。
 */
export async function handlePreviewInvite(
  request: Request,
  env: Env,
  accountId: string,
  code: string,
): Promise<Response> {
  if (!(await allowIp(env.RL_IP, request, "invite"))) return tooManyInviteTries();
  const auth = await requireAuth(request, env, accountId);
  if (auth instanceof Response) return auth;
  const opened = await openInvite(env, code);
  if (!opened) return fail(404, "邀请码不存在或已过期");
  const { invite, state } = opened;
  const channel = await getChannel(env, invite.channelId);
  if (!channel) return fail(404, "这个群组已经被删除了");
  const suspended = suspensionRejection(channel);
  if (suspended) return fail(403, suspended);
  const owner = await getAccount(env, channel.ownerId);
  return ok({
    code: invite.code,
    expires_at: invite.expiresAt,
    channel: {
      id: channel.id,
      name: channel.name,
      icon: channel.icon,
      member_count: channel.memberIds.length + 1,
    },
    // 群主是谁：只凭群名，很难判断这个邀请是不是认识的人发来的
    ...(owner ? { owner_name: displayName(owner) } : {}),
    // 已经在群里了就直接告诉 App，不必再让用户确认一遍
    role: roleOf(channel, auth.id),
    // 屏蔽了群主的人照样看得到是什么群 —— App 据此说清「为什么进不去」，而不是甩一个报错
    ...(isBlocked(auth, channel.ownerId) ? { blocked: true } : {}),
    // 被群主移出并禁止再加入的人，同理
    ...(isBanned(state, auth.id) ? { banned: true } : {}),
  });
}

/**
 * POST /account/{id}/channels/{cid}/ack —— 认领一条消息：群里是「我来处理」，
 * 个人通道上是重复提醒的「知道了，别再提醒」。两种都会停掉这条消息的重复提醒。
 *
 * 第一个认领的人会被广播给群里所有人（见 announceAck）；后来者只得到
 * 「谁已经在处理」的回答，不再广播 —— 两个人前后脚点下去不该再吵一遍。
 */
export async function handleAck(
  request: Request,
  env: Env,
  accountId: string,
  channelId: string,
): Promise<Response> {
  const auth = await requireAuth(request, env, accountId);
  if (auth instanceof Response) return auth;
  // 第一个认领会给全群广播一条推送。按账号限流：挡住拿脚本刷广播的成员
  if (!(await allow(env.RL_ACCOUNT, `ack:${auth.id}`))) {
    return tooMany("认领太频繁了，请过一分钟再试");
  }
  const channel = await requireChannel(env, auth, channelId, false);
  if (channel instanceof Response) return channel;
  await authorizeChannelInteraction(env, channel, auth.id);
  const suspended = suspensionRejection(channel);
  if (suspended) return fail(403, suspended);

  const body = await readJSON(request);
  const messageId = typeof body.message_id === "string" ? body.message_id : "";
  if (!messageId || messageId.length > 64 || /[\u0000-\u001f]/.test(messageId)) {
    return fail(400, "message_id 格式不对");
  }
  // 旧版 App 还会传 title（原消息的标题；加密消息则是解密后的明文）—— 一律不读，见 announceAck

  // 认领凭据：推送时随消息下发的 ack_sig，证明这个 id 真是从这个通道推出去的（见 groups.ts）。
  // 过渡期：没带的照样放行 —— TestFlight 1.0 (15) 及更早的 App 不认识这个字段。
  // 等旧版本退场，改成必须带
  const sig = body.sig;
  if (sig !== undefined && sig !== null && sig !== "") {
    if (typeof sig !== "string" || !(await ackSigValid(env, channel.id, messageId, sig))) {
      return fail(403, "认领凭据不对，请更新 App 后再试");
    }
  }

  const { record, first } = await claimAck(env, channel.id, messageId, auth);
  if (!first) {
    return ok({ acked_by: record.name, first: false, mine: record.accountId === auth.id });
  }
  // 有人接手了，重复提醒到此为止。先撤提醒再广播：广播出了岔子，提醒也已经停了
  await cancelRepeat(env, channel.id, messageId);
  const report = await announceAck(
    env, channel, await recipientsOf(env, channel), messageId, record.name,
  );
  // 这条消息推送时带了 callback 的话，发一条 ack 事件给发送方的脚本（见 receipts.ts）
  await onAckCallback(env, channel.id, messageId, record.name, record.at);
  return ok({ acked_by: record.name, first: true, mine: true, delivered: report.delivered });
}

/**
 * 有人凭邀请加入了：告诉群主。邀请链接常被转到别处，没有这一条，群主只能自己留意人数变化。
 *
 * passive：知会一声，不响、不亮屏；按普通消息进群主的历史。只推给群主一个人，
 * 所以用普通的 category —— 不带「我来处理」，这条通知没有什么可接手的。
 * 推不出去不影响加入本身。
 */
async function notifyOwnerOfJoin(env: Env, channel: Channel, member: Account): Promise<void> {
  try {
    channel = await authorizeChannelInteraction(env, channel, member.id, true);
    const owner = await getAccount(env, channel.ownerId);
    if (!owner || owner.devices.length === 0) return;
    // 标题是群名；正文带本地化的键，群主的 App 按自己的语言显示（见 servertext.ts）。
    // 没起名字的成员用「成员·%@ 加入了群组」，「成员」跟着翻译（见 saidBy）
    const params: PushParams = {
      title: channel.name,
      ...serverMessage(null, saidBy("%@ 加入了群组", displayName(member))),
      level: "passive",
      id: newId(),
    };
    const payload = buildPayload(params, env.APNS_CATEGORY || "pigeonNotification", {
      id: channel.id,
      name: channel.name,
    });
    payload.sent_at = Date.now();
    const headers = await pushHeaders(channel.id, params);
    await Promise.all(owner.devices.map((device) => pushToDevice(env, device, payload, headers)));
  } catch {
    // 见上
  }
}

/** POST /account/{id}/invites/{code} —— 凭邀请码加入群组 */
export async function handleJoinInvite(
  request: Request,
  env: Env,
  accountId: string,
  code: string,
): Promise<Response> {
  if (!(await allowIp(env.RL_IP, request, "invite"))) return tooManyInviteTries();
  const auth = await requireAuth(request, env, accountId);
  if (auth instanceof Response) return auth;
  // Admission checks and membership commit share the same local storage lock.
  // Re-read authorization after queuing so a revoked invite / ban cannot race a join.
  const admitted = await withStorageMutation(env, async () => {
    const freshAuth = await requireAuth(request, env, accountId);
    if (freshAuth instanceof Response) return freshAuth;
    const opened = await openInvite(env, code);
    if (!opened) return fail(404, "邀请码不存在或已过期");
    const { invite, state } = opened;
    const channel = await getChannel(env, invite.channelId);
    if (!channel) return fail(404, "这个群组已经被删除了");
    const suspended = suspensionRejection(channel);
    if (suspended) return fail(403, suspended);
    if (isBlocked(freshAuth, channel.ownerId)) {
      return fail(403, "你屏蔽了这个群的创建者。要加入，请先在「设置 → 隐私与安全 → 已屏蔽」里解除");
    }
    if (isBanned(state, freshAuth.id)) {
      return fail(403, "群主已把你移出这个群，不能再用邀请加入");
    }
    const result = await joinChannel(env, channel, freshAuth);
    if (result === "full") return fail(400, "群组已满");
    return { result, channel, account: freshAuth };
  });
  if (admitted instanceof Response) return admitted;
  const { result, channel, account } = admitted;
  if (result === "joined") await notifyOwnerOfJoin(env, channel, account);
  return ok({
    result,
    channel: channelView(channel, account.id, await getPushStat(env, channel.id).catch(() => null)),
    ...(await accountView(env, account)),
  });
}

// ── 举报与屏蔽 ──────────────────────────────────────────────────────

const REPORT_REASON_KEYS = Object.keys(REPORT_REASONS);
/** 补充说明截到这么长。够说清一件事，又不至于成了往服务端存大段文字的口子 */
const MAX_REPORT_DETAIL = 500;
/** 附上的消息原文截到这么长 —— 审核看得出是什么就够了 */
const MAX_REPORT_EXCERPT = 1000;

/** message_id：可选；给了就得像个 id（和认领同一套规则）。格式不对返回 null */
function readMessageId(raw: unknown): string | null | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined;
  if (typeof raw !== "string" || raw.length > 64) return null;
  // 控制字符（码位小于 32）不该出现在 id 里
  for (let i = 0; i < raw.length; i++) if (raw.charCodeAt(i) < 32) return null;
  return raw;
}

/**
 * POST /account/{id}/channels/{cid}/report —— 举报这个群组，或其中的一条消息。仅成员。
 *
 * 群里的内容来自群主的系统，成员删不掉也拦不住 —— 举报是 App Store 对这类内容的硬性要求，
 * 也是成员唯一能让违规内容停下来的途径。加密消息服务端看不到，所以允许举报人附上原文。
 * 超长的文字截断收下而不是报错：App 按字形计数，服务端按 UTF-16 计数，两边永远对不齐。
 */
export async function handleReport(
  request: Request,
  env: Env,
  accountId: string,
  channelId: string,
): Promise<Response> {
  const auth = await requireAuth(request, env, accountId);
  if (auth instanceof Response) return auth;
  const channel = await requireChannel(env, auth, channelId, false);
  if (channel instanceof Response) return channel;
  if (roleOf(channel, auth.id) !== "member") {
    return fail(400, "这是你自己创建的通道 —— 不想要它，可以直接删除");
  }

  const body = await readJSON(request);
  const reason = typeof body.reason === "string" ? body.reason : "";
  if (!REPORT_REASON_KEYS.includes(reason)) {
    return fail(400, `reason 只能是 ${REPORT_REASON_KEYS.join(" / ")}`);
  }
  const messageId = readMessageId(body.message_id);
  if (messageId === null) return fail(400, "message_id 格式不对");
  const detail = typeof body.detail === "string" ? body.detail.trim().slice(0, MAX_REPORT_DETAIL) : "";
  const excerpt = typeof body.excerpt === "string" ? body.excerpt.trim().slice(0, MAX_REPORT_EXCERPT) : "";

  // 额度在参数都合格之后才占：填错了重交，不该把次数耗掉
  const wait = await takeReportQuota(env, auth.id);
  if (wait) return tooMany(`举报太频繁了：每小时最多 ${REPORTS_PER_HOUR} 次，请稍后再试`, wait);

  const report = await fileReport(env, channel, auth, {
    reason,
    messageId,
    detail: detail || undefined,
    excerpt: excerpt || undefined,
  });
  await notifyModerators(env, report);
  return ok({ reported: true });
}

/**
 * 举报推给运营者设定的审核通道（npm run mod -- inbox）。没设就只落盘。
 * 同一个群 10 分钟内只推第一条，其余合并进下一次通知（见 moderatorNotice）。
 * 失败一律吞掉：举报已经记下了，不能因为通知没发出去就告诉举报人「提交失败」。
 */
async function notifyModerators(env: Env, report: Report): Promise<void> {
  try {
    const inboxId = await getModChannelId(env);
    if (!inboxId) return;
    const inbox = await getChannel(env, inboxId);
    // 审核通道要求端到端加密的话，服务端没法替它加密，只能不发
    if (!inbox || inbox.suspended || inbox.policy?.e2eOnly) return;
    const held = await moderatorNotice(env, report.channelId);
    if (held === null) return;
    const reasonLine = env.SECURITY ? "请在受限案件管理工具中查看并处理举报" : `${REPORT_REASONS[report.reason] ?? report.reason}${report.detail ? `：${report.detail}` : ""}`;
    const lines = [
      reasonLine,
      !env.SECURITY && report.excerpt ? `附上的内容：${report.excerpt.slice(0, 200)}` : "",
      held > 0 ? `上次通知之后又收到 ${held} 条` : "",
      env.SECURITY ? "举报证据仅在案件库内查看" : `通道 ${report.channelId}`,
    ].filter(Boolean);
    await deliver(env, inbox, await recipientsOf(env, inbox), {
      title: env.SECURITY ? "Pigeon · 待处理举报" : `举报 · ${report.channelName}`,
      body: lines.join(" · "),
      level: "timeSensitive",
      tags: "rotating_light",
      group: "moderation",
    });
  } catch {
    // 见上
  }
}

/**
 * POST /account/{id}/channels/{cid}/block —— 屏蔽群主。仅成员。
 *
 * 屏蔽 = 立即退出这个群 + 拒收此人之后的一切邀请。只退群不够：对方换个群再发一个邀请，
 * 被骚扰的人又得再点一次「退出」。
 */
export async function handleBlock(
  request: Request,
  env: Env,
  accountId: string,
  channelId: string,
): Promise<Response> {
  const auth = await requireAuth(request, env, accountId);
  if (auth instanceof Response) return auth;
  const channel = await requireChannel(env, auth, channelId, false);
  if (channel instanceof Response) return channel;
  if (roleOf(channel, auth.id) !== "member") return fail(400, "不能屏蔽你自己");
  const owner = await getAccount(env, channel.ownerId);
  // 先记下屏蔽再退群：退群那一步会写回账号，屏蔽名单随之落盘，少一次写入
  blockOwner(auth, channel.ownerId, owner ? displayName(owner) : "已注销的用户");
  await leaveChannel(env, channel, auth);
  return ok({ left: true, ...(await accountView(env, auth)) });
}

/** DELETE /account/{id}/blocked/{ownerId} —— 解除屏蔽 */
export async function handleUnblock(
  request: Request,
  env: Env,
  accountId: string,
  ownerId: string,
): Promise<Response> {
  const auth = await requireAuth(request, env, accountId);
  if (auth instanceof Response) return auth;
  if (!unblockOwner(auth, ownerId)) return fail(404, "屏蔽名单里没有这个人");
  await putAccount(env, auth);
  return ok(await accountView(env, auth));
}

// ── 网站监控 ────────────────────────────────────────────────────────

/**
 * 心跳的报到地址按请求的来源拼（origin 由调用方经 entrances.ts publicOrigin 给出）：从官方备用入口进来的写主域名
 * —— 这个地址会抄进 crontab、中继配置里一直用。从 workers.dev 别名进来的，拿到的仍是那个域名下的地址。
 * 只回给创建者 —— 这个地址就是凭据，拿到它就能替任务报平安。
 */
export function watchView(watch: Watch, origin: string) {
  const pingUrl = watch.kind === "heartbeat" ? `${origin}/hb/${watch.id}` : undefined;
  return {
    id: watch.id,
    channel_id: watch.channelId,
    kind: watch.kind,
    // 心跳没有要抓的网址。按网址监控的写法把 url 当必填来解析的 App 版本，给它报到地址，列表不至于整个解析失败
    url: watch.url ?? pingUrl,
    keyword: watch.keyword,
    present: watch.present,
    interval_minutes: watch.intervalMinutes,
    name: watch.name,
    last_status: watch.lastStatus,
    last_checked_at: watch.lastCheckedAt,
    // 提醒强度：建的时候给了什么就回什么，没给就不带（按告警自带的级别、通道的默认值）
    ...(watch.level ? { level: watch.level } : {}),
    ...(watch.repeat ? { repeat: watch.repeat } : {}),
    // 最近一次检查为什么失败（超时、可能被目标站拦截、无法判定……）；暂停常规检查的时刻
    ...(watch.lastDetail ? { last_detail: watch.lastDetail } : {}),
    ...(watch.pausedAt ? { paused_at: watch.pausedAt } : {}),
    ...(pingUrl
      ? { ping_url: pingUrl, grace_minutes: watch.graceMinutes, last_ping_at: watch.lastPingAt }
      : {}),
  };
}

/**
 * 监控和心跳的提醒由服务端生成（网址、状态、任务名），只能是明文；服务端没有通道的密钥，替它加密不了。
 * 往只收加密的通道上建，建的时候就说清楚。先建好监控、后来才打开这个开关的，提醒照常推：
 * 内容是创建者自己起的名字和网址，不是哪个脚本漏了加密（任务附的失败说明例外，见 watch.ts E2E_FAIL_BODY）
 */
export const WATCH_NEEDS_PLAINTEXT =
  "这个通道只收加密消息，而监控和心跳的提醒由服务端生成、只能是明文。换一个通道，或在 App 里关掉「只接受加密消息」";

/** GET /account/{id}/watches —— 我建的全部监控。按索引只读自己的，不再把全站的监控逐条读一遍 */
export async function handleListWatches(request: Request, env: Env, accountId: string): Promise<Response> {
  const auth = await requireAuth(request, env, accountId);
  if (auth instanceof Response) return auth;
  const watches = await listWatches(env, auth.id);
  const origin = publicOrigin(new URL(request.url));
  const now = Date.now();
  return ok({ watches: await Promise.all(watches.map(async (w) => ({ ...watchView(w, origin), ...(await watchDetails(w, now)) }))) });
}

/** POST /account/{id}/watches —— 新建一个监控（掉线 / 关键词 / 心跳）。通道必须是自己创建的 */
export async function handleCreateWatch(request: Request, env: Env, accountId: string): Promise<Response> {
  const auth = await requireAuth(request, env, accountId);
  if (auth instanceof Response) return auth;
  // 只数索引，不读每个监控的配置
  if ((await countWatches(env, auth.id)) >= MAX_WATCHES) return fail(400, `最多同时监控 ${MAX_WATCHES} 个`);

  const parsed = parseWatchInput(await readJSON(request));
  if (typeof parsed === "string") return fail(400, parsed);

  const channel = await requireChannel(env, auth, parsed.channelId, true);
  if (channel instanceof Response) return channel;
  // 停用的通道既不推送也不跑监控，建了也是白建
  const suspended = suspensionRejection(channel);
  if (suspended) return fail(403, suspended);
  if (channel.policy?.e2eOnly) return fail(400, WATCH_NEEDS_PLAINTEXT);

  const watch = await createWatch(env, auth.id, parsed);
  return ok({ watch: { ...watchView(watch, publicOrigin(new URL(request.url))), ...(await watchDetails(watch)) } });
}

/** DELETE /account/{id}/watches/{wid} */
export async function handleDeleteWatch(request: Request, env: Env, accountId: string, watchId: string): Promise<Response> {
  const auth = await requireAuth(request, env, accountId);
  if (auth instanceof Response) return auth;
  const watch = await getWatch(env, watchId);
  if (!watch || watch.ownerId !== auth.id) return fail(404, "没有这个监控");
  await deleteWatch(env, watch);
  // 删掉的监控不该还在响：它排下的「直到有人处理」一并停掉
  await cancelWatchRepeats(env, watch, watch.channelId);
  return ok({ deleted: true });
}
