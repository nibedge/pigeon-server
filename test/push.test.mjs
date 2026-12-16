/**
 * payload 组装的测试。
 *
 * 这一层出错的方式全是静默的：级别写错位置，系统就按默认处理；铃声不写，
 * 通知就不出声；key 混进 payload，就等于把推送凭据发给了群里每个人。
 * 推送本身照样「成功」，所以只能在这里逐项钉死。
 */
import { createDecipheriv, createHash, generateKeyPairSync } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";
import { collapseOf } from "./collapse.mjs";
import { SERVER_LOC_KEYS } from "./serverloc.mjs";
import {
  allowKeyMiss,
  allowPush,
  announceAck,
  APNS_PAYLOAD_LIMIT,
  BATCH_ARRAY,
  BATCH_BUDGET,
  batchCost,
  collectBatch,
  MAX_BATCH_KEYS,
  MIN_BATCH_KEYS,
  overBudgetMessage,
  PERSONAL_KEY_COST,
  splitKeys,
  withSource,
  buildPayload,
  BUILTIN_SOUNDS,
  builtinForAlias,
  CALL_NOTE,
  CALL_SILENT,
  cancelExpiry,
  cancelRepeat,
  CRITICAL_PENDING,
  EXPIRED_TITLE,
  EXPIRY_FULL,
  GROUP_ACTION_COPY,
  GROUP_AUTOCOPY,
  GROUP_SOUND_URL,
  BADGE_NEEDS_CHOICE,
  GROUP_BADGE,
  RETRACT_BADGE,
  badgeValue,
  isLocalHost,
  isLanLike,
  upgradeToHttps,
  legacyMediaPayload,
  legacyMediaWarnings,
  knowsHttpMedia,
  mediaList,
  MAX_IMAGES,
  IMAGES_DROPPED,
  isSilentSound,
  MARKDOWN_DROPPED,
  MAX_EXPIRIES_PER_CHANNEL,
  PATH_REJOINED,
  pathFields,
  pushGate,
  pushLimits,
  advertisedLimits,
  countPush,
  throttledMessage,
  throttledQuiet,
  rawPathText,
  shapeParams,
  soundForDevice,
  THROTTLED_QUIET,
  TTL_MAX_SECONDS,
  unknownSound,
  categoryFor,
  collectParams,
  collectRequest,
  decodeHeaderValue,
  deliver,
  hasContent,
  headerParams,
  isRetraction,
  MAX_REPEATS_PER_ACCOUNT,
  MAX_REPEATS_PER_CHANNEL,
  normalizeSwitch,
  NOOP_PARAMS,
  PARAM_KEYS,
  paramsFromJson,
  fitPayload,
  ignoredParams,
  interruptionLevel,
  PAYLOAD_BUDGET,
  payloadBytes,
  pushHeaders,
  REPEAT_WINDOW_MS,
  repeatEvery,
  repeatMinutes,
  repeatLimitReached,
  splitRecipients,
  groupSettingKey,
  groupOnlyTier,
  groupQuietPayload,
  normalizeGroupName,
  reportFields,
  RETRACT_NEEDS_ID,
  RETRACTED_TITLE,
  runReminders,
  TRUNCATION_MARK,
  withDefaults,
} from "../.test-build/push.mjs";

let failures = 0;
function check(label, cond, detail = "") {
  if (cond) console.log(`  ✓ ${label}`);
  else {
    failures++;
    console.log(`  ✗ ${label}${detail ? `  → ${detail}` : ""}`);
  }
}

console.log("\n★ level → interruption-level");
check("passive", interruptionLevel("passive") === "passive");
check("active", interruptionLevel("active") === "active");
check("timeSensitive → time-sensitive", interruptionLevel("timeSensitive") === "time-sensitive");
check("大小写不敏感", interruptionLevel("TIMESENSITIVE") === "time-sensitive");
check("critical 在拿到 Apple 授权前按 time-sensitive 送", interruptionLevel("critical") === "time-sensitive");
check("乱写 → 不设", interruptionLevel("loud") === undefined);
check("不给 → 不设", interruptionLevel(undefined) === undefined);

console.log("\n★ 级别真的进了 aps（原先整个漏掉）");
const quiet = buildPayload({ title: "t", body: "b", level: "passive" }, "cat");
check("passive 写进 aps.interruption-level", quiet.aps["interruption-level"] === "passive", JSON.stringify(quiet.aps));
check("passive 不带声音", quiet.aps.sound === undefined);
const urgent = buildPayload({ body: "b", level: "timeSensitive" }, "cat");
check("时效性写进 aps", urgent.aps["interruption-level"] === "time-sensitive");

console.log("\n★ 铃声");
check("没指定铃声时用系统默认（原先是静音）", buildPayload({ body: "b" }, "c").aps.sound === "default");
check("sound=none 可以显式静音", buildPayload({ body: "b", sound: "none" }, "c").aps.sound === undefined);
check("指定的铃声原样传", buildPayload({ body: "b", sound: "alarm.caf" }, "c").aps.sound === "alarm.caf");

console.log("\n角标：放在顶层，不进 aps.badge（由 App 的通知扩展按接收方选的「图标上的数字」决定用不用）");
check("★ 不进 aps.badge：通知扩展没跑成时，图标不会变成发送方的数", buildPayload({ body: "b", badge: "3" }, "c").aps.badge === undefined);
check("★ 数字放在顶层的 badge", buildPayload({ body: "b", badge: "3" }, "c").badge === 3);
check("★ 0 照样带上（选了这个通道的接收方拿它清掉图标）", buildPayload({ body: "b", badge: "0" }, "c").badge === 0);
check("非数字忽略", buildPayload({ body: "b", badge: "x" }, "c").badge === undefined);
check("负数忽略", buildPayload({ body: "b", badge: "-1" }, "c").badge === undefined);
check("小数忽略", buildPayload({ body: "b", badge: "1.5" }, "c").badge === undefined);
check("前后空白不算", buildPayload({ body: "b", badge: " 7 " }, "c").badge === 7);
check("大得离谱的忽略", buildPayload({ body: "b", badge: "99999999999" }, "c").badge === undefined);
check("没带就没有", !("badge" in buildPayload({ body: "b" }, "c")) && !("badge" in buildPayload({ body: "b" }, "c").aps));

console.log("\n通道身份");
const withOrigin = buildPayload({ body: "b" }, "c", { id: "chanid", name: "生产告警" });
check("带上通道 id 和名称", withOrigin.channel_id === "chanid" && withOrigin.channel_name === "生产告警");
check("没指定 group 时按通道归组", withOrigin.aps["thread-id"] === "chanid");
check(
  "★ 指定了 group 就按「通道 id:分组」归组：两个通道里同名的分组不叠在一起",
  buildPayload({ body: "b", group: "g" }, "c", { id: "chanid", name: "n" }).aps["thread-id"] === "chanid:g" &&
    buildPayload({ body: "b", group: "g" }, "c", { id: "other", name: "n" }).aps["thread-id"] === "other:g",
);
check("顶层的 group 原样不变（App 的历史、筛选看它）", buildPayload({ body: "b", group: "g" }, "c", { id: "chanid", name: "n" }).group === "g");
check("没有通道身份时只用 group", buildPayload({ body: "b", group: "g" }, "c").aps["thread-id"] === "g");
check("★ payload 里没有 key 字段", !JSON.stringify(withOrigin).includes('"key"'));

console.log("\n只有群组的通知带「我来处理」");
check("个人通道 → 基础 category", categoryFor({}, { memberIds: [] }) === "pigeonNotification");
check("群组 → .group", categoryFor({}, { memberIds: ["x"] }) === "pigeonNotification.group");
check("跟随环境变量", categoryFor({ APNS_CATEGORY: "c" }, { memberIds: ["x"] }) === "c.group");

console.log("\nAPNs 请求头");
{
  const headers = await pushHeaders("c1", { id: "m1" });
  const retraction = await pushHeaders("c1", { delete: "1", id: "m1" });
  const plain = await pushHeaders("c1", { body: "b" });
  check("普通推送 alert / 10", plain["apns-push-type"] === "alert" && plain["apns-priority"] === "10" && plain["apns-collapse-id"] === undefined);
  check("collapse-id 由通道和 id 算出来", headers["apns-collapse-id"] === collapseOf("c1", "m1") && headers["apns-collapse-id"].length <= 64);
  check("★ 别的通道同一个 id：折叠不到一起（staging 的通知替换不了 prod 的告警）",
    (await pushHeaders("c2", { id: "m1" }))["apns-collapse-id"] !== headers["apns-collapse-id"]);
  check("★ 中文、换行的 id：请求头里只有十六进制（进不了头的字符不会让整条推送失败）",
    /^[0-9a-f]{32}$/.test((await pushHeaders("c1", { id: "部署\n42" }))["apns-collapse-id"]));
  check("★ 超过 64 字节的 id 不折叠：认领和按钮也只收 64 字节以内的 id，这种消息本来就替换不了",
    (await pushHeaders("c1", { id: "长".repeat(30) }))["apns-collapse-id"] === undefined);
  check("★ 撤回也是普通通知 alert / 10，和原消息折叠到一起（原先是后台推送，App 根本收不到）",
    retraction["apns-push-type"] === "alert" && retraction["apns-priority"] === "10" && retraction["apns-collapse-id"] === headers["apns-collapse-id"]);
}

console.log("\n★ 撤回的 payload");
const del = buildPayload(
  { id: "m1", delete: "1", title: "口令 482910", body: "别外传", url: "https://example.com/x", ciphertext: "Y2lwaGVy", tags: "warning", level: "timeSensitive" },
  "c",
  { id: "chanid", name: "生产告警" },
);
check("★ 有 alert：标题「此消息已撤回」，没有正文", del.aps.alert?.title === "此消息已撤回" && del.aps.alert.body === undefined, JSON.stringify(del.aps));
check("★ 唤起通知扩展（mutable-content），不是后台推送（content-available）", del.aps["mutable-content"] === 1 && del.aps["content-available"] === undefined);
check("静默：passive、不响，发送方给的级别不算", del.aps["interruption-level"] === "passive" && del.aps.sound === undefined && del.level === "passive");
check("★ 带 delete、要撤回的 id、通道", del.delete === "1" && del.id === "m1" && del.channel_id === "chanid" && del.channel_name === "生产告警");
check("★ 发送方给的标题、正文、链接、密文、标签一概不带", !JSON.stringify(del).includes("482910") && !JSON.stringify(del).includes("别外传") &&
  del.url === undefined && del.ciphertext === undefined && del.tags === undefined);
check("按通道归组，和原消息在一起", del.aps["thread-id"] === "chanid" && del.aps.category === "c");
check("带分组的撤回和原消息归在同一组", buildPayload({ id: "m1", delete: "1", group: "nas" }, "c", { id: "chanid", name: "n" }).aps["thread-id"] === "chanid:nas");
check("撤回的标题带本地化的键（旧版 App 显示键本身，就是原来的中文）", del.aps.alert["title-loc-key"] === "此消息已撤回" && del.reason === undefined);

console.log("\n标签与状态");
check("标签去空白后带上", buildPayload({ body: "b", tags: "warning, prod" }, "c").tags === "warning,prod");
check("中文逗号也认", buildPayload({ body: "b", tags: "警告，线上" }, "c").tags === "警告,线上");
check("去重、最多 5 个", buildPayload({ body: "b", tags: "a,b,c,d,e,f,a" }, "c").tags === "a,b,c,d,e");
check("没有标签就不带", !("tags" in buildPayload({ body: "b" }, "c")));
check("status 只认 firing / resolved",
  buildPayload({ body: "b", status: "resolved" }, "c").status === "resolved" &&
  buildPayload({ body: "b", status: "weird" }, "c").status === undefined);

console.log("\n★ 端到端加密的消息");
const enc = buildPayload({ ciphertext: "Y2lwaGVy", iv: "aXZpdml2aXZpdg" }, "c", { id: "chanid", name: "生产告警" });
check("密文和 iv 原样带上", enc.ciphertext === "Y2lwaGVy" && enc.iv === "aXZpdml2aXZpdg");
check("系统先显示占位：通道名 + 加密提示", enc.aps.alert.title === "生产告警" && enc.aps.alert.body.includes("加密"));
check("★ 占位文字里没有密文", !JSON.stringify(enc.aps.alert).includes("Y2lwaGVy"));
check("必须唤起通知扩展去解密", enc.aps["mutable-content"] === 1);
check("发送方另给了明文标题，就用它", buildPayload({ title: "有新消息", ciphertext: "x" }, "c").aps.alert.title === "有新消息");

console.log("\n★ 个人免打扰：降成静默，不丢");
const t0 = 1_800_000_000_000;
const ma = { id: "acctA", prefs: { mutes: { chan1: 0 } }, devices: [] };
const mb = { id: "acctB", devices: [] };
const mc = { id: "acctC", prefs: { mutes: { chan1: t0 - 1 } }, devices: [] };
// 通道 chan1 是 acctA 建的；acctB、acctC 是加入的成员（紧急授权的细则见 test/api-l4-fanout.test.mjs）
const ch1 = { id: "chan1", ownerId: "acctA" };
const split = splitRecipients([ma, mb, mc], ch1, "active", { now: t0 });
check("设了免打扰的人进静默组", split.quiet.map((x) => x.id).join() === "acctA");
check("没设的、已过期的照常", split.asis.map((x) => x.id).join() === "acctB,acctC");
check("★ critical 叫得醒自己建的通道的免打扰", splitRecipients([ma, mb], ch1, "critical", { now: t0 }).quiet.length === 0);
check("别的通道不受影响", splitRecipients([ma], { id: "chan2", ownerId: "acctZ" }, "active", { now: t0 }).quiet.length === 0);

console.log("\n★ 正文软别名：text / message / content");
{
  const ch = { id: "chan1", name: "测试", ownerId: "acct1", memberIds: [], defaults: {} };
  const collect = (body) => {
    const req = new Request("https://nfo.im/key", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return collectParams(req, new URL(req.url), [], ch);
  };
  check("★ 实测那条请求：text 当正文，标题照旧", await (async () => {
    const p = await collect({ text: "测试信息", title: "Webhook 测试", timestamp: "2026-09-16T23:37:00-06:00", source: "manual-test" });
    return p.body === "测试信息" && p.title === "Webhook 测试";
  })());
  check("content 当正文", (await collect({ content: "c" })).body === "c");
  check("message 当正文", (await collect({ message: "m" })).body === "m");
  check("★ body 写在前，text 不覆盖", (await collect({ body: "b", text: "t" })).body === "b");
  check("★ body 写在后，照样 body 赢", (await collect({ text: "t", body: "b" })).body === "b");
  check("对象形态的 message 不收，免得正文变成 [object Object]", (await collect({ message: { text: "x" } })).body === undefined);
  check("数字也收", (await collect({ text: 42 })).body === "42");
  check("空字符串的别名不算", (await collect({ text: "" })).body === undefined);
}

console.log("\n★ 重复提醒：参数");
{
  check("\"1\" = 每 5 分钟", repeatMinutes("1") === 5);
  check("true / yes 也是开关写法，大小写不论", repeatMinutes("true") === 5 && repeatMinutes("YES") === 5);
  check("给分钟数就按分钟数", repeatMinutes("15") === 15);
  check("太密夹到 5 分钟（cron 5 分钟一轮）", repeatMinutes("2") === 5);
  check("太稀夹到 60 分钟", repeatMinutes("600") === 60);
  check("小数取整", repeatMinutes("7.9") === 7);
  check("缺省 → 不重复", repeatMinutes(undefined) === 0 && repeatMinutes("") === 0);
  check("0 → 不重复", repeatMinutes("0") === 0);
  check("乱写 → 不重复（猜错成要重复，代价是一小时被吵十几次）",
    repeatMinutes("abc") === 0 && repeatMinutes("false") === 0 && repeatMinutes("-5") === 0 && repeatMinutes("0.5") === 0);
  check("★ passive 不重复：它本来就是「别打扰」", repeatEvery({ repeat: "5", level: "passive" }) === 0);
  check("删除不重复", repeatEvery({ repeat: "5", delete: "1", id: "m" }) === 0);
  check("已恢复不重复", repeatEvery({ repeat: "5", status: "resolved" }) === 0);
  check("时效性照常重复", repeatEvery({ repeat: "10", level: "timeSensitive" }) === 10);
  check("没写级别照常重复", repeatEvery({ repeat: "yes" }) === 5);
  const req = new Request("https://nfo.im/key?Repeat=10");
  const params = await collectParams(req, new URL(req.url), [], { id: "c", name: "n", ownerId: "o", memberIds: [], defaults: {} });
  check("可以写在 query 里，大小写不论", params.repeat === "10");
  check("reminder 不是推送参数，发送方冒充不了「第 N 次提醒」",
    buildPayload({ body: "b", reminder: "7" }, "c").reminder === undefined);
}

console.log("\n★ 重复提醒：category 与 payload");
check("★ 个人通道的重复提醒 → .remind（「知道了，别再提醒」）", categoryFor({}, { memberIds: [] }, true) === "pigeonNotification.remind");
check("个人通道不重复 → 基础 category", categoryFor({}, { memberIds: [] }, false) === "pigeonNotification");
check("★ 群组照旧 .group（「我来处理」同样能停下提醒）", categoryFor({}, { memberIds: ["x"] }, true) === "pigeonNotification.group");
check(".remind 也跟随环境变量", categoryFor({ APNS_CATEGORY: "c" }, { memberIds: [] }, true) === "c.remind");
check("repeat 进 payload 顶层", buildPayload({ body: "b", repeat: "5" }, "c").repeat === "5");
check("没有 repeat 就不带", !("repeat" in buildPayload({ body: "b" }, "c")));

// ── 重复提醒的完整来回：内存 KV + 假 APNs ────────────────────────────

const { privateKey } = generateKeyPairSync("ec", {
  namedCurve: "prime256v1",
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});

/** 截下来的 APNs 请求；apnsStatus 改成别的值可以模拟投递失败 */
const apns = [];
let apnsStatus = 200;
/** 设上之后，下一次 APNs 请求「正在路上」时先跑它一次：模拟补发等 APNs 的那几秒里到达的别的请求 */
let duringPush = null;
globalThis.fetch = async (url, init) => {
  apns.push({ url: String(url), headers: init.headers, payload: JSON.parse(init.body) });
  if (duringPush) {
    const hook = duringPush;
    duringPush = null;
    await hook();
  }
  return new Response(apnsStatus === 200 ? "" : JSON.stringify({ reason: "InternalServerError" }), { status: apnsStatus });
};
/** 发给某条消息的全部推送，按先后 */
const pushesOf = (id) => apns.filter((a) => a.payload.id === id);

function memoryKV() {
  const store = new Map();
  const ttl = new Map();
  const meta = new Map();
  return {
    store,
    ttl,
    meta,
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
      store.set(key, value);
      if (opts?.expirationTtl) ttl.set(key, opts.expirationTtl);
      if (opts?.metadata !== undefined) meta.set(key, opts.metadata);
      else meta.delete(key);
    },
    async delete(key) {
      store.delete(key);
      meta.delete(key);
    },
    async list({ prefix = "" } = {}) {
      // 和真的 KV 一样：metadata 随键一起带回来
      const keys = [...store.keys()]
        .filter((k) => k.startsWith(prefix))
        .sort()
        .map((name) => (meta.has(name) ? { name, metadata: meta.get(name) } : { name }));
      return { keys, list_complete: true, cacheStatus: null };
    },
  };
}

const me = {
  id: "acct0001", secretHash: "x", channelIds: ["chan0001"], createdAt: 0, updatedAt: 0,
  devices: [{ token: "a".repeat(64), env: "sandbox", name: "iPhone", addedAt: 0 }],
};
const teammate = {
  id: "acct0002", secretHash: "x", channelIds: ["chan0001"], createdAt: 0, updatedAt: 0,
  devices: [{ token: "b".repeat(64), env: "sandbox", name: "同事的 iPhone", addedAt: 0 }],
};

/** 一个干净的环境：个人通道（或群组）+ 接收者，都落在内存 KV 里 */
function makeEnv({ policy, group = false } = {}) {
  const kv = memoryKV();
  const channel = {
    id: "chan0001", key: "key0000000001", name: "我的告警", ownerId: "acct0001",
    memberIds: group ? ["acct0002"] : [], createdAt: 0, count: 0, ...(policy ? { policy } : {}),
  };
  kv.store.set("acct:acct0001", JSON.stringify(me));
  kv.store.set("acct:acct0002", JSON.stringify(teammate));
  kv.store.set("chan:chan0001", JSON.stringify(channel));
  const env = { PIGEON_KV: kv, APNS_KEY_P8: privateKey, APNS_KEY_ID: "ABC1234DEF", APNS_TEAM_ID: "TEAM567890", APNS_TOPIC: "im.nfo.pigeon" };
  const recipients = group ? [me, teammate] : [me];
  const pending = (id) => {
    const raw = kv.store.get(`repeat:chan0001:${id}`);
    return raw === undefined ? null : JSON.parse(raw);
  };
  return { env, kv, channel, recipients, pending };
}

console.log("\n★ 重复提醒：排期与补发");
{
  const { env, kv, channel, recipients, pending } = makeEnv();
  const before = Date.now();
  const report = await deliver(env, channel, recipients, { title: "磁盘满了", body: "剩余 1%", level: "timeSensitive", repeat: "true", id: "disk" });
  const original = pushesOf("disk")[0]?.payload ?? { aps: {} };
  check("原消息送达", report.delivered === 1);
  check("★ 原消息带 repeat=5，不带 reminder", original.repeat === "5" && original.reminder === undefined, JSON.stringify(original));
  check("★ 个人通道的重复消息用 .remind", original.aps.category === "pigeonNotification.remind");
  check("★ 响应报告提醒安排：间隔、截止、消息 id",
    report.repeat?.every === 5 && report.repeat?.id === "disk" && report.repeat.until >= before + REPEAT_WINDOW_MS && report.repeat.until <= Date.now() + REPEAT_WINDOW_MS,
    JSON.stringify(report.repeat));

  const rec = pending("disk");
  check("排上了：第 1 次，5 分钟后补发", rec?.count === 1 && rec.every === 5 && rec.nextAt === rec.until - REPEAT_WINDOW_MS + 5 * 60_000, JSON.stringify(rec));
  check("存的参数里 repeat 已规整成分钟数", rec?.params.repeat === "5" && rec.params.title === "磁盘满了");
  check("KV 自动过期比截止时刻晚", kv.ttl.get("repeat:chan0001:disk") > REPEAT_WINDOW_MS / 1000);

  let round = await runReminders(env, rec.nextAt - 1);
  check("没到点不补发", round.sent === 0 && pushesOf("disk").length === 1);

  round = await runReminders(env, rec.nextAt);
  const second = pushesOf("disk")[1] ?? { payload: { aps: { alert: {} } }, headers: {} };
  check("★ 到点补发一次", round.sent === 1 && pushesOf("disk").length === 2);
  check("★ 补发带 reminder=2、repeat=5", second.payload.reminder === "2" && second.payload.repeat === "5");
  check("★ 沿用原消息的 collapse-id：原地替换上一次，不在通知中心摞一串", second.headers["apns-collapse-id"] === collapseOf(second.payload.channel_id, "disk"));
  check("内容和原消息一样、仍用 .remind", second.payload.aps.alert.title === "磁盘满了" && second.payload.aps.category === "pigeonNotification.remind");
  const rec2 = pending("disk");
  check("计数推进到 2，下一次再隔 5 分钟", rec2?.count === 2 && rec2.nextAt === rec.nextAt + 5 * 60_000);
  check("补发不计入通道的推送条数", JSON.parse(kv.store.get("stat:chan0001")).count === 1);

  await runReminders(env, rec2.nextAt);
  check("第三次：reminder=3", pushesOf("disk")[2]?.payload.reminder === "3");

  kv.store.set("ack:chan0001:disk", JSON.stringify({ accountId: "acct0001", name: "我", at: Date.now() }));
  round = await runReminders(env, pending("disk").nextAt);
  check("★ 有人认领过了：不再补发，提醒撤掉", round.sent === 0 && round.stopped === 1 && pending("disk") === null && pushesOf("disk").length === 3);
}

console.log("\n★ 重复提醒：什么时候停");
{
  const { env, channel, recipients, pending } = makeEnv();

  await deliver(env, channel, recipients, { body: "b", repeat: "5", id: "acked" });
  check("★ 认领接口撤提醒用的就是它：撤到 → true", (await cancelRepeat(env, "chan0001", "acked")) === true && pending("acked") === null);
  check("没排过的撤不到 → false", (await cancelRepeat(env, "chan0001", "acked")) === false);

  await deliver(env, channel, recipients, { title: "CPU 高", repeat: "5", id: "cpu", status: "firing" });
  check("排上了（前置）", pending("cpu") !== null);
  await deliver(env, channel, recipients, { title: "CPU 恢复", id: "cpu", status: "resolved" });
  const resolved = pushesOf("cpu").at(-1)?.payload ?? { aps: {} };
  check("★ 同 id 推来 resolved：提醒立刻撤掉", pending("cpu") === null);
  check("恢复那条自己不带 repeat，也不用 .remind", resolved.repeat === undefined && resolved.aps.category === "pigeonNotification");

  await deliver(env, channel, recipients, { body: "x", repeat: "5", id: "del" });
  await deliver(env, channel, recipients, { id: "del", delete: "1" });
  check("★ 同 id 推来 delete=1：提醒撤掉", pending("del") === null);

  await deliver(env, channel, recipients, { body: "90%", repeat: "5", id: "upd" });
  await deliver(env, channel, recipients, { body: "95%", id: "upd" });
  check("★ 同 id 的新一版没要求重复：旧提醒作废，不会拿旧内容把新的盖回去", pending("upd") === null);

  await deliver(env, channel, recipients, { body: "90%", repeat: "5", id: "upd2" });
  await deliver(env, channel, recipients, { body: "95%", repeat: "10", id: "upd2" });
  check("同 id 再推一版、仍要求重复：按新的内容和间隔来", pending("upd2")?.params.body === "95%" && pending("upd2")?.every === 10 && pending("upd2")?.count === 1);

  await deliver(env, channel, recipients, { body: "p", repeat: "5", level: "passive", id: "quiet" });
  check("passive 不排提醒", pending("quiet") === null && pushesOf("quiet")[0]?.payload.repeat === undefined);

  const long = "长".repeat(30);
  await deliver(env, channel, recipients, { body: "l", repeat: "5", id: long });
  check("id 超过 64 字节当不了 collapse-id：不排提醒（否则通知中心摞一串）", pending(long) === null && pushesOf(long)[0]?.payload.repeat === undefined);

  apnsStatus = 500;
  const failedReport = await deliver(env, channel, recipients, { body: "f", repeat: "5", id: "failed" });
  apnsStatus = 200;
  check("一台都没送到：不排提醒，响应里也没有", failedReport.delivered === 0 && failedReport.repeat === undefined && pending("failed") === null);
}

console.log("\n★ 重复提醒：补发途中被撤掉、被重排");
{
  const { env, channel, recipients, pending } = makeEnv();
  await deliver(env, channel, recipients, { title: "主库连不上", repeat: "5", id: "race", status: "firing" });
  const rec = pending("race");
  // 补发正等着 APNs，同一个 id 推来了「已恢复」
  duringPush = () => deliver(env, channel, recipients, { title: "主库恢复", id: "race", status: "resolved" });
  const round = await runReminders(env, rec.nextAt);
  check("★ 补发途中推来 resolved：提醒不再写回（原先复活，下一轮拿旧的「进行中」把「已恢复」换回去）",
    round.sent === 1 && pending("race") === null, JSON.stringify(pending("race")));
  const pushed = pushesOf("race").length;
  const later = await runReminders(env, rec.nextAt + 5 * 60_000);
  check("下一轮不再补发，手机上留着的是「已恢复」",
    later.sent === 0 && pushesOf("race").length === pushed && pushesOf("race").at(-1)?.payload.aps.alert.title === "主库恢复");

  await deliver(env, channel, recipients, { body: "90%", repeat: "5", id: "race2" });
  const rec2 = pending("race2");
  // 线上新的一版总比原消息晚好几分钟、截止时刻跟着往后挪；这里全在内存里跑，等几毫秒让两次排期分得开
  duringPush = async () => {
    await new Promise((resolve) => setTimeout(resolve, 5));
    await deliver(env, channel, recipients, { body: "95%", repeat: "10", id: "race2" });
  };
  await runReminders(env, rec2.nextAt);
  const kept = pending("race2");
  check("★ 补发途中推来新的一版：留着新排的那条，不拿旧内容和旧计数盖回去",
    kept?.params.body === "95%" && kept.every === 10 && kept.count === 1, JSON.stringify(kept));
}

console.log("\n★ 重复提醒：一小时为止");
{
  const { env, pending, channel, recipients } = makeEnv();
  await deliver(env, channel, recipients, { body: "一直没人理", repeat: "5", id: "hour" });
  let clock = pending("hour").nextAt;
  // cron 每 5 分钟一轮，一直跑到提醒自己停下
  for (let i = 0; i < 40 && pending("hour"); i++, clock += 5 * 60_000) await runReminders(env, clock);
  const reminders = pushesOf("hour").filter((p) => p.payload.reminder);
  check("★ 每 5 分钟一次、满一小时自动停：补发 12 次", reminders.length === 12 && pending("hour") === null, `补发了 ${reminders.length} 次`);
  check("最后一次是第 13 次提醒（含原消息）", reminders.at(-1)?.payload.reminder === "13");

  await deliver(env, channel, recipients, { body: "每小时提醒一次", repeat: "60", id: "hourly" });
  const hourly = pending("hourly");
  check("间隔 60：第一次补发正好落在截止时刻", hourly?.nextAt === hourly?.until);
  // cron 总是晚到几分钟
  await runReminders(env, hourly.nextAt + 4 * 60_000);
  check("★ 间隔 60 的提醒在截止那一刻照样响一次（cron 晚到几分钟也算）", pushesOf("hourly").at(-1)?.payload.reminder === "2");
  check("那也是最后一次：记录随即删掉", pending("hourly") === null);

  await deliver(env, channel, recipients, { body: "e", repeat: "5", id: "expired" });
  const stale = pending("expired");
  env.PIGEON_KV.store.set("repeat:chan0001:expired", JSON.stringify({ ...stale, count: 12, nextAt: stale.until + 1 }));
  const round = await runReminders(env, stale.until + 1);
  check("★ 这一次已经落在截止之后：不补发，记录撤掉", round.stopped === 1 && pending("expired") === null && pushesOf("expired").length === 1);
}

console.log("\n★ 重复提醒响到头还没人认领：带了 callback 的发一条 expired 事件");
{
  const { env, kv, pending, channel, recipients } = makeEnv();
  const hook = "https://hooks.example.com/pigeon";
  const toHook = () => apns.filter((a) => a.url === hook);
  await deliver(env, channel, recipients, { body: "没人理", repeat: "30", id: "cb-exp", callback: hook });
  await runReminders(env, pending("cb-exp").nextAt);
  check("还没响到头：不发", toHook().length === 0);
  await runReminders(env, pending("cb-exp").nextAt);
  const [event] = toHook();
  check(
    "★ 最后一次提醒发出后：expired 事件，连原消息一共响了 3 次，没有 by",
    event?.payload.event === "expired" && event.payload.id === "cb-exp" && event.payload.channel_id === "chan0001" &&
      event.payload.reminders === 3 && event.payload.by === undefined && pending("cb-exp") === null,
    JSON.stringify(event?.payload),
  );
  check("事件带签名头和事件名", /^sha256=[0-9a-f]{64}$/.test(event?.headers["X-Pigeon-Signature"] ?? "") && event.headers["X-Pigeon-Event"] === "expired");

  await deliver(env, channel, recipients, { body: "有人理", repeat: "60", id: "cb-ack", callback: hook });
  kv.store.set("ack:chan0001:cb-ack", JSON.stringify({ accountId: "acct0001", name: "我", at: Date.now() }));
  await runReminders(env, pending("cb-ack").nextAt);
  check("认领过的：不发 expired", toHook().length === 1);
  await deliver(env, channel, recipients, { body: "没带回调", repeat: "60", id: "no-cb" });
  await runReminders(env, pending("no-cb").nextAt);
  check("没带 callback 的：什么也不发", toHook().length === 1 && pending("no-cb") === null);
}

console.log("\n★ 重复提醒：APNs 没接就不算响过");
{
  const { env, channel, recipients, pending } = makeEnv();
  await deliver(env, channel, recipients, { body: "磁盘满了", repeat: "5", id: "flaky" });
  const rec = pending("flaky");
  apnsStatus = 503;
  const failed = await runReminders(env, rec.nextAt);
  check("★ APNs 503：次数不加，记录原样留着（原先白白耗掉一次）", failed.sent === 0 && failed.retrying === 1 && pending("flaky")?.count === 1 && pending("flaky")?.nextAt === rec.nextAt, JSON.stringify(failed));
  apnsStatus = 200;
  const recovered = await runReminders(env, rec.nextAt + 5 * 60_000);
  check("★ 下一轮 APNs 好了：这一次才算响过", recovered.sent === 1 && pending("flaky")?.count === 2 && pushesOf("flaky").at(-1)?.payload.reminder === "2", JSON.stringify(recovered));
  apnsStatus = 503;
  const late = await runReminders(env, rec.until + 1);
  apnsStatus = 200;
  check("过了截止还是没接：不再等，提醒收掉", late.sent === 0 && late.retrying === 0 && pending("flaky") === null, JSON.stringify(late));
}

console.log("\n重复提醒：通道没了、被停用");
{
  const { env, kv, channel, recipients, pending } = makeEnv();
  await deliver(env, channel, recipients, { body: "g", repeat: "5", id: "gone" });
  const at = pending("gone").nextAt;
  kv.store.set("chan:chan0001", JSON.stringify({ ...channel, suspended: { at: 1 } }));
  let round = await runReminders(env, at);
  check("通道被停用：不再补发，提醒撤掉", round.sent === 0 && pending("gone") === null);
  kv.store.set("chan:chan0001", JSON.stringify(channel));
  await deliver(env, channel, recipients, { body: "g", repeat: "5", id: "gone3" });
  kv.store.set("susp:chan0001", JSON.stringify({ at: 1 }));
  round = await runReminders(env, pending("gone3").nextAt);
  check("停用记在 susp: 上（审核脚本现在写这里）：同样不再补发", round.sent === 0 && pending("gone3") === null);

  const second = makeEnv();
  await deliver(second.env, second.channel, second.recipients, { body: "g", repeat: "5", id: "gone2" });
  second.kv.store.delete("chan:chan0001");
  round = await runReminders(second.env, second.pending("gone2").nextAt);
  check("通道被删了：不再补发，提醒撤掉", round.sent === 0 && second.pending("gone2") === null);
}

console.log("\n★ 重复提醒：按 metadata 挑到点的，最早到点的先补；数着子请求，补不完的顺延");
{
  const { env, kv, channel, recipients } = makeEnv();
  await deliver(env, channel, recipients, { body: "m", repeat: "5", id: "meta" });
  const rec = JSON.parse(kv.store.get("repeat:chan0001:meta"));
  check("★ 提醒记录的 metadata 带下一次该响的时刻", kv.meta.get("repeat:chan0001:meta")?.nextAt === rec.nextAt, JSON.stringify(kv.meta.get("repeat:chan0001:meta")));
  const reads = [];
  const get = kv.get;
  kv.get = async (key, type) => (reads.push(key), get.call(kv, key, type));
  const early = await runReminders(env, rec.nextAt - 1);
  kv.get = get;
  check("★ 没到点的一条也不读", early.sent === 0 && !reads.some((k) => k.startsWith("repeat:")), reads.join(","));
}
{
  // 90 个个人通道各有一条到点的提醒，每人两台设备。键名的先后和到点的先后刚好相反：
  // 原先按键名逐条补、不数额度，排在后面的那批每一轮都补不上，出错被逐条吞掉
  const kv = memoryKV();
  let ops = 0;
  const metered = Object.fromEntries(["get", "getWithMetadata", "put", "delete", "list"].map((name) => [name, (...args) => (ops++, kv[name](...args))]));
  const env = { PIGEON_KV: metered, APNS_KEY_P8: privateKey, APNS_KEY_ID: "ABC1234DEF", APNS_TEAM_ID: "TEAM567890", APNS_TOPIC: "im.nfo.pigeon" };
  const now = Date.now();
  const N = 90;
  const ids = [];
  for (let i = 0; i < N; i++) {
    const n = String(i).padStart(3, "0");
    const acct = `racct${n}x`;
    const chan = `rchan${n}x`;
    const devices = [0, 1].map((k) => ({ token: `${acct}d${k}`.padEnd(64, "0"), env: "sandbox", name: acct, addedAt: 0 }));
    kv.store.set(`acct:${acct}`, JSON.stringify({ id: acct, secretHash: "x", channelIds: [chan], createdAt: 0, updatedAt: 0, devices }));
    kv.store.set(`chan:${chan}`, JSON.stringify({ id: chan, key: `rkey${n}xxxxxx`, name: `通道${n}`, ownerId: acct, memberIds: [], createdAt: 0, count: 0 }));
    const nextAt = now - (i + 1) * 1000;
    const id = `rem${n}`;
    ids.push(id);
    const record = { channelId: chan, messageId: id, params: { body: `提醒 ${n}`, id, repeat: "5" }, every: 5, nextAt, until: now + 30 * 60_000, count: 1, sentAt: now - 10 * 60_000, ownerId: acct };
    await kv.put(`repeat:${chan}:${id}`, JSON.stringify(record), { metadata: { nextAt } });
    // 和 scheduleRepeat 排下的一样，带着占位
    await kv.put(`rptslot:${acct}:${chan}:${id}`, "", { metadata: { until: record.until } });
  }
  const remindersOf = (from) => apns.slice(from).filter((a) => a.payload.reminder);
  const round = async (at) => {
    ops = 0;
    const from = apns.length;
    const result = await runReminders(env, at);
    const pushed = remindersOf(from);
    return { result, used: ops + (apns.length - from), ids: new Set(pushed.map((a) => a.payload.id)), pushes: pushed.length };
  };

  const first = await round(now);
  check("★ 一轮的子请求（KV 操作 + APNs 请求）在 1000 以内", first.used < 1000, String(first.used));
  check("自己数的（kvOps + fetches）和实际的一致", first.result.kvOps + first.result.fetches === first.used, `${first.result.kvOps}+${first.result.fetches}/${first.used}`);
  check("★ 补不完的顺延到下一轮，不算出错", first.result.deferred > 0 && first.result.sent + first.result.deferred === N && first.result.errors === 0, JSON.stringify(first.result));
  check("每条补发推给两台设备", first.pushes === 2 * first.result.sent);
  const earliest = ids.slice(N - first.result.sent);
  check("★ 最早到点的先补（键名排在最后的那批）", earliest.every((id) => first.ids.has(id)) && first.ids.size === first.result.sent, `${first.ids.size}/${first.result.sent}`);

  const second = await round(now + 5 * 60_000);
  const deferred = ids.slice(0, N - first.result.sent);
  check("★ 下一轮先补上一轮顺延的", deferred.every((id) => second.ids.has(id)), `${deferred.filter((id) => !second.ids.has(id)).length} 条没补上`);
  check("第二轮同样守住额度", second.used < 1000 && second.result.errors === 0, JSON.stringify(second.result));
}

console.log("\n★ 重复提醒与通道策略");
{
  const { env, channel, recipients, pending } = makeEnv({ policy: { dedupeWindow: 3600 } });
  const msg = { title: "重复的告警", body: "一字不差", repeat: "5", id: "dup" };
  await deliver(env, channel, recipients, msg);
  await runReminders(env, pending("dup").nextAt);
  check("★ 通道开了去重：一模一样的补发照样送出（否则只会提醒一次）", pushesOf("dup").length === 2 && pushesOf("dup")[1]?.payload.reminder === "2");
  const again = await deliver(env, channel, recipients, msg);
  check("发送方自己重发一模一样的：照旧被去重压掉，也不重新排期", again.suppressed === true && again.repeat === undefined && pending("dup")?.count === 2);
}

console.log("\n★ 群组里的重复提醒");
{
  const { env, channel, recipients, pending } = makeEnv({ group: true });
  await deliver(env, channel, recipients, { body: "服务挂了", repeat: "5", id: "grp" });
  check("群组的重复消息仍用 .group（「我来处理」）", pushesOf("grp")[0]?.payload.aps.category === "pigeonNotification.group");
  check("两个人都收到", pushesOf("grp").length === 2);
  check("群组同样排上提醒", pending("grp")?.count === 1);
}

console.log("\n★ 认领之后的广播");
{
  const personal = makeEnv();
  await announceAck(personal.env, personal.channel, personal.recipients, "disk", "我");
  const mine = apns.at(-1)?.payload ?? { aps: { alert: {} } };
  // 正文不再是原消息标题：加密消息的标题在 App 里已经解密，传上来再广播就是明文泄露
  check("★ 个人通道：「已确认，不再提醒」，正文固定「一条消息」", mine.aps.alert.title === "已确认，不再提醒" && mine.aps.alert.body === "一条消息");
  check("带上认领广播自己的发出时刻", typeof mine.sent_at === "number");
  check("仍带 ack_by，App 据此把原消息标成已处理而不是另存一条", mine.ack_by === "我");
  check("原地替换原通知、静默", apns.at(-1)?.headers["apns-collapse-id"] === collapseOf(mine.channel_id, "disk") && mine.aps["interruption-level"] === "passive");
  const group = makeEnv({ group: true });
  // 旧的调用方式（多传一个标题）也不会把它带出去
  await announceAck(group.env, group.channel, group.recipients, "grp", "张三", "服务挂了");
  check("群组照旧：「张三 正在处理」", apns.at(-1)?.payload.aps.alert.title === "张三 正在处理");
  check("★ 广播里没有原消息的任何文字", !JSON.stringify(apns.at(-1)?.payload).includes("服务挂了"));
}


// ── 载荷预算：4KB 放不下时截短，截不动的拒收 ─────────────────────────

/** 字符串里有没有落单的代理项 —— 截在 emoji 中间就会这样 */
const hasLoneSurrogate = (text) => /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(text);
/** 真正发给 APNs 的字节数（fetch 桩截下来的是 JSON.parse 过的，再序列化回去量） */
const wireBytes = (payload) => Buffer.byteLength(JSON.stringify(payload), "utf8");

console.log("\n★ 载荷预算：fitPayload");
{
  const measure = (p) => payloadBytes(buildPayload(p, "pigeonNotification", { id: "chan0001", name: "我的告警" }));
  const small = { title: "磁盘满了", body: "剩余 3%" };
  const same = fitPayload(small, measure);
  check("放得下就原样不动", same.params === small && same.truncated.length === 0);

  const long = fitPayload({ title: "日志", body: "错".repeat(5000) }, measure);
  check("★ 5000 个汉字的正文截到预算以内", long.bytes <= PAYLOAD_BUDGET && measure(long.params) === long.bytes, String(long.bytes));
  check("截得不多不少：离预算不到一个字（3 字节）", PAYLOAD_BUDGET - long.bytes < 3, String(long.bytes));
  check("★ 末尾标上「…（已截断）」", long.params.body.endsWith(TRUNCATION_MARK));
  check("标题没动", long.params.title === "日志");
  check("报告截了哪个字段", long.truncated.join() === "body");
  check("中文正文大约还剩 1100 字以上", long.params.body.length > 1100, String(long.params.body.length));

  const md = fitPayload({ body: "正文", markdown: "m".repeat(6000) }, measure);
  check("★ 先截 markdown，正文不动", md.truncated.join() === "markdown" && md.params.body === "正文" && md.bytes <= PAYLOAD_BUDGET);

  const both = fitPayload({ title: "t".repeat(3000), subtitle: "s".repeat(3000), body: "b".repeat(3000) }, measure);
  check("★ 一个字段不够就按顺序接着截：正文 → 副标题 → 标题", both.bytes <= PAYLOAD_BUDGET && both.truncated.join() === "body,subtitle", both.truncated.join());
  check("正文截到只剩标记也照样截下一个", both.params.body === TRUNCATION_MARK && both.params.subtitle.endsWith(TRUNCATION_MARK));

  const escaped = fitPayload({ body: "\n\"".repeat(3000) }, measure);
  check("★ JSON 转义多出来的字节也算进去（换行、引号各占 2 字节）", escaped.bytes <= PAYLOAD_BUDGET && measure(escaped.params) <= PAYLOAD_BUDGET, String(escaped.bytes));

  const emoji = fitPayload({ body: "😀".repeat(2000) }, measure);
  check("★ 不会截出半个 emoji", !hasLoneSurrogate(emoji.params.body) && emoji.bytes <= PAYLOAD_BUDGET);

  const shortTitle = fitPayload({ title: "警", url: `https://example.com/${"x".repeat(5000)}` }, measure);
  check("比标记还短的字段不换成标记（换了反而更长）", shortTitle.params.title === "警" && shortTitle.truncated.length === 0);
  check("链接截不动：报告的字节数仍超预算，交给调用方拒收", shortTitle.bytes > PAYLOAD_BUDGET);

  // 服务端写的话带着本地化的键：loc 是正文的另一种说法，参数里又有一遍网址（网址监控的「%@\n连不上」，网址在正文、loc-args、顶层 url 各一遍）
  const siteAlert = (url) => ({
    title: "🔴 官网 掉线了", body: `${url}\n连不上`, url,
    loc: { title: ["🔴 %@ 掉线了", "官网"], body: ["%@\n连不上", url], durations: [null] },
  });
  const mid = siteAlert(`https://example.com/${"u".repeat(1700)}`);
  check("（前置）1700 字的网址：原样放不下", measure(mid) > PAYLOAD_BUDGET, String(measure(mid)));
  const midFit = fitPayload(mid, measure);
  check("★ 截正文之前先拿掉正文的本地化键：放得下，正文一字不截、不算截短，标题的键还在",
    midFit.bytes <= PAYLOAD_BUDGET && midFit.params.body === mid.body && midFit.truncated.length === 0 &&
    midFit.params.loc?.body === undefined && midFit.params.loc?.durations === undefined && midFit.params.loc?.title?.[0] === "🔴 %@ 掉线了",
    JSON.stringify({ bytes: midFit.bytes, truncated: midFit.truncated, loc: midFit.params.loc && Object.keys(midFit.params.loc) }));
  const midSent = buildPayload(midFit.params, "pigeonNotification");
  check("推出去的没有 loc-key、loc-args、loc_dur（App 显示中文正文），标题照样带键",
    midSent.aps.alert["loc-key"] === undefined && midSent.aps.alert["loc-args"] === undefined && midSent.loc_dur === undefined && midSent.aps.alert["title-loc-key"] === "🔴 %@ 掉线了");
  check("原来的参数没被改", mid.loc.body.length === 2 && mid.loc.durations.length === 1);
  const huge = siteAlert(`https://example.com/${"u".repeat(2200)}`);
  const hugeFit = fitPayload(huge, measure);
  check("★ 拿掉键还放不下（2200 字的网址）：接着截正文，照样送得出去，不会因为 loc-args 被拒",
    hugeFit.bytes <= PAYLOAD_BUDGET && hugeFit.truncated.join() === "body" && hugeFit.params.body.endsWith(TRUNCATION_MARK) && hugeFit.params.loc?.body === undefined,
    JSON.stringify({ bytes: hugeFit.bytes, truncated: hugeFit.truncated }));
  const titleOnly = fitPayload({ title: "🔴 官网 掉线了", body: "x".repeat(5000), loc: { title: ["🔴 %@ 掉线了", "官网"] } }, measure);
  check("只有标题带键、截的是正文：标题的键不动", titleOnly.params.loc?.title?.[0] === "🔴 %@ 掉线了" && titleOnly.truncated.join() === "body");
}

console.log("\n★ 载荷预算：投递");
{
  const { env, kv, channel, recipients } = makeEnv({ policy: { dedupeWindow: 3600 } });
  const before = Date.now();
  const report = await deliver(env, channel, recipients, { title: "构建日志", body: "错".repeat(5000), id: "log" });
  const sent = pushesOf("log")[0]?.payload ?? { aps: { alert: {} } };
  check("★ 正文 5000 个汉字照样送达", report.delivered === 1, JSON.stringify(report.warnings));
  check("★ 发给 APNs 的 payload 不超过 4096 字节", wireBytes(sent) <= APNS_PAYLOAD_LIMIT, String(wireBytes(sent)));
  check("★ payload 带 truncated=\"1\"，App 据此注明已截断", sent.truncated === "1");
  check("★ 报告 truncated，并用中文说明截了什么", report.truncated === true && report.warnings?.some((w) => w.includes("正文")), JSON.stringify(report.warnings));
  check("通知里的正文带截断标记", sent.aps.alert.body.endsWith(TRUNCATION_MARK));
  check("没截短的消息不带 truncated", (await deliver(env, channel, recipients, { body: "短", id: "short" })).truncated === undefined && pushesOf("short")[0]?.payload.truncated === undefined);
  check("★ 每条 payload 都带 sent_at（毫秒数字）", typeof sent.sent_at === "number" && sent.sent_at >= before && sent.sent_at <= Date.now(), String(sent.sent_at));

  const fields = reportFields(report, ["volume"]);
  check("响应公共字段：id、ignored、warnings、truncated", fields.id === "log" && fields.ignored[0] === "volume" && fields.warnings.length === 1 && fields.truncated === true, JSON.stringify(fields));
  check("没有提示时 warnings 是空数组，不是缺席", JSON.stringify(reportFields({ results: [], delivered: 1, messageId: "m" }).warnings) === "[]");

  // 网址监控的掉线告警：网址在正文、loc-args、顶层 url 里各一遍。网址很长（带签名、长查询串）时，
  // loc-args 截不动，原先整条被拒（告警被当成已发，就此丢了）。现在截正文之前先拿掉正文的键
  const siteDown = async (id, url) => {
    const report = await deliver(env, channel, recipients, {
      title: "🔴 官网 掉线了", body: `${url}\n连不上`, url, id,
      loc: { title: ["🔴 %@ 掉线了", "官网"], body: ["%@\n连不上", url] },
    });
    const sent = pushesOf(id)[0]?.payload ?? { aps: { alert: {} } };
    const detail = JSON.stringify({ delivered: report.delivered, rejection: report.rejection, bytes: wireBytes(sent), truncated: sent.truncated,
      keys: [sent.aps.alert["title-loc-key"], sent.aps.alert["loc-key"]], bodyEnd: sent.aps.alert.body?.slice(-12) });
    return { report, sent, detail };
  };
  const midUrl = `https://example.com/status?sig=${"s".repeat(1300)}`;
  const mid = await siteDown("site-mid", midUrl);
  check("★ 网址 1300 字：拿掉正文的键就放得下，正文一字不截、不算截短，标题的键还在", mid.report.delivered === 1 && mid.sent.aps.alert.body === `${midUrl}\n连不上` &&
    mid.sent.aps.alert["loc-key"] === undefined && mid.sent.aps.alert["title-loc-key"] === "🔴 %@ 掉线了" && mid.sent.truncated === undefined, mid.detail);
  const long = await siteDown("site-long", `https://example.com/status?sig=${"s".repeat(1700)}`);
  check("★ 网址 1700 字（原先整条被拒）：照样送达，正文截短、不带正文的键", long.report.delivered === 1 && !long.report.rejection &&
    long.sent.aps.alert["loc-key"] === undefined && long.sent.aps.alert["title-loc-key"] === "🔴 %@ 掉线了" && long.sent.aps.alert.body.endsWith(TRUNCATION_MARK) &&
    wireBytes(long.sent) <= APNS_PAYLOAD_LIMIT, long.detail);

  // 密文截不动
  const bigCipher = { ciphertext: "A".repeat(5000), iv: "aXZpdml2aXZpdml2", id: "enc" };
  const apnsBefore = apns.length;
  const dedupeKeys = () => [...kv.store.keys()].filter((k) => k.startsWith("dedupe:")).length;
  const dedupeBefore = dedupeKeys();
  const rejected = await deliver(env, channel, recipients, bigCipher);
  check("★ 密文超长：不推，报 413", rejected.delivered === 0 && rejected.rejection?.status === 413 && apns.length === apnsBefore, JSON.stringify(rejected.rejection));
  check("★ 报错写明当前字节数和上限", rejected.rejection?.bytes > PAYLOAD_BUDGET && rejected.rejection?.limit === PAYLOAD_BUDGET &&
    rejected.rejection.message.includes(String(rejected.rejection.bytes)) && rejected.rejection.message.includes(String(PAYLOAD_BUDGET)), rejected.rejection?.message);
  check("说的是「密文没法截短」", rejected.rejection?.message.includes("密文"));
  check("★ 被拒的内容不占去重窗口（通道开着去重）", dedupeKeys() === dedupeBefore && (await deliver(env, channel, recipients, bigCipher)).rejection?.status === 413);
  const smallCipher = await deliver(env, channel, recipients, { ciphertext: "A".repeat(2000), iv: "aXZpdml2aXZpdml2", id: "enc2" });
  check("放得下的密文照常推", smallCipher.delivered === 1 && pushesOf("enc2")[0]?.payload.ciphertext.length === 2000);
  check("密文从不被截", !pushesOf("enc2")[0]?.payload.truncated);

  // 免打扰那一版也要放得下
  const mutedMe = { ...me, prefs: { mutes: { chan0001: 0 } } };
  const both = makeEnv({ group: true });
  await deliver(both.env, both.channel, [mutedMe, teammate], { title: "t", body: "错".repeat(5000), id: "mutedlong" });
  const variants = pushesOf("mutedlong");
  check("★ 静默版和原样版都不超 4096 字节", variants.length === 2 && variants.every((v) => wireBytes(v.payload) <= APNS_PAYLOAD_LIMIT),
    variants.map((v) => wireBytes(v.payload)).join(","));
  check("两版截到同样的内容", variants[0]?.payload.aps.alert.body === variants[1]?.payload.aps.alert.body);
}

console.log("\n★ 重复提醒：截短之后才存，沿用发出时刻");
{
  const { env, channel, recipients, pending } = makeEnv();
  const report = await deliver(env, channel, recipients, { title: "一直报错", body: "错".repeat(5000), repeat: "5", id: "longrep" });
  const original = pushesOf("longrep")[0]?.payload ?? {};
  const rec = pending("longrep");
  check("排上了提醒", report.repeat?.id === "longrep" && rec !== null);
  check("★ 存的是截短之后的正文（和原消息一模一样）", rec?.params.body === original.aps?.alert?.body && rec?.params.body.endsWith(TRUNCATION_MARK));
  check("★ 记录带原消息的 sent_at 和截断标记", rec?.sentAt === original.sent_at && rec?.truncated === true, JSON.stringify({ sentAt: rec?.sentAt, truncated: rec?.truncated }));
  await runReminders(env, rec.nextAt);
  const second = pushesOf("longrep")[1]?.payload ?? {};
  check("★ 补发沿用原消息的 sent_at", second.reminder === "2" && second.sent_at === original.sent_at, `${second.sent_at} vs ${original.sent_at}`);
  check("★ 补发照样标 truncated（存下来的内容量不出截没截过）", second.truncated === "1");
  check("补发同样不超 4096 字节", wireBytes(second) <= APNS_PAYLOAD_LIMIT);

  // 旧记录没有 sentAt：按截止时刻倒推回原消息那一刻
  await deliver(env, channel, recipients, { body: "旧记录", repeat: "5", id: "legacy" });
  const legacy = pending("legacy");
  const { sentAt: _drop, ...oldShape } = legacy;
  env.PIGEON_KV.store.set("repeat:chan0001:legacy", JSON.stringify(oldShape));
  await runReminders(env, legacy.nextAt);
  const legacyReminder = pushesOf("legacy").at(-1)?.payload ?? {};
  check("★ 旧记录没存发出时刻：用记录创建的时刻（截止 − 一小时）", legacyReminder.reminder === "2" && legacyReminder.sent_at === legacy.until - REPEAT_WINDOW_MS,
    `${legacyReminder.sent_at} vs ${legacy.until - REPEAT_WINDOW_MS}`);
  check("旧记录补发不标 truncated", legacyReminder.truncated === undefined);
}

console.log("\n★ id 太长：响应里说清楚");
{
  const { env, channel, recipients } = makeEnv();
  const longId = "长".repeat(30);
  const withRepeat = await deliver(env, channel, recipients, { body: "l", repeat: "5", id: longId });
  check("★ 要求了重复提醒：警告「重复提醒未启用」", withRepeat.warnings?.some((w) => w.includes("64 字节") && w.includes("重复提醒未启用")), JSON.stringify(withRepeat.warnings));
  const plain = await deliver(env, channel, recipients, { body: "l", id: `${longId}x` });
  check("没要求重复：只提醒不会原地替换", plain.warnings?.length === 1 && !plain.warnings[0].includes("重复提醒") && plain.warnings[0].includes("替换"), JSON.stringify(plain.warnings));
  const fine = await deliver(env, channel, recipients, { body: "l", id: "ok-id" });
  check("正常的 id 没有警告", fine.warnings?.length === 0);
  const generated = await deliver(env, channel, recipients, { body: "没给 id" });
  check("没给 id 时回报服务端生成的 id", typeof generated.messageId === "string" && generated.messageId.length > 0 && reportFields(generated).id === generated.messageId);
}

console.log("\n★ 认领广播也带自己的 sent_at");
{
  const { env, channel, recipients } = makeEnv();
  const before = Date.now();
  await announceAck(env, channel, recipients, "m-ack", "我", "磁盘满了");
  const ack = apns.at(-1)?.payload ?? {};
  check("带 sent_at，是认领那一刻", typeof ack.sent_at === "number" && ack.sent_at >= before && ack.sent_at <= Date.now());
}

console.log("\n★ 不生效的参数");
{
  check("列出认得但不生效的参数", ignoredParams({ body: "b", badge: "3", call: "1", volume: "5", ttl: "60", action: "none" }).join() === "volume");
  check("★ call、ttl、action、markdown 现在生效了，不再列", ignoredParams({ body: "b", call: "1", ttl: "60", action: "none", markdown: "**m**" }).length === 0);
  check("★ badge 不再列进 ignored（接收方选了这个通道就生效，提示挪到 warnings）", !NOOP_PARAMS.includes("badge") && ignoredParams({ body: "b", badge: "3" }).length === 0);
  check("生效的参数不列", ignoredParams({ body: "b", level: "active", sound: "x", url: "https://a", soundUrl: "https://a/x.caf" }).length === 0);
  check("和通道默认值一样的不算这次请求带的", ignoredParams({ body: "b", volume: "1" }, { volume: "1" }).length === 0);
  check("覆盖了默认值的照样列出", ignoredParams({ body: "b", volume: "0" }, { volume: "1" }).join() === "volume");
  // 重要警告的音量（App 的 CriticalAlerts.volume：接收方 > 发送方 volume ÷ 10 > 0.8）：volume 只是列在 ignored 里，照样带在 payload 顶层，
  // Apple 批下来、App 打开总开关那天不用再改服务端就有发送方这一档。旧版 App 不认这个字段；aps 里照旧按时效性送
  const loud = buildPayload({ body: "b", level: "critical", volume: "5" }, "pigeonNotification");
  check("★ volume 照样带在 payload 顶层（App 批下来后照它定音量），aps 里不出现、照旧按时效性",
    loud.volume === "5" && loud.level === "critical" && loud.aps.volume === undefined && loud.aps["interruption-level"] === "time-sensitive",
    JSON.stringify(loud));
}

console.log("\n★ 请求体上限");
{
  const ch = { id: "chan1", name: "测试", ownerId: "acct1", memberIds: [], defaults: {} };
  const collect = (init) => {
    const req = new Request("https://nfo.im/key", { method: "POST", ...init });
    return collectParams(req, new URL(req.url), [], ch);
  };
  const tooBig = async (init) => {
    try {
      await collect(init);
      return false;
    } catch (err) {
      return err?.name === "BodyTooLarge" && err.message.includes("内容太长");
    }
  };
  const big = JSON.stringify({ body: "x".repeat(80 * 1024) });
  check("★ 80KB 的请求体 → BodyTooLarge（入口回 413）", await tooBig({ headers: { "content-type": "application/json" }, body: big }));
  // 没有 Content-Length 的分块上传：边读边数
  const stream = new ReadableStream({
    start(controller) {
      for (let i = 0; i < 20; i++) controller.enqueue(new TextEncoder().encode("y".repeat(8 * 1024)));
      controller.close();
    },
  });
  check("★ 没有 Content-Length 的流式请求体，读过 64KB 也停下", await tooBig({ body: stream, duplex: "half", headers: { "content-type": "text/plain" } }));
  const ok64 = await collect({ headers: { "content-type": "application/json" }, body: JSON.stringify({ body: "z".repeat(60 * 1024) }) });
  check("64KB 以内照常解析", ok64.body?.length === 60 * 1024);
  const form = await collect({ headers: { "content-type": "application/x-www-form-urlencoded" }, body: "title=%E6%A0%87%E9%A2%98&body=a+b" });
  check("表单照常解析（+ 是空格）", form.title === "标题" && form.body === "a b", JSON.stringify(form));
  const fd = new FormData();
  fd.set("title", "多部分");
  fd.set("body", "正文");
  const multi = await collect({ body: fd });
  check("multipart 表单照常解析", multi.title === "多部分" && multi.body === "正文", JSON.stringify(multi));
}

// ── 推送入口：一行 curl 就能推，不再静默丢内容 ─────────────────────────

/** 发一个请求给 collectRequest。init 里可以给 method、headers、body；query 写在 path 里 */
const collectFrom = (path, init = {}, pathText = [], channel = { defaults: {} }) => {
  const req = new Request(`https://nfo.im/key${path}`, { method: "POST", ...init });
  return collectRequest(req, new URL(req.url), pathText, channel);
};
const jsonBody = (body) => ({ headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const formBody = (body) => ({ headers: { "content-type": "application/x-www-form-urlencoded" }, body });
/** curl 把 UTF-8 原样塞进请求头；到服务端每个字节成了一个 Latin-1 字符 */
const asHeader = (text) => Buffer.from(text, "utf8").toString("latin1");

console.log("\n★ 正文别名补全：desp / msg / description，summary 当副标题");
{
  const p = async (body) => (await collectFrom("", jsonBody(body))).params;
  check("★ {title, msg}（常见面板的默认写法）：msg 当正文，正文完整", await (async () => {
    const r = await p({ title: "磁盘告警", msg: "剩余 3%" });
    return r.title === "磁盘告警" && r.body === "剩余 3%";
  })());
  check("desp 当正文", (await p({ title: "t", desp: "d" })).body === "d");
  check("description 当正文", (await p({ description: "d" })).body === "d");
  check("★ summary 当副标题", (await p({ body: "b", summary: "s" })).subtitle === "s");
  check("已有 subtitle 时 summary 不覆盖", (await p({ subtitle: "正式", summary: "别名" })).subtitle === "正式");
  check("几个别名同时出现：取先写的", (await p({ msg: "先", text: "后" })).body === "先");
  check("表单里的别名一样认", (await collectFrom("", formBody("title=t&desp=%E6%AD%A3%E6%96%87"))).params.body === "正文");
  check("query 里的别名一样认", (await collectFrom("?msg=q", { method: "GET" })).params.body === "q");
  check("★ 请求体里的别名压过 query 里的 body（请求体优先）", (await collectFrom("?body=旧", jsonBody({ text: "新" }))).params.body === "新");
}

console.log("\n★ 开关参数：true / false 统一成 1 / 0");
{
  const p = async (body) => (await collectFrom("", jsonBody(body))).params;
  check("★ isArchive: false → \"0\"（App 看的是「不等于 0」，原先照样存进历史）", (await p({ body: "b", isArchive: false })).isArchive === "0");
  check("★ autoCopy: true → \"1\"（App 看的是「等于 1」，原先不生效）", (await p({ body: "b", autoCopy: true })).autoCopy === "1");
  check("小写别名、yes 也认", (await collectFrom("?autocopy=yes&isarchive=NO", { method: "GET" })).params.autoCopy === "1");
  check("off → 0、on → 1", normalizeSwitch("off") === "0" && normalizeSwitch("On") === "1");
  check("delete: true → \"1\"", (await p({ id: "m", delete: true })).delete === "1");
  check("认不出的值原样留着，不瞎猜", normalizeSwitch("maybe") === "maybe");
  check("repeat 不是开关，分钟数原样", (await p({ body: "b", repeat: "10" })).repeat === "10");
  check("数字照收", (await p({ body: "b", badge: 3 })).badge === "3");
  check("★ 对象值不收，免得变成 [object Object]", (await p({ body: "b", url: { href: "x" } })).url === undefined);
}

console.log("\n★ 请求体原文当正文");
{
  const r1 = await collectFrom("", { headers: { "content-type": "text/plain" }, body: "磁盘满了\n" });
  check("★ text/plain：原文就是正文（去掉末尾换行）", r1.params.body === "磁盘满了" && r1.warnings.length === 0, JSON.stringify(r1));
  const r2 = await collectFrom("", { body: new TextEncoder().encode("没写类型") });
  check("没写 Content-Type：原文当正文", r2.params.body === "没写类型", JSON.stringify(r2));
  const r3 = await collectFrom("", formBody("磁盘满了"));
  check("★ curl -d \"磁盘满了\"（按表单发出、整句成了没有值的字段名）→ 正文", r3.params.body === "磁盘满了" && r3.warnings.length === 0, JSON.stringify(r3));
  check("没编码的原文取原样：+ 不变成空格", (await collectFrom("", formBody("1+1 等于 2"))).params.body === "1+1 等于 2");
  check("百分号编码的（--data-urlencode）解码", (await collectFrom("", formBody("CPU%20%E5%88%B0%E4%BA%86%2095%25"))).params.body === "CPU 到了 95%");
  check("★ 带 & 的一句话也整句收下", (await collectFrom("", formBody("磁盘满了&内存也满了"))).params.body === "磁盘满了&内存也满了");
  const r4 = await collectFrom("", formBody("title=t&foo=bar"));
  check("真正的表单照常按字段解析，不当原文", r4.params.title === "t" && r4.params.body === undefined);
  const r5 = await collectFrom("", jsonBody("JSON 字符串"));
  check("JSON 字符串当正文", r5.params.body === "JSON 字符串");
  const r6 = await collectFrom("", { headers: { "content-type": "application/json" }, body: "声称是 JSON 的一句话" });
  check("声称是 JSON、其实是一句话：当正文", r6.params.body === "声称是 JSON 的一句话" && r6.warnings.length === 0);
  const r7 = await collectFrom("", { headers: { "content-type": "application/json" }, body: '{"title": "写坏了' });
  check("★ 写坏的 JSON 不当正文推出去，给提示", r7.params.body === undefined && r7.warnings.some((w) => w.includes("不是合法的 JSON")), JSON.stringify(r7));
  const r8 = await collectFrom("", { headers: { "content-type": "text/plain;charset=UTF-8" }, body: JSON.stringify({ title: "t", body: "b" }) });
  check("★ fetch() 直接传 JSON 字符串（类型是 text/plain）：照样按字段解析", r8.params.title === "t" && r8.params.body === "b", JSON.stringify(r8));
  const r9 = await collectFrom("", jsonBody({ foo: "bar", data: { text: "嵌套的" } }));
  // 认不出正文的 JSON 按通用规则兜底（compat/generic.ts）：前几个字段排成「键：值」，并说一句
  check("★ 请求体不为空却一个字段都没认出来 → 按通用 JSON 推，并提示", r9.params.body === "foo：bar\ndata.text：嵌套的" && r9.warnings.some((w) => w.includes("没有认得的字段") && w.includes("通用 JSON")), JSON.stringify(r9));
  const r9b = await collectFrom("", jsonBody({}));
  check("空对象什么也取不出 → 仍是「没有认得的字段」", r9b.params.body === undefined && r9b.warnings.some((w) => w.includes("没有认得的字段") && !w.includes("通用 JSON")), JSON.stringify(r9b));
  const r10 = await collectFrom("", { headers: { "content-type": "application/xml" }, body: "<alert/>" });
  check("认不得的类型（xml）同样提示", r10.warnings.length === 1);
  check("空请求体不提示", (await collectFrom("", { headers: { "content-type": "application/json" }, body: "" })).warnings.length === 0);
  check("只带 level 之类的参数不提示（认出来了，只是不是正文）", (await collectFrom("", jsonBody({ level: "passive" }))).warnings.length === 0);
  const r11 = await collectFrom("?title=查询里的", { headers: { "content-type": "text/plain" }, body: "请求体里的" }, ["路径里的"]);
  check("★ 路径段仍然优先：/{key}/正文 压过请求体原文；query 的标题照留", r11.params.body === "路径里的" && r11.params.title === "查询里的");
  const fd = new FormData();
  fd.set("title", "多部分");
  fd.set("url", new Blob(["x"]), "a.txt");
  fd.set("msg", "正文");
  const r12 = await collectFrom("", { body: fd });
  check("multipart：别名照认，文件不当参数值", r12.params.title === "多部分" && r12.params.body === "正文" && r12.params.url === undefined, JSON.stringify(r12.params));
}

console.log("\n★ 通用请求头：Title、Priority、Tags、Click、Id");
{
  const h = (headers) => headerParams(new Headers(headers));
  check("★ 中文标题（curl 原样发的 UTF-8）还原成中文", h({ Title: asHeader("磁盘告警") }).title === "磁盘告警");
  check("=?UTF-8?B?…?= 也认", decodeHeaderValue(`=?UTF-8?B?${Buffer.from("磁盘告警").toString("base64")}?=`) === "磁盘告警");
  check("=?utf-8?Q?…?= 也认", decodeHeaderValue("=?utf-8?Q?=E7=A3=81=E7=9B=98_A?=") === "磁盘 A");
  check("纯 ASCII 原样", decodeHeaderValue("Disk full") === "Disk full");
  check("还原不了的原样返回", decodeHeaderValue("café") === "café");
  check("Priority 5 / max / urgent → timeSensitive（不到 critical）", h({ Priority: "5" }).level === "timeSensitive" && h({ Priority: "urgent" }).level === "timeSensitive");
  check("Priority 4 / high → timeSensitive", h({ Priority: "high" }).level === "timeSensitive");
  check("Priority 3 → active；1、2 → passive", h({ Priority: "3" }).level === "active" && h({ Priority: "1" }).level === "passive" && h({ Priority: "low" }).level === "passive");
  check("Priority 直接写级别名也行", h({ Priority: "timeSensitive" }).level === "timeSensitive");
  check("★ 浏览器按 HTTP 规范自带的 Priority: u=1, i 不当级别", h({ Priority: "u=1, i" }).level === undefined);
  const all = h({ Tags: "warning,prod", Click: "https://example.com/x", Id: "disk-1" });
  check("Tags → tags、Click → url、Id → id", all.tags === "warning,prod" && all.url === "https://example.com/x" && all.id === "disk-1", JSON.stringify(all));
  const r = await collectFrom("", { headers: { Title: asHeader("备份失败"), Priority: "4", "content-type": "text/plain" }, body: "磁盘满了" });
  check("★ curl -H \"Title: …\" -d \"正文\"：标题来自头、正文来自请求体", r.params.title === "备份失败" && r.params.body === "磁盘满了" && r.params.level === "timeSensitive", JSON.stringify(r.params));
  const r2 = await collectFrom("", { headers: { Title: "from-header", "content-type": "application/json" }, body: JSON.stringify({ title: "from-body" }) });
  check("请求体里的字段压过请求头", r2.params.title === "from-body");
}

console.log("\n★ markdown：正文是去掉记号的纯文字，原文另放");
{
  const lone = await collectFrom("", jsonBody({ markdown: "**磁盘满了**" }));
  check("★ 只给 markdown：正文是纯文字（锁屏上不露出 **），原文留在 markdown", lone.params.body === "磁盘满了" && lone.params.markdown === "**磁盘满了**", JSON.stringify(lone.params));
  check("这时 ignored 不列 markdown", !ignoredParams(lone.own).includes("markdown"));
  const both = await collectFrom("", jsonBody({ body: "正文", markdown: "**另一份**" }));
  check("★ 和 body 一起给：App 里显示 markdown，body 留作锁屏上的通知文字（旧版 App 只认它），也不列进 ignored", both.params.body === "正文" && both.params.markdown === "**另一份**" && !ignoredParams(both.own).includes("markdown"), JSON.stringify(both.params));
  const bothPayload = buildPayload(both.params, "c");
  check("★ 和 body 一起给：payload 里 aps 是发送方的 body，顶层 markdown 是原文、带 fmt=md", bothPayload.aps.alert.body === "正文" && bothPayload.markdown === "**另一份**" && bothPayload.fmt === "md", JSON.stringify(bothPayload));
  check("body 就是同一段 markdown 原文（MCP、加密工具会这样抄）：通知文字照样去掉记号", paramsFromJson({ body: "**同一段**", markdown: "**同一段**" }).body === "同一段");
  check("markdown 里没有记号：不另带原文，正文用它（以 markdown 为准）", paramsFromJson({ body: "正文", markdown: "纯文字" }).body === "纯文字" && paramsFromJson({ body: "正文", markdown: "纯文字" }).markdown === undefined);
  check("/push 的 JSON 同样", paramsFromJson({ device_key: "k", markdown: "m" }).body === "m");
  check("★ 原文里没有记号：不另带一份原文（省 payload），也就不带 fmt", paramsFromJson({ markdown: "纯文字" }).markdown === undefined && paramsFromJson({ markdown: "纯文字" }).body === "纯文字");
  const block = paramsFromJson({ markdown: "## 日报\n- [x] 部署\n- [ ] 回归\n> 注意 `a*b*c`\n[看板](https://x.example/d)" });
  check("★ 块级、行内的记号都去掉：标题、任务列表、引用、行内代码；链接留着地址（旧版 App 只认这份纯文字）", block.body === "日报\n☑ 部署\n☐ 回归\n注意 a*b*c\n看板（https://x.example/d）", JSON.stringify(block.body));
  check("只有一对空的代码围栏这种去完什么都不剩的：正文用原文，不当成没有内容", paramsFromJson({ markdown: "~~~\n~~~" }).body === "~~~\n~~~", JSON.stringify(paramsFromJson({ markdown: "~~~\n~~~" })));
  const payload = buildPayload(paramsFromJson({ markdown: "**磁盘满了**" }), "c");
  check("★ payload：aps 里是纯文字，顶层 markdown 是原文，带 fmt=md", payload.aps.alert.body === "磁盘满了" && payload.markdown === "**磁盘满了**" && payload.fmt === "md", JSON.stringify(payload));
  const subj = await collectFrom("", jsonBody({ subject: "签到", desp: "## 今日\n- 连续 **12** 天" }));
  check("★ {subject, desp}：desp 按 Markdown 读，subject 照样当标题", subj.params.title === "签到" && subj.params.body === "今日\n• 连续 12 天" && subj.params.markdown?.includes("**12**"), JSON.stringify(subj.params));
  check("没有 markdown 的不带 fmt", buildPayload({ body: "2*3*4" }, "c").fmt === undefined && buildPayload({ body: "2*3*4" }, "c").aps.alert.body === "2*3*4");
}

console.log("\n★ 这次请求自己带的（own），和通道默认值分开");
{
  const ch = { defaults: { title: "默认标题", level: "passive", call: "1" } };
  const r = await collectFrom("", jsonBody({ body: "正文" }), [], ch);
  check("推送用的参数合上了默认值", r.params.title === "默认标题" && r.params.level === "passive" && r.params.body === "正文");
  check("★ own 里只有这次请求带来的", r.own.title === undefined && r.own.body === "正文");
  check("默认值里的不生效参数不算这次请求带的", !ignoredParams(r.own).includes("call"));
  const md = await collectFrom("", jsonBody({ markdown: "m" }), [], { defaults: { body: "默认正文" } });
  check("只给 markdown 时，它压过默认正文", md.params.body === "m");
  const silent = await collectFrom("", jsonBody({ body: "b", call: "1" }), [], { defaults: { call: "1" } });
  check("默认值里的 call 照样合进来（它现在生效了）", silent.params.call === "1");
}

console.log("\n★ /push 的参数解析和路径式同一套");
{
  const p = paramsFromJson({ device_key: "k", device_keys: ["a"], title: { x: 1 }, text: "正文", autocopy: true, tags: ["warning", "prod"], extra: 1 });
  check("★ text 当正文（原先 /push 不认别名，推出一条 Empty Message）", p.body === "正文");
  check("小写 autocopy 规整成 autoCopy，true → 1", p.autoCopy === "1");
  check("tags 可以写成数组", p.tags === "warning,prod");
  check("对象值不收；device_key 不是推送参数", p.title === undefined && !("device_key" in p) && !("device_keys" in p) && !("extra" in p), JSON.stringify(p));
}

console.log("\n★ /push 收什么样的请求：和路径式同一套解析，key 在哪儿都认，绝不进正文");
{
  /** 发一个请求给 collectBatch（POST /push 的解析）。query 写在 path 里 */
  const batchFrom = (path, init = {}) => {
    const req = new Request(`https://nfo.im/push${path}`, { method: "POST", ...init });
    return collectBatch(req, new URL(req.url));
  };
  const noType = await batchFrom("", formBody(JSON.stringify({ device_key: "kA", title: "备份", body: "完成" })));
  check("★ curl -d '{…}' 不加 -H（按表单发出）：先看内容，照样按 JSON 读", noType.keys.join() === "kA" && noType.own.title === "备份" && noType.own.body === "完成" && noType.warnings.length === 0, JSON.stringify(noType));
  const bare = await batchFrom("", { body: new TextEncoder().encode(JSON.stringify({ device_key: "kA", body: "没写类型" })) });
  check("★ 没写 Content-Type 的 JSON", bare.keys.join() === "kA" && bare.own.body === "没写类型", JSON.stringify(bare));
  const plain = await batchFrom("", { headers: { "content-type": "text/plain;charset=UTF-8" }, body: JSON.stringify({ device_key: "kA", body: "fetch 直接传字符串" }) });
  check("★ text/plain 里装的 JSON", plain.keys.join() === "kA" && plain.own.body === "fetch 直接传字符串", JSON.stringify(plain));
  const form = await batchFrom("", formBody("device_key=kA&title=%E5%A4%87%E4%BB%BD&msg=done"));
  check("★ 表单：一个 key，别名照认", form.keys.join() === "kA" && form.own.title === "备份" && form.own.body === "done" && form.warnings.length === 0, JSON.stringify(form));
  const fd = new FormData();
  fd.set("device_key", "kA");
  fd.set("title", "多部分");
  fd.set("body", "正文");
  const multi = await batchFrom("", { body: fd });
  check("★ multipart", multi.keys.join() === "kA" && multi.own.title === "多部分" && multi.own.body === "正文", JSON.stringify(multi));
  const query = await batchFrom("?device_key=kQ&title=q", { headers: { "content-type": "text/plain" }, body: "磁盘满了" });
  check("★ key 写在 ?device_key=，请求体是一句话", query.keys.join() === "kQ" && query.own.title === "q" && query.own.body === "磁盘满了", JSON.stringify(query));
  const prec = await batchFrom("?title=q&subtitle=qs&level=passive&tags=a", {
    headers: { Title: "h", Subtitle: asHeader("头里的副标题"), Tags: "b", "content-type": "application/json" },
    body: JSON.stringify({ device_key: "k", title: "b" }),
  });
  check("★ 优先级：query < 请求头 < 请求体", prec.own.title === "b" && prec.own.subtitle === "头里的副标题" && prec.own.tags === "b" && prec.own.level === "passive", JSON.stringify(prec.own));

  check("splitKeys：逗号、空格、制表、换行都能分隔", splitKeys(" a,b\tc\r\nd ,, e").join() === "a,b,c,d,e");
  const str = await batchFrom("", jsonBody({ device_keys: "kA, kB kC\nkD,,kA", body: "x" }));
  check("★ device_keys 写成逗号、空格、换行分隔的一串；重复的去掉", str.keys.join() === "kA,kB,kC,kD", str.keys.join());
  const mixed = await batchFrom("?device_key=kQ&device_keys=kA", jsonBody({ device_key: "kB", device_keys: ["kA", "kB", "kC, kD"], body: "x" }));
  check("★ device_key、device_keys、地址上的合在一起，去重时留第一次出现的位置；地址上的排在后面", mixed.keys.join() === "kB,kA,kC,kD,kQ", mixed.keys.join());
  const repeated = await batchFrom("", formBody("device_keys=kA&device_keys=kB&device_key=kA&body=x"));
  check("★ 表单里重复写 device_keys", repeated.keys.join() === "kA,kB" && repeated.own.body === "x", JSON.stringify(repeated));
  const brackets = await batchFrom("", formBody("device_keys%5B%5D=kA&device_keys%5B%5D=kB&body=x"));
  check("★ 表单写成 device_keys[]", brackets.keys.join() === "kA,kB" && brackets.own.body === "x", JSON.stringify(brackets));
  const notStrings = await batchFrom("", jsonBody({ device_keys: [1, { k: "x" }, "kA"], body: "x" }));
  check("不是字符串的 key 不收", notStrings.keys.join() === "kA", notStrings.keys.join());

  const generic = await batchFrom("", jsonBody({ device_key: "kSecret1", deviceKey: "kSecret2", "device_keys[]": ["kSecret3"], foo: "bar" }));
  check("★ 通用 JSON 兜底：key 不进正文（device_key、deviceKey、device_keys[] 都先摘掉）",
    generic.own.body === "foo：bar" && !JSON.stringify(generic.own).includes("kSecret") && generic.keys.join() === "kSecret1,kSecret2,kSecret3", JSON.stringify(generic));
  const fields = await batchFrom("", jsonBody({ device_keys: ["kSecret1"], title: "备份失败", host: "nas" }));
  check("★ 有标题、其余字段排成正文：key 也不在里面", fields.own.title === "备份失败" && fields.own.body === "host：nas", JSON.stringify(fields.own));
  const formLeak = await batchFrom("", formBody("Device_Key=kSecret4&title=t"));
  check("表单里大小写不同的写法同样摘掉", formLeak.keys.join() === "kSecret4" && !JSON.stringify(formLeak.own).includes("kSecret"), JSON.stringify(formLeak));
  const onlyKey = await batchFrom("", jsonBody({ device_key: "k" }));
  check("只带 key（其余在请求头里）：不说「没有认得的字段」", onlyKey.warnings.length === 0 && Object.keys(onlyKey.own).length === 0, JSON.stringify(onlyKey));
  const pathLeak = await collectFrom("", jsonBody({ deviceKey: "kSecret9", foo: "bar" }));
  check("★ 路径式推送的请求体里混着 key：一样摘掉，不进正文", pathLeak.params.body === "foo：bar" && !JSON.stringify(pathLeak.params).includes("kSecret"), JSON.stringify(pathLeak.params));
  check("★ 路径式：表单类型里装的 JSON 也按 JSON 读（原先整段 JSON 原样推成正文）", (await collectFrom("", formBody(JSON.stringify({ title: "t", body: "b" })))).params.body === "b");
  // 嵌套的 key：顶层的摘掉了，通用 JSON 兜底往下排「键：值」时也要跳过（群组的 key 推出去，成员就能往只收不发的群里推）
  const nested = await batchFrom("", jsonBody({ device_key: "kSecretN", data: { device_key: "kSecretN", x: 1 } }));
  check("★ /push：嵌套在对象里的 device_key 不进正文", nested.keys.join() === "kSecretN" && nested.own.body === "data.x：1" && !JSON.stringify(nested.own).includes("kSecret"), JSON.stringify(nested.own));
  const nestedPath = await collectFrom("", jsonBody({ event: "x", meta: { device_key: "kSecretM", deviceKeys: ["kSecretM"], host: "nas" } }));
  check("★ 路径式：嵌套的 device_key、deviceKeys 不进正文", !JSON.stringify(nestedPath.params).includes("kSecret") && nestedPath.params.body?.includes("meta.host：nas"), JSON.stringify(nestedPath.params));
  const arrayPath = await collectFrom("", jsonBody([{ device_key: "kSecretA", status: "down" }]));
  check("★ 路径式：顶层数组第一项里的 device_key 不进推送", !JSON.stringify(arrayPath.params).includes("kSecret"), JSON.stringify(arrayPath.params));

  const array = await batchFrom("", jsonBody([{ device_key: "k", body: "x" }]));
  check("★ 顶层是数组：整个不收", array.rejected === BATCH_ARRAY && array.keys.length === 0, JSON.stringify(array));
  check("没写类型的数组同样不收", (await batchFrom("", formBody('[{"device_key":"k"}]'))).rejected === BATCH_ARRAY);
  check("路径式推送的数组照旧按通用 JSON 取", (await collectFrom("", jsonBody([{ title: "第一项", body: "x" }]))).params.title?.startsWith("第一项"));
  const broken = await batchFrom("", { headers: { "content-type": "application/json" }, body: '{"device_key": "k", ' });
  check("写坏的 JSON：取不出 key，提示照旧", broken.keys.length === 0 && broken.warnings.some((w) => w.includes("不是合法的 JSON")), JSON.stringify(broken));
}

console.log("\n★ Markdown 第一行的「# 标题」：合上默认值之后仍没有标题，就提成标题，原文和正文里都去掉这一行");
{
  const none = { defaults: {} };
  const md = (markdown, extra = {}, channel = none) => withDefaults(channel, paramsFromJson({ markdown, ...extra }));
  const a = md("# 部署完成\n\n- 用时 **3** 分钟\n- 版本 v2.3");
  check("★ 一级标题提成标题；markdown 原文和正文里都没有这一行（新旧 App 都不显示两遍）",
    a.title === "部署完成" && a.markdown === "- 用时 **3** 分钟\n- 版本 v2.3" && a.body === "• 用时 3 分钟\n• 版本 v2.3", JSON.stringify(a));
  const payload = buildPayload(a, "c");
  check("payload：aps 的标题是它，正文从下一行起，原文另放、带 fmt=md", payload.aps.alert.title === "部署完成" && payload.aps.alert.body.startsWith("• 用时") && payload.markdown.startsWith("- 用时") && payload.fmt === "md", JSON.stringify(payload));
  const withDefault = md("# 部署完成\n正文 **粗**", {}, { defaults: { title: "默认标题" } });
  check("★ 通道设了默认标题：以默认标题为准，「# …」照旧留在原文里", withDefault.title === "默认标题" && withDefault.markdown === "# 部署完成\n正文 **粗**" && withDefault.body === "部署完成\n正文 粗", JSON.stringify(withDefault));
  const otherDefaults = md("# 部署完成\n正文 **粗**", {}, { defaults: { level: "passive" } });
  check("★ 通道有默认值、但没有默认标题：照样提", otherDefaults.title === "部署完成" && otherDefaults.level === "passive" && otherDefaults.body === "正文 粗", JSON.stringify(otherDefaults));
  const h2 = md("## Summary\n- a");
  check("★ 「## 」不提（AI、CI 的报告常这样开头）", h2.title === undefined && h2.markdown === "## Summary\n- a", JSON.stringify(h2));
  const titled = md("# 一级\n正文 **粗**", { title: "自己写的标题" });
  check("请求自己带了标题：不动", titled.title === "自己写的标题" && titled.markdown.startsWith("# 一级"), JSON.stringify(titled));
  const plainBody = withDefaults(none, paramsFromJson({ body: "# 3 号机\n离线" }));
  check("★ 纯文字的 body 不猜", plainBody.title === undefined && plainBody.body === "# 3 号机\n离线", JSON.stringify(plainBody));
  const sealed = withDefaults(none, { ciphertext: "eA", iv: "aXY" });
  check("★ 加密的不动", sealed.title === undefined && sealed.body === undefined && sealed.ciphertext === "eA", JSON.stringify(sealed));
  const sealedMd = withDefaults(none, { ciphertext: "eA", iv: "aXY", markdown: "# 不提\n内容 **x**" });
  check("带着密文的一律不提", sealedMd.title === undefined && sealedMd.markdown === "# 不提\n内容 **x**", JSON.stringify(sealedMd));
  const only = md("# 只有标题");
  check("★ 整条只有一个标题：正文就用标题，不推空正文", only.title === "只有标题" && only.body === "只有标题" && only.markdown === undefined, JSON.stringify(only));
  const ownBody = md("# 周报\n本周 **3** 件", { body: "周报\n本周 3 件（纯文字版）" });
  check("★ 发送方另写的纯文字版：和标题一样的第一行也去掉", ownBody.title === "周报" && ownBody.body === "本周 3 件（纯文字版）" && ownBody.markdown === "本周 **3** 件", JSON.stringify(ownBody));
  const ownOther = md("# 周报\n本周 **3** 件", { body: "旧版 App 看这句" });
  check("发送方的纯文字版第一行不是标题：原样留着", ownOther.title === "周报" && ownOther.body === "旧版 App 看这句", JSON.stringify(ownOther));
  const inline = md("# **v2.3** 上线了 ##\n细节");
  check("标题里的记号去掉，收尾的 # 不要", inline.title === "v2.3 上线了" && inline.body === "细节", JSON.stringify(inline));
  check("「#标签」（# 后面没有空白）不是标题", md("#标签 不是标题\n- a").title === undefined);
  const blank = md("\n\n# 前面有空行\n正文 *斜*");
  check("前面的空行不算", blank.title === "前面有空行" && blank.markdown === "正文 *斜*", JSON.stringify(blank));
  check("撤回不动", withDefaults(none, { delete: "1", id: "x", markdown: "# t\nb **c**" }).title === undefined);
  const subtitled = md("# 部署\n正文 **粗**", { subtitle: "生产" });
  check("有副标题、没标题：照样提", subtitled.title === "部署" && subtitled.subtitle === "生产", JSON.stringify(subtitled));
  const desp = await collectFrom("", jsonBody({ desp: "# 签到成功\n- 连续 **12** 天" }));
  check("★ desp（按 Markdown 读的正文）同样", desp.params.title === "签到成功" && desp.params.body === "• 连续 12 天" && !desp.own.title, JSON.stringify(desp.params));
  const viaPath = await collectFrom(`?markdown=${encodeURIComponent("# 路径式\n**正文**")}`, { method: "GET" });
  check("路径式（query）同样", viaPath.params.title === "路径式" && viaPath.params.body === "正文", JSON.stringify(viaPath.params));

  // 发版说明（conventional-changelog、semantic-release）的大版本常以带链接的一级标题开头：网址不进锁屏标题
  const changelog = md("# [2.0.0](https://github.com/acme/app/compare/v1.9.0...v2.0.0) (2026-12-01)\n### Features\n- 新功能");
  check("★ 标题里的链接只留文字，网址不进标题", changelog.title === "2.0.0 (2026-12-01)" && changelog.markdown === "### Features\n- 新功能", JSON.stringify(changelog));
  check("链接整个就是标题：只留文字", md("# [发布](https://x.y)\n正文").title === "发布");
  check("图片只留说明文字", md("# ![logo](https://x.y/a.png) 发版\n正文").title === "logo 发版");
  check("「# C#」末尾的 # 前面没空白：是标题的一部分", md("# C#\n正文").title === "C#");
  check("「# ###」只有收尾的 #：空标题，不提", md("# ###\n正文").title === undefined);
  check("收尾的 # 后面还有空格也去掉", md("# 发版 ##   \n正文").title === "发版");
  const longLine = `# ${"长".repeat(400)}\n正文`;
  check("超过 300 字的一行不当标题，原文不动", md(longLine).title === undefined && md(longLine).markdown === longLine);

  // 原先的正则 /(.*?)(?:[ \t]+#+)?[ \t]*$/ 回溯是平方级的：「# a」加一长串空格再加一个字，60 KB 要几秒 CPU。
  // 大陆的 Node 服务是单进程，一个这样的请求就能卡住所有人的推送
  const timed = (markdown) => {
    const started = performance.now();
    withDefaults(none, paramsFromJson({ markdown }));
    return performance.now() - started;
  };
  for (const [label, line] of [
    ["60 KB「# a␠…␠b」", `# a${" ".repeat(60_000)}b`],
    ["200 KB「# a␠…␠b」", `# a${" ".repeat(200_000)}b`],
    ["60 KB「# [[[…」", `# ${"[".repeat(60_000)}`],
    ["60 KB「# ##…#x」", `# ${"# ".repeat(30_000)}x`],
  ]) {
    timed(line);
    const ms = Math.min(timed(line), timed(line));
    check(`★ 第一行 ${label}：不回溯，${ms.toFixed(1)} ms < 50 ms`, ms < 50, `${ms} ms`);
  }
}

console.log("\n★ 一级标题：和 App 共用的样例（test/fixtures/h1-headings.json，App 的 NotificationHeadlineTests 读同一份）");
{
  // 明文由这里提、密文由 App 解开后提（NotificationText.promotingHeading）：同一段 Markdown 两边的标题、正文要一样
  const cases = JSON.parse(readFileSync(new URL("./fixtures/h1-headings.json", import.meta.url), "utf8"));
  check("样例读得到", cases.length >= 20, String(cases.length));
  for (const c of cases) {
    const r = withDefaults({ defaults: {} }, paramsFromJson({ markdown: c.markdown }));
    const same = c.title === null ? r.title === undefined : r.title === c.title && r.body === c.body;
    check(`${c.note}`, same, JSON.stringify({ markdown: c.markdown, title: r.title, body: r.body }));
  }
}

console.log("\n★ 请求头 Subtitle");
{
  check("★ Subtitle 头 → 副标题，中文还原", headerParams(new Headers({ Subtitle: asHeader("生产环境") })).subtitle === "生产环境");
  const r = await collectFrom("", { headers: { Title: "t", Subtitle: "s", "content-type": "text/plain" }, body: "正文" });
  check("路径式推送认 Subtitle 头", r.params.subtitle === "s" && r.params.title === "t" && r.params.body === "正文", JSON.stringify(r.params));
}

console.log("\n★ 来源名（withSource）：通知上的「来自」");
{
  check("★ 用了发送令牌：令牌名优先", withSource({ from: "NAS" }, "GitHub").from === "NAS");
  check("没用令牌：写来源名", withSource({ credentialScope: "personal" }, "Uptime Kuma").from === "Uptime Kuma");
  check("去掉控制字符、截到 20 个字", withSource({}, `a\u0000b\nc${"长".repeat(30)}`).from === `a b c${"长".repeat(15)}`, withSource({}, `a\u0000b\nc${"长".repeat(30)}`).from);
  check("没有来源、或者只有空白：不写", withSource({}).from === undefined && withSource({}, "  ").from === undefined);
}

console.log("\n★ 限流提醒：只给创建者，每小时一次");
{
  const { env, kv, channel } = makeEnv({ group: true });
  const asked = [];
  const deny = { ...env, RL_PUSH: { limit: async ({ key }) => (asked.push(key), { success: false }) } };
  const before = apns.length;
  check("超限 → 不放行", !(await allowPush(deny, channel, [me, teammate])));
  check("★ 按通道 id 计（push:{id}），不按 key —— 换 key 额度不清零", asked[0] === "push:chan0001");
  const notices = apns.slice(before);
  check("★ 只提醒创建者，群成员不打扰", notices.length === 1 && notices[0].url.endsWith(me.devices[0].token), JSON.stringify(notices.map((n) => n.url)));
  check("提醒说清楚是哪个通道、怎么办", notices[0]?.payload.aps.alert.title.includes("推送太频繁") && notices[0]?.payload.aps.alert.body.includes("我的告警"));
  check("提醒归在这个通道下，带 sent_at", notices[0]?.payload.channel_id === "chan0001" && typeof notices[0]?.payload.sent_at === "number");
  check("标记一小时后自动过期", kv.ttl.get("rlnote:chan0001") === 3600);
  await allowPush(deny, channel, [me, teammate]);
  check("★ 一小时内再超限不再提醒", apns.length === before + 1);
  check("没超限 → 放行、不提醒", (await allowPush({ ...env, RL_PUSH: { limit: async () => ({ success: true }) } }, channel, [me])) && apns.length === before + 1);
  check("限流服务自己出错 → 放行", await allowPush({ ...env, RL_PUSH: { limit: async () => { throw new Error("down"); } } }, channel, [me]));
  check("没配限流绑定（本地、自建）→ 放行", await allowPush(env, channel, [me]));

  const quiet = makeEnv();
  const mutedMe = { ...me, prefs: { mutes: { chan0001: 0 } } };
  await allowPush({ ...quiet.env, RL_PUSH: { limit: async () => ({ success: false }) } }, quiet.channel, [mutedMe]);
  check("创建者给这个通道开了免打扰：提醒静默送达", apns.at(-1)?.payload.aps["interruption-level"] === "passive" && apns.at(-1)?.payload.aps.sound === undefined);
}

console.log("\n★ 查不存在的 key：按来源 IP 计数");
{
  const asked = [];
  const env = { RL_IP: { limit: async ({ key }) => (asked.push(key), { success: false }) } };
  const withIp = new Request("https://nfo.im/x", { headers: { "cf-connecting-ip": "203.0.113.5" } });
  check("超了 → 不放行", !(await allowKeyMiss(env, withIp)));
  check("★ 键是 nokey:{ip}", asked[0] === "nokey:203.0.113.5");
  check("没有来源 IP（本地开发）不计", (await allowKeyMiss(env, new Request("https://nfo.im/x"))) && asked.length === 1);
}

// ── 撤回、认领的生命周期、去重、重复提醒的上限 ────────────────────────

console.log("\n★ 撤回：什么算撤回、要带什么");
{
  check("delete=1 是撤回", isRetraction({ delete: "1" }) && !isRetraction({ delete: "0" }) && !isRetraction({}));
  check("★ 撤回带着 id 就算有内容：不必再给标题正文", hasContent({ id: "m", delete: "1" }));
  check("撤回没带 id 不算（入口另回 400 说清楚）", !hasContent({ delete: "1", title: "t" }));
  check("★ 通道默认值里的 delete 不算：撤回针对某一条，不能每条推送都成了撤回",
    withDefaults({ defaults: { delete: "1", sound: "a.caf" } }, { body: "b" }).delete === undefined &&
    withDefaults({ defaults: { delete: "1", sound: "a.caf" } }, { body: "b" }).sound === "a.caf");
  check("这次请求自己带的 delete 照算", withDefaults({ defaults: {} }, { id: "m", delete: "1" }).delete === "1");
}

console.log("\n★ 撤回：投递");
{
  const { env, kv, channel, recipients, pending } = makeEnv({ policy: { dedupeWindow: 3600 } });
  const before = apns.length;
  const noId = await deliver(env, channel, recipients, { delete: "1" });
  check("★ 没带 id → 拒 400「撤回要带上原消息的 id」，一条都不推", noId.rejection?.status === 400 && noId.rejection.message === RETRACT_NEEDS_ID && apns.length === before, JSON.stringify(noId));

  await deliver(env, channel, recipients, { title: "口令", body: "482910", repeat: "5", id: "oops" });
  kv.store.set("ack:chan0001:oops", JSON.stringify({ accountId: "acct0001", name: "我", at: Date.now() }));
  const dedupeKeys = () => [...kv.store.keys()].filter((k) => k.startsWith("dedupe:")).length;
  const dedupeBefore = dedupeKeys();
  const t0 = Date.now();
  // 推送条数记在 stat:，每个实例最多 60 秒落一次盘（见 db.ts recordPushStat）：上面那条刚落过盘。
  // 把钟拨过这一分钟再撤回 —— 撤回要是被算成一条，这一次就会写进 stat:，看得出来
  const statCount = () => JSON.parse(kv.store.get("stat:chan0001") ?? "null")?.count;
  const countBefore = statCount();
  const realNow = Date.now;
  Date.now = () => realNow() + 61_000;
  let report;
  try {
    report = await deliver(env, channel, recipients, { id: "oops", delete: "1", title: "别推这个标题", level: "timeSensitive" });
  } finally {
    Date.now = realNow;
  }
  const sent = apns.at(-1) ?? { payload: { aps: {} }, headers: {} };
  check("★ 送达，报告 retracted 和 id", report.delivered === 1 && report.retracted === true && report.messageId === "oops", JSON.stringify(report));
  check("★ 普通通知，和原消息同一个 collapse-id：锁屏上的原通知原地换掉", sent.headers["apns-push-type"] === "alert" && sent.headers["apns-collapse-id"] === collapseOf(sent.payload.channel_id, "oops"));
  check("★ payload 带 delete、id、channel_id、sent_at", sent.payload.delete === "1" && sent.payload.id === "oops" && sent.payload.channel_id === "chan0001" &&
    typeof sent.payload.sent_at === "number" && sent.payload.sent_at >= t0, JSON.stringify(sent.payload));
  check("★ 显示「此消息已撤回」、静默；请求里的标题和级别都不用", sent.payload.aps.alert?.title === RETRACTED_TITLE && sent.payload.aps["interruption-level"] === "passive" &&
    !JSON.stringify(sent.payload).includes("别推这个标题"));
  check("★ 同 id 的重复提醒撤掉", pending("oops") === null);
  check("★ 同 id 的认领记录清掉", !kv.store.has("ack:chan0001:oops"));
  check("不算一条新消息：通道推送条数不变", countBefore >= 1 && statCount() === countBefore, `${countBefore} → ${statCount()}`);
  const again = await deliver(env, channel, recipients, { id: "other", delete: "1" });
  const twice = await deliver(env, channel, recipients, { id: "oops", delete: "1" });
  check("★ 通道开着去重：连着几条撤回（文案一模一样）都推出去", again.delivered === 1 && twice.delivered === 1 && !twice.suppressed);
  check("撤回不写去重记录", dedupeKeys() === dedupeBefore);

  const longId = "长".repeat(30);
  const long = await deliver(env, channel, recipients, { id: longId, delete: "1" });
  check("id 超过 64 字节：照推（App 历史里照样删），提示锁屏上的替换不掉", long.delivered === 1 && apns.at(-1)?.headers["apns-collapse-id"] === undefined &&
    long.warnings?.some((w) => w.includes("64 字节")), JSON.stringify(long.warnings));
  const huge = await deliver(env, channel, recipients, { id: "x".repeat(5000), delete: "1" });
  check("id 大到 4KB 都放不下 → 413，不推", huge.rejection?.status === 413 && huge.delivered === 0);

  kv.store.set("ack:chan0001:nodev", JSON.stringify({ accountId: "acct0001", name: "我", at: 1 }));
  await deliver(env, channel, [{ ...me, devices: [] }], { id: "nodev", delete: "1" });
  check("一台设备都没有：提醒和认领照样清", !kv.store.has("ack:chan0001:nodev"));
}

console.log("\n★ 撤回：群组");
{
  const { env, channel } = makeEnv({ group: true });
  const mutedMe = { ...me, prefs: { mutes: { chan0001: 0 } } };
  await deliver(env, channel, [mutedMe, teammate], { id: "g-oops", delete: "1" });
  const both = pushesOf("g-oops");
  check("★ 每个人都收到，开了免打扰的也一样（它本来就不响）", both.length === 2 && both.every((p) => p.payload.aps["interruption-level"] === "passive"));
  check("★ 不带「我来处理」按钮", both.every((p) => p.payload.aps.category === "pigeonNotification"));
}

console.log("\n★ 认领只管这一次：恢复之后再触发，重新提醒");
{
  const { env, kv, channel, recipients, pending } = makeEnv({ group: true });
  const ackKey = "ack:chan0001:disk";
  await deliver(env, channel, recipients, { title: "磁盘满了", repeat: "5", id: "disk", status: "firing" });
  kv.store.set(ackKey, JSON.stringify({ accountId: "acct0002", name: "同事", at: Date.now() }));

  // Grafana 这类会按间隔把仍在进行的告警再推一遍
  await deliver(env, channel, recipients, { title: "磁盘满了", repeat: "5", id: "disk", status: "firing" });
  check("★ 同一次触发的重发：认领记录留着", kv.store.has(ackKey));
  let round = await runReminders(env, pending("disk").nextAt);
  check("★ 已经有人在处理：重发排上的提醒照样停下，不再吵他", round.sent === 0 && round.stopped === 1 && pending("disk") === null);
  await deliver(env, channel, recipients, { title: "磁盘满了", id: "disk" });
  check("没写 status 的重发同样不清", kv.store.has(ackKey));

  await deliver(env, channel, recipients, { title: "磁盘恢复", id: "disk", status: "resolved" });
  check("★ 推来 status=resolved：认领记录清掉", !kv.store.has(ackKey));

  await deliver(env, channel, recipients, { title: "磁盘又满了", repeat: "5", id: "disk", status: "firing" });
  const before = pushesOf("disk").length;
  round = await runReminders(env, pending("disk").nextAt);
  // 群里两个人，每次补发推两台设备
  check("★ 再次触发：重复提醒照常补发（原先第一轮就被当成「已认领」撤掉）", round.sent === 1 && pushesOf("disk").length === before + 2 && pending("disk")?.count === 2,
    `${round.sent} ${pushesOf("disk").length - before}`);

  kv.store.set("ack:chan0001:other", JSON.stringify({ accountId: "acct0002", name: "同事", at: 1 }));
  await deliver(env, channel, recipients, { title: "别的恢复", id: "another", status: "resolved" });
  check("只清同一个 id 的", kv.store.has("ack:chan0001:other"));
}

console.log("\n★ 去重：状态和 id 算进去，「已恢复」不去重");
{
  const { env, channel, recipients } = makeEnv({ policy: { dedupeWindow: 3600 } });
  const firing = await deliver(env, channel, recipients, { title: "CPU 高", body: "95%", id: "cpu", status: "firing" });
  const resolved = await deliver(env, channel, recipients, { title: "CPU 高", body: "95%", id: "cpu", status: "resolved" });
  check("★ 文案一模一样的 firing 和 resolved 都送达", firing.delivered === 1 && resolved.delivered === 1 && !resolved.suppressed);
  const resolvedAgain = await deliver(env, channel, recipients, { title: "CPU 高", body: "95%", id: "cpu", status: "resolved" });
  check("★ 「已恢复」再来一遍也不去重", resolvedAgain.delivered === 1);
  const otherId = await deliver(env, channel, recipients, { title: "CPU 高", body: "95%", id: "cpu2", status: "firing" });
  check("★ 文案一样、id 不同：是另一件事，照推", otherId.delivered === 1);
  const sameAgain = await deliver(env, channel, recipients, { title: "CPU 高", body: "95%", id: "cpu2", status: "firing" });
  check("同 id、同内容、同状态：照旧去重", sameAgain.suppressed === true);
  const anon1 = await deliver(env, channel, recipients, { title: "没给 id" });
  const anon2 = await deliver(env, channel, recipients, { title: "没给 id" });
  check("★ 没给 id 的：服务端补的 id 每条都不一样，但不算进去重，照旧压掉", anon1.delivered === 1 && anon2.suppressed === true);

  apnsStatus = 500;
  const failed = await deliver(env, channel, recipients, { title: "主库连不上", id: "db" });
  apnsStatus = 200;
  const retried = await deliver(env, channel, recipients, { title: "主库连不上", id: "db" });
  check("★ 一台都没送到：去重标记撤掉，发送方在窗口内的重试照推（原先被当成重复吞掉，告警就此丢了）",
    failed.delivered === 0 && !failed.suppressed && retried.delivered === 1 && !retried.suppressed,
    JSON.stringify({ failed: failed.delivered, retried: retried.delivered, suppressed: retried.suppressed }));
  const afterSuccess = await deliver(env, channel, recipients, { title: "主库连不上", id: "db" });
  check("送到之后再来一样的：照旧去重", afterSuccess.suppressed === true);
}

console.log("\n★ 重复提醒的上限：每个通道 10 条");
{
  const { env, kv, channel, recipients, pending } = makeEnv();
  const slots = () => [...kv.store.keys()].filter((k) => k.startsWith("rptslot:"));
  for (let i = 0; i < MAX_REPEATS_PER_CHANNEL; i++) await deliver(env, channel, recipients, { body: `告警 ${i}`, repeat: "5", id: `cap${i}` });
  check("前 10 条都排上了", Array.from({ length: MAX_REPEATS_PER_CHANNEL }, (_, i) => pending(`cap${i}`)).every(Boolean));
  const slot0 = "rptslot:acct0001:chan0001:cap0";
  check("★ 每条一个占位 rptslot:{创建者}:{通道}:{id}，不含内容，截止时刻在 metadata 里",
    slots().length === 10 && kv.store.get(slot0) === "" && kv.meta.get(slot0)?.until === pending("cap0").until, JSON.stringify([...kv.meta.entries()][0]));
  check("占位到截止时刻自己过期", kv.ttl.get(slot0) >= 60 && kv.ttl.get(slot0) <= REPEAT_WINDOW_MS / 1000 + 1, String(kv.ttl.get(slot0)));
  check("★ 提醒记录记下创建者", pending("cap0")?.ownerId === "acct0001");

  const over = await deliver(env, channel, recipients, { body: "第 11 条", repeat: "5", id: "cap10" });
  const sent = pushesOf("cap10")[0]?.payload ?? { aps: {} };
  check("★ 第 11 条照常送达", over.delivered === 1);
  check("★ 只是不排提醒：payload 不带 repeat、不用 .remind", pending("cap10") === null && over.repeat === undefined && sent.repeat === undefined && sent.aps.category === "pigeonNotification", JSON.stringify(sent));
  check("★ 响应说明：repeat_skipped=channel_limit，warnings 写明上限", over.repeatSkipped === "channel" && reportFields(over).repeat_skipped === "channel_limit" &&
    over.warnings?.some((w) => w.includes("重复提醒没排上") && w.includes(String(MAX_REPEATS_PER_CHANNEL))), JSON.stringify(over.warnings));
  check("没排上的不占位", slots().length === 10);

  const update = await deliver(env, channel, recipients, { body: "cap3 更新", repeat: "5", id: "cap3" });
  check("★ 已经在响的同一个 id 再推一版：不算多占一条，照常排", update.repeat?.id === "cap3" && pending("cap3")?.params.body === "cap3 更新" && slots().length === 10);

  const round = await runReminders(env, pending("cap1").nextAt);
  check("满额时到点的补发照常：上限只挡新排的", round.sent >= 1 && pushesOf("cap1").at(-1)?.payload.reminder === "2" && pushesOf("cap1").at(-1)?.payload.repeat === "5");

  check("撤掉一条（认领、恢复都走这里）", await cancelRepeat(env, "chan0001", "cap0"));
  check("★ 占位随之腾出", !kv.store.has(slot0) && slots().length === 9);
  const freed = await deliver(env, channel, recipients, { body: "腾出来了", repeat: "5", id: "cap11" });
  check("★ 腾出之后新的一条排得上", freed.repeat?.id === "cap11" && freed.repeatSkipped === undefined);

  await deliver(env, channel, recipients, { body: "恢复", id: "cap5", status: "resolved" });
  check("推 status=resolved 结束一条，占位同样腾出", !kv.store.has("rptslot:acct0001:chan0001:cap5"));
}

console.log("\n★ 重复提醒的上限：同一个人名下 30 条");
{
  const { env, kv, recipients } = makeEnv();
  const mine = [1, 2, 3, 4].map((n) => ({ id: `chanA${n}xx`, key: `keyA${n}xxxxxxx`, name: `通道${n}`, ownerId: "acct0001", memberIds: [], createdAt: 0, count: 0 }));
  for (const c of mine) kv.store.set(`chan:${c.id}`, JSON.stringify(c));
  for (const c of mine.slice(0, 3)) {
    for (let i = 0; i < MAX_REPEATS_PER_CHANNEL; i++) await deliver(env, c, recipients, { body: `${c.name} ${i}`, repeat: "5", id: `a${i}` });
  }
  const fourth = await deliver(env, mine[3], recipients, { body: "第 31 条", repeat: "5", id: "a0" });
  check("★ 三个通道各 10 条：第四个通道的第一条也排不上", fourth.delivered === 1 && fourth.repeatSkipped === "account" && fourth.repeat === undefined, JSON.stringify(fourth));
  check("响应写明是整个账号的上限", reportFields(fourth).repeat_skipped === "account_limit" && fourth.warnings?.some((w) => w.includes(String(MAX_REPEATS_PER_ACCOUNT))));
  const theirs = { id: "chanB1xx", key: "keyB1xxxxxxx", name: "别人的", ownerId: "acct0002", memberIds: [], createdAt: 0, count: 0 };
  kv.store.set(`chan:${theirs.id}`, JSON.stringify(theirs));
  const other = await deliver(env, theirs, [teammate], { body: "别人的告警", repeat: "5", id: "b0" });
  check("★ 别人的通道不受影响", other.repeat?.id === "b0" && kv.store.has("repeat:chanB1xx:b0"));
}

console.log("\n★ 重复提醒的占位：过期、结束、出错");
{
  const { env, kv, channel, recipients, pending } = makeEnv();
  for (let i = 0; i < MAX_REPEATS_PER_CHANNEL; i++) await kv.put(`rptslot:acct0001:chan0001:old${i}`, "", { metadata: { until: Date.now() - 1 } });
  const fresh = await deliver(env, channel, recipients, { body: "x", repeat: "5", id: "fresh" });
  check("★ 过了截止时刻的占位不算数（不等 KV 真删掉）", fresh.repeat?.id === "fresh");
  check("没有 metadata 的占位按在响算（交给 KV 过期兜底）",
    (await repeatLimitReached({ PIGEON_KV: { list: async () => ({ keys: Array.from({ length: 10 }, (_, i) => ({ name: `rptslot:o:c:m${i}` })) }) } }, { id: "c", ownerId: "o" }, "new")) === "channel");

  await deliver(env, channel, recipients, { body: "a", repeat: "5", id: "rel1" });
  kv.store.set("ack:chan0001:rel1", "{}");
  await runReminders(env, pending("rel1").nextAt);
  check("★ cron 发现已认领、撤掉提醒：占位一并腾出", pending("rel1") === null && !kv.store.has("rptslot:acct0001:chan0001:rel1"));

  await deliver(env, channel, recipients, { body: "b", repeat: "60", id: "rel2" });
  await runReminders(env, pending("rel2").nextAt + 60_000);
  check("最后一次提醒响完：占位一并腾出", pending("rel2") === null && !kv.store.has("rptslot:acct0001:chan0001:rel2"));

  const broken = { ...env, PIGEON_KV: { ...env.PIGEON_KV, list: async () => { throw new Error("KV 挂了"); } } };
  const down = await deliver(broken, channel, recipients, { body: "x", repeat: "5", id: "kvdown" });
  check("数不了占位（KV 出错）：放行，照常排提醒", down.repeat?.id === "kvdown" && pending("kvdown") !== null);

  const dd = makeEnv({ policy: { dedupeWindow: 3600 } });
  for (let i = 0; i < MAX_REPEATS_PER_CHANNEL; i++) await dd.kv.put(`rptslot:acct0001:chan0001:full${i}`, "", { metadata: { until: Date.now() + 3_600_000 } });
  const firstFull = await deliver(dd.env, dd.channel, dd.recipients, { body: "满额时的一条", repeat: "5", id: "dup-full" });
  const dupFull = await deliver(dd.env, dd.channel, dd.recipients, { body: "满额时的一条", repeat: "5", id: "dup-full" });
  check("满额说明只跟着推出去的消息走：被去重压掉的不带", firstFull.repeatSkipped === "channel" && dupFull.suppressed === true &&
    dupFull.repeatSkipped === undefined && dupFull.warnings.length === 0, JSON.stringify(dupFull));

  await deliver(env, channel, recipients, { body: "旧", repeat: "5", id: "legacy-owner" });
  const { ownerId: _gone, ...legacy } = pending("legacy-owner");
  kv.store.set("repeat:chan0001:legacy-owner", JSON.stringify(legacy));
  check("旧记录没记创建者：照样撤得掉", (await cancelRepeat(env, "chan0001", "legacy-owner")) === true && pending("legacy-owner") === null);
}


// ── 这一轮新加的：路径、参数规整、Markdown、ttl、限流分档 ─────────────

console.log("\n★ 路径段：正文里没编码的 / 拼回正文");
{
  const f = (segments) => pathFields(segments);
  check("一段、两段、三段照旧", JSON.stringify(f(["b"]).fields) === '{"body":"b"}' && JSON.stringify(f(["t", "b"]).fields) === '{"title":"t","body":"b"}' &&
    JSON.stringify(f(["t", "s", "b"]).fields) === '{"title":"t","subtitle":"s","body":"b"}' && !f(["t", "s", "b"]).rejoined);
  const url = f(["构建完成 https:", "", "ci.x.com", "job", "42"]);
  check("★ 「构建完成 https://ci.x.com/job/42」整段是正文，「//」原样保留（原先标题是「构建完成 https:」、42 丢了）",
    url.fields.body === "构建完成 https://ci.x.com/job/42" && url.fields.title === undefined && url.rejoined, JSON.stringify(url));
  const titled = f(["部署", "https:", "", "x.com", "a"]);
  check("★ 网址前面有一段：它当标题", titled.fields.title === "部署" && titled.fields.body === "https://x.com/a" && titled.rejoined, JSON.stringify(titled));
  const squashed = f(["http:", "x.com", "a"]);
  check("★ 代理把 // 压成 / 的（/{key}/http:/x.com/a）也认得出：常见协议名", squashed.fields.body === "http:/x.com/a" && squashed.fields.title === undefined, JSON.stringify(squashed));
  const many = f(["标题", "a", "b", "c"]);
  check("★ 超过三段、没有网址：第一段当标题，其余拼回正文", many.fields.title === "标题" && many.fields.body === "a/b/c" && many.rejoined, JSON.stringify(many));
  check("「Note:」这种不是网址的不误伤", JSON.stringify(f(["Note:", "text"]).fields) === '{"title":"Note:","body":"text"}');
  check("中间的空段照旧忽略、末尾的 / 不算一段", JSON.stringify(f(["t", "", "b", ""]).fields) === '{"title":"t","body":"b"}' && !f(["t", "", "b", ""]).rejoined);
  check("rawPathText 保留空段、各段解码", JSON.stringify(rawPathText("/key/%E6%A0%87%E9%A2%98/https://x.com/a")) === JSON.stringify(["标题", "https:", "", "x.com", "a"]));
  check("提示是中文、说清楚怎么办", PATH_REJOINED.includes("拼回正文") && PATH_REJOINED.includes("POST"));
}

console.log("\n★ 参数规整：action、图片地址、链接铃声、ttl、call、critical、铃声名、群组的 autoCopy、局域网图片和链接铃声");
{
  const shape = (p, ctx = {}) => shapeParams(p, { sentAt: 1_000_000, group: false, ...ctx });
  check("action 只认 none / alert（大小写不敏感）", shape({ action: "ALERT" }).params.action === "alert" && shape({ action: "none" }).params.action === "none");
  const badAction = shape({ action: "open" });
  check("★ 别的 action 去掉并说明", badAction.params.action === undefined && badAction.warnings.some((w) => w.includes("action")));
  const copyAction = shape({ action: " Copy " });
  check("★ action=copy 认（大小写、空白不算），自己的通道没有提示", copyAction.params.action === "copy" && copyAction.warnings.length === 0);
  const groupCopy = shape({ action: "copy" }, { group: true });
  check("★ 群里的 action=copy：原样下发（群主自己的手机照常复制），说明成员那里当 alert、不自动写剪贴板",
    groupCopy.params.action === "copy" && groupCopy.warnings.includes(GROUP_ACTION_COPY));
  check("群里的 alert、none 没有这句", shape({ action: "alert" }, { group: true }).warnings.length === 0 && shape({ action: "none" }, { group: true }).warnings.length === 0);
  check("action=copy 照常进 payload（新版 App 认，旧版当没写）", buildPayload({ body: "b", action: "copy" }, "c").action === "copy");
  check("https 图片原样、没有提示", shape({ image: "https://x.example/a.png" }).params.image === "https://x.example/a.png" && shape({ image: "https://x.example/a.png" }).warnings.length === 0);
  const http = shape({ image: "http://x.example/a.png", icon: "http://x.example/i.png" });
  check("★ 公网的 http 图片、图标留着（2026-12-02 起：新版 App 在自己建的通道里原样加载），个人通道不提醒", http.params.image === "http://x.example/a.png" &&
    http.params.icon === "http://x.example/i.png" && http.warnings.length === 0, JSON.stringify(http));
  const lan = shape({ image: "http://192.168.1.20/snap.jpg" });
  check("★ 局域网的 http 地址留着，提醒手机要在同一个网络、允许「本地网络」", lan.params.image === "http://192.168.1.20/snap.jpg" && lan.warnings[0]?.includes("局域网") &&
    lan.warnings[0]?.includes("本地网络"));
  check("局域网地址的判断", isLocalHost("10.0.0.2") && isLocalHost("172.16.5.1") && isLocalHost("cam.local") && isLocalHost("169.254.1.1") && isLocalHost("[fd00::1]") &&
    !isLocalHost("172.32.0.1") && !isLocalHost("example.com") && !isLocalHost("8.8.8.8"));
  // 和 App 的 MediaURL.isLocal 一样，只认 ATS 的 NSAllowsLocalNetworking 放行的（:: 开头的 IPv6 按第一组是 0 算、不算局域网）
  const lanHosts = ["localhost", "nas", "raspberrypi", "nas-01", "NAS", "cam.local", "127.0.0.1", "192.168.1.20", "[::1]", "fe80::1", "[fd12:3456::1]", "fc00::1"];
  const notLan = ["nas.lan", "router.home.arpa", "app.localhost", ".local", "1nas", "2130706433", "my_nas", "nas.", "10.0.0.256", "::ffff:c0a8:101", "::fe80:1", "fec0::1", "2001:db8::1", ""];
  check("★ 局域网的名字按 App 的规矩：不带点的名字（localhost、nas）、.local、私有和链路本地的地址算；.lan、.home.arpa 不算",
    lanHosts.every(isLocalHost) && !notLan.some(isLocalHost),
    `${lanHosts.filter((h) => !isLocalHost(h)).join(" ")} | ${notLan.filter(isLocalHost).join(" ")}`);
  const numeric = shape({ image: "http://2130706433/a.jpg", icon: "http://127.1/i.png" });
  check("★ 一串数字、简写的 IP 留着（自己的通道 App 照写的加载），当局域网提醒", numeric.params.image === "http://2130706433/a.jpg" && numeric.params.icon === "http://127.1/i.png" &&
    numeric.warnings.length === 2 && numeric.warnings.every((w) => w.includes("局域网")), JSON.stringify(numeric));
  check("带用户名、端口、大写的照样认", shape({ image: "HTTP://user@NAS:8080/a.jpg" }).params.image !== undefined && shape({ image: "http://[fd00::1]:8080/a.jpg" }).params.image !== undefined);
  const nas = shape({ image: "http://nas:8080/snap.jpg" });
  check("★ http://nas/ 这种不带点的名字留着、照样提醒", nas.params.image === "http://nas:8080/snap.jpg" && nas.warnings.length === 1 && nas.warnings[0].includes("局域网"), JSON.stringify(nas));
  const dotted = shape({ image: "http://nas.lan/snap.jpg", icon: "http://router.home.arpa/i.png" });
  check("★ .lan、.home.arpa 的 http 也留着（新版 App 全开了 ATS），当局域网提醒", dotted.params.image === "http://nas.lan/snap.jpg" && dotted.params.icon === "http://router.home.arpa/i.png" &&
    dotted.warnings.length === 2 && dotted.warnings[0].startsWith("image") && dotted.warnings[1].startsWith("icon") && dotted.warnings.every((w) => w.includes("局域网")), JSON.stringify(dotted));
  check("公网的 http 不当局域网", !isLanLike("http://x.example/a.png") && !isLanLike("http://8.8.8.8/a") && !isLanLike("http://[2001:db8::1]/a") &&
    isLanLike("http://134744072/a.jpg") && isLanLike("http://nas./a.jpg") && isLanLike("http://127.1/a") && isLanLike("http://cam.home.arpa/a") && !isLanLike("not a url"));
  const groupLan = shape({ image: "http://192.168.1.20/snap.jpg", icon: "http://nas.local/i.png" }, { group: true });
  check("★ 群里的局域网 http 图片、图标：留着给群主自己的手机，另说成员的手机不加载、要 https", groupLan.params.image === "http://192.168.1.20/snap.jpg" &&
    groupLan.params.icon === "http://nas.local/i.png" && groupLan.warnings.length === 4 &&
    ["image", "icon"].every((field) => groupLan.warnings.some((w) => w.startsWith(field) && w.includes("群成员") && w.includes("https") && w.includes("局域网"))), JSON.stringify(groupLan));
  const groupHttp = shape({ image: "http://x.example/a.png" }, { group: true });
  check("★ 群里的公网 http 图片：留着，说成员的手机换成 https 去取", groupHttp.params.image === "http://x.example/a.png" && groupHttp.warnings.length === 1 &&
    groupHttp.warnings[0].includes("群成员") && groupHttp.warnings[0].includes("https"), JSON.stringify(groupHttp));
  check("没有成员的通道不提成员", !lan.warnings.some((w) => w.includes("群成员")));
  check("群里的 https 图片不提醒", shape({ image: "https://x.example/a.png" }, { group: true }).warnings.length === 0);
  check("不是网址的图片去掉", shape({ image: "not a url" }).params.image === undefined && shape({ image: "not a url" }).warnings.length === 1);
  check("别的协议的去掉", ["ftp://x.example/a.png", "data:image/png;base64,AAAA", "file:///etc/passwd", "javascript:alert(1)"]
    .every((image) => shape({ image }).params.image === undefined && shape({ image }).warnings[0]?.includes("http")));
  check("soundUrl：https 留着", shape({ soundUrl: " https://tts.example/a.mp3 " }).params.soundUrl === "https://tts.example/a.mp3");
  check("★ soundUrl：http 也留着（公网的、家里 Home Assistant 的）", shape({ soundUrl: "http://tts.example/a.mp3" }).params.soundUrl === "http://tts.example/a.mp3" &&
    shape({ soundUrl: "http://homeassistant.local:8123/api/tts_proxy/abc.mp3" }).params.soundUrl === "http://homeassistant.local:8123/api/tts_proxy/abc.mp3");
  check("★ soundUrl：别的协议、太长的去掉并说明", shape({ soundUrl: "ftp://tts.example/a.mp3" }).params.soundUrl === undefined &&
    shape({ soundUrl: `https://tts.example/${"a".repeat(600)}` }).params.soundUrl === undefined && shape({ soundUrl: `https://tts.example/${"a".repeat(600)}` }).warnings[0]?.includes("512"));
  const groupSound = shape({ soundUrl: "https://tts.example/a.mp3" }, { group: true });
  check("★ 群里的 soundUrl：照样下发（群主自己的手机下载），说明成员不下载、响自己给这个群选的铃声", groupSound.params.soundUrl === "https://tts.example/a.mp3" &&
    groupSound.warnings.includes(GROUP_SOUND_URL) && GROUP_SOUND_URL.includes("群成员") && GROUP_SOUND_URL.includes("选的铃声"), JSON.stringify(groupSound));
  check("个人通道的 soundUrl 不提成员", shape({ soundUrl: "https://tts.example/a.mp3" }).warnings.length === 0);
  check("群里不出声的这条（passive、sound=none）本来就不带链接铃声，不提", shape({ soundUrl: "https://tts.example/a.mp3", level: "passive" }, { group: true }).warnings.length === 0 &&
    shape({ soundUrl: "https://tts.example/a.mp3", sound: "none" }, { group: true }).warnings.length === 0);
  const groupCall = shape({ call: "1", soundUrl: "https://tts.example/a.mp3" }, { group: true });
  check("★ 群里 call=1 照常：留着、只有原来的连响说明，不说成员不连响", groupCall.params.call === "1" && groupCall.warnings.includes(CALL_NOTE) &&
    groupCall.warnings.filter((w) => w.includes("call")).length === 1 && groupCall.warnings.length === 2, JSON.stringify(groupCall));
  const ttl = shape({ ttl: "600" });
  check("★ ttl 换算成到期时刻", ttl.expiresAt === 1_000_000 + 600_000 && ttl.params.ttl === "600" && ttl.warnings.length === 0);
  const longTtl = shape({ ttl: String(TTL_MAX_SECONDS * 2) });
  check("★ ttl 最长 30 天，超了按 30 天算并说明", longTtl.expiresAt === 1_000_000 + TTL_MAX_SECONDS * 1000 && longTtl.warnings[0]?.includes("30 天"));
  const zero = shape({ ttl: "0" });
  check("★ ttl ≤ 0：不存进历史、没有到期时刻", zero.params.isArchive === "0" && zero.expiresAt === undefined && zero.params.ttl === undefined);
  check("ttl ≤ 0 但明写了 isArchive=1：以明写的为准", shape({ ttl: "-5", isArchive: "1" }).params.isArchive === "1");
  check("ttl 乱写：去掉并说明", shape({ ttl: "明天" }).params.ttl === undefined && shape({ ttl: "明天" }).warnings[0]?.includes("ttl"));
  const call = shape({ call: "1" });
  check("★ call=1 出声的消息：留着，并说明会连响", call.params.call === "1" && call.warnings.includes(CALL_NOTE));
  const quietCall = shape({ call: "1", level: "passive" });
  check("★ call=1 但这条不出声（passive）：去掉，说明没生效", quietCall.params.call === undefined && quietCall.warnings.includes(CALL_SILENT));
  check("call=1 + sound=silence 同样不生效", shape({ call: "1", sound: "silence" }).params.call === undefined);
  check("call=0 不带", shape({ call: "0" }).params.call === undefined && shape({ call: "0" }).warnings.length === 0);
  check("★ level=critical：说明暂时按时效性送达", shape({ level: "critical" }).warnings.includes(CRITICAL_PENDING) && CRITICAL_PENDING.includes("时效性"));
  check("★ 不是内置铃声：提醒一句", shape({ sound: "foghorn.caf" }).warnings.some((w) => w.includes("foghorn.caf")));
  const alias = shape({ sound: "Bell.caf" });
  check("★ 别的推送工具常写的铃声名：换成听起来最接近的内置铃声（带 .caf，系统按文件名找），不提醒", alias.params.sound === "chime_bell.caf" && alias.warnings.length === 0, JSON.stringify(alias));
  check("按名字的意思找最像的，带不带 .caf 都认",
    shape({ sound: "alarm" }).params.sound === "alert_ringer.caf" && shape({ sound: "horn" }).params.sound === "alert_klaxon.caf"
      && shape({ sound: "suspense" }).params.sound === "alert_heartbeat.caf" && shape({ sound: " minuet.caf " }).params.sound === "chime_harp.caf"
      && shape({ sound: "MailSent" }).params.sound === "soft_whoosh.caf");
  const foreign = ["alarm", "anticipate", "bell", "birdsong", "bloom", "calypso", "chime", "choo", "descent", "electronic", "fanfare", "glass", "gotosleep",
    "healthnotification", "horn", "ladder", "mailsent", "minuet", "multiwayinvitation", "newmail", "newsflash", "noir", "paymentsuccess", "shake",
    "sherwoodforest", "spell", "suspense", "telegraph", "tiptoes", "typewriters", "update"];
  const targets = foreign.map((name) => (builtinForAlias(`${name}.caf`) ?? "").replace(/\.caf$/, ""));
  const unmapped = foreign.filter((name, i) => !BUILTIN_SOUNDS.includes(targets[i]));
  check(`★ 对照表的 ${foreign.length} 个名字都落在内置铃声上`, unmapped.length === 0, unmapped.join(" "));
  // 原先 31 个名字挤在 5 个铃声上，不同的提醒响起来一个样：现在尽量一个名字一个铃声
  const distinct = new Set(targets).size;
  check(`★ 不同的名字大多响不同的铃声（${foreign.length} 个名字落在 ${distinct} 个铃声上）`, distinct >= 28, String(distinct));
  const shared = targets.filter((t, i) => targets.indexOf(t) !== i);
  check("合用一个铃声的只有泛泛的提示音名字", shared.every((t) => t === "chime_soft" || t === "soft_drop"), shared.join(" "));
  check("★ 内置铃声 32 个、不重复，文件名都是 告警 alert_ / 提示 chime_ / 轻柔 soft_ 开头", BUILTIN_SOUNDS.length === 32
    && new Set(BUILTIN_SOUNDS).size === 32 && BUILTIN_SOUNDS.every((s) => /^(alert|chime|soft)_[a-z]+$/.test(s)), BUILTIN_SOUNDS.join(" "));
  check("★ 接收者手机上真有这个名字的铃声（同步过的选择、默认铃声）：不换，响他的",
    shape({ sound: "bell.caf" }, { recipients: [{ prefs: { sounds: { c: "bell.caf" } } }] }).params.sound === "bell.caf"
      && shape({ sound: "glass" }, { recipients: [{ prefs: { defaultSound: "Glass.caf" } }] }).params.sound === "glass");
  check("不在表里的原样留着（Object 原型上的名字也不算）", shape({ sound: "foghorn" }).params.sound === "foghorn"
    && builtinForAlias("constructor") === undefined && builtinForAlias("__proto__") === undefined && builtinForAlias(undefined) === undefined);
  check("内置铃声、default、静音写法都不提醒", ["alert_siren", "alert_siren.caf", "CHIME_SOFT", "default", "none", "silence", "mute"].every((sound) => shape({ sound }).warnings.length === 0));
  check("接收者同步过的自定义铃声不提醒", !unknownSound("rec_1733.caf", [{ prefs: { sounds: { c: "rec_1733.caf" } } }]) && !unknownSound("imp_2", [{ prefs: { defaultSound: "imp_2.caf" } }]) && unknownSound("x", [{ prefs: {} }]));
  check("★ 群组里的 autoCopy=1：说明成员那里只留复制按钮", shape({ autoCopy: "1" }, { group: true }).warnings.includes(GROUP_AUTOCOPY) && shape({ autoCopy: "1" }).warnings.length === 0);
  check("不改原来的参数对象", (() => { const p = { action: "open" }; shape(p); return p.action === "open"; })());
}

console.log("\n★ badge：接收方选了这个通道才设图标数字；群组里去掉；不进 aps.badge");
{
  const shape = (p, ctx = {}) => shapeParams(p, { sentAt: 1_000_000, group: false, ...ctx });
  const own = shape({ body: "b", badge: "5" });
  check("★ 个人通道：留着，warnings 里说接收方要在设置里选这个通道", own.params.badge === "5" && own.warnings.includes(BADGE_NEEDS_CHOICE), JSON.stringify(own.warnings));
  check("提示写的就是要做什么", BADGE_NEEDS_CHOICE.includes("接收方要在设置里选这个通道来设图标数字"));
  check("0 也留着（清掉图标）", shape({ badge: "0" }).params.badge === "0" && shape({ badge: "0" }).warnings.includes(BADGE_NEEDS_CHOICE));
  check("前后空白、前导 0 规整掉", shape({ badge: " 007 " }).params.badge === "7");
  const group = shape({ body: "b", badge: "5" }, { group: true });
  check("★ 群组：去掉（不往成员手机上带），warnings 里说群组里不生效", group.params.badge === undefined && group.warnings.includes(GROUP_BADGE) && !group.warnings.includes(BADGE_NEEDS_CHOICE), JSON.stringify(group.warnings));
  for (const bad of ["x", "-1", "1.5", "99999999999"]) {
    const r = shape({ badge: bad });
    check(`写错的「${bad}」：去掉，说明要写不小于 0 的整数`, r.params.badge === undefined && r.warnings.some((w) => w.startsWith("badge 要写不小于 0 的整数")), JSON.stringify(r.warnings));
  }
  check("没带、空的：什么都不说", shape({ body: "b" }).warnings.length === 0 && shape({ badge: "" }).warnings.length === 0 && shape({ badge: "" }).params.badge === undefined);
  check("badgeValue：只认不小于 0 的整数", badgeValue("3") === 3 && badgeValue("0") === 0 && badgeValue("-1") === undefined && badgeValue("1e3") === undefined && badgeValue(undefined) === undefined);

  // 真推一条：个人通道顶层带 badge、aps 里没有；群组的推送里根本没有
  const { env, channel, recipients } = makeEnv();
  const report = await deliver(env, channel, recipients, { body: "待办 3 件", badge: "3", id: "badge-own" });
  const sent = pushesOf("badge-own")[0]?.payload ?? {};
  check("★ 个人通道：payload 顶层 badge=3，aps.badge 没有", sent.badge === 3 && sent.aps?.badge === undefined, JSON.stringify(sent));
  check("★ 推送结果的 warnings 里有「接收方要在设置里选这个通道」", report.warnings?.includes(BADGE_NEEDS_CHOICE), JSON.stringify(report.warnings));
  const shared = makeEnv({ group: true });
  const groupReport = await deliver(shared.env, shared.channel, shared.recipients, { body: "值班", badge: "9", id: "badge-group" });
  const groupSent = pushesOf("badge-group");
  check("★ 群组：每个成员的推送里都没有 badge", groupSent.length === 2 && groupSent.every((a) => a.payload.badge === undefined && a.payload.aps?.badge === undefined), JSON.stringify(groupSent.map((a) => a.payload)));
  check("群组的 warnings 说不生效", groupReport.warnings?.includes(GROUP_BADGE), JSON.stringify(groupReport.warnings));

  // 刚建好、还没人加入的群（channel.group）：光看人数不算群，App 里却是群、选不了 —— badge 照群组的规矩去掉
  const lone = shape({ body: "b", badge: "5" }, { badgeGroup: true });
  check("★ badgeGroup：去掉，说群组里不生效，不说「接收方去选这个通道」", lone.params.badge === undefined && lone.warnings.includes(GROUP_BADGE) && !lone.warnings.includes(BADGE_NEEDS_CHOICE), JSON.stringify(lone.warnings));
  const fresh = makeEnv();
  const freshGroup = { ...fresh.channel, group: true };
  const freshReport = await deliver(fresh.env, freshGroup, fresh.recipients, { body: "值班表", badge: "4", id: "badge-fresh-group" });
  const freshSent = pushesOf("badge-fresh-group")[0]?.payload ?? {};
  check("★ 刚建好的群（还没成员）：推送里没有 badge，warnings 说群组里不生效",
    freshSent.aps !== undefined && freshSent.badge === undefined && freshReport.warnings?.includes(GROUP_BADGE) && !freshReport.warnings?.includes(BADGE_NEEDS_CHOICE),
    `${JSON.stringify(freshSent)} / ${JSON.stringify(freshReport.warnings)}`);

  // 重复提醒的补发不带 badge：之后推来的新数字不会被补发盖回去
  const rem = makeEnv();
  await deliver(rem.env, rem.channel, rem.recipients, { body: "磁盘快满", badge: "3", repeat: "5", id: "badge-rem" });
  const remRecord = rem.pending("badge-rem");
  await runReminders(rem.env, remRecord.nextAt);
  const [remOriginal, remReminder] = pushesOf("badge-rem").map((a) => a.payload);
  check("★ 原消息带 badge=3，补发（reminder=2）不带 badge", remOriginal?.badge === 3 && remReminder?.reminder === "2" && remReminder.badge === undefined,
    JSON.stringify([remOriginal?.badge, remReminder]));

  // 撤回带 badge：推出去的只有「此消息已撤回」，不带它；warnings 说一句
  const retractReport = await deliver(env, channel, recipients, { id: "badge-own", delete: "1", badge: "0" });
  const retractSent = pushesOf("badge-own").at(-1)?.payload ?? {};
  check("★ 撤回带 badge：不带出去，warnings 说撤回不改图标数字", retractSent.delete === "1" && retractSent.badge === undefined && retractReport.warnings?.includes(RETRACT_BADGE),
    `${JSON.stringify(retractSent)} / ${JSON.stringify(retractReport.warnings)}`);
  const plainRetract = await deliver(env, channel, recipients, { id: "badge-own", delete: "1" });
  check("撤回没带 badge：不提", !plainRetract.warnings?.includes(RETRACT_BADGE));
}

console.log("\n★ 铃声：静音的几种写法，call / sound_url 只跟着出声的通知走");
{
  check("silence、silent、mute（带不带 .caf）都是静音", ["silence", "silent", "MUTE", "silence.caf", "none"].every((s) => isSilentSound(s) && buildPayload({ body: "b", sound: s }, "c").aps.sound === undefined));
  check("别的名字原样传", buildPayload({ body: "b", sound: "alert_siren" }, "c").aps.sound === "alert_siren" && !isSilentSound("alert_siren"));
  const loud = buildPayload({ body: "b", call: "1", soundUrl: "https://tts.example/a.caf" }, "c");
  check("★ 出声的：顶层带 call=1、sound_url", loud.call === "1" && loud.sound_url === "https://tts.example/a.caf" && loud.aps.sound === "default", JSON.stringify(loud));
  const passive = buildPayload({ body: "b", call: "1", soundUrl: "https://tts.example/a.caf", level: "passive" }, "c");
  check("★ 不出声的（passive）不带 call、sound_url：不能因为它们反而响起来", passive.call === undefined && passive.sound_url === undefined && passive.aps.sound === undefined);
  check("sound=none 同样不带", buildPayload({ body: "b", call: "1", sound: "none" }, "c").call === undefined);
  check("ttl 不原样下发（换算成 expires，见下）", buildPayload({ body: "b", ttl: "60" }, "c").ttl === undefined);
}

console.log("\n★ 服务端写的文字带本地化的键");
{
  const p = buildPayload({ title: "🔴 官网 掉线了", body: "x", loc: { title: ["🔴 %@ 掉线了", "官网"], body: ["正文 %@", "1"] } }, "c");
  check("★ title-loc-key / title-loc-args、loc-key / loc-args，原来的 title、body 照旧留着（旧版 App 兜底）",
    p.aps.alert["title-loc-key"] === "🔴 %@ 掉线了" && JSON.stringify(p.aps.alert["title-loc-args"]) === '["官网"]' && p.aps.alert["loc-key"] === "正文 %@" &&
    JSON.stringify(p.aps.alert["loc-args"]) === '["1"]' && p.aps.alert.title === "🔴 官网 掉线了" && p.loc === undefined, JSON.stringify(p));
  const sealed = buildPayload({ ciphertext: "x", iv: "y" }, "c", { id: "cid", name: "通道" });
  check("加密消息的占位正文也带键", sealed.aps.alert["loc-key"] === "🔒 加密消息" && sealed.aps.alert.body === "🔒 加密消息");
  check("发送方给不了 loc：它不是推送参数", paramsFromJson({ body: "b", loc: { title: ["x"] }, reason: "expired" }).loc === undefined && paramsFromJson({ body: "b", reason: "expired" }).reason === undefined);
  const timed = buildPayload({ body: "x", loc: { body: ["上次上报在 %@前，预期每 %@一次。", "2 小时 5 分钟", "1 小时"], durations: [7500.4, 3600] } }, "c");
  check("★ 正文参数里的时长：顶层 loc_dur 和 loc-args 一样长，记秒数（新版 App 按所选语言重写）",
    JSON.stringify(timed.loc_dur) === "[7500,3600]" && timed.aps.alert["loc-args"].length === 2 && timed.aps.loc_dur === undefined, JSON.stringify(timed));
  const mixed = buildPayload({ body: "x", loc: { body: ["%@\n这次用时 %@。", "说明", "45 秒"], durations: [null, 45] } }, "c");
  check("不是时长的位置是 null", JSON.stringify(mixed.loc_dur) === "[null,45]", JSON.stringify(mixed.loc_dur));
  check("没有时长不带 loc_dur", p.loc_dur === undefined &&
    buildPayload({ body: "x", loc: { body: ["%@", "a"], durations: [null] } }, "c").loc_dur === undefined &&
    buildPayload({ body: "x", loc: { body: ["无参数"], durations: [5] } }, "c").loc_dur === undefined);
  check("乱的秒数不带出去：负数当 0、非数当 null",
    JSON.stringify(buildPayload({ body: "x", loc: { body: ["%@ %@", "a", "b"], durations: [-3, Number.NaN] } }, "c").loc_dur) === "[0,null]");
}

console.log("\n★ 服务端会推的本地化键（test/fixtures/server-loc-keys.json）和 App 的字符串目录");
{
  const keys = [...SERVER_LOC_KEYS];
  check("★ 键里只有 %@：旧版 App 由 iOS 按键填参数，%d、单独的 % 会读错参数", keys.every((k) => !/%(?!@)/.test(k)), keys.filter((k) => /%(?!@)/.test(k)).join(" | "));
  // 目录在 App 那边（同一个仓库里才查得到）。缺翻译也算错：App 不会出错，可那个语言的用户看到的是中文原文，
  // 文档里「按 App 里选的语言显示」就不成立了。加了新键要同时补进目录
  const catalogPath = fileURLToPath(new URL("../../ios/Pigeon/Shared/Localizable.xcstrings", import.meta.url));
  let catalog;
  try { catalog = JSON.parse(readFileSync(catalogPath, "utf8")).strings; } catch { catalog = undefined; }
  if (catalog) {
    const langs = ["en", "zh-Hant", "ja", "it", "tr", "ko"];
    const placeholders = (s) => (s.match(/%(?:\d+\$)?@/g) ?? []).length;
    const valuesOf = (unit) => unit?.stringUnit?.value !== undefined
      ? [unit.stringUnit.value]
      : Object.values(unit?.variations?.plural ?? {}).map((v) => v?.stringUnit?.value).filter((v) => typeof v === "string");
    const bad = [];
    const missing = [];
    for (const key of keys) {
      const locs = catalog[key]?.localizations ?? {};
      const lacking = langs.filter((l) => !locs[l]);
      if (lacking.length) missing.push(`${key.split("\n")[0].slice(0, 24)}…（${lacking.join(" ")}）`);
      for (const l of langs) for (const v of valuesOf(locs[l])) if (placeholders(v) !== placeholders(key)) bad.push(`${l}: ${JSON.stringify(v)}`);
    }
    check("★ 目录里有的翻译，参数个数和键一样（少一个参数就丢了名字或网址）", bad.length === 0, bad.slice(0, 5).join("\n    "));
    check("★ 每个键目录里都有六种语言的翻译（缺了的，那种语言的 App 照显示中文原文）", missing.length === 0,
      `${missing.length} 个键缺语言，补进 ios/Pigeon/Shared/Localizable.xcstrings：\n    ${missing.slice(0, 8).join("\n    ")}`);
  }
}

console.log("\n★ 载荷预算：markdown 放不下就整个拿掉，正文的纯文字留着");
{
  const { env, channel, recipients } = makeEnv();
  const long = "**粗** " + "长".repeat(1000);
  const report = await deliver(env, channel, recipients, paramsFromJson({ markdown: long }));
  const sent = apns.at(-1)?.payload;
  check("★ 推出去没有 markdown、没有 fmt，正文是纯文字", sent && sent.markdown === undefined && sent.fmt === undefined && sent.aps.alert.body.startsWith("粗 长"), JSON.stringify(sent?.aps?.alert).slice(0, 80));
  check("★ warnings 说明格式没了、文字还在；不算截短", report.warnings.includes(MARKDOWN_DROPPED) && !report.truncated && sent.truncated === undefined, JSON.stringify(report.warnings));
  const small = await deliver(env, channel, recipients, paramsFromJson({ markdown: "**短的**" }));
  check("放得下的照常带原文", apns.at(-1)?.payload.markdown === "**短的**" && apns.at(-1)?.payload.fmt === "md" && small.warnings.length === 0);
}

/** 新版 App 登记的设备：报了认得到期撤回（supports: ["expiry"]） */
const withExpiry = (account) => ({ ...account, devices: account.devices.map((d) => ({ ...d, supports: ["expiry"] })) });
/** 同 makeEnv，只是接收者的设备都是新版 App 登记的；KV 里的账号也换上（cron 按 KV 里的算） */
function expiryEnv(opts) {
  const made = makeEnv(opts);
  const recipients = made.recipients.map(withExpiry);
  for (const account of recipients) made.kv.store.set(`acct:${account.id}`, JSON.stringify(account));
  return { ...made, recipients };
}
/** 推给某台设备（推送令牌）的全部推送 */
const pushesTo = (token, from = 0) => apns.slice(from).filter((a) => a.url.endsWith(`/${token}`));

console.log("\n★ 几张图（images）：image 是第一张，一共最多 4 张，旧版 App 只拿第一张");
{
  const shape = (p, ctx = {}) => shapeParams(p, { sentAt: 1_000_000, group: false, ...ctx });
  check("MAX_IMAGES 是 4（和 App 的 MediaURL.maxImages 一致）", MAX_IMAGES === 4);
  check("images 是认得的参数，数组用换行连（地址里可能有逗号）", PARAM_KEYS.includes("images") &&
    paramsFromJson({ images: ["https://a.example/1.jpg", "https://a.example/w_100,h_100/2.jpg"] }).images === "https://a.example/1.jpg\nhttps://a.example/w_100,h_100/2.jpg");
  check("★ 拆地址：换行、空格、逗号后面紧跟 http(s):// 的；地址里本身的逗号不拆；JSON 数组原文也认",
    JSON.stringify(mediaList("https://a/1.jpg,https://b/w_1,h_2/2.jpg\nhttp://c/3.jpg  https://d/4.jpg")) ===
      JSON.stringify(["https://a/1.jpg", "https://b/w_1,h_2/2.jpg", "http://c/3.jpg", "https://d/4.jpg"]) &&
    JSON.stringify(mediaList('["https://a/1.jpg", "https://b/2.jpg"]')) === JSON.stringify(["https://a/1.jpg", "https://b/2.jpg"]) &&
    mediaList(undefined).length === 0 && mediaList("  ").length === 0);
  const four = shape({ image: "https://a/1.jpg", images: "https://a/2.jpg\nhttps://a/3.jpg\nhttps://a/4.jpg\nhttps://a/5.jpg\nhttps://a/6.jpg" });
  check("★ 一共最多 4 张：多出来的去掉并说明", four.params.image === "https://a/1.jpg" && four.params.images === "https://a/2.jpg\nhttps://a/3.jpg\nhttps://a/4.jpg" &&
    four.warnings.length === 1 && four.warnings[0].includes("4 张") && four.warnings[0].includes("2 张"), JSON.stringify(four));
  const onlyImages = shape({ images: "https://a/1.jpg https://a/2.jpg" });
  check("★ 只给了 images：第一张挪进 image（旧版 App 只看它）", onlyImages.params.image === "https://a/1.jpg" && onlyImages.params.images === "https://a/2.jpg", JSON.stringify(onlyImages));
  const arrayImage = shape({ image: "https://a/1.jpg\nhttps://a/2.jpg", images: "https://a/3.jpg" });
  check("image 写了好几个：第一个留着，其余排在 images 前面", arrayImage.params.image === "https://a/1.jpg" && arrayImage.params.images === "https://a/2.jpg\nhttps://a/3.jpg");
  const dup = shape({ image: "https://a/1.jpg", images: "https://a/1.jpg https://a/2.jpg https://a/2.jpg" });
  check("重复的去掉，不提醒", dup.params.images === "https://a/2.jpg" && dup.warnings.length === 0, JSON.stringify(dup));
  const bad = shape({ image: "https://a/1.jpg", images: "ftp://a/2.jpg\nnot-a-url https://a/3.jpg" });
  check("不是网址的去掉并说明", bad.params.images === "https://a/3.jpg" && bad.warnings.length === 1 && bad.warnings[0].includes("2 个"), JSON.stringify(bad));
  // 地址里本身的空格（NAS 共享、摄像头名字）不拆：拆了就去取一个截断的地址
  const spaced = shape({ image: "https://example.com/Front Door/snap.jpg" });
  check("★ 地址里带空格：整个当一个地址，不截断、不另提 images", spaced.params.image === "https://example.com/Front Door/snap.jpg" &&
    spaced.params.images === undefined && spaced.warnings.length === 0, JSON.stringify(spaced));
  check("★ 拆地址只在换行、空格或逗号后面紧跟 http(s):// 的地方",
    JSON.stringify(mediaList("https://nas/My Photos/a b.jpg https://nas/c d.jpg\nhttp://cam/Front Door.jpg")) ===
      JSON.stringify(["https://nas/My Photos/a b.jpg", "https://nas/c d.jpg", "http://cam/Front Door.jpg"]) &&
    JSON.stringify(mediaList("not a url")) === JSON.stringify(["not a url"]));
  const groupLanHttps = shape({ image: "https://192.168.1.20/a.jpg", images: "https://nas.local/b.jpg" }, { group: true });
  check("★ 群里局域网的 https 地址：成员也不加载，说一声", groupLanHttps.params.image === "https://192.168.1.20/a.jpg" &&
    groupLanHttps.warnings.some((w) => w.startsWith("image：") && w.includes("群成员") && w.includes("局域网")) &&
    groupLanHttps.warnings.some((w) => w.startsWith("images") && w.includes("局域网")), JSON.stringify(groupLanHttps));
  check("个人通道的局域网 https 不提", shape({ image: "https://192.168.1.20/a.jpg" }).warnings.length === 0);
  const single = shape({ images: "https://a/1.jpg" });
  check("只有一张：只有 image，没有 images", single.params.image === "https://a/1.jpg" && single.params.images === undefined);
  const lanImages = shape({ image: "https://a/1.jpg", images: "http://192.168.1.20/cam.jpg" });
  check("images 里局域网的 http：留着，提醒本地网络", lanImages.params.images === "http://192.168.1.20/cam.jpg" && lanImages.warnings.some((w) => w.includes("本地网络")));
  const groupImages = shape({ image: "https://a/1.jpg", images: "http://a.example/2.jpg" }, { group: true });
  check("★ 群里 images 有 http：留着，说成员的手机换成 https", groupImages.params.images === "http://a.example/2.jpg" &&
    groupImages.warnings.some((w) => w.startsWith("images") && w.includes("群成员") && w.includes("https")), JSON.stringify(groupImages));
  const payload = buildPayload(four.params, "c");
  check("★ payload：image 一个字符串，images 是数组", payload.image === "https://a/1.jpg" &&
    JSON.stringify(payload.images) === JSON.stringify(["https://a/2.jpg", "https://a/3.jpg", "https://a/4.jpg"]), JSON.stringify(payload));
  check("没有 images 就不带这个键", !("images" in buildPayload({ body: "b", image: "https://a/1.jpg" }, "c")));

  // 放不下：先拿掉 markdown，再拿掉第 2 张起的图，最后才截正文
  const long = "https://img.example/" + "p".repeat(900) + ".jpg";
  const fitted = fitPayload({ body: "正文", image: "https://a/1.jpg", images: [long + "?2", long + "?3", long + "?4"].join("\n") },
    (p) => payloadBytes(buildPayload(p, "c")), 1200);
  check("★ 放不下：整个拿掉第 2 张起的图，正文不动", fitted.params.images === undefined && fitted.params.body === "正文" && fitted.params.image === "https://a/1.jpg" &&
    JSON.stringify(fitted.truncated) === '["images"]', JSON.stringify(fitted.truncated));
  check("拿掉图的提示", IMAGES_DROPPED.includes("第 2 张") && IMAGES_DROPPED.includes("4KB"));

  // E2E：几张图写进密文的，App 解开再按同一个规矩认（见 ios E2EContent.images）；服务端只看得到明文参数
  const queryReq = new Request("https://nfo.im/key?images=https%3A%2F%2Fa%2F1.jpg&images=https%3A%2F%2Fa%2F2.jpg", { method: "GET" });
  const query = await collectParams(queryReq, new URL(queryReq.url), [], { id: "c", name: "n", ownerId: "o", memberIds: [], defaults: {} });
  check("★ query 里写好几个 images：接着往后排，不是后一个盖掉前一个", query.images === "https://a/1.jpg\nhttps://a/2.jpg", JSON.stringify(query));
  const formReq = new Request("https://nfo.im/key", { method: "POST", body: new URLSearchParams([["images[]", "https://a/1.jpg"], ["images[]", "https://a/2.jpg"]]) });
  const form = await collectParams(formReq, new URL(formReq.url), [], { id: "c", name: "n", ownerId: "o", memberIds: [], defaults: {} });
  check("表单里的 images[] 也一样", form.images === "https://a/1.jpg\nhttps://a/2.jpg", JSON.stringify(form));
}

console.log("\n★ http 的图片、链接铃声：新版 App（报了 httpmedia）原样，旧版 App 换成 https、不带 images");
{
  check("knowsHttpMedia 看 supports", knowsHttpMedia({ supports: ["expiry", "httpmedia"] }) && !knowsHttpMedia({ supports: ["expiry"] }) && !knowsHttpMedia({}));
  check("★ 换成 https：去掉写明的 80 端口，别的端口、路径、查询照留",
    upgradeToHttps("http://x.example/a.png") === "https://x.example/a.png" && upgradeToHttps("http://x.example:80/a.png?b=1") === "https://x.example/a.png?b=1" &&
    upgradeToHttps("http://x.example:8080/a.png") === "https://x.example:8080/a.png" && upgradeToHttps("https://x.example/a.png") === "https://x.example/a.png" &&
    upgradeToHttps("HTTP://user@x.example:80") === "https://user@x.example" && upgradeToHttps("http://x.example:8081/a") === "https://x.example:8081/a");
  // 照写的换：不转成 punycode、%XX（一个汉字 3 字节变 9 字节，量过 4KB 之后才换，变长了旧版 App 那份可能超）
  const cjk = "http://例子.com/图片图片图片.jpg";
  check("★ 中文域名、路径照写的换，长度只多 1 字节", upgradeToHttps(cjk) === "https://例子.com/图片图片图片.jpg" &&
    new TextEncoder().encode(upgradeToHttps(cjk)).length === new TextEncoder().encode(cjk).length + 1, upgradeToHttps(cjk));
  check("★ 局域网的不换（换了也连不上，还会让手机去请求家里的设备）",
    ["http://192.168.1.20/a.jpg", "http://nas.local/a.jpg", "http://nas/a.jpg", "http://router.lan/a", "http://2130706433/a", "http://[fd00::1]/a"]
      .every((u) => upgradeToHttps(u) === undefined));
  const base = { aps: { alert: { body: "b" }, sound: "default" }, image: "http://x.example/a.png", icon: "http://x.example/i.png",
    sound_url: "http://tts.example/a.mp3", images: ["http://x.example/2.png"] };
  const legacy = legacyMediaPayload(base);
  check("★ 旧版 App：公网的 http 图片、图标、链接铃声换成 https，images 拿掉", legacy.image === "https://x.example/a.png" && legacy.icon === "https://x.example/i.png" &&
    legacy.sound_url === "https://tts.example/a.mp3" && !("images" in legacy) && base.image === "http://x.example/a.png" && "images" in base, JSON.stringify(legacy));
  const lanBase = { aps: {}, image: "http://192.168.1.20/a.jpg", sound_url: "http://homeassistant.local:8123/a.mp3" };
  check("旧版 App：局域网的 http 原样（换不了 https；它也不加载，发送方看 warnings）", legacyMediaPayload(lanBase).image === "http://192.168.1.20/a.jpg" &&
    legacyMediaPayload(lanBase).sound_url === "http://homeassistant.local:8123/a.mp3");
  const plain = { aps: {}, image: "https://x.example/a.png" };
  check("都不用改：原样给回同一份", legacyMediaPayload(plain) === plain);

  check("没有旧版设备：不提醒", legacyMediaWarnings({ image: "http://x.example/a.png", images: "https://a/2.jpg" }, [{ supports: ["httpmedia"] }]).length === 0);
  const warned = legacyMediaWarnings({ image: "http://x.example/a.png", images: "https://a/2.jpg" }, [{ supports: ["httpmedia"] }, {}, { supports: ["expiry"] }]);
  check("★ 有旧版设备：说几台换成了 https、只显示第一张", warned.length === 2 && warned[0].includes("2 台") && warned[0].includes("https") && warned[1].includes("第一张"), JSON.stringify(warned));
  // 1.1 (155) 只加载 https 的图片（局域网的 http 也不加载），不播链接铃声
  const lanWarned = legacyMediaWarnings({ image: "http://192.168.1.20/a.jpg", soundUrl: "https://t/a.mp3" }, [{}]);
  check("★ 旧版设备：局域网的 http 图片说它们不显示，链接铃声说它们不播，不提换 https",
    lanWarned.length === 2 && lanWarned[0].includes("局域网") && lanWarned[0].includes("不显示") && lanWarned[1].includes("链接铃声") &&
    !lanWarned.some((w) => w.includes("换成")), JSON.stringify(lanWarned));
  check("不出声的这条不提链接铃声", legacyMediaWarnings({ soundUrl: "https://t/a.mp3", level: "passive" }, [{}]).length === 0);
  check("https 的图片不提", legacyMediaWarnings({ image: "https://x.example/a.png", icon: "https://192.168.1.2/i.png" }, [{}]).length === 0);

  // 走一遍 deliver：同一个账号两台，iPhone 是新版（报了 httpmedia），iPad 是 1.1 (155)
  const { env, kv, channel } = makeEnv();
  const ipadToken = "e".repeat(64);
  const mixed = { ...me, devices: [{ ...me.devices[0], supports: ["expiry", "httpmedia"] }, { token: ipadToken, env: "sandbox", name: "iPad", addedAt: 0 }] };
  kv.store.set("acct:acct0001", JSON.stringify(mixed));
  const from = apns.length;
  const r = await deliver(env, channel, [mixed], {
    body: "门口有人", image: "http://cam.example/snap.jpg", images: "http://192.168.1.20/2.jpg https://cdn.example/3.jpg", soundUrl: "http://tts.example/a.mp3",
  });
  const phone = pushesTo(me.devices[0].token, from)[0]?.payload;
  const ipad = pushesTo(ipadToken, from)[0]?.payload;
  check("★ 新版 App：http 原样，带 images", r.delivered === 2 && phone?.image === "http://cam.example/snap.jpg" && phone?.sound_url === "http://tts.example/a.mp3" &&
    JSON.stringify(phone?.images) === JSON.stringify(["http://192.168.1.20/2.jpg", "https://cdn.example/3.jpg"]), JSON.stringify(phone));
  check("★ 旧版 App：公网的 http 换成 https，不带 images", ipad?.image === "https://cam.example/snap.jpg" && ipad?.sound_url === "https://tts.example/a.mp3" &&
    ipad?.images === undefined, JSON.stringify(ipad));
  check("★ 响应里说有 1 台旧版：换成了 https、只显示第一张", r.warnings.some((w) => w.includes("1 台") && w.includes("https")) &&
    r.warnings.some((w) => w.includes("第一张")), JSON.stringify(r.warnings));
  const allNew = { ...me, devices: [{ ...me.devices[0], supports: ["expiry", "httpmedia"] }] };
  kv.store.set("acct:acct0001", JSON.stringify(allNew));
  const fresh = await deliver(env, channel, [allNew], { body: "b", image: "http://cam.example/snap.jpg" });
  check("都是新版：个人通道的公网 http 没有提示", fresh.warnings.length === 0, JSON.stringify(fresh.warnings));
}

console.log("\n★ 群组：旧版 App（1.1 (155)）的成员不分局域网、https 的都加载 —— 群主写的局域网地址推给它们之前拿掉");
{
  const lan = { aps: {}, image: "https://192.168.1.20/a.jpg", icon: "https://nas.local/i.png", sound_url: "https://tts.example/a.mp3" };
  const forMember = legacyMediaPayload(lan, true);
  check("★ 成员：局域网的 https 图片、图标拿掉，链接铃声不动，原来那份不改",
    !("image" in forMember) && !("icon" in forMember) && forMember.sound_url === "https://tts.example/a.mp3" && lan.image === "https://192.168.1.20/a.jpg", JSON.stringify(forMember));
  check("成员：局域网的 http、内网后缀、数字写法也算", ["http://192.168.1.20/a.jpg", "https://router.lan/a", "https://2130706433/a", "https://[fd00::1]/a"]
    .every((image) => !("image" in legacyMediaPayload({ aps: {}, image }, true))));
  check("不是成员（创建者自己）：https 的局域网地址原样，同一份", legacyMediaPayload(lan) === lan);
  const publicMedia = legacyMediaPayload({ aps: {}, image: "http://cam.example/a.jpg", icon: "https://cdn.example/i.png" }, true);
  check("成员：公网的照旧（http 换成 https，https 原样）", publicMedia.image === "https://cam.example/a.jpg" && publicMedia.icon === "https://cdn.example/i.png", JSON.stringify(publicMedia));

  // 走一遍 deliver：群主的手机是旧版，成员一台旧版、一台新版
  const { env, kv, channel } = makeEnv({ group: true });
  const newToken = "f".repeat(64);
  const member = { ...teammate, devices: [...teammate.devices, { token: newToken, env: "sandbox", name: "新版", addedAt: 0, supports: ["expiry", "httpmedia"] }] };
  kv.store.set("acct:acct0002", JSON.stringify(member));
  const from = apns.length;
  const r = await deliver(env, channel, [me, member], { body: "门口有人", image: "https://192.168.1.20/snap.jpg", icon: "https://cdn.example/i.png" });
  const ownerPush = pushesTo(me.devices[0].token, from)[0]?.payload;
  const oldMember = pushesTo(teammate.devices[0].token, from)[0]?.payload;
  const newMember = pushesTo(newToken, from)[0]?.payload;
  check("三台都送到", r.delivered === 3, JSON.stringify(r));
  check("★ 群主自己的手机照原样（旧版也一样）", ownerPush?.image === "https://192.168.1.20/snap.jpg", JSON.stringify(ownerPush));
  check("★ 旧版 App 的成员：局域网的图拿掉，公网的图标留着", oldMember !== undefined && oldMember.image === undefined && oldMember.icon === "https://cdn.example/i.png", JSON.stringify(oldMember));
  check("新版 App 的成员：原样（App 自己不加载局域网的）", newMember?.image === "https://192.168.1.20/snap.jpg", JSON.stringify(newMember));
  check("发送方看得到成员那里不加载", r.warnings.some((w) => w.includes("群成员的手机不加载局域网")), JSON.stringify(r.warnings));
}

console.log("\n★ ttl：payload 带到期时刻，5 分钟以上的排上到期撤回，cron 到点推出去");
{
  const { env, kv, channel, recipients } = expiryEnv();
  const before = Date.now();
  const r = await deliver(env, channel, recipients, { body: "验证码 482913", ttl: "600", id: "otp" });
  const sent = apns.at(-1)?.payload;
  check("★ payload 带 expires（Unix 秒）", typeof sent?.expires === "number" && sent.expires >= Math.floor((before + 600_000) / 1000) && sent.expires <= Math.floor((Date.now() + 600_000) / 1000), JSON.stringify(sent?.expires));
  check("★ 同一个到期时刻也交给 APNs（apns-expiration，Unix 秒）：手机离线时，过了期 Apple 就不再投递", apns.at(-1)?.headers["apns-expiration"] === String(sent?.expires), JSON.stringify(apns.at(-1)?.headers));
  await deliver(env, channel, recipients, { body: "没有有效期", id: "plain" });
  check("没带 ttl 的不带 apns-expiration（照 Apple 的默认）", apns.at(-1)?.payload.id === "plain" && apns.at(-1)?.headers["apns-expiration"] === undefined, JSON.stringify(apns.at(-1)?.headers));
  const meta = kv.meta.get("expire:chan0001:otp");
  check("★ 排上了到期撤回：metadata 只有通道 id、消息 id 和时刻", meta?.channelId === "chan0001" && meta?.messageId === "otp" && meta?.at === sent.expires * 1000 + (meta.at % 1000) && !JSON.stringify(meta).includes("482913"), JSON.stringify(meta));
  const devicesRecorded = JSON.parse(kv.store.get("expire:chan0001:otp") ?? "null");
  check("★ 值是收到了这条的设备摘要（16 位十六进制），不含令牌、不含内容",
    Array.isArray(devicesRecorded) && devicesRecorded.length === 1 && /^[0-9a-f]{16}$/.test(devicesRecorded[0]) &&
    !kv.store.get("expire:chan0001:otp").includes("a".repeat(16)) && !kv.store.get("expire:chan0001:otp").includes("482913"), kv.store.get("expire:chan0001:otp"));
  check("KV 自己过期比到期时刻多留一天", kv.ttl.get("expire:chan0001:otp") >= 600 + 86_400 - 2);
  check("没有提示", r.warnings.length === 0, JSON.stringify(r.warnings));

  await deliver(env, channel, recipients, { body: "短的", ttl: "60", id: "short" });
  check("★ 5 分钟以内的不排（cron 赶不上），只靠手机按 expires 清理", !kv.store.has("expire:chan0001:short") && typeof apns.at(-1)?.payload.expires === "number");

  const pushes = apns.length;
  await runReminders(env, Date.now() + 5 * 60_000);
  check("没到点的不撤", apns.length === pushes && kv.store.has("expire:chan0001:otp"));
  const report = await runReminders(env, meta.at + 1000);
  const retraction = apns.at(-1)?.payload;
  check("★ 到点推一条到期撤回：delete=1、同一个 id、reason=expired、标题「此消息已过期」、静默",
    report.expired === 1 && retraction?.delete === "1" && retraction.id === "otp" && retraction.reason === "expired" &&
    retraction.aps.alert.title === EXPIRED_TITLE && retraction.aps["interruption-level"] === "passive" && !JSON.stringify(retraction).includes("482913"), JSON.stringify(retraction));
  check("推完删掉记录", !kv.store.has("expire:chan0001:otp"));
  check("再跑一轮什么都不推", (await runReminders(env, meta.at + 60_000)).expired === 0);

  await deliver(env, channel, recipients, { body: "v1", ttl: "600", id: "upd" });
  check("前置：排上了", kv.store.has("expire:chan0001:upd"));
  await deliver(env, channel, recipients, { body: "v2 不带 ttl", id: "upd" });
  check("★ 同一个 id 的新一版没带 ttl：到期撤回作废，不会到点把新的一版撤掉", !kv.store.has("expire:chan0001:upd"));
  await deliver(env, channel, recipients, { body: "v1", ttl: "600", id: "gone" });
  await deliver(env, channel, recipients, { delete: "1", id: "gone" });
  check("撤回了的也作废", !kv.store.has("expire:chan0001:gone"));
  check("cancelExpiry 没有记录时返回 false", (await cancelExpiry(env, "chan0001", "nothing")) === false);

  await deliver(env, channel, recipients, { body: "v1", ttl: "600", id: "stale" });
  const staleAt = kv.meta.get("expire:chan0001:stale").at;
  kv.meta.set("expire:chan0001:stale", { ...kv.meta.get("expire:chan0001:stale"), sentAt: 1 });
  const listedOld = { ...kv.meta.get("expire:chan0001:stale") };
  const origList = kv.list;
  // 列表是旧的（列到的发出时刻和再读一遍的对不上）：不推
  kv.list = async (opts) => { const out = await origList.call(kv, opts); out.keys = out.keys.map((k) => (k.name === "expire:chan0001:stale" ? { ...k, metadata: { ...listedOld, sentAt: 2 } } : k)); return out; };
  const beforeStale = apns.length;
  await runReminders(env, staleAt + 1000);
  kv.list = origList;
  check("★ 列表是旧的、这一版已经换了：不推", apns.filter((a, i) => i >= beforeStale && a.payload.id === "stale").length === 0);
}

console.log("\n★ ttl 和重复提醒：到期之后不再提醒");
{
  const { env, channel, recipients, pending } = makeEnv();
  const short = await deliver(env, channel, recipients, { body: "b", ttl: "120", repeat: "5", id: "rt1" });
  check("★ 比提醒间隔还短：只推这一次，说明原因", short.repeat === undefined && pending("rt1") === null && short.warnings.some((w) => w.includes("ttl")), JSON.stringify(short.warnings));
  const capped = await deliver(env, channel, recipients, { body: "b", ttl: "900", repeat: "5", id: "rt2" });
  check("★ 有效期 15 分钟：提醒到期为止（不是一小时）", capped.repeat && capped.repeat.until <= Date.now() + 900_000 && pending("rt2")?.until === capped.repeat.until, JSON.stringify(capped.repeat));
}

console.log("\n★ 到期撤回只推给认得它的设备：旧版 App 当它是发送方撤回，连收藏的一起删");
{
  // 同一个账号两台：iPhone 装的新版（报了 expiry），iPad 还是 1.1 (155)（什么都没报）
  const { env, kv, channel } = makeEnv();
  const ipadToken = "c".repeat(64);
  const mixed = { ...me, devices: [{ ...me.devices[0], supports: ["expiry"] }, { token: ipadToken, env: "sandbox", name: "iPad", addedAt: 0 }] };
  kv.store.set("acct:acct0001", JSON.stringify(mixed));
  const from = apns.length;
  const r = await deliver(env, channel, [mixed], { body: "验证码 1", ttl: "600", id: "mix" });
  check("前置：两台都送到了，都带 expires", r.delivered === 2 && pushesTo(ipadToken, from).length === 1 && typeof pushesTo(ipadToken, from)[0].payload.expires === "number");
  const at = kv.meta.get("expire:chan0001:mix")?.at;
  check("排上了，只记了 iPhone 一台", JSON.parse(kv.store.get("expire:chan0001:mix") ?? "[]").length === 1);
  const before = apns.length;
  const report = await runReminders(env, at + 1000);
  check("★ 到点只推给 iPhone", report.expired === 1 && pushesTo(me.devices[0].token, before).length === 1 && pushesTo(me.devices[0].token, before)[0].payload.reason === "expired");
  check("★ 旧版 App 的 iPad 什么都收不到（ttl 在它那里不起作用，这条照常留着）", pushesTo(ipadToken, before).length === 0);

  // 全是旧版 App：根本不排，到点什么都不推
  kv.store.set("acct:acct0001", JSON.stringify(me));
  const old = await deliver(env, channel, [me], { body: "验证码 2", ttl: "600", id: "old" });
  check("★ 收到的都是旧版 App：照常送达、带 expires，不排到期撤回", old.delivered === 1 && typeof apns.at(-1)?.payload.expires === "number" && !kv.store.has("expire:chan0001:old") && old.warnings.length === 0, JSON.stringify(old.warnings));
  const quiet = apns.length;
  await runReminders(env, Date.now() + 3_600_000);
  check("到点什么都不推", apns.length === quiet);

  // 排下之后这台装回了旧版（再登记时不报了）：到点不推
  kv.store.set("acct:acct0001", JSON.stringify(withExpiry(me)));
  await deliver(env, channel, [withExpiry(me)], { body: "验证码 3", ttl: "600", id: "downgrade" });
  check("前置：排上了", kv.store.has("expire:chan0001:downgrade"));
  kv.store.set("acct:acct0001", JSON.stringify(me));
  const down = apns.length;
  await runReminders(env, kv.meta.get("expire:chan0001:downgrade").at + 1000);
  check("★ 到点时这台不再报 expiry：不推，记录删掉", apns.length === down && !kv.store.has("expire:chan0001:downgrade"));

  // 同一个 id 的新一版带了 ttl、却只送到了旧版 App：之前那一版排下的作废，不会到点撤掉新的一版
  kv.store.set("acct:acct0001", JSON.stringify(withExpiry(me)));
  await deliver(env, channel, [withExpiry(me)], { body: "v1", ttl: "600", id: "swap" });
  check("前置：v1 排上了", kv.store.has("expire:chan0001:swap"));
  await deliver(env, channel, [me], { body: "v2", ttl: "900", id: "swap" });
  check("★ v2 一台认得的都没送到：v1 的到期撤回作废", !kv.store.has("expire:chan0001:swap"));

  // 这一版之前留下的空记录（不知道送到了谁）：一台都不推
  kv.store.set("acct:acct0001", JSON.stringify(withExpiry(me)));
  await kv.put("expire:chan0001:legacy", "", { metadata: { at: Date.now() - 1000, sentAt: 1, channelId: "chan0001", messageId: "legacy" } });
  const legacy = apns.length;
  await runReminders(env, Date.now());
  check("★ 没记下设备的记录：不推，删掉", apns.length === legacy && !kv.store.has("expire:chan0001:legacy"));

  // 直接调 deliver 的到期撤回（不经 cron）也只给认得它的设备
  const direct = apns.length;
  const d = await deliver(env, channel, [mixed], { id: "mix2", delete: "1", reason: "expired" }, { expiry: true });
  check("★ deliver 的 expiry：旧版 App 的设备一律跳过", d.delivered === 1 && pushesTo(ipadToken, direct).length === 0 && pushesTo(me.devices[0].token, direct).length === 1);
  const none = await deliver(env, channel, [me], { id: "mix3", delete: "1", reason: "expired" }, { expiry: true });
  check("一台认得的都没有：一条都不推", none.delivered === 0 && apns.length === direct + 1);
}

console.log("\n★ 后加的内置铃声：旧版 App 手机上没有，推给它时换成最早 5 个里最接近的");
{
  const FIRST = ["alert_urgent", "alert_siren", "alert_radar", "chime_soft", "chime_rise"];
  const oldApp = { token: "x", env: "sandbox", name: "1.1 (155)", addedAt: 0 };
  const newApp = { ...oldApp, supports: ["expiry"] };
  const later = BUILTIN_SOUNDS.filter((s) => !FIRST.includes(s));
  const swapped = later.map((s) => soundForDevice(`${s}.caf`, oldApp));
  check(`★ 后加的 ${later.length} 个都换成最早 5 个里的一个（带 .caf）`, later.length === 27
    && swapped.every((s) => typeof s === "string" && FIRST.includes(s.replace(/\.caf$/, "")) && s.endsWith(".caf")), swapped.join(" "));
  check("告警类换成告警类，别的换成提示类", later.every((s, i) => s.startsWith("alert_") === swapped[i].startsWith("alert_")));
  check("不带 .caf、大小写不同也认", soundForDevice("chime_bell", oldApp) === "chime_soft.caf" && soundForDevice(" Alert_Ringer.CAF ", oldApp) === "alert_urgent.caf");
  check("★ 新版 App（报了 expiry）原样", later.every((s) => soundForDevice(`${s}.caf`, newApp) === `${s}.caf`));
  check("最早 5 个、default、自己录的、不认识的、没有铃声：原样",
    ["alert_siren", "chime_rise.caf", "default", "rec_1733.caf", "foghorn"].every((s) => soundForDevice(s, oldApp) === s)
      && soundForDevice(undefined, oldApp) === undefined);

  // 同一个账号两台：iPhone 装的新版，iPad 还是 1.1 (155)
  const { env, channel } = makeEnv();
  const ipadToken = "e".repeat(64);
  const mixed = { ...me, devices: [{ ...me.devices[0], supports: ["expiry"] }, { token: ipadToken, env: "sandbox", name: "iPad", addedAt: 0 }] };
  const from = apns.length;
  const r = await deliver(env, channel, [mixed], { body: "闹钟", sound: "alarm", id: "snd" });
  const phone = pushesTo(me.devices[0].token, from)[0]?.payload;
  const ipad = pushesTo(ipadToken, from)[0]?.payload;
  check("★ alarm：新版响电铃，旧版响紧急三连（它有的、最接近的），都不提醒", r.delivered === 2
    && phone?.aps.sound === "alert_ringer.caf" && ipad?.aps.sound === "alert_urgent.caf" && r.warnings.length === 0, JSON.stringify([phone?.aps, ipad?.aps, r.warnings]));
  check("只换铃声，别的都一样", ipad && phone && JSON.stringify({ ...ipad, aps: { ...ipad.aps, sound: 0 } }) === JSON.stringify({ ...phone, aps: { ...phone.aps, sound: 0 } }));
  const from2 = apns.length;
  await deliver(env, channel, [mixed], { body: "原有的", sound: "alert_siren", id: "snd2" });
  check("最早 5 个两台都原样", pushesTo(me.devices[0].token, from2)[0]?.payload.aps.sound === "alert_siren" && pushesTo(ipadToken, from2)[0]?.payload.aps.sound === "alert_siren");
}

console.log("\n★ 群里的到期撤回：只推给当初收到了、现在还在群里的人");
{
  const { env, kv, channel, recipients } = expiryEnv({ group: true });
  const late = { id: "acct0003", secretHash: "x", channelIds: ["chan0001"], createdAt: 0, updatedAt: 0, devices: [{ token: "d".repeat(64), env: "sandbox", name: "后来的", addedAt: 0, supports: ["expiry"] }] };
  kv.store.set("acct:acct0003", JSON.stringify(late));
  const ownerToken = me.devices[0].token;
  const memberToken = teammate.devices[0].token;
  const lateToken = late.devices[0].token;

  await deliver(env, channel, recipients, { body: "验证码 4", ttl: "600", id: "grp" });
  check("前置：群主、成员两台都排上了", JSON.parse(kv.store.get("expire:chan0001:grp") ?? "[]").length === 2);
  // 发出之后才有人加入
  kv.store.set("chan:chan0001", JSON.stringify({ ...channel, memberIds: ["acct0002", "acct0003"] }));
  const before = apns.length;
  await runReminders(env, kv.meta.get("expire:chan0001:grp").at + 1000);
  check("★ 群主、原来的成员收到到期撤回", pushesTo(ownerToken, before).length === 1 && pushesTo(memberToken, before).length === 1);
  check("★ 之后才加入的成员没收到过这条，也收不到它的到期撤回", pushesTo(lateToken, before).length === 0);

  // 发出之后成员被移出了群
  const now = { ...channel, memberIds: ["acct0002", "acct0003"] };
  await deliver(env, now, [...recipients, late], { body: "验证码 5", ttl: "600", id: "grp2" });
  check("前置：三台都排上了", JSON.parse(kv.store.get("expire:chan0001:grp2") ?? "[]").length === 3);
  kv.store.set("chan:chan0001", JSON.stringify({ ...channel, memberIds: ["acct0003"] }));
  const removed = apns.length;
  await runReminders(env, kv.meta.get("expire:chan0001:grp2").at + 1000);
  check("★ 被移出的成员收不到", pushesTo(memberToken, removed).length === 0);
  check("还在群里的照常收到", pushesTo(ownerToken, removed).length === 1 && pushesTo(lateToken, removed).length === 1);
}

console.log("\n★ 到期撤回每个通道最多 100 条");
{
  const { env, kv, channel, recipients } = expiryEnv();
  for (let i = 0; i < MAX_EXPIRIES_PER_CHANNEL; i++) await kv.put(`expire:chan0001:full${i}`, "", { metadata: { at: Date.now() + 3_600_000, sentAt: 1, channelId: "chan0001", messageId: `full${i}` } });
  const r = await deliver(env, channel, recipients, { body: "b", ttl: "3600", id: "over" });
  check("★ 满了：照常送达，不排，说明一声", r.delivered > 0 && !kv.store.has("expire:chan0001:over") && r.warnings.includes(EXPIRY_FULL), JSON.stringify(r.warnings));
}

console.log("\n★ 限流分档：超过 60 条静默送达，超过 300 条才拒收");
{
  const { env, channel, recipients } = makeEnv();
  const deny = { limit: async () => ({ success: false }) };
  const allowAll = { limit: async () => ({ success: true }) };
  check("没超软上限：ok", (await pushGate({ ...env, RL_PUSH: allowAll, RL_PUSH_HARD: deny }, channel, recipients)) === "ok");
  check("★ 超过软上限、没到硬上限：soft", (await pushGate({ ...env, RL_PUSH: deny, RL_PUSH_HARD: allowAll }, channel, recipients)) === "soft");
  check("两个都超：hard", (await pushGate({ ...env, RL_PUSH: deny, RL_PUSH_HARD: deny }, channel, recipients)) === "hard");
  check("★ 没配硬上限的绑定（旧的部署）：照旧直接拒收，不会变成不设上限", (await pushGate({ ...env, RL_PUSH: deny }, channel, recipients)) === "hard");
  const r = await deliver(env, channel, recipients, { body: "第 61 条", level: "timeSensitive", sound: "alert_siren", repeat: "5", id: "flood" }, { throttled: true });
  const sent = apns.at(-1)?.payload;
  check("★ 静默送达：passive、不带铃声、不排重复提醒，warnings 写明", sent?.aps["interruption-level"] === "passive" && sent.aps.sound === undefined && r.repeat === undefined && r.warnings.includes(THROTTLED_QUIET), JSON.stringify(sent?.aps));

  // 告警风暴里同一件事的重发落进了软上限：自己静默、不排新提醒，但之前那一版正在响的提醒不能停
  const storm = makeEnv();
  const firing = await deliver(storm.env, storm.channel, storm.recipients, { body: "db-down", level: "timeSensitive", repeat: "5", id: "db-down" });
  check("先排上了重复提醒", firing.repeat !== undefined && storm.pending("db-down") !== null);
  await deliver(storm.env, storm.channel, storm.recipients, { body: "db-down", level: "timeSensitive", repeat: "5", id: "db-down" }, { throttled: true });
  check("★ 被限流压成静默的重发：正在响的提醒照旧（原先它把提醒取消了，告警风暴里提醒反而停了）", storm.pending("db-down") !== null);
  await deliver(storm.env, storm.channel, storm.recipients, { body: "已恢复", id: "db-down", status: "resolved" }, { throttled: true });
  check("被限流的「已恢复」照样停掉提醒", storm.pending("db-down") === null);
  await deliver(storm.env, storm.channel, storm.recipients, { body: "v1", repeat: "5", id: "cpu" });
  await deliver(storm.env, storm.channel, storm.recipients, { body: "v2 不要提醒了", id: "cpu" }, { throttled: true });
  check("被限流的新一版明说不重复（没带 repeat）：照样停掉", storm.pending("cpu") === null);

  // 先过软上限、再过硬上限：两种提醒各一次。共用一个标记的话，被拒收的那些创建者一小时里都不知道
  const notes = makeEnv();
  const softGate = { ...notes.env, RL_PUSH: deny, RL_PUSH_HARD: allowAll };
  const hardGate = { ...notes.env, RL_PUSH: deny, RL_PUSH_HARD: deny };
  const before = apns.length;
  await pushGate(softGate, notes.channel, notes.recipients);
  await pushGate(softGate, notes.channel, notes.recipients);
  await pushGate(hardGate, notes.channel, notes.recipients);
  await pushGate(hardGate, notes.channel, notes.recipients);
  const titles = apns.slice(before).map((n) => n.payload.aps.alert.title);
  check("★ 先提醒「多出来的静默送达」，开始拒收时再提醒「已暂时拒收」，各自一小时一次",
    titles.length === 2 && titles[0]?.includes("静默送达") && titles[1]?.includes("已暂时拒收"), JSON.stringify(titles));
  check("两个标记各自一小时过期", notes.kv.ttl.get("rlnote:soft:chan0001") === 3600 && notes.kv.ttl.get("rlnote:chan0001") === 3600);
}

console.log("\n★ 高频通道：个人通道 300 条照常响、1200 条以内静默送达；提示文字按通道的真实数字说");
{
  const deny = { limit: async () => ({ success: false }) };
  const allowAll = { limit: async () => ({ success: true }) };
  const both = { RL_PUSH: allowAll, RL_PUSH_HARD: allowAll, RL_PUSH_BURST: allowAll, RL_PUSH_BURST_HARD: allowAll };
  const plain = makeEnv();
  const burst = makeEnv({ policy: { burst: true } });
  const groupBurst = makeEnv({ policy: { burst: true }, group: true });
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const up = { ring: 300, max: 1200 };
  check("普通的个人通道：60 / 300，还能打开高频（upgrade 是打开后的那一档）", same(pushLimits({ ...plain.env, ...both }, plain.channel), { ring: 60, max: 300, burst: false, upgrade: up }));
  check("没配硬上限的绑定：超过 60 就拒，说的也是 60；没有高频的绑定就不指开关", same(pushLimits({ ...plain.env, RL_PUSH: allowAll }, plain.channel), { ring: 60, max: 60, burst: false, upgrade: null }));
  check("★ 开了高频的个人通道：300 / 1200，不再指开关", same(pushLimits({ ...burst.env, ...both }, burst.channel), { ring: 300, max: 1200, burst: true, upgrade: null }));
  check("★ 群组开着也不算数（有成员）：照普通通道，也不指开关（群组开不了）", same(pushLimits({ ...groupBurst.env, ...both }, groupBurst.channel), { ring: 60, max: 300, burst: false, upgrade: null }));
  check("作为群建的（还没人加入）也不算", pushLimits({ ...burst.env, ...both }, { ...burst.channel, group: true }).burst === false && pushLimits({ ...burst.env, ...both }, { ...burst.channel, group: true }).upgrade === null);
  check("大陆部署记成群组范围的也不算", pushLimits({ ...burst.env, ...both }, { ...burst.channel, scope: "group" }).burst === false);
  check("★ 部署里没有高频的绑定（旧的 wrangler.toml、自建）：照普通通道算，说的数和实际拦的一致", same(pushLimits({ ...burst.env, RL_PUSH: allowAll, RL_PUSH_HARD: allowAll }, burst.channel), { ring: 60, max: 300, burst: false, upgrade: null }));
  check("只有高频的软上限绑定：300 以上就拒", same(pushLimits({ ...burst.env, RL_PUSH_BURST: allowAll }, burst.channel), { ring: 300, max: 300, burst: true, upgrade: null }));
  check("没开的个人通道、只有高频的软上限绑定：指过去的那一档也是 300 / 300", same(pushLimits({ ...plain.env, RL_PUSH: allowAll, RL_PUSH_BURST: allowAll }, plain.channel).upgrade, { ring: 300, max: 300 }));

  // 响应头里报的额度：部署里根本没有 RL_PUSH（谁也不拦）就不报
  const shown = pushLimits({ ...plain.env, ...both }, plain.channel);
  check("★ 有 RL_PUSH：报", advertisedLimits({ RL_PUSH: allowAll }, shown) === shown);
  check("★ 没有 RL_PUSH（本地、没配限流的自建）：不报 RateLimit-Policy", advertisedLimits({}, shown) === undefined);

  // 被限流的是还能打开高频的个人通道：回给发送方的话里指一下开关
  const plainLimits = pushLimits({ ...plain.env, ...both }, plain.channel);
  check("★ 静默送达的话指一下「高频通道」，说打开后约 300 条照常响", throttledQuiet(plainLimits).includes("「高频通道」") && throttledQuiet(plainLimits).includes("约 300 条照常响") && throttledQuiet(plainLimits).startsWith(THROTTLED_QUIET), throttledQuiet(plainLimits));
  check("★ 拒收的话也指一下，说打开后最多约 1200 条", throttledMessage(plain.channel, plainLimits).includes("「高频通道」") && throttledMessage(plain.channel, plainLimits).includes("最多约 1200 条"), throttledMessage(plain.channel, plainLimits));
  check("已经开着的、群组、部署里没有高频绑定的：不指", !throttledQuiet(pushLimits({ ...burst.env, ...both }, burst.channel)).includes("高频通道") &&
    !throttledMessage(groupBurst.channel, pushLimits({ ...groupBurst.env, ...both }, groupBurst.channel)).includes("高频通道") &&
    !throttledMessage(plain.channel, pushLimits({ ...plain.env, RL_PUSH: allowAll, RL_PUSH_HARD: allowAll }, plain.channel)).includes("高频通道"));

  // 高频通道数在另两个绑定上，普通的那两个一次都不碰
  const asked = [];
  const spy = (name, ok) => ({ limit: async ({ key }) => (asked.push(`${name}:${key}`), { success: ok }) });
  const burstEnv = { ...burst.env, RL_PUSH: spy("push", false), RL_PUSH_HARD: spy("hard", false), RL_PUSH_BURST: spy("burst", false), RL_PUSH_BURST_HARD: spy("bursthard", true) };
  check("★ 高频通道超过 300：soft", (await countPush(burstEnv, burst.channel)) === "soft");
  check("★ 计数只在高频的两个绑定上，键照旧是 push:{通道 id}", same(asked, ["burst:push:chan0001", "bursthard:push:chan0001"]), JSON.stringify(asked));
  burstEnv.RL_PUSH_BURST_HARD = deny;
  check("超过 1200：hard", (await countPush(burstEnv, burst.channel)) === "hard");
  burstEnv.RL_PUSH_BURST = allowAll;
  check("没超 300：ok", (await countPush(burstEnv, burst.channel)) === "ok");
  asked.length = 0;
  await countPush({ ...groupBurst.env, RL_PUSH: spy("push", true), RL_PUSH_BURST: spy("burst", true) }, groupBurst.channel);
  check("群组开着高频也照普通的绑定数", same(asked, ["push:push:chan0001"]), JSON.stringify(asked));

  const limits = pushLimits({ ...burst.env, ...both }, burst.channel);
  check("★ 拒收的话按通道的上限说：1200", throttledMessage(burst.channel, limits).includes("1200") && !throttledMessage(burst.channel, limits).includes("300"), throttledMessage(burst.channel, limits));
  check("普通通道照旧说 300", throttledMessage(plain.channel, pushLimits({ ...plain.env, ...both }, plain.channel)).includes("300"));
  check("★ 静默送达的话按照常响的额度说：300", throttledQuiet(limits).includes("300") && throttledQuiet(limits).includes("推得太多"), throttledQuiet(limits));
  check("普通通道那一句就是 THROTTLED_QUIET（60）", throttledQuiet({ ring: 60 }) === THROTTLED_QUIET && THROTTLED_QUIET.includes("60"));

  // 给创建者的提醒也按真实的数字：静默送达说 300，拒收说 1200（loc 的参数一样，App 按它本地化）
  const notes = makeEnv({ policy: { burst: true } });
  const before = apns.length;
  await pushGate({ ...notes.env, RL_PUSH_BURST: deny, RL_PUSH_BURST_HARD: allowAll }, notes.channel, notes.recipients);
  await pushGate({ ...notes.env, RL_PUSH_BURST: deny, RL_PUSH_BURST_HARD: deny }, notes.channel, notes.recipients);
  const [soft, hard] = apns.slice(before).map((n) => n.payload.aps.alert);
  check("★ 静默送达的提醒：超过 300 条", soft?.body?.includes("超过 300 条") && soft?.["loc-args"]?.at(-1) === "300", JSON.stringify(soft));
  check("★ 拒收的提醒：超过 1200 条", hard?.body?.includes("超过 1200 条") && hard?.["loc-args"]?.at(-1) === "1200", JSON.stringify(hard));
  check("已经开着高频的：提醒照原来那两句（不再指开关）", !soft?.body?.includes("高频通道") && !hard?.body?.includes("高频通道") && !soft?.["loc-key"]?.includes("高频通道"), JSON.stringify(soft));

  // 还能打开高频的个人通道被限流：给创建者的提醒先指开关，再说查脚本；正文就是键填上两个参数
  const nudge = makeEnv();
  const nudgeBefore = apns.length;
  await pushGate({ ...nudge.env, ...both, RL_PUSH: deny }, nudge.channel, nudge.recipients);
  await pushGate({ ...nudge.env, ...both, RL_PUSH: deny, RL_PUSH_HARD: deny }, nudge.channel, nudge.recipients);
  const [nudgeSoft, nudgeHard] = apns.slice(nudgeBefore).map((n) => n.payload.aps.alert);
  const filled = (a) => a?.["loc-key"]?.replace(/%@/g, (() => { let i = 0; return () => a["loc-args"][i++]; })());
  check("★ 没开高频的个人通道，静默送达的提醒指一下「高频通道」，数是 60", nudgeSoft?.["loc-key"]?.includes("打开「高频通道」") && nudgeSoft?.body?.includes("超过 60 条") &&
    nudgeSoft?.body === filled(nudgeSoft) && nudgeSoft?.["loc-args"]?.[0] === "我的告警", JSON.stringify(nudgeSoft));
  check("★ 拒收的提醒也指，数是 300", nudgeHard?.["loc-key"]?.includes("打开「高频通道」") && nudgeHard?.body?.includes("超过 300 条") && nudgeHard?.body === filled(nudgeHard), JSON.stringify(nudgeHard));
  const groupNudge = makeEnv({ group: true });
  const groupBefore = apns.length;
  await pushGate({ ...groupNudge.env, ...both, RL_PUSH: deny }, groupNudge.channel, groupNudge.recipients);
  const groupNote = apns.slice(groupBefore).map((n) => n.payload.aps.alert)[0];
  check("群组的提醒不指（群组开不了）", groupNote && !groupNote.body.includes("高频通道") && groupNote.body.includes("循环重发"), JSON.stringify(groupNote));
  const odd = makeEnv();
  odd.channel.name = "a%@b$&";
  const oddBefore = apns.length;
  await pushGate({ ...odd.env, ...both, RL_PUSH: deny }, odd.channel, odd.recipients);
  const oddNote = apns.slice(oddBefore).map((n) => n.payload.aps.alert)[0];
  check("通道名里带 %@、$& 也不串位", oddNote?.body?.startsWith("「a%@b$&」一分钟内收到超过 60 条"), JSON.stringify(oddNote));

  // 回给发送方：静默送达的这条带 throttled: "quiet"，warnings 里的数也是这个通道的
  const quietReport = await deliver({ ...burst.env, ...both }, burst.channel, burst.recipients, { body: "第 301 条" }, { throttled: true });
  check("★ 静默送达：报告里 throttled 为 quiet", quietReport.throttled === "quiet" && reportFields(quietReport).throttled === "quiet", JSON.stringify(reportFields(quietReport)));
  check("★ warnings 说的是 300（高频通道），不是写死的 60", quietReport.warnings.includes(throttledQuiet({ ring: 300 })) && !quietReport.warnings.includes(THROTTLED_QUIET), JSON.stringify(quietReport.warnings));
  const normal = await deliver(plain.env, plain.channel, plain.recipients, { body: "照常" });
  check("照常推的没有 throttled", normal.throttled === undefined && !("throttled" in reportFields(normal)));
  const dedupe = makeEnv({ policy: { dedupeWindow: 60 } });
  // 被限流的那条压成了静默（级别变了不算重复），所以两条都按限流推
  await deliver(dedupe.env, dedupe.channel, dedupe.recipients, { body: "一样的" }, { throttled: true });
  const merged = await deliver(dedupe.env, dedupe.channel, dedupe.recipients, { body: "一样的" }, { throttled: true });
  check("被去重压掉的（没推出去）不说 throttled", merged.suppressed === true && merged.throttled === undefined);
}

// ── 入口：整个 Worker 的 fetch，打包 src/index.ts ────────────────────

await build({
  entryPoints: [fileURLToPath(new URL("../src/index.ts", import.meta.url))],
  bundle: true,
  format: "esm",
  outfile: fileURLToPath(new URL("../.test-build/entry.mjs", import.meta.url)),
  logLevel: "error",
});
const { default: worker } = await import("../.test-build/entry.mjs");

/** 一台设备的 token：由账号 id 补足 64 位，一眼看得出是谁的 */
const tokenOf = (accountId) => accountId.padEnd(64, "0");

/** 入口测试的环境：几个通道（各带 key 指针）和它们的创建者、成员，都在内存 KV 里 */
function entryEnv(specs = [{}]) {
  const kv = memoryKV();
  const account = (id, channelId, extra = {}, devices = 1) => {
    // 第一台设备的 token 就是 tokenOf(id)，多出来的依次编号
    const list = Array.from({ length: devices }, (_, k) => ({ token: tokenOf(k ? `${id}d${k}` : id), env: "sandbox", name: id, addedAt: 0 }));
    const acct = { id, secretHash: "x", channelIds: [channelId], createdAt: 0, updatedAt: 0, devices: list, ...extra };
    kv.store.set(`acct:${id}`, JSON.stringify(acct));
    return acct;
  };
  const channels = specs.map((spec, i) => {
    const n = String(i).padStart(4, "0");
    const id = `chan${n}xx`;
    const owner = account(`owner${n}`, id, spec.owner, spec.devices);
    const memberIds = Array.from({ length: spec.members ?? 0 }, (_, j) => account(`m${n}x${String(j).padStart(3, "0")}`, id, {}, spec.devices).id);
    const channel = {
      id, key: `key${n}xxxxxx`, name: spec.name ?? `通道${i}`, ownerId: owner.id, memberIds, createdAt: 0, count: 0,
      ...(spec.policy ? { policy: spec.policy } : {}),
      ...(spec.defaults ? { defaults: spec.defaults } : {}),
    };
    kv.store.set(`ch:${channel.key}`, JSON.stringify({ id }));
    kv.store.set(`chan:${id}`, JSON.stringify(channel));
    return channel;
  });
  const env = { PIGEON_KV: kv, APNS_KEY_P8: privateKey, APNS_KEY_ID: "ABC1234DEF", APNS_TEAM_ID: "TEAM567890", APNS_TOPIC: "im.nfo.pigeon" };
  return { env, kv, channels };
}

const hit = (env, path, init = {}) => worker.fetch(new Request(`https://nfo.im${path}`, init), env);
/** 响应读成 { status, json, headers } */
const read = async (pending) => {
  const res = await pending;
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // 不是 JSON（落地页）交给断言
  }
  return { status: res.status, json, headers: res.headers, text };
};
const post = (body, headers = {}) => ({ method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
const lastAlert = () => apns.at(-1)?.payload.aps.alert ?? {};
const lastPushId = () => apns.at(-1)?.payload.id;

console.log("\n★ 入口：根路径、Bearer、.send、一行 curl");
{
  const { env, channels: [ch] } = entryEnv();
  const root = await read(hit(env, "/", { method: "POST", body: "磁盘满了" }));
  check("★ POST 到根路径 → 400，说清楚少了 key、该是什么样", root.status === 400 && root.json?.message === "地址少了 key，应为 https://nfo.im/{key}", root.text);
  check("GET 根路径照旧是落地页", (await read(hit(env, "/"))).headers.get("content-type").includes("text/html"));
  const bearer = await read(hit(env, "/", { method: "POST", headers: { authorization: `Bearer ${ch.key}`, "content-type": "text/plain" }, body: "来自 Bearer" }));
  check("★ Authorization: Bearer {key} 推到根路径", bearer.status === 200 && lastAlert().body === "来自 Bearer", bearer.text);
  const send = await read(hit(env, `/${ch.key}.send?title=${encodeURIComponent("标题")}&desp=${encodeURIComponent("正文")}`));
  check("★ /{key}.send?title=…&desp=… 照样推", send.status === 200 && lastAlert().title === "标题" && lastAlert().body === "正文", send.text);
  check(".send 跟在正文后面也去掉", (await hit(env, `/${ch.key}/${encodeURIComponent("正文二")}.send`)).status === 200 && lastAlert().body === "正文二");
  const curl = await read(hit(env, `/${ch.key}`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "磁盘满了" }));
  check("★ curl -d \"磁盘满了\" nfo.im/KEY 能送达", curl.status === 200 && lastAlert().body === "磁盘满了", curl.text);
  const titled = await read(hit(env, `/${ch.key}`, { method: "POST", headers: { Title: asHeader("备份失败"), Priority: "5", "content-type": "text/plain" }, body: "磁盘满了" }));
  check("★ 请求头 Title / Priority 生效", titled.status === 200 && lastAlert().title === "备份失败" && apns.at(-1)?.payload.aps["interruption-level"] === "time-sensitive", titled.text);
}

console.log("\n★ 链接预览、预取、HEAD：不推");
{
  const { env, channels: [ch] } = entryEnv();
  const before = apns.length;
  const head = await hit(env, `/${ch.key}/${encodeURIComponent("预览")}`, { method: "HEAD" });
  check("★ HEAD → 200，不推", head.status === 200 && apns.length === before);
  const prefetch = await read(hit(env, `/${ch.key}/x`, { headers: { "sec-purpose": "prefetch;prerender" } }));
  check("★ Sec-Purpose: prefetch → 200 {ok, skipped: preview}，不推", prefetch.status === 200 && prefetch.json?.ok === true && prefetch.json?.skipped === "preview" && apns.length === before, prefetch.text);
  check("Purpose: prefetch（旧写法）同样", (await read(hit(env, `/${ch.key}/x`, { headers: { purpose: "prefetch" } }))).json?.skipped === "preview");
  check("★ 链接预览爬虫（UA 带 bot）→ 不推", (await read(hit(env, `/${ch.key}/x`, { headers: { "user-agent": "Mozilla/5.0 (compatible; ExampleLinkBot/2.1)" } }))).json?.skipped === "preview" && apns.length === before);
  check("UA 带 crawler / spider / preview 同样", (await read(hit(env, `/${ch.key}/x`, { headers: { "user-agent": "example-crawler/1.0" } }))).json?.skipped === "preview" && (await read(hit(env, `/${ch.key}/x`, { headers: { "user-agent": "SomeUriPreview/0.5" } }))).json?.skipped === "preview");
  const named = Buffer.from("TWljcm9NZXNzZW5nZXI=", "base64").toString();
  check("★ UA 里只有自家 App 名字的预览（名单见 preview.ts）→ 不推", (await read(hit(env, `/${ch.key}/x`, { headers: { "user-agent": `Mozilla/5.0 (iPhone) Mobile ${named}/8.0.50` } }))).json?.skipped === "preview" && apns.length === before);
  check("没有 key 的 HEAD 也是 200：不透露 key 存不存在", (await hit(env, "/nosuchkey0000/x", { method: "HEAD" })).status === 200);
  check("★ 网站监控服务的 UA（…Robot/2.0）不误伤，照推", (await hit(env, `/${ch.key}/x`, { headers: { "user-agent": "Mozilla/5.0+(compatible; ExampleRobot/2.0)" } })).status === 200 && apns.length === before + 1);
  check("★ POST 就算 UA 带 bot 也照推：预览从不 POST", (await hit(env, `/${ch.key}`, { method: "POST", headers: { "user-agent": "MyAlertBot/1.0", "content-type": "text/plain" }, body: "告警" })).status === 200 && apns.length === before + 2);
  check("普通浏览器的 GET 照推", (await hit(env, `/${ch.key}/x`, { headers: { "user-agent": "Mozilla/5.0 (Macintosh) AppleWebKit/605.1.15 Safari/605.1.15" } })).status === 200 && apns.length === before + 3);
  check("型号里带全大写 BOT 的手机浏览器不当爬虫", (await hit(env, `/${ch.key}/x`, { headers: { "user-agent": "Mozilla/5.0 (Linux; Android 10; ABCBOT X30) Mobile Safari/537.36" } })).status === 200 && apns.length === before + 4);
  check("小写的 …robot 同样不误伤", (await hit(env, `/${ch.key}/x`, { headers: { "user-agent": "examplerobot/1.0" } })).status === 200 && apns.length === before + 5);
}

console.log("\n★ 限流：429 + Retry-After，各入口共用一份额度");
{
  const { env, kv, channels: [ch] } = entryEnv([{ members: 2, name: "生产告警" }]);
  const asked = [];
  env.RL_PUSH = { limit: async ({ key }) => (asked.push(key), { success: false }) };
  const before = apns.length;
  const res = await read(hit(env, `/${ch.key}/${encodeURIComponent("太快了")}`));
  check("★ 超限 → 429", res.status === 429, res.text);
  check("★ 头 Retry-After: 60，body 带中文 error 和 retry_after", res.headers.get("retry-after") === "60" && res.json?.retry_after === 60 && res.json?.error.includes("推送太频繁") && res.json?.message === res.json?.error, res.text);
  check("说清楚是哪个通道、每分钟多少条", res.json?.error.includes("生产告警") && res.json?.error.includes("60"));
  check("按通道 id 计", asked.at(-1) === `push:${ch.id}`);
  const notices = apns.slice(before);
  check("★ 给创建者推了一条提醒（群成员不打扰），不带被拒消息的内容", notices.length === 1 && notices[0].url.endsWith(tokenOf(ch.ownerId)) && !JSON.stringify(notices[0].payload).includes("太快了"));
  await hit(env, `/${ch.key}/again`);
  check("一小时内不再提醒", apns.length === before + 1 && kv.store.has(`rlnote:${ch.id}`));
  const hook = await read(hit(env, `/hook/${ch.key}/uptimekuma`, post({ heartbeat: { status: 0, msg: "timeout" }, monitor: { name: "官网" } })));
  check("★ /hook 同一份额度 → 429", hook.status === 429 && hook.headers.get("retry-after") === "60", hook.text);
  const batch = await read(hit(env, "/push", post({ device_key: ch.key, body: "批量" })));
  check("★ /push 全被限流 → 429（不是 400）", batch.status === 429 && batch.headers.get("retry-after") === "60" && batch.json?.error.includes("推送太频繁"), batch.text);
  check("被限流的一条都没推", apns.length === before + 1);
  env.RL_PUSH = { limit: async () => ({ success: true }) };
  check("没超限照常推", (await hit(env, `/${ch.key}/ok`)).status === 200);
}

console.log("\n★ 入口：高频通道按 300 / 1200 说话，RateLimit-Policy 也是这两个数");
{
  const { env, channels: [ch] } = entryEnv([{ name: "短信转发", policy: { burst: true } }]);
  const asked = [];
  env.RL_PUSH = { limit: async ({ key }) => (asked.push(key), { success: false }) };
  env.RL_PUSH_HARD = { limit: async ({ key }) => (asked.push(key), { success: false }) };
  env.RL_PUSH_BURST = { limit: async () => ({ success: false }) };
  env.RL_PUSH_BURST_HARD = { limit: async () => ({ success: true }) };
  const policy = '"ring";q=300;w=60, "max";q=1200;w=60';
  const soft = await read(hit(env, `/${ch.key}/${encodeURIComponent("第 301 条")}`));
  check("★ 超过 300：照样 200、静默送达，throttled: quiet，warnings 说的是 300", soft.status === 200 && soft.json?.data.throttled === "quiet" &&
    soft.json?.data.warnings.includes(throttledQuiet({ ring: 300 })) && apns.at(-1)?.payload.aps["interruption-level"] === "passive", soft.text);
  check("★ RateLimit-Policy 写的是高频的两档", soft.headers.get("ratelimit-policy") === policy, soft.headers.get("ratelimit-policy"));
  check("普通通道的两个绑定一次都没数", asked.length === 0, JSON.stringify(asked));
  env.RL_PUSH_BURST_HARD = { limit: async () => ({ success: false }) };
  const hard = await read(hit(env, `/${ch.key}/${encodeURIComponent("第 1201 条")}`));
  check("★ 超过 1200：429，说的是每分钟约 1200 条，带 Retry-After 和 RateLimit", hard.status === 429 && hard.json?.error.includes("1200") && hard.headers.get("retry-after") === "60" &&
    hard.headers.get("ratelimit-policy") === policy && hard.headers.get("ratelimit") === '"max";r=0;t=60', hard.text);
  const hook = await read(hit(env, `/hook/${ch.key}/uptimekuma`, post({ heartbeat: { status: 0, msg: "timeout" }, monitor: { name: "官网" } })));
  check("/hook 同一份额度，429 也带这两个数", hook.status === 429 && hook.json?.error.includes("1200") && hook.headers.get("ratelimit-policy") === policy, hook.text);
}

console.log("\n★ 入口：/hook、Alertmanager 投递之后的回应都带 RateLimit-Policy；没有限流绑定的部署不报；没开高频的个人通道指一下开关");
{
  const { env, channels: [ch] } = entryEnv([{ name: "短信转发" }]);
  const start = apns.length;
  const policy = '"ring";q=60;w=60, "max";q=300;w=60';
  const alerts = (fp) => post({
    version: "4", status: "firing", receiver: "pigeon", groupKey: `{}:{alertname="${fp}"}`, groupLabels: { alertname: fp },
    alerts: [{ status: "firing", labels: { alertname: fp }, annotations: { summary: "磁盘" }, startsAt: new Date().toISOString(), endsAt: "0001-01-01T00:00:00Z", fingerprint: fp.padEnd(16, "0") }],
  });
  const kuma = post({ heartbeat: { status: 0, msg: "timeout" }, monitor: { name: "官网" } });
  const bare = await read(hit(env, `/hook/${ch.key}/alertmanager`, alerts("a1")));
  const bareKuma = await read(hit(env, `/hook/${ch.key}/uptimekuma`, kuma));
  const barePath = await read(hit(env, `/${ch.key}/${encodeURIComponent("没配限流")}`));
  check("★ 部署里没有 RL_PUSH（谁也不拦）：路径式、/hook、Alertmanager 都不报 RateLimit-Policy",
    bare.status === 200 && bareKuma.status === 200 && barePath.status === 200 && [bare, bareKuma, barePath].every((r) => r.headers.get("ratelimit-policy") === null),
    [bare, bareKuma, barePath].map((r) => r.headers.get("ratelimit-policy")).join(" | "));

  env.RL_PUSH = { limit: async () => ({ success: true }) };
  env.RL_PUSH_HARD = { limit: async () => ({ success: true }) };
  env.RL_PUSH_BURST = { limit: async () => ({ success: true }) };
  env.RL_PUSH_BURST_HARD = { limit: async () => ({ success: true }) };
  const am = await read(hit(env, `/hook/${ch.key}/alertmanager`, alerts("a2")));
  check("★ Alertmanager 照常推：带 RateLimit-Policy，不带 RateLimit", am.status === 200 && am.headers.get("ratelimit-policy") === policy && am.headers.get("ratelimit") === null, `${am.status} ${am.headers.get("ratelimit-policy")}`);
  const dup = await read(hit(env, `/hook/${ch.key}/uptimekuma`, kuma));
  check("/hook 被去重压掉的（或照常推的）也带 RateLimit-Policy", dup.status === 200 && dup.headers.get("ratelimit-policy") === policy, `${dup.text} ${dup.headers.get("ratelimit-policy")}`);

  env.RL_PUSH = { limit: async () => ({ success: false }) };
  const amSoft = await read(hit(env, `/hook/${ch.key}/alertmanager`, alerts("a3")));
  check("★ Alertmanager 静默送达的：带 RateLimit-Policy 和 RateLimit（ring 用完了）", amSoft.status === 200 && amSoft.headers.get("ratelimit-policy") === policy && amSoft.headers.get("ratelimit") === '"ring";r=0;t=60', `${amSoft.text} ${amSoft.headers.get("ratelimit")}`);
  const soft = await read(hit(env, `/${ch.key}/${encodeURIComponent("短信第 61 条")}`));
  check("★ 没开高频的个人通道被静默送达：warnings 里指一下「高频通道」，说打开后约 300 条照常响",
    soft.status === 200 && soft.json?.data.throttled === "quiet" && soft.json?.data.warnings.some((w) => w.includes("「高频通道」") && w.includes("约 300 条照常响")), soft.text);
  env.RL_PUSH_HARD = { limit: async () => ({ success: false }) };
  const hard = await read(hit(env, `/${ch.key}/${encodeURIComponent("短信第 301 条")}`));
  check("★ 拒收（429）的话也指一下，数是打开后的约 1200 条；Retry-After 照旧", hard.status === 429 && hard.json?.error.includes("「高频通道」") && hard.json?.error.includes("1200") && hard.headers.get("retry-after") === "60", hard.text);
  const notices = apns.slice(start).filter((n) => n.payload.aps.alert?.["loc-key"]?.includes("打开「高频通道」"));
  check("★ 给创建者的两种提醒都指了开关", notices.length === 2, String(notices.length));
}

console.log("\n★ 查不存在的 key：超了按 IP 限流");
{
  const { env, channels: [ch] } = entryEnv();
  const asked = [];
  env.RL_IP = { limit: async ({ key }) => (asked.push(key), { success: asked.length <= 1 }) };
  const ip = { "cf-connecting-ip": "203.0.113.5" };
  check("第一次 → 404", (await hit(env, "/nosuchkey0000/x", { headers: ip })).status === 404);
  const second = await read(hit(env, "/nosuchkey0001/x", { headers: ip }));
  check("★ 超了 → 429 + Retry-After", second.status === 429 && second.headers.get("retry-after") === "60" && second.json?.error.includes("不存在的 key"), second.text);
  const n = asked.length;
  check("★ 存在的 key 不受它影响，也不计数", (await hit(env, `/${ch.key}/x`, { headers: ip })).status === 200 && asked.length === n);
  check("/hook 查不到 key 同样计", (await hit(env, "/hook/nosuchkey0002/github", { ...post({ zen: "x" }), headers: { ...ip, "content-type": "application/json" } })).status === 429);
  const batch = await read(hit(env, "/push", { ...post({ device_keys: ["nosuchkey0003", ch.key], body: "b" }), headers: { ...ip, "content-type": "application/json" } }));
  check("/push 里查不到的 key 同样计；存在的照推", batch.status === 200 && batch.json?.data.results[0].error.includes("不存在的 key") && batch.json?.data.results[1].delivered === 1, batch.text);
}

console.log("\n★ 只收加密：密文之外带明文字段也拒");
{
  const { env, channels: [ch] } = entryEnv([{ policy: { e2eOnly: true }, defaults: { title: "默认标题" } }]);
  const mixed = await read(hit(env, `/${ch.key}/${encodeURIComponent("明文标题")}/${encodeURIComponent("明文正文")}?ciphertext=eA&iv=aXY`));
  check("★ /{key}/明文?ciphertext=x&iv=y → 400，点名是哪些明文", mixed.status === 400 && mixed.json?.message.startsWith("这个通道只收加密消息") && mixed.json?.message.includes("标题") && mixed.json?.message.includes("正文"), mixed.text);
  check("密文 + 明文链接也拒", (await hit(env, `/${ch.key}`, post({ ciphertext: "eA", iv: "aXY", url: "https://example.com" }))).status === 400);
  check("密文 + 请求头里的明文标题也拒", (await hit(env, `/${ch.key}`, post({ ciphertext: "eA", iv: "aXY" }, { Title: "leak" }))).status === 400);
  check("★ 只带密文（加上级别、id）→ 放行；通道默认值里的明文不算", (await hit(env, `/${ch.key}`, post({ ciphertext: "eA", iv: "aXY", level: "active", id: "e1" }))).status === 200);
  check("没带密文 → 400", (await hit(env, `/${ch.key}/${encodeURIComponent("明文")}`)).status === 400);
  const batch = await read(hit(env, "/push", post({ device_key: ch.key, ciphertext: "eA", iv: "aXY", title: "明文" })));
  check("/push 同样拒，原因写进 message", batch.status === 400 && batch.json?.message.includes("只收加密"), batch.text);
}
{
  // 先设了默认按钮、后打开「只收加密」：默认按钮不能随每条密文明文下发
  const { env, channels: [ch] } = entryEnv([{ policy: { e2eOnly: true }, defaults: { actions: "回滚=POST https://ci.example.com/rollback", callback: "https://hooks.example.com/e" } }]);
  const sealed = await read(hit(env, `/${ch.key}`, post({ ciphertext: "eA", iv: "aXY", id: "e2" })));
  const payload = apns.at(-1)?.payload ?? {};
  check("★ 只收加密的通道：通道默认的按钮不随密文下发", sealed.status === 200 && payload.id === "e2" && payload.actions === undefined && payload.act_sig === undefined, JSON.stringify(payload));
  check("★ warnings 里说明按钮没加上、为什么", (sealed.json?.data.warnings ?? []).some((w) => w.includes("按钮没加上") && w.includes("只收加密")), sealed.text);
}

console.log("\n★ 群组只接收消息：「回一句」不随群组的推送下发，推送照常；个人通道不受影响");
{
  const DROPPED = "「回一句」按钮没加上：群组只接收消息，群里不能回复";
  const { env, channels: [grp, solo, dflt] } = entryEnv([{ members: 2 }, {}, { members: 1, defaults: { actions: "回一句=reply; 收到" } }]);
  let before = apns.length;
  const mixed = await read(hit(env, `/${grp.key}`, post({ title: "要人回话", id: "g1", actions: [{ type: "http", label: "收到" }, { type: "reply", label: "回一句" }, { type: "copy", label: "复制", value: "SF1" }] })));
  const sent = apns.slice(before);
  const payload = sent[0]?.payload ?? {};
  check("★ 群组带 reply → 照常 200，三台设备都送到（不回 400）", mixed.status === 200 && sent.length === 3, mixed.text);
  check("★ payload 去掉 reply，剩下的照原顺序，凭据照签", payload.actions === JSON.stringify([{ t: "http", l: "收到" }, { t: "copy", l: "复制", v: "SF1" }]) && /^[A-Za-z0-9_-]{22}$/.test(payload.act_sig ?? ""), JSON.stringify(payload));
  check("★ warnings 说明「回一句」没加上、为什么", (mixed.json?.data.warnings ?? []).includes(DROPPED), mixed.text);

  before = apns.length;
  const only = await read(hit(env, `/${grp.key}`, post({ title: "只有回一句", id: "g2", actions: "回一句=reply https://hooks.example.com/r" })));
  const onlyPayload = apns.slice(before)[0]?.payload ?? {};
  check("★ 按钮只有 reply：照常送到，payload 不带 actions、act_sig", only.status === 200 && onlyPayload.id === "g2" && onlyPayload.actions === undefined && onlyPayload.act_sig === undefined, JSON.stringify(onlyPayload));
  check("同样在 warnings 里说明", (only.json?.data.warnings ?? []).includes(DROPPED), only.text);

  const fromDefaults = await read(hit(env, `/${dflt.key}`, post({ title: "用默认按钮", id: "g3" })));
  const dfltPayload = apns.at(-1)?.payload ?? {};
  check("★ 通道默认按钮里的 reply 同样去掉（之前是个人通道时设的）", fromDefaults.status === 200 && dfltPayload.id === "g3" && dfltPayload.actions === JSON.stringify([{ t: "http", l: "收到" }]) && (fromDefaults.json?.data.warnings ?? []).includes(DROPPED), `${dfltPayload.actions} ${fromDefaults.text}`);

  const personal = await read(hit(env, `/${solo.key}`, post({ title: "个人", id: "p1", actions: "回一句=reply; 收到" })));
  const soloPayload = apns.at(-1)?.payload ?? {};
  check("★ 个人通道的 reply 照常下发，没有警告", personal.status === 200 && soloPayload.id === "p1" && soloPayload.actions === JSON.stringify([{ t: "reply", l: "回一句" }, { t: "http", l: "收到" }]) && typeof soloPayload.act_sig === "string" && (personal.json?.data.warnings ?? []).length === 0, `${soloPayload.actions} ${personal.text}`);
}

console.log("\n★ 请求体没认出来：说出原因");
{
  const { env, channels: [ch] } = entryEnv();
  const empty = await read(hit(env, `/${ch.key}`, post({})));
  check("★ 什么都没认出来 → 400，并说清楚为什么", empty.status === 400 && empty.json?.message.includes("没有认得的字段"), empty.text);
  const generic = await read(hit(env, `/${ch.key}`, post({ foo: "bar" })));
  check("★ 认不出正文、但有字段 → 按通用 JSON 推出去，warnings 里说一句", generic.status === 200 && generic.json?.data.warnings.some((w) => w.includes("通用 JSON")), generic.text);
  const partial = await read(hit(env, `/${ch.key}/${encodeURIComponent("路径正文")}`, post({ foo: "bar" })));
  check("★ 路径给了正文、请求体没认出来：照推，warnings 里提一句", partial.status === 200 && partial.json?.data.warnings.some((w) => w.includes("没有认得的字段")), partial.text);
}

console.log("\n★ /push：个人通道 28 个 key，超预算整批拒；预算按人和设备估，不少于实际用的");
{
  const { env, channels } = entryEnv(Array.from({ length: 6 }, () => ({ members: 50 })));
  check("★ 数量上限按预算算：28 个个人通道，不少于原先的 20", MAX_BATCH_KEYS === Math.max(MIN_BATCH_KEYS, Math.floor(BATCH_BUDGET / PERSONAL_KEY_COST)) && MAX_BATCH_KEYS === 28 && MIN_BATCH_KEYS === 20, String(MAX_BATCH_KEYS));
  // 说出去的「28 个」要真放得下：新版 App 默认开着离线补收和实时活动
  const personal = { memberIds: [] };
  const device = { missed: 1, activityStartToken: "ab".repeat(16) };
  const oneDefault = [{ devices: [device] }];
  const twoDefault = [{ devices: [device, device] }];
  check("★ 一台设备、补收和实时活动都开、带 id 推：正好是 PERSONAL_KEY_COST，28 个放得下",
    batchCost(personal, oneDefault, { id: "x" }) === PERSONAL_KEY_COST && MAX_BATCH_KEYS * batchCost(personal, oneDefault, { id: "x" }) <= BATCH_BUDGET,
    String(batchCost(personal, oneDefault, { id: "x" })));
  check("★ 每人两台设备、都开着，不带 id 的推送：28 个也放得下（实时活动只有带 id 的才走）",
    batchCost(personal, twoDefault, {}) === 31 && MAX_BATCH_KEYS * batchCost(personal, twoDefault, {}) <= BATCH_BUDGET,
    String(batchCost(personal, twoDefault, {})));
  check("带 id 的推送、两台都开着实时活动：按最坏的算（41），放得少些但不少于下限 20 个",
    batchCost(personal, twoDefault, { id: "x" }) === 41 && MIN_BATCH_KEYS * 41 <= BATCH_BUDGET && batchCost(personal, twoDefault) === 41);
  const tooMany = await read(hit(env, "/push", post({ device_keys: Array.from({ length: MAX_BATCH_KEYS + 1 }, (_, i) => `k${i}xxxxxx`), body: "b" })));
  check(`★ ${MAX_BATCH_KEYS + 1} 个 key → 400，说清楚上限和群组地址`, tooMany.status === 400 && tooMany.json?.message.includes(String(MAX_BATCH_KEYS)) && tooMany.json?.message.includes("群组"), tooMany.text);
  const twentyOne = await read(hit(env, "/push", post({ device_keys: Array.from({ length: 21 }, (_, i) => `k${i}xxxxxx`), body: "b" })));
  check("21 个 key 不再按数量拒（原先上限 20）：逐个查，查不到的逐个报 404", twentyOne.status === 400 && twentyOne.json?.data?.length === 21 && twentyOne.json.data.every((r) => r.code === 404), twentyOne.text.slice(0, 200));
  const one = [{ devices: [{}] }];
  const fifty = Array.from({ length: 51 }, () => ({ devices: [{}, {}] }));
  check("★ 每个 key 按「查通道 + 每人一次账号 + 每台设备 3 个 + 固定开销」估", batchCost({ memberIds: [] }, one) === 22 && batchCost({ memberIds: Array(50).fill("x") }, fifty) === 375,
    `${batchCost({ memberIds: [] }, one)} ${batchCost({ memberIds: Array(50).fill("x") }, fifty)}`);
  const before = apns.length;
  const over = await read(hit(env, "/push", post({ device_keys: channels.slice(0, 5).map((c) => c.key), body: "大群" })));
  check(`★ 5 个 50 人群（估算 5×220 > ${BATCH_BUDGET}）→ 400，一条都没推`, over.status === 400 && over.json?.message.includes("分几批") && apns.length === before, over.text);
  check("★ 超预算时说清楚照这一批的样子放得下前几个", over.json?.message === overBudgetMessage(4) && over.json.message.includes("前 4 个"), over.text);
  const fits = await read(hit(env, "/push", post({ device_keys: channels.slice(0, 4).map((c) => c.key), body: "四个群" })));
  check("4 个 50 人群（估算 880）在预算内，照推", fits.status === 200 && fits.json?.data.delivered === 4 * 51, `${fits.status} ${fits.json?.data?.delivered}`);
}
{
  // 原先的漏洞：每人两台设备、APNs 出错要重试时，预算之内的一批实际超过 1000 个子请求，推到一半中断。
  // 这里把 KV 操作和 APNs 请求都数上，最坏的情形（每台都重试一次）也不能超过估算
  const { env, kv, channels } = entryEnv(Array.from({ length: 3 }, () => ({ members: 50, devices: 2 })));
  let ops = 0;
  const metered = Object.fromEntries(["get", "getWithMetadata", "put", "delete", "list"].map((name) => [name, (...args) => (ops++, kv[name](...args))]));
  const counted = { ...env, PIGEON_KV: metered };
  const perKey = batchCost(channels[0], Array.from({ length: 51 }, () => ({ devices: [{}, {}] })));
  const tooBig = await read(hit(counted, "/push", post({ device_keys: channels.map((c) => c.key), body: "三个群" })));
  check(`★ 3 个 50 人群、每人两台（估算 ${3 * perKey} > ${BATCH_BUDGET}）→ 400`, tooBig.status === 400 && tooBig.json?.message.includes("分几批"), tooBig.text);

  for (const status of [200, 503]) {
    ops = 0;
    const sentBefore = apns.length;
    apnsStatus = status;
    const r = await read(hit(counted, "/push", post({ device_keys: channels.slice(0, 2).map((c) => c.key), body: `两个群 ${status}`, id: `budget-${status}`, repeat: "5" })));
    apnsStatus = 200;
    const used = ops + (apns.length - sentBefore);
    const label = status === 200 ? "APNs 正常" : "APNs 全部 503、每台重试一次";
    check(`★ 2 个 50 人群、每人两台，${label}：实际 ${used} 个子请求 ≤ 估算 ${2 * perKey} ≤ ${BATCH_BUDGET}`,
      used <= 2 * perKey && 2 * perKey <= BATCH_BUDGET && (status === 200 ? r.status === 200 && r.json?.data.delivered === 2 * 102 : r.status !== 500),
      `used=${used} kv=${ops} apns=${apns.length - sentBefore} status=${r.status}`);
  }
}
{
  // 说出去的「一次 28 个」：每人两台设备、离线补收和实时活动都开着（新版 App 的默认），不带 id 的推送整批推得出去，
  // 实际用掉的子请求也不超过估算；带 id 的（可能开实时活动）按最坏的算，放不下时说清楚放得下前几个
  const { env, kv, channels } = entryEnv(Array.from({ length: MAX_BATCH_KEYS }, () => ({ devices: 2 })));
  for (const ch of channels) {
    const acct = JSON.parse(kv.store.get(`acct:${ch.ownerId}`));
    acct.devices = acct.devices.map((d) => ({ ...d, missed: 1, activityStartToken: "cd".repeat(16), activityStartTokenAt: 1 }));
    kv.store.set(`acct:${ch.ownerId}`, JSON.stringify(acct));
  }
  let ops = 0;
  const metered = Object.fromEntries(["get", "getWithMetadata", "put", "delete", "list"].map((name) => [name, (...args) => (ops++, kv[name](...args))]));
  const counted = { ...env, PIGEON_KV: metered };
  const keys = channels.map((c) => c.key);
  for (const status of [200, 503]) {
    ops = 0;
    const sentBefore = apns.length;
    apnsStatus = status;
    const r = await read(hit(counted, "/push", post({ device_keys: keys, body: `28 个人 ${status}` })));
    apnsStatus = 200;
    const used = ops + (apns.length - sentBefore);
    const label = status === 200 ? "APNs 正常" : "APNs 全部 503、每台重试一次";
    check(`★ ${MAX_BATCH_KEYS} 个个人通道、每人两台都开着补收和实时活动，不带 id，${label}：整批推出去，实际 ${used} 个子请求 ≤ ${BATCH_BUDGET}`,
      used <= BATCH_BUDGET && (status === 200 ? r.status === 200 && r.json?.data.delivered === 2 * MAX_BATCH_KEYS : r.status !== 400 && r.status !== 500),
      `used=${used} kv=${ops} apns=${apns.length - sentBefore} status=${r.status} ${r.text.slice(0, 200)}`);
  }
  const withId = await read(hit(env, "/push", post({ device_keys: keys, body: "带 id", id: "evt-1", status: "firing", live: "1" })));
  check("★ 同一批带 id、开实时活动：按最坏的算，整批拒，说清楚放得下前 21 个", withId.status === 400 && withId.json?.message === overBudgetMessage(21), withId.text);
}

console.log("\n★ /hook：适配器换了 id 算法，恢复时连上一版 id 的重复提醒和认领一起了结");
{
  const { env, kv, channels: [ch] } = entryEnv();
  // 上线前以旧 id（kuma-{名字}）触发、排着重复提醒、已经有人认领的事件
  const legacy = { channelId: ch.id, messageId: "kuma-官网", params: { body: "掉线", id: "kuma-官网", repeat: "5" }, every: 5, nextAt: Date.now() + 60_000, until: Date.now() + 3_000_000, count: 1, ownerId: ch.ownerId };
  const seed = () => {
    kv.store.set(`repeat:${ch.id}:kuma-官网`, JSON.stringify(legacy));
    kv.store.set(`ack:${ch.id}:kuma-官网`, JSON.stringify({ accountId: ch.ownerId, name: "我", at: Date.now() }));
  };
  seed();
  const kumaBody = (status) => post({ heartbeat: { status, msg: "" }, monitor: { id: 7, name: "官网" } });
  const down = await read(hit(env, `/hook/${ch.key}/uptimekuma`, kumaBody(0)));
  check("新的掉线用新 id（kuma-7），不碰旧 id 的提醒和认领", down.status === 200 && lastPushId() === "kuma-7" && kv.store.has(`repeat:${ch.id}:kuma-官网`) && kv.store.has(`ack:${ch.id}:kuma-官网`), down.text);
  const up = await read(hit(env, `/hook/${ch.key}/uptimekuma`, kumaBody(1)));
  check("★ 恢复：旧 id 的重复提醒撤掉了", up.status === 200 && !kv.store.has(`repeat:${ch.id}:kuma-官网`), up.text);
  check("★ 旧 id 的认领也清掉了", !kv.store.has(`ack:${ch.id}:kuma-官网`));

  kv.store.set(`repeat:${ch.id}:grafana-磁盘满`, JSON.stringify({ ...legacy, messageId: "grafana-磁盘满" }));
  const resolved = await read(hit(env, `/hook/${ch.key}/grafana`, post({ status: "resolved", groupKey: "g1", alerts: [{ status: "resolved", labels: { alertname: "磁盘满" } }] })));
  check("★ Grafana 恢复同样撤掉 grafana-{告警名} 的提醒", resolved.status === 200 && !kv.store.has(`repeat:${ch.id}:grafana-磁盘满`), resolved.text);
}

console.log("\n★ /push：去重算收下，逐个 key 检查，失败说原因");
{
  const { env, channels: [dd, plain, withTitle] } = entryEnv([{ policy: { dedupeWindow: 600 } }, {}, { defaults: { title: "默认标题" } }]);
  const push = (body, headers) => read(hit(env, "/push", post(body, headers)));
  const first = await push({ device_key: dd.key, title: "同一句", body: "话" });
  check("第一次送达", first.status === 200 && first.json?.data.delivered === 1, first.text);
  const again = await push({ device_key: dd.key, title: "同一句", body: "话" });
  check("★ 被去重压掉 → 200（原先 400「全部推送失败 / 没有可用设备」）", again.status === 200 && again.json?.data.results[0].suppressed === "duplicate" && !again.json?.data.results[0].error && again.json?.data.suppressed === "duplicate", again.text);
  const mixed = await push({ device_keys: [dd.key, plain.key], title: "同一句", body: "话" });
  check("一个被去重、一个送达 → 200，顶层不标 suppressed", mixed.status === 200 && mixed.json?.data.suppressed === undefined && mixed.json?.data.delivered === 1, mixed.text);
  const perKey = await push({ device_keys: [plain.key, withTitle.key], level: "active" });
  const byKey = Object.fromEntries((perKey.json?.data.results ?? []).map((r) => [r.key, r]));
  check("★ 逐个 key 检查内容：没内容的报错，通道默认值里有标题的照推", perKey.status === 200 && byKey[plain.key]?.error?.includes("没有内容可推") && byKey[withTitle.key]?.delivered === 1, perKey.text);
  const allFail = await push({ device_keys: ["nosuchkey01", "nosuchkey02"], body: "b" });
  check("★ 全失败：message 带上第一条的原因", allFail.status === 400 && allFail.json?.message === "全部推送失败：key 不存在", allFail.text);
  apnsStatus = 503;
  const appleDown = await push({ device_key: plain.key, body: "Apple 挂了" });
  apnsStatus = 200;
  check("★ Apple 故障：/push 和路径式一样回 502（回 400 的话脚本当成请求写错了，这条就丢了）", appleDown.status === 502 && appleDown.json?.message.includes("Apple"), appleDown.text);
  const viaBearer = await push({ body: "Bearer 也行" }, { authorization: `Bearer ${plain.key}` });
  check("没写 device_key 时认 Authorization: Bearer", viaBearer.status === 200 && lastAlert().body === "Bearer 也行", viaBearer.text);
  const alias = await push({ device_key: plain.key, title: "磁盘告警", msg: "磁盘满了", autocopy: true });
  check("★ /push 认别名和小写开关（原先 msg 被丢、autocopy 不生效）", alias.status === 200 && lastAlert().body === "磁盘满了" && apns.at(-1)?.payload.autocopy === "1", alias.text);
  const md = await push({ device_key: plain.key, markdown: "**只有 markdown**" });
  check("/push 只给 markdown 也能推：锁屏上是纯文字，原文在 markdown", md.status === 200 && lastAlert().body === "只有 markdown" && apns.at(-1)?.payload.markdown === "**只有 markdown**" && apns.at(-1)?.payload.fmt === "md", md.text);
  check("响应带 ignored", (await push({ device_key: plain.key, body: "b", volume: "5" })).json?.data.ignored.includes("volume"));
  const copyAlias = await push({ device_key: plain.key, body: "复制我", automaticallyCopy: "1" });
  check("★ automaticallyCopy 也是 autoCopy 的写法", copyAlias.status === 200 && apns.at(-1)?.payload.autocopy === "1", copyAlias.text);
}

console.log("\n★ 入口：正文里没编码的网址、Server-Timing、超过软上限静默送达");
{
  const { env, channels: [ch] } = entryEnv();
  const res = await read(hit(env, `/${ch.key}/${encodeURIComponent("构建完成 https:")}//ci.x.com/job/42`));
  check("★ /{key}/构建完成 https://ci.x.com/job/42：整段送到正文，warnings 里提醒", res.status === 200 && lastAlert().body === "构建完成 https://ci.x.com/job/42" &&
    lastAlert().title === undefined && res.json?.data.warnings.includes(PATH_REJOINED), `${res.text} ${JSON.stringify(lastAlert())}`);
  const three = await read(hit(env, `/${ch.key}/a/b/c`));
  check("三段照旧，不提醒", three.status === 200 && lastAlert().title === "a" && lastAlert().subtitle === "b" && lastAlert().body === "c" && three.json?.data.warnings.length === 0);
  check(".send 后缀照旧去掉", (await hit(env, `/${ch.key}/t/${encodeURIComponent("正文三")}.send`)).status === 200 && lastAlert().body === "正文三");
  const timing = three.headers.get("server-timing") ?? "";
  check("★ 响应带 Server-Timing：deliver 和 total 的毫秒数", /deliver;dur=\d+/.test(timing) && /total;dur=\d+/.test(timing), timing);
  const batch = await read(hit(env, "/push", post({ device_key: ch.key, body: "批量" })));
  check("/push 也带 Server-Timing", /total;dur=\d+/.test(batch.headers.get("server-timing") ?? ""), batch.headers.get("server-timing"));

  env.RL_PUSH = { limit: async () => ({ success: false }) };
  env.RL_PUSH_HARD = { limit: async () => ({ success: true }) };
  const soft = await read(hit(env, `/${ch.key}/${encodeURIComponent("第 61 条")}?level=timeSensitive`));
  check("★ 超过软上限：照样 200、静默送达，warnings 写明", soft.status === 200 && apns.at(-1)?.payload.aps["interruption-level"] === "passive" && soft.json?.data.warnings.includes(THROTTLED_QUIET), soft.text);
  env.RL_PUSH_HARD = { limit: async () => ({ success: false }) };
  const hard = await read(hit(env, `/${ch.key}/${encodeURIComponent("第 301 条")}`));
  check("★ 超过硬上限：429，说的是每分钟 300 条", hard.status === 429 && hard.json?.error.includes("300"), hard.text);
  // 标准的 RateLimit 头：两档额度写在 RateLimit-Policy 里，用完了哪一档写在 RateLimit 里
  const policy = '"ring";q=60;w=60, "max";q=300;w=60';
  check("★ 静默送达：data.throttled 为 quiet", soft.json?.data.throttled === "quiet", soft.text);
  check("★ 静默送达：带 RateLimit-Policy 和 RateLimit（ring 用完了）", soft.headers.get("ratelimit-policy") === policy && soft.headers.get("ratelimit") === '"ring";r=0;t=60',
    `${soft.headers.get("ratelimit-policy")} | ${soft.headers.get("ratelimit")}`);
  check("★ 429：照旧带 Retry-After，另带 RateLimit-Policy 和 RateLimit（max 用完了）", hard.headers.get("retry-after") === "60" && hard.headers.get("ratelimit-policy") === policy && hard.headers.get("ratelimit") === '"max";r=0;t=60',
    `${hard.headers.get("retry-after")} | ${hard.headers.get("ratelimit-policy")} | ${hard.headers.get("ratelimit")}`);
  check("网页里读得到这几个头（CORS 放出来）", (hard.headers.get("access-control-expose-headers") ?? "").includes("ratelimit-policy") && (hard.headers.get("access-control-expose-headers") ?? "").includes("retry-after"));
  env.RL_PUSH = { limit: async () => ({ success: true }) };
  const fine = await read(hit(env, `/${ch.key}/${encodeURIComponent("照常")}`));
  check("★ 照常推的：带 RateLimit-Policy，不带 RateLimit，也没有 throttled", fine.status === 200 && fine.headers.get("ratelimit-policy") === policy && fine.headers.get("ratelimit") === null && fine.json?.data.throttled === undefined, fine.text);
  env.RL_PUSH = { limit: async () => ({ success: false }) };
  env.RL_PUSH_HARD = { limit: async () => ({ success: true }) };
  const batchSoft = await read(hit(env, "/push", post({ device_key: ch.key, body: "批量第 61 条" })));
  check("★ /push 里静默送达的那个 key 也带 throttled: quiet，整批带 RateLimit-Policy", batchSoft.status === 200 && batchSoft.json?.data.results[0]?.throttled === "quiet" && batchSoft.headers.get("ratelimit-policy") === policy, batchSoft.text);
  delete env.RL_PUSH;
  delete env.RL_PUSH_HARD;

  const ctxWork = [];
  const deferred = await worker.fetch(new Request(`https://nfo.im/${ch.key}/defer`), env, { waitUntil: (p) => ctxWork.push(p) });
  check("★ 推送统计交给 ctx.waitUntil，不挡着回应", deferred.status === 200 && ctxWork.length >= 1, String(ctxWork.length));
  await Promise.all(ctxWork);
}

console.log("\n★ 网页发送：链接带着通道加密密钥时，在浏览器里用 WebCrypto 加密");
{
  const { env, channels: [ch] } = entryEnv();
  const keyBytes = Buffer.alloc(32, 9);
  const k = keyBytes.toString("base64url");
  /** 在假的 DOM 里跑页面上的脚本，点一下发送，拿到它发出去的请求 */
  const runPage = async (html, { pathname, hash }) => {
    const script = /<script>([\s\S]*?)<\/script>/.exec(html)?.[1] ?? "";
    const el = (extra = {}) => ({ hidden: false, textContent: "", value: "", className: "", attrs: {}, listeners: {}, addEventListener(type, fn) { this.listeners[type] = fn; }, getAttribute(n) { return this.attrs[n] ?? null; }, focus() {}, click() {}, ...extra });
    const els = { form: el({ hidden: /id="form"[^>]*hidden/.test(html) }), empty: el(), "empty-why": el(), sealed: el({ hidden: true }), "sealed-note": el({ hidden: true }), "plain-note": el(), title: el({ value: "磁盘满了" }), body: el({ value: "剩余 3%" }), send: el(), status: el(), "need-key": el() };
    els.form.attrs["data-sealed"] = /data-sealed="1"/.test(html) ? "1" : null;
    els.form.querySelector = () => null;
    const sent = [];
    const fakeFetch = async (path, init) => { sent.push({ path, body: JSON.parse(init.body) }); return { ok: true, json: async () => ({ data: { delivered: 1 } }) }; };
    const document = { documentElement: { lang: /<html lang="en"/.test(html) ? "en" : "zh-CN" }, getElementById: (id) => els[id] ?? null };
    const location = { pathname, hash, reload() {} };
    const window = { addEventListener() {}, crypto: globalThis.crypto };
    new Function("document", "location", "window", "fetch", "crypto", script)(document, location, window, fakeFetch, globalThis.crypto);
    if (els.form.listeners.submit) {
      await els.form.listeners.submit({ preventDefault() {} });
      for (let i = 0; i < 20 && sent.length === 0 && !els.status.className.includes("bad"); i++) await new Promise((r) => setTimeout(r, 5));
      await new Promise((r) => setTimeout(r, 5));
    }
    return { els, sent };
  };
  const open = (box) => {
    const raw = Buffer.from(box.ciphertext, "base64");
    const d = createDecipheriv("aes-256-gcm", keyBytes, Buffer.from(box.iv, "base64"));
    d.setAuthTag(raw.subarray(raw.length - 16));
    return JSON.parse(Buffer.concat([d.update(raw.subarray(0, raw.length - 16)), d.final()]).toString("utf8"));
  };
  const page = (await read(hit(env, "/send"))).text;
  const plain = await runPage(page, { pathname: "/send", hash: `#${ch.key}` });
  check("没带密钥：照旧发明文", plain.sent[0]?.path === `/${ch.key}` && plain.sent[0].body.body === "剩余 3%" && plain.sent[0].body.ciphertext === undefined, JSON.stringify(plain.sent));
  const sealed = await runPage(page, { pathname: "/send", hash: `#${ch.key}&k=${k}` });
  const box = sealed.sent[0]?.body ?? {};
  check("★ 带了 &k=…：只发密文、nonce 和级别，没有明文", sealed.sent[0]?.path === `/${ch.key}` && box.ciphertext && box.iv && box.title === undefined && box.body === undefined && box.level === "active" && !JSON.stringify(box).includes("磁盘"), JSON.stringify(sealed.sent));
  check("★ 和加密工具同一种格式：拿通道密钥解得开", (() => { try { const c = open(box); return c.title === "磁盘满了" && c.body === "剩余 3%"; } catch { return false; } })());
  check("页面上写明在浏览器里加密", sealed.els.sealed.hidden === false && sealed.els["plain-note"].hidden === true);
  const pushed = await read(hit(env, `/${ch.key}`, post(box)));
  check("★ 这样发出去的请求服务端照收，密文原样到手机", pushed.status === 200 && apns.at(-1)?.payload.ciphertext === box.ciphertext, pushed.text);
  const broken = await runPage(page, { pathname: "/send", hash: `#${ch.key}&k=short` });
  check("密钥不完整：不发，说明原因", broken.sent.length === 0 && broken.els.status.className.includes("bad"), broken.els.status.textContent);
  const en = await read(hit(env, "/send", { headers: { "accept-language": "en-US,en;q=0.9" } }));
  check("★ 英文浏览器打开是英文页，脚本是同一段（CSP 哈希一样）", en.text.includes('<html lang="en">') && en.text.includes("Send a notification") && /<script>([\s\S]*?)<\/script>/.exec(en.text)?.[1] === /<script>([\s\S]*?)<\/script>/.exec(page)?.[1] && en.headers.get("vary") === "Accept-Language");
  check("中文是默认", page.includes('<html lang="zh-CN">') && page.includes("发一条通知"));

  // 发送令牌的网页 /s/{令牌}：只收加密的通道，链接没带密钥时不给能发明文的表单；带了就在浏览器里加密
  const secret = "owner-secret-for-token-page";
  const t = entryEnv([{ owner: { secretHash: createHash("sha256").update(secret).digest("hex") }, policy: { e2eOnly: true } }]);
  const [sealedCh] = t.channels;
  const made = await read(hit(t.env, `/account/${sealedCh.ownerId}/channels/${sealedCh.id}/tokens`, post({ name: "家人网页" }, { authorization: `Bearer ${secret}` })));
  const token = made.json?.data?.value;
  check("前置：建好一个发送令牌", typeof token === "string" && token.startsWith("st_"), made.text);
  const tokenPage = await read(hit(t.env, `/s/${token}`));
  check("★ 只收加密的通道：网页 200，说明要带加密密钥，表单藏着", tokenPage.status === 200 && tokenPage.text.includes("只收端到端加密") && /<form id="form" novalidate hidden data-sealed="1">/.test(tokenPage.text), tokenPage.text.slice(0, 300));
  const noKey = await runPage(tokenPage.text, { pathname: `/s/${token}`, hash: "" });
  check("★ 链接没带密钥：脚本不亮出表单，什么也发不出去", noKey.els.form.hidden === true && noKey.sent.length === 0);
  const withKey = await runPage(tokenPage.text, { pathname: `/s/${token}`, hash: `#k=${k}` });
  const tokenBox = withKey.sent[0]?.body ?? {};
  check("★ 带了密钥：亮出表单，只发密文", withKey.els.form.hidden === false && withKey.sent[0]?.path === `/${token}` && tokenBox.ciphertext && tokenBox.body === undefined, JSON.stringify(withKey.sent));
  check("拿通道密钥解得开", (() => { try { return open(tokenBox).body === "剩余 3%"; } catch { return false; } })());
  const viaToken = await read(hit(t.env, `/${token}`, post(tokenBox)));
  check("★ 只收加密的通道收下了网页加密发来的消息", viaToken.status === 200 && apns.at(-1)?.payload.ciphertext === tokenBox.ciphertext && apns.at(-1)?.payload.from === "家人网页", viaToken.text);
  const enToken = await read(hit(t.env, `/s/${token}`, { headers: { "accept-language": "en" } }));
  check("令牌网页也有英文版", enToken.text.includes('<html lang="en">') && enToken.text.includes("only accepts end-to-end encrypted"));
}

console.log("\n★ 入口：撤回");
{
  const { env, kv, channels: [ch, strict, withDefault] } = entryEnv([{}, { policy: { e2eOnly: true } }, { defaults: { delete: "1" } }]);
  const before = apns.length;
  const noId = await read(hit(env, `/${ch.key}?delete=1`));
  check("★ 没带 id → 400「撤回要带上原消息的 id」（原先是「没有内容可推」）", noId.status === 400 && noId.json?.message === "撤回要带上原消息的 id" && apns.length === before, noId.text);
  kv.store.set(`ack:${ch.id}:abc123`, JSON.stringify({ accountId: ch.ownerId, name: "我", at: 1 }));
  const done = await read(hit(env, `/${ch.key}?id=abc123&delete=1`));
  check("★ 只带 id 和 delete=1 → 200，响应带 retracted 和 id", done.status === 200 && done.json?.data.retracted === true && done.json?.data.id === "abc123", done.text);
  check("推出去的是「此消息已撤回」，带 delete", lastAlert().title === "此消息已撤回" && apns.at(-1)?.payload.delete === "1");
  check("认领记录清掉", !kv.store.has(`ack:${ch.id}:abc123`));
  const json = await read(hit(env, `/${ch.key}`, post({ id: "abc124", delete: true })));
  check("JSON 里写 delete: true 同样", json.status === 200 && json.json?.data.retracted === true, json.text);
  const e2e = await read(hit(env, `/${strict.key}?id=enc1&delete=1`));
  check("★ 只收加密的通道也能撤回：撤回没有内容可加密", e2e.status === 200 && e2e.json?.data.retracted === true, e2e.text);
  const batch = await read(hit(env, "/push", post({ device_keys: [ch.key, strict.key], id: "b1", delete: "1" })));
  check("★ /push 同样能撤回，逐个 key 标 retracted", batch.status === 200 && batch.json?.data.results.every((r) => r.retracted === true && r.delivered === 1), batch.text);
  const batchNoId = await read(hit(env, "/push", post({ device_key: ch.key, delete: "1" })));
  check("/push 没带 id → 400，说清楚缺的是 id", batchNoId.status === 400 && batchNoId.json?.message === "全部推送失败：撤回要带上原消息的 id", batchNoId.text);
  const normal = await read(hit(env, `/${withDefault.key}/${encodeURIComponent("正常消息")}`));
  check("★ 通道默认值里的 delete 不算：照常推", normal.status === 200 && lastAlert().body === "正常消息" && apns.at(-1)?.payload.delete === undefined, normal.text);
  const hook = await read(hit(env, `/hook/${withDefault.key}/uptimekuma`, post({ heartbeat: { status: 0, msg: "timeout" }, monitor: { name: "官网" } })));
  check("/hook 也不吃默认值里的 delete", hook.status === 200 && apns.at(-1)?.payload.delete === undefined && apns.at(-1)?.payload.aps.alert.title?.includes("官网"), hook.text);
}

console.log("\n★ 入口：重复提醒满额");
{
  const { env, kv, channels: [ch] } = entryEnv();
  for (let i = 0; i < 10; i++) await kv.put(`rptslot:${ch.ownerId}:${ch.id}:x${i}`, "", { metadata: { until: Date.now() + 3_600_000 } });
  const r = await read(hit(env, `/${ch.key}?id=over&repeat=5&title=${encodeURIComponent("第 11 条")}`));
  check("★ 照常送达；响应 repeat_skipped=channel_limit、没有 repeat，warnings 说明",
    r.status === 200 && r.json?.data.delivered === 1 && r.json?.data.repeat_skipped === "channel_limit" && r.json?.data.repeat === undefined &&
    r.json?.data.warnings.some((w) => w.includes("重复提醒没排上")), r.text);
  const batch = await read(hit(env, "/push", post({ device_key: ch.key, id: "over2", repeat: "5", body: "批量" })));
  check("/push 逐个 key 标出来", batch.status === 200 && batch.json?.data.results[0].repeat_skipped === "channel_limit", batch.text);
}

console.log("\n★ 入口：/hook 的几种请求体");
{
  const { env, channels: [ch, withUrl] } = entryEnv([{}, { defaults: { url: "https://status.example/", group: "默认分组" } }]);
  const kumaDown = { heartbeat: { status: 0, msg: "connect ETIMEDOUT" }, monitor: { id: 17, name: "官网", url: "https://nfo.im" }, msg: "[官网] [🔴 Down]" };

  // Uptime Kuma 的 form-data 预设：multipart，JSON 装在 data 字段里
  const form = new FormData();
  form.append("data", JSON.stringify(kumaDown));
  const multipart = await read(hit(env, `/hook/${ch.key}/uptimekuma`, { method: "POST", body: form }));
  check("★ multipart 的 data 字段（原先一律当 JSON 解析 → 400）", multipart.status === 200 && lastAlert().title === "🔴 掉线 · 官网" && apns.at(-1)?.payload.id === "kuma-17", multipart.text);

  const urlencoded = await read(hit(env, `/hook/${ch.key}/uptimekuma`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ data: JSON.stringify({ ...kumaDown, heartbeat: { status: 1, msg: "200 - OK" } }) }).toString(),
  }));
  check("★ 表单里的 data 字段也认", urlencoded.status === 200 && lastAlert().title === "🟢 恢复 · 官网", urlencoded.text);

  const github = await read(hit(env, `/hook/${ch.key}/github`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", "x-github-event": "pull_request" },
    body: new URLSearchParams({ payload: JSON.stringify({ action: "closed", repository: { full_name: "nfo/server" }, sender: { login: "wynn" }, pull_request: { number: 3, title: "t", merged: true } }) }).toString(),
  }));
  check("GitHub 的 form 编码（payload 字段）照旧", github.status === 200 && lastAlert().title === "PR #3 已合并 · nfo/server", github.text);

  const broken = new FormData();
  broken.append("data", "{不是 JSON");
  const bad = await read(hit(env, `/hook/${ch.key}/uptimekuma`, { method: "POST", body: broken }));
  check("data 字段不是 JSON → 400，说明 JSON 该放哪", bad.status === 400 && bad.json?.message.includes("data"), bad.text);

  // 适配器没给的字段不盖掉通道默认值：维护中没有 status，GitHub 的删分支没有 subtitle
  const maintenance = await read(hit(env, `/hook/${withUrl.key}/uptimekuma`, post({ heartbeat: { status: 3, msg: "" }, monitor: { id: 5, name: "内网" } })));
  const payload = apns.at(-1)?.payload;
  check("★ 适配器没给的 url 用通道默认值（原先被 undefined 盖掉）", maintenance.status === 200 && payload?.url === "https://status.example/", JSON.stringify(payload));
  check("维护中不带 status", payload?.status === undefined && lastAlert().title === "🔧 维护中 · 内网");

  const noise = await read(hit(env, `/hook/${ch.key}/github`, post({ action: "completed", repository: { full_name: "a/b" } }, { "x-github-event": "check_run" })));
  check("CI 噪声事件 → 200 skipped，不推", noise.status === 200 && noise.json?.data.skipped === true, noise.text);
}

console.log("\n★ /push：表单、Bearer、请求头、去重后再数、每个 key 带 code、一级标题");
{
  const secret = "owner-secret-for-batch-intake";
  const ownerHash = createHash("sha256").update(secret).digest("hex");
  const { env, channels: [a, b, sealed, rotated] } = entryEnv([{}, { defaults: { title: "默认标题" } }, { policy: { e2eOnly: true } }, { owner: { secretHash: ownerHash } }]);
  const form = (body, headers = {}) => ({ method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", ...headers }, body });

  const bearerForm = await read(hit(env, "/push", form("title=%E8%A1%A8%E5%8D%95&body=Bearer+%E5%8A%A0%E8%A1%A8%E5%8D%95", { authorization: `Bearer ${a.key}` })));
  check("★ Authorization: Bearer + 表单", bearerForm.status === 200 && lastAlert().title === "表单" && lastAlert().body === "Bearer 加表单" && bearerForm.json?.data.results[0]?.code === 200, bearerForm.text);
  const formKey = await read(hit(env, "/push", form(`device_key=${a.key}&title=t&body=${encodeURIComponent("表单里的 key")}`)));
  check("★ 表单里写 device_key", formKey.status === 200 && lastAlert().body === "表单里的 key", formKey.text);
  const curlJson = await read(hit(env, "/push", form(JSON.stringify({ device_key: a.key, title: "没加 -H", body: "照样是 JSON" }))));
  check("★ curl -d '{…}' 不加 -H：照样按 JSON 推（不回 400，也不把整段 JSON 当正文）", curlJson.status === 200 && lastAlert().title === "没加 -H" && lastAlert().body === "照样是 JSON", curlJson.text);
  const bareJson = await read(hit(env, "/push", { method: "POST", body: new TextEncoder().encode(JSON.stringify({ device_key: a.key, body: "没写类型" })) }));
  check("没写 Content-Type 的 JSON", bareJson.status === 200 && lastAlert().body === "没写类型", bareJson.text);
  const headers = await read(hit(env, `/push?device_key=${a.key}`, { method: "POST", headers: { Title: asHeader("头里的标题"), Subtitle: asHeader("头里的副标题"), Priority: "4", "content-type": "text/plain" }, body: "正文" }));
  check("★ /push 认 Title、Subtitle、Priority 请求头；key 写在 ?device_key=", headers.status === 200 && lastAlert().title === "头里的标题" && lastAlert().subtitle === "头里的副标题" && lastAlert().body === "正文" && apns.at(-1)?.payload.aps["interruption-level"] === "time-sensitive", headers.text);
  const precedence = await read(hit(env, `/push?title=q&device_key=${a.key}`, post({ title: "请求体的", body: "b" }, { Title: "header" })));
  check("请求体压过请求头和 query", precedence.status === 200 && lastAlert().title === "请求体的", precedence.text);
  const leak = await read(hit(env, "/push", post({ device_key: a.key, foo: "bar" })));
  check("★ 通用 JSON 兜底推出去的内容里没有 key", leak.status === 200 && lastAlert().body === "foo：bar" && !JSON.stringify(apns.at(-1)?.payload).includes(a.key), leak.text);
  const arr = await read(hit(env, "/push", post([{ device_key: a.key, body: "x" }])));
  check("★ 顶层是数组 → 400", arr.status === 400 && arr.json?.message === BATCH_ARRAY, arr.text);
  const brokenJson = await read(hit(env, "/push", { method: "POST", headers: { "content-type": "application/json" }, body: '{"device_key": ' }));
  check("写坏的 JSON → 400，说清楚缺 key、JSON 不对", brokenJson.status === 400 && brokenJson.json?.message.includes("device_key") && brokenJson.json.message.includes("不是合法的 JSON"), brokenJson.text);
  const noKey = await read(hit(env, "/push", post({ body: "x" })));
  check("哪儿都没有 key → 400", noKey.status === 400 && noKey.json?.message === "缺少 device_key 或 device_keys", noKey.text);

  const str = await read(hit(env, "/push", post({ device_keys: `${a.key}, ${b.key}\n${a.key}`, body: "一串" })));
  check("★ device_keys 写成一串：逗号、空格、换行分隔，重复的去掉", str.status === 200 && str.json?.data.results.map((r) => r.key).join() === `${a.key},${b.key}`, str.text);
  const dupes = [...Array.from({ length: MAX_BATCH_KEYS }, () => a.key), b.key];
  const deduped = await read(hit(env, "/push", post({ device_keys: dupes, device_key: a.key, body: "去重" })));
  check(`★ 先去重再数：${dupes.length + 1} 个里只有 2 个不同的 → 照推，各推一次`, deduped.status === 200 && deduped.json?.data.results.length === 2 && deduped.json.data.delivered === 2, deduped.text);
  const overCap = Array.from({ length: MAX_BATCH_KEYS + 1 }, (_, i) => `k${i}xxxxxx`);
  const capped = await read(hit(env, "/push", post({ device_keys: overCap.join(","), body: "x" })));
  check("去重之后还是超了上限 → 400", capped.status === 400 && capped.json?.message.includes(`${MAX_BATCH_KEYS} 个`), capped.text);

  const rotatedOld = rotated.key;
  const rotation = await read(hit(env, `/account/${rotated.ownerId}/channels/${rotated.id}/key`, post({}, { authorization: `Bearer ${secret}` })));
  check("前置：换了一个通道的推送地址", rotation.status === 200 && rotation.json?.data.key && rotation.json.data.key !== rotatedOld, rotation.text);
  const mixed = await read(hit(env, "/push", post({ device_keys: [a.key, "nosuchkey00001", rotatedOld, sealed.key], body: "逐个看 code" })));
  const codes = Object.fromEntries((mixed.json?.data.results ?? []).map((r) => [r.key, r]));
  check("★ 每个 key 带 code：送到 200、不存在 404、换掉的旧地址 410、只收加密的收到明文 400；key、error 照旧",
    mixed.status === 200 && codes[a.key]?.code === 200 && codes[a.key]?.delivered === 1 &&
      codes.nosuchkey00001?.code === 404 && codes.nosuchkey00001?.error === "key 不存在" &&
      codes[rotatedOld]?.code === 410 && codes[rotatedOld]?.error.includes("停用") &&
      codes[sealed.key]?.code === 400 && codes[sealed.key]?.error.includes("只收加密"), mixed.text);
  const gone = await read(hit(env, "/push", post({ device_key: rotatedOld, body: "旧地址" })));
  check("只有一个换掉的旧地址：整个回 410（不是 404）", gone.status === 410 && gone.json?.data[0]?.code === 410, gone.text);
  const huge = await read(hit(env, "/push", post({ device_keys: [a.key, b.key], ciphertext: "x".repeat(5000), iv: "aXY" })));
  check("★ 密文太长：每个 key 都是 413，整个回 413", huge.status === 413 && huge.json?.data.every((r) => r.code === 413), huge.text.slice(0, 300));
  apnsStatus = 503;
  const appleDown = await read(hit(env, "/push", post({ device_key: a.key, body: "Apple 挂了" })));
  apnsStatus = 200;
  check("Apple 故障：code 502", appleDown.status === 502 && appleDown.json?.data[0]?.code === 502, appleDown.text);
  env.RL_IP = { limit: async () => ({ success: false }) };
  const missLimited = await read(hit(env, "/push", { ...post({ device_keys: [a.key, "nosuchkey00002"], body: "x" }), headers: { "cf-connecting-ip": "203.0.113.9", "content-type": "application/json" } }));
  delete env.RL_IP;
  const missByKey = Object.fromEntries((missLimited.json?.data.results ?? []).map((r) => [r.key, r]));
  check("查不存在的 key 太频繁：那个 key 的 code 是 429，别的照推", missLimited.status === 200 && missByKey.nosuchkey00002?.code === 429 && missByKey[a.key]?.code === 200, missLimited.text);

  const h1 = await read(hit(env, "/push", post({ device_keys: [a.key, b.key], markdown: "# 日报\n- 完成 **3** 项" })));
  const sent = apns.slice(-2).map((x) => x.payload);
  const toA = sent.find((p) => p.channel_id === a.id);
  const toB = sent.find((p) => p.channel_id === b.id);
  check("★ 一级标题：没有默认标题的通道提成标题，原文和正文都去掉这一行", h1.status === 200 && toA?.aps.alert.title === "日报" && toA?.aps.alert.body === "• 完成 3 项" && toA?.markdown === "- 完成 **3** 项", JSON.stringify(toA));
  check("★ 有默认标题的通道：标题用默认的，「# 日报」留在原文里", toB?.aps.alert.title === "默认标题" && toB?.markdown === "# 日报\n- 完成 **3** 项" && toB?.aps.alert.body.startsWith("日报"), JSON.stringify(toB));
  const h2 = await read(hit(env, "/push", post({ device_key: a.key, markdown: "## Summary\n- ok **1**" })));
  check("「## 」不提", h2.status === 200 && lastAlert().title === undefined && apns.at(-1)?.payload.markdown === "## Summary\n- ok **1**", h2.text);
  const pathH1 = await read(hit(env, `/${a.key}`, post({ markdown: "# 路径式也提\n正文 **粗**" })));
  check("路径式推送同样", pathH1.status === 200 && lastAlert().title === "路径式也提" && lastAlert().body === "正文 粗", pathH1.text);
}

console.log("\n★ 适配器、群机器人格式推来的：通知上写「来自：{来源}」");
{
  const secret = "owner-secret-for-source-name";
  const { env, channels: [ch] } = entryEnv([{ owner: { secretHash: createHash("sha256").update(secret).digest("hex") } }]);
  const kuma = await read(hit(env, `/hook/${ch.key}/uptimekuma`, post({ heartbeat: { status: 0, msg: "timeout" }, monitor: { id: 31, name: "官网" } })));
  check("★ /hook/{key}/uptimekuma → from = Uptime Kuma（App 显示「来自：Uptime Kuma」）", kuma.status === 200 && apns.at(-1)?.payload.from === "Uptime Kuma", kuma.text);
  const github = await read(hit(env, `/hook/${ch.key}/github`, post({ action: "closed", repository: { full_name: "nfo/server" }, sender: { login: "wynn" }, pull_request: { number: 4, title: "t", merged: true } }, { "x-github-event": "pull_request" })));
  check("★ GitHub → from = GitHub", github.status === 200 && apns.at(-1)?.payload.from === "GitHub", github.text);
  const grafana = await read(hit(env, `/hook/${ch.key}/grafana`, post({ status: "firing", groupKey: "src-g1", alerts: [{ status: "firing", labels: { alertname: "磁盘满" } }] })));
  check("Grafana → from = Grafana", grafana.status === 200 && apns.at(-1)?.payload.from === "Grafana", grafana.text);
  const now = Date.now();
  const am = await read(hit(env, `/hook/${ch.key}/alertmanager`, post({
    version: "4", status: "firing", receiver: "pigeon", groupKey: '{}:{alertname="SourceName"}', groupLabels: { alertname: "SourceName" },
    alerts: [{ status: "firing", labels: { alertname: "SourceName", severity: "warning" }, annotations: { summary: "来源名" }, startsAt: new Date(now - 60_000).toISOString(), endsAt: "0001-01-01T00:00:00Z", fingerprint: "00000000000000a1" }],
  })));
  check("★ Alertmanager 一组里的每一条 → from = Alertmanager", am.status === 200 && apns.at(-1)?.payload.from === "Alertmanager", am.text);
  const json = await read(hit(env, `/hook/${ch.key}/json`, post({ event: "备份", status: "失败" })));
  check("通用 JSON 说不清是谁发的：不写 from", json.status === 200 && apns.at(-1)?.payload.from === undefined, json.text);
  const made = await read(hit(env, `/account/${ch.ownerId}/channels/${ch.id}/tokens`, post({ name: "机房监控" }, { authorization: `Bearer ${secret}` })));
  const token = made.json?.data?.value;
  const viaToken = await read(hit(env, `/hook/${token}/uptimekuma`, post({ heartbeat: { status: 1, msg: "ok" }, monitor: { id: 31, name: "官网" } })));
  check("★ 用发送令牌推的：以令牌名为准", typeof token === "string" && viaToken.status === 200 && apns.at(-1)?.payload.from === "机房监控", viaToken.text);
  const embeds = await read(hit(env, `/api/webhooks/0/${ch.key}`, post({ username: "Uptime Kuma", embeds: [{ title: "掉线", description: "官网" }] })));
  check("★ 群机器人格式写明了发送方名字（username）：from 就是它", embeds.status === 204 && apns.at(-1)?.payload.from === "Uptime Kuma", `${embeds.status} ${JSON.stringify(apns.at(-1)?.payload)}`);
  const nameless = await read(hit(env, `/api/webhooks/0/${ch.key}`, post({ embeds: [{ title: "掉线", description: "官网" }] })));
  check("没写名字：不写 from", nameless.status === 204 && apns.at(-1)?.payload.from === undefined);
  const tokenRobot = await read(hit(env, `/api/webhooks/0/${token}`, post({ username: "冒名", embeds: [{ title: "掉线", description: "官网" }] })));
  check("用发送令牌推的群机器人格式：令牌名优先，username 冒充不了", tokenRobot.status === 204 && apns.at(-1)?.payload.from === "机房监控");
  const path = await read(hit(env, `/${ch.key}`, post({ body: "直接推", from: "冒充" })));
  check("直接推的：请求里写 from 照旧不收", path.status === 200 && apns.at(-1)?.payload.from === undefined, path.text);
}
{
  // 群组：username 成了每个成员都看得到的「来自：…」，和标题正文一样过违禁词表
  const { env, kv, channels: [group] } = entryEnv([{ members: 2 }]);
  kv.store.set("config:blocklist", JSON.stringify(["禁词"]));
  const before = apns.length;
  const blocked = await read(hit(env, `/api/webhooks/0/${group.key}`, post({ username: "禁 词", content: "普通内容", embeds: [{ title: "掉线", description: "官网" }] })));
  check("★ 群组：username 含违禁词 → 400，一条都没推", blocked.status === 400 && apns.length === before && blocked.text.includes("不允许"), `${blocked.status} ${blocked.text}`);
  const fine = await read(hit(env, `/api/webhooks/0/${group.key}`, post({ username: "机房监控", embeds: [{ title: "掉线", description: "官网" }] })));
  check("群组：正常的名字照常写进 from，每个成员都收到", fine.status === 204 && apns.length === before + 3 && apns.slice(-3).every((a) => a.payload.from === "机房监控"), `${fine.status} ${apns.length - before}`);

  // 原先的一级标题正则平方级回溯：群机器人格式的请求体能到 1 MB，一行 200 KB 的描述要 30 秒
  const started = performance.now();
  const huge = await read(hit(env, `/api/webhooks/0/${group.key}`, post({ embeds: [{ description: `# a${" ".repeat(200_000)}b` }] })));
  const ms = performance.now() - started;
  check(`★ 一行 200 KB 的 embeds 描述：${ms.toFixed(0)} ms 内处理完（原先约 30 秒）`, ms < 1000 && huge.status !== 500, `${huge.status} ${ms} ms`);
}

// ── 文档：参数表以 PARAM_KEYS 为准，示例照抄就能跑 ────────────────────

/**
 * 按 shell 的规矩拆一行命令：引号里的空格不拆，词首的 # 起是注释。
 * 只为检查文档里的 curl 示例，不处理转义和变量
 */
function shellWords(line) {
  const words = [];
  let cur = "";
  let started = false;
  let quote = null;
  for (const c of line) {
    if (quote) {
      if (c === quote) quote = null;
      else cur += c;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      started = true;
    } else if (c === "#" && !started) {
      break;
    } else if (/\s/.test(c)) {
      if (started) words.push(cur);
      cur = "";
      started = false;
    } else {
      cur += c;
      started = true;
    }
  }
  if (started) words.push(cur);
  return words;
}

/** curl 里带值的参数：它们后面那个词不是地址 */
const CURL_VALUE_FLAGS = new Set(["-d", "--data", "--data-raw", "--data-urlencode", "-H", "--header", "-X", "--request", "-F", "--form", "-o"]);

/**
 * 一条 curl 示例的毛病：地址里有空格（curl 直接拒绝），或者多出了不是参数的词
 * （shell 把没加引号的「CPU 95%」拆成两截，服务端只收到前半截）
 */
function curlProblems(command) {
  const words = shellWords(command);
  const positional = [];
  for (let i = 1; i < words.length; i++) {
    if (CURL_VALUE_FLAGS.has(words[i])) i++;
    else if (!words[i].startsWith("-")) positional.push(words[i]);
  }
  const problems = [];
  if (positional.length !== 1) problems.push(`地址之外多出了：${positional.slice(1).join(" ")}`);
  for (const word of positional) if (!/^https?:\/\/\S+$/.test(word)) problems.push(`不是一个干净的地址：${word}`);
  return problems;
}

/** 文字里所有的 curl 命令，反斜杠续行接成一行 */
const curlLines = (text) => text.replace(/\\\n\s*/g, " ").split("\n").map((l) => l.trim()).filter((l) => l.startsWith("curl "));

console.log("\n★ 账号类接口读 JSON 也封顶 64 KB");
{
  const { env } = entryEnv();
  const huge = JSON.stringify({ device_token: tokenOf("bigbody"), environment: "sandbox", padding: "x".repeat(70 * 1024) });
  const big = await read(hit(env, "/account", { method: "POST", headers: { "content-type": "application/json" }, body: huge }));
  check("★ 不用登录的 POST /account 塞 70 KB → 413（原先整个读进内存再解析）", big.status === 413 && big.json?.message?.includes("64 KB"), `${big.status} ${big.text}`);
  check("413 也带 CORS 头，网页里调得到原因", big.headers.get("access-control-allow-origin") === "*");
  const streamed = new ReadableStream({
    start(controller) {
      for (let i = 0; i < 70; i++) controller.enqueue(new TextEncoder().encode("x".repeat(1024)));
      controller.close();
    },
  });
  const chunked = await read(hit(env, "/account", { method: "POST", headers: { "content-type": "application/json" }, body: streamed, duplex: "half" }));
  check("没报长度、分块送来的同样 413：边读边数，过了上限就停", chunked.status === 413, `${chunked.status} ${chunked.text}`);
  const small = await read(hit(env, "/account", post({ device_token: tokenOf("smallbody"), environment: "sandbox" })));
  check("正常大小照常建号", small.status === 200 && typeof small.json?.data?.secret === "string", `${small.status} ${small.text.slice(0, 200)}`);
}

console.log("\n★ 推送统计记在 stat: 上，账号快照里合起来显示");
{
  // 原先由 api-s1 靠「本地送不到、第二条被去重压掉也记一笔」来验；送不到的不再占去重窗口，挪到这里用假 APNs 真送达
  const secret = "owner-secret-for-stat-view";
  const { env, kv, channels: [ch] } = entryEnv([{ owner: { secretHash: createHash("sha256").update(secret).digest("hex") } }]);
  const sent = await read(hit(env, `/${ch.key}/记一笔`));
  const stat = JSON.parse(kv.store.get(`stat:${ch.id}`) ?? "null");
  check("前置：送达，stat: 里记下了", sent.status === 200 && stat?.count >= 1, `${sent.status} ${JSON.stringify(stat)}`);
  const view = await read(hit(env, `/account/${ch.ownerId}`, { headers: { authorization: `Bearer ${secret}` } }));
  const shown = (view.json?.data?.channels ?? []).find((c) => c.id === ch.id);
  check("★ 账号快照里的条数、最近推送时刻就是通道记录上的旧数加上 stat: 里的",
    shown?.count === ch.count + stat?.count && shown?.last_push_at === stat?.lastPushAt, `${view.status} ${JSON.stringify(shown)}`);
}

console.log("\n★ 文档：README 的参数表与 curl 示例");
{
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
  const section = readme.slice(readme.indexOf("### 参数"), readme.indexOf("### 写法"));
  const rows = section.split("\n").filter((l) => l.startsWith("| `"));
  const listed = new Set(rows.flatMap((row) => [...row.split("|")[1].matchAll(/`([^`]+)`/g)].map((m) => m[1])));
  const missing = PARAM_KEYS.filter((k) => !listed.has(k));
  check("★ 参数表覆盖 PARAM_KEYS 的每一个（加了参数忘了写文档会在这里失败）", rows.length > 0 && missing.length === 0, `缺 ${missing.join(" ")}`);
  const extra = [...listed].filter((k) => !PARAM_KEYS.includes(k));
  check("参数表第一列没有 PARAM_KEYS 以外的名字", extra.length === 0, extra.join(" "));
  const noop = rows.filter((row) => NOOP_PARAMS.some((k) => row.split("|")[1].includes(`\`${k}\``) && k !== "markdown"));
  check("不生效的参数在表里写明了不生效", noop.length > 0 && noop.every((row) => row.includes("不生效")), noop.join("\n"));
  const badge = rows.find((row) => row.startsWith("| `badge`"));
  check("★ badge 写明要接收方在 App 里选这个通道、不进 aps.badge、群组里不生效",
    badge?.includes("图标上的数字") && badge.includes("由某个通道设") && badge.includes("aps.badge") && badge.includes("群组") && !badge.includes("不生效："), badge);
  const icon = rows.find((row) => row.startsWith("| `icon`"));
  check("icon 写明显示成缩略图、给了 image 时让位", icon?.includes("缩略图") && icon.includes("`image`"), icon);

  const commands = curlLines(readme);
  check("README 里有 curl 示例", commands.length >= 8, String(commands.length));
  for (const command of commands) {
    const problems = curlProblems(command);
    check(`照抄能跑：${command.slice(0, 60)}`, problems.length === 0, problems.join("；"));
  }
  check("有停止重复提醒的示例", commands.some((c) => c.includes("status=resolved")) && commands.some((c) => c.includes("repeat=")));
  check("检查本身靠得住：带空格的地址会被抓出来", curlProblems('curl "https://nfo.im/k/db-01 无响应"').length > 0 && curlProblems("curl https://nfo.im/k/生产告警/CPU 95%").length > 0);
}

console.log("\n★ 文档：落地页的 curl 示例");
{
  const { env } = entryEnv();
  const page = await read(hit(env, "/"));
  const pre = [...page.text.matchAll(/<pre>([\s\S]*?)<\/pre>/g)]
    .map((m) => m[1].replace(/<[^>]+>/g, "").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"'))
    .join("\n");
  const commands = curlLines(pre);
  check("落地页有 curl 示例", commands.length >= 2, pre);
  for (const command of commands) {
    const problems = curlProblems(command);
    check(`照抄能跑：${command.slice(0, 60)}`, problems.length === 0, problems.join("；"));
  }
}

/**
 * 代码、注释、文案、测试里都不出现别家推送工具和聊天软件的名字（仓库的规矩）。
 * 名单按 base64 存，免得这份名单本身就把名字带进仓库；兼容别家的写法时只描述行为，不写来源
 */
const FORBIDDEN_NAMES = [
  "QmFyaw==", "bnRmeQ==", "UHVzaG92ZXI=", "U2VydmVy6YWx", "U2VydmVyQ2hhbg==", "UHVzaERlZXI=", "U21zRm9yd2FyZGVy",
  "U2xhY2s=", "RGlzY29yZA==", "VGVsZWdyYW0=", "V2hhdHNBcHA=", "V2VDaGF0", "5b6u5L+h", "6ZKJ6ZKJ", "6aOe5Lmm",
  "5LyB5Lia5b6u5L+h", "R290aWZ5", "UHVzaGJ1bGxldA==", "SUZUVFQ=", "UHVzaFBsdXM=", "V3hQdXNoZXI=", "QXBwcmlzZQ==",
  "TWljcm9NZXNzZW5nZXI=", "RmVpc2h1", "RGluZ1RhbGs=", "TGFyaw==", "aGVhbHRoY2hlY2tz", "RmFjZWJvb2s=", "VHdpdHRlcg==",
  // 做网站监控、心跳、告警分派的同类产品
  "VXB0aW1lUm9ib3Q=", "UGluZ2RvbQ==", "U3RhdHVzQ2FrZQ==", "Q3Jvbml0b3I=", "UGFnZXJEdXR5", "T3BzZ2VuaWU=",
  "QmV0dGVyU3RhY2s=", "QmV0dGVyIFN0YWNr", "QmV0dGVyIFVwdGltZQ==",
  // 具体某一家 AI 助手和它的厂商：MCP 的接法只写通用的（地址、配置、Bearer 请求头），不点名
  "Q2xhdWRl", "QW50aHJvcGlj",
].map((b64) => Buffer.from(b64, "base64").toString("utf8"));

/**
 * 仓库里会公开的文件：入库的、加上没被 .gitignore 挡住的新文件（runtime/node、deploy、.github 也算）。
 * 没有 git 的副本（比如跑 API 测试拷出来的那份）退回到逐个目录走一遍，跳过依赖和构建产物
 */
const repoFiles = (root) => {
  try {
    const listed = execFileSync("git", ["ls-files", "-co", "--exclude-standard", "-z"], { cwd: fileURLToPath(root), encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })
      .split("\0").filter((file) => file && existsAt(root, file));
    if (listed.length > 0) return listed;
  } catch {}
  const files = [];
  const walk = (dir) => {
    for (const name of readdirSync(new URL(dir, root))) {
      const rel = `${dir}${name}`;
      if (statSync(new URL(rel, root)).isDirectory()) {
        if (!["node_modules", "dist", ".wrangler", ".test-build"].includes(name)) walk(`${rel}/`);
      } else if (/\.(ts|mjs|js|sh|md|toml|json|py|yml|yaml)$/.test(name)) files.push(rel);
    }
  };
  for (const dir of ["src/", "test/", "tools/", "scripts/", "relay/", "runtime/node/", "deploy/", ".github/"]) {
    if (existsAt(root, dir)) walk(dir);
  }
  files.push("README.md", "wrangler.toml", "package.json");
  return files;
};
const existsAt = (root, rel) => { try { statSync(new URL(rel, root)); return true; } catch { return false; } };

/** 英文名不分大小写（逐个字母写成 [Xx]，好让前后的判断仍分大小写） */
const anyCase = (name) =>
  [...name].map((c) => (/[a-z]/i.test(c) ? `[${c.toUpperCase()}${c.toLowerCase()}]` : c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))).join("");

console.log("\n★ occurred_at：原始发生时间（自建加密中继补发排队的消息时带上）");
{
  const { occurredAtMillis, OCCURRED_AT_IGNORED, OCCURRED_AT_MAX_AGE_MS } = await import("../.test-build/push.mjs");
  const t = Date.UTC(2026, 11, 2, 8, 0, 0);
  check("没给：不算", occurredAtMillis(undefined, t) === undefined && occurredAtMillis(" ", t) === undefined);
  check("Unix 秒、毫秒、ISO 8601 都认", occurredAtMillis(String((t - 3600_000) / 1000), t) === t - 3600_000 && occurredAtMillis(String(t - 60_000), t) === t - 60_000 && occurredAtMillis(new Date(t - 7200_000).toISOString(), t) === t - 7200_000);
  check("★ 72 小时以前的不认，正好 72 小时还认", occurredAtMillis(String(t - OCCURRED_AT_MAX_AGE_MS - 1000), t) === null && occurredAtMillis(String(t - OCCURRED_AT_MAX_AGE_MS), t) === t - OCCURRED_AT_MAX_AGE_MS);
  check("★ 将来的不认；发送方的钟快 5 分钟以内按现在算", occurredAtMillis(String(t + 3600_000), t) === null && occurredAtMillis(String(t + 60_000), t) === t);
  check("写坏的不认", occurredAtMillis("昨天", t) === null);

  const { env, channel, recipients } = makeEnv();
  const hourAgo = Date.now() - 3600_000;
  const report = await deliver(env, channel, recipients, { title: "补发", body: "x", id: "occ-late", occurredAt: String(hourAgo) });
  const sent = pushesOf("occ-late")[0]?.payload ?? {};
  check("★ payload 带 occurred_at（毫秒），sent_at 照旧是收下的时刻（多设备已读、离线补收都按它）", sent.occurred_at === hourAgo && sent.sent_at - hourAgo >= 3600_000 - 1000, `${sent.occurred_at} ${sent.sent_at}`);
  check("在范围之内不提示", report.delivered === 1 && !report.warnings?.includes(OCCURRED_AT_IGNORED));
  const stale = await deliver(env, channel, recipients, { title: "太早", body: "x", id: "occ-stale", occurredAt: "1000000000" });
  check("★ 超出范围：照推，不带 occurred_at，warnings 里说明", stale.delivered === 1 && pushesOf("occ-stale")[0]?.payload.occurred_at === undefined && stale.warnings?.includes(OCCURRED_AT_IGNORED), JSON.stringify(stale.warnings));
  await deliver(env, channel, recipients, { title: "普通", body: "x", id: "occ-plain" });
  check("没给的不带 occurred_at：旧版 App 收到的 payload 和原来一样", pushesOf("occ-plain")[0]?.payload && pushesOf("occ-plain")[0].payload.occurred_at === undefined);
  check("不能当通道默认值（说的是某一条）", withDefaults({ defaults: { occurredAt: String(hourAgo), level: "passive" } }, { title: "t" }).occurredAt === undefined);
  check("occurred_at 写法也认", paramsFromJson({ occurred_at: 1764662400 }).occurredAt === "1764662400" && PARAM_KEYS.includes("occurredAt"));
}

console.log("\n★ 分组设置：键和 App 一样算，免打扰中、只静默送达的分组服务端就静默送达");
{
  // 键：和 App 共用的样例（App 那边 Tests/GroupSettingsTests.swift 读的是同一份）
  const cases = JSON.parse(readFileSync(new URL("./fixtures/group-keys.json", import.meta.url), "utf8"));
  const wrong = [];
  for (const item of cases) {
    const key = await groupSettingKey(item.channel, item.group);
    if (key !== item.key) wrong.push(`${item.note}: ${key}`);
  }
  check(`★ 和 App 共用的 ${cases.length} 个样例，键一个不差`, cases.length >= 12 && wrong.length === 0, wrong.join(" | "));
  const ch = (code) => String.fromCharCode(code);
  check("只有空白的分组名没有键", (await groupSettingKey("chan01", ` ${ch(0x3000)}\n${ch(0x200b)}`)) === undefined && (await groupSettingKey("chan01", "")) === undefined);
  check("★ 去首尾空白和 Swift 的 whitespacesAndNewlines 一样：U+0085、U+200B 去掉，末尾的 U+FEFF 留着（trim() 正相反）",
    normalizeGroupName(`${ch(0x85)}${ch(0x200b)}x y${ch(0x2029)}`) === "x y" && normalizeGroupName(`x${ch(0xfeff)}`) === `x${ch(0xfeff)}`);
  check("打头的一个 U+FEFF 去掉（iOS 解 JSON 时当字节序标记吃掉一个），第二个留着",
    normalizeGroupName(`${ch(0xfeff)} x`) === "x" && normalizeGroupName(`${ch(0xfeff)}${ch(0xfeff)}x`) === `${ch(0xfeff)}x` && normalizeGroupName(` ${ch(0xfeff)}x`) === `${ch(0xfeff)}x`);

  // 按人分拨
  const t = 1_800_000_000_000;
  const key = await groupSettingKey("chan1", "backup");
  const other = await groupSettingKey("chan1", "db");
  const owner = { id: "acctA", prefs: { groups: { [key]: { mute: 0 } } }, devices: [] };
  const quietOnly = { id: "acctB", prefs: { groups: { [key]: { quiet: true } } }, devices: [] };
  const expired = { id: "acctC", prefs: { groups: { [key]: { mute: t - 1 } } }, devices: [] };
  const later = { id: "acctD", prefs: { groups: { [key]: { mute: t + 60_000 } } }, devices: [] };
  const soundOnly = { id: "acctE", prefs: { groups: { [key]: { sound: "alert_siren.caf" } } }, devices: [] };
  const allowed = { id: "acctF", prefs: { groups: { [key]: { quiet: true } }, critical: { chan1: true } }, devices: [] };
  const chan = { id: "chan1", ownerId: "acctA" };
  const people = [owner, quietOnly, expired, later, soundOnly];
  const split = splitRecipients(people, chan, "active", { now: t, groupKey: key });
  check("★ 一直免打扰、只静默送达、免打扰还没到点的：进静默组", split.quiet.map((x) => x.id).join() === "acctA,acctB,acctD", split.quiet.map((x) => x.id).join());
  check("免打扰过期了的、只设了铃声的：照常响", split.asis.map((x) => x.id).join() === "acctC,acctE");
  check("★ 同一个通道别的分组不受影响", splitRecipients(people, chan, "active", { now: t, groupKey: other }).quiet.length === 0);
  check("没带分组（没有键）不受影响", splitRecipients(people, chan, "active", { now: t }).quiet.length === 0);
  check("★ 别的通道里同名的分组不受影响（键里带通道 id）", splitRecipients(people, { id: "chan2", ownerId: "acctZ" }, "active", { now: t, groupKey: await groupSettingKey("chan2", "backup") }).quiet.length === 0);
  const crit = splitRecipients([owner, quietOnly, allowed], chan, "critical", { now: t, groupKey: key });
  check("★ critical：自己建的通道、允许了紧急的群照响（App 也只放过 critical）", crit.asis.map((x) => x.id).join() === "acctA,acctF", crit.asis.map((x) => x.id).join());
  check("★ 没授权的 critical 也压成静默：和通道免打扰一个规矩（降成时效性送过去，App 一样会压）", crit.quiet.map((x) => x.id).join() === "acctB" && crit.capped.length === 0);

  // 真推一次：群里一个人把分组设成免打扰，他拿静默的一版，别人照响
  {
    const { env, channel } = makeEnv({ group: true });
    const groupKey = await groupSettingKey(channel.id, "backup");
    const mate = { ...teammate, prefs: { groups: { [groupKey]: { mute: Date.now() + 3600_000 } } } };
    const before = apns.length;
    const report = await deliver(env, channel, [me, mate], { title: "备份完成", group: " backup ", sound: "alert_siren.caf", call: "1", id: "grp-mute" });
    const sent = apns.slice(before);
    const mine = sent.find((a) => a.url.endsWith(me.devices[0].token))?.payload;
    const theirs = sent.find((a) => a.url.endsWith(teammate.devices[0].token))?.payload;
    check("★ 设了分组免打扰的人：静默送达（不响、不连响、passive）",
      theirs?.aps["interruption-level"] === "passive" && theirs.aps.sound === undefined && theirs.call === undefined, JSON.stringify(theirs?.aps));
    check("没设的人照响，铃声、连响照旧", mine?.aps.sound === "alert_siren.caf" && mine.call === "1" && mine.aps["interruption-level"] !== "passive", JSON.stringify(mine?.aps));
    check("★ 首尾带空白的分组名照样对得上；响应里 muted 算上他", report.muted === 1 && report.delivered === 2, JSON.stringify(report));
    check("payload 里的 group 原样（App 照它算同一个键）", theirs?.group === mine?.group && typeof theirs?.group === "string");
  }

  // 个人通道开着离线补收：存下来补收的也是静默的那一版
  {
    const { env, kv, channel } = makeEnv();
    const groupKey = await groupSettingKey(channel.id, "nightly");
    const self = { ...me, devices: me.devices.map((d) => ({ ...d, missed: 1 })), prefs: { groups: { [groupKey]: { quiet: true } } } };
    const report = await deliver(env, channel, [self], { title: "夜间任务跑完了", group: "nightly", level: "timeSensitive", id: "grp-quiet" });
    const pushed = pushesOf("grp-quiet").at(-1)?.payload;
    check("★ 只静默送达的分组：推出去就是静默的", pushed?.aps["interruption-level"] === "passive" && pushed.aps.sound === undefined && report.muted === 1, JSON.stringify(pushed?.aps));
    const kept = [...kv.store.entries()].filter(([name]) => name.startsWith("miss:")).map(([, raw]) => JSON.parse(raw)).find((p) => p.id === "grp-quiet");
    check("★ 离线补收存的也是静默的那一版", kept?.aps?.["interruption-level"] === "passive" && kept.aps.sound === undefined, JSON.stringify(kept?.aps));
    const loud = await deliver(env, channel, [self], { title: "主库挂了", group: "nightly", level: "critical", id: "grp-critical" });
    check("★ 自己建的通道里 critical 照响", pushesOf("grp-critical").at(-1)?.payload.aps["interruption-level"] === "time-sensitive" && loud.muted === 0);
    const plain = await deliver(env, channel, [self], { title: "别的分组", group: "daily", id: "grp-other" });
    check("别的分组照响", pushesOf("grp-other").at(-1)?.payload.aps.sound === "default" && plain.muted === 0);
  }
}

console.log("\n★ 只因分组设置静默的那一版带着原本的样子（ring）：历史记原本的级别，刚在本机恢复提醒的手机能照原样响");
{
  const t = 1_800_000_000_000;
  const key = await groupSettingKey("chan1", "backup");
  const chan = { id: "chan1", ownerId: "acctA" };
  const groupMuted = { id: "acctA", prefs: { groups: { [key]: { mute: 0 } } } };
  const alsoChannelMuted = { id: "acctA", prefs: { groups: { [key]: { quiet: true } }, mutes: { chan1: 0 } } };
  const floor = { id: "acctB", prefs: { groups: { [key]: { quiet: true } }, minLevel: { chan1: "timeSensitive" } } };
  const member = { id: "acctB", prefs: { groups: { [key]: { quiet: true } } } };
  const ctx = { now: t, groupKey: key };
  check("★ 只因分组静默的：没有这条分组设置时照常响（asis）", groupOnlyTier(groupMuted, chan, "active", ctx) === "asis");
  check("★ 通道本身也静音了的：不算「只因分组」，没有 ring", groupOnlyTier(alsoChannelMuted, chan, "active", ctx) === undefined);
  check("最低级别本来就压下的：不算「只因分组」", groupOnlyTier(floor, chan, "active", ctx) === undefined);
  check("最低级别压不下的（时效性）：只因分组", groupOnlyTier(floor, chan, "timeSensitive", ctx) === "asis");
  check("★ 没授权的 critical：没有分组设置时是降成时效性的那一版（capped）", groupOnlyTier(member, chan, "critical", ctx) === "capped");
  check("分组没压他的（别的分组、没设置）：undefined",
    groupOnlyTier(member, chan, "active", { now: t, groupKey: await groupSettingKey("chan1", "db") }) === undefined
      && groupOnlyTier({ id: "acctB", prefs: {} }, chan, "active", ctx) === undefined);

  // payload 的样子
  const origin = { id: "chan1", name: "告警" };
  const ringing = groupQuietPayload({ title: "备份失败", level: "timeSensitive", sound: "alert_siren.caf", call: "1", group: "backup" }, "pigeonNotification", origin);
  check("★ 推出去照样是静默的：passive、不带铃声、不连响",
    ringing.aps["interruption-level"] === "passive" && ringing.aps.sound === undefined && ringing.call === undefined && ringing.level === "passive", JSON.stringify(ringing));
  check("★ ring 里是原本那一版的级别、铃声、连响",
    JSON.stringify(ringing.ring) === JSON.stringify({ level: "timeSensitive", sound: "alert_siren.caf", call: "1" }), JSON.stringify(ringing.ring));
  const noLevel = groupQuietPayload({ title: "x", group: "backup" }, "pigeonNotification", origin);
  check("没写级别：ring 里没有 level（历史里照旧不记级别），铃声是 default", JSON.stringify(noLevel.ring) === JSON.stringify({ sound: "default" }), JSON.stringify(noLevel.ring));
  const mute = groupQuietPayload({ title: "x", group: "backup", sound: "none", level: "active" }, "pigeonNotification", origin);
  check("发送方本来就不要声音（sound=none）：ring 里没有铃声", JSON.stringify(mute.ring) === JSON.stringify({ level: "active" }), JSON.stringify(mute.ring));
  check("★ 原本就是 passive 的：不带 ring", groupQuietPayload({ title: "x", group: "backup", level: "passive" }, "pigeonNotification", origin).ring === undefined);

  // 真推一次：群里设了分组免打扰的成员拿带 ring 的那一版；既静音了通道又设了分组的拿不带 ring 的那一版；群主照响
  {
    const { env, channel } = makeEnv({ group: true });
    const groupKey = await groupSettingKey(channel.id, "backup");
    const mate = { ...teammate, prefs: { groups: { [groupKey]: { mute: Date.now() + 3600_000 } } } };
    const before = apns.length;
    const report = await deliver(env, channel, [me, mate], { title: "备份失败", group: "backup", level: "timeSensitive", sound: "alert_siren.caf", id: "grp-ring" });
    const sent = apns.slice(before);
    const theirs = sent.find((a) => a.url.endsWith(teammate.devices[0].token))?.payload;
    const mine = sent.find((a) => a.url.endsWith(me.devices[0].token))?.payload;
    check("★ 成员拿到静默的、带 ring 的那一版",
      theirs?.aps["interruption-level"] === "passive" && theirs.aps.sound === undefined && theirs.ring?.level === "timeSensitive" && theirs.ring?.sound === "alert_siren.caf",
      JSON.stringify(theirs));
    check("群主照响，没有 ring", mine?.aps.sound === "alert_siren.caf" && mine.ring === undefined && report.muted === 1 && report.delivered === 2, JSON.stringify(report));

    const both = { ...teammate, prefs: { groups: { [groupKey]: { quiet: true } }, mutes: { [channel.id]: 0 } } };
    const at = apns.length;
    await deliver(env, channel, [me, both], { title: "备份失败", group: "backup", level: "timeSensitive", id: "grp-ring-2" });
    const silenced = apns.slice(at).find((a) => a.url.endsWith(teammate.devices[0].token))?.payload;
    check("★ 通道本身也静音了：静默、不带 ring（恢复分组的提醒也不该响）", silenced?.aps["interruption-level"] === "passive" && silenced.ring === undefined, JSON.stringify(silenced));

    const mark = apns.length;
    await deliver(env, channel, [me, { ...teammate, prefs: { groups: { [groupKey]: { quiet: true } } } }], { title: "主库挂了", group: "backup", level: "critical", id: "grp-ring-3" });
    const capped = apns.slice(mark).find((a) => a.url.endsWith(teammate.devices[0].token))?.payload;
    check("★ 没授权的 critical：静默，ring 是降成时效性的那一版", capped?.aps["interruption-level"] === "passive" && capped.ring?.level === "timeSensitive", JSON.stringify(capped));
  }

  // 离线补收存的也带 ring；快到 4KB 的消息加上 ring 也放得下
  {
    const { env, kv, channel } = makeEnv();
    const groupKey = await groupSettingKey(channel.id, "nightly");
    const self = { ...me, devices: me.devices.map((d) => ({ ...d, missed: 1 })), prefs: { groups: { [groupKey]: { quiet: true } } } };
    await deliver(env, channel, [self], { title: "夜间任务失败", group: "nightly", level: "timeSensitive", call: "1", id: "grp-ring-miss" });
    const kept = [...kv.store.entries()].filter(([name]) => name.startsWith("miss:")).map(([, raw]) => JSON.parse(raw)).find((p) => p.id === "grp-ring-miss");
    check("★ 离线补收存的那一版也带 ring（App 补收时历史里记原本的级别）", kept?.aps?.["interruption-level"] === "passive" && kept.ring?.level === "timeSensitive" && kept.ring?.call === "1", JSON.stringify(kept));

    const body = "很长的日志".repeat(400);
    const report = await deliver(env, channel, [self], { title: "长消息", body, group: "nightly", level: "timeSensitive", sound: "alert_siren.caf", call: "1", id: "grp-ring-long" });
    const pushed = pushesOf("grp-ring-long").at(-1)?.payload;
    // 截断标记（"truncated":"1"）在量完之后才加，本来就在预算留的余量里
    const bytes = Buffer.byteLength(JSON.stringify(pushed ?? {})) - Buffer.byteLength(`,"truncated":"1"`);
    check("★ 带 ring 的那一版也量过：截到预算以内，照样送达",
      report.delivered === 1 && pushed?.truncated === "1" && pushed.ring?.level === "timeSensitive" && bytes <= PAYLOAD_BUDGET && bytes > PAYLOAD_BUDGET - 10, String(bytes));
  }
}

console.log("\n★ /push 后台排队：超过 28 个、最多 500 个 key 回 202 和批次编号，消费者分段推，GET /push/batch/{编号} 查结果");
{
  /** 假的队列：送进来的消息按先后记下（各存一份拷贝，和真的队列一样不跟着原对象变） */
  const fakeQueue = () => {
    const sent = [];
    const types = [];
    return {
      sent,
      types,
      async send(body, options) { sent.push(structuredClone(body)); types.push(options?.contentType); return { metadata: {} }; },
      async sendBatch(messages) {
        for (const m of messages) {
          sent.push(structuredClone(m.body));
          types.push(m.contentType);
        }
        return { metadata: {} };
      },
    };
  };
  /** 投给消费者的一条消息：ack、retry 记下来 */
  const delivery = (body) => {
    const m = { id: String(Math.random()), timestamp: new Date(), body: structuredClone(body), attempts: 1, acked: false, retried: null };
    m.ack = () => { m.acked = true; };
    m.retry = (options) => { m.retried = options ?? {}; };
    return m;
  };
  /** 跑一次消费者（一次调用收这几条） */
  const consume = (env, bodies) => {
    const messages = bodies.map(delivery);
    return worker.queue({ messages, queue: "pigeon-push", metadata: {}, ackAll() {}, retryAll() {} }, env, {}).then(() => messages);
  };
  /** 消费者把队列推空：一次调用一条（max_batch_size = 1），推的时候送回队列的也接着推 */
  const drain = async (env, queue) => {
    const runs = [];
    while (queue.sent.length > 0 && runs.length < 100) runs.push(...(await consume(env, [queue.sent.shift()])));
    return runs;
  };
  const kvValues = (kv, prefix) => [...kv.store.entries()].filter(([name]) => name.startsWith(prefix)).map(([, value]) => value);
  const get = (env, path, headers = {}) => read(hit(env, path, { headers }));
  const NOT_FOUND = "没有这个批次：编号不对、已经过了 24 小时，或者带的 key 不在这一批里";
  /** 收下前抽查的位置是用 Math.random 挑的：固定成 0，就从第一个 key 起按顺序抽查 */
  const probingInOrder = async (work) => {
    const real = Math.random;
    Math.random = () => 0;
    try {
      return await work();
    } finally {
      Math.random = real;
    }
  };

  {
    const { env, kv, channels } = entryEnv(Array.from({ length: 41 }, () => ({})));
    const queue = fakeQueue();
    env.PUSH_QUEUE = queue;
    const outsider = channels.pop();
    const keys = channels.map((c) => c.key);
    const before = apns.length;
    const res = await read(hit(env, "/push", post({ device_keys: keys, title: "批量标题", body: "排队的正文" })));
    const data = res.json?.data ?? {};
    check("★ 40 个 key（超过 28）→ 202，带批次编号、查询地址、24 小时后过期", res.status === 202 && res.json?.code === 202 && typeof data.batch === "string" &&
      data.status_url === `https://nfo.im/push/batch/${data.batch}` && data.total === 40 && data.queued === 40 &&
      Math.abs(data.expires_at - (Date.now() + 24 * 3600_000)) < 60_000 && res.json.message.includes("GET"), res.text);
    check("收下的时候一条都还没推", apns.length === before);
    check("★ 按 28 个一段排进队列：两段，序号 0 和 28，每段带着参数", queue.sent.length === 2 && queue.sent[0].s === 0 && queue.sent[0].k.length === 28 &&
      queue.sent[1].s === 28 && queue.sent[1].k.length === 12 && queue.sent[0].p.body === "排队的正文" && queue.sent[0].b === data.batch, JSON.stringify(queue.sent.map((m) => [m.s, m.k.length])));
    const meta = kvValues(kv, "batch:");
    check("★ KV 里只有一条批次记录，看不出 key、编号和内容（加密过、名字是编号的摘要）", meta.length === 1 &&
      !meta[0].includes(keys[0]) && !meta[0].includes("排队的正文") && ![...kv.store.keys()].some((name) => name.includes(data.batch)), meta[0]?.slice(0, 80));

    const noKey = await get(env, `/push/batch/${data.batch}`);
    check("★ 查结果不带 key → 401，说清楚要带这一批里的 key", noKey.status === 401 && noKey.json?.message.includes("任意一个 key"), noKey.text);
    const stranger = await get(env, `/push/batch/${data.batch}`, { authorization: `Bearer ${outsider.key}` });
    const wrongId = await get(env, "/push/batch/AAAAAAAAAAAAAAAAAAAAAA", { authorization: `Bearer ${keys[0]}` });
    check("★ 带的 key 不在这一批里、编号不对：同一句 404，看不出是哪一样不对", stranger.status === 404 && wrongId.status === 404 &&
      stranger.json?.message === NOT_FOUND && wrongId.json?.message === NOT_FOUND && stranger.json?.data === undefined, `${stranger.text} | ${wrongId.text}`);
    const pending = await get(env, `/push/batch/${data.batch}`, { authorization: `Bearer ${keys[5]}` });
    check("还没推：200，pending 40，results 是空的", pending.status === 200 && pending.json?.data.status === "pending" && pending.json.data.pending === 40 &&
      pending.json.data.done === 0 && pending.json.data.results.length === 0 && pending.json.data.stalled === undefined, pending.text);
    const realNow = Date.now;
    Date.now = () => realNow() + 31 * 60_000;
    const stalled = await get(env, `/push/batch/${data.batch}`, { authorization: `Bearer ${keys[5]}` });
    Date.now = realNow;
    check("排了半小时还没推完：带 stalled，提醒那几个推没推出去说不准", stalled.json?.data.stalled === true, stalled.text.slice(0, 200));

    const first = structuredClone(queue.sent[0]);
    const runs = await drain(env, queue);
    const sent = apns.slice(before);
    check("★ 消费者分两次推完：40 个人各收到一条，内容对", runs.length === 2 && runs.every((m) => m.acked && !m.retried) && sent.length === 40 &&
      sent.every((s) => s.payload.aps.alert.title === "批量标题" && s.payload.aps.alert.body === "排队的正文") &&
      channels.every((c) => sent.some((s) => s.url.endsWith(tokenOf(c.ownerId)))), `${runs.length} ${sent.length}`);
    const done = await get(env, `/push/batch/${data.batch}?device_key=${keys[39]}`);
    const results = done.json?.data.results ?? [];
    check("★ 推完了：status done，按原来的顺序列出 40 个结果，形状同当场推的（序号 i、key、code 200、id、delivered）",
      done.status === 200 && done.json.data.status === "done" && done.json.data.total === 40 && done.json.data.pending === 0 && done.json.data.delivered === 40 &&
        results.length === 40 && results.every((r, i) => r.i === i && r.code === 200 && r.delivered === 1 && typeof r.id === "string"), done.text.slice(0, 300));
    check("★ 查的人自己带的 key 完整；同一批别人的 key 只露后四位，响应里看不到别人的推送地址",
      results[39]?.key === keys[39] && results.slice(0, 39).every((r, i) => r.key === `…${keys[i].slice(-4)}`) &&
        keys.slice(0, 39).every((k) => !done.text.includes(k)), JSON.stringify(results.slice(37)));
    check("★ 结果存了 24 小时以内、也加密过：KV 里没有 key 和正文", kvValues(kv, "batch:").length === 3 &&
      kvValues(kv, "batch:").every((v) => !keys.some((k) => v.includes(k)) && !v.includes("排队的正文")) &&
      [...kv.ttl.entries()].filter(([name]) => name.startsWith("batch:")).every(([, ttl]) => ttl <= 24 * 3600 && ttl > 23 * 3600));

    const again = await consume(env, [first]);
    check("★ 同一段被重复投递：看到已经有结果就跳过，不让这些人再收一遍", again[0].acked && apns.length === before + 40);
    const stale = await consume(env, [{ ...first, s: 100, at: Date.now() - 25 * 3600_000 }]);
    check("排了 24 小时还没推的一段：丢掉，不推", stale[0].acked && apns.length === before + 40);
    const junk = await consume(env, [{ v: 2, hello: "world" }, "not an object"]);
    check("认不出的排队消息：丢掉", junk.every((m) => m.acked) && apns.length === before + 40);
  }

  {
    // 每个 key 照旧逐个检查：不存在 404、换掉的旧地址 410、通道额度用完 429，别的照推；查不到的不再按 IP 计数
    const secret = "owner-secret-for-queued-batch";
    const ownerHash = createHash("sha256").update(secret).digest("hex");
    const specs = Array.from({ length: 30 }, (_, i) => (i === 7 ? { owner: { secretHash: ownerHash } } : {}));
    const { env, channels } = entryEnv(specs);
    const queue = fakeQueue();
    env.PUSH_QUEUE = queue;
    const rotatedOld = channels[7].key;
    const rotation = await read(hit(env, `/account/${channels[7].ownerId}/channels/${channels[7].id}/key`, post({}, { authorization: `Bearer ${secret}` })));
    check("前置：换了一个通道的推送地址", rotation.status === 200 && rotation.json?.data.key !== rotatedOld, rotation.text);
    const limitedChannel = channels[3];
    env.RL_PUSH = { limit: async ({ key }) => ({ success: key !== `push:${limitedChannel.id}` }) };
    const asked = [];
    // 这个 IP 查不到的 key 已经超了：后台推时不按 IP 算，照样逐个回 404
    env.RL_IP = { limit: async ({ key }) => (asked.push(key), { success: key !== "nokey:203.0.113.7" }) };
    const keys = [...channels.map((c) => c.key), "nosuchkey00001"];
    const res = await probingInOrder(() => read(hit(env, "/push", { ...post({ device_keys: keys, body: "逐个检查" }), headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.7" } })));
    await drain(env, queue);
    const done = await get(env, `/push/batch/${res.json?.data.batch}`, { authorization: `Bearer ${channels[0].key}` });
    const byKey = Object.fromEntries((done.json?.data.results ?? []).map((r) => [keys[r.i], r]));
    check("★ 后台推的每个 key 也带 code：不存在 404、换掉的旧地址 410、额度用完 429，其余 200",
      res.status === 202 && done.json?.data.status === "done" && byKey.nosuchkey00001?.code === 404 && byKey[rotatedOld]?.code === 410 &&
        byKey[limitedChannel.key]?.code === 429 && channels.filter((c, i) => i !== 3 && i !== 7).every((c) => byKey[c.key]?.code === 200), done.text.slice(0, 400));
    check("★ 别人的 key 没推成的：原因只给状态码和一句通用的话（不带别人通道的名字）",
      byKey[limitedChannel.key]?.error === "没有推出去：要看完整原因，带上这个 key 查这一批" && !done.text.includes(limitedChannel.name) && byKey.nosuchkey00001?.key === "…0001");
    const own = await get(env, `/push/batch/${res.json?.data.batch}`, { authorization: `Bearer ${limitedChannel.key}` });
    const ownEntry = own.json?.data.results.find((r) => r.i === 3);
    check("★ 带那个 key 自己查：它那一项完整，看得到具体原因", ownEntry?.key === limitedChannel.key && ownEntry.error.includes("推送太频繁") && ownEntry.error.includes(limitedChannel.name), JSON.stringify(ownEntry));
    const bucket = asked.find((k) => k.startsWith("nokey:batch:"));
    check("★ 后台推时查不到的 key 按这一批计数：计数键是批次名字的摘要，不含 IP 和编号",
      byKey.nosuchkey00001?.code === 404 && bucket !== undefined && !bucket.includes("203.0.113.7") && !bucket.includes(res.json?.data.batch), String(bucket));
    env.RL_IP = { limit: async ({ key }) => ({ success: !key.startsWith("batch:") }) };
    const limited = await read(hit(env, "/push", { ...post({ device_keys: keys, body: "x" }), headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.7" } }));
    check("★ 同一个地址一分钟里排太多批 → 429 + Retry-After，没进队列", limited.status === 429 && limited.headers.get("retry-after") === "60" && queue.sent.length === 0, limited.text);
    env.RL_IP = { limit: async ({ key }) => ({ success: !key.startsWith("batchget:") }) };
    const polled = await get(env, `/push/batch/${res.json?.data.batch}`, { authorization: `Bearer ${channels[0].key}`, "cf-connecting-ip": "203.0.113.7" });
    check("查结果太频繁 → 429", polled.status === 429, polled.text);
  }

  {
    // 收下之前随机抽查几个 key：全是编出来的 key 的一批不收，抽查里查不到的照样按来源 IP 计数
    const { env, kv, channels } = entryEnv(Array.from({ length: 30 }, () => ({})));
    const queue = fakeQueue();
    env.PUSH_QUEUE = queue;
    const asked = [];
    env.RL_IP = { limit: async ({ key }) => (asked.push(key), { success: true }) };
    const fromIp = (body) => ({ ...post(body), headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.9" } });
    const made = Array.from({ length: 40 }, (_, i) => `made${String(i).padStart(4, "0")}up`);
    const junk = await read(hit(env, "/push", fromIp({ device_keys: made, body: "x" })));
    check("★ 40 个编出来的 key：抽查 8 个都不存在 → 404，没进队列、KV 里没有批次", junk.status === 404 && junk.json?.message.includes("抽查了这一批里的 8 个 key") &&
      queue.sent.length === 0 && kvValues(kv, "batch:").length === 0, junk.text);
    check("★ 抽查里查不到的按来源 IP 计数（同当场推的）", asked.filter((k) => k === "nokey:203.0.113.9").length === 8, JSON.stringify(asked));

    env.RL_IP = { limit: async ({ key }) => ({ success: key !== "nokey:203.0.113.9" }) };
    const over = await read(hit(env, "/push", fromIp({ device_keys: made, body: "x" })));
    check("★ 这个 IP 查不到的 key 已经超了：抽查到一个不存在的就回 429，没进队列", over.status === 429 && over.json?.message.includes("查询不存在的 key 太频繁") && queue.sent.length === 0, over.text);

    asked.length = 0;
    env.RL_IP = { limit: async ({ key }) => (asked.push(key), { success: true }) };
    const mixed = await probingInOrder(() => read(hit(env, "/push", fromIp({ device_keys: [...made.slice(0, 3), ...channels.map((c) => c.key)], body: "混着的" }))));
    check("★ 抽查到存在的就收下：前 3 个不存在、第 4 个存在 → 202，计了 3 次", mixed.status === 202 && asked.filter((k) => k === "nokey:203.0.113.9").length === 3, `${mixed.status} ${JSON.stringify(asked)}`);
    queue.sent.length = 0;

    // 后台推时一批里查不到的 key 按这一批计数，多了的回 429（同当场推的按 IP 计）：30 个真的、35 个编的，额度 30
    const counts = new Map();
    env.RL_IP = { limit: async ({ key }) => (counts.set(key, (counts.get(key) ?? 0) + 1), { success: counts.get(key) <= 30 }) };
    const keys = [...channels.map((c) => c.key), ...made.slice(0, 35)];
    const res = await probingInOrder(() => read(hit(env, "/push", fromIp({ device_keys: keys, body: "查不到的多了" }))));
    await drain(env, queue);
    const done = await get(env, `/push/batch/${res.json?.data.batch}`, { authorization: `Bearer ${keys[0]}` });
    const codes = (done.json?.data.results ?? []).map((r) => r.code);
    check("★ 一批里查不到的超过额度：前 30 个 404，其余 5 个 429，真的 30 个照推", res.status === 202 && done.json?.data.status === "done" &&
      codes.slice(0, 30).every((c) => c === 200) && codes.filter((c) => c === 404).length === 30 && codes.filter((c) => c === 429).length === 5, JSON.stringify(codes));
  }

  {
    // 排队推的消息晚一点才推：有效期从收下时算，没写发生时间的记成收下的时刻；排队期间就过期的不推
    const { env, channels } = entryEnv(Array.from({ length: 30 }, () => ({})));
    const queue = fakeQueue();
    env.PUSH_QUEUE = queue;
    const keys = channels.map((c) => c.key);
    const realNow = Date.now;
    try {
      const res = await read(hit(env, "/push", post({ device_keys: keys, body: "验证码 123456", ttl: 60 })));
      const acceptedAt = queue.sent[0]?.at;
      const before = apns.length;
      Date.now = () => realNow() + 30_000;
      await drain(env, queue);
      const sent = apns.slice(before);
      const expiry = Number(sent[0]?.headers["apns-expiration"]);
      check("★ 排了 30 秒才推：到期时刻还是收下时 + 60 秒（不是推的时候再算 60 秒），发生时间是收下的时刻",
        res.status === 202 && sent.length === 30 && Math.abs(expiry - Math.floor((acceptedAt + 60_000) / 1000)) <= 1 &&
          sent.every((s) => s.payload.occurred_at === acceptedAt), `${expiry} ${acceptedAt} ${sent[0]?.payload.occurred_at}`);
      Date.now = realNow;

      const late = await read(hit(env, "/push", post({ device_keys: keys, body: "验证码 654321", ttl: 60 })));
      const before2 = apns.length;
      Date.now = () => realNow() + 61_000;
      await drain(env, queue);
      const done = await get(env, `/push/batch/${late.json?.data.batch}`, { authorization: `Bearer ${keys[0]}` });
      check("★ 排队期间就过了有效期：不推，每个 key 记 410，自己那一项说清楚原因", apns.length === before2 && done.json?.data.status === "done" &&
        done.json.data.results.every((r) => r.code === 410) && done.json.data.results[0].error === "排队期间已过有效期（ttl），没有推送", done.text.slice(0, 300));
    } finally {
      Date.now = realNow;
    }
  }

  {
    // 一批牵涉的人和设备太多：开了排队的不再整批拒，排进去；消费者每次推得下几个推几个，剩下的送回队列
    const { env, channels } = entryEnv(Array.from({ length: 6 }, () => ({ members: 50 })));
    const queue = fakeQueue();
    env.PUSH_QUEUE = queue;
    const before = apns.length;
    const res = await read(hit(env, "/push", post({ device_keys: channels.map((c) => c.key), body: "六个大群" })));
    check("★ 6 个 50 人群（超预算，原先 400）：开了排队 → 202", res.status === 202 && queue.sent.length === 1 && queue.sent[0].k.length === 6, res.text);
    const firstRun = await consume(env, [queue.sent.shift()]);
    check("★ 第一次推得下 4 个群，剩下 2 个从序号 4 起送回队列", firstRun[0].acked && apns.length - before === 4 * 51 &&
      queue.sent.length === 1 && queue.sent[0].s === 4 && queue.sent[0].k.length === 2, `${apns.length - before} ${JSON.stringify(queue.sent.map((m) => [m.s, m.k.length]))}`);
    await drain(env, queue);
    const done = await get(env, `/push/batch/${res.json?.data.batch}`, { authorization: `Bearer ${channels[5].key}` });
    check("★ 第二次推完剩下的：6 个群 306 人都收到，结果按顺序拼回来", apns.length - before === 6 * 51 && done.json?.data.status === "done" &&
      done.json.data.delivered === 6 * 51 && done.json.data.results.map((r) => r.i).join() === "0,1,2,3,4,5" && done.json.data.results[5].key === channels[5].key, done.text.slice(0, 300));
    check("排进去的、送回去的都按 JSON 送（大小量得准）", queue.types.length === 2 && queue.types.every((t) => t === "json"), JSON.stringify(queue.types));
  }

  {
    // 推完、记下结果之后，剩下的交回队列时出了错：这一段稍后重来，看到已有结果不再推，只把剩下的再交一次 —— 没人收两遍，也不丢
    const { env, channels } = entryEnv(Array.from({ length: 6 }, () => ({ members: 50 })));
    const queue = fakeQueue();
    env.PUSH_QUEUE = queue;
    const before = apns.length;
    const res = await read(hit(env, "/push", post({ device_keys: channels.map((c) => c.key), body: "交回去失败" })));
    const first = queue.sent.shift();
    const send = queue.send;
    queue.send = async () => { throw new Error("queue hiccup"); };
    const failed = await consume(env, [first]);
    queue.send = send;
    check("★ 交回队列失败：推了的 4 个群照推，这一段稍后重来（retry），没有确认", failed[0].retried?.delaySeconds === 30 && !failed[0].acked &&
      apns.length - before === 4 * 51 && queue.sent.length === 0, `${apns.length - before} ${JSON.stringify(failed[0].retried)}`);
    const again = await consume(env, [first]);
    check("★ 重来时看到已有结果：不再推，只把剩下的 2 个从序号 4 起再交一次", again[0].acked && apns.length - before === 4 * 51 &&
      queue.sent.length === 1 && queue.sent[0].s === 4 && queue.sent[0].k.length === 2, JSON.stringify(queue.sent.map((m) => [m.s, m.k.length])));
    const dup = await consume(env, [first]);
    check("同一段又来一次（剩下的还没推完）：剩下的那段还没有结果，会再交一份 —— 已知的小窗口，见 batch.ts runPart", dup[0].acked && queue.sent.length === 2);
    queue.sent.pop();
    await drain(env, queue);
    const done = await get(env, `/push/batch/${res.json?.data.batch}`, { authorization: `Bearer ${channels[0].key}` });
    check("★ 最后 6 个群每人正好一条（306），结果齐全", apns.length - before === 6 * 51 && done.json?.data.status === "done" && done.json.data.delivered === 6 * 51, `${apns.length - before}`);
    const late = await consume(env, [first]);
    check("全推完之后同一段再来：剩下那段已有结果，不再交回队列", late[0].acked && queue.sent.length === 0 && apns.length - before === 6 * 51);
  }

  {
    // 一个 key 自己就超过一次调用的预算（50 人、每人 6 台设备）：没法再拆，和路径式推送一样照推，不会永远排不出去
    const { env, channels: [giant] } = entryEnv([{ members: 50, devices: 6 }]);
    const queue = fakeQueue();
    env.PUSH_QUEUE = queue;
    const before = apns.length;
    const res = await read(hit(env, "/push", post({ device_key: giant.key, body: "大群" })));
    const runs = await drain(env, queue);
    const done = await get(env, `/push/batch/${res.json?.data.batch}`, { authorization: `Bearer ${giant.key}` });
    check("★ 单个超预算的大群 key：排进去、第一次调用就照推（306 台）", res.status === 202 && runs.length === 1 && apns.length - before === 51 * 6 &&
      done.json?.data.results[0]?.code === 200 && done.json.data.results[0].delivered === 306, `${res.status} ${runs.length} ${apns.length - before}`);
  }

  {
    // 上限、没开排队、送不进队列
    const { env, channels } = entryEnv(Array.from({ length: 3 }, () => ({})));
    const queue = fakeQueue();
    env.PUSH_QUEUE = queue;
    const tooMany = await read(hit(env, "/push", post({ device_keys: Array.from({ length: 501 }, (_, i) => `k${String(i).padStart(4, "0")}xxxx`), body: "b" })));
    check("★ 开了排队：501 个 key → 400，说清楚一次最多 500 个", tooMany.status === 400 && tooMany.json?.message.includes("500 个") && queue.sent.length === 0, tooMany.text);
    const few = await read(hit(env, "/push", post({ device_keys: channels.map((c) => c.key), body: "三个" })));
    check("★ 开了排队，28 个以内照旧当场推完：200、逐个结果，不进队列", few.status === 200 && few.json?.data.results.length === 3 && queue.sent.length === 0, few.text);
    const fiveHundred = [...channels.map((c) => c.key), ...Array.from({ length: 497 }, (_, i) => `k${String(i).padStart(4, "0")}xxxx`)];
    const full = await probingInOrder(() => read(hit(env, "/push", post({ device_keys: fiveHundred, body: "b" }))));
    check("500 个正好收下：18 段", full.status === 202 && queue.sent.length === 18 && queue.sent.at(-1).s === 476, `${full.status} ${queue.sent.length}`);
    queue.sent.length = 0;
    const infoOn = (await get(env, "/info")).json?.data.batch;
    check("★ /info 写明这台服务端一次收几个：开了排队 500，当场推完的 28", infoOn?.max_keys === 500 && infoOn.sync_keys === MAX_BATCH_KEYS && infoOn.queued === true, JSON.stringify(infoOn));

    // multipart 里的原文不转义，进了队列的 JSON 里每个引号要两个字节：量出来超了一条消息的上限，当场说清楚
    const form = new FormData();
    form.set("device_keys", fiveHundred.slice(0, 40).join(","));
    form.set("body", '"'.repeat(62_000));
    const huge = await read(hit(env, "/push", { method: "POST", body: form }));
    check("★ 排队的一段超过队列一条消息的上限 → 413，没进队列", huge.status === 413 && huge.json?.message.includes("太大") && queue.sent.length === 0, huge.text.slice(0, 200));

    delete env.PUSH_QUEUE;
    const off = await read(hit(env, "/push", post({ device_keys: fiveHundred.slice(0, 29), body: "b" })));
    check("★ 没开排队（没有 PUSH_QUEUE）：照旧，29 个 → 400 一次最多 28 个", off.status === 400 && off.json?.message.includes(`${MAX_BATCH_KEYS} 个`), off.text);
    const infoOff = (await get(env, "/info")).json?.data.batch;
    check("/info：没开排队时一次最多 28 个", infoOff?.max_keys === MAX_BATCH_KEYS && infoOff.queued === false, JSON.stringify(infoOff));
    const offStatus = await get(env, `/push/batch/${full.json?.data.batch}`, { authorization: "Bearer k0000xxxx" });
    check("查结果不靠队列：没开排队时已经收下的那批照样查得到", offStatus.status === 200 && offStatus.json?.data.total === 500, offStatus.text.slice(0, 200));

    const { env: downEnv, kv: downKv, channels: [downChannel] } = entryEnv([{}]);
    downEnv.PUSH_QUEUE = { async send() { throw new Error("queue down"); }, async sendBatch() { throw new Error("queue down"); } };
    const down = await probingInOrder(() => read(hit(downEnv, "/push", post({ device_keys: [downChannel.key, ...fiveHundred.slice(3, 42)], body: "b" }))));
    check("★ 队列送不进去：503 + Retry-After，一条都没推，批次记录删掉", down.status === 503 && down.headers.get("retry-after") === "60" &&
      kvValues(downKv, "batch:").length === 0, down.text);
  }

  {
    // 当场推不止一个 key（大陆一次最多 500 个）：一个 key 出了没接住的异常只记它自己 502，
    // 不能整批回 503 —— 其余的已经推出去了，发送方照着重试，每个人收两遍
    const { env, channels } = entryEnv(Array.from({ length: 3 }, () => ({})));
    const boom = channels[1].id;
    env.DEPLOYMENT_REGION = "mainland";
    env.SECURITY = {
      groupsEnabled: true,
      // 推这个通道时记审计出错（推之前那一笔）：异常从 deliver 里抛出来
      audit: async (event) => {
        if (event.action === "message.publish" && event.outcome === "started" && event.channelId === boom) throw new Error("boom https://upstream.invalid/secret");
      },
      handleRequest: async () => null,
      assertGroupAccess: async () => true,
      assertPublishing: async () => true,
    };
    const logged = [];
    const realError = console.error;
    console.error = (...args) => logged.push(args.map(String).join(" "));
    try {
      const before = apns.length;
      const res = await read(hit(env, "/push", post({ device_keys: channels.map((c) => c.key), body: "大陆当场推" })));
      const results = res.json?.data?.results ?? [];
      check("★ 大陆当场推 3 个、中间那个出了异常：200，它记 502，另两个照推", res.status === 200 && results[1]?.code === 502 &&
        results[1].error.includes("请稍后单独重发") && results[0]?.code === 200 && results[2]?.code === 200 && apns.length - before === 2, res.text.slice(0, 300));
      check("★ 大陆运行时不把异常的文字写进日志（里面可能有对外的地址）", logged.some((l) => l.includes("batch_key_failed")) && !logged.some((l) => l.includes("upstream.invalid")), JSON.stringify(logged));
      const single = await read(hit(env, "/push", post({ device_key: channels[1].key, body: "只推一个" })));
      check("只推一个 key 的照旧交给兜底（503，没推出去，可以重试）", single.status === 503, single.text);
    } finally {
      console.error = realError;
    }
  }
}

console.log("\n★ Apple Watch 自己的推送：手表作后备 / 两边都提醒 / 只同步（见 wrist.ts）");
{
  const { WRIST_COST, WRIST_TIMING, wristWorkPending, wristWorkSettled, wristWork, recordWristReceipts, wristReceiptsOnly, wristSteps, wristPush, parseWrist, upsertWrist, deliveryCost } = await import("../.test-build/push.mjs");
  const phone = "a".repeat(64);
  const watch = "e".repeat(64);
  const toWatch = () => apns.filter((a) => a.url.endsWith(`/3/device/${watch}`));
  const phonePushOf = (id) => pushesOf(id).find((a) => a.url.endsWith(`/3/device/${phone}`));
  const receiptFor = (push, extra = {}) => ({ messages: [{ channel_id: push.payload.channel_id, id: push.payload.id, sent_at: push.payload.sent_at, ...extra }] });
  const withWrist = (mode) => ({ ...me, wrists: [{ token: watch, env: "sandbox", name: "Apple Watch", addedAt: 0, pairedWith: phone, mode }] });
  const savedDelay = WRIST_TIMING.backupDelayMs;
  WRIST_TIMING.backupDelayMs = 40;

  {
    const { env, kv, channel } = makeEnv();
    const before = toWatch().length;
    const report = await deliver(env, channel, [withWrist("backup")], { title: "磁盘满了", body: "剩余 1%", id: "wr-miss" });
    check("前置：iPhone 送达，回应不等手表", report.delivered === 1);
    check("★ 手表作后备：推完 iPhone 先不推手表，在后台等", toWatch().length === before && wristWorkPending() > 0);
    await wristWorkSettled();
    const sent = toWatch().slice(before);
    const phonePush = phonePushOf("wr-miss");
    check("★ 等的这段时间 iPhone 没报收到 → 推手表", sent.length === 1, String(sent.length));
    check("★ 主题是手表 App 的，由服务端定", sent[0]?.headers["apns-topic"] === "im.nfo.pigeon.watchkitapp", JSON.stringify(sent[0]?.headers));
    check("iPhone 那一份的主题照旧", phonePush?.headers["apns-topic"] === "im.nfo.pigeon");
    check("推给手表的就是推给 iPhone 的那一份（同样的折叠标识）", JSON.stringify(sent[0]?.payload) === JSON.stringify(phonePush?.payload) && sent[0]?.headers["apns-collapse-id"] === phonePush?.headers["apns-collapse-id"]);
    check("推了手表的记个号（之后撤回用），不含内容", [...kv.store.keys()].some((k) => k.startsWith("wsent:acct0001:") && !k.includes("wr-miss")));
  }

  {
    const { env, kv, channel } = makeEnv();
    const account = withWrist("backup");
    const before = toWatch().length;
    await deliver(env, channel, [account], { body: "收到了的", id: "wr-got" });
    const recorded = await recordWristReceipts(env, account, phone, receiptFor(phonePushOf("wr-got")));
    const key = [...kv.store.keys()].find((k) => k.startsWith("wrcpt:acct0001:"));
    check("前置：记下了 iPhone 的回报（只有摘要，2 分钟过期）", recorded === 1 && key !== undefined && !key.includes("wr-got") && kv.ttl.get(key) === 120, key);
    await wristWorkSettled();
    check("★ iPhone 在等的时间里报了收到 → 不推手表（不响两次）", toWatch().length === before);
    check("别的 iPhone 报的不算（它没配着作后备的手表）", (await recordWristReceipts(env, account, "b".repeat(64), receiptFor(phonePushOf("wr-got")))) === 0);
    check("早就发出的（超过 1 分钟）不记", (await recordWristReceipts(env, account, phone, { messages: [{ channel_id: "chan0001", id: "old", sent_at: Date.now() - 5 * 60_000 }] })) === 0);
    check("两边都提醒的手表：iPhone 报收到也不必记", (await recordWristReceipts(env, withWrist("both"), phone, receiptFor(phonePushOf("wr-got")))) === 0);
  }

  {
    const batch = (status) => ({ payload: { id: "x" }, targets: [phone], results: [{ deviceToken: phone, status }] });
    check("★ iPhone 那一份 Apple 收下了 → 手表等着", wristSteps({ recipients: [withWrist("backup")], batches: [batch(200)] })[0]?.when === "wait");
    check("★ iPhone 那一份当场没送出去（失效、出错）→ 手表马上推，不等", wristSteps({ recipients: [withWrist("backup")], batches: [batch(410)] })[0]?.when === "now" && wristSteps({ recipients: [withWrist("backup")], batches: [batch(503)] })[0]?.when === "now");
    check("两边都提醒、只同步：马上推", wristSteps({ recipients: [withWrist("both")], batches: [batch(200)] })[0]?.when === "now" && wristSteps({ recipients: [withWrist("sync")], batches: [batch(200)] })[0]?.when === "now");
    check("这次没推给配对的 iPhone（不在账号里了）：手表也不推", wristSteps({ recipients: [withWrist("both")], batches: [{ payload: {}, targets: ["b".repeat(64)], results: [] }] }).length === 0);
    const synced = wristPush("sync", { aps: { alert: { title: "t", body: "b" }, sound: "default" }, id: "s", ciphertext: "c" }, { "apns-collapse-id": "k", "apns-expiration": "123" }, { APNS_TOPIC: "im.nfo.pigeon" });
    check("★ 只同步：静默的后台推送，标题正文挪进 wrist_alert，密文原样", JSON.stringify(synced.payload.aps) === JSON.stringify({ "content-available": 1 }) && synced.payload.wrist_alert?.body === "b" && synced.payload.ciphertext === "c" && synced.headers["apns-push-type"] === "background" && synced.headers["apns-priority"] === "5" && synced.headers["apns-expiration"] === "123" && synced.headers["apns-topic"] === "im.nfo.pigeon.watchkitapp", JSON.stringify(synced));
    check("预算：每块手表多算 WRIST_COST（6）个子请求，没有手表不变", WRIST_COST === 6 && deliveryCost([withWrist("backup")]) - deliveryCost([me]) === WRIST_COST);
    // 配对的 iPhone 因令牌失效被摘掉了、手表还没清：本来就不推它，不占预算
    const orphaned = { ...withWrist("backup"), wrists: [...withWrist("backup").wrists, { token: "f".repeat(64), env: "sandbox", name: "旧手表", addedAt: 0, pairedWith: "b".repeat(64), mode: "backup" }] };
    check("预算：配对的 iPhone 已不在账号里的手表不算", deliveryCost([orphaned]) - deliveryCost([me]) === WRIST_COST, String(deliveryCost([orphaned]) - deliveryCost([me])));
  }

  {
    // iPhone 报收到：只记本账号通道里的；只替手表报的那种请求另算限流（routes/missed.ts）
    const { env, kv } = makeEnv();
    const account = withWrist("backup");
    const fresh = (channel_id, id) => ({ channel_id, id, sent_at: Date.now() });
    const before = [...kv.store.keys()].filter((k) => k.startsWith("wrcpt:")).length;
    check("★ 报来的通道不归这个账号：不记（不替乱写的写 KV）", (await recordWristReceipts(env, account, phone, { messages: [fresh("someone-else", "m1"), fresh("chan0001", "m2")] })) === 1
      && [...kv.store.keys()].filter((k) => k.startsWith("wrcpt:")).length === before + 1);
    check("★ 只替手表报（刚发出、本账号通道、配着作后备的手表）→ 另算限流", wristReceiptsOnly(account, phone, { messages: [fresh("chan0001", "m3")] }));
    check("夹着别的通道、早就发出的、太多条、没配作后备手表的 → 照离线补收算",
      !wristReceiptsOnly(account, phone, { messages: [fresh("chan0001", "a"), fresh("x", "b")] })
      && !wristReceiptsOnly(account, phone, { messages: [{ channel_id: "chan0001", id: "old", sent_at: Date.now() - 10 * 60_000 }] })
      && !wristReceiptsOnly(account, phone, { messages: Array.from({ length: 11 }, (_, i) => fresh("chan0001", `n${i}`)) })
      && !wristReceiptsOnly(withWrist("both"), phone, { messages: [fresh("chan0001", "m4")] })
      && !wristReceiptsOnly(account, "b".repeat(64), { messages: [fresh("chan0001", "m5")] })
      && !wristReceiptsOnly(account, phone, { messages: [] }));
  }

  {
    // 等着推手表的那 20 秒里发送方撤回了：手表上不再冒出这条；之后用同一个 id 推的新一版照推
    const { env, kv, channel } = makeEnv();
    const account = withWrist("backup");
    WRIST_TIMING.backupDelayMs = 120;
    const before = toWatch().length;
    await deliver(env, channel, [account], { body: "推错了", id: "wr-oops" });
    await deliver(env, channel, [account], { id: "wr-oops", delete: "1" });
    await wristWorkSettled();
    check("★ 20 秒内撤回：手表既不收原消息、也不收「已撤回」", toWatch().filter((a) => a.payload.id === "wr-oops").length === 0 && toWatch().length === before,
      JSON.stringify(toWatch().slice(before).map((a) => a.payload.id)));
    const mark = [...kv.store.entries()].find(([k]) => k.startsWith("wsent:acct0001:"));
    check("撤回留的记号只有时刻、2 分钟过期", mark !== undefined && /^retracted@\d+$/.test(mark[1]) && kv.ttl.get(mark[0]) === 120, JSON.stringify(mark));
    await new Promise((resolve) => setTimeout(resolve, 5));
    await deliver(env, channel, [account], { body: "改好了重发", id: "wr-oops" });
    await wristWorkSettled();
    const resent = toWatch().filter((a) => a.payload.id === "wr-oops");
    check("★ 撤回之后同一个 id 推了新的一版：iPhone 没报收到 → 照推手表", resent.length === 1 && resent[0].payload.aps?.alert?.body === "改好了重发", JSON.stringify(resent.map((a) => a.payload)));
    await deliver(env, channel, [account], { id: "wr-oops", delete: "1" });
    await wristWorkSettled();
    check("这一版手表收过：再撤回就推手表", toWatch().filter((a) => a.payload.id === "wr-oops").at(-1)?.payload.delete === "1");
    WRIST_TIMING.backupDelayMs = 40;
  }

  {
    // 入口各开一个登记处：只等自己这一次的手表推送，别人的（同一个 Node 进程里源源不断的）不等
    const { env, channel } = makeEnv();
    WRIST_TIMING.backupDelayMs = 400;
    await deliver(env, channel, [withWrist("backup")], { body: "别人的，还在等", id: "wr-other" });
    const mine = wristWork();
    const started = Date.now();
    await deliver({ ...env, WRIST_WORK: mine.add }, channel, [withWrist("both")], { body: "这一次的", id: "wr-mine" });
    check("前置：这一次的登记在自己的登记处，不在全局", mine.pending() === 1 && wristWorkPending() === 1);
    await mine.settled();
    check("★ 只等自己的：别人的手表推送还在等，这一次已经做完", Date.now() - started < 300 && wristWorkPending() === 1 && pushesOf("wr-mine").some((a) => a.url.endsWith(`/3/device/${watch}`)));
    await wristWorkSettled();
    WRIST_TIMING.backupDelayMs = 40;
  }

  {
    const { env, channel } = makeEnv();
    WRIST_TIMING.backupDelayMs = 60_000;
    const before = toWatch().length;
    const started = Date.now();
    await deliver(env, channel, [withWrist("both")], { title: "两边", body: "都响", id: "wr-both" });
    await wristWorkSettled();
    check("★ 两边都提醒：和 iPhone 同时推，同一份内容，不等", toWatch().length === before + 1 && toWatch().at(-1)?.payload.aps.alert.body === "都响" && Date.now() - started < 10_000);
    await deliver(env, channel, [withWrist("sync")], { title: "同步", body: "只同步", id: "wr-sync" });
    await wristWorkSettled();
    const silent = toWatch().at(-1);
    check("★ 只同步：手表收到的是静默推送，不提醒", silent?.payload.id === "wr-sync" && JSON.stringify(silent?.payload.aps) === JSON.stringify({ "content-available": 1 }) && silent?.headers["apns-push-type"] === "background" && silent?.payload.wrist_alert?.title === "同步");
    WRIST_TIMING.backupDelayMs = 40;
  }

  {
    const { env, kv, channel } = makeEnv();
    const account = withWrist("backup");
    await deliver(env, channel, [account], { body: "要撤回的", id: "wr-del" });
    await wristWorkSettled();
    const got = toWatch().length;
    await deliver(env, channel, [account], { id: "wr-del", delete: "1" });
    await wristWorkSettled();
    const last = toWatch().at(-1);
    check("★ 手表替 iPhone 收过这条 → 撤回也推手表", toWatch().length === got + 1 && last?.payload.delete === "1" && last?.headers["apns-topic"] === "im.nfo.pigeon.watchkitapp");
    check("撤完去掉记号", ![...kv.store.keys()].some((k) => k.startsWith("wsent:")));

    await deliver(env, channel, [account], { body: "iPhone 收到了", id: "wr-del2" });
    await recordWristReceipts(env, account, phone, receiptFor(phonePushOf("wr-del2")));
    await wristWorkSettled();
    const quiet = toWatch().length;
    await deliver(env, channel, [account], { id: "wr-del2", delete: "1" });
    await wristWorkSettled();
    check("★ 手表没收过的（iPhone 报了收到）：撤回不去手表上冒一条「已撤回」", toWatch().length === quiet);

    const both = withWrist("both");
    await deliver(env, channel, [both], { body: "x", id: "wr-del3" });
    await deliver(env, channel, [both], { id: "wr-del3", delete: "1" });
    await wristWorkSettled();
    const third = toWatch().filter((a) => a.payload.id === "wr-del3");
    check("两边都提醒的：撤回照推手表", third.length === 2 && third[1]?.payload.delete === "1");
  }

  {
    const { env, channel } = makeEnv();
    const account = withWrist("backup");
    const sentAt = Date.now() - 10 * 60_000;
    let before = toWatch().length;
    await deliver(env, channel, [account], { body: "提醒", id: "wr-rem" }, { reminder: 2, sentAt });
    await recordWristReceipts(env, account, phone, { messages: [{ channel_id: "chan0001", id: "wr-rem", sent_at: sentAt, reminder: 2 }] });
    await wristWorkSettled();
    check("★ 补发的提醒：iPhone 报了这一次（第 2 次）→ 不推手表", toWatch().length === before);
    before = toWatch().length;
    await deliver(env, channel, [account], { body: "提醒", id: "wr-rem2" }, { reminder: 3, sentAt });
    await recordWristReceipts(env, account, phone, { messages: [{ channel_id: "chan0001", id: "wr-rem2", sent_at: sentAt, reminder: 2 }] });
    await wristWorkSettled();
    check("★ 报的是上一次提醒，不算这一次 → 推手表", toWatch().length === before + 1 && toWatch().at(-1)?.payload.reminder === "3");
  }

  {
    const { env, channel, recipients } = makeEnv();
    const before = apns.length;
    await deliver(env, channel, recipients, { body: "没有手表", id: "wr-none" });
    check("★ 没登记手表的账号：一点不变（只推 iPhone，后台没有手表的活）", apns.length === before + 1 && wristWorkPending() === 0);
    const watchBefore = toWatch().length;
    await deliver(env, channel, [withWrist("both")], { body: "体检" }, { selftest: "nonce-wrist" });
    await wristWorkSettled();
    check("通知体检不推手表", toWatch().length === watchBefore);
  }

  {
    const account = { devices: [{ token: phone }, { token: "b".repeat(64) }] };
    const parsed = parseWrist({ platform: "watchOS", device_token: watch, paired_with: phone }, account, 5);
    check("★ 登记：默认手表作后备、生产环境、名字 Apple Watch", parsed.mode === "backup" && parsed.env === "production" && parsed.name === "Apple Watch" && parsed.addedAt === 5 && parsed.pairedWith === phone, JSON.stringify(parsed));
    check("选了只同步、沙盒照记；乱写的投递方式当作后备", parseWrist({ device_token: watch, paired_with: phone, wrist_mode: "sync", environment: "sandbox" }, account).mode === "sync" && parseWrist({ device_token: watch, paired_with: phone, wrist_mode: "loud" }, account).mode === "backup");
    check("★ paired_with 不是这个账号里的 iPhone：不收", typeof parseWrist({ device_token: watch, paired_with: "f".repeat(64) }, account) === "string" && typeof parseWrist({ device_token: watch }, account) === "string");
    check("拿 iPhone 的令牌冒充手表、格式不对：不收", typeof parseWrist({ device_token: "b".repeat(64), paired_with: phone }, account) === "string" && typeof parseWrist({ device_token: "not a token!", paired_with: phone }, account) === "string");
    const holder = { ...account };
    check("记上 → changed；一模一样再来 → unchanged", upsertWrist(holder, parsed) === "changed" && upsertWrist(holder, { ...parsed, addedAt: 9 }) === "unchanged");
    check("改投递方式：changed，登记时刻不变", upsertWrist(holder, { ...parsed, mode: "both", addedAt: 9 }) === "changed" && holder.wrists[0].mode === "both" && holder.wrists[0].addedAt === 5);
    check("★ 同一台 iPhone 换了手表：顶掉旧的，只留一块", upsertWrist(holder, { ...parsed, token: "c".repeat(64) }) === "changed" && holder.wrists.length === 1 && holder.wrists[0].token === "c".repeat(64));
    const full = { devices: [], wrists: Array.from({ length: 4 }, (_, i) => ({ ...parsed, token: `${i}`.repeat(64), pairedWith: `p${i}` })) };
    check("一个账号最多 4 块：满了不收，什么都不改", upsertWrist(full, { ...parsed, pairedWith: "p9" }) === "full" && full.wrists.length === 4);
  }

  WRIST_TIMING.backupDelayMs = savedDelay;
}

console.log("\n★ 入口：iPhone 替 Apple Watch 登记、移除，iPhone 报收到");
{
  const secret = "owner-secret-for-wrist";
  const { env, kv, channels: [ch] } = entryEnv([{ owner: { secretHash: createHash("sha256").update(secret).digest("hex") } }]);
  const id = ch.ownerId;
  const phone = tokenOf(id);
  const watch = "e".repeat(64);
  const auth = { authorization: `Bearer ${secret}` };
  const stored = () => JSON.parse(kv.store.get(`acct:${id}`));
  const register = (extra = {}) => read(hit(env, `/account/${id}/devices`, post({ platform: "watchOS", device_token: watch, environment: "sandbox", device_name: "我的手表", paired_with: phone, wrist_mode: "backup", ...extra }, auth)));

  const plain = await read(hit(env, `/account/${id}/devices`, post({ device_token: phone, environment: "sandbox", device_name: id }, auth)));
  check("前置：没登记手表时，账号视图里没有 wrists 字段（旧版 App 看到的和原来一样）", plain.status === 200 && plain.json?.data && !("wrists" in plain.json.data), plain.text);

  // 大陆服务的隐私政策还没写手表：不收手表登记（不验令牌、不存）。安全服务只给登记要用到的几样
  const mainland = {
    ...env,
    DEPLOYMENT_REGION: "mainland",
    SECURITY: { handleRequest: async () => null, audit: async () => {}, identityStatus: async () => ({ verified: false, suspended: false, accountKnown: true, lifecycle: "active" }) },
  };
  const probesBefore = apns.length;
  const refused = await read(hit(mainland, `/account/${id}/devices`, post({ platform: "watchOS", device_token: watch, environment: "sandbox", device_name: "我的手表", paired_with: phone, wrist_mode: "backup" }, auth)));
  check("★ 中国大陆服务：不收手表登记 → 403 说明原因，不验令牌、不存", refused.status === 403 && refused.json?.data?.reason === "wrist_unavailable" && refused.text.includes("Apple Watch") && !stored().wrists && apns.length === probesBefore, refused.text);

  const before = apns.length;
  const reg = await register();
  check("★ iPhone 替手表登记（platform: watchOS）→ 200，记在 wrists", reg.status === 200 && stored().wrists?.length === 1 && stored().wrists[0].token === watch && stored().wrists[0].pairedWith === phone && stored().wrists[0].mode === "backup", reg.text);
  check("★ 手表不进设备列表", stored().devices.length === 1 && reg.json?.data?.devices?.length === 1);
  check("响应里的令牌只回前 12 位", reg.json?.data?.wrists?.[0]?.token_prefix === watch.slice(0, 12) && reg.json?.data?.wrists?.[0]?.paired_prefix === phone.slice(0, 12) && !reg.text.includes(watch));
  const probe = apns.slice(before);
  check("★ 登记前用手表的主题验了令牌（不显示的后台推送）", probe.length === 1 && probe[0].headers["apns-topic"] === "im.nfo.pigeon.watchkitapp" && probe[0].headers["apns-push-type"] === "background", JSON.stringify(probe.map((p) => p.headers)));
  const quiet = apns.length;
  check("一模一样再登记一次：不再验", (await register()).status === 200 && apns.length === quiet);
  const switched = await register({ wrist_mode: "sync" });
  check("改成只同步：照记，不再验", switched.status === 200 && stored().wrists[0].mode === "sync" && switched.json?.data?.wrists?.[0]?.mode === "sync" && apns.length === quiet);

  check("★ paired_with 不是这个账号里的 iPhone → 400", (await register({ device_token: "f".repeat(64), paired_with: "0".repeat(64) })).status === 400);
  apnsStatus = 410;
  const dead = await register({ device_token: "d".repeat(64) });
  apnsStatus = 200;
  check("★ Apple 说手表令牌无效 → 400，原来那块不动", dead.status === 400 && stored().wrists.length === 1 && stored().wrists[0].token === watch, dead.text);
  check("没带凭据 → 401", (await hit(env, `/account/${id}/devices`, post({ platform: "watchOS", device_token: watch, paired_with: phone }))).status === 401);

  await register({ wrist_mode: "backup" });
  const rcpt = await read(hit(env, `/account/${id}/devices/${phone}/received`, post({ messages: [{ channel_id: ch.id, id: "m1", sent_at: Date.now() }] }, auth)));
  const key = [...kv.store.keys()].find((k) => k.startsWith(`wrcpt:${id}:`));
  check("★ iPhone 报收到（离线补收同一个接口）：给等着推手表的那边记一笔", rcpt.status === 200 && key !== undefined && kv.ttl.get(key) === 120, rcpt.text);

  const removed = await read(hit(env, `/account/${id}/devices/${watch.slice(0, 12)}`, { method: "DELETE", headers: { ...auth, "x-pigeon-client": "test" } }));
  check("★ 关掉手表推送：按前 12 位移除，设备列表不动、不立墓碑", removed.status === 200 && !stored().wrists && stored().devices.length === 1 && ![...kv.store.keys()].some((k) => k.startsWith("rmdev:")), removed.text);

  await register();
  const gone = await read(hit(env, `/account/${id}/devices/${phone}`, { method: "DELETE", headers: auth }));
  check("★ 移除那台 iPhone：替它登记的手表一起摘掉", gone.status === 200 && !stored().wrists && stored().devices.length === 0, gone.text);
}

console.log("\n★ 入口：手表回报另算限流；cron 一轮只等自己的手表推送");
{
  // 放在最后（下一节不碰 APNs）：这里推的那条在入口打包的那份代码里等 20 秒才推手表，等不到它就 process.exit 了
  const secret = "owner-secret-for-wrist-2";
  const watch = "e".repeat(64);
  const phone = tokenOf("owner0000");
  const { env, channels: [ch] } = entryEnv([{ owner: { secretHash: createHash("sha256").update(secret).digest("hex"), wrists: [{ token: watch, env: "sandbox", name: "Apple Watch", addedAt: 0, pairedWith: phone, mode: "backup" }] } }]);
  const id = ch.ownerId;
  const auth = { authorization: `Bearer ${secret}` };
  const keys = [];
  const limiter = (success) => ({ limit: async ({ key }) => { keys.push(key); return { success }; } });
  const busy = { ...env, RL_ACCOUNT: limiter(false), RL_PUSH: limiter(true) };
  const received = (messages) => read(hit(busy, `/account/${id}/devices/${phone}/received`, post({ messages }, auth)));
  const wristOnly = await received([{ channel_id: ch.id, id: "m1", sent_at: Date.now() }]);
  check("★ 只替手表报收到：离线补收那份额度满了也不挡（另算 RL_PUSH 的 wrcpt: 键）", wristOnly.status === 200 && keys.some((k) => k.startsWith(`wrcpt:${id}:`)) && !keys.some((k) => k.startsWith("missed:")), `${wristOnly.status} ${keys.join(" ")}`);
  const catchUp = await received([{ channel_id: ch.id, id: "old", sent_at: Date.now() - 3600_000 }]);
  check("离线补收补回来的回报照旧按它自己的额度：满了 429", catchUp.status === 429 && keys.some((k) => k.startsWith("missed:ack:")), String(catchUp.status));

  const pushWaits = [];
  const pushed = await worker.fetch(new Request(`https://nfo.im/${ch.key}/${encodeURIComponent("磁盘满了")}`), env, { waitUntil: (work) => pushWaits.push(work), passThroughOnException() {} });
  const stillWaiting = await Promise.race([Promise.allSettled(pushWaits).then(() => false), new Promise((resolve) => setTimeout(() => resolve(true), 300))]);
  check("前置：推了一条，手表那一份交给了这个请求的 waitUntil，在后台等 iPhone 报收到", pushed.status === 200 && stillWaiting);
  const waits = [];
  const started = Date.now();
  await worker.scheduled({ cron: "2-59/5 * * * *", scheduledTime: Date.now() }, env, { waitUntil: (work) => waits.push(work), passThroughOnException() {} });
  await Promise.all(waits);
  check("★ cron 一轮只等自己登记的手表推送：别的请求的还在等那 20 秒，这一轮照样做完", Date.now() - started < 5_000, `${Date.now() - started}ms`);
}

console.log("\n★ 仓库里不出现别家产品的名字");
{
  const root = new URL("../", import.meta.url);
  const files = repoFiles(root);
  // 英文名：前面不能紧挨着字母（免得撞上 embark 这种词里的几个字母）；后面不能接小写字母，
  // 但可以接大写字母或 bot、externalhit、app 这类后缀 —— 原先带 i 标志按整词比，[a-z] 连大写也算，
  // 「某某Bot」「某某externalhit」这样连写的都漏了过去
  const patterns = FORBIDDEN_NAMES.map((name) =>
    /^[\x00-\x7f]+$/.test(name)
      ? new RegExp(`(?<![A-Za-z])${anyCase(name)}(?:(?![a-z])|(?=(?:bot|externalhit|app)(?![a-z])))`)
      : new RegExp(name));
  const hits = [];
  for (const file of files) {
    readFileSync(new URL(file, root), "utf8").split("\n").forEach((line, i) => {
      // 超长的行是内嵌的图片、打包出来的副本：base64 里碰巧拼出几个字母不算
      if (line.length > 2000) return;
      if (patterns.some((re) => re.test(line))) hits.push(`${file}:${i + 1}`);
    });
  }
  check("★ 源码、测试、工具、文档里没有别家产品的名字", files.length > 20 && hits.length === 0, hits.join(" "));
  const caught = (text) => patterns.some((re) => re.test(text));
  const [chat, social, face, robot] = ["VGVsZWdyYW0=", "VHdpdHRlcg==", "RmFjZWJvb2s=", "VXB0aW1lUm9ib3Q="].map((b64) => Buffer.from(b64, "base64").toString("utf8"));
  check("检查本身靠得住：写进去会被抓出来", caught(`和 ${FORBIDDEN_NAMES[0]} 一样`) && !caught("embarked"));
  check("★ 连写的也抓得住：…Bot、…externalhit、全小写", caught(`${chat}Bot (like ${social}Bot)`) && caught(`${face.toLowerCase()}externalhit/1.1`) && caught(`${robot}/2.0`) && caught(`${chat.toLowerCase()}bot`),
    [`${chat}Bot`, `${face.toLowerCase()}externalhit`, `${robot}/2.0`].filter((t) => !caught(t)).join(" "));
  check("别的词里碰巧带着几个字母的不算", !caught("clarkson") && !caught("Barking") && !caught("slackness"));
  check("runtime/node、.github 也在查的范围里", files.some((f) => f.startsWith("runtime/node/") && f.endsWith(".ts")) && files.some((f) => f.startsWith(".github/")),
    String(files.length));
}

console.log("\n★ 仓库里不出现开发时临时目录的路径、具体某一家 AI 助手的名字（连写的也算）");
{
  // 上面那项按「名字后面不接小写字母」比，xxxcode 这样全小写连写的会漏；这里只要求前面不紧挨字母。
  // 临时目录的路径不该进仓库（文档、注释、测试里写相对路径）。名单同样按 base64 存；超长的行也查
  const [assistant, vendor, tmpDir, scratch] = ["Y2xhdWRl", "YW50aHJvcGlj", "L3ByaXZhdGUvdG1w", "c2NyYXRjaHBhZA=="]
    .map((b64) => Buffer.from(b64, "base64").toString("utf8"));
  const patterns = [new RegExp(`(?<![A-Za-z])(?:${anyCase(assistant)}|${anyCase(vendor)})`), new RegExp(tmpDir.replace(/\//g, "\\/")), new RegExp(scratch, "i")];
  const caught = (text) => patterns.some((re) => re.test(text));
  const root = new URL("../", import.meta.url);
  const files = repoFiles(root);
  const hits = [];
  for (const file of files) {
    readFileSync(new URL(file, root), "utf8").split("\n").forEach((line, i) => {
      if (caught(line)) hits.push(`${file}:${i + 1}`);
    });
  }
  check("★ 入库的和没忽略的新文件里都没有", files.length > 20 && hits.length === 0, hits.join(" "));
  check("检查本身靠得住：连写、全小写、路径都抓得住，普通单词不误伤",
    caught(`${assistant}Code`) && caught(`${assistant.toLowerCase()}code`) && caught(`npx ${assistant.toLowerCase()}-code`) && caught(`${vendor} API`)
      && caught(`${tmpDir}/x/${scratch}/a.json`) && !caught(`phil${vendor}`) && !caught("a private tmpfs"));
}

console.log(failures === 0 ? "\n全部通过\n" : `\n${failures} 项失败\n`);
process.exit(failures === 0 ? 0 : 1);
