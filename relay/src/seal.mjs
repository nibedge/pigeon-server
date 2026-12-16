/**
 * 在这台机器上加密：格式和 tools/pigeon-send.mjs、App 的 Shared/E2E.swift 逐项一致 ——
 * AES-256-GCM，12 字节随机 nonce；ciphertext = base64(密文‖16 字节认证标签)，iv = base64(nonce)；
 * 明文是一个 JSON 对象。旧版 App 认 title / subtitle / body / url / tags，新版还认 markdown、copy、图片、分组这些。
 *
 * 读得出来的消息标识（db-01、deploy-42）不明文发出去：换成用通道密钥派生的摘要。
 * 同一件事每次算出来一样，替换、撤回、resolved 照常生效；官方服务从摘要里读不出原文，也没法挨个猜（没有密钥）。
 * 分组名只放进密文、外面不带：新版 App 解开后按它归组、显示；外面带个摘要的话，1.1 版会把那串摘要当成分组名显示出来。
 */
import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes } from "node:crypto";
import { fitPayload, isRetraction, PAYLOAD_BUDGET } from "../../src/push";

/**
 * 加密的字段：消息内容本身（同 pigeon-send 的 CONTENT_FIELDS）。
 * badge（图标上的数字）也放进密文：接收方在 App 里选了由这个通道设时，通知扩展解开后照它设，官方服务看不到
 */
export const SEALED_FIELDS = ["title", "subtitle", "body", "markdown", "url", "tags", "copy", "autoCopy", "image", "images", "icon", "soundUrl", "badge"];
/** 密文 JSON 里的键名：和推送参数同名，只有链接铃声写成 sound_url（同 payload 顶层） */
const SEALED_NAME = { soundUrl: "sound_url" };
/** 不加密的字段：服务端投递时要用。id 另算摘要；group 只在密文里 */
export const PLAIN_FIELDS = ["level", "status", "sound", "call", "repeat", "isArchive", "ttl", "action", "live"];
/**
 * 不转发的：按钮和回调要服务端照着地址去请求，没法加密；volume 这一版本来就不生效（列在 ignored 里）。
 * 要按钮的，在配置里把 token 换成通道的推送 key、按钮走官方服务（见 README）
 */
export const DROPPED_FIELDS = ["actions", "callback"];
export const DROPPED_NOTE = "中继不转发 actions、callback：按钮和回调要服务端照着地址去请求，地址会以明文经过官方服务。这条照常推，只是不带它们";
/** 发送方自己加密好的（带着 ciphertext）：中继不往密文里添东西，外面也不带明文的 badge */
export const SEALED_BADGE_NOTE = "badge：自己加密好的推送，badge 要写进密文里（中继不在密文外面带明文的 badge），这条没带上它";

/**
 * 官方服务在密文外面还要加的东西（通道名两次、aps、channel_id、sent_at、from、ack_sig……）大约占多少字节。
 * 按通道名 40 个汉字、令牌名 20 个字算，留足余量：量的是「密文 + 明文字段」，加上它不超过服务端的预算
 */
export const SERVER_OVERHEAD = 900;

/** App 里复制的是 base64url；标准 base64 也认（同 pigeon-send） */
export function decodeKey(text) {
  const b64 = String(text).trim().replace(/-/g, "+").replace(/_/g, "/");
  const key = Buffer.from(b64 + "=".repeat((4 - (b64.length % 4)) % 4), "base64");
  if (key.length !== 32) throw new Error("密钥应为 32 字节 —— 请从 App 的「端到端加密」里原样复制");
  return key;
}

/** 加密一个 JSON 对象：{ ciphertext, iv }，同 pigeon-send 的 encrypt */
export function seal(content, key, iv = randomBytes(12)) {
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const sealed = Buffer.concat([cipher.update(JSON.stringify(content), "utf8"), cipher.final(), cipher.getAuthTag()]);
  return { ciphertext: sealed.toString("base64"), iv: iv.toString("base64") };
}

