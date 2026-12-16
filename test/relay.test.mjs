/**
 * 自建加密中继（relay/）的测试：npm run test:relay
 *
 * 先把中继打成用户拿到的那一个文件（relay/build.mjs），再拿真的服务端代码（src/index.ts，内存 KV、截获 APNs）
 * 当官方服务：推到中继 → 中继加密、换摘要 → 服务端投递 → 用通道密钥解开「手机」收到的密文核对。
 * 另测离线队列（排队、按原时间补发、超上限合并）、occurred_at、配置检查、HTTP 外壳和打包的可复现。
 */
import { spawnSync } from "node:child_process";
import { createDecipheriv } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { buildRelay } from "../relay/build.mjs";
import worker from "../.test-build/relay/server.mjs";

let failures = 0;
function check(label, cond, detail = "") {
  if (cond) console.log(`  ✓ ${label}`);
  else {
    failures++;
    console.log(`  ✗ ${label}${detail ? `  → ${detail}` : ""}`);
  }
}

const OUT = fileURLToPath(new URL("../.test-build/relay/", import.meta.url));
mkdirSync(OUT, { recursive: true });
const built = await buildRelay({ outDir: OUT });
const RELAY_PATH = join(OUT, "pigeon-relay.mjs");
const relay = await import(RELAY_PATH);
const { createRelay, parseConfig, ConfigError, seal, open, decodeKey, digest, digestKey, compact, replayPayload, serve } = relay;

// ── 测试向量（同 tools.test.mjs、App 的 Tests/main.swift）──────────────

console.log("\n加密格式");
const KEY_TEXT = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8";
const KEY = decodeKey(KEY_TEXT);
const VECTOR_IV = Buffer.from(Array.from({ length: 12 }, (_, i) => 0xa0 + i));
const vector = seal({ title: "磁盘满了", body: "剩余 3%", tags: "warning" }, KEY, VECTOR_IV);
check(
  "★ 和 pigeon-send、App 同一组向量逐字节一致",
  vector.ciphertext === "nToIRDGnZ51YR2Bwhp1bRpYX+PQoMWBAvmxJ4gaJTyM3/+4bErtzDnq+KOp9G+SKZSFkPwOidBcvOSkjWGWxUVsob+zLHnLJsROK3A==" &&
    vector.iv === "oKGio6Slpqeoqaqr",
  JSON.stringify(vector),
);
check("解得开", open(vector, KEY).title === "磁盘满了");
const idKey = digestKey(KEY);
check("摘要每次一样", digest(idKey, "id", "db-01") === digest(idKey, "id", "db-01"));
check("id 和分组的摘要不同", digest(idKey, "id", "db-01") !== digest(idKey, "group", "db-01"));
check("摘要 32 个字符：加上令牌前缀也在 64 字节以内", /^r[0-9a-f]{31}$/.test(digest(idKey, "id", "x")));
check("换一把密钥摘要就不同", digest(digestKey(Buffer.alloc(32, 7)), "id", "db-01") !== digest(idKey, "id", "db-01"));

/** 照 App 的通知扩展解开 payload：ciphertext = 密文‖16 字节标签 */
function decrypt(payload, key = KEY) {
  const raw = Buffer.from(payload.ciphertext, "base64");
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(payload.iv, "base64"));
  decipher.setAuthTag(raw.subarray(raw.length - 16));
  return JSON.parse(Buffer.concat([decipher.update(raw.subarray(0, raw.length - 16)), decipher.final()]).toString("utf8"));
}

// ── 官方服务：真的服务端代码，内存 KV，APNs 截下来 ─────────────────────

function memoryKV() {
  const store = new Map();
  return {
    store,
    async get(key, type) {
      const raw = store.get(key);
      if (raw === undefined) return null;
      return type === "json" ? JSON.parse(raw) : raw;
    },
    async put(key, value) {
      store.set(key, value);
    },
    async delete(key) {
      store.delete(key);
    },
    async list({ prefix = "" } = {}) {
      return { keys: [...store.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })), list_complete: true, cacheStatus: null };
    },
  };
}

const { generateKeyPairSync } = await import("node:crypto");
const { privateKey } = generateKeyPairSync("ec", {
  namedCurve: "prime256v1",
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});
const env = {
  PIGEON_KV: memoryKV(),
  APNS_KEY_P8: privateKey,
  APNS_KEY_ID: "ABC1234DEF",
  APNS_TEAM_ID: "TEAM567890",
  APNS_TOPIC: "im.nfo.pigeon",
};

const realFetch = globalThis.fetch;
/** 截下来的 APNs 请求（服务端投递用全局 fetch） */
const apns = [];
globalThis.fetch = async (url, init) => {
  apns.push({ url: String(url), payload: JSON.parse(init.body) });
  return new Response("", { status: 200 });
};

