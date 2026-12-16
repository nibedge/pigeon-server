import { withStorageMutation } from "./mutation";
import { authorizeChannelInteraction, SecurityGateError } from "./group-security";
import { StorageLimitError } from "./mutation";
import { explainFailures } from "./apns";
import { SecurityUnavailable } from "./security";
import { handleReportStatus } from "./routes/account";
import { BodyTooLarge, bodyTooLarge, declaredTooLarge, readBodyText } from "./body";
import { contentRejection } from "./contentfilter";
import {
  displayName,
  getAccount,
  getChannel,
  lastSweepTimes,
  markDeadTokens,
  setSuspended,
  watchFootprint,
} from "./db";
import { openInvite } from "./groups";
import { actionSignature, compactActions, interactionRejection, parseActions } from "./actions";
import {
  handleChannelActions,
  handleGetCallbackSecret,
  handleReceipt,
  handleRegenCallbackSecret,
} from "./routes/actions";
import { allowIp } from "./guard";
import { routeOutboundForTests } from "./testoutbound";
import { SENDER_SCRIPT } from "./generated/sender";
import { WRAPPER_SCRIPT } from "./generated/wrapper";
import { RELAY_SCRIPT, RELAY_SHA256 } from "./generated/relay";
import { invitePage, rateLimitedInvitePage } from "./invite";
import { connectPage } from "./connect";
import { plaintextNotes, plaintextRejection, suspensionRejection } from "./policy";
import { isPreviewRequest } from "./preview";
import { publicDocsRedirect, publicPageResponse, siteLanguage } from "./publicsite";
import { batchKeyLimit, enqueueBatch, handleBatchQueue, handleBatchStatus, hasBatchQueue, pushEntries, resolveBatch, tooManyKeysMessage } from "./batch";
import {
  allowKeyMiss,
  BATCH_BUDGET,
  collectBatch,
  collectRequest,
  deliver,
  hasContent,
  ignoredParams,
  isRetraction,
  KEY_MISS_MESSAGE,
  MAX_BATCH_KEYS,
  overBudgetMessage,
  advertisedLimits,
  pushGate,
  pushLimits,
  rawPathText,
  reportFields,
  RETRACT_NEEDS_ID,
  throttledMessage,
  type DeliverOptions,
} from "./push";
import { rateLimited, rateLimitPolicy, withRateLimit, type PushTier } from "./ratelimit";
import { isOwnOutbound } from "./receipts";
import { fail, html, ok, PAGE_CACHE, scriptHash } from "./respond";
import { SEND_SCRIPT, sendPage } from "./send";
import {
  handleAddChannel,
  handleAck,
  handleAddDevice,
  handleBlock,
  groupMessagesRetired,
  requireAuth,
  requireChannel,
  handleCreateAccount,
  handleCreateInvite,
  handleDeleteAccount,
  handleGetAccount,
  handleJoinInvite,
  handleListInvites,
  handleListMembers,
  handlePreviewInvite,
  handleRemoveChannel,
  handleRemoveDevice,
  handleRemoveMember,
  handleRemoveWrappedKey,
  handleReport,
  handleResetEncryption,
  handleRevokeAllInvites,
  handleRevokeInvite,
  handleRotateKey,
  handleRotateE2eKey,
  handleSetWrappedKey,
  handleUnban,
  handleUnblock,
  handleCreateWatch,
  handleDeleteWatch,
  handleListWatches,
  handleUpdateAccount,
  handleUpdateChannel,
} from "./routes/account";
import { handleHeartbeat } from "./routes/heartbeat";
import { handleCheckWatch, handlePatchWatch, handleWatchHistory } from "./routes/watches";
import { handleTokenPage, handleTokens } from "./routes/tokens";
import { handleEndKeyGrace, handleKeyRestore, handleKeyStatus } from "./routes/keyrestore";
import { limitToToken, noteOldKeyUse, oldKeyNotes, resolveSender, retiredMessage, senderOptions, senderRefusal } from "./tokens";
import { handleActivityStartToken, handleActivityToken } from "./routes/live";
import { handleMissed, handleReceived } from "./routes/missed";
import { wristWork } from "./wrist";
import { handleHook } from "./routes/hook";
import { handleMcp } from "./routes/mcp";
import { handleRobotMirror, handleRobotPush, peekRobotBody } from "./routes/robot";
import { handleSelftest } from "./routes/selftest";
import { handleHealthz, handleInfo, handlePing } from "./routes/misc";
import { RATE_WINDOW_SECONDS } from "./ratelimit";
import { appSiteAssociation } from "./appstore";
import { iconResponse } from "./icon";
import { robotsTxt, sitemapXml, textResponse } from "./seo";
import { runCron, sweepWatches } from "./watch";
import type { Env } from "./types";

/**
 * 这些第一段路径是接口，不能当成通道 key。下面的 switch 先于路径式推送把它们接走；
 * 新加一条第一段路径的接口，两边都要加，不然它会被当成 key 去查、回一句「key 不存在」
 */
const RESERVED = new Set([
  "account", "push", "ping", "healthz", "info", "hook", "i", "tools", "hb", "send", "s", "mcp", "connect",
  "favicon.ico", "favicon.png", "apple-touch-icon.png",
  "robots.txt", "sitemap.xml", "privacy", "terms", "support", "docs", "static", "__test__", ".well-known",
  // 群机器人的兼容地址（见 routes/robot.ts）
  "cgi-bin", "robot", "open-apis", "api", "services",
]);

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
  // x-pigeon-client：App 在每个请求上标明自己的版本，只读不强制。
  // mcp-*：在浏览器里跑的 MCP 客户端要带这几个头（见 routes/mcp.ts）。
  // title … id：推送的参数也能写在请求头里（见 push.ts HEADER_PARAMS），网页里调用时预检要放行
  "access-control-allow-headers":
    "content-type, authorization, x-pigeon-client, mcp-protocol-version, mcp-method, mcp-name, mcp-session-id, last-event-id, title, subtitle, priority, tags, click, id",
  "access-control-max-age": "86400",
  // 网页里的脚本读得到这几个回应头：被限流时等多久、这个通道每分钟的两档（见 ratelimit.ts withRateLimit）
  "access-control-expose-headers": "retry-after, ratelimit, ratelimit-policy",
};

function withCors(res: Response): Response {
  const headers = new Headers(res.headers);
  for (const [k, v] of Object.entries(CORS)) headers.set(k, v);
  return new Response(res.body, { status: res.status, headers });
}

/** 这些第一段路径的 GET 不带任何凭据，明文 http 过来可以直接跳到 https */
const PAGES = new Set([
  "privacy", "terms", "support", "send", "i", "tools", "ping", "healthz", "info",
  "favicon.ico", "favicon.png", "apple-touch-icon.png", "robots.txt", ".well-known",
  "docs", "sitemap.xml",
]);

