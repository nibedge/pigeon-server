/**
 * 中继的配置文件（JSON）。App 的「接入 → 自建加密中继」生成的就是这个样子：
 *
 *   {
 *     "listen": 8080,                        端口（所有网卡），或者 "127.0.0.1:8080"
 *     "server": "https://nfo.im",            Pigeon 官方服务
 *     "backup_server": "https://…",          可选：主地址连不上（DNS、线路、TLS）时换它。server 是官方主地址时不写也行：
 *                                            用打包进来的官方备用入口（开通了的话）；写 false 不要备用地址
 *     "language": "zh-Hans",                 中继自己写的那几句话（补发汇总、心跳报失败的说明）用哪种语言：
 *                                            zh-Hans zh-Hant en ja it tr ko
 *     "queue": { "max_messages": 200, "max_hours": 24 },
 *     "heartbeat": "https://nfo.im/hb/…",    可选：每 5 分钟报到一次。中继停了、断网了，Pigeon 推送告诉你
 *     "channels": [
 *       { "name": "家里 NAS", "key": "…", "token": "st_…", "e2e_key": "…" }
 *     ]
 *   }
 *
 * channels 里每一项是一个入口：发送方把原来的推送地址换成 http://中继:8080/{key}/…，中继用 e2e_key 加密，
 * 再用 token（这个通道的发送令牌）交给官方服务。key 是中继自己的，和通道的推送地址无关 —— 想让老脚本只改域名，
 * 就把 key 写成原来地址里那一段。
 *
 * 配置里有密钥和令牌：文件权限设成只有自己能读（chmod 600）。
 */
import { backupOriginFor } from "../../src/entrances";
import { decodeKey } from "./seal.mjs";

/** 配置写错了：说清楚哪里错，以退出码 2 结束 */
export class ConfigError extends Error {}

/** 中继自己的接口占着的第一段路径，不能当 key */
export const RESERVED_KEYS = new Set([
  "push", "hook", "healthz", "favicon.ico",
  // 群机器人的兼容地址（和服务端 routes/robot.ts 一样）
  "cgi-bin", "robot", "open-apis", "api", "services",
]);

export const LANGUAGES = ["zh-Hans", "zh-Hant", "en", "ja", "it", "tr", "ko"];

/** 离线排队：默认最多 200 条、最长 24 小时（设计时定下的上限） */
export const QUEUE_DEFAULTS = { maxMessages: 200, maxHours: 24 };
const QUEUE_LIMITS = { maxMessages: [10, 2000], maxHours: [1, 72] };

/** 入口的 key：URL 里的一段，字母、数字、- 和 _ */
const KEY_RE = /^[A-Za-z0-9_-]{6,64}$/;
/** 发送令牌（st_ 加 43 个字符），也认通道的推送 key（要用按钮、回调时，见 README） */
const TOKEN_RE = /^(?:st_[A-Za-z0-9_-]{43}|[A-Za-z0-9_-]{16,64})$/;

/** 本机、局域网测试用的地址可以是 http；其余一律 https —— 发出去的是令牌 */
function isLoopback(hostname) {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]" || hostname === "::1";
}

function serviceUrl(raw, field) {
  if (typeof raw !== "string" || !raw.trim()) throw new ConfigError(`${field} 要写官方服务的地址，比如 https://nfo.im`);
  let url;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new ConfigError(`${field} 不是一个地址：${raw}`);
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopback(url.hostname))) {
    throw new ConfigError(`${field} 要用 https：令牌会随请求发出去`);
  }
  if (url.search || url.hash) throw new ConfigError(`${field} 只写到域名（和路径前缀），不带 ? 和 #`);
  return url.toString().replace(/\/+$/, "");
}

function listenOf(raw) {
  if (raw === undefined) return { port: 8080 };
  if (typeof raw === "number" && Number.isInteger(raw) && raw > 0 && raw < 65536) return { port: raw };
  if (typeof raw === "string") {
    const match = /^(?:\[?([^\]]*?)\]?:)?(\d{1,5})$/.exec(raw.trim());
    const port = match ? Number(match[2]) : NaN;
    if (match && port > 0 && port < 65536) return { host: match[1] || undefined, port };
  }
  throw new ConfigError(`listen 写端口（8080）或「地址:端口」（127.0.0.1:8080），现在是 ${JSON.stringify(raw)}`);
}

