/**
 * 官方服务暂时连不上时的离线队列。
 *
 * 每条存的是已经加密好、要发出去的那份 JSON（只有密文和投递要用的明文字段），排队期间磁盘上没有消息原文。
 * 按收到的先后补发；恢复之后一条一条慢慢发（见 relay.mjs 的 PACE_MS），不让手机一下子涌进几百条。
 *
 * 同一件事（同一个 id）排着好几版的，随时只留最新的一版（满没满都一样）—— firing 之后来了 resolved，
 * 留下的是 resolved：手机不会在恢复之后先收到一遍过时的「触发中」；先撤回后又推的，留下的是后推的那一版。
 *
 * 有上限（默认 200 条、24 小时）。超了按这个顺序腾地方：
 *   1. 排太久的（超过 max_hours）不再单独发，并进汇总 —— 恢复（resolved）和撤回除外：它们是用来了结之前那条的，
 *      并掉了手机上那条就一直挂着「进行中」（重复提醒、实时活动都停不下来），所以多久都照发；
 *   2. 还不够，就从最不要紧的开始并进汇总：先是没有 id 的普通消息，再是带 id 还没结束的，恢复和撤回最后才动
 *      （只有队列里全是各不相同的恢复、撤回时才会轮到它们）。
 * 并进去的每个通道合成一条「中继补发了 N 条」，正文列出是哪几条（汇总本身也加密存着）。
 *
 * 补发时排久了的不再按原来的响法响（见 replayPayload）
 */
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { interruptionLevel, OCCURRED_AT_MAX_AGE_MS } from "../../src/push";

/** 汇总正文里最多列几条：再多手机上也看不过来，条数照数 */
export const SUMMARY_LINES = 30;

/** 腾地方时的先后：0 没有 id 的普通消息，1 带 id 还没结束的，2 恢复和撤回 */
function rank(entry) {
  const p = entry.payload;
  if (p.delete === "1" || p.status === "resolved") return 2;
  return p.id ? 1 : 0;
}

const byTime = (a, b) => a.at - b.at || a.seq - b.seq;

/**
 * 去掉被取代的版本、把队列压回上限之内。不改传进来的数组，返回 { entries, changed, superseded }。
 * fold(channel, existing, folded, superseded)：把这个通道并掉的几条并进它的汇总（superseded：同一轮里
 * 被同一 id 后来的版本取代的条数，汇总正文里提一句）—— existing 是已经排着的那条汇总（没有就是 undefined），
 * 返回新的汇总条目。只是被取代、没有要并的，不为它新起一条汇总
 */
export function compact(entries, { cap, maxAgeMs, now }, fold) {
  let list = [...entries];
  const summaries = new Map(list.filter((e) => e.summary).map((e) => [e.channel, e]));
  /** 通道 → 这一轮并掉的条目、被取代的条数 */
  const pending = new Map();
  const touch = (channel) => {
    if (!pending.has(channel)) pending.set(channel, { folded: [], superseded: 0 });
    return pending.get(channel);
  };
  // 每个通道的汇总也占一个位置：还没有汇总的通道一旦有东西并进去，就多出一条
  const size = () => list.length + [...pending].filter(([c, p]) => p.folded.length > 0 && !summaries.has(c)).length;

  // 同一件事只留最新的一版（随时都做，不等满）
  const latest = new Map();
  for (const e of [...list].sort(byTime)) if (!e.summary && e.payload.id) latest.set(`${e.channel}\u0000${e.payload.id}`, e);
  let superseded = 0;
  list = list.filter((e) => {
    if (e.summary || !e.payload.id || latest.get(`${e.channel}\u0000${e.payload.id}`) === e) return true;
    touch(e.channel).superseded += 1;
    superseded += 1;
    return false;
  });

  // 1. 排太久的。恢复和撤回不并：多久都要送到，手机上的「进行中」才了结得了
  list = list.filter((e) => {
    if (e.summary || rank(e) === 2 || now - e.at <= maxAgeMs) return true;
    touch(e.channel).folded.push(e);
    return false;
  });

  // 2. 从最不要紧、最早的开始并
  if (size() > cap) {
    const candidates = list.filter((e) => !e.summary).sort((a, b) => rank(a) - rank(b) || byTime(a, b));
    const gone = new Set();
    for (const victim of candidates) {
      if (size() - gone.size <= cap) break;
      gone.add(victim);
      touch(victim.channel).folded.push(victim);
    }
    list = list.filter((e) => !gone.has(e));
  }

  if (pending.size === 0) return { entries: list, changed: false, superseded: 0 };
  for (const [channel, { folded, superseded: replaced }] of pending) {
    const existing = summaries.get(channel);
    if (folded.length === 0 && !existing) continue;
    // 返回 null：这个通道已经不在配置里了，并掉的就此丢掉
    const next = fold(channel, existing, folded.sort(byTime), replaced);
    list = list.filter((e) => e !== existing);
    if (next) list.push(next);
  }
  return { entries: list.sort(byTime), changed: true, superseded };
}