/**
 * 明文 http 的请求。页面跳到 https；其余（推送、/hook、/push、/account、/hb）一律 400，不跳转：
 * 请求已经以明文发出来了，推送 key、账号凭据在路上可能已被看到，跳转只会让客户端把同样的东西再发一遍，
 * 推送也就照样发了出去 —— 等于默许明文。回个错，让写脚本的人第一次试就发现、改成 https。
 *
 * 本地开发：wrangler.toml 的 [dev] 把请求报成 https，与线上一致；主机是 localhost 的也放过
 */
function plaintextResponse(request: Request, url: URL, head: string | undefined): Response | null {
  if (url.protocol !== "http:") return null;
  if (url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]") {
    return null;
  }
  const readOnly = request.method === "GET" || request.method === "HEAD";
  // 根路径带着 Authorization: Bearer 就是一次推送（见 bearerKey），和其他推送一样不跳转
  const page = head ? PAGES.has(head) : !request.headers.has("authorization");
  if (readOnly && page) {
    const target = new URL(url);
    target.protocol = "https:";
    return Response.redirect(target.toString(), 301);
  }
  return withCors(fail(400, "请用 https。明文 http 会让推送地址和内容在路上被人看到，这次请求没有处理"));
}

/** Authorization: Bearer {key} 里的推送 key。脚本不想把 key 写进地址（会进各种日志）时用 */
function bearerKey(request: Request): string | null {
  const match = /^Bearer\s+(\S+)\s*$/i.exec(request.headers.get("authorization") ?? "");
  return match?.[1] ?? null;
}

/**
 * 链接预览、预取、HEAD：不推送，回 200 说明原因（回 4xx 的话，有的预览器会反复重试）。
 * 信封照旧，另带 ok、skipped 两个顶层字段，一眼看得出这次什么也没发生
 */
function previewSkipped(): Response {
  return new Response(
    JSON.stringify({
      code: 200,
      message: "没有推送：这像是链接预览或预取，不是真要推送",
      ok: true,
      skipped: "preview",
      data: { skipped: "preview" },
      timestamp: Math.floor(Date.now() / 1000),
    }),
    { status: 200, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } },
  );
}

/** 路径末尾的 .send 去掉：`/{key}.send` 这种写法（从别处迁来的地址常见）照样认。key 里不会有「.」 */
function stripSendSuffix(segments: string[]): string[] {
  const last = segments.at(-1);
  if (last === undefined || !last.endsWith(".send")) return segments;
  const trimmed = last.slice(0, -".send".length);
  return trimmed ? [...segments.slice(0, -1), trimmed] : segments.slice(0, -1);
}

function missingKey(url: URL): Response {
  return fail(400, `地址少了 key，应为 https://${url.host}/{key}`);
}

/**
 * 路径式推送的 key 之后的各段，保留空段（「https://」中间那段，见 push.ts pathFields）。
 * 末尾的「/」不算一段，末尾的 .send 去掉 —— 和按 / 切开、去掉空段的那一份规则一致
 */
function pushPathText(url: URL): string[] {
  const raw = rawPathText(url.pathname);
  while (raw.length > 0 && raw.at(-1) === "") raw.pop();
  return raw.length > 0 ? stripSendSuffix(raw) : raw;
}

/** 回应之后再做的事（推送统计、失效 token 的墓碑）交给运行时；没有 ctx（测试直接调 fetch）就当场做完 */
type Defer = DeliverOptions["defer"];

function deferWith(ctx?: ExecutionContext): Defer {
  // 测试会传一个空对象当 ctx：没有 waitUntil 就当场做
  return typeof ctx?.waitUntil === "function" ? (work) => ctx.waitUntil(work) : undefined;
}

/**
 * 推送响应带 Server-Timing：deliver 是从开始投递到 APNs 全部回话用了多少毫秒，total 是从收下请求算起。
 * 发送方在浏览器开发者工具、curl -v 里就看得到慢在哪一段。只有时长，不带任何内容
 */
function withTiming(res: Response, startedAt: number, deliverMs?: number): Response {
  const total = Date.now() - startedAt;
  const parts = [...(deliverMs === undefined ? [] : [`deliver;dur=${deliverMs};desc="APNs"`]), `total;dur=${total}`];
  res.headers.set("server-timing", parts.join(", "));
  res.headers.set("timing-allow-origin", "*");
  return res;
}

/**
 * POST /push —— 带 device_key 或 device_keys 的批量接口。App 的「推一条试试」、快捷指令也走这里。
 *
 * 请求和路径式推送同一套解析（JSON、表单、multipart、纯文字里的 JSON；query、请求头；别名、开关、markdown，见 push.ts collectBatch），
 * key 写在请求体、地址上的 ?device_key= 或者 Authorization: Bearer 里。每个 key 各自合上自己通道的默认值、各自检查，
 * 结果逐个列在 results 里，各带一个 code（单推这个 key 会回的状态码）。
 * 被去重压掉的算收下了，不算失败 —— 和路径式一样：回 4xx 的话发送方会一直重试，越重试越重复。
 * 响应的形状不变：App 的「推一条试试」和快捷指令读的就是它。
 * 超过 28 个（最多 500 个）、或者一批牵涉的人和设备太多的：部署里开了后台排队就回 202 和批次编号，
 * 在后台分段推（见 batch.ts）；没开照旧回 400。大陆运行时最多 500 个当场推完
 */
