/**
 * 自建加密中继的核心：收推送 → 在这台机器上加密 → 用发送令牌交给 Pigeon 官方服务。
 *
 * 认的写法和官方服务一样，解析用的就是服务端那份代码（打包时一起打进来，见 build.mjs），两边不会各认各的：
 *   /{key}/标题/正文 · /{key}?title=… · POST /{key}（JSON、表单、纯文字）· 根路径 + Authorization: Bearer {key}
 *   POST /push（device_key / device_keys）
 *   POST /hook/{key}/{github|grafana|uptimekuma|alertmanager|json…}
 *   群机器人格式（msgtype、msg_type、embeds、blocks 风格的请求体，和 /cgi-bin/webhook/send?key= 这类兼容地址）
 *
 * 交出去之前：标题、正文、链接、图片……加密（格式同 tools/pigeon-send.mjs，旧版 App 解得开）；
 * 读得出来的 id 换成摘要（见 seal.mjs）。官方服务连不上时排进离线队列，恢复后按收到的先后补发，带着原始时间 occurred_at
 * （新版 App 据此写「几点发生、几点才送到」，算事件持续多久）；排久了的不再按原来的响法响（见 queue.mjs replayPayload）。
 * 同一个通道一条一条交出去（见 inLane）：先收到的先到，「已恢复」不会被它前面那条「触发中」的重发盖掉。
 *
 * 这里不碰网络端口：main.mjs 把 HTTP 请求转成 Request 交给 handle()，测试直接调它。
 * 日志里不写消息内容，也不写 key 和令牌。
 */
import { createHash } from "node:crypto";
import { getAdapter } from "../../src/adapters";
import { groupDigestOf, MAX_ALERT_MESSAGES, planAlerts, summaryMessage } from "../../src/adapters/alertmanager";
import { BodyTooLarge, bodyTooLarge, declaredTooLarge, MAX_HOOK_BODY_BYTES, readBody } from "../../src/body";
import { isPreviewRequest } from "../../src/preview";
import {
  BADGE_NEEDS_CHOICE,
  badgeValue,
  collectBatch,
  collectRequest,
  hasContent,
  ignoredParams,
  interruptionLevel,
  isRetraction,
  MARKDOWN_DROPPED,
  OCCURRED_AT_IGNORED,
  OCCURRED_AT_MAX_AGE_MS,
  occurredAtMillis,
  rawPathText,
  RETRACT_BADGE,
  RETRACT_NEEDS_ID,
  withDefaults,
} from "../../src/push";
import { fail, ok } from "../../src/respond";
import { nextSeen } from "../../src/routes/alertmanager";
import { parsePayload } from "../../src/routes/hook";
import { mirrorParams, mirrorPayload, mirrorRoute, peekRobotBody, queryParams, robotParams, robotReply } from "../../src/routes/robot";
import { compact, loadQueue, replayPayload, saveQueue, Store, SUMMARY_LINES } from "./queue.mjs";
import { DROPPED_FIELDS, DROPPED_NOTE, fitSealed, open, SEALED_BADGE_NOTE, seal, wirePayload } from "./seal.mjs";
import { clock, textFor } from "./text.mjs";
import { beat, post } from "./upstream.mjs";

export const RELAY_VERSION = "1.0.0";

/** 补发时两条之间隔多久：手机上不会一下子涌进几十条，也用不完官方服务每分钟照常响的额度（60 条） */
export const PACE_MS = 1200;
/** 连不上时多久再试：5 秒起，每次翻倍，最多 5 分钟（官方服务给了 Retry-After 的按它） */
const BACKOFF_FIRST_MS = 5_000;
const BACKOFF_MAX_MS = 5 * 60_000;
/** 心跳：每 5 分钟报到一次；排着的最早一条超过 15 分钟还没发出去，报失败 */
export const HEARTBEAT_MS = 5 * 60_000;
const STUCK_MS = 15 * 60_000;
/** 一组告警并进汇总的恢复：最多替这么多条单独补一条静默的，手机上那条「进行中」才了结得了 */
const MAX_CLOSERS = 20;
/** Alertmanager「推过哪几条」的记录：两天没动静就忘掉，最多记这么多组（同服务端 routes/alertmanager.ts） */
const AMSEEN_TTL_MS = 2 * 24 * 3600_000;
const AMSEEN_MAX = 500;