/** 解开 seal 的结果（汇总补发、测试用）。解不开抛异常 */
export function open(sealed, key) {
  const raw = Buffer.from(sealed.ciphertext, "base64");
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(sealed.iv, "base64"));
  decipher.setAuthTag(raw.subarray(raw.length - 16));
  return JSON.parse(Buffer.concat([decipher.update(raw.subarray(0, raw.length - 16)), decipher.final()]).toString("utf8"));
}

/** 算摘要用的密钥：从通道密钥派生，和加密内容的那把不是同一把 */
export function digestKey(key) {
  return Buffer.from(hkdfSync("sha256", key, "pigeon-relay-v1", "digest", 32));
}

/**
 * 读得出来的标识 → 摘要：r + 31 位十六进制（124 位）。加上发送令牌的前缀（~xxxxxxxx~）也在 64 字节以内，
 * 照样能折叠通知、排重复提醒。kind 区分用途（现在只有 "id"）：同一个词换个用途算出来的不一样
 */
export function digest(idKey, kind, text) {
  return "r" + createHmac("sha256", idKey).update(`${kind}\u0000${text}`).digest("hex").slice(0, 31);
}

/**
 * 推送参数 → 发给官方服务的 JSON。
 * occurredAt：原始发生时间（毫秒）。排队补发的消息带着它，新版 App 写「几点发生、几点才送到」、按它算事件持续多久。
 * 撤回只带 id 摘要和 delete：没有内容要加密，只收加密的通道也放行。
 * 发送方自己加密好的（带着 ciphertext）原样转发：只把 id 换成摘要，明文的内容字段和分组名丢掉
 */
export function wirePayload(params, channel, { occurredAt, iv } = {}) {
  const idKey = channel.digestKey ?? (channel.digestKey = digestKey(channel.e2eKey));
  const payload = {};
  if (isRetraction(params)) {
    payload.id = digest(idKey, "id", params.id);
    payload.delete = "1";
    return payload;
  }
  if (params.ciphertext) {
    payload.ciphertext = params.ciphertext;
    if (params.iv) payload.iv = params.iv;
  } else {
    const content = {};
    for (const field of SEALED_FIELDS) if (params[field]) content[SEALED_NAME[field] ?? field] = params[field];
    // 只给了 Markdown：正文也放一份原文，旧版 App 才有字可看（解析时多半已经算好了纯文字的 body）
    if (content.markdown && !content.body) content.body = content.markdown;
    if (params.group) content.group = params.group;
    Object.assign(payload, seal(content, channel.e2eKey, iv));
  }
  for (const field of PLAIN_FIELDS) if (params[field]) payload[field] = params[field];
  if (params.id) payload.id = digest(idKey, "id", params.id);
  if (occurredAt !== undefined) payload.occurred_at = occurredAt;
  return payload;
}

const utf8 = new TextEncoder();
/** 量的时候用固定的 nonce：密文长度只看明文长度，不必每量一次都取随机数 */
const MEASURE_IV = Buffer.alloc(12);

/** 加密之后发出去大约多大：密文 + 明文字段 + 官方服务要加的那一截 */
export function sealedBytes(params, channel) {
  return utf8.encode(JSON.stringify(wirePayload(params, channel, { occurredAt: 0, iv: MEASURE_IV }))).length + SERVER_OVERHEAD;
}

/**
 * 截到放得下：密文没法在服务端截，只能在这里先截明文。和服务端同一套规矩（push.ts fitPayload）：
 * 先拿掉 Markdown 原文，再按正文、复制内容、副标题、标题的顺序截，截短的末尾加「…（已截断）」。
 * 截不动（超长的链接、图片地址）的照发，由官方服务回 413
 */
export function fitSealed(params, channel) {
  if (isRetraction(params) || params.ciphertext) return { params, truncated: [] };
  const fitted = fitPayload(params, (p) => sealedBytes(p, channel), PAYLOAD_BUDGET);
  return { params: fitted.params, truncated: fitted.truncated };
}