async function handleJsonPush(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
  const startedAt = Date.now();
  const url = new URL(request.url);
  // 自建实例的域名：按钮和回调地址不能指回 Pigeon 自己（见 actions.ts urlProblem）
  const host = url.host;
  // 声明的长度已经超了：不必读
  if (declaredTooLarge(request)) return bodyTooLarge();
  let batch;
  try {
    batch = await collectBatch(request, url);
  } catch (err) {
    if (err instanceof BodyTooLarge) return bodyTooLarge();
    throw err;
  }
  if (batch.rejected) return fail(400, batch.rejected);
  const { own, warnings } = batch;

  const keys = [...batch.keys];
  const bearer = bearerKey(request);
  if (keys.length === 0 && bearer) keys.push(bearer);

  if (keys.length === 0) {
    // 请求体没读懂（写坏的 JSON 之类）：把原因一起说出来
    return fail(400, warnings.length ? `缺少 device_key 或 device_keys：${warnings.join("；")}` : "缺少 device_key 或 device_keys");
  }
  // 上限：同步推的 28 个；开了后台排队、或者是大陆运行时（没有子请求上限）的 500 个（见 batch.ts batchKeyLimit）
  const limit = batchKeyLimit(env);
  if (keys.length > limit) return fail(400, tooManyKeysMessage(limit));
  const mainland = env.DEPLOYMENT_REGION === "mainland";
  const queued = !mainland && hasBatchQueue(env);
  const ignored = [...ignoredParams(own), ...batch.ignored];
  const job = { own, warnings, host };
  // 超过同步上限的交给后台排队：回 202 和批次编号，GET /push/batch/{编号} 查结果
  if (queued && keys.length > MAX_BATCH_KEYS) return enqueueBatch(env, request, url, keys, job, ignored);

  const { entries, overBudget, fit } = await resolveBatch(env, keys, own, mainland ? Infinity : BATCH_BUDGET);
  // 一批牵涉的人和设备太多、一次请求推不完：开了后台排队的照样排进去，没开的整批拒掉，说清楚放得下前几个
  // （整批已经查过一遍、有存在的 key，排队前不必再抽查）
  if (overBudget) return queued ? enqueueBatch(env, request, url, keys, job, ignored, { probed: true }) : fail(400, overBudgetMessage(fit));

  // 不止一个 key 的：一个 key 出了异常只记它自己失败（见 batch.ts pushEntries），不然整批回 5xx、其余的却已推出，
  // 发送方照着重试，每个人收两遍（大陆一次最多 500 个）。只推一个 key 的照旧交给兜底
  const { outcomes, failures } = await pushEntries(env, entries, job, { request, via: "/push" }, deferWith(ctx), { contain: keys.length > 1 });

  const delivered = outcomes.reduce((sum, o) => sum + o.delivered, 0);
  // 整批推的通道额度都一样（多半如此）才带 RateLimit-Policy：几个通道各是各的数，一个头说不清。
  // 不带 RateLimit：哪一档用完了是各个 key 自己的事，看 results 里的 throttled 和 code
  // 部署里没有限流绑定（谁也不拦）就不报（见 push.ts advertisedLimits）
  const tier = sharedTier(entries.flatMap(({ found }) => (found && env.RL_PUSH ? [pushLimits(env, found.channel)] : [])));
  if (failures.size === outcomes.length) {
    const kinds = new Set(failures.values());
    const first = outcomes[0]?.error ?? "推送失败";
    // 整批都是同一类原因时，状态码跟着它走：内容太长 413（该缩短内容，不是换 key 重试）、限流 429（该等一会儿）
    if (kinds.size === 1 && kinds.has("tooLarge")) return fail(413, first, outcomes);
    if (kinds.size === 1 && kinds.has("limited")) return withRateLimit(rateLimited(first), tier);
    if (kinds.size === 1 && kinds.has("gone")) return fail(410, first, outcomes);
    // Apple 或服务端自己的问题：和路径式一样回 502。回 4xx 的话，发送方会当成请求写错了，这条就此丢掉
    if (kinds.size === 1 && kinds.has("upstream")) return fail(502, first, outcomes);
    return fail(400, `全部推送失败：${first}`, outcomes);
  }
  const allSuppressed = outcomes.every((o) => o.suppressed);
  return withRateLimit(withTiming(ok({
    delivered,
    results: outcomes,
    // 别家推送服务特有的参数（见 compat/params.ts）也列进去（同路径式）
    ignored,
    ...(allSuppressed ? { suppressed: "duplicate" } : {}),
  }), startedAt), tier);
}

/** 这几个通道的额度都一样时给出那一档；各不相同、或者一个都没查到，给 undefined */
function sharedTier(tiers: PushTier[]): PushTier | undefined {
  return new Set(tiers.map(rateLimitPolicy)).size === 1 ? tiers[0] : undefined;
}

/**
 * 路径式推送： /{key} · /{key}/{body} · /{key}/{title}/{body} · /{key}/{title}/{subtitle}/{body}，
 * 或者根路径 / 加 Authorization: Bearer {key}。
 */
async function handlePathPush(
  request: Request,
  env: Env,
  url: URL,
  key: string,
  pathText: string[],
  ctx?: ExecutionContext,
): Promise<Response> {
  const startedAt = Date.now();
  if (isPreviewRequest(request)) return previewSkipped();
  // 声明的长度已经超了：连 KV 都不必查
  if (declaredTooLarge(request)) return bodyTooLarge();
  const resolved = await resolveSender(env, key);
  if (!resolved) {
    if (!(await allowKeyMiss(env, request))) return rateLimited(KEY_MISS_MESSAGE);
    // 换掉的地址、删掉的发送令牌：说清楚是停用了，不让人以为是自己抄错了（见 tokens.ts）
    const gone = await retiredMessage(env, key, request, "/{key}");
    if (gone) return fail(410, gone);
    return fail(404, "这个 key 不存在。先在 App 里注册，或检查有没有拼错");
  }
  const { channel, recipients } = resolved;
  // 换下来、还在「再用 7 天」里的旧地址：照常推，提醒创建者（一天最多一次，见 tokens.ts）
  await noteOldKeyUse(env, resolved, request, "/{key}");
  const suspended = suspensionRejection(channel);
  if (suspended) return fail(403, suspended);
  const refused = await senderRefusal(env, resolved);
  if (refused) return refused.status === 429 ? rateLimited(refused.message) : fail(refused.status, refused.message);
  // 限流放在读请求体之前：失控的脚本连请求体都不必读。超过软上限的照收、静默送达（见 push.ts pushGate）
  const gate = await pushGate(env, channel, recipients);
  // 这个通道每分钟的两档（高频通道的数不同）：拒收的话、RateLimit-Policy 头都按它说
  const limits = pushLimits(env, channel);
  if (gate === "hard") return rateLimited(throttledMessage(channel, limits), RATE_WINDOW_SECONDS, limits);

  let collected;
  try {
    collected = await collectRequest(request, url, pathText, channel);
  } catch (err) {
    if (err instanceof BodyTooLarge) return bodyTooLarge();
    throw err;
  }
  const { own, warnings } = collected;
  // 用发送令牌推的：按令牌的级别上限收一收（见 tokens.ts limitToToken）
  const limited = limitToToken(collected.params, resolved.token);
  const params = limited.params;
  if (isRetraction(params) && !params.id) return fail(400, RETRACT_NEEDS_ID);
  if (!hasContent(params)) {
    // 请求体不为空却没认出正文：把原因说出来，比一句「没有内容」好查得多
    return fail(400, warnings.length ? `没有内容可推：${warnings.join("；")}` : "没有内容可推 —— 在路径或参数里给个 body");
  }
  const rejection = plaintextRejection(channel, params, own);
  if (rejection) return fail(400, rejection);
  // 自定义按钮 / 回调地址写错了：当场回绝，别推一条没有按钮的通知让发送方到手机上才发现
  const badAction = interactionRejection(channel, own, url.host, resolved.token);
  if (badAction) return fail(400, badAction);
  // 群组的明文推送过一遍违禁词表（见 contentfilter.ts）
  const blocked = await contentRejection(env, channel, params);
  if (blocked) return fail(400, blocked);

  const deliverStarted = Date.now();
  const report = await deliver(env, channel, recipients, params, {
    ...senderOptions(resolved.token, channel),
    ...(gate === "soft" ? { throttled: true } : {}),
    defer: deferWith(ctx),
  });
  const deliverMs = Date.now() - deliverStarted;
  // 投递之后的回应都带 Server-Timing 和 RateLimit-Policy；这条是超过照常响的额度、静默送达的，再带 RateLimit（"ring" 用完了）
  const timed = (res: Response) => withRateLimit(withTiming(res, startedAt, deliverMs), advertisedLimits(env, limits), gate === "soft" ? "ring" : undefined);
  const { results, delivered } = report;
  // 解析请求时的提示排在前面：它们说的是「你发来的东西」，截断之类说的是「推出去的样子」
  report.warnings = [...warnings, ...limited.warnings, ...plaintextNotes(channel, own), ...oldKeyNotes(resolved), ...(report.warnings ?? [])];
  // 别家推送服务特有的参数（见 compat/params.ts）也列进去
  const ignored = [...ignoredParams(own), ...collected.ignored];

  if (report.rejection) {
    const { status, message, bytes, limit } = report.rejection;
    return timed(fail(status, message, { bytes, limit }));
  }
  // 被去重压掉也算收下了 —— 回 4xx 的话发送方会一直重试，越重试越重复
  if (report.suppressed) {
    return timed(ok({ suppressed: "duplicate", channel: channel.name, ...reportFields(report, ignored) }));
  }
  if (results.length === 0) {
    return timed(fail(410, "这个通道下没有可用设备，请在 App 里重新注册"));
  }
  if (delivered === 0) {
    // 失败时也回带尝试了几台设备 —— 群组推送失败时，知道「推了几个人」是排查的第一步。
    // 状态码按责任归类（设备失效 410、服务端或 Apple 的问题 502），原始 reason 附在 data 里
    const failure = explainFailures(results);
    return timed(fail(failure.status, failure.message, {
      devices: results.length,
      reason: failure.reason,
      ...reportFields(report, ignored),
    }));
  }
  return timed(ok({
    ...reportFields(report, ignored),
    delivered,
    devices: results.length,
    channel: channel.name,
    ...(report.quieted ? { quieted: true } : {}),
    // 因接收者开了免打扰而静默送达的设备数 —— 发送方排查「为什么没响」看这个
    ...(report.muted ? { muted: report.muted } : {}),
    // 排上了重复提醒：隔几分钟、提醒到几点、消息 id（带同一个 id 推 status=resolved 可以提前停）
    ...(report.repeat ? { repeat: report.repeat } : {}),
  }));
}