const QUEUED = "官方服务暂时连不上，这条已在中继排队（存的是加密后的），恢复后按收到的先后补发";
const UNKNOWN_KEY = "这个 key 不在中继的配置里：检查地址里的 key，或者在 relay.json 的 channels 里加上它";
const FIELD_LABELS = { body: "正文", copy: "复制内容", subtitle: "副标题", title: "标题" };

/** 汇总那一条响多大声：并进去的里面最响的那一档，最多到时效性 */
const LOUDNESS = { passive: 0, active: 1, "time-sensitive": 2 };
const LEVEL_OF = ["passive", "active", "timeSensitive"];

function loudness(level) {
  return LOUDNESS[interruptionLevel(level) ?? "active"] ?? 1;
}

const isObject = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Authorization: Bearer {key}（同服务端 index.ts bearerKey） */
function bearerKey(request) {
  const match = /^Bearer\s+(\S+)\s*$/i.exec(request.headers.get("authorization") ?? "");
  return match?.[1] ?? null;
}

/** 末尾的 .send 去掉（同服务端 index.ts stripSendSuffix） */
function stripSendSuffix(segments) {
  const last = segments.at(-1);
  if (last === undefined || !last.endsWith(".send")) return segments;
  const trimmed = last.slice(0, -".send".length);
  return trimmed ? [...segments.slice(0, -1), trimmed] : segments.slice(0, -1);
}

/** key 之后的各段，保留空段（同服务端 index.ts pushPathText） */
function pushPathText(url) {
  const raw = rawPathText(url.pathname);
  while (raw.length > 0 && raw.at(-1) === "") raw.pop();
  return raw.length > 0 ? stripSendSuffix(raw) : raw;
}

