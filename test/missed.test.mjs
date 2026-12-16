/**
 * 离线补收（src/missed.ts、src/routes/missed.ts）：内存 KV + 假 APNs，从推送一路走到 App 取回、报收到。
 *
 * 这一层出错同样是静默的：存了不该存的（群里的、关了归档的）是隐私问题；该存的没存、撤回没盖住原文，
 * 手机上不会有任何报错，只是历史里少一条、多一条。所以逐项钉死。
 */
import { createHash, generateKeyPairSync } from "node:crypto";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { deliver, deliveryCost, runReminders } from "../.test-build/missed/push.mjs";
import {
  forgetReceived,
  listMissed,
  MAX_MISSED_PER_DEVICE,
  messageRef,
  MISSED_CLEAR_DELAY_MS,
  MISSED_STALE_WINDOW_MS,
  missedTtl,
  MISSED_TTL_SECONDS,
  parseReceipts,
  storeMissed,
} from "../.test-build/missed/missed.mjs";
import { handleMissed, handleReceived } from "../.test-build/missed/routes/missed.mjs";

// 移除设备的接口在 routes/account.ts：npm 脚本只打了上面三个入口，这里自己再打一份
await build({
  entryPoints: [fileURLToPath(new URL("../src/routes/account.ts", import.meta.url))],
  bundle: true,
  format: "esm",
  outfile: fileURLToPath(new URL("../.test-build/missed/account-entry.mjs", import.meta.url)),
  logLevel: "error",
});
const { handleDeleteAccount, handleRemoveDevice } = await import("../.test-build/missed/account-entry.mjs");

let failures = 0;
function check(label, cond, detail = "") {
  if (cond) console.log(`  ✓ ${label}`);
  else {
    failures++;
    console.log(`  ✗ ${label}${detail ? `  → ${detail}` : ""}`);
  }
}

const { privateKey } = generateKeyPairSync("ec", {
  namedCurve: "prime256v1",
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});

/** 截下来的 APNs 请求；apnsStatus 改成别的值模拟投递失败 */
const apns = [];
let apnsStatus = 200;
globalThis.fetch = async (url, init) => {
  apns.push({ url: String(url), payload: JSON.parse(init.body) });
  return new Response(apnsStatus === 200 ? "" : JSON.stringify({ reason: "InternalServerError" }), { status: apnsStatus });
};

function memoryKV() {
  const store = new Map();
  const ttl = new Map();
  const meta = new Map();
  /** 设上之后，下一次 put 抛 KV 的 429（同一个键一秒内写了两次） */
  let throttleNextPut = false;
  return {
    store, ttl, meta,
    throttle() { throttleNextPut = true; },
    async get(key, type) {
      const raw = store.get(key);
      if (raw === undefined) return null;
      return type === "json" ? JSON.parse(raw) : raw;
    },
    async getWithMetadata(key) {
      const raw = store.get(key);
      return raw === undefined ? { value: null, metadata: null } : { value: raw, metadata: meta.get(key) ?? null };
    },
    async put(key, value, opts) {
      if (throttleNextPut && key.startsWith("miss:")) {
        throttleNextPut = false;
        throw new Error("KV PUT failed: 429 Too Many Requests");
      }
      store.set(key, value);
      if (opts?.expirationTtl) ttl.set(key, opts.expirationTtl);
      else ttl.delete(key);
      if (opts?.metadata !== undefined) meta.set(key, opts.metadata);
      else meta.delete(key);
    },
    async delete(key) {
      store.delete(key);
      meta.delete(key);
      ttl.delete(key);
    },
    async list({ prefix = "", limit = 1000, cursor } = {}) {
      const all = [...store.keys()].filter((k) => k.startsWith(prefix)).sort();
      const start = cursor ? Number(cursor) : 0;
      const page = all.slice(start, start + limit);
      const complete = start + limit >= all.length;
      return {
        keys: page.map((name) => (meta.has(name) ? { name, metadata: meta.get(name) } : { name })),
        list_complete: complete,
        cursor: complete ? "" : String(start + limit),
        cacheStatus: null,
      };
    },
  };
}

const sha = (text) => createHash("sha256").update(text).digest("hex");
const SECRET = "s3cret-for-tests";
const PHONE = "a".repeat(64);
const IPAD = "c".repeat(64);