/**
 * /account 及其子路径。
 *
 *   POST   /account
 *   GET    /account/{id}
 *   PATCH  /account/{id}                                显示名、个人偏好、加密主密钥指纹
 *   DELETE /account/{id}                                删除账号
 *   DELETE /account/{id}/e2e                            重置加密（主密钥丢了时的最后办法）
 *   PUT    /account/{id}/keys/{cid}                     保管包裹后的群密钥
 *   DELETE /account/{id}/keys/{cid}
 *   POST   /account/{id}/devices
 *   DELETE /account/{id}/devices/{token}
 *   PUT    /account/{id}/devices/{token}/activity-start-token  实时活动的开始令牌（DELETE 删掉），见 routes/live.ts
 *   GET    /account/{id}/devices/{token}/missed?since=…     离线补收：取离线期间漏掉的（PUT 打开、DELETE 关掉），见 routes/missed.ts
 *   POST   /account/{id}/devices/{token}/received           离线补收：报「收到了」，服务端删掉存着的那份
 *   PUT    /account/{id}/activities/{cid}/{mid}               某件事的实时活动在这台设备上的更新令牌
 *   POST   /account/{id}/channels
 *   PATCH  /account/{id}/channels/{cid}                 仅创建者
 *   DELETE /account/{id}/channels/{cid}                 创建者=删除，成员=退出
 *   POST   /account/{id}/channels/{cid}/key             换 key，仅创建者（…/key 后面多一段一律 404）
 *   GET    /account/{id}/channels/{cid}/key-status      30 天内换下来的地址，仅创建者（见 routes/keyrestore.ts）
 *   POST   /account/{id}/channels/{cid}/key-restore     撤销更换、恢复旧地址，仅创建者
 *   DELETE /account/{id}/channels/{cid}/key-grace       「旧地址再用 7 天」提前结束，仅创建者
 *   POST   /account/{id}/channels/{cid}/e2e             换端到端加密密钥（版本号加一，群组附上给成员的包裹），仅创建者
 *   POST   /account/{id}/channels/{cid}/invites         生成邀请码，仅创建者
 *   GET    /account/{id}/channels/{cid}/invites         还有效的邀请，仅创建者
 *   DELETE /account/{id}/channels/{cid}/invites         作废全部邀请，仅创建者
 *   DELETE /account/{id}/channels/{cid}/invites/{code}  作废一个邀请码，仅创建者
 *   GET    /account/{id}/channels/{cid}/members         成员与禁入名单，仅创建者
 *   DELETE /account/{id}/channels/{cid}/members/{mid}   移除成员（可同时作废邀请、禁止再加入），仅创建者
 *   DELETE /account/{id}/channels/{cid}/bans/{mid}      解除禁入，仅创建者
 *   GET    /account/{id}/channels/{cid}/tokens          发送令牌，仅创建者
 *   POST   /account/{id}/channels/{cid}/tokens          新建发送令牌，仅创建者
 *   PATCH  /account/{id}/channels/{cid}/tokens/{tid}    改名、改限制、停用，仅创建者
 *   DELETE /account/{id}/channels/{cid}/tokens/{tid}    删除发送令牌，仅创建者
 *   ANY    /account/{id}/channels/{cid}/messages        已停用：群组只接收推送，任何方法一律 403 group_messages_retired
 *   POST   /account/{id}/channels/{cid}/ack             认领一条消息，成员也可以
 *   POST   /account/{id}/channels/{cid}/actions         点了通知按钮：服务端核对签名后代发，成员也可以（见 routes/actions.ts）
 *   GET    /account/{id}/channels/{cid}/callback-secret 通道回调密钥（POST 重置），仅创建者
 *   POST   /account/{id}/channels/{cid}/report          举报这个群或其中一条消息，仅成员
 *   POST   /account/{id}/channels/{cid}/block           屏蔽群主：退群并拒收他之后的邀请，仅成员
 *   DELETE /account/{id}/blocked/{ownerId}              解除屏蔽
 *   GET    /account/{id}/invites/{code}                 加入前预览
 *   POST   /account/{id}/invites/{code}                 凭邀请码加入
 *   GET    /account/{id}/watches                        我建的监控
 *   POST   /account/{id}/watches                        新建监控（掉线 / 关键词 / 心跳）
 *   DELETE /account/{id}/watches/{wid}                  删除监控
 *   PATCH  /account/{id}/watches/{wid}                  编辑监控：字段、暂停与恢复、维护窗口
 *   POST   /account/{id}/watches/{wid}/check            立即检测（网址监控，每分钟一次）
 *   GET    /account/{id}/watches/{wid}/history          状态变化、24 小时的检查、30 天的可用率
 *   POST   /account/{id}/selftest                       通知体检：往返测速、告警演练与收尾
 */
