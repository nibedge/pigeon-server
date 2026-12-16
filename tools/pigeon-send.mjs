#!/usr/bin/env node
/**
 * pigeon-send —— 把一条消息端到端加密后推给 Pigeon。
 *
 * 标题、正文、链接、图片、复制内容这些在这台机器上就加密好了（AES-256-GCM），Pigeon 服务器和 Apple
 * 只经手密文，只有装着这个通道密钥的手机能解开。
 *
 *   node pigeon-send.mjs <推送地址> --key <通道加密密钥> --title "磁盘满了" --body "剩余 3%"
 *
 * 加密的（消息内容）：--title --subtitle --body --markdown --url --tags warning,prod
 *       --copy <一键复制的内容>  --autoCopy 1  --image <https 大图>  --icon <https 小图>  --soundUrl <https 音频>
 *       --badge <数字>（图标上的数字，接收方在 App 里选了由这个通道设才生效，0 清掉）
 * 不加密的（服务端投递时要用）：--level passive|active|timeSensitive|critical
 *       --id <同一件事的标识>  --status firing|resolved  --group <分组>  --sound <铃声>  --call 1（连响约 30 秒）
 *       --repeat <分钟>（每隔几分钟再响一次，直到有人处理）  --isArchive 0（不存进 App 历史）  --ttl <秒>（到期自动删除）
 *       --action none|alert  --live 1（带 --id 和 --status firing 时，在接收者的锁屏和灵动岛上开一个实时活动）
 *       --dry-run（只打印，不发送）
 * 图片、图标、链接铃声要新版 App 才会从密文里取出来；旧版 App 照样显示标题和正文。
 * 只给 --markdown 时，正文也放一份原文，旧版 App 照样有字可看。
 * 撤回：node pigeon-send.mjs <推送地址> --delete --id <原消息的 id>（只发 id，用不着密钥）
 *
 * 通道加密密钥在 App 的「通道设置 → 端到端加密」里复制；也可以放在环境变量 PIGEON_KEY 里，
 * 免得留在 shell 历史中。拼错或不认识的参数直接报错（退出码 2），不会悄悄丢掉。
 * 密钥泄露后在 App 里「更换加密密钥」：这里换成新密钥。旧密钥发来的消息 App 只再认 7 天，历史里标着「旧密钥」。
 * 备用入口：推送地址是官方主地址、官方又开通了备用入口时，主地址在请求发出去之前就失败（域名解析不了、拒绝连接、
 * TLS 没建立、连接超时）自动换备用入口再发一次；服务端回了 4xx、5xx 不换。自建的服务可以用环境变量
 * PIGEON_SERVER_FALLBACK 指定自己的备用地址（只写到域名）。
 * 只用 Node 18+ 自带的模块、不装任何依赖；整个文件就是全部实现，可以逐行审计。
 */
import { createCipheriv, randomBytes } from "node:crypto";
import { pathToFileURL } from "node:url";

/** 加密的字段：消息内容本身。badge 是图标上的数字：接收方在 App 里选了由这个通道设才生效 */
const CONTENT_FIELDS = ["title", "subtitle", "body", "markdown", "url", "tags", "copy", "autoCopy", "image", "icon", "soundUrl", "badge"];
/** 密文 JSON 里的键名：和推送参数同名，只有链接铃声写成 sound_url（和 payload 顶层一致） */
const SEALED_NAME = { soundUrl: "sound_url" };
/** 必须是 https 的：服务端看不到密文，替不了你检查 */
const HTTPS_FIELDS = ["image", "icon", "soundUrl"];
/** 不加密的字段：服务端投递时要用（级别、折叠 id、事件状态、分组、铃声、连响、重复提醒、是否存进历史、有效期、点击行为、实时活动） */
const PLAIN_FIELDS = ["level", "id", "status", "group", "sound", "call", "repeat", "isArchive", "ttl", "action", "live"];
/** 不带值的开关 */
const SWITCHES = ["delete", "dry-run", "help"];

const VALUE_FLAGS = ["key", ...CONTENT_FIELDS, ...PLAIN_FIELDS];
/** 参数名不分大小写：--isarchive 和 --isArchive 一样；--sound_url 也认 */
const CANONICAL = new Map([...VALUE_FLAGS, ...SWITCHES].map((name) => [name.toLowerCase(), name]));
CANONICAL.set("sound_url", "soundUrl");

const USAGE = [
  "用法：node pigeon-send.mjs <推送地址> --key <通道加密密钥> --title <标题> --body <正文> [--dry-run]",
  "加密的：--subtitle --markdown --url --tags --copy --autoCopy 1 --image --icon --soundUrl --badge <数字>",
  "不加密的：--level --id --status --group --sound --call 1 --repeat <分钟> --isArchive 0 --ttl <秒> --action none|alert --live 1",
  "撤回：node pigeon-send.mjs <推送地址> --delete --id <原消息的 id>",
].join("\n");