async function call(method, path, { body, secret } = {}) {
  const headers = {};
  if (body) headers["content-type"] = "application/json";
  if (secret) headers.authorization = `Bearer ${secret}`;
  const res = await worker.fetch(new Request(`https://nfo.im${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined }), env, {});
  return { status: res.status, json: await res.json().catch(() => null) };
}

let accountSeq = 0;
/** 新账号 + 一个发送令牌 + 打开「只接受加密消息」：中继要用的就是这一套 */
async function newOwner() {
  accountSeq += 1;
  const deviceToken = `${accountSeq}`.padStart(4, "0").repeat(16);
  const made = await call("POST", "/account", { body: { device_token: deviceToken, environment: "sandbox", device_name: "测试机" } });
  const data = made.json.data;
  const channelId = data.channels[0].id;
  const token = await call("POST", `/account/${data.account_id}/channels/${channelId}/tokens`, { secret: data.secret, body: { name: "自建中继" } });
  const policy = await call("PATCH", `/account/${data.account_id}/channels/${channelId}`, { secret: data.secret, body: { policy: { e2eOnly: true } } });
  if (!token.json?.data?.value || policy.status !== 200) throw new Error(`准备账号失败：${JSON.stringify(token.json)} ${JSON.stringify(policy.json)}`);
  return { id: data.account_id, secret: data.secret, deviceToken, token: token.json.data.value, key: data.channels[0].key };
}

/** 这个账号的手机收到的通知（按先后；注册时的静默探测不算） */
const received = (owner) => apns.filter((a) => a.url.endsWith(owner.deviceToken) && a.payload.aps?.alert).map((a) => a.payload);

const DATA_ROOT = join(OUT, "data");
mkdirSync(DATA_ROOT, { recursive: true });

/** 上游：交给真的服务端。down 时连不上（同 DNS 失败、断网） */
function upstream() {
  const state = { down: false, calls: [], refuseHost: undefined };
  state.fetch = async (url, init) => {
    const host = new URL(url).host;
    state.calls.push({ url: String(url), host, body: init.body ? JSON.parse(init.body) : undefined, auth: init.headers?.authorization, ua: init.headers?.["user-agent"] });
    if (state.down || host === state.refuseHost) throw new TypeError("fetch failed", { cause: new Error("getaddrinfo ENOTFOUND") });
    return worker.fetch(new Request(url, init), env, {});
  };
  return state;
}

const RELAY_KEY = "nas-relay-01";
let clockOffset = 0;
const now = () => Date.now() + clockOffset;

function makeRelay(owner, up, extra = {}, channelExtra = {}) {
  const config = parseConfig({
    server: "https://nfo.im",
    data_dir: mkdtempSync(join(DATA_ROOT, "d-")),
    channels: [{ name: "家里 NAS", key: RELAY_KEY, token: owner.token, e2e_key: KEY_TEXT, ...channelExtra }],
    ...extra,
  });
  return { config, relay: createRelay(config, { fetch: up.fetch, now, paceMs: 0 }) };
}

async function push(r, method, path, { body, headers = {}, raw } = {}) {
  const h = { ...headers };
  if (body !== undefined && !raw) h["content-type"] ??= "application/json";
  const res = await r.handle(new Request(`http://relay.local${path}`, { method, headers: h, body: raw ?? (body !== undefined ? JSON.stringify(body) : undefined) }));
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // 纯文字
  }
  return { status: res.status, json, text };
}

// ── 各种写法经中继到手机 ───────────────────────────────────────────

console.log("\n路径式推送");
{
  const owner = await newOwner();
  const up = upstream();
  const { relay: r } = makeRelay(owner, up);
  const res = await push(r, "GET", `/${RELAY_KEY}/${encodeURIComponent("磁盘满了")}/${encodeURIComponent("剩余 3%")}`);
  check("200，经中继转发", res.status === 200 && res.json?.data?.relayed === true, res.text);
  check("用发送令牌、放在 Authorization 里", up.calls[0]?.auth === `Bearer ${owner.token}` && !up.calls[0].url.includes(owner.token));
  check("★ 交给官方服务的请求里没有明文", !JSON.stringify(up.calls[0]?.body).includes("磁盘") && !JSON.stringify(up.calls[0]?.body).includes("3%"));
  const [payload] = received(owner);
  check("手机收到一条", Boolean(payload), JSON.stringify(apns.at(-1)));
  check("锁屏上先是加密占位（只收加密的通道照样收下）", payload?.aps?.alert?.body === "🔒 加密消息");
  const content = payload ? decrypt(payload) : {};
  check("★ 用通道密钥解开就是原文", content.title === "磁盘满了" && content.body === "剩余 3%", JSON.stringify(content));
  check(
    "当场送到的不带 occurred_at（中继这台机器的钟慢了，也不会让每条都像晚到），sent_at 照旧",
    payload?.occurred_at === undefined && up.calls[0]?.body.occurred_at === undefined && typeof payload?.sent_at === "number",
  );
}

console.log("\nJSON：id、分组、级别");
{
  const owner = await newOwner();
  const up = upstream();
  const { relay: r } = makeRelay(owner, up);
  const res = await push(r, "POST", `/${RELAY_KEY}`, {
    body: { title: "主库延迟", body: "复制落后 120 秒", id: "db-01", group: "数据库", level: "timeSensitive", url: "https://grafana.example.com/d/db", sound: "alert_radar", badge: "3" },
  });
  check("200，回给发送方的 id 是它自己给的", res.status === 200 && res.json?.data?.id === "db-01", res.text);
  const sent = JSON.stringify(up.calls[0]?.body);
  check("★ 读得出来的 id、分组不出这台机器", !sent.includes("db-01") && !sent.includes("数据库") && !sent.includes("grafana"), sent);
  check("级别、铃声明文（投递要用）", up.calls[0]?.body.level === "timeSensitive" && up.calls[0]?.body.sound === "alert_radar");
  const [payload] = received(owner);
  check("手机上的 id 是摘要（带令牌前缀）", payload?.id?.endsWith(digest(idKey, "id", "db-01")) && !payload.id.includes("db-01"), payload?.id);
  check("时效性照常", payload?.aps?.["interruption-level"] === "time-sensitive");
  const content = decrypt(payload);
  check("链接、分组原文在密文里", content.url === "https://grafana.example.com/d/db" && content.group === "数据库", JSON.stringify(content));
  check(
    "★ badge（图标上的数字）在密文里，外面不带：接收方选了由这个通道设时 App 解开照它设",
    content.badge === "3" && up.calls[0]?.body.badge === undefined && payload?.badge === undefined && !(res.json?.data?.ignored ?? []).includes("badge"),
    `${JSON.stringify(content)} / ${JSON.stringify(res.json?.data)}`,
  );
  check("badge 的提示照官方服务说：接收方要在设置里选这个通道", res.json?.data?.warnings?.some((w) => w.includes("接收方要在设置里选这个通道")), res.text);
  check(
    "★ 分组名外面不带（连摘要也不带：1.1 版会把摘要当分组名显示）",
    up.calls[0]?.body.group === undefined && payload?.group === undefined,
    `${up.calls[0]?.body.group} / ${payload?.group}`,
  );

  // 撤回：只带 id 摘要
  const retract = await push(r, "POST", `/${RELAY_KEY}`, { body: { id: "db-01", delete: "1" } });
  check("撤回 200", retract.status === 200, retract.text);
  const retraction = up.calls[1]?.body ?? {};
  check(
    "撤回只发 id 摘要和 delete（没有内容要加密，只收加密的通道也放行）",
    retraction.delete === "1" && retraction.id === digest(idKey, "id", "db-01") && !retraction.ciphertext && !retraction.title,
    JSON.stringify(retraction),
  );
  const retracted = received(owner).at(-1);
  check("手机上撤回的是同一条", retracted?.id === payload?.id, `${retracted?.id} vs ${payload?.id}`);
  const missing = await push(r, "POST", `/${RELAY_KEY}`, { body: { delete: "1" } });
  check("撤回没带 id：400", missing.status === 400);

  const empty = await push(r, "POST", `/${RELAY_KEY}`, { body: {} });
  check("没有内容：400，不往上游发", empty.status === 400 && up.calls.length === 2);
  const unknown = await push(r, "GET", "/someone-else/hi");
  check("不在配置里的 key：404", unknown.status === 404);
  const preview = await push(r, "GET", `/${RELAY_KEY}/hi`, { headers: { "sec-purpose": "prefetch" } });
  check("链接预览不推", preview.json?.skipped === "preview" && up.calls.length === 2);

  // badge 写错了：官方服务看不到密文、替不了你检查，中继这里去掉并说一声
  const badBadge = await push(r, "POST", `/${RELAY_KEY}`, { body: { body: "b", badge: "-2", id: "bad-badge" } });
  check(
    "badge 写错：照推，密文里不带，warnings 说要写不小于 0 的整数",
    badBadge.status === 200 && decrypt(received(owner).at(-1)).badge === undefined &&
      badBadge.json?.data?.warnings?.some((w) => w.startsWith("badge 要写不小于 0 的整数")),
    badBadge.text,
  );

  // 发送方自己加密好的、外面又写了明文 badge：中继不往密文里添、外面也不带，说清楚 —— 不说「接收方选了就生效」
  const ownSealed = await push(r, "POST", `/${RELAY_KEY}`, { body: { ciphertext: "Y2lwaGVydGV4dA==", iv: "aXZpdml2aXZpdml2", badge: "4", id: "own-sealed" } });
  const ownWire = up.calls.at(-1)?.body ?? {};
  const ownWarnings = ownSealed.json?.data?.warnings ?? [];
  check(
    "★ 自己加密好的 + 明文 badge：不带出去，warnings 说要写进密文，不说接收方选了就生效",
    ownSealed.status === 200 && ownWire.ciphertext === "Y2lwaGVydGV4dA==" && ownWire.badge === undefined &&
      ownWarnings.some((w) => w.startsWith("badge：自己加密好的推送")) && !ownWarnings.some((w) => w.includes("接收方要在设置里选这个通道")),
    ownSealed.text,
  );
  // 撤回带 badge：撤回只带 id 摘要和 delete，badge 不生效，说一句
  const retractBadge = await push(r, "POST", `/${RELAY_KEY}`, { body: { id: "db-01", delete: "1", badge: "0" } });
  const retractWarnings = retractBadge.json?.data?.warnings ?? [];
  check(
    "★ 撤回带 badge：不带出去，warnings 说撤回不改图标数字",
    retractBadge.status === 200 && up.calls.at(-1)?.body.delete === "1" && up.calls.at(-1)?.body.badge === undefined &&
      retractWarnings.some((w) => w.startsWith("badge：撤回不改图标上的数字")) && !retractWarnings.some((w) => w.includes("接收方要在设置里选这个通道")),
    retractBadge.text,
  );

  // 按钮、回调不转发
  const withActions = await push(r, "POST", `/${RELAY_KEY}`, { body: { title: "构建", body: "完成", actions: '[{"title":"打开","url":"https://ci.example.com"}]' } });
  check("带按钮的照推，说明没转发按钮", withActions.status === 200 && withActions.json?.data?.warnings?.some((w) => w.includes("actions")), withActions.text);
  check("按钮没有交出去", !JSON.stringify(up.calls.at(-1)?.body).includes("ci.example.com"));
}

console.log("\n批量、群机器人格式、webhook");
{
  const owner = await newOwner();
  const up = upstream();
  const { relay: r } = makeRelay(owner, up);
  const batch = await push(r, "POST", "/push", { body: { device_key: RELAY_KEY, title: "批量", body: "一条" } });
  check("/push：results 里 200", batch.status === 200 && batch.json?.data?.results?.[0]?.code === 200, batch.text);

  const robot = await push(r, "POST", `/${RELAY_KEY}`, { body: { msgtype: "text", text: { content: "构建完成" } } });
  check("msgtype 风格：按对方的样子回 errcode 0", robot.status === 200 && robot.json?.errcode === 0, robot.text);
  check("内容加密送到", JSON.stringify(decrypt(received(owner).at(-1))).includes("构建完成"));

  const mirror = await push(r, "POST", `/cgi-bin/webhook/send?key=${RELAY_KEY}`, { body: { msgtype: "markdown", markdown: { content: "## 部署\n上线完成" } } });
  check("兼容地址 /cgi-bin/webhook/send?key=", mirror.status === 200 && mirror.json?.errcode === 0, mirror.text);
  const md = decrypt(received(owner).at(-1));
  check("Markdown 消息的内容在密文里", JSON.stringify(md).includes("上线完成"), JSON.stringify(md));

  const embeds = await push(r, "POST", `/api/webhooks/1/${RELAY_KEY}`, { body: { content: "备份完成" } });
  check("embeds 风格的兼容地址：204", embeds.status === 204, `${embeds.status} ${embeds.text}`);

  const down = await push(r, "POST", `/hook/${RELAY_KEY}/uptimekuma`, {
    body: { heartbeat: { status: "0", msg: "connect ETIMEDOUT" }, monitor: { name: "nfo.im", url: "https://nfo.im" } },
  });
  check("/hook 适配器（Uptime Kuma 掉线）", down.status === 200 && down.json?.data?.adapter === "uptimekuma", down.text);
  const downPayload = received(owner).at(-1);
  check("掉线：时效性、标题加密", downPayload?.aps?.["interruption-level"] === "time-sensitive" && /掉线/.test(decrypt(downPayload).title));
  check("★ 适配器的 id 也换成摘要", downPayload?.id && !/uptimekuma|nfo\.im/.test(downPayload.id), downPayload?.id);
  await push(r, "POST", `/hook/${RELAY_KEY}/uptimekuma`, { body: { heartbeat: { status: "1", msg: "200 - OK" }, monitor: { name: "nfo.im" } } });
  const upPayload = received(owner).at(-1);
  check("恢复和掉线是同一个 id（手机上折叠成一条）", upPayload?.id === downPayload?.id);

  const ping = await push(r, "POST", `/hook/${RELAY_KEY}/github`, { body: { zen: "Keep it logically awesome." }, headers: { "x-github-event": "ping" } });
  check("GitHub ping：200 skipped，不推", ping.json?.data?.skipped === true);
  const badAdapter = await push(r, "POST", `/hook/${RELAY_KEY}/nope`, { body: {} });
  check("没有的适配器：404", badAdapter.status === 404);

  // Alertmanager：逐条推；同一组再来一遍，推过的不再响（中继自己记着）
  const startsAt = new Date(Date.now() - 60_000).toISOString();
  const group = {
    receiver: "pigeon",
    status: "firing",
    groupKey: '{}:{alertname="DiskFull"}',
    groupLabels: { alertname: "DiskFull" },
    commonLabels: { alertname: "DiskFull", severity: "critical" },
    alerts: ["db-01", "db-02", "db-03"].map((instance, i) => ({
      status: "firing",
      labels: { alertname: "DiskFull", instance, severity: "critical" },
      annotations: { summary: `${instance} 磁盘剩余 3%` },
      startsAt,
      endsAt: "0001-01-01T00:00:00Z",
      fingerprint: `00000000000000a${i}`,
    })),
  };
  const before = received(owner).length;
  const am = await push(r, "POST", `/hook/${RELAY_KEY}/alertmanager`, { body: group });
  check("Alertmanager 一组三条：逐条推", am.status === 200 && am.json?.data?.messages?.length === 3 && received(owner).length - before === 3, am.text);
  check("★ 告警内容（机器名）不出这台机器", !up.calls.slice(-3).some((c) => JSON.stringify(c.body).includes("db-0")));
  // 组里新来一条：只推新的，推过、还在触发的三条不再响（同服务端：中继自己记着推过哪几条）
  const grown = {
    ...group,
    alerts: [
      ...group.alerts,
      { ...group.alerts[0], labels: { ...group.alerts[0].labels, instance: "db-04" }, fingerprint: "00000000000000a3" },
    ],
  };
  const again = await push(r, "POST", `/hook/${RELAY_KEY}/alertmanager`, { body: grown });
  check(
    "组里新来一条：只推新的，推过的三条不再响",
    again.status === 200 && again.json?.data?.messages?.length === 1 && again.json?.data?.unchanged === 3 && received(owner).length - before === 4,
    again.text,
  );
}

// ── 离线队列 ────────────────────────────────────────────────────────

console.log("\n官方服务连不上：排队、按原来的时间补发");
{
  const owner = await newOwner();
  const up = upstream();
  const { config, relay: r } = makeRelay(owner, up);
  up.down = true;
  clockOffset = -2 * 3600_000;
  const first = await push(r, "GET", `/${RELAY_KEY}/${encodeURIComponent("磁盘满了")}/${encodeURIComponent("剩余 3%")}`);
  const receivedAt = now();
  check("连不上：回 200、说排上了（发送方不必重试）", first.status === 200 && first.json?.data?.queued === true, first.text);
  clockOffset += 1000;
  await push(r, "POST", `/${RELAY_KEY}`, { body: { title: "第二条", body: "b", id: "db-01" } });
  clockOffset += 1000;
  await push(r, "POST", `/${RELAY_KEY}`, { body: { title: "第三条", body: "c" } });
  check("三条都在队列里", r.queue.length === 3);
  const onDisk = readFileSync(join(config.dataDir, "queue.json"), "utf8");
  check("★ 磁盘上的队列没有明文、没有原 id", !/磁盘|第二条|第三条|db-01/.test(onDisk), onDisk.slice(0, 200));
  check("healthz 看得到排了几条", JSON.parse(await (await r.handle(new Request("http://relay.local/healthz"))).text()).queued === 3);

  // 重启：队列从磁盘读回来
  await r.close();
  const reborn = createRelay(config, { fetch: up.fetch, now, paceMs: 0 });
  check("重启后队列还在", reborn.queue.length === 3);
  up.down = false;
  clockOffset = 0;
  const before = received(owner).length;
  await reborn.flush({ force: true });
  const caught = received(owner).slice(before);
  check("恢复后全部补发", caught.length === 3 && reborn.queue.length === 0, `${caught.length} / 剩 ${reborn.queue.length}`);
  check("按收到的先后", caught.map((p) => decrypt(p).title).join(",") === "磁盘满了,第二条,第三条", caught.map((p) => decrypt(p).title).join(","));
  check(
    "★ occurred_at 是中继收到的时刻，sent_at 是补发的时刻",
    Math.abs(caught[0]?.occurred_at - receivedAt) < 5000 && caught[0]?.sent_at - caught[0]?.occurred_at > 1.9 * 3600_000,
    `${caught[0]?.occurred_at} ${caught[0]?.sent_at}`,
  );
  check(
    "★ 排了两小时的普通消息静默补发（不一条接一条地响）",
    caught.every((p) => p.aps?.["interruption-level"] === "passive"),
    caught.map((p) => p.aps?.["interruption-level"]).join(","),
  );
  await reborn.close();
}

console.log("\n断网一小时：同一件事只补发最新状态，过时的不响");
{
  const owner = await newOwner();
  const up = upstream();
  const { relay: r } = makeRelay(owner, up);
  up.down = true;
  clockOffset = -3600_000;
  const send = async (body) => {
    clockOffset += 1000;
    return push(r, "POST", `/${RELAY_KEY}`, { body });
  };
  for (let i = 0; i < 5; i += 1) {
    await send({ title: `db-0${i} 磁盘满了`, body: "剩余 3%", id: `db-0${i}`, status: "firing", level: "critical", repeat: "5" });
    await send({ title: `db-0${i} 磁盘恢复`, body: "剩余 40%", id: `db-0${i}`, status: "resolved" });
  }
  await send({ title: "web-01 掉线", body: "连不上", id: "web-01", status: "firing", level: "critical", repeat: "5" });
  check("没满也只留同一 id 的最新一版：5 条恢复 + 1 条还在触发的", r.queue.length === 6, String(r.queue.length));
  check("被取代的不另起汇总", !r.queue.some((e) => e.summary) && r.stats().superseded === 5, JSON.stringify(r.stats()));
  up.down = false;
  clockOffset = 0;
  const before = received(owner).length;
  const callsBefore = up.calls.length;
  await r.flush({ force: true });
  const caught = received(owner).slice(before);
  const bodies = up.calls.slice(callsBefore).map((c) => c.body);
  check("★ 补发 6 条，一小时前就恢复了的「触发中」一条都没发", caught.length === 6 && caught.filter((p) => p.status === "firing").length === 1, caught.map((p) => p.status).join(","));
  check(
    "★ 恢复静默送达、不带重复提醒",
    caught.filter((p) => p.status === "resolved").every((p) => p.aps?.["interruption-level"] === "passive") &&
      bodies.filter((b) => b.status === "resolved").every((b) => b.level === "passive" && !b.repeat),
    JSON.stringify(bodies.map((b) => [b.status, b.level, b.repeat])),
  );
  const still = bodies.find((b) => b.status === "firing");
  check(
    "★ 还在触发中的那条照原样：紧急、带重复提醒",
    still?.level === "critical" && still?.repeat === "5" && caught.find((p) => p.status === "firing")?.aps?.["interruption-level"] === "time-sensitive",
    JSON.stringify(still),
  );
  await r.close();
}

console.log("\n同一个通道一条一条交出去");
{
  const owner = await newOwner();
  const up = upstream();
  const direct = up.fetch;
  let stall = true;
  // 第一条：连上了、等了一会儿回应超时（官方服务可能没收到）；之后一切正常
  up.fetch = async (url, init) => {
    if (stall) {
      stall = false;
      await new Promise((resolve) => setTimeout(resolve, 50));
      throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    }
    return direct(url, init);
  };
  const { relay: r } = makeRelay(owner, up);
  const before = received(owner).length;
  const [firing, resolved] = await Promise.all([
    push(r, "POST", `/${RELAY_KEY}`, { body: { title: "主库挂了", body: "x", id: "db-01", status: "firing", level: "timeSensitive" } }),
    new Promise((resolve) => setTimeout(resolve, 5)).then(() =>
      push(r, "POST", `/${RELAY_KEY}`, { body: { title: "主库恢复", body: "y", id: "db-01", status: "resolved" } }),
    ),
  ]);
  check(
    "先发的超时排进队列，后发的等它有了结果、排在它后面（不抢先直发）",
    firing.json?.data?.queued === true && resolved.json?.data?.queued === true && up.calls.length === 0,
    `${firing.text} ${resolved.text} ${up.calls.length}`,
  );
  await r.flush({ force: true });
  const caught = received(owner).slice(before);
  check("★ 手机停在「已恢复」：过时的「触发中」没有在它之后补发", caught.length === 1 && caught[0]?.status === "resolved", caught.map((p) => p.status).join(","));
  await r.close();

  // 等回应超时不换备用地址：主地址可能已经推出去了，再从备用地址推一遍就是两条
  const up2 = upstream();
  const relayed = up2.fetch;
  let primary = 0;
  up2.fetch = async (url, init) => {
    if (new URL(url).host === "relay-primary.invalid") {
      primary += 1;
      throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    }
    return relayed(url, init);
  };
  const { relay: t } = makeRelay(owner, up2, { server: "https://relay-primary.invalid", backup_server: "https://nfo.im" });
  const res = await push(t, "GET", `/${RELAY_KEY}/hi`);
  check("★ 主地址等回应超时：不换备用地址，排队稍后重发", res.json?.data?.queued === true && primary === 1 && up2.calls.length === 0, `${res.text} ${primary} ${up2.calls.length}`);
  await t.close();
}

console.log("\n队列满了：同一件事留最新的，其余并成「中继补发了 N 条」");
{
  const owner = await newOwner();
  const up = upstream();
  const { relay: r } = makeRelay(owner, up, { queue: { max_messages: 10 } });
  up.down = true;
  clockOffset = -3600_000;
  const send = async (body) => {
    clockOffset += 1000;
    return push(r, "POST", `/${RELAY_KEY}`, { body });
  };
  for (let i = 1; i <= 6; i += 1) await send({ title: `消息 ${i}`, body: "x" });
  await send({ title: "磁盘满了", body: "剩余 3%", id: "disk", status: "firing", level: "timeSensitive" });
  for (let i = 7; i <= 9; i += 1) await send({ title: `消息 ${i}`, body: "x" });
  await send({ title: "磁盘恢复", body: "剩余 40%", id: "disk", status: "resolved" });
  await send({ title: "消息 10", body: "x" });
  const last = await send({ title: "消息 11", body: "x" });
  check("满了照收：回 200 排队", last.status === 200 && last.json?.data?.queued === true);
  check("队列压在上限之内", r.queue.length === 10, String(r.queue.length));
  check("并出了一条汇总（汇总也加密存着）", r.queue.filter((e) => e.summary).length === 1 && Boolean(r.queue.find((e) => e.summary)?.summary?.ciphertext));

  up.down = false;
  clockOffset = 0;
  const before = received(owner).length;
  await r.flush({ force: true });
  const caught = received(owner).slice(before).map((p) => ({ p, c: decrypt(p) }));
  const titles = caught.map(({ c }) => c.title);
  check("补发 10 条", caught.length === 10, titles.join(","));
  check("★ 汇总排最前：「中继补发了 3 条」", titles[0] === "中继补发了 3 条", titles[0]);
  check("汇总正文列出并掉的是哪几条", /消息 1\n/.test(caught[0].c.body + "\n") && /消息 3/.test(caught[0].c.body) && !/消息 4/.test(caught[0].c.body), caught[0].c.body);
  check("被「磁盘恢复」取代的「磁盘满了」排着时就去掉了，不占名额、不算进汇总", !/取代/.test(caught[0].c.body) && r.stats().superseded === 1);
  check("汇总按并进去的里面最响的一档（这里是普通）", caught[0].p.aps?.["interruption-level"] === "active");
  check("★ 恢复（resolved）一定发出去了", caught.some(({ p, c }) => c.title === "磁盘恢复" && p.status === "resolved"));
  check("被它取代的「磁盘满了」不再单独发", !titles.includes("磁盘满了"));
  check("其余按先后", titles.slice(1).join(",") === "消息 4,消息 5,消息 6,消息 7,消息 8,消息 9,磁盘恢复,消息 10,消息 11", titles.slice(1).join(","));
  check("排了一小时的补发静默送达，只有汇总那一条响", caught.slice(1).every(({ p }) => p.aps?.["interruption-level"] === "passive"));
  await r.close();
}

console.log("\n合并规则（纯函数）");
{
  const at = 1_000_000;
  const e = (seq, payload, offset = 0) => ({ seq, channel: "k", at: at + seq * 1000 + offset, payload });
  const folds = [];
  const fold = (channel, existing, folded, superseded) => {
    folds.push({ channel, existing: Boolean(existing), folded: folded.map((x) => x.seq), superseded });
    return { seq: 99, channel, at, summary: { ciphertext: "x", iv: "y" } };
  };
  const list = [
    e(1, { status: "resolved", id: "a" }),
    e(2, { id: "b", status: "firing" }),
    e(3, { title: "plain" }),
    e(4, { delete: "1", id: "c" }),
    e(5, { title: "plain2" }),
  ];
  const out = compact(list, { cap: 4, maxAgeMs: 3600_000, now: at + 10_000 }, fold);
  check("先并没有 id 的普通消息、再并带 id 的，恢复和撤回最后", JSON.stringify(folds[0]?.folded) === "[3,5]", JSON.stringify(folds));
  check("压完不超上限（汇总占一个）", out.entries.length === 4);
  folds.length = 0;
  const aged = compact([e(1, { title: "old" }, -7200_000), e(2, { title: "new" })], { cap: 10, maxAgeMs: 3600_000, now: at + 10_000 }, fold);
  check("排太久的并进汇总", JSON.stringify(folds[0]?.folded) === "[1]" && aged.entries.length === 2);
  folds.length = 0;
  const same = compact([e(1, { id: "a", status: "firing" }), e(2, { id: "a", status: "resolved" }), e(3, { title: "t" })], { cap: 10, maxAgeMs: 3600_000, now: at + 10_000 }, fold);
  check(
    "★ 没满也只留同一 id 的最新一版（firing 让位给 resolved），不为它另起汇总",
    same.superseded === 1 && folds.length === 0 && same.entries.length === 2 && same.entries.some((x) => x.payload?.status === "resolved") && !same.entries.some((x) => x.payload?.status === "firing"),
    JSON.stringify(same),
  );
  folds.length = 0;
  const crowded = compact([e(1, { id: "a", status: "firing" }), e(2, { id: "a", status: "resolved" }), e(3, { title: "t" }), e(4, { title: "u" })], { cap: 2, maxAgeMs: 3600_000, now: at + 10_000 }, fold);
  check("满了要并的时候，汇总里顺带说明有几条被取代", folds[0]?.superseded === 1 && JSON.stringify(folds[0]?.folded) === "[3,4]" && crowded.entries.length === 2, JSON.stringify(folds));
  folds.length = 0;
  const closers = compact(
    [e(1, { id: "a", status: "resolved" }, -7200_000), e(2, { id: "b", delete: "1" }, -7200_000), e(3, { title: "old" }, -7200_000)],
    { cap: 10, maxAgeMs: 3600_000, now: at + 10_000 },
    fold,
  );
  check(
    "★ 排太久的恢复、撤回不并进汇总（照发，手机上的「进行中」才了结得了）",
    JSON.stringify(folds[0]?.folded) === "[3]" && closers.entries.filter((x) => !x.summary).map((x) => x.seq).join(",") === "1,2",
    JSON.stringify(folds),
  );
  const untouched = compact([e(1, { title: "t" })], { cap: 10, maxAgeMs: 3600_000, now: at + 10_000 }, () => null);
  check("没超上限不动", untouched.changed === false && untouched.entries.length === 1);
}

console.log("\n补发时排久了的改小声（纯函数）");
{
  const T = 10_000_000;
  const entry = (payload, ago) => ({ seq: 1, channel: "k", at: T - ago, payload });
  const loud = { ciphertext: "x", iv: "y", level: "critical", repeat: "5", call: "1" };
  const fresh = replayPayload(entry(loud, 60_000), T);
  check("排了不到 5 分钟的原样发", fresh.level === "critical" && fresh.repeat === "5" && fresh.call === "1");
  check("普通消息排了一小时：静默", replayPayload(entry({ ciphertext: "x" }, 3600_000), T).level === "passive");
  const resolved = replayPayload(entry({ ...loud, id: "r1", status: "resolved" }, 3600_000), T);
  check("★ 恢复排了一小时：静默、不重复、不按来电响", resolved.level === "passive" && !resolved.repeat && !resolved.call);
  const firing = replayPayload(entry({ ...loud, id: "r1", status: "firing" }, 3600_000), T);
  check("★ 还在触发中的告警照原样（紧急、重复提醒、来电）", firing.level === "critical" && firing.repeat === "5" && firing.call === "1");
  const urgent = replayPayload(entry({ ...loud, level: "timeSensitive" }, 3600_000), T);
  check("时效性的排了一小时：响一次，不重复、不按来电响", urgent.level === "timeSensitive" && !urgent.repeat && !urgent.call);
  check("撤回原样", replayPayload(entry({ id: "r1", delete: "1" }, 3600_000), T).delete === "1");
  check("带 ttl、排队期间过期的不发", replayPayload(entry({ ciphertext: "x", ttl: "600" }, 3600_000), T) === null);
  check("带 ttl、还没过期的减去排掉的时间", replayPayload(entry({ ciphertext: "x", ttl: "600" }, 120_000), T)?.ttl === "480");
  check("ttl=0（不存进历史）不当成有效期", replayPayload(entry({ ciphertext: "x", ttl: "0" }, 3600_000), T)?.ttl === "0");
  const ancient = replayPayload(entry({ id: "r1", status: "resolved", ciphertext: "x", occurred_at: T - 71.9 * 3600_000 }, 71.9 * 3600_000), T);
  check("原始时间快到 72 小时（官方服务不认了）就不带，恢复照发", ancient?.occurred_at === undefined && ancient?.status === "resolved");
  const queued = entry({ ...loud }, 3600_000);
  replayPayload(queued, T);
  check("排着的那份不改", queued.payload.level === "critical" && queued.payload.repeat === "5");
}

console.log("\n官方服务明确不收的：不排队，原因回给发送方");
{
  const owner = await newOwner();
  const up = upstream();
  const { relay: r } = makeRelay(owner, up);
  const huge = await push(r, "POST", `/${RELAY_KEY}`, { body: { title: "太长", body: "x", url: `https://example.com/${"a".repeat(5000)}` } });
  check("截不动的超长链接：官方服务回 413，原样回给发送方", huge.status === 413 && huge.json?.message?.includes("官方服务没收"), huge.text);
  check("没有进队列", r.queue.length === 0);
  const long = await push(r, "POST", `/${RELAY_KEY}`, { body: { title: "长日志", body: "错".repeat(3000) } });
  check("正文太长：加密前截短，照常送到", long.status === 200 && long.json?.data?.warnings?.some((w) => w.includes("截短")), long.text);
  check("截短的末尾有标记", decrypt(received(owner).at(-1)).body.endsWith("…（已截断）"));
}

console.log("\n备用地址、去重、occurred_at");
{
  const owner = await newOwner();
  const up = upstream();
  up.refuseHost = "relay-primary.invalid";
  const { relay: r } = makeRelay(owner, up, { server: "https://relay-primary.invalid", backup_server: "https://nfo.im" });
  const res = await push(r, "GET", `/${RELAY_KEY}/hi`);
  check("主地址连不上，换备用地址送到", res.status === 200 && res.json?.data?.relayed === true && up.calls.map((c) => c.host).join(",") === "relay-primary.invalid,nfo.im", up.calls.map((c) => c.host).join(","));

  // 连接半路断了（请求可能已经到了主地址）：不换备用地址再推一遍，排队稍后重发
  const upCut = upstream();
  const cutRelayed = upCut.fetch;
  upCut.fetch = async (url, init) => {
    if (new URL(url).host === "relay-primary.invalid") {
      upCut.calls.push({ host: "relay-primary.invalid" });
      throw new TypeError("fetch failed", { cause: Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" }) });
    }
    return cutRelayed(url, init);
  };
  const { relay: cut } = makeRelay(owner, upCut, { server: "https://relay-primary.invalid", backup_server: "https://nfo.im" });
  const cutRes = await push(cut, "GET", `/${RELAY_KEY}/hi`);
  check("★ 主地址连上以后才断：不换备用地址（免得推两条），排队稍后重发", cutRes.json?.data?.queued === true && upCut.calls.map((c) => c.host).join(",") === "relay-primary.invalid", `${cutRes.text} ${upCut.calls.map((c) => c.host).join(",")}`);
  await cut.close();
  // TLS 握手时就被掐断（线路上的拦截）：请求没发出去，换
  const upTls = upstream();
  const tlsRelayed = upTls.fetch;
  upTls.fetch = async (url, init) => {
    if (new URL(url).host === "relay-primary.invalid") {
      upTls.calls.push({ host: "relay-primary.invalid" });
      throw new TypeError("fetch failed", { cause: Object.assign(new Error("Client network socket disconnected before secure TLS connection was established"), { code: "ECONNRESET" }) });
    }
    return tlsRelayed(url, init);
  };
  const { relay: tls } = makeRelay(owner, upTls, { server: "https://relay-primary.invalid", backup_server: "https://nfo.im" });
  const tlsRes = await push(tls, "GET", `/${RELAY_KEY}/hi`);
  check("★ TLS 握手时就被掐断：换备用地址送到", tlsRes.json?.data?.relayed === true && upTls.calls.map((c) => c.host).join(",") === "relay-primary.invalid,nfo.im", `${tlsRes.text} ${upTls.calls.map((c) => c.host).join(",")}`);
  await tls.close();

  const up2 = upstream();
  const { relay: d } = makeRelay(owner, up2, {}, { dedupe_seconds: 60 });
  await push(d, "GET", `/${RELAY_KEY}/同一条`);
  const dup = await push(d, "GET", `/${RELAY_KEY}/同一条`);
  check("dedupe_seconds 之内一模一样的只发一次", dup.json?.data?.suppressed === "duplicate" && up2.calls.length === 1);

  const up3 = upstream();
  const { relay: o } = makeRelay(owner, up3);
  const hourAgo = Date.now() - 3600_000;
  await push(o, "POST", `/${RELAY_KEY}`, { body: { title: "自己排过队的", body: "x", occurred_at: new Date(hourAgo).toISOString() } });
  check("发送方给的原始时间（72 小时内）照用", Math.abs(up3.calls[0]?.body?.occurred_at - hourAgo) < 1000, String(up3.calls[0]?.body?.occurred_at));
  const tooOld = await push(o, "POST", `/${RELAY_KEY}`, { body: { title: "太早", body: "x", occurred_at: String(Math.floor((Date.now() - 100 * 3600_000) / 1000)) } });
  check("超过 72 小时的不认，说明原因、当场送到就不带", tooOld.json?.data?.warnings?.some((w) => w.includes("occurred_at")) && up3.calls[1]?.body?.occurred_at === undefined, tooOld.text);
}

console.log("\n心跳");
{
  const beats = [];
  const fake = async (url, init) => {
    beats.push({ url: String(url), method: init.method, body: init.body });
    if (String(url).startsWith("https://relay-down.invalid")) throw new TypeError("fetch failed");
    return new Response("ok");
  };
  const config = parseConfig({
    server: "https://relay-down.invalid",
    heartbeat: "https://nfo.im/hb/abcdefgh",
    data_dir: mkdtempSync(join(DATA_ROOT, "d-")),
    channels: [{ key: RELAY_KEY, token: `st_${"a".repeat(43)}`, e2e_key: KEY_TEXT }],
  });
  const hb = createRelay(config, { fetch: fake, now, paceMs: 0 });
  await hb.heartbeat();
  check("正常时 GET 心跳地址", beats[0]?.method === "GET" && beats[0]?.url === "https://nfo.im/hb/abcdefgh");
  clockOffset = -20 * 60_000;
  await hb.handle(new Request(`http://relay.local/${RELAY_KEY}/hi`));
  clockOffset = 0;
  beats.length = 0;
  await hb.heartbeat();
  check("排着的超过 15 分钟没发出去：POST /fail 说明", beats[0]?.method === "POST" && beats[0]?.url.endsWith("/fail") && /排着 1 条/.test(beats[0]?.body), JSON.stringify(beats[0]));
  check("★ 失败说明里没有消息内容", !/hi/.test(beats[0]?.body ?? ""));
  await hb.close();

  // 中继按配置里的 language 写这句（意大利文、土耳其文、韩文也有）；出错的原因不夹中文
  for (const [language, pattern] of [["it", /^Il relay ha 1 messaggio in coda/], ["tr", /^Rölede henüz gönderilmemiş 1 mesaj/], ["ko", /^릴레이에 아직 보내지 못한 메시지 1개/]]) {
    const local = createRelay(parseConfig({
      server: "https://relay-down.invalid",
      heartbeat: "https://nfo.im/hb/abcdefgh",
      language,
      data_dir: mkdtempSync(join(DATA_ROOT, "d-")),
      channels: [{ key: RELAY_KEY, token: `st_${"a".repeat(43)}`, e2e_key: KEY_TEXT }],
    }), { fetch: fake, now, paceMs: 0 });
    clockOffset = -20 * 60_000;
    await local.handle(new Request(`http://relay.local/${RELAY_KEY}/hi`));
    clockOffset = 0;
    beats.length = 0;
    await local.heartbeat();
    const said = beats[0]?.body ?? "";
    check(`★ language=${language}：心跳报失败的说明用这种语言，原因也不夹中文`, beats[0]?.url.endsWith("/fail") && pattern.test(said) && !/[一-鿿]/.test(said), said);
    await local.close();
  }
}

console.log("\nNode 18：没有全局 crypto 也能跑");
{
  // Node 18 默认没有 globalThis.crypto（19 起才有）。在子进程里删掉它再加载打包好的文件，
  // 走一遍用到 crypto.subtle 的几种 webhook（Alertmanager 的分组、Grafana 的 id）
  const script = `
delete globalThis.crypto;
const before = typeof globalThis.crypto;
const m = await import(process.env.RELAY_BUNDLE);
const config = m.parseConfig({
  server: "https://nfo.im",
  data_dir: process.env.RELAY_DATA,
  channels: [{ key: "nas-relay-01", token: "st_" + "a".repeat(43), e2e_key: process.env.RELAY_E2E }],
});
const sent = [];
const fake = async (url, init) => {
  sent.push(JSON.parse(init.body));
  return new Response(JSON.stringify({ code: 200, message: "success", data: {} }), { status: 200, headers: { "content-type": "application/json" } });
};
const relay = m.createRelay(config, { fetch: fake, paceMs: 0 });
const post = async (path, body) => (await relay.handle(new Request("http://relay.local" + path, {
  method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
}))).status;
const alert = { status: "firing", labels: { alertname: "DiskFull", instance: "db-01" }, annotations: { summary: "磁盘满了" },
  startsAt: new Date().toISOString(), endsAt: "0001-01-01T00:00:00Z", fingerprint: "00000000000000a0" };
const am = await post("/hook/nas-relay-01/alertmanager", { receiver: "pigeon", status: "firing", groupKey: "{}:{alertname=\\"DiskFull\\"}",
  groupLabels: { alertname: "DiskFull" }, commonLabels: { alertname: "DiskFull" }, alerts: [alert] });
const grafana = await post("/hook/nas-relay-01/grafana", { status: "firing", commonLabels: { alertname: "HighCPU" }, alerts: [{ status: "firing", labels: { alertname: "HighCPU" } }] });
await relay.close();
console.log(JSON.stringify({ before, after: typeof globalThis.crypto?.subtle?.digest, am, grafana, sent: sent.length }));
`;
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    encoding: "utf8",
    env: { ...process.env, RELAY_BUNDLE: pathToFileURL(RELAY_PATH).href, RELAY_DATA: mkdtempSync(join(DATA_ROOT, "n18-")), RELAY_E2E: KEY_TEXT },
  });
  let result = {};
  try {
    result = JSON.parse(child.stdout.trim().split("\n").at(-1));
  } catch {
    // 子进程出错：下面的检查会失败，带上 stderr
  }
  check("子进程里一开始确实没有全局 crypto", result.before === "undefined", child.stderr || child.stdout);
  check("★ 加载中继后补上了", result.after === "function", child.stderr || child.stdout);
  check("★ Alertmanager、Grafana 的 webhook 照常转发", result.am === 200 && result.grafana === 200 && result.sent === 2, child.stderr || child.stdout);
}

// ── 配置 ────────────────────────────────────────────────────────────

console.log("\n配置检查");
{
  const base = { server: "https://nfo.im", channels: [{ key: RELAY_KEY, token: `st_${"a".repeat(43)}`, e2e_key: KEY_TEXT }] };
  const refuses = (label, raw, pattern) => {
    let message = "";
    try {
      parseConfig(raw);
    } catch (err) {
      message = err instanceof ConfigError ? err.message : `不是 ConfigError：${err}`;
    }
    check(label, pattern.test(message), message);
  };
  const ok = parseConfig(base, "/srv/relay");
  check("最小配置：默认 8080、200 条、24 小时", ok.listen.port === 8080 && ok.maxMessages === 200 && ok.maxAgeMs === 24 * 3600_000 && ok.dataDir === "/srv/relay/pigeon-relay-data");
  refuses("令牌写错", { ...base, channels: [{ ...base.channels[0], token: "abc" }] }, /token/);
  refuses("密钥长度不对", { ...base, channels: [{ ...base.channels[0], e2e_key: "short" }] }, /e2e_key/);
  refuses("key 占了中继自己的接口", { ...base, channels: [{ ...base.channels[0], key: "healthz" }] }, /不能叫/);
  refuses("两个通道同一个 key", { ...base, channels: [base.channels[0], base.channels[0]] }, /同一个 key/);
  refuses("官方服务不是 https", { ...base, server: "http://nfo.im" }, /https/);
  refuses("队列上限超范围", { ...base, queue: { max_hours: 100 } }, /max_hours/);
  refuses("语言不认识", { ...base, language: "fr" }, /language/);
  check("★ App 的七种界面语言都认（意大利文、土耳其文、韩文是后加的）",
    ["zh-Hans", "zh-Hant", "en", "ja", "it", "tr", "ko"].every((language) => parseConfig({ ...base, language }).language === language));
  check("本机测试可以用 http", parseConfig({ ...base, server: "http://127.0.0.1:8787" }).server === "http://127.0.0.1:8787");
  // App（ios/Pigeon/Core/RelayConfig.swift）生成的就是这个样子：多出来的 key_version 不碍事，22 个字符的随机 key 认得
  const fromApp = parseConfig(JSON.parse(`{
  "listen": 8080,
  "server": "https://nfo.im",
  "language": "zh-Hant",
  "queue": { "max_messages": 200, "max_hours": 24 },
  "heartbeat": "https://nfo.im/hb/abcdefgh",
  "channels": [
    {
      "name": "家里 \\"NAS\\"\\n备份",
      "key": "abcDEF123_-xyzABCdef12",
      "token": "st_${"a".repeat(43)}",
      "e2e_key": "${KEY_TEXT}",
      "key_version": 2
    }
  ]
}`));
  check(
    "★ App 生成的配置原样能用（带心跳地址）",
    fromApp.channels[0].key === "abcDEF123_-xyzABCdef12" && fromApp.language === "zh-Hant" && fromApp.channels[0].name.startsWith('家里 "NAS"') && fromApp.heartbeat === "https://nfo.im/hb/abcdefgh",
  );
  check("listen 写「地址:端口」", JSON.stringify(parseConfig({ ...base, listen: "127.0.0.1:9000" }).listen) === '{"host":"127.0.0.1","port":9000}');
  // 官方服务的备用入口（src/entrances.ts）：server 是官方主地址、没写 backup_server 时自动用打包进来的那个
  const entrances = readFileSync(new URL("../src/entrances.ts", import.meta.url), "utf8");
  const builtInBackup = /OFFICIAL_BACKUP_ORIGIN: string = "([^"]*)"/.exec(entrances)?.[1];
  const official = parseConfig(base);
  check(
    builtInBackup ? "★ 官方主地址：自动带上内置的备用入口" : "★ 官方备用入口还没开通：只有主地址，什么都不变",
    builtInBackup === undefined ? false : JSON.stringify(official.servers) === JSON.stringify(builtInBackup ? ["https://nfo.im", builtInBackup] : ["https://nfo.im"]),
    `${builtInBackup} ${JSON.stringify(official.servers)}`,
  );
  check("自建的地址不带官方的备用入口", JSON.stringify(parseConfig({ ...base, server: "https://push.example" }).servers) === '["https://push.example"]');
  check("写了 backup_server 的照写的用", JSON.stringify(parseConfig({ ...base, backup_server: "https://b.example/" }).servers) === '["https://nfo.im","https://b.example"]');
  check("backup_server: false：不要备用地址", parseConfig({ ...base, backup_server: false }).servers.length === 1);
  refuses("备用地址不是 https", { ...base, backup_server: "http://b.example" }, /backup_server.*https/);

  // 命令行
  const dir = mkdtempSync(join(DATA_ROOT, "cli-"));
  const file = join(dir, "relay.json");
  writeFileSync(file, JSON.stringify(base), { mode: 0o600 });
  const check1 = spawnSync(process.execPath, [RELAY_PATH, "--config", file, "--check"], { encoding: "utf8" });
  check("--check：配置没问题，退出码 0", check1.status === 0 && /配置没问题/.test(check1.stdout), check1.stderr || check1.stdout);
  check("★ 打印出来的不含完整令牌和密钥", !check1.stdout.includes("a".repeat(43)) && !check1.stdout.includes(KEY_TEXT));
  writeFileSync(join(dir, "bad.json"), '{"server": "https://nfo.im", "channels": [{"key": "x", "token": "st_SECRET' + "b".repeat(40) + '"');
  const check2 = spawnSync(process.execPath, [RELAY_PATH, "--config", join(dir, "bad.json"), "--check"], { encoding: "utf8" });
  check("写坏的 JSON：退出码 2，不把文件内容打出来", check2.status === 2 && !check2.stderr.includes("SECRET"), check2.stderr);
}