/** 个人通道（或群）+ 账号，落在内存 KV 里。missed：手机开着离线补收 */
function makeEnv({ group = false, missed = true, ipadMissed = false } = {}) {
  const kv = memoryKV();
  const me = {
    id: "acct0001", secretHash: sha(SECRET), channelIds: ["chan0001", "chan0002"], createdAt: 0, updatedAt: 0,
    devices: [
      { token: PHONE, env: "sandbox", name: "iPhone", addedAt: 0, ...(missed ? { missed: 1 } : {}) },
      { token: IPAD, env: "sandbox", name: "iPad", addedAt: 0, ...(ipadMissed ? { missed: 1 } : {}) },
    ],
  };
  const teammate = {
    id: "acct0002", secretHash: sha("other"), channelIds: ["chan0001"], createdAt: 0, updatedAt: 0,
    devices: [{ token: "b".repeat(64), env: "sandbox", name: "同事", addedAt: 0, missed: 1 }],
  };
  const channel = {
    id: "chan0001", key: "key0000000001", name: "我的告警", ownerId: "acct0001",
    memberIds: group ? ["acct0002"] : [], createdAt: 0, count: 0,
  };
  kv.store.set("acct:acct0001", JSON.stringify(me));
  kv.store.set("acct:acct0002", JSON.stringify(teammate));
  kv.store.set("chan:chan0001", JSON.stringify(channel));
  const env = { PIGEON_KV: kv, APNS_KEY_P8: privateKey, APNS_KEY_ID: "ABC1234DEF", APNS_TEAM_ID: "TEAM567890", APNS_TOPIC: "im.nfo.pigeon" };
  const recipients = group ? [me, teammate] : [me];
  const missedKeys = () => [...kv.store.keys()].filter((k) => k.startsWith("miss:")).sort();
  const stored = (accountId = "acct0001") =>
    missedKeys().filter((k) => k.startsWith(`miss:${accountId}:`)).map((k) => ({ key: k, payload: JSON.parse(kv.store.get(k)), meta: kv.meta.get(k), ttl: kv.ttl.get(k) }));
  return { env, kv, channel, recipients, me, missedKeys, stored };
}