/** 命令行用错了：说清楚哪里错，以退出码 2 结束 */
export class UsageError extends Error {}

/**
 * 官方国际服务的主地址和备用入口（服务端 src/entrances.ts、tools/pigeon.sh、App 里各写同一个值）。
 * 备用入口还没开通时是空串：什么都不换
 */
const OFFICIAL_ORIGIN = "https://nfo.im";
const OFFICIAL_BACKUP = "";

function isLoopback(hostname) {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]";
}

/**
 * 推送地址在备用入口上的那一份：只换来源，路径照旧。PIGEON_SERVER_FALLBACK 指定了就用它（自建、测试），
 * 没指定的只有官方主地址才有（内置的备用入口，开通了的话）；都没有是 undefined
 */
export function fallbackUrl(url, env = process.env) {
  let target;
  try {
    target = new URL(url);
  } catch {
    return undefined;
  }
  const custom = String(env.PIGEON_SERVER_FALLBACK ?? "").trim();
  const backup = custom || (target.origin === OFFICIAL_ORIGIN ? OFFICIAL_BACKUP : "");
  if (!backup) return undefined;
  let base;
  try {
    base = new URL(backup);
  } catch {
    throw new UsageError(`PIGEON_SERVER_FALLBACK 不是一个地址：${backup}`);
  }
  // 推送地址本身就是凭据：备用地址也只走 https（本机测试除外）
  if (base.protocol !== "https:" && !(base.protocol === "http:" && isLoopback(base.hostname))) {
    throw new UsageError("PIGEON_SERVER_FALLBACK 要用 https：推送地址本身就是凭据");
  }
  if (base.origin === target.origin) return undefined;
  return base.origin + target.pathname + target.search;
}

/** 请求发出去之前就失败的错误码（Node 的 fetch 放在 err.cause.code 里）：和自建加密中继同一份（relay/src/upstream.mjs） */
const BEFORE_SENDING = new Set([
  "ENOTFOUND", "EAI_AGAIN", "EAI_NONAME", "EAI_FAIL", "ECONNREFUSED", "EHOSTUNREACH", "ENETUNREACH", "EHOSTDOWN",
  "UND_ERR_CONNECT_TIMEOUT", "ERR_TLS_CERT_ALTNAME_INVALID", "CERT_HAS_EXPIRED", "CERT_NOT_YET_VALID",
  "DEPTH_ZERO_SELF_SIGNED_CERT", "SELF_SIGNED_CERT_IN_CHAIN", "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY", "ERR_SSL_WRONG_VERSION_NUMBER", "EPROTO",
]);

/**
 * 这次失败是不是在请求发出去之前：是的话换备用入口不会推两条。
 * 连接半路断了（服务端可能已经收下）不算；TLS 握手时就被掐断的算
 */
export function failedBeforeSending(err) {
  const causes = [err, err?.cause, err?.cause?.cause].filter(Boolean);
  if (causes.some((c) => typeof c.code === "string" && BEFORE_SENDING.has(c.code))) return true;
  const text = causes.map((c) => String(c.message ?? "")).join(" ");
  return /ENOTFOUND|EAI_AGAIN|ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|Connect Timeout|before secure TLS connection|certificate/i.test(text);
}

/** 错误里给人看的那一句 */
function reasonOf(err) {
  return err instanceof Error ? (err.cause instanceof Error ? err.cause.message : err.message) : String(err);
}

/** 两个参数名差几个字母（编辑距离），用来猜「是不是想写 --title」 */
function distance(a, b) {
  const row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0];
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const next = Math.min(row[j] + 1, row[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = row[j];
      row[j] = next;
    }
  }
  return row[b.length];
}

function unknownFlag(name) {
  const guess = [...VALUE_FLAGS, ...SWITCHES]
    .map((known) => [known, distance(name.toLowerCase(), known.toLowerCase())])
    .sort((x, y) => x[1] - y[1])[0];
  const hint = guess && guess[1] <= 2 ? `，是不是想写 --${guess[0]}？` : "";
  return new UsageError(`不认识的参数 --${name}${hint}\n${USAGE}`);
}

/**
 * 解析命令行。原先不认识的参数照单全收、发的时候悄悄丢掉：--repeat 5 没有生效、
 * 拼错的 --titel 也不报错，发送方以为设上了重复提醒，结果只响一次
 */