function decodeSegment(s) {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/** 适配器没给的字段不带 undefined 进去（同服务端 routes/hook.ts） */
function defined(params) {
  return Object.fromEntries(Object.entries(params).filter(([, value]) => value !== undefined));
}

/** 回给发送方：信封和官方服务一样（code、message、data、timestamp） */
function envelope(outcome, extra = {}) {
  const data = { ...(outcome.data ?? {}) };
  for (const [name, value] of Object.entries(extra)) if (!(Array.isArray(value) && value.length === 0)) data[name] = value;
  return fail(outcome.status, outcome.message, data);
}

/** 群机器人格式按对方熟悉的样子回（见 routes/robot.ts robotReply） */
function robotOutcome(outcome) {
  const d = outcome.data ?? {};
  return {
    status: outcome.status,
    message: outcome.status < 300 ? "ok" : outcome.message,
    ...(d.id ? { id: d.id } : {}),
    ...(typeof d.delivered === "number" ? { delivered: d.delivered, devices: d.devices } : {}),
    ...(d.warnings?.length ? { warnings: d.warnings } : {}),
    ...(d.suppressed ? { suppressed: true } : {}),
  };
}

function previewSkipped() {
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

/**
 * config：parseConfig 的结果。options（测试用）：fetch、now、store、log、paceMs
 */
export function createRelay(config, options = {}) {
  const fetchImpl = options.fetch ?? fetch;
  const now = options.now ?? Date.now;
  const log = options.log ?? (() => {});
  const paceMs = options.paceMs ?? PACE_MS;
  const store = options.store ?? new Store(config.dataDir);
  const text = textFor(config.language);

  let { seq, entries } = loadQueue(store);
  // 配置里已经没有的通道：排着的发不出去了（没有令牌），也没有密钥解开汇总
  const orphans = entries.filter((e) => !config.byKey.has(e.channel)).length;
  if (orphans > 0) {
    entries = entries.filter((e) => config.byKey.has(e.channel));
    log(`队列里有 ${orphans} 条属于配置里已经没有的通道，丢掉了`);
  }
  const saved = store.read("state.json", {});
  const state = {
    amseen: isObject(saved?.amseen) ? saved.amseen : {},
    stats: { forwarded: 0, queued: 0, folded: 0, superseded: 0, expired: 0, dropped: 0, ...(isObject(saved?.stats) ? saved.stats : {}) },
  };
  /**
   * 通道 key → 这个通道排在最后的那次「交出去」。同一个通道的推送一条接一条地交：两条同时直发时，
   * 先发的那条超时、进了队列，后发的却先到了 —— 补发时「触发中」就排到了「已恢复」后面，手机上又响起来
   */
  const lanes = new Map();
  /** 通道 key → 连不上之后的退避：{ attempts, nextAt } */
  const backoff = new Map();
  /** 本地去重（dedupe_seconds）：通道 key → 内容摘要 → 时刻。只在内存里 */
  const recent = new Map();
  let flushing = null;
  let timer = null;
  let beatTimer = null;
  let closed = false;

  const persistQueue = () => saveQueue(store, seq, entries);
  const persistState = () => store.write("state.json", state);
  const sortQueue = () => entries.sort((a, b) => a.at - b.at || a.seq - b.seq);

  // ── 汇总 ────────────────────────────────────────────────────────

  function emptySummary() {
    return { count: 0, superseded: 0, lines: [], more: 0, loudness: 0, firstAt: 0, lastAt: 0 };
  }

  function readSummary(entry, channel) {
    try {
      return { ...emptySummary(), ...open(entry.summary, channel.e2eKey) };
    } catch {
      return emptySummary();
    }
  }

  /** 汇总正文里的一行：「12-01 03:10 磁盘满了」。内容要先解开（汇总本身也加密存着） */
  function lineOf(entry, channel) {
    const p = entry.payload;
    let label = text.untitled;
    if (p.delete === "1") label = text.retracted;
    else if (p.ciphertext) {
      try {
        const content = open(p, channel.e2eKey);
        const first = [content.title, content.body, content.markdown].find((v) => typeof v === "string" && v.trim());
        if (first) label = first.trim().split("\n")[0];
      } catch {
        // 发送方自己用别的密钥加密的：读不出来，只记时刻
      }
    }
    return `${clock(entry.at)} ${Array.from(label).slice(0, 60).join("")}`;
  }

  /** 把这个通道并掉的几条并进它的汇总（见 queue.mjs compact） */
  function fold(channelKey, existing, folded, superseded) {
    const channel = config.byKey.get(channelKey);
    if (!channel) return null;
    const summary = existing ? readSummary(existing, channel) : emptySummary();
    for (const entry of folded) {
      summary.count += 1;
      if (summary.lines.length < SUMMARY_LINES) summary.lines.push(lineOf(entry, channel));
      else summary.more += 1;
      summary.loudness = Math.max(summary.loudness, loudness(entry.payload.level));
      summary.firstAt = summary.firstAt ? Math.min(summary.firstAt, entry.at) : entry.at;
      summary.lastAt = Math.max(summary.lastAt, entry.at);
    }
    summary.superseded += superseded;
    state.stats.folded += folded.length;
    const at = summary.firstAt || existing?.at || now();
    return { seq: ++seq, channel: channelKey, at, summary: seal(summary, channel.e2eKey), attempts: 0 };
  }

  /** 汇总 → 发出去的那一条：「中继补发了 N 条」，正文列出是哪几条 */
  function summaryPayload(entry, channel) {
    const s = readSummary(entry, channel);
    const body = [
      text.lead,
      "",
      ...s.lines,
      ...(s.more ? [text.more(s.more)] : []),
      ...(s.superseded ? [text.superseded(s.superseded)] : []),
    ].join("\n");
    const { params } = fitSealed({ title: text.title(s.count + s.superseded), body, level: LEVEL_OF[s.loudness] ?? "active" }, channel);
    // 排在并进去的最后一条的时刻；太久了（官方服务只认 72 小时之内）就不带
    const lastAt = s.lastAt || entry.at;
    return wirePayload(params, channel, now() - lastAt < OCCURRED_AT_MAX_AGE_MS - 10 * 60_000 ? { occurredAt: lastAt } : {});
  }

  /** 同一件事只留最新一版，压回上限之内：排太久的、超出条数的并进汇总（规矩见 queue.mjs） */
  function tidy() {
    const result = compact(entries, { cap: config.maxMessages, maxAgeMs: config.maxAgeMs, now: now() }, fold);
    if (!result.changed) return false;
    entries = result.entries;
    state.stats.superseded += result.superseded;
    return true;
  }

  /** 同一个通道的 task 一个接一个地跑（见 lanes） */
  function inLane(key, task) {
    const run = (lanes.get(key) ?? Promise.resolve()).then(task);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    lanes.set(key, tail);
    tail.then(() => {
      if (lanes.get(key) === tail) lanes.delete(key);
    });
    return run;
  }

  // ── 发送、排队、补发 ──────────────────────────────────────────────

  function delivered() {
    state.stats.forwarded += 1;
    state.stats.lastForwardAt = now();
    persistState();
  }

  function failed(channel, result) {
    const previous = backoff.get(channel.key)?.attempts ?? 0;
    const attempts = previous + 1;
    const delay = Math.max(result.retryAfterMs ?? 0, Math.min(BACKOFF_MAX_MS, BACKOFF_FIRST_MS * 2 ** (attempts - 1)));
    backoff.set(channel.key, { attempts, nextAt: now() + delay });
    state.stats.lastError = result.message;
    state.stats.lastErrorStatus = result.status;
    state.stats.lastErrorAt = now();
    persistState();
    log(`${channel.name}：${result.message}，${Math.round(delay / 1000)} 秒后再试`);
  }

  function enqueue(channel, payload, at) {
    entries.push({ seq: ++seq, channel: channel.key, at, payload, attempts: 0 });
    sortQueue();
    state.stats.queued += 1;
    tidy();
    persistQueue();
    schedule();
  }

  /** 官方服务回的 data 加上中继自己的：id 换回发送方给的原文（官方服务那边只有摘要） */
  function answer(result, id, warnings) {
    const data = isObject(result.data) ? { ...result.data } : {};
    delete data.id;
    const merged = [...warnings, ...(Array.isArray(data.warnings) ? data.warnings : [])];
    delete data.warnings;
    return { ...data, ...(id ? { id } : {}), relayed: true, ...(merged.length ? { warnings: merged } : {}) };
  }

  /**
   * 交出去：这个通道没有排着的就当场发；发不出去（或者前面还排着）就进队列，回 200 —— 发送方不必重试，
   * 重试只会多出重复的。官方服务明确不收的（令牌停用、内容太长……）照实回给发送方。
   * 同一个通道的排成一列（inLane）：前一条还在路上时，后一条等它有了结果再决定当场发还是排在它后面
   */
  function forward(channel, payload, at, warnings, id) {
    return inLane(channel.key, () => forwardNow(channel, payload, at, warnings, id));
  }

  async function forwardNow(channel, payload, at, warnings, id) {
    const notes = warnings.length ? { warnings } : {};
    if (!closed && !entries.some((e) => e.channel === channel.key)) {
      const result = await post(config.servers, channel.token, payload, fetchImpl);
      if (result.kind === "ok") {
        backoff.delete(channel.key);
        delivered();
        return { status: 200, message: "success", data: answer(result, id, warnings) };
      }
      if (result.kind === "refused") {
        return { status: result.status, message: `官方服务没收：${result.message}`, data: { ...(id ? { id } : {}), ...notes } };
      }
      failed(channel, result);
    }
    // 排进队列的带上中继收到的时刻（发送方自己给过的不动）：补发时 App 据此写「几点发出 · 几点才送达」
    enqueue(channel, payload.occurred_at === undefined && !payload.delete ? { ...payload, occurred_at: at } : payload, at);
    return { status: 200, message: QUEUED, data: { ...(id ? { id } : {}), queued: true, queue: entries.length, ...notes } };
  }

  /** 本地去重：dedupe_seconds 之内一模一样的只发一次。恢复、撤回不去重 */
  function duplicate(channel, params, t) {
    if (!channel.dedupeSeconds || isRetraction(params) || params.status === "resolved") return false;
    let seen = recent.get(channel.key);
    if (!seen) recent.set(channel.key, (seen = new Map()));
    for (const [hash, at] of seen) if (t - at > channel.dedupeSeconds * 1000) seen.delete(hash);
    const canonical = JSON.stringify(Object.entries(params).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
    const hash = createHash("sha256").update(canonical).digest("base64");
    if (seen.has(hash)) return true;
    seen.set(hash, t);
    return false;
  }

  /**
   * 一条推送：检查 → 截到放得下 → 加密 → 交出去或排队。返回 { status, message, data }
   */
  async function relayOne(channel, input, warnings = []) {
    const params = { ...input };
    if (isRetraction(params) && !params.id) return { status: 400, message: RETRACT_NEEDS_ID };
    if (!hasContent(params)) {
      return { status: 400, message: warnings.length ? `没有内容可推：${warnings.join("；")}` : "没有内容可推 —— 在路径或参数里给个 body" };
    }
    const notes = [...warnings];
    if (DROPPED_FIELDS.some((f) => params[f])) {
      notes.push(DROPPED_NOTE);
      for (const f of DROPPED_FIELDS) delete params[f];
    }
    // 图标上的数字放进密文（见 seal.mjs），官方服务看不到、替不了你检查：写错的这里去掉；
    // 带了的和官方服务一样提醒一句，接收方要在 App 里选这个通道来设图标数字
    // 撤回、发送方自己加密好的不带它（见 wirePayload）：说清楚，不让发送方以为图标会改
    if (params.badge !== undefined) {
      const badge = badgeValue(params.badge);
      if (badge === undefined) {
        if (params.badge.trim() !== "") notes.push(`badge 要写不小于 0 的整数，「${params.badge}」已忽略`);
        delete params.badge;
      } else if (isRetraction(params)) {
        delete params.badge;
        notes.push(RETRACT_BADGE);
      } else if (params.ciphertext) {
        delete params.badge;
        notes.push(SEALED_BADGE_NOTE);
      } else {
        params.badge = String(badge);
        notes.push(BADGE_NEEDS_CHOICE);
      }
    }
    const receivedAt = now();
    // 发送方自己说了原始时间（比如它自己也排过队）：在范围之内照转。没说的，当场送到就不带 ——
    // 不然这台机器的钟慢两分钟，每条消息在 App 里都像晚到了两分钟；排进队列时才补上中继收到的时刻（见 forwardNow）
    const told = occurredAtMillis(params.occurredAt, receivedAt);
    if (told === null) notes.push(OCCURRED_AT_IGNORED);
    delete params.occurredAt;
    if (duplicate(channel, params, receivedAt)) {
      return { status: 200, message: "success", data: { ...(params.id ? { id: params.id } : {}), suppressed: "duplicate" } };
    }
    const fitted = fitSealed(params, channel);
    if (fitted.truncated.includes("markdown")) notes.push(MARKDOWN_DROPPED);
    const cut = fitted.truncated.filter((f) => f !== "markdown");
    if (cut.length > 0) notes.push(`内容太长，加密前截短了${cut.map((f) => FIELD_LABELS[f]).join("、")}：单条推送最多 4KB，中文约 1100 字`);
    const payload = wirePayload(fitted.params, channel, typeof told === "number" ? { occurredAt: told } : {});
    return forward(channel, payload, receivedAt, notes, params.id);
  }

  /**
   * 补发：按收到的先后，每个通道排头的那一条先走；连不上的通道退避，别的通道照发。
   * 排久了的按 replayPayload 改小声（还在触发中的告警除外），带 ttl、已经过期的不发
   */
  function flush({ force = false } = {}) {
    if (flushing) return flushing;
    flushing = (async () => {
      try {
        if (tidy()) persistQueue();
        while (!closed) {
          const t = now();
          const head = entries.find((e) => force || (backoff.get(e.channel)?.nextAt ?? 0) <= t);
          if (!head) break;
          const channel = config.byKey.get(head.channel);
          let payload;
          try {
            payload = channel && (head.summary ? summaryPayload(head, channel) : replayPayload(head, t));
          } catch {
            payload = undefined;
          }
          if (!channel || !payload) {
            if (channel && payload === null) {
              // 排队期间过了发送方给的有效期：发出去也是马上撤回，不如不发
              state.stats.expired += 1;
              persistState();
            }
            entries = entries.filter((e) => e !== head);
            persistQueue();
            continue;
          }
          const result = await post(config.servers, channel.token, payload, fetchImpl);
          if (result.kind === "retry") {
            failed(channel, result);
            if (force) break;
            continue;
          }
          entries = entries.filter((e) => e !== head);
          if (result.kind === "ok") {
            backoff.delete(channel.key);
            delivered();
          } else {
            state.stats.dropped += 1;
            state.stats.lastError = result.message;
            state.stats.lastErrorStatus = result.status;
            state.stats.lastErrorAt = now();
            persistState();
            log(`${channel.name}：补发的一条官方服务不收（${result.message}），丢掉了`);
          }
          persistQueue();
          if (entries.length > 0 && paceMs > 0) await sleep(paceMs);
        }
      } finally {
        flushing = null;
        schedule();
      }
    })();
    return flushing;
  }

  /** 下一次补发：最早能发的那个通道到点时 */
  function schedule() {
    if (timer) clearTimeout(timer);
    timer = null;
    if (closed || flushing || entries.length === 0) return;
    const t = now();
    const next = Math.min(...entries.map((e) => backoff.get(e.channel)?.nextAt ?? t));
    timer = setTimeout(() => {
      timer = null;
      flush().catch((err) => log(`补发出错：${err instanceof Error ? err.name : "未知错误"}`));
    }, Math.max(0, next - t));
    timer.unref?.();
  }

  /** 心跳报到：正常就 GET；排着的最早一条超过 15 分钟还没发出去，POST /fail 说明原因（不含消息内容） */
  function heartbeat() {
    if (!config.heartbeat) return Promise.resolve(false);
    const oldest = entries[0];
    const stuck = oldest && now() - oldest.at > STUCK_MS;
    // 这句说明进心跳「报告失败」的正文，按配置里的 language 写（见 text.mjs）。出错的原因附在后面：
    // 中文照原样（和日志、/healthz 一样）；别的语言不夹中文，只说连不上、或官方服务回的状态码
    const { lastError, lastErrorStatus } = state.stats;
    const reason = lastError === undefined
      ? text.unreachable
      : (config.language ?? "zh-Hans").startsWith("zh") ? lastError : lastErrorStatus ? `HTTP ${lastErrorStatus}` : text.unreachable;
    const failure = stuck ? text.stuck(entries.length, Math.round((now() - oldest.at) / 60_000), reason) : undefined;
    return beat(config.heartbeat, config.servers, failure, fetchImpl);
  }

  // ── Alertmanager：一组告警逐条推（同服务端 routes/alertmanager.ts） ─────

  async function relayAlerts(channel, body) {
    const t = now();
    const seenKey = `${channel.key}:${await groupDigestOf(body)}`;
    const seen = isObject(state.amseen[seenKey]?.alerts) ? state.amseen[seenKey].alerts : null;
    const plan = await planAlerts(body, t, seen);
    if (!plan || plan.messages.length === 0) return ok({ adapter: "alertmanager", skipped: true, unchanged: plan?.unchanged ?? 0 });

    // 一次最多单独推 MAX_ALERT_MESSAGES - 1 条，其余并成一条「另有 N 条」（同服务端）
    const overflowing = plan.messages.length > MAX_ALERT_MESSAGES;
    const single = overflowing ? plan.messages.slice(0, MAX_ALERT_MESSAGES - 1) : plan.messages;
    const rest = overflowing ? plan.messages.slice(MAX_ALERT_MESSAGES - 1) : [];
    const sent = [];
    const warnings = [];
    const reached = new Set();
    const send = async (params, status) => {
      const outcome = await relayOne(channel, withDefaults({}, params));
      const accepted = outcome.status >= 200 && outcome.status < 300;
      if (accepted) reached.add(params.id);
      for (const w of outcome.data?.warnings ?? []) if (!warnings.includes(w)) warnings.push(w);
      sent.push({
        id: params.id,
        status,
        code: outcome.status,
        ...(outcome.data?.queued ? { queued: true } : {}),
        ...(accepted ? {} : { error: outcome.message }),
      });
    };
    for (const m of single) await send(m.params, m.status);
    if (rest.length > 0) {
      const summary = summaryMessage(rest, plan);
      await send(summary, rest.some((m) => m.status === "firing") ? "firing" : "resolved");
      if (reached.has(summary.id)) for (const m of rest) reached.add(m.params.id);
      // 并进汇总的恢复：官方服务没法替它们了结（id 在这里换成了摘要），各补一条静默的同 id 消息 ——
      // 手机上那条「触发中」被替换成「已恢复」，之前排下的重复提醒也就停了
      for (const m of rest.filter((r) => r.status === "resolved").slice(0, MAX_CLOSERS)) {
        await relayOne(channel, withDefaults({}, { ...m.params, level: "passive" }));
      }
      warnings.push(`这一组有 ${plan.messages.length} 条要推，一次最多单独推 ${MAX_ALERT_MESSAGES - 1} 条，其余 ${rest.length} 条并成了一条`);
    }
    // 记下推过哪几条（同服务端 nextSeen）：排进队列的也算 —— 中继会补发
    const next = nextSeen(seen, plan, reached);
    if (next.length > 0) state.amseen[seenKey] = { alerts: Object.fromEntries(next), at: t };
    else delete state.amseen[seenKey];
    const groups = Object.entries(state.amseen)
      .filter(([, v]) => isObject(v) && t - (v.at ?? 0) < AMSEEN_TTL_MS)
      .sort(([, a], [, b]) => a.at - b.at)
      .slice(-AMSEEN_MAX);
    state.amseen = Object.fromEntries(groups);
    persistState();

    const data = { adapter: "alertmanager", messages: sent, unchanged: plan.unchanged, ...(warnings.length ? { warnings } : {}) };
    const first = sent.find((s) => s.error);
    if (first && sent.every((s) => s.error)) return fail(first.code, first.error, data);
    return ok(data);
  }

  // ── 入口 ──────────────────────────────────────────────────────────

  async function pathPush(request, url, key, pathText) {
    const channel = config.byKey.get(key);
    if (!channel) return fail(404, UNKNOWN_KEY);
    if (isPreviewRequest(request)) return previewSkipped();
    if (declaredTooLarge(request)) return bodyTooLarge();
    if (pathText.length === 0) {
      // 请求体是群机器人格式：按原格式解析、按原格式回话（同服务端）
      const peeked = await peekRobotBody(request);
      if (peeked instanceof Response) return peeked;
      request = peeked.request;
      if (peeked.robot) {
        const parsed = robotParams(peeked.robot.style, peeked.robot.payload);
        const outcome = await relayOne(channel, withDefaults({}, { ...parsed.own, ...queryParams(url) }), parsed.warnings);
        return robotReply(peeked.robot.style, robotOutcome(outcome), url);
      }
    }
    const collected = await collectRequest(request, url, pathText, {});
    const outcome = await relayOne(channel, collected.params, collected.warnings);
    return envelope(outcome, { ignored: [...ignoredParams(collected.own), ...collected.ignored] });
  }

  async function batch(request, url) {
    if (request.method !== "POST") return fail(405, "/push 只接受 POST");
    if (declaredTooLarge(request)) return bodyTooLarge();
    const collected = await collectBatch(request, url);
    if (collected.rejected) return fail(400, collected.rejected);
    const keys = [...collected.keys];
    const bearer = bearerKey(request);
    if (keys.length === 0 && bearer) keys.push(bearer);
    if (keys.length === 0) return fail(400, "缺少 device_key 或 device_keys");
    const results = [];
    for (const key of keys) {
      const channel = config.byKey.get(key);
      if (!channel) {
        results.push({ key, code: 404, error: UNKNOWN_KEY });
        continue;
      }
      const outcome = await relayOne(channel, withDefaults({}, collected.own), collected.warnings);
      results.push({ key, code: outcome.status, ...(outcome.data ?? {}), ...(outcome.status < 300 ? {} : { error: outcome.message }) });
    }
    if (results.every((r) => r.code >= 300)) {
      const status = results.length === 1 ? results[0].code : 400;
      return fail(status, results.length === 1 ? results[0].error : `全部推送失败：${results[0].error}`, { results });
    }
    return envelope({ status: 200, message: "success", data: { results } }, { ignored: [...ignoredParams(collected.own), ...collected.ignored] });
  }

  async function hook(request, key, adapterName) {
    if (!key || !adapterName) return fail(400, "用法：POST /hook/{key}/{适配器名}");
    if (request.method !== "POST") return fail(405, "webhook 入口只接受 POST");
    const adapter = getAdapter(adapterName);
    if (!adapter) return fail(404, `没有名为 ${adapterName} 的适配器`);
    const channel = config.byKey.get(key);
    if (!channel) return fail(404, UNKNOWN_KEY);
    if (declaredTooLarge(request, MAX_HOOK_BODY_BYTES)) return bodyTooLarge(MAX_HOOK_BODY_BYTES);
    let body;
    try {
      body = await parsePayload(await readBody(request, MAX_HOOK_BODY_BYTES), request.headers.get("content-type") ?? "");
    } catch (err) {
      if (err instanceof BodyTooLarge) return bodyTooLarge(err.limit);
      return fail(400, "请求体不是合法的 JSON（用表单发的话，JSON 要放在 payload 或 data 字段里）");
    }
    if (adapter.name === "alertmanager") return relayAlerts(channel, body);
    let rendered;
    try {
      rendered = await adapter.render(body, request.headers);
    } catch (err) {
      return fail(500, `${adapter.label} 适配器渲染失败: ${err instanceof Error ? err.message : String(err)}`);
    }
    // 不值得推的事件（ping、成功的构建……）回 200，免得对方一直重试
    if (!rendered) return ok({ skipped: true, adapter: adapter.name });
    const outcome = await relayOne(channel, withDefaults({}, defined(rendered)));
    return envelope(outcome, { adapter: adapter.name });
  }

  async function mirror(request, url, segments) {
    const route = mirrorRoute(url, segments);
    if (!route) return fail(404, "没有这个接口");
    const answerWith = (o) => robotReply(route.style, o, url);
    if (request.method !== "POST") return answerWith({ status: 405, message: "这个地址只收 POST：把它填进发消息的工具里，由工具来发" });
    const channel = route.key ? config.byKey.get(route.key) : undefined;
    if (!channel) return answerWith({ status: route.key ? 404 : 400, message: route.key ? UNKNOWN_KEY : "地址里少了 key" });
    if (declaredTooLarge(request, MAX_HOOK_BODY_BYTES)) {
      return answerWith({ status: 413, message: new BodyTooLarge(MAX_HOOK_BODY_BYTES).message });
    }
    let payload;
    try {
      payload = await mirrorPayload(request);
    } catch (err) {
      if (err instanceof BodyTooLarge) return answerWith({ status: 413, message: err.message });
      return answerWith({ status: 400, message: "请求体不是合法的 JSON" });
    }
    const parsed = mirrorParams(route.style, payload);
    const outcome = await relayOne(channel, withDefaults({}, { ...parsed.own, ...queryParams(url) }), parsed.warnings);
    return answerWith(robotOutcome(outcome));
  }

  function stats() {
    return {
      ok: true,
      version: RELAY_VERSION,
      channels: config.channels.length,
      queued: entries.length,
      oldest_queued_at: entries[0]?.at ?? null,
      forwarded: state.stats.forwarded,
      queued_total: state.stats.queued,
      folded: state.stats.folded,
      superseded: state.stats.superseded,
      expired: state.stats.expired,
      dropped: state.stats.dropped,
      last_forward_at: state.stats.lastForwardAt ?? null,
      last_error: state.stats.lastError ?? null,
      last_error_at: state.stats.lastErrorAt ?? null,
    };
  }

  function statusPage() {
    const s = stats();
    const lines = [
      `Pigeon 自建加密中继 ${RELAY_VERSION}`,
      `在跑：${s.channels} 个通道，排队 ${s.queued} 条，已转发 ${s.forwarded} 条`,
      `转给：${config.server}`,
      "",
      "推送地址：把原来的 https://官方服务/{key}/… 换成 http://这台机器:端口/{中继里的 key}/…，写法都一样",
    ];
    return new Response(lines.join("\n") + "\n", {
      headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
    });
  }

  async function route(request) {
    const url = new URL(request.url);
    const segments = url.pathname.split("/").filter(Boolean).map(decodeSegment);
    switch (segments[0]) {
      case undefined: {
        const bearer = bearerKey(request);
        if (bearer) return pathPush(request, url, bearer, []);
        if (request.method === "GET" || request.method === "HEAD") return statusPage();
        return fail(400, "地址少了 key，应为 http://中继地址/{key}");
      }
      case "healthz":
        return new Response(JSON.stringify(stats()), {
          headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
        });
      case "favicon.ico":
        return new Response(null, { status: 404 });
      case "push":
        return batch(request, url);
      case "hook":
        return hook(request, segments[1], segments[2]);
      case "cgi-bin":
      case "robot":
      case "open-apis":
      case "api":
      case "services":
        return mirror(request, url, segments);
    }
    const [key, ...pathText] = stripSendSuffix(segments);
    if (!key) return fail(400, "地址少了 key，应为 http://中继地址/{key}");
    if (request.method === "GET" && pathText.length === 2 && pathText[0] === "receipt") {
      return fail(501, "中继不转发回执查询：用通道的推送 key 直接问官方服务");
    }
    return pathPush(request, url, key, pushPathText(url));
  }

  return {
    /** 一个 HTTP 请求 → 回应。出了意外回 500，日志里只记异常的类型 */
    async handle(request) {
      try {
        return await route(request);
      } catch (err) {
        if (err instanceof BodyTooLarge) return bodyTooLarge(err.limit);
        log(`处理请求出错：${err instanceof Error ? err.name : "未知错误"}`);
        return fail(500, "中继出错了，这条没有处理");
      }
    },
    flush,
    heartbeat,
    stats,
    /** 排着的（测试、--status 用）：只有密文 */
    get queue() {
      return entries;
    },
    /** 开始干活：排着的接着补发，心跳每 5 分钟一次 */
    start() {
      if (tidy()) persistQueue();
      schedule();
      if (config.heartbeat && !beatTimer) {
        heartbeat().catch(() => undefined);
        beatTimer = setInterval(() => heartbeat().catch(() => undefined), HEARTBEAT_MS);
        beatTimer.unref?.();
      }
    },
    /** 停下：存好队列和状态。正在发的那一条发完 */
    async close() {
      closed = true;
      if (timer) clearTimeout(timer);
      if (beatTimer) clearInterval(beatTimer);
      timer = null;
      beatTimer = null;
      await flushing?.catch(() => undefined);
      persistQueue();
      persistState();
    },
  };
}