function bounded(value, [min, max], field, fallback) {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) {
    throw new ConfigError(`${field} 应为 ${min}–${max} 的数`);
  }
  return value;
}

function channelOf(raw, index) {
  const where = `channels[${index}]`;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new ConfigError(`${where} 应该是一个对象`);
  const name = typeof raw.name === "string" && raw.name.trim() ? raw.name.trim().slice(0, 40) : `#${index + 1}`;
  const key = typeof raw.key === "string" ? raw.key.trim() : "";
  if (!KEY_RE.test(key)) throw new ConfigError(`${where}.key 要 6–64 个字母、数字、- 或 _（它是推到中继时地址里的那一段）`);
  if (RESERVED_KEYS.has(key)) throw new ConfigError(`${where}.key 不能叫 ${key}：这是中继自己的接口`);
  const token = typeof raw.token === "string" ? raw.token.trim() : "";
  if (!TOKEN_RE.test(token)) throw new ConfigError(`${where}.token 要写这个通道的发送令牌（st_ 开头，在 App 里新建）`);
  let e2eKey;
  try {
    e2eKey = decodeKey(raw.e2e_key ?? "");
  } catch {
    throw new ConfigError(`${where}.e2e_key 要写通道加密密钥（App 的「通道设置 → 端到端加密」里那串 43 个字符）`);
  }
  const dedupeSeconds = bounded(raw.dedupe_seconds, [0, 3600], `${where}.dedupe_seconds`, 0);
  return { name, key, token, e2eKey, dedupeSeconds };
}

/**
 * 读进来的 JSON → 配置。错了抛 ConfigError，说清楚是哪一项。
 * dir：配置文件所在的目录，data_dir 没写时数据放在它下面的 pigeon-relay-data
 */
export function parseConfig(raw, dir = ".") {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new ConfigError("配置文件应该是一个 JSON 对象");
  const server = serviceUrl(raw.server, "server");
  // 没写 backup_server、server 又是官方主地址：用打包进来的官方备用入口（见 src/entrances.ts；还没开通时没有）。
  // 写了的照写的用；写 false 表示不要备用地址
  const backup = raw.backup_server === false
    ? undefined
    : raw.backup_server
      ? serviceUrl(raw.backup_server, "backup_server")
      : backupOriginFor(server);
  const language = raw.language === undefined ? "zh-Hans" : raw.language;
  if (!LANGUAGES.includes(language)) throw new ConfigError(`language 只能是 ${LANGUAGES.join("、")}`);
  const queue = raw.queue ?? {};
  if (typeof queue !== "object" || Array.isArray(queue)) throw new ConfigError("queue 应该是一个对象");
  const heartbeat = raw.heartbeat ? serviceUrl(raw.heartbeat, "heartbeat") : undefined;
  if (!Array.isArray(raw.channels) || raw.channels.length === 0) throw new ConfigError("channels 里至少要有一个通道");
  const channels = raw.channels.map(channelOf);
  const byKey = new Map();
  for (const channel of channels) {
    if (byKey.has(channel.key)) throw new ConfigError(`两个通道用了同一个 key：${channel.key}`);
    byKey.set(channel.key, channel);
  }
  return {
    listen: listenOf(raw.listen),
    server,
    servers: backup ? [server, backup] : [server],
    heartbeat,
    language,
    maxMessages: Math.floor(bounded(queue.max_messages, QUEUE_LIMITS.maxMessages, "queue.max_messages", QUEUE_DEFAULTS.maxMessages)),
    maxAgeMs: bounded(queue.max_hours, QUEUE_LIMITS.maxHours, "queue.max_hours", QUEUE_DEFAULTS.maxHours) * 3600_000,
    dataDir: typeof raw.data_dir === "string" && raw.data_dir.trim() ? raw.data_dir.trim() : `${dir.replace(/\/+$/, "") || "."}/pigeon-relay-data`,
    channels,
    byKey,
  };
}

/** 打印用：key、令牌只露末四位 */
export function describeChannel(channel) {
  return `${channel.name}（key …${channel.key.slice(-4)}，令牌 …${channel.token.slice(-4)}）`;
}