export function parseArgs(argv) {
  const opts = {};
  let url;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith("--")) {
      if (url === undefined) {
        url = arg;
        continue;
      }
      throw new UsageError(`多出来的参数「${arg}」：值里有空格时请加引号\n${USAGE}`);
    }
    const raw = arg.slice(2);
    const name = CANONICAL.get(raw.toLowerCase());
    if (!name) throw unknownFlag(raw);
    if (SWITCHES.includes(name)) {
      opts[name] = true;
      continue;
    }
    const value = argv[i + 1];
    if (value === undefined || value.startsWith("--")) throw new UsageError(`--${name} 后面少了值\n${USAGE}`);
    opts[name] = value;
    i++;
  }
  return { url, opts };
}

/** App 里复制的是 base64url；标准 base64 也认 */
export function decodeKey(text) {
  const b64 = String(text).trim().replace(/-/g, "+").replace(/_/g, "/");
  const key = Buffer.from(b64 + "=".repeat((4 - (b64.length % 4)) % 4), "base64");
  if (key.length !== 32) throw new Error("密钥应为 32 字节 —— 请从 App 的「端到端加密」里原样复制");
  return key;
}

/** ciphertext = base64(密文‖16 字节认证标签)，iv = base64(12 字节随机 nonce) */
export function encrypt(content, key, iv = randomBytes(12)) {
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const sealed = Buffer.concat([
    cipher.update(JSON.stringify(content), "utf8"),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
  return { ciphertext: sealed.toString("base64"), iv: iv.toString("base64") };
}

/**
 * 要发出去的 JSON。撤回只带 id 和 delete：没有内容要加密，服务端对只收加密的通道也放行撤回。
 * keyText 缺省时读环境变量 PIGEON_KEY
 */
export function buildPayload(opts, keyText = opts.key ?? process.env.PIGEON_KEY) {
  if (opts.delete) {
    if (!opts.id) throw new UsageError(`撤回要带上原消息的 id：--delete --id <id>\n${USAGE}`);
    const extra = CONTENT_FIELDS.filter((f) => opts[f]);
    if (extra.length) throw new UsageError(`撤回不用带内容，去掉 ${extra.map((f) => `--${f}`).join(" ")}`);
    return { id: opts.id, delete: "1" };
  }
  if (!keyText || !(opts.title || opts.body || opts.markdown)) throw new UsageError(USAGE);
  for (const f of HTTPS_FIELDS) {
    if (opts[f] && !/^https:\/\/\S+$/i.test(opts[f])) throw new UsageError(`--${f} 要写 https 开头的地址`);
  }
  // 服务端看不到密文，替不了你检查：写错了 App 那边只能当没给
  if (opts.badge && !/^\d+$/.test(opts.badge)) throw new UsageError("--badge 要写不小于 0 的整数（0 清掉图标上的数字）");
  const content = Object.fromEntries(CONTENT_FIELDS.filter((f) => opts[f]).map((f) => [SEALED_NAME[f] ?? f, opts[f]]));
  // 只给了 Markdown：正文也放一份原文。新版 App 按 markdown 显示；旧版 App 不认 markdown，有正文才有字可看
  if (content.markdown && !content.body) content.body = content.markdown;
  const payload = encrypt(content, decodeKey(keyText));
  for (const f of PLAIN_FIELDS) if (opts[f]) payload[f] = opts[f];
  return payload;
}

async function main() {
  let url;
  let payload;
  let backup;
  let dryRun = false;
  try {
    const parsed = parseArgs(process.argv.slice(2));
    if (parsed.opts.help) {
      console.log(USAGE);
      return;
    }
    if (!parsed.url) throw new UsageError(USAGE);
    url = parsed.url;
    dryRun = Boolean(parsed.opts["dry-run"]);
    payload = buildPayload(parsed.opts);
    backup = fallbackUrl(url);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(2);
  }

  if (dryRun) {
    console.log(JSON.stringify(payload, null, 2));
    return;
  }
  const post = (target) => fetch(target, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  let res;
  try {
    res = await post(url);
  } catch (err) {
    // 主地址在请求发出去之前就失败了：换备用入口再发一次。连上了才断的不换，免得同一条推两遍
    if (!backup || !failedBeforeSending(err)) {
      console.error(`推送失败：${reasonOf(err)}`);
      process.exit(1);
    }
    console.error(`主地址连不上（${reasonOf(err)}），换备用入口 ${new URL(backup).host} 再发一次`);
    try {
      res = await post(backup);
    } catch (again) {
      console.error(`备用入口也连不上：${reasonOf(again)}`);
      process.exit(1);
    }
  }
  console.log(res.status, await res.text());
  if (!res.ok) process.exit(1);
}

// 被 import（比如测试）时不执行
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