// ── HTTP 外壳 ───────────────────────────────────────────────────────

console.log("\nHTTP");
{
  const owner = await newOwner();
  const up = upstream();
  const { relay: r } = makeRelay(owner, up);
  const server = serve(r, { port: 0, host: "127.0.0.1" }, () => {});
  await new Promise((resolve) => server.once("listening", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const res = await realFetch(`${base}/${RELAY_KEY}/${encodeURIComponent("从网络来的")}`);
  const json = await res.json();
  check("真的 HTTP 请求经中继送到", res.status === 200 && json.data?.relayed === true && decrypt(received(owner).at(-1)).body === "从网络来的", JSON.stringify(json));
  const status = await realFetch(`${base}/`);
  check("根路径是状态页", status.status === 200 && /自建加密中继/.test(await status.text()));
  const big = await realFetch(`${base}/${RELAY_KEY}`, { method: "POST", body: "x".repeat(1024 * 1024 + 10) }).catch((err) => ({ status: `error ${err.message}` }));
  check("超过 1 MB：413", big.status === 413, String(big.status));
  await new Promise((resolve) => server.close(resolve));
  await r.close();
}

// ── 官方备用入口开通以后（把 src/entrances.ts 的常量换成测试域名，另打一份服务端）──────────

console.log("\n备用入口开通以后：从备用入口进来，写出去的地址仍是主域名");
{
  const { build } = await import("esbuild");
  const source = readFileSync(new URL("../src/entrances.ts", import.meta.url), "utf8");
  const mocked = source.replace(/export const OFFICIAL_BACKUP_ORIGIN: string = "[^"]*";/, 'export const OFFICIAL_BACKUP_ORIGIN: string = "https://backup.example";');
  check("测试用的备用入口换进去了", mocked.includes('OFFICIAL_BACKUP_ORIGIN: string = "https://backup.example"'));
  const outfile = join(OUT, "server-with-backup.mjs");
  await build({
    entryPoints: [fileURLToPath(new URL("../src/index.ts", import.meta.url))],
    bundle: true,
    format: "esm",
    outfile,
    logLevel: "error",
    plugins: [{
      name: "test-backup-entrance",
      setup(b) {
        b.onLoad({ filter: /[\\/]src[\\/]entrances\.ts$/ }, () => ({ contents: mocked, loader: "ts" }));
      },
    }],
  });
  const { default: backupWorker } = await import(`${pathToFileURL(outfile).href}?t=${Date.now()}`);
  const benv = { ...env, PIGEON_KV: memoryKV() };
  const at = async (host, method, path, { body, secret } = {}) => {
    const headers = {};
    if (body) headers["content-type"] = "application/json";
    if (secret) headers.authorization = `Bearer ${secret}`;
    const res = await backupWorker.fetch(new Request(`https://${host}${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined }), benv, {});
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {}
    return { status: res.status, json, text };
  };
  const made = await at("backup.example", "POST", "/account", { body: { device_token: "f".repeat(64), environment: "sandbox", device_name: "测试机" } });
  const account = made.json?.data;
  check("经备用入口注册账号", made.status === 200 && Boolean(account?.secret), made.text.slice(0, 200));
  if (account?.secret) {
    const channelId = account.channels[0].id;
    const token = await at("backup.example", "POST", `/account/${account.account_id}/channels/${channelId}/tokens`, { secret: account.secret, body: { name: "脚本" } });
    check(
      "★ 经备用入口新建发送令牌：push_url、page_url 写主域名（明文只给这一次，会抄进工具里一直用）",
      Boolean(token.json?.data?.push_url?.startsWith("https://nfo.im/")) && Boolean(token.json?.data?.page_url?.startsWith("https://nfo.im/s/")),
      JSON.stringify(token.json?.data ?? token.text).slice(0, 300),
    );
    const watch = await at("backup.example", "POST", `/account/${account.account_id}/watches`, { secret: account.secret, body: { kind: "heartbeat", channelId, intervalMinutes: 60, name: "备份" } });
    const watchId = watch.json?.data?.watch?.id;
    check("★ 经备用入口建心跳：报到地址写主域名（会抄进 crontab、中继配置）", Boolean(watch.json?.data?.watch?.ping_url?.startsWith("https://nfo.im/hb/")), watch.text.slice(0, 300));
    const listed = await at("backup.example", "GET", `/account/${account.account_id}/watches`, { secret: account.secret });
    check("经备用入口列监控：报到地址也写主域名", Boolean(listed.json?.data?.watches?.[0]?.ping_url?.startsWith("https://nfo.im/hb/")), listed.text.slice(0, 300));
    const edited = await at("backup.example", "PATCH", `/account/${account.account_id}/watches/${watchId}`, { secret: account.secret, body: { name: "每晚备份" } });
    check("经备用入口改监控：回来的报到地址也写主域名", Boolean(edited.json?.data?.watch?.ping_url?.startsWith("https://nfo.im/hb/")), edited.text.slice(0, 300));
    const viaMain = await at("nfo.im", "GET", `/account/${account.account_id}/watches`, { secret: account.secret });
    check("从主域名进来照旧", Boolean(viaMain.json?.data?.watches?.[0]?.ping_url?.startsWith("https://nfo.im/hb/")));
  }
  const robots = await at("backup.example", "GET", "/robots.txt");
  check("★ 备用入口上的 robots.txt 整个不让抓（不让搜索引擎收进一份重复的站）", /Disallow: \/\s*$/.test(robots.text) && !robots.text.includes("Allow: /docs"), robots.text);
  check("主域名的 robots.txt 照旧", (await at("nfo.im", "GET", "/robots.txt")).text.includes("Allow: /docs"));
  const docs = await at("backup.example", "GET", "/docs?lang=zh");
  check(
    "★ 备用入口上的页面 canonical 指回主域名",
    docs.text.includes('<link rel="canonical" href="https://nfo.im/docs?lang=zh">') && !docs.text.includes('canonical" href="https://backup.example'),
    (/<link rel="canonical"[^>]*>/.exec(docs.text) ?? [docs.text.slice(0, 120)])[0],
  );
  const sitemap = await at("backup.example", "GET", "/sitemap.xml");
  check("sitemap 列的是主域名", sitemap.text.includes("<loc>https://nfo.im/docs</loc>") && !sitemap.text.includes("backup.example"));
}

// ── 打包 ────────────────────────────────────────────────────────────

console.log("\n打包");
{
  const again = await buildRelay();
  check("★ 可复现：再打一遍逐字节一样", again.sha256 === built.sha256);
  check("校验和文件对得上", readFileSync(join(OUT, "pigeon-relay.mjs.sha256"), "utf8") === `${built.sha256}  pigeon-relay.mjs\n`);
  check("一个文件、能读：不压缩，不到 200 KB", built.bytes < 200 * 1024 && built.code.includes("function createRelay"), String(built.bytes));
  check("只用 Node 自带的模块", ![...built.code.matchAll(/from\s+"([^"]+)"/g)].some(([, m]) => !m.startsWith("node:")), [...built.code.matchAll(/from\s+"([^"]+)"/g)].map(([, m]) => m).join(","));
  const generated = new URL("../src/generated/relay.ts", import.meta.url);
  if (existsSync(generated)) {
    const text = readFileSync(generated, "utf8");
    check("官方服务下发的（src/generated/relay.ts）就是这一份（不一致就跑 npm run embed）", text.includes(`RELAY_SHA256 = "${built.sha256}"`));
  } else {
    check("src/generated/relay.ts 已生成（npm run embed）", false);
  }
}

globalThis.fetch = realFetch;
console.log(failures ? `\n${failures} 项失败` : "\n全部通过");
process.exit(failures ? 1 : 0);