async function routeAccount(
  request: Request,
  env: Env,
  segments: string[],
): Promise<Response> {
  const [, id, section, target, sub, subTarget] = segments;
  const method = request.method;

  if (!id) {
    if (method !== "POST") return fail(405, "新建账号请用 POST /account");
    return handleCreateAccount(request, env);
  }

  if (!section) {
    if (method === "GET") return handleGetAccount(request, env, id);
    if (method === "PATCH") return handleUpdateAccount(request, env, id);
    if (method === "DELETE") return handleDeleteAccount(request, env, id);
    return fail(405, "只支持 GET、PATCH 或 DELETE");
  }

  // 群里发消息已停用：群组只接收推送地址和发送令牌推来的消息。1.1 (155) 及更早的 App 还有发消息的入口，
  // 这里不管什么方法一律回 403（那版 App 收到 403 会刷新账号，原样显示 message）。
  // 放在鉴权和下面的大陆身份检查之前：不读存储、不占限流
  if (section === "channels" && target && sub === "messages") return groupMessagesRetired();

  if (env.SECURITY && target && ["channels", "keys", "activities"].includes(section ?? "")) {
    const safety = (method === "DELETE" && sub !== "bans") || sub === "report" || sub === "block";
    if (!safety) {
      const account = await requireAuth(request, env, id);
      if (account instanceof Response) return account;
      const channel = await requireChannel(env, account, target, false);
      if (channel instanceof Response) return channel;
      await authorizeChannelInteraction(env, channel, account.id);
    }
  }


  if (section === "selftest") {
    if (method !== "POST") return fail(405, "只支持 POST");
    return handleSelftest(request, env, id);
  }

  if (section === "reports") return handleReportStatus(request, env, id, target, sub);

  if (section === "e2e") {
    if (method !== "DELETE") return fail(405, "只支持 DELETE");
    return handleResetEncryption(request, env, id);
  }

  if (section === "keys") {
    if (!target) return fail(400, "缺少通道 id");
    if (method === "PUT") return handleSetWrappedKey(request, env, id, target);
    if (method === "DELETE") return handleRemoveWrappedKey(request, env, id, target);
    return fail(405, "只支持 PUT 或 DELETE");
  }

  if (section === "devices") {
    if (!target) {
      if (method !== "POST") return fail(405, "只支持 POST");
      return handleAddDevice(request, env, id);
    }
    if (sub === "activity-start-token") return handleActivityStartToken(request, env, id, target);
    if (sub === "missed") return handleMissed(request, env, id, target);
    if (sub === "received") return handleReceived(request, env, id, target);
    if (method !== "DELETE") return fail(405, "只支持 DELETE");
    return handleRemoveDevice(request, env, id, target);
  }

  if (section === "activities") {
    if (!target || !sub || subTarget !== undefined) return fail(404, "用法：PUT /account/{id}/activities/{通道 id}/{消息 id}");
    return handleActivityToken(request, env, id, target, sub);
  }


  if (section === "identity") {
    if (!env.SECURITY || sub !== undefined) return fail(404, "没有这个接口");
    const account = await requireAuth(request, env, id);
    if (account instanceof Response) return account;
    // Provider calls run outside the business mutation lock; final proof consumption is local only.
    const run = () => env.SECURITY!.handleIdentityRequest(request, id, target, env.SECURITY_CONTEXT);
    return target ? run() : withStorageMutation(env, run);
  }

  if (section === "invites") {
    if (!target) return fail(400, "缺少邀请码");
    if (method === "GET") return handlePreviewInvite(request, env, id, target);
    if (method === "POST") return handleJoinInvite(request, env, id, target);
    return fail(405, "只支持 GET 或 POST");
  }

  if (section === "blocked") {
    if (!target) return fail(400, "缺少被屏蔽者的账号 id");
    if (method !== "DELETE") return fail(405, "只支持 DELETE");
    return handleUnblock(request, env, id, target);
  }

  if (section === "watches") {
    if (!target) {
      if (method === "GET") return handleListWatches(request, env, id);
      if (method === "POST") return handleCreateWatch(request, env, id);
      return fail(405, "只支持 GET 或 POST");
    }
    // 监控管理（编辑、立即检测、历史）在 routes/watches.ts
    if (sub === "check") return method === "POST" ? handleCheckWatch(request, env, id, target) : fail(405, "只支持 POST");
    if (sub === "history") return method === "GET" ? handleWatchHistory(request, env, id, target) : fail(405, "只支持 GET");
    if (sub) return fail(404, "没有这个接口");
    if (method === "PATCH") return handlePatchWatch(request, env, id, target);
    if (method !== "DELETE") return fail(405, "只支持 PATCH 或 DELETE");
    return handleDeleteWatch(request, env, id, target);
  }

  if (section === "channels") {
    if (!target) {
      if (method !== "POST") return fail(405, "只支持 POST");
      return handleAddChannel(request, env, id);
    }
    if (!sub) {
      if (method === "PATCH") return handleUpdateChannel(request, env, id, target);
      if (method === "DELETE") return handleRemoveChannel(request, env, id, target);
      return fail(405, "只支持 PATCH 或 DELETE");
    }
    if (sub === "key") {
      // …/key 后面多一段一律 404。原先只看这一段，POST …/key/restore 也会被当成换地址 ——
      // 新版 App 拿新接口试探服务端时，就把刚换出来的地址又换掉一次
      if (subTarget !== undefined) return fail(404, "没有这个接口");
      if (method !== "POST") return fail(405, "只支持 POST");
      return handleRotateKey(request, env, id, target);
    }
    // 撤销更换、恢复旧地址（见 routes/keyrestore.ts）。路径刻意不在 …/key 下面：老服务端回 404，App 据此隐藏
    if (sub === "key-status") {
      if (subTarget !== undefined) return fail(404, "没有这个接口");
      if (method !== "GET") return fail(405, "只支持 GET");
      return handleKeyStatus(request, env, id, target);
    }
    if (sub === "key-restore") {
      if (subTarget !== undefined) return fail(404, "没有这个接口");
      if (method !== "POST") return fail(405, "只支持 POST");
      return handleKeyRestore(request, env, id, target);
    }
    // 「旧地址再用 7 天」提前结束（见 routes/keyrestore.ts）。同样不在 …/key 下面：老服务端回 404
    if (sub === "key-grace") {
      if (subTarget !== undefined) return fail(404, "没有这个接口");
      if (method !== "DELETE") return fail(405, "只支持 DELETE");
      return handleEndKeyGrace(request, env, id, target);
    }
    if (sub === "e2e") {
      if (method !== "POST") return fail(405, "只支持 POST");
      return handleRotateE2eKey(request, env, id, target);
    }
    if (sub === "invites") {
      if (!subTarget) {
        if (method === "POST") return handleCreateInvite(request, env, id, target);
        if (method === "GET") return handleListInvites(request, env, id, target);
        if (method === "DELETE") return handleRevokeAllInvites(request, env, id, target);
        return fail(405, "只支持 GET、POST 或 DELETE");
      }
      if (method !== "DELETE") return fail(405, "只支持 DELETE");
      return handleRevokeInvite(request, env, id, target, subTarget);
    }
    if (sub === "bans") {
      if (!subTarget) return fail(400, "缺少账号 id");
      if (method !== "DELETE") return fail(405, "只支持 DELETE");
      return handleUnban(request, env, id, target, subTarget);
    }
    if (sub === "ack") {
      if (method !== "POST") return fail(405, "只支持 POST");
      return handleAck(request, env, id, target);
    }
    // 点了通知按钮：http / reply 交给服务端代发（见 routes/actions.ts）
    if (sub === "actions") {
      if (method !== "POST") return fail(405, "只支持 POST");
      return handleChannelActions(request, env, id, target);
    }
    // 通道回调密钥：创建者可读、可重置。代发按钮、发回调事件时用它签名
    if (sub === "callback-secret") {
      if (method === "GET") return handleGetCallbackSecret(request, env, id, target);
      if (method === "POST") return handleRegenCallbackSecret(request, env, id, target);
      return fail(405, "只支持 GET 或 POST");
    }
    if (sub === "tokens") return handleTokens(request, env, id, target, subTarget);
    if (sub === "report") {
      if (method !== "POST") return fail(405, "只支持 POST");
      return handleReport(request, env, id, target);
    }
    if (sub === "block") {
      if (method !== "POST") return fail(405, "只支持 POST");
      return handleBlock(request, env, id, target);
    }
    if (sub === "members") {
      if (!subTarget) {
        if (method !== "GET") return fail(405, "只支持 GET");
        return handleListMembers(request, env, id, target);
      }
      if (method !== "DELETE") return fail(405, "只支持 DELETE");
      return handleRemoveMember(request, env, id, target, subTarget);
    }
  }

  return fail(404, "没有这个接口");
}