function request(method, path, { body, secret = SECRET } = {}) {
  const headers = { authorization: `Bearer ${secret}` };
  if (body !== undefined) headers["content-type"] = "application/json";
  return new Request(`https://nfo.im${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
}
const data = async (res) => (await res.json()).data;

console.log("\n★ 推出去之后另存一份");
{
  const { env, channel, recipients, stored, missedKeys } = makeEnv();
  const report = await deliver(env, channel, recipients, { title: "磁盘满了", body: "剩余 1%", id: "disk" });
  const rows = stored();
  check("两台设备都送到了", report.delivered === 2);
  check("★ 只替开着离线补收的那台存（iPad 没开）", rows.length === 1, JSON.stringify(missedKeys()));
  const row = rows[0] ?? { payload: { aps: { alert: {} } }, meta: {} };
  check("★ 存的就是推给它的那份 payload：标题、正文、id、通道、发出时刻都在",
    row.payload.aps.alert.title === "磁盘满了" && row.payload.aps.alert.body === "剩余 1%" && row.payload.id === "disk"
      && row.payload.channel_id === "chan0001" && typeof row.payload.sent_at === "number", JSON.stringify(row.payload));
  check("metadata 只有发出时刻和通道", row.meta.at === row.payload.sent_at && row.meta.c === "chan0001" && row.meta.d === undefined, JSON.stringify(row.meta));
  check("★ KV 自动过期：72 小时", row.ttl <= MISSED_TTL_SECONDS && row.ttl > MISSED_TTL_SECONDS - 5, String(row.ttl));
  check("键名里没有推送令牌、没有消息 id 原文", !row.key.includes(PHONE.slice(0, 12)) && !row.key.includes("disk"), row.key);

  await deliver(env, channel, recipients, { title: "磁盘满了", body: "剩余 0%", id: "disk" });
  const again = stored();
  check("★ 同一个 id 的新一版顶掉旧的：还是一条，内容是新的", again.length === 1 && again[0]?.payload.aps.alert.body === "剩余 0%");

  await deliver(env, channel, recipients, { body: "没带 id 的" });
  check("没带 id 的（服务端补 id）也存", stored().length === 2);
}

console.log("\n★ 不该存的不存");
{
  const { env, channel, recipients, stored } = makeEnv();
  await deliver(env, channel, recipients, { body: "不归档", id: "a", isArchive: "0" });
  check("★ isArchive=0 不存", stored().length === 0);
  await deliver(env, channel, recipients, { body: "ttl 0", id: "b", ttl: "0" });
  check("★ ttl ≤ 0（服务端换成不归档）不存", stored().length === 0);
  apnsStatus = 500;
  await deliver(env, channel, recipients, { body: "没送到", id: "c" });
  apnsStatus = 200;
  check("★ APNs 没收下的不存（发送方拿到的是失败，自己会重试）", stored().length === 0);

  const off = makeEnv({ missed: false });
  await deliver(off.env, off.channel, off.recipients, { body: "x", id: "d" });
  check("★ 设备没开离线补收（旧版 App、关掉了）一条都不存", off.missedKeys().length === 0);

  const group = makeEnv({ group: true });
  const report = await deliver(group.env, group.channel, group.recipients, { title: "群告警", body: "x", id: "g" });
  check("★ 群组不存：群主和成员的设备都不存", report.delivered === 3 && group.missedKeys().length === 0, JSON.stringify(group.missedKeys()));

  const shortLived = makeEnv();
  await deliver(shortLived.env, shortLived.channel, shortLived.recipients, { body: "验证码 1234", id: "otp", ttl: "600" });
  const otp = shortLived.stored()[0];
  check("★ 带 ttl 的按到期时刻过期（10 分钟），不留满 72 小时", otp && otp.ttl <= 600 && otp.ttl > 590, String(otp?.ttl));
  check("payload 里带着 expires", typeof otp?.payload.expires === "number");
  check("过期不到一分钟的不存", missedTtl(Date.now(), Date.now() + 30_000) === 0 && missedTtl(Date.now(), undefined) > 0);
}

console.log("\n★ 重复提醒的补发不再存一遍");
{
  const { env, channel, recipients, stored, kv } = makeEnv();
  await deliver(env, channel, recipients, { title: "CPU", body: "99%", id: "cpu", repeat: "5" });
  check("原消息存了", stored().length === 1);
  for (const row of stored()) kv.store.delete(row.key);
  const record = JSON.parse(kv.store.get("repeat:chan0001:cpu"));
  const round = await runReminders(env, record.nextAt);
  check("★ 补发了一次，但补收里没有再存（App 报过收到就不该再冒出来）", round.sent === 1 && stored().length === 0);
}

console.log("\n★ 撤回：存着的换成撤回记号");
{
  const { env, channel, recipients, stored } = makeEnv();
  await deliver(env, channel, recipients, { title: "口令", body: "hunter2", id: "pw" });
  const before = stored()[0];
  await deliver(env, channel, recipients, { id: "pw", delete: "1" });
  const after = stored();
  const tomb = after[0] ?? { payload: { aps: { alert: {} } }, meta: {} };
  check("还是同一把键、只有一条", after.length === 1 && tomb.key === before?.key);
  check("★ 原文没了：存的是撤回 payload（delete=1、id、通道），没有标题正文",
    tomb.payload.delete === "1" && tomb.payload.id === "pw" && tomb.payload.channel_id === "chan0001"
      && !JSON.stringify(tomb.payload).includes("hunter2") && tomb.payload.aps.alert.body === undefined, JSON.stringify(tomb.payload));
  check("metadata 标着 d=1，发出时刻是撤回的那一刻", tomb.meta.d === 1 && tomb.meta.at >= before.meta.at);

  await deliver(env, channel, recipients, { id: "never-stored", delete: "1" });
  check("没存过的撤回也留个记号（这台设备可能早就收到了原消息）", stored().length === 2);

  apnsStatus = 500;
  await deliver(env, channel, recipients, { title: "x", body: "y", id: "z" });
  await deliver(env, channel, recipients, { id: "z", delete: "1" });
  apnsStatus = 200;
  check("★ 撤回没送到也写记号：离线的手机更要靠它", stored().some((r) => r.payload.id === "z" && r.payload.delete === "1"));

  const expiring = makeEnv();
  // 到期撤回只推给认得它的设备（新版 App 登记时报了 expiry）
  const newApp = expiring.recipients.map((a) => ({ ...a, devices: a.devices.map((d) => ({ ...d, supports: ["expiry"] })) }));
  const expired = await deliver(expiring.env, expiring.channel, newApp, { id: "otp", delete: "1", reason: "expired" }, { expiry: true });
  check("到期撤回不写记号（存着的那份本来就按到期时刻过期）", expired.delivered > 0 && expiring.stored().length === 0);
}

console.log("\n★ 每台设备最多留几条");
{
  const { env, stored } = makeEnv();
  const me = JSON.parse(env.PIGEON_KV.store.get("acct:acct0001"));
  const target = { accountId: "acct0001", device: me.devices[0] };
  const base = Date.now();
  for (let i = 0; i < MAX_MISSED_PER_DEVICE + 5; i++) {
    await storeMissed(env, "chan0001", `m${i}`, base + i, undefined, [{ ...target, payload: { id: `m${i}`, sent_at: base + i } }]);
  }
  const rows = stored();
  const ids = new Set(rows.map((r) => r.payload.id));
  check(`★ 满了先删最早的：留 ${MAX_MISSED_PER_DEVICE} 条`, rows.length === MAX_MISSED_PER_DEVICE, String(rows.length));
  check("最早的 5 条没了，最新的在", !ids.has("m0") && !ids.has("m4") && ids.has("m5") && ids.has(`m${MAX_MISSED_PER_DEVICE + 4}`));

  // 列表里看得到更新的一版（或者撤回）：晚到的旧版不盖上去
  await storeMissed(env, "chan0001", "m10", base - 1000, undefined, [{ ...target, payload: { id: "m10", old: true } }]);
  check("★ 晚到的旧一版不盖掉已经存着的新一版", rows.length === stored().length && !stored().some((r) => r.payload.old));
}

console.log("\n★ 撞上 KV 同键每秒一次的上限：回应之后再写一次");
{
  const { env, kv, stored } = makeEnv();
  const me = JSON.parse(kv.store.get("acct:acct0001"));
  kv.throttle();
  const retries = await storeMissed(env, "chan0001", "fast", Date.now(), undefined, [{ accountId: "acct0001", device: me.devices[0], payload: { id: "fast" } }]);
  check("这一次没写进去，交回一个重试", retries.length === 1 && stored().length === 0);
  await retries[0]?.();
  check("★ 重试写进去了", stored().length === 1 && stored()[0]?.payload.id === "fast");
}

console.log("\n★ 取：since、先后、退出的通道");
{
  const { env, channel, recipients, kv } = makeEnv();
  await deliver(env, channel, recipients, { body: "一", id: "1" });
  await new Promise((r) => setTimeout(r, 5));
  await deliver(env, channel, recipients, { body: "二", id: "2" });
  const me = JSON.parse(kv.store.get("acct:acct0001"));
  const all = await listMissed(env, me, PHONE, 0, 100);
  check("★ 最早的在前，带着发出时刻和 payload", all.messages.length === 2 && all.messages[0].payload.id === "1" && all.messages[1].payload.id === "2"
    && all.messages[0].at < all.messages[1].at && all.more === false && typeof all.now === "number");
  const later = await listMissed(env, me, PHONE, all.messages[0].at, 100);
  check("★ since：只给发出时刻晚于它的", later.messages.length === 1 && later.messages[0].payload.id === "2");
  const paged = await listMissed(env, me, PHONE, 0, 1);
  check("一次取不完：more = true", paged.messages.length === 1 && paged.more === true);
  const ipad = await listMissed(env, me, IPAD, 0, 100);
  check("别的设备取不到这台的", ipad.messages.length === 0);

  const left = { ...me, channelIds: ["chan0002"] };
  const gone = await listMissed(env, left, PHONE, 0, 100);
  check("★ 已经退出、删掉的通道：不给，顺手删掉", gone.messages.length === 0 && (await listMissed(env, me, PHONE, 0, 100)).messages.length === 0);
}

console.log("\n★ 报收到：只删不晚于报来那一版的");
{
  const { env, channel, recipients, stored, me } = makeEnv();
  await deliver(env, channel, recipients, { body: "一", id: "1" });
  await deliver(env, channel, recipients, { body: "二", id: "2" });
  const rows = stored();
  const sentAt = (id) => rows.find((r) => r.payload.id === id)?.payload.sent_at;
  const removed = await forgetReceived(env, "acct0001", PHONE, [{ channelId: "chan0001", messageId: "1", at: sentAt("1") }]);
  check("★ 报了的那条删了，别的留着", removed === 1 && stored().length === 1 && stored()[0]?.payload.id === "2");

  // 撤回要晚于原消息至少一毫秒：同一毫秒的两版分不出先后、算同一版（见 missed.ts 开头），报原消息就会把撤回记号也删了。
  // 两次 deliver 原先常常挤在同一毫秒里，这一项时过时不过
  while (Date.now() <= sentAt("2")) await new Promise((r) => setTimeout(r, 1));
  await deliver(env, channel, recipients, { id: "2", delete: "1" });
  const stale = await forgetReceived(env, "acct0001", PHONE, [{ channelId: "chan0001", messageId: "2", at: sentAt("2") }]);
  check("★ 报的是原消息、存着的已经是更晚的撤回记号：不删（不然离线期间的撤回就丢了）", stale === 0 && stored()[0]?.payload.delete === "1");
  const wrongChannel = await forgetReceived(env, "acct0001", PHONE, [{ channelId: "chan0002", messageId: "2", at: Date.now() + 1000 }]);
  check("别的通道里同 id 的报不掉它", wrongChannel === 0);

  const receipts = parseReceipts({ messages: [
    { channel_id: "chan0001", id: "1", sent_at: 1764000000000 },
    { channel_id: "chan0001", id: "2", sent_at: "1764000000001" },
    { channel_id: "", id: "x", sent_at: 1 },
    { channel_id: "chan0001", sent_at: 1 },
    { channel_id: "chan0001", id: "y" },
    "junk",
  ] });
  check("收据：认得的留下（sent_at 写成字符串也认），缺字段的跳过", receipts.length === 2 && receipts[1].at === 1764000000001, JSON.stringify(receipts));
  check("消息摘要按通道区分", (await messageRef("a", "x")) !== (await messageRef("b", "x")));
  void me;
}

console.log("\n★ 接口：打开、取、报收到、关掉");
{
  const { env, kv, channel } = makeEnv({ missed: false });
  const prefix = PHONE.slice(0, 12);
  let res = await handleMissed(request("PUT", `/account/acct0001/devices/${prefix}/missed`), env, "acct0001", prefix);
  const opened = await data(res);
  const account = () => JSON.parse(kv.store.get("acct:acct0001"));
  check("★ PUT 打开：设备记录上记下开的时刻，回 72 小时、200 条",
    res.status === 200 && opened.missed === true && opened.keep_hours === 72 && opened.max_messages === MAX_MISSED_PER_DEVICE
      && typeof account().devices[0].missed === "number" && account().devices[1].missed === undefined, JSON.stringify(opened));

  const recipients = [account()];
  await deliver(env, channel, recipients, { title: "一", body: "x", id: "1" });
  await deliver(env, channel, recipients, { id: "gone", delete: "1" });

  res = await handleMissed(request("GET", `/account/acct0001/devices/${prefix}/missed?since=0`), env, "acct0001", prefix);
  const page = await data(res);
  check("★ GET 取回：missed、messages（at + payload）、more、now", res.status === 200 && page.missed === true && page.messages.length === 2
    && page.messages[0].payload.id === "1" && page.messages[1].payload.delete === "1" && page.more === false && typeof page.now === "number", JSON.stringify(page));

  res = await handleReceived(request("POST", `/account/acct0001/devices/${prefix}/received`, {
    body: { messages: page.messages.map((m) => ({ channel_id: m.payload.channel_id, id: m.payload.id, sent_at: m.at })) },
  }), env, "acct0001", prefix);
  check("★ POST received：报了的都删了", res.status === 200 && (await data(res)).removed === 2
    && [...kv.store.keys()].filter((k) => k.startsWith("miss:")).length === 0);

  res = await handleReceived(request("POST", `/account/acct0001/devices/${prefix}/received`, { body: {} }), env, "acct0001", prefix);
  check("没有 messages：400", res.status === 400);
  res = await handleMissed(request("GET", `/account/acct0001/devices/${prefix}/missed`, { secret: "wrong" }), env, "acct0001", prefix);
  check("凭据不对：401", res.status === 401);
  res = await handleMissed(request("GET", `/account/acct0001/devices/dddddddddddd/missed`), env, "acct0001", "dddddddddddd");
  check("不是这个账号的设备：404", res.status === 404);
  res = await handleMissed(request("POST", `/account/acct0001/devices/${prefix}/missed`), env, "acct0001", prefix);
  check("别的方法：405", res.status === 405);

  await deliver(env, channel, [account()], { title: "二", body: "y", id: "2" });
  res = await handleMissed(request("DELETE", `/account/acct0001/devices/${prefix}/missed`), env, "acct0001", prefix);
  const closed = await data(res);
  check("★ DELETE 关掉：设备记录上的标记去掉，存着的当场删掉", res.status === 200 && closed.missed === false && closed.deleted === 1
    && account().devices[0].missed === undefined && [...kv.store.keys()].filter((k) => k.startsWith("miss:")).length === 0, JSON.stringify(closed));
  await deliver(env, channel, [account()], { title: "三", body: "z", id: "3" });
  check("关掉之后再推不存", [...kv.store.keys()].filter((k) => k.startsWith("miss:")).length === 0);
  res = await handleMissed(request("GET", `/account/acct0001/devices/${prefix}/missed`), env, "acct0001", prefix);
  check("GET 照样能调，告诉 App 服务端这边没开", (await data(res)).missed === false);
}

console.log("\n★ 关掉、移除设备之后，cron 过一会儿再删一遍");
{
  const { env, kv, channel, stored } = makeEnv();
  const prefix = PHONE.slice(0, 12);
  const markers = () => [...kv.store.keys()].filter((k) => k.startsWith("missclear:"));
  // 别的机房缓存着的、关掉之前的账号：拿它推，还以为这台开着离线补收
  const stale = JSON.parse(kv.store.get("acct:acct0001"));
  let res = await handleMissed(request("DELETE", `/account/acct0001/devices/${prefix}/missed`), env, "acct0001", prefix);
  check("DELETE 关掉", res.status === 200 && (await data(res)).missed === false);
  const marker = markers()[0] ?? "";
  check("★ 记下一个「再删一遍」的标记：只有账号 id 和设备摘要，不含推送令牌，半小时过期",
    markers().length === 1 && marker.startsWith("missclear:acct0001:") && !marker.includes(PHONE.slice(0, 12)) && kv.ttl.get(marker) === 1800
      && typeof kv.meta.get(marker)?.at === "number" && kv.store.get(marker) === "", JSON.stringify(markers()));
  await deliver(env, channel, [stale], { title: "晚到", body: "关掉之后才写进来", id: "late" });
  check("拿着旧账号推的那条又存进来了（所以要再删一遍）", stored().length === 1);
  const at = kv.meta.get(marker)?.at ?? 0;
  let round = await runReminders(env, at + MISSED_CLEAR_DELAY_MS - 1000);
  check("不到两分半钟：cron 先不动它（别的机房刚写进来的，列表要过一会儿才列得出来）", stored().length === 1 && markers().length === 1 && round.errors === 0);
  round = await runReminders(env, at + MISSED_CLEAR_DELAY_MS);
  check("★ 满两分半钟：cron 再删一遍，标记也去掉", stored().length === 0 && markers().length === 0 && round.errors === 0, JSON.stringify(round));

  // 关了又马上打开：记下的那一遍作废，重新打开之后存下的不能被它删掉
  await handleMissed(request("DELETE", `/account/acct0001/devices/${prefix}/missed`), env, "acct0001", prefix);
  res = await handleMissed(request("PUT", `/account/acct0001/devices/${prefix}/missed`), env, "acct0001", prefix);
  check("★ 关了又打开：标记撤掉", res.status === 200 && markers().length === 0, JSON.stringify(markers()));
  await deliver(env, channel, [JSON.parse(kv.store.get("acct:acct0001"))], { title: "重新打开之后", body: "x", id: "again" });
  await runReminders(env, Date.now() + 10 * 60_000);
  check("重新打开之后存下的留着", stored().length === 1 && stored()[0]?.payload.id === "again");

  // 移除设备：当场删一遍，同样记下标记
  const removed = await handleRemoveDevice(request("DELETE", `/account/acct0001/devices/${prefix}`), env, "acct0001", prefix);
  check("★ 移除开着离线补收的设备：存着的当场删掉，也记下再删一遍的标记",
    removed.status === 200 && stored().length === 0 && markers().length === 1, `${removed.status} ${JSON.stringify(markers())}`);
}
{
  // 删账号：整个账号记一个标记，删之前读到账号的推送晚到存进来的，cron 一样再删一遍
  const { env, kv, channel, stored } = makeEnv({ ipadMissed: true });
  const stale = JSON.parse(kv.store.get("acct:acct0001"));
  const res = await handleDeleteAccount(request("DELETE", "/account/acct0001"), env, "acct0001");
  check("删账号", res.status === 200, String(res.status));
  check("★ 记下整个账号的「再删一遍」标记", kv.store.has("missclear:acct0001") && typeof kv.meta.get("missclear:acct0001")?.at === "number");
  await deliver(env, channel, [stale], { title: "晚到", body: "x", id: "late" });
  check("拿着删之前的账号推的又存进来了", stored().length === 2, String(stored().length));
  await runReminders(env, (kv.meta.get("missclear:acct0001")?.at ?? 0) + MISSED_CLEAR_DELAY_MS);
  check("★ cron 把这个账号底下的全删了，标记也去掉", stored().length === 0 && !kv.store.has("missclear:acct0001"));
}
{
  // 关掉、80 秒后又打开（标记撤掉了），别的机房的 cron 列出来的还是撤掉之前的标记（KV 的列表也会慢一分钟）
  const { env, kv, channel, stored } = makeEnv();
  const prefix = PHONE.slice(0, 12);
  const stale = JSON.parse(kv.store.get("acct:acct0001"));
  await handleMissed(request("DELETE", `/account/acct0001/devices/${prefix}/missed`), env, "acct0001", prefix);
  const marker = [...kv.store.keys()].find((k) => k.startsWith("missclear:")) ?? "";
  const meta = kv.meta.get(marker);
  const at = meta?.at ?? 0;
  await deliver(env, channel, [stale], { title: "晚到", body: "关着的时候拿旧账号推的", id: "late" }, { sentAt: at + 1000 });
  await handleMissed(request("PUT", `/account/acct0001/devices/${prefix}/missed`), env, "acct0001", prefix);
  const reopened = JSON.parse(kv.store.get("acct:acct0001"));
  reopened.devices[0].missed = at + 80_000;
  kv.store.set("acct:acct0001", JSON.stringify(reopened));
  await deliver(env, channel, [reopened], { title: "又打开了", body: "y", id: "again" }, { sentAt: at + 85_000 });
  // 撤掉的标记又「列出来」了
  kv.store.set(marker, "");
  kv.meta.set(marker, meta);
  const round = await runReminders(env, at + MISSED_CLEAR_DELAY_MS);
  const ids = stored().map((m) => m.payload.id).join(",");
  check("★ 列出来的是撤掉了的标记：只删又打开之前发出的那条，又打开之后存下的留着",
    ids === "again" && round.errors === 0 && !kv.store.has(marker), ids);
}
{
  // 这一轮读到的账号看不出又打开了（读到的是旧的）：标记之后 90 秒以外发出的照样不删 —— 那不可能是拿着关掉之前的账号推的
  const { env, kv, channel, stored } = makeEnv();
  const prefix = PHONE.slice(0, 12);
  const stale = JSON.parse(kv.store.get("acct:acct0001"));
  await handleMissed(request("DELETE", `/account/acct0001/devices/${prefix}/missed`), env, "acct0001", prefix);
  const marker = [...kv.store.keys()].find((k) => k.startsWith("missclear:")) ?? "";
  const at = kv.meta.get(marker)?.at ?? 0;
  await deliver(env, channel, [stale], { title: "窗口以内", body: "w", id: "inside" }, { sentAt: at + 30_000 });
  await deliver(env, channel, [stale], { title: "窗口之后", body: "z", id: "after" }, { sentAt: at + MISSED_STALE_WINDOW_MS + 1000 });
  const round = await runReminders(env, at + MISSED_CLEAR_DELAY_MS);
  const ids = stored().map((m) => m.payload.id).join(",");
  check("★ 只删标记之后 90 秒以内发出的", ids === "after" && round.errors === 0 && !kv.store.has(marker), ids);
}

console.log("\n★ 子请求预算");
{
  const one = { devices: [{ token: "a", missed: 1 }, { token: "b" }] };
  const plain = { devices: [{ token: "a" }, { token: "b" }] };
  check("个人通道开着补收的设备多算 3 个", deliveryCost([one]) === deliveryCost([plain]) + 3);
  check("群（多于一个人）不多算", deliveryCost([one, one]) === deliveryCost([plain, plain]));
}

console.log(failures === 0 ? "\n全部通过\n" : `\n${failures} 项失败\n`);
process.exit(failures === 0 ? 0 : 1);