/** 排了这么久才补发的算过时：除了还在触发中的告警，不再按原来的响法响（见 replayPayload） */
export const STALE_MS = 5 * 60_000;

/**
 * 补发时真正发出去的那一份（排着的那份不改）。返回 null：带着 ttl、排队期间已经过期，不发了。
 *   - 带 ttl 的：有效期从中继收到时算起，补发时减去排掉的时间；
 *   - 排得不久（STALE_MS 之内）、撤回、还在触发中的告警（status=firing；同一 id 只留最新一版，排着的就是它眼下的状态）：原样；
 *   - 其余排久了的不再重复提醒、不按来电响：时效性（含紧急）的照原级别响一次；普通消息和恢复（不论原来什么级别）静默送达 ——
 *     历史和通知中心里照样有，只是不响、不亮屏。
 * 一小时前就恢复了的告警不会在半夜再响一遍；断网期间攒下的几十条普通消息也不会一条接一条地响
 */
export function replayPayload(entry, now) {
  let payload = entry.payload;
  const waited = Math.max(0, now - entry.at);
  const ttl = Number(payload.ttl);
  if (payload.ttl !== undefined && Number.isFinite(ttl) && ttl > 0) {
    const left = Math.floor(ttl - waited / 1000);
    if (left <= 0) return null;
    if (left < ttl) payload = { ...payload, ttl: String(left) };
  }
  // 官方服务只认 72 小时之内的原始时间（排得比这还久的只有恢复和撤回）：快到了就不带，免得白白多一句提示
  if (typeof payload.occurred_at === "number" && now - payload.occurred_at > OCCURRED_AT_MAX_AGE_MS - 10 * 60_000) {
    payload = { ...payload };
    delete payload.occurred_at;
  }
  if (waited <= STALE_MS || payload.delete === "1" || payload.status === "firing") return payload;
  const quieter = { ...payload };
  delete quieter.call;
  delete quieter.repeat;
  if (payload.status === "resolved" || interruptionLevel(quieter.level) !== "time-sensitive") quieter.level = "passive";
  return quieter;
}

/**
 * 数据目录：queue.json（排着的）和 state.json（Alertmanager 推过哪几条、转发统计）。
 * 先写临时文件再改名，写到一半断电也不会留下半个文件；权限 600，目录 700
 */
export class Store {
  constructor(dir) {
    this.dir = dir;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }

  read(name, fallback) {
    try {
      return JSON.parse(readFileSync(join(this.dir, name), "utf8"));
    } catch {
      return fallback;
    }
  }

  write(name, value) {
    const file = join(this.dir, name);
    const temp = `${file}.${process.pid}.tmp`;
    writeFileSync(temp, JSON.stringify(value), { mode: 0o600 });
    renameSync(temp, file);
    try {
      chmodSync(file, 0o600);
    } catch {
      // 有的网络盘不让改权限：内容照样写进去了
    }
  }
}

/** 读回来的队列：认不出的条目丢掉（版本不对、手改坏了） */
export function loadQueue(store) {
  const raw = store.read("queue.json", null);
  if (!raw || raw.version !== 1 || !Array.isArray(raw.entries)) return { seq: 0, entries: [] };
  const entries = raw.entries.filter(
    (e) => e && typeof e.channel === "string" && typeof e.at === "number" && typeof e.seq === "number" && (e.summary || (e.payload && typeof e.payload === "object")),
  );
  return { seq: Math.max(Number(raw.seq) || 0, ...entries.map((e) => e.seq)), entries: entries.sort(byTime) };
}

export function saveQueue(store, seq, entries) {
  store.write("queue.json", { version: 1, seq, entries });
}