const app = {
  /**
   * cron 触发（见 wrangler.toml 的 triggers.crons）。两个 cron 各管一摊：整 5 分钟那个把到点的监控抓一遍、
   * 看心跳有没有按时报到；错开 2 分钟那个补发重复提醒。分成两次调用，各自一份 KV 操作和时长额度，
   * 一边再忙也拖不垮另一边（分派见 watch.ts runCron）
   */
  async scheduled(event: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    // 用计划时刻而不是 Date.now()。实际触发会晚几百毫秒到几秒，每轮还不一样：按实际时刻记下
    // 「上次检查 / 下次提醒」，下一轮只要比上一轮早到一毫秒就算没到点，5 分钟一次的事整整晚一轮。
    // 计划时刻正好落在 5 分钟整点上，没有这种抖动
    const now = event.scheduledTime || Date.now();
    // 补发的提醒、到期撤回也推 Apple Watch：等这一轮自己登记的手表推送做完再算结束（见 wrist.ts wristWork）。
    // 只等自己的 —— 大陆的 Node 进程里别的请求的手表推送不算，不然推送不断时这一轮永远做不完
    const wrist = wristWork();
    ctx.waitUntil(runCron({ ...env, WRIST_WORK: wrist.add }, event.cron, now).finally(() => wrist.settled()));
  },

  async fetch(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const plaintext = plaintextResponse(request, url, url.pathname.split("/").filter(Boolean)[0]);
    if (plaintext) return plaintext;
    // 自己发出的代发、回调绕回来了（指向了 workers.dev 这类认不出的别名）：不当成推送处理
    if (isOwnOutbound(request)) return fail(403, "Pigeon 不接收自己发出的代发和回调请求：按钮和回调的地址不能指向 Pigeon");

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS });
    }

    const segments = url.pathname
      .split("/")
      .filter(Boolean)
      .map((s) => {
        try {
          return decodeURIComponent(s);
        } catch {
          return s;
        }
      });

    const head = segments[0];

    if (!head) {
      // 推送 key 也可以放在 Authorization: Bearer 里，地址就只剩根路径
      const bearer = bearerKey(request);
      if (bearer) return withCors(await handlePathPush(request, env, url, bearer, [], ctx));
      if (request.method === "GET" || request.method === "HEAD") return publicPageResponse(request, url, "/");
      // 原先落到落地页上：POST 回一整页 HTML，脚本只看到 200，以为推成功了
      return withCors(missingKey(url));
    }

    switch (head) {
      case "ping":
        return withCors(handlePing());
      case "healthz":
        return handleHealthz();
      case "info":
        return withCors(handleInfo(env, await lastSweepTimes(env)));
      case "privacy":
        if (segments.length > 1) return withCors(fail(404, "没有这个页面"));
        return publicPageResponse(request, url, "/privacy");
      // 站点图标，与 App 图标同源
      case "favicon.ico":
      case "favicon.png":
        return iconResponse(32);
      case "apple-touch-icon.png":
        return iconResponse(180);

      case "terms":
        if (segments.length > 1) return withCors(fail(404, "没有这个页面"));
        return publicPageResponse(request, url, "/terms");

      // 文档站。/docs/{节} 跳到 /docs#{节}（见 docs.ts）
      case "docs": {
        if (segments.length === 1) return publicPageResponse(request, url, "/docs");
        const target = segments.length === 2 ? publicDocsRedirect(request, url, segments[1] ?? "") : null;
        if (!target) return withCors(fail(404, "没有这个页面"));
        return target;
      }

      // 给搜索引擎：公开的只有首页、文档、帮助、隐私政策、使用条款（见 seo.ts）
      case "robots.txt":
        return textResponse(robotsTxt(url.host), "text/plain");
      case "sitemap.xml":
        return textResponse(sitemapXml(url.host), "application/xml");

      // 帮助与支持：App Store 的 Support URL、App 里「联系我们」都指到这里
      case "support":
        if (segments.length > 1) return withCors(fail(404, "没有这个页面"));
        return publicPageResponse(request, url, "/support");

      // 网页发送页。推送 key 在链接 # 之后，服务器看不到；页面本身不含任何 key。
      // 中文、英文按浏览器的语言（?lang= 优先）；协商出来的语言不让共享缓存存，写明了 ?lang= 的照常缓存
      case "send": {
        if (segments.length > 1) return withCors(fail(404, "没有这个页面"));
        const language = siteLanguage(request, url);
        const explicit = url.searchParams.has("lang");
        const res = html(sendPage(url.host, language), 200, explicit ? PAGE_CACHE : "private, max-age=0, must-revalidate", [await scriptHash(SEND_SCRIPT)]);
        res.headers.set("content-language", language === "en" ? "en" : "zh-CN");
        res.headers.set("vary", "Accept-Language");
        return res;
      }

      // 发送令牌的网页：只能发通知。令牌在路径里，页面先写明发给哪个通道（见 tokenpage.ts）
      case "s":
        return handleTokenPage(request, env, url, segments);

      // 第三方工具的「连接 Pigeon」：装了 App 的手机由通用链接直接进 App，走到这里的是没装、或者在电脑上打开的（见 connect.ts）。
      // 查询串是工具写的：原样转交给 pigeon://connect，页面上只显示转义过的工具名。不缓存、不设 Cookie
      case "connect": {
        if (segments.length > 1) return withCors(fail(404, "没有这个页面"));
        if (request.method !== "GET" && request.method !== "HEAD") return withCors(fail(405, "/connect 只接受 GET"));
        const language = siteLanguage(request, url);
        const res = html(connectPage(url.host, url.search.replace(/^\?/, ""), language, request.headers.get("user-agent") ?? ""), 200, "no-store");
        res.headers.set("content-language", language === "en" ? "en" : "zh-CN");
        res.headers.set("vary", "Accept-Language");
        return res;
      }

      // 心跳报到：定时任务跑完 curl 一下 /hb/{id}，失败了打 /hb/{id}/fail
      case "hb": {
        const [, id, action, extra] = segments;
        if (!id || extra !== undefined) {
          return withCors(fail(404, "用法：/hb/{id} 报到，/hb/{id}/start 开始，/hb/{id}/fail 报告失败，/hb/{id}/{退出码}"));
        }
        return withCors(await handleHeartbeat(request, env, url, id, action));
      }

      // 通用链接校验文件。iOS 装 App 时会来拉这个，必须是 JSON、不重定向、不鉴权
      case ".well-known":
        if (segments[1] === "apple-app-site-association") {
          return new Response(appSiteAssociation(), {
            headers: { "content-type": "application/json", "cache-control": "public, max-age=3600" },
          });
        }
        return withCors(fail(404, "没有这个文件"));

      // 仅供本地 API 测试（run-api.sh 以 --var PIGEON_TEST_ADMIN:1 启动 wrangler dev）。
      // 线上从不设置这个变量，这些路径在 nfo.im 上永远 404；线上的停用走 npm run mod。
      case "__test__": {
        const [, action, target] = segments;
        if (env.PIGEON_TEST_ADMIN !== "1" || request.method !== "POST") {
          return withCors(fail(404, "没有这个接口"));
        }
        // 验证顶层兜底：处理中途抛出没人接的异常
        if (action === "throw") throw new Error("测试用的未捕获异常");
        // 按钮凭据的签名预言机：payload 里的 act_sig 测试看不到，这里用服务端自己的签名器
        // 就 (通道 id, 消息 id, 按钮定义) 签一个，测试拿它去打 actions 接口（线上永远 404）
        if (action === "sign-actions" && target) {
          const parsed = parseActions(await readBodyText(request));
          if ("error" in parsed) return withCors(fail(400, parsed.error));
          const compact = compactActions(parsed.actions);
          const mid = url.searchParams.get("mid") ?? "";
          return withCors(ok({ actions: compact, act_sig: await actionSignature(env, target, mid, compact) }));
        }
        // 本地连不上 APNs，拿不到真的「token 已失效」—— 直接立墓碑，看账号那一侧怎么摘
        if (action === "dead-token" && target) {
          await markDeadTokens(env, [target]);
          return withCors(ok({ dead: true }));
        }
        // 某个监控在 KV 里留下的键：删号、删通道之后该一把不剩，报到只该动状态键
        if (action === "watch-keys" && target) {
          return withCors(ok(await watchFootprint(env, target)));
        }
        // 手动跑一轮监控巡检：?now= 指定时刻，?only= 只看这几个监控（逗号分隔）——
        // 同一个本地库里别的测试留下的监控不去碰，也不去抓它们的网址
        if (action === "cron" && target === "watches") {
          const now = Number(url.searchParams.get("now")) || Date.now();
          const only = (url.searchParams.get("only") ?? "").split(",").filter(Boolean);
          return withCors(ok(await sweepWatches(env, now, only.length ? { only: new Set(only) } : {})));
        }
        const channel = target ? await getChannel(env, target) : null;
        if (!channel || (action !== "suspend" && action !== "restore")) {
          return withCors(fail(404, "没有这个接口"));
        }
        await setSuspended(env, channel, action === "suspend", "测试");
        return withCors(ok({ id: channel.id, suspended: action === "suspend" }));
      }

      // 端到端加密推送工具。和仓库里的 tools/pigeon-send.mjs 逐字节一致（测试会核对）
      case "tools":
        if (segments[1] === "pigeon-send.mjs") {
          return new Response(SENDER_SCRIPT, {
            headers: {
              "content-type": "text/javascript; charset=utf-8",
              "cache-control": "public, max-age=300",
            },
          });
        }
        // 命令行包装器：和仓库里的 tools/pigeon.sh 逐字节一致。按纯文字下发，浏览器里点开就能读
        if (segments[1] === "pigeon.sh") {
          return new Response(WRAPPER_SCRIPT, {
            headers: {
              "content-type": "text/plain; charset=utf-8",
              "cache-control": "public, max-age=300",
              "x-content-type-options": "nosniff",
            },
          });
        }
        // 自建加密中继：relay/build.mjs 打成的一个文件，和它的 SHA-256（见 scripts/embed-tools.mjs）。
        // 下载后先对校验和再跑；谁都可以从源码自己打一遍，逐字节一样
        if (segments[1] === "pigeon-relay.mjs" && RELAY_SCRIPT) {
          return new Response(RELAY_SCRIPT, {
            headers: {
              "content-type": "text/javascript; charset=utf-8",
              "cache-control": "public, max-age=300",
              "x-content-type-options": "nosniff",
            },
          });
        }
        if (segments[1] === "pigeon-relay.mjs.sha256" && RELAY_SHA256) {
          return new Response(`${RELAY_SHA256}  pigeon-relay.mjs\n`, {
            headers: {
              "content-type": "text/plain; charset=utf-8",
              "cache-control": "public, max-age=300",
              "x-content-type-options": "nosniff",
            },
          });
        }
        return withCors(fail(404, "没有这个工具"));

      // 群组邀请落地页。不缓存：邀请会过期、群会被删、人数会变
      case "i": {
        // 与 App 里的预览、加入共用一个按 IP 的计数：网页上同样能挨个试邀请码
        // 中文、英文按浏览器的语言（?lang= 优先），和公开页面同一套（见 publicsite.ts）
        const language = siteLanguage(request, url);
        if (!(await allowIp(env.RL_IP, request, "invite"))) {
          const limited = rateLimitedInvitePage(url.host, language);
          const res = html(limited.html, limited.status, "no-store");
          res.headers.set("retry-after", String(RATE_WINDOW_SECONDS));
          return res;
        }
        // 群主作废了的邀请，和过期的一样按「已失效」处理
        const invite = (await openInvite(env, segments[1] ?? ""))?.invite ?? null;
        const found = invite ? await getChannel(env, invite.channelId) : null;
        // 停用的群在公开页面上按「不存在」处理：不对外张扬审核结果，也不再替它引流
        const channel = found && !found.suspended ? found : null;
        const owner = channel ? await getAccount(env, channel.ownerId) : null;
        const page = invitePage(url.host, invite?.code ?? "", invite, channel, owner ? displayName(owner) : undefined, {
          userAgent: request.headers.get("user-agent") ?? "",
          language,
        });
        const hashes = await Promise.all((page.scripts ?? []).map(scriptHash));
        const res = html(page.html, page.status, "no-store", hashes);
        res.headers.set("content-language", language === "en" ? "en" : "zh-CN");
        res.headers.set("vary", "Accept-Language");
        return res;
      }

      case "account":
        return withCors(await routeAccount(request, env, segments));

      case "push":
        // GET /push/batch/{编号}：后台排队推的那一批每个 key 的结果（见 batch.ts）。凭据同 /push：Bearer 或 ?device_key=
        if (segments[1] === "batch" && request.method !== "POST") {
          if (!segments[2] || segments.length > 3) return withCors(fail(404, "用法：GET /push/batch/{编号}，带上这一批里任意一个 key"));
          return withCors(await handleBatchStatus(request, env, segments[2], bearerKey(request) ?? url.searchParams.get("device_key")));
        }
        if (request.method !== "POST") return withCors(fail(405, "/push 只接受 POST"));
        return withCors(await handleJsonPush(request, env, ctx));

      // 群机器人的兼容地址：只能填完整机器人地址的工具，把域名换成这里就行（见 routes/robot.ts）
      case "cgi-bin":
      case "robot":
      case "open-apis":
      case "api":
      case "services":
        return withCors(await handleRobotMirror(request, env, url, segments));

      // AI 助手的 MCP 入口：POST /mcp/{key}（见 routes/mcp.ts）
      case "mcp":
        return withCors(await handleMcp(request, env, url, segments[1], segments[2]));

      case "hook": {
        const [, key, adapter] = segments;
        if (!key || !adapter) {
          return withCors(fail(400, "用法：POST /hook/{key}/{适配器名}"));
        }
        return withCors(await handleHook(request, env, key, adapter));
      }
    }

    if (RESERVED.has(head)) return withCors(fail(404, "没有这个接口"));

    // ── 路径式推送
    const [key, ...pathText] = stripSendSuffix(segments);
    if (!key) return withCors(missingKey(url));
    // GET /{key}/receipt/{id}：发送方查回执（见 routes/actions.ts）。放在路径式推送之前 ——
    // 推送不用 receipt 当标题；真要推一条正文是 receipt 的，放请求体即可
    if (request.method === "GET" && pathText.length === 2 && pathText[0] === "receipt" && pathText[1]) {
      return withCors(await handleReceipt(request, env, key, pathText[1], url));
    }
    // 请求体是群机器人格式（msgtype、msg_type、embeds、blocks）：按原格式解析、按原格式回话（见 routes/robot.ts）
    const peeked = pathText.length === 0 ? await peekRobotBody(request) : { request };
    if (peeked instanceof Response) return withCors(peeked);
    if (peeked.robot) return withCors(await handleRobotPush(peeked.request, env, url, key, peeked.robot));
    // 推送用原样的各段（保留「//」）：正文里没编码的网址拼得回来（见 push.ts pathFields）
    return withCors(await handlePathPush(peeked.request, env, url, key, pushPathText(url), ctx));
  },
};

export default {
  scheduled: app.scheduled,

  /**
   * 批量推送的后台排队（wrangler.toml 的 [[queues.consumers]]，见 batch.ts handleBatchQueue）。
   * 没开通队列的部署不会调到这里
   */
  async queue(batch: MessageBatch<unknown>, env: Env, ctx: ExecutionContext): Promise<void> {
    routeOutboundForTests(env);
    const wrist = wristWork();
    await handleBatchQueue(batch, { ...env, WRIST_WORK: wrist.add }, ctx);
    if (wrist.pending() > 0) ctx.waitUntil(wrist.settled());
  },

  /**
   * 顶层兜底：任何没接住的异常（KV 限流、存储抖动……）都回带 CORS 的 JSON 500。
   * 原先直接抛给运行时，App 和发送方拿到的是一张 1101 错误页 —— 解析不了，也看不出该不该重试。
   * 日志只记异常本身，不记路径：路径式推送的路径里就是推送 key。
   */
  async fetch(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
    routeOutboundForTests(env);
    try {
      if (env.DEPLOYMENT_REGION === "mainland" && !env.SECURITY) throw new SecurityUnavailable();
      const context = env.SECURITY_CONTEXT;
      const pathname = new URL(request.url).pathname;
      const publicRead = !request.headers.has("authorization") && ["GET", "HEAD", "OPTIONS"].includes(request.method) && ["/", "/healthz", "/ping", "/info", "/privacy", "/terms", "/support", "/service-capabilities", "/.well-known/apple-app-site-association", "/favicon.ico", "/favicon.png", "/apple-touch-icon.png", "/connect"].includes(pathname);
      if (env.SECURITY && !publicRead) await env.SECURITY.audit({ action: "request", outcome: "started" }, context);
      const special = env.SECURITY ? await env.SECURITY.handleRequest(request, context) : null;
      // 这个请求自己的 Apple Watch 推送（作后备的要等 20 秒，见 wrist.ts wristWork）：回应之后接着做完，只等自己的。
      // 大陆的 Node 运行时没有 ctx，后台照样跑完
      const wrist = wristWork();
      const response = special ?? await app.fetch(request, { ...env, WRIST_WORK: wrist.add }, ctx);
      if (wrist.pending() > 0 && typeof ctx?.waitUntil === "function") ctx.waitUntil(wrist.settled());
      if (env.SECURITY && !publicRead) await env.SECURITY.audit({ action: "request", outcome: response.status < 400 ? "completed" : "denied", accountId: context?.actorId, status: response.status, durationMs: context ? Date.now() - context.startedAt : undefined }, context);
      return response;
    } catch (err) {
      // 账号、监控、令牌这些接口读 JSON 超了上限（见 routes/account.ts readJSON）
      if (err instanceof BodyTooLarge) return withCors(bodyTooLarge(err.limit));
      if (err instanceof SecurityGateError) return withCors(fail(err.status, err.message, { reason: err.reason }));
      if (err instanceof StorageLimitError) return withCors(fail(400, err.message));
      if (env.DEPLOYMENT_REGION === "mainland") {
        // Exception strings may contain outbound URLs or credentials. Do not send them to journald.
        console.error("mainland_request_failed");
        return withCors(fail(503, "安全服务暂时不可用，请稍后再试"));
      }
      console.error("未处理的异常", err);
      return withCors(fail(500, "服务暂时出了点问题，请稍后再试"));
    }
  },
};
