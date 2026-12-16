/**
 * 入口防护的测试：登记前验令牌、每台设备的账号上限、按 IP 限流、明文 http、页面安全头。
 *
 * 验令牌要真的打 APNs，本地 wrangler dev 没有 APNS_KEY_P8、也收不到明文 http（[dev] 把请求报成 https），
 * 所以这些只能在这里测：直接调处理函数和 Worker 的 fetch，KV 放内存里，APNs 换成截获请求的假 fetch。
 */
import { createHash, generateKeyPairSync } from "node:crypto";
import worker from "../.test-build/s3web/index.mjs";
import {
  admitDevice,
  allowIp,
  clientIp,
  INVALID_TOKEN,
  MAX_ACCOUNTS_PER_DEVICE,
  probeToken,
  TOO_MANY_ACCOUNTS,
} from "../.test-build/s3web/guard.mjs";
import {
  handleAddDevice,
  handleCreateAccount,
  handleDeleteAccount,
  handleJoinInvite,
  handlePreviewInvite,
  handleRemoveDevice,
} from "../.test-build/s3web/routes/account.mjs";
import { privacyPage } from "../.test-build/s3web/privacy.mjs";
import { termsPage } from "../.test-build/s3web/terms.mjs";
import { landingPage } from "../.test-build/s3web/landing.mjs";
import { locProblems } from "./serverloc.mjs";

let failures = 0;
function check(label, cond, detail = "") {
  if (cond) console.log(`  ✓ ${label}`);
  else {
    failures++;
    console.log(`  ✗ ${label}${detail ? `  → ${detail}` : ""}`);
  }
}

function memoryKV() {
  const store = new Map();
  const ttl = new Map();
  return {
    store,
    ttl,
    async get(key, type) {
      const raw = store.get(key);
      if (raw === undefined) return null;
      return type === "json" ? JSON.parse(raw) : raw;
    },
    async put(key, value, opts) {
      store.set(key, value);
      if (opts?.expirationTtl) ttl.set(key, opts.expirationTtl);
    },
    async delete(key) {
      store.delete(key);
    },
    async list({ prefix = "" } = {}) {
      const keys = [...store.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name }));
      return { keys, list_complete: true, cacheStatus: null };
    },
  };
}

const { privateKey } = generateKeyPairSync("ec", {
  namedCurve: "prime256v1",
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});

/**
 * 截下来的 APNs 请求。apnsReply 决定 APNs 怎么回：默认 200；
 * 也可以给 { status, reason }、给 "hang"（一直不回）、给 "throw"（连不上）
 */
const apns = [];
let apnsReply = () => ({ status: 200 });
globalThis.fetch = async (url, init) => {
  apns.push({ url: String(url), headers: init.headers, payload: JSON.parse(init.body) });
  const reply = apnsReply(String(url));
  if (reply === "hang") return new Promise(() => {});
  if (reply === "throw") throw new Error("connect ECONNREFUSED");
  return new Response(reply.reason ? JSON.stringify({ reason: reply.reason }) : "", { status: reply.status });
};

function makeEnv(extra = {}) {
  return {
    PIGEON_KV: memoryKV(),
    APNS_KEY_P8: privateKey,
    APNS_KEY_ID: "ABC1234DEF",
    APNS_TEAM_ID: "TEAM567890",
    APNS_TOPIC: "im.nfo.pigeon",
    ...extra,
  };
}

/** 记下被问到的键，按 deny 决定放不放行的假限流绑定 */
function fakeLimiter(deny = () => false) {
  const keys = [];
  return {
    keys,
    async limit({ key }) {
      keys.push(key);
      return { success: !deny(key) };
    },
  };
}

function req(method, path, { body, secret, ip, origin = "https://nfo.im", headers: extra = {} } = {}) {
  const headers = { ...extra };
  if (body) headers["content-type"] = "application/json";
  if (secret) headers.authorization = `Bearer ${secret}`;
  if (ip) headers["cf-connecting-ip"] = ip;
  return new Request(`${origin}${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
}

async function json(res) {
  let body = null;
  try {
    body = await res.json();
  } catch {
    /* 不是 JSON */
  }
  return { status: res.status, headers: res.headers, json: body };
}

const fakeToken = (seed) => seed.repeat(64).slice(0, 64);
const sha256hex = (text) => createHash("sha256").update(text, "utf8").digest("hex");
const indexOf = (env, token) => {
  const raw = env.PIGEON_KV.store.get(`tok:${sha256hex(token)}`);
  return raw === undefined ? undefined : JSON.parse(raw);
};

async function create(env, token, { ip, environment = "sandbox" } = {}) {
  return json(await handleCreateAccount(req("POST", "/account", {
    ip,
    body: { device_token: token, environment, device_name: "测试机" },
  }), env));
}

// ── Worker 入口：明文 http、页面安全头、CORS ─────────────────────────

const call = (method, path, opts = {}, env = makeEnv({ APNS_KEY_P8: "" })) =>
  worker.fetch(req(method, path, opts), env, {});

console.log("\n★ 明文 http：页面跳 https，接口 400 且不推送");
{
  const env = makeEnv();
  // 先建一个真的通道，证明它是因为明文被拒、而不是 key 不存在
  const acct = (await json(await worker.fetch(req("POST", "/account", {
    body: { device_token: fakeToken("n"), environment: "sandbox", device_name: "x" },
  }), env, {}))).json.data;
  const key = acct.channels[0].key;
  const before = apns.length;
  const kvBefore = JSON.stringify([...env.PIGEON_KV.store.entries()]);

  const push = await json(await worker.fetch(req("GET", `/${key}/标题/内容`, { origin: "http://nfo.im" }), env, {}));
  check("★ http://nfo.im/{key}/t/b → 400", push.status === 400, JSON.stringify(push.json));
  check("说明请用 https", /https/.test(push.json?.message ?? ""), push.json?.message);
  check("★ 没有推出去", apns.length === before);
  check("KV 一点没动", JSON.stringify([...env.PIGEON_KV.store.entries()]) === kvBefore);
  check("带 CORS 头（网页里 fetch 也读得到原因）", push.headers.get("access-control-allow-origin") === "*");

  const postPush = await worker.fetch(req("POST", `/${key}`, { origin: "http://nfo.im", body: { body: "x" } }), env, {});
  check("POST 推送 → 400", postPush.status === 400);
  for (const [method, path] of [
    ["POST", "/push"],
    ["POST", `/hook/${key}/github`],
    ["POST", "/account"],
    ["GET", `/account/${acct.account_id}`],
    ["GET", "/hb/abcdef"],
    ["HEAD", "/hb/abcdef"],
    ["POST", "/hb/abcdef/fail"],
    ["POST", "/"],
    ["POST", "/send"],
  ]) {
    const r = await worker.fetch(req(method, path, { origin: "http://nfo.im" }), env, {});
    check(`${method} ${path.replace(key, "{key}").replace(acct.account_id, "{id}")} → 400，不跳转`, r.status === 400 && !r.headers.get("location"), String(r.status));
  }
  // 根路径带 Bearer 是一次推送（key 在请求头里）：跳过去的话客户端会带着同一个 key 再发一遍
  const bearerRoot = await worker.fetch(req("GET", "/?body=x", { origin: "http://nfo.im", secret: key }), env, {});
  check("★ GET / 带 Authorization: Bearer {key} → 400，不跳转", bearerRoot.status === 400 && !bearerRoot.headers.get("location"), String(bearerRoot.status));
  check("以上都没推出去", apns.length === before);

  for (const path of ["/", "/send", "/privacy", "/terms", "/i/ABCD2345", "/favicon.png", "/ping", "/.well-known/apple-app-site-association"]) {
    const r = await worker.fetch(req("GET", path + "?from=qr", { origin: "http://nfo.im" }), env, {});
    check(`GET ${path} → 301 到 https，路径和参数不变`, r.status === 301 && r.headers.get("location") === `https://nfo.im${path}?from=qr`, `${r.status} ${r.headers.get("location")}`);
  }
  const head = await worker.fetch(req("HEAD", "/send", { origin: "http://nfo.im" }), env, {});
  check("HEAD 页面也跳", head.status === 301);
  const local = await worker.fetch(req("GET", "/ping", { origin: "http://localhost:8787" }), env, {});
  check("主机是 localhost 的放过（本地开发）", local.status === 200);
  const secure = await worker.fetch(req("GET", "/ping"), env, {});
  check("https 照常", secure.status === 200);
}

/** 页面里每一段内联脚本的原文 */
function inlineScripts(page) {
  return [...page.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
}
const cspHash = (source) => `'sha256-${createHash("sha256").update(source, "utf8").digest("base64")}'`;
function directive(csp, name) {
  return csp.split(";").map((d) => d.trim()).find((d) => d.startsWith(name + " "))?.slice(name.length + 1);
}

async function checkPageHeaders(label, res, { scripts }) {
  const page = await res.text();
  const csp = res.headers.get("content-security-policy") ?? "";
  check(`${label}：HSTS 一年`, res.headers.get("strict-transport-security") === "max-age=31536000", res.headers.get("strict-transport-security"));
  check(`${label}：nosniff`, res.headers.get("x-content-type-options") === "nosniff");
  check(`${label}：referrer-policy no-referrer`, res.headers.get("referrer-policy") === "no-referrer");
  check(`${label}：不许被 iframe 套`, directive(csp, "frame-ancestors") === "'none'" && res.headers.get("x-frame-options") === "DENY", csp);
  check(`${label}：default-src 'none'、base-uri 'none'、form-action 'none'`,
    directive(csp, "default-src") === "'none'" && directive(csp, "base-uri") === "'none'" && directive(csp, "form-action") === "'none'", csp);
  check(`${label}：只连自己、图片只取自己`, directive(csp, "connect-src") === "'self'" && directive(csp, "img-src") === "'self'", csp);
  const found = inlineScripts(page);
  check(`${label}：内联脚本 ${scripts} 段`, found.length === scripts, String(found.length));
  const allowed = (directive(csp, "script-src") ?? "").split(" ");
  if (scripts === 0) check(`${label}：script-src 'none'`, allowed.length === 1 && allowed[0] === "'none'", csp);
  else {
    check(`★ ${label}：每段内联脚本的哈希都在 CSP 里`, found.every((s) => allowed.includes(cspHash(s))), `${allowed.join(" ")} vs ${found.map(cspHash).join(" ")}`);
    check(`${label}：脚本只放行这几段，没有 unsafe-*`, allowed.length === found.length && !allowed.some((a) => a.includes("unsafe")), csp);
  }
  check(`${label}：没有外部脚本`, !/<script[^>]+src=/i.test(page));
  return page;
}

console.log("\n★ 页面安全头与 CSP");
{
  const env = makeEnv({ APNS_KEY_P8: "" });
  await checkPageHeaders("落地页", await call("GET", "/", {}, env), { scripts: 0 });
  await checkPageHeaders("隐私政策", await call("GET", "/privacy", {}, env), { scripts: 0 });
  await checkPageHeaders("使用条款", await call("GET", "/terms", {}, env), { scripts: 0 });
  const send = await checkPageHeaders("发送页", await call("GET", "/send", {}, env), { scripts: 1 });
  check("发送页的脚本原样在（读 # 后的 key、POST 到 /{key}）", /location\.hash/.test(send) && /fetch\("\/" \+ key/.test(send));
  const gone = await checkPageHeaders("失效的邀请页", await call("GET", "/i/ABCD2345", {}, env), { scripts: 0 });
  check("失效的邀请页 → 仍是那句说明", gone.includes("邀请已失效"));

  // 建一个真的群和邀请，看有效的邀请页
  const acct = (await json(await call("POST", "/account", { body: { device_token: fakeToken("o"), environment: "sandbox" } }, env))).json.data;
  const made = (await json(await call("POST", `/account/${acct.account_id}/channels`, { secret: acct.secret, body: { name: "值班群", group: true } }, env))).json.data;
  const code = (await json(await call("POST", `/account/${acct.account_id}/channels/${made.channel.id}/invites`, { secret: acct.secret }, env))).json.data.code;
  const live = await call("GET", `/i/${code}`, {}, env);
  check("有效的邀请页 → 200，不缓存", live.status === 200 && live.headers.get("cache-control") === "no-store");
  const page = await checkPageHeaders("有效的邀请页", live, { scripts: 1 });
  check("邀请页的脚本原样在（把 # 后的密钥转给 App）", /location\.hash/.test(page) && page.includes('getElementById("open")'));
}

console.log("\n★ CORS 放行 X-Pigeon-Client");
{
  const pre = await call("OPTIONS", "/account", { headers: { "access-control-request-headers": "x-pigeon-client" } });
  const allowed = (pre.headers.get("access-control-allow-headers") ?? "").split(",").map((h) => h.trim().toLowerCase());
  check("预检 204", pre.status === 204);
  check("★ allow-headers 里有 x-pigeon-client", allowed.includes("x-pigeon-client"), allowed.join());
  check("原有的 content-type、authorization 还在", allowed.includes("content-type") && allowed.includes("authorization"));
  const env = makeEnv({ APNS_KEY_P8: "" });
  const tagged = await call("POST", "/account", {
    headers: { "x-pigeon-client": "ios/1.1 (16)" },
    body: { device_token: fakeToken("u"), environment: "sandbox" },
  }, env);
  check("带 X-Pigeon-Client 的请求照常处理", tagged.status === 200);
  check("JSON 响应也带 nosniff", tagged.headers.get("x-content-type-options") === "nosniff");
}

console.log("\n★ 文档页里的主机名转义");
{
  const host = 'evil.test"><img src=x>';
  for (const [name, render] of [["隐私政策", privacyPage], ["使用条款", termsPage], ["落地页", landingPage]]) {
    const page = render(host);
    // 只看注入的主机名本身：页面自己的标签里本来就可能有 `"><img`（比如落地页标题旁的图标）
    check(`${name}：主机名转义后输出`, !page.includes('evil.test"><img') && page.includes("evil.test&quot;&gt;&lt;img src=x&gt;"));
  }
}

// ── 按 IP 限流 ──────────────────────────────────────────────────

console.log("\n★ 来源 IP 与按 IP 限流");
{
  check("取 cf-connecting-ip", clientIp(req("GET", "/", { ip: "203.0.113.9" })) === "203.0.113.9");
  check("IPv6 照样", clientIp(req("GET", "/", { ip: "2001:db8::1" })) === "2001:db8::1");
  check("没有这个头（本地）→ 不认", clientIp(req("GET", "/")) === null);
  check("本机回环（wrangler dev 填的）→ 不认", ["127.0.0.1", "::1", "::ffff:127.0.0.1"].every((ip) => clientIp(req("GET", "/", { ip })) === null));

  const rl = fakeLimiter();
  check("按「用途:IP」计数", (await allowIp(rl, req("GET", "/", { ip: "203.0.113.9" }), "acct")) && rl.keys[0] === "acct:203.0.113.9", rl.keys.join());
  const quiet = fakeLimiter(() => true);
  check("本地来源不查限流", (await allowIp(quiet, req("GET", "/", { ip: "127.0.0.1" }), "acct")) && quiet.keys.length === 0);
  check("绑定缺失 → 放行", await allowIp(undefined, req("GET", "/", { ip: "203.0.113.9" }), "acct"));
}

console.log("\n★ POST /account 按 IP 限流（acct:{ip}）");
{
  const rl = fakeLimiter((key) => key === "acct:203.0.113.66");
  const env = makeEnv({ RL_IP: rl });
  const before = apns.length;
  const blocked = await create(env, fakeToken("q"), { ip: "203.0.113.66" });
  check("★ 超限 → 429", blocked.status === 429, JSON.stringify(blocked.json));
  check("Retry-After: 60，body 带 error 与 retry_after", blocked.headers.get("retry-after") === "60" && blocked.json?.retry_after === 60 && typeof blocked.json?.error === "string");
  check("旧版 App 读的 message 也是这句中文", blocked.json?.message === blocked.json?.error && /太频繁/.test(blocked.json?.message ?? ""), blocked.json?.message);
  check("被拦下的请求不验令牌、不建账号", apns.length === before && ![...env.PIGEON_KV.store.keys()].some((k) => k.startsWith("acct:")));
  const other = await create(env, fakeToken("q"), { ip: "203.0.113.67" });
  check("换一个 IP 照常建", other.status === 200, JSON.stringify(other.json));
  check("计数键是 acct:{ip}", rl.keys.includes("acct:203.0.113.67"), rl.keys.join());
}

console.log("\n★ 邀请预览、加入按 IP 限流（invite:{ip}）");
{
  const rl = fakeLimiter((key) => key === "invite:203.0.113.77");
  const env = makeEnv({ RL_IP: rl });
  const M = (await create(env, fakeToken("m"))).json.data;
  const preview = await json(await handlePreviewInvite(req("GET", `/account/${M.account_id}/invites/ABCD2345`, { secret: M.secret, ip: "203.0.113.77" }), env, M.account_id, "ABCD2345"));
  check("★ 预览超限 → 429", preview.status === 429 && preview.headers.get("retry-after") === "60", JSON.stringify(preview.json));
  const join = await json(await handleJoinInvite(req("POST", `/account/${M.account_id}/invites/ABCD2345`, { secret: M.secret, ip: "203.0.113.77" }), env, M.account_id, "ABCD2345"));
  check("★ 加入超限 → 429", join.status === 429 && typeof join.json?.error === "string", JSON.stringify(join.json));
  const fine = await json(await handlePreviewInvite(req("GET", `/account/${M.account_id}/invites/ABCD2345`, { secret: M.secret, ip: "203.0.113.78" }), env, M.account_id, "ABCD2345"));
  check("别的 IP 照常（这个码不存在 → 404）", fine.status === 404, JSON.stringify(fine.json));
  check("计数键是 invite:{ip}", rl.keys.filter((k) => k === "invite:203.0.113.77").length === 2 && rl.keys.includes("invite:203.0.113.78"), rl.keys.join());
}

console.log("\n★ 网页邀请页按 IP 限流");
{
  const rl = fakeLimiter((key) => key === "invite:198.51.100.5");
  const env = makeEnv({ APNS_KEY_P8: "", RL_IP: rl });
  const limited = await call("GET", "/i/ABCD2345", { ip: "198.51.100.5" }, env);
  check("★ 超限 → 429 页面", limited.status === 429 && limited.headers.get("content-type")?.startsWith("text/html"), String(limited.status));
  check("带 Retry-After: 60、不缓存", limited.headers.get("retry-after") === "60" && limited.headers.get("cache-control") === "no-store");
  const text = await checkPageHeaders("限流页", limited, { scripts: 0 });
  check("页面说清楚过一分钟再试", text.includes("过一分钟"));
  const other = await call("GET", "/i/ABCD2345", { ip: "198.51.100.6" }, env);
  check("别的 IP 照常", other.status === 404);
  check("计数键 invite:{ip}", rl.keys.includes("invite:198.51.100.5") && rl.keys.includes("invite:198.51.100.6"), rl.keys.join());
}

// ── 登记前验令牌 ────────────────────────────────────────────────────

console.log("\n★ 心跳报告失败撞上通道的推送额度 → 429");
{
  const limiter = fakeLimiter(() => true);
  const env = makeEnv({ APNS_KEY_P8: "", RL_PUSH: limiter });
  const acct = (await json(await worker.fetch(req("POST", "/account", {
    body: { device_token: fakeToken("h"), environment: "sandbox", device_name: "x" },
  }), env, {}))).json.data;
  const made = await json(await worker.fetch(req("POST", `/account/${acct.account_id}/watches`, {
    secret: acct.secret,
    body: { kind: "heartbeat", channelId: acct.channels[0].id, intervalMinutes: 60, name: "备份" },
  }), env, {}));
  const id = made.json?.data?.watch?.id;
  check("建好心跳", made.status === 200 && Boolean(id), JSON.stringify(made.json));
  const ping = await json(await worker.fetch(req("POST", `/hb/${id}`), env, {}));
  check("正常报到不占额度 → 200", ping.status === 200 && limiter.keys.length === 0, `${ping.status} ${limiter.keys.join(",")}`);
  const r = await json(await worker.fetch(req("POST", `/hb/${id}/fail`, { body: { msg: "备份失败" } }), env, {}));
  check("★ /hb/{id}/fail → 429", r.status === 429, `${r.status} ${JSON.stringify(r.json)}`);
  check("按通道计：push:{通道 id}", limiter.keys.at(-1) === `push:${acct.channels[0].id}`, limiter.keys.join(","));
  check("说明和推送入口的一样，带 Retry-After", (r.json?.message ?? "").includes("推送太频繁") && r.headers.get("retry-after") === "60", `${r.json?.message} ${r.headers.get("retry-after")}`);
}

console.log("\n★ 验令牌的推送长什么样");
{
  const env = makeEnv();
  const device = { token: fakeToken("p"), env: "sandbox", name: "x", addedAt: 0 };
  const before = apns.length;
  check("APNs 收下 → valid", (await probeToken(env, device)) === "valid");
  const sent = apns[before];
  check("发往这台设备申报的环境（sandbox）", sent?.url === `https://api.sandbox.push.apple.com/3/device/${device.token}`, sent?.url);
  check("后台推送、优先级 5", sent?.headers["apns-push-type"] === "background" && sent?.headers["apns-priority"] === "5", JSON.stringify(sent?.headers));
  check("不让 APNs 替离线设备存着（expiration 0）", sent?.headers["apns-expiration"] === "0");
  check("topic 是本 App", sent?.headers["apns-topic"] === "im.nfo.pigeon");
  check("★ payload 只有 content-available 和 probe", JSON.stringify(sent?.payload) === JSON.stringify({ aps: { "content-available": 1 }, probe: "1" }), JSON.stringify(sent?.payload));
  await probeToken(env, { ...device, env: "production" });
  check("production 设备发往正式环境", apns.at(-1).url.startsWith("https://api.push.apple.com/"), apns.at(-1).url);
}

console.log("\n★ APNs 的各种回答");
{
  const env = makeEnv();
  const device = { token: fakeToken("p"), env: "sandbox", name: "x", addedAt: 0 };
  const cases = [
    [{ status: 400, reason: "BadDeviceToken" }, "invalid", "BadDeviceToken → invalid"],
    [{ status: 400, reason: "DeviceTokenNotForTopic" }, "invalid", "DeviceTokenNotForTopic（别的 App 的 token）→ invalid"],
    [{ status: 410, reason: "Unregistered" }, "invalid", "410 Unregistered → invalid"],
    [{ status: 400, reason: "BadExpirationDate" }, "unknown", "别的 400（是我们请求的毛病）→ unknown，放行"],
    [{ status: 403, reason: "ExpiredProviderToken" }, "unknown", "403（我们自己的签名出错）→ unknown，放行"],
    [{ status: 429, reason: "TooManyRequests" }, "unknown", "429 → unknown，放行"],
    [{ status: 503, reason: "ServiceUnavailable" }, "unknown", "5xx → unknown，放行"],
    ["throw", "unknown", "连不上 APNs → unknown，放行"],
  ];
  for (const [reply, expected, label] of cases) {
    apnsReply = () => reply;
    const got = await probeToken(env, device);
    check(label, got === expected, got);
  }
  apnsReply = () => "hang";
  const started = Date.now();
  const hung = await probeToken(env, device, 50);
  check("★ APNs 一直不回 → 到点按 unknown 放行", hung === "unknown" && Date.now() - started < 1000, `${hung} ${Date.now() - started}ms`);
  apnsReply = () => ({ status: 200 });
}

console.log("\n★ 建账号：令牌无效就不建");
{
  const env = makeEnv();
  apnsReply = () => ({ status: 400, reason: "BadDeviceToken" });
  const bad = await create(env, fakeToken("b"));
  apnsReply = () => ({ status: 200 });
  check("★ BadDeviceToken → 400", bad.status === 400, JSON.stringify(bad.json));
  check("原因是约定的那句", bad.json?.message === INVALID_TOKEN && INVALID_TOKEN === "设备推送令牌无效，请重启 App 再试", bad.json?.message);
  check("没建出账号，也没记索引", ![...env.PIGEON_KV.store.keys()].some((k) => k.startsWith("acct:") || k.startsWith("tok:")), [...env.PIGEON_KV.store.keys()].join());

  apnsReply = () => ({ status: 503 });
  const flaky = await create(env, fakeToken("c"));
  apnsReply = () => ({ status: 200 });
  check("APNs 5xx → 照常建（不让真用户卡住）", flaky.status === 200, JSON.stringify(flaky.json));

  const good = await create(env, fakeToken("d"));
  check("APNs 收下 → 200", good.status === 200);
  check("★ 索引 tok:{sha256(token)} 记下这个账号", JSON.stringify(indexOf(env, fakeToken("d"))) === JSON.stringify([good.json.data.account_id]), JSON.stringify(indexOf(env, fakeToken("d"))));
  check("索引带过期时间", env.PIGEON_KV.ttl.get(`tok:${sha256hex(fakeToken("d"))}`) > 86_400 * 300);
  check("索引里不存 token 原文", ![...env.PIGEON_KV.store.entries()].some(([k, v]) => k.startsWith("tok:") && (k.includes(fakeToken("d")) || v.includes(fakeToken("d")))));
}

console.log("\n★ 一台设备最多挂 3 个账号");
{
  const env = makeEnv();
  const token = fakeToken("e");
  const made = [];
  for (let i = 0; i < MAX_ACCOUNTS_PER_DEVICE; i++) made.push(await create(env, token));
  check("前 3 个都能建", made.every((r) => r.status === 200), made.map((r) => r.status).join());
  check("索引里正好 3 个", indexOf(env, token)?.length === 3);
  const before = apns.length;
  const fourth = await create(env, token);
  check("★ 第 4 个 → 400", fourth.status === 400, JSON.stringify(fourth.json));
  check("原因是约定的那句", fourth.json?.message === TOO_MANY_ACCOUNTS && TOO_MANY_ACCOUNTS === "这台设备登记的账号太多了，请先在别的账号里移除这台设备");
  check("超了上限就不再打 APNs", apns.length === before);

  // 第 4 个账号拿别的 token 建好，再把这台设备加进去：同样拦下
  const other = await create(env, fakeToken("f"));
  const oid = other.json.data.account_id;
  const add = await json(await handleAddDevice(req("POST", `/account/${oid}/devices`, {
    secret: other.json.data.secret, body: { device_token: token, environment: "sandbox", device_name: "同一台" },
  }), env, oid));
  check("★ 往第 4 个账号里加这台设备 → 400", add.status === 400 && add.json?.message === TOO_MANY_ACCOUNTS, JSON.stringify(add.json));

  // 删掉一个账号：索引跟着摘掉，名额空出来
  const first = made[0].json.data;
  const del = await json(await handleDeleteAccount(req("DELETE", `/account/${first.account_id}`, { secret: first.secret }), env, first.account_id));
  check("删账号 → 200", del.status === 200);
  check("★ 删账号时从索引里摘掉", !indexOf(env, token)?.includes(first.account_id), JSON.stringify(indexOf(env, token)));
  const add2 = await json(await handleAddDevice(req("POST", `/account/${oid}/devices`, {
    secret: other.json.data.secret, body: { device_token: token, environment: "sandbox", device_name: "同一台" },
  }), env, oid));
  check("空出名额后就能加", add2.status === 200, JSON.stringify(add2.json));
  check("索引又是 3 个，包括刚加的", indexOf(env, token)?.length === 3 && indexOf(env, token).includes(oid), JSON.stringify(indexOf(env, token)));

  // 在某个账号里移除这台设备：索引不改，但下次计数时核对出来、不算它
  const second = made[1].json.data;
  const rm = await json(await handleRemoveDevice(req("DELETE", `/account/${second.account_id}/devices/${token}`, { secret: second.secret }), env, second.account_id, token));
  check("移除设备 → 200", rm.status === 200, JSON.stringify(rm.json));
  const again = await create(env, token);
  check("★ 移除过的账号不再占名额", again.status === 200, JSON.stringify(again.json));
  check("顺手把它从索引里剔掉", !indexOf(env, token).includes(second.account_id) && indexOf(env, token).length === 3, JSON.stringify(indexOf(env, token)));

  // 索引里指向已经不存在的账号（比如别处直接删了 KV）：同样不算
  env.PIGEON_KV.store.set(`tok:${sha256hex(fakeToken("g"))}`, JSON.stringify(["ghost0000001", "ghost0000002", "ghost0000003"]));
  check("索引里的账号都不在了 → 照常建", (await create(env, fakeToken("g"))).status === 200);
  check("鬼账号被剔掉", indexOf(env, fakeToken("g")).length === 1);
}

console.log("\n★ 已经在账号里的设备重新登记（App 每次启动都会）");
{
  const env = makeEnv();
  const token = fakeToken("h");
  const a = (await create(env, token)).json.data;
  const again = () => handleAddDevice(req("POST", `/account/${a.account_id}/devices`, {
    secret: a.secret, body: { device_token: token, environment: "sandbox", device_name: "改了名字" },
  }), env, a.account_id).then(json);

  const before = apns.length;
  const r = await again();
  check("重新登记 → 200，名字更新", r.status === 200 && r.json.data.devices[0].name === "改了名字", JSON.stringify(r.json?.data?.devices));
  check("★ 不再发验证推送", apns.length === before);

  // 这一版之前登记的设备没有索引：重新登记时补上
  env.PIGEON_KV.store.delete(`tok:${sha256hex(token)}`);
  apnsReply = () => ({ status: 400, reason: "BadDeviceToken" });
  const legacy = await again();
  apnsReply = () => ({ status: 200 });
  check("旧设备重新登记不验也不拦", legacy.status === 200 && apns.length === before, JSON.stringify(legacy.json));
  check("★ 顺手补上索引", JSON.stringify(indexOf(env, token)) === JSON.stringify([a.account_id]), JSON.stringify(indexOf(env, token)));

  // 已经挂了 3 个的旧设备：老账号里的重新登记照样放行（它本来就在里面）
  env.PIGEON_KV.store.set(`tok:${sha256hex(token)}`, JSON.stringify([]));
  const others = [];
  for (let i = 0; i < 3; i++) others.push((await create(env, token)).json.data.account_id);
  env.PIGEON_KV.store.set(`tok:${sha256hex(token)}`, JSON.stringify(others));
  check("索引已满、老账号重新登记 → 200", (await again()).status === 200);

  const added = await json(await handleAddDevice(req("POST", `/account/${a.account_id}/devices`, {
    secret: a.secret, body: { device_token: fakeToken("i"), environment: "sandbox", device_name: "新手机" },
  }), env, a.account_id));
  check("往账号里加一台新设备 → 要验", added.status === 200 && apns.at(-1).url.endsWith(fakeToken("i")), apns.at(-1)?.url);
  apnsReply = () => ({ status: 410, reason: "Unregistered" });
  const dead = await json(await handleAddDevice(req("POST", `/account/${a.account_id}/devices`, {
    secret: a.secret, body: { device_token: fakeToken("j"), environment: "sandbox", device_name: "旧手机" },
  }), env, a.account_id));
  apnsReply = () => ({ status: 200 });
  check("★ 新设备的令牌已注销 → 400，账号里没加上", dead.status === 400 && dead.json?.message === INVALID_TOKEN, JSON.stringify(dead.json));
}

console.log("\n★ 登记时报的 supports：只留认得的，每次登记以这一次为准");
{
  const env = makeEnv();
  const token = fakeToken("s");
  const stored = (id) => JSON.parse(env.PIGEON_KV.store.get(`acct:${id}`)).devices.find((d) => d.token === token);
  const made = await json(await handleCreateAccount(req("POST", "/account", {
    body: { device_token: token, environment: "sandbox", device_name: "新版", supports: ["expiry", "telepathy", 3] },
  }), env));
  const a = made.json.data;
  check("★ 新版 App 建号：记下 expiry，不认得的丢掉", made.status === 200 && JSON.stringify(stored(a.account_id)?.supports) === '["expiry"]', JSON.stringify(stored(a.account_id)));
  const register = (body) => handleAddDevice(req("POST", `/account/${a.account_id}/devices`, {
    secret: a.secret, body: { device_token: token, environment: "sandbox", device_name: "新版", ...body },
  }), env, a.account_id).then(json);
  check("★ 装回旧版 App（再登记时不报）：摘掉，不再给它推到期撤回", (await register({})).status === 200 && stored(a.account_id)?.supports === undefined, JSON.stringify(stored(a.account_id)));
  await register({ supports: ["expiry"] });
  check("★ 之前登记过的设备换上新版：下次启动静默登记时补上", JSON.stringify(stored(a.account_id)?.supports) === '["expiry"]', JSON.stringify(stored(a.account_id)));
  await register({ supports: ["expiry", "httpmedia"] });
  check("★ 报了 httpmedia（http 的图片、链接铃声原样推，几张图）：记下", JSON.stringify(stored(a.account_id)?.supports) === '["expiry","httpmedia"]', JSON.stringify(stored(a.account_id)));
  await register({ supports: "expiry" });
  check("不是数组的当没报", stored(a.account_id)?.supports === undefined, JSON.stringify(stored(a.account_id)));
  const legacy = await create(env, fakeToken("t"));
  check("旧版 App 建号：没有这个字段", JSON.parse(env.PIGEON_KV.store.get(`acct:${legacy.json.data.account_id}`)).devices[0].supports === undefined);
}

console.log("\n★ 没有 APNs 私钥（本地开发）：整段跳过");
{
  const env = makeEnv({ APNS_KEY_P8: "" });
  const before = apns.length;
  const token = fakeToken("k");
  const made = [];
  for (let i = 0; i < MAX_ACCOUNTS_PER_DEVICE + 2; i++) made.push(await create(env, token));
  check("不发验证推送", apns.length === before);
  check("不计数：同一个 token 建 5 个都行", made.every((r) => r.status === 200));
  check("也不记索引", ![...env.PIGEON_KV.store.keys()].some((k) => k.startsWith("tok:")));
  const admission = await admitDevice(env, { token, env: "sandbox", name: "x", addedAt: 0 }, null);
  const keysBefore = env.PIGEON_KV.store.size;
  if (typeof admission === "object") await admission.commit("acct0001");
  check("回执照样能 commit，什么也不写", typeof admission === "object" && env.PIGEON_KV.store.size === keysBefore);
}

// ── 撤销更换、恢复旧地址（routes/keyrestore.ts、tokens.ts restoreRetiredKey）──────────

/** 走 Worker 的入口，和 App 一样的路径与凭据 */
async function keyEnv() {
  const env = makeEnv();
  const send = (method, path, opts = {}) => worker.fetch(req(method, path, opts), env, {}).then(json);
  const owner = async (seed) => {
    const made = (await send("POST", "/account", { body: { device_token: fakeToken(seed), environment: "sandbox", device_name: "x" } })).json.data;
    return { id: made.account_id, secret: made.secret, cid: made.channels[0].id, key: made.channels[0].key };
  };
  const base = (a, cid = a.cid) => `/account/${a.id}/channels/${cid}`;
  const keyOf = async (a, cid = a.cid) =>
    (await send("GET", `/account/${a.id}`, { secret: a.secret })).json.data.channels.find((c) => c.id === cid)?.key;
  const rotate = async (a, cid = a.cid) => (await send("POST", `${base(a, cid)}/key`, { secret: a.secret })).json.data.key;
  const restore = (a, body, cid = a.cid) => send("POST", `${base(a, cid)}/key-restore`, { secret: a.secret, body });
  const status = (a, cid = a.cid) => send("GET", `${base(a, cid)}/key-status`, { secret: a.secret });
  const record = (key) => JSON.parse(env.PIGEON_KV.store.get(`oldkey:${sha256hex(key)}`) ?? "null");
  const edit = (key, change) => env.PIGEON_KV.store.set(`oldkey:${sha256hex(key)}`, JSON.stringify(change(record(key))));
  return { env, send, owner, base, keyOf, rotate, restore, status, record, edit };
}

console.log("\n★ 老路径：…/key 后面多一段一律 404，不再被当成换地址");
{
  const t = await keyEnv();
  const A = await t.owner("a");
  for (const tail of ["restore", "status", "x/y"]) {
    const r = await t.send("POST", `${t.base(A)}/key/${tail}`, { secret: A.secret, body: { key: A.key } });
    check(`★ POST …/key/${tail} → 404`, r.status === 404, `${r.status} ${JSON.stringify(r.json)}`);
  }
  check("★ 地址没被换掉", (await t.keyOf(A)) === A.key);
  check("GET …/key 照旧 405", (await t.send("GET", `${t.base(A)}/key`, { secret: A.secret })).status === 405);
  check("GET …/key-restore → 405、POST …/key-status → 405", (await t.send("GET", `${t.base(A)}/key-restore`, { secret: A.secret })).status === 405 &&
    (await t.send("POST", `${t.base(A)}/key-status`, { secret: A.secret })).status === 405);
  check("…/key-restore/多一段 → 404", (await t.send("POST", `${t.base(A)}/key-restore/x`, { secret: A.secret, body: { key: A.key } })).status === 404);
  check("没带凭据 → 401", (await t.send("GET", `${t.base(A)}/key-status`)).status === 401);
}

console.log("\n★ 撤销更换：旧地址回来，刚换出的新地址停用");
{
  const t = await keyEnv();
  const A = await t.owner("b");
  const old = A.key;
  const fresh = await t.rotate(A);
  check("换了地址（前置）", fresh && fresh !== old);
  const before = (await t.status(A)).json.data;
  const row = before.retired[0];
  check("★ 状态里有刚换下的那个：摘要前 12 位、能恢复、30 天", before.retired.length === 1 && row.id === sha256hex(old).slice(0, 12) &&
    row.restorable === true && row.reason === "rotate" && row.until - row.at === 30 * 86400_000 && before.restore_days === 30, JSON.stringify(before));
  // 旧地址还有人在用：回 410，记下提醒时刻
  const gone = await t.send("GET", `/${old}?body=x`);
  check("旧地址回 410（前置）", gone.status === 410, JSON.stringify(gone.json));
  const noticed = (await t.status(A)).json.data.retired[0];
  check("★ 状态里有「最近一次提醒」", typeof noticed.noticed_at === "number" && noticed.restorable === true, JSON.stringify(noticed));
  check("记下提醒时整条写回，缘由和群组标记还在", t.record(old).reason === "rotate" && t.record(old).group === false, JSON.stringify(t.record(old)));

  const undo = await t.restore(A, { key: old });
  check("★ 撤销 → 200，回来的是旧地址", undo.status === 200 && undo.json.data.key === old && undo.json.data.restored === true && undo.json.data.effective_within === 60, JSON.stringify(undo.json));
  check("★ 通道现在的地址就是旧地址", (await t.keyOf(A)) === old);
  const pushOld = await t.send("GET", `/${old}?body=回来了`);
  check("★ 旧地址又能推", pushOld.status === 200, JSON.stringify(pushOld.json));
  const pushNew = await t.send("GET", `/${fresh}?body=x`);
  check("★ 刚换出的新地址停用：回 410「地址已停用」", pushNew.status === 410 && /地址已停用/.test(pushNew.json?.message ?? ""), JSON.stringify(pushNew.json));
  check("恢复的那条墓碑删掉了", t.record(old) === null);
  const after = (await t.status(A)).json.data.retired;
  check("★ 状态里换成了刚才的新地址（缘由 restore，30 天里也还能再恢复）", after.length === 1 && after[0].id === sha256hex(fresh).slice(0, 12) && after[0].reason === "restore" && after[0].restorable === true, JSON.stringify(after));
  check("新地址的墓碑记在清单里", JSON.parse(t.env.PIGEON_KV.store.get(`stok:ch:${A.cid}`)).retired.some((r) => r.hash === sha256hex(fresh)));

  const again = await t.restore(A, { key: old });
  check("★ 再交一次现在的地址（回应丢了重试）→ 200，什么都不变", again.status === 200 && again.json.data.restored === false && (await t.keyOf(A)) === old, JSON.stringify(again.json));
}

console.log("\n★ 在别的设备上粘贴旧地址恢复：认整条地址里的 key");
{
  const t = await keyEnv();
  const A = await t.owner("c");
  const old = A.key;
  await t.rotate(A);
  const pasted = await t.restore(A, { key: `https://nfo.im/${old}/服务器/挂了?sound=alarm` });
  check("★ 粘贴整条推送地址 → 恢复", pasted.status === 200 && pasted.json.data.key === old && (await t.keyOf(A)) === old, JSON.stringify(pasted.json));
  await t.rotate(A);
  const hook = await t.restore(A, { keys: ["https://nfo.im/hook/" + old + "/github"] });
  check("/hook/{key}/… 的地址、keys 数组也认", hook.status === 200 && (await t.keyOf(A)) === old, JSON.stringify(hook.json));
  await t.rotate(A);
  const robot = await t.restore(A, { key: `https://nfo.im/robot/send?access_token=${old}` });
  check("群机器人格式 ?access_token= 也认", robot.status === 200 && (await t.keyOf(A)) === old, JSON.stringify(robot.json));
  const bad = await t.restore(A, { key: "不是地址" });
  check("认不出地址 → 400 bad_address", bad.status === 400 && bad.json.data?.reason === "bad_address", JSON.stringify(bad.json));

  // 路径式地址只取第一段：英文的标题、正文不当成候选。旧地址放在标题的位置上也不该被拿去恢复
  const current = await t.rotate(A);
  const titled = await t.restore(A, { key: `https://nfo.im/abcdefghijklmnopqrstuv/${old}/disk-usage-95pct` });
  check("★ 路径式地址：标题、正文那几段不当成 key（旧地址写在标题位置也不认）", titled.status === 400 && (await t.keyOf(A)) === current, JSON.stringify(titled.json));
  const mirror = await t.restore(A, { key: `https://nfo.im/open-apis/bot/v2/hook/${old}` });
  check("key 在最后一段的群机器人格式也认", mirror.status === 200 && (await t.keyOf(A)) === old, JSON.stringify(mirror.json));
}

console.log("\n★ 别的通道的、编的、超过 30 天的：一律不认，地址不动");
{
  const t = await keyEnv();
  const A = await t.owner("d");
  const B = await t.owner("e");
  const bOld = B.key;
  await t.rotate(B);
  const aNow = A.key;
  const other = await t.restore(A, { key: bOld });
  check("★ 别人通道换下的地址 → 400 not_restorable（不说是别人的）", other.status === 400 && other.json.data?.reason === "not_restorable", JSON.stringify(other.json));
  check("★ A 的地址没动", (await t.keyOf(A)) === aNow);
  const madeUp = await t.restore(A, { key: "abcdefghijklmnopqrstuv" });
  check("★ 编的 → 400，和别人的一样的回答", madeUp.status === 400 && madeUp.json.message === other.json.message, JSON.stringify(madeUp.json));

  await t.rotate(A);
  const day = 86400_000;
  t.edit(aNow, (r) => ({ ...r, at: Date.now() - 31 * day, until: Date.now() - day }));
  const stale = await t.restore(A, { key: aNow });
  check("★ 超过 30 天（墓碑还没被存储清掉）→ 400", stale.status === 400 && stale.json.data?.reason === "not_restorable", JSON.stringify(stale.json));
  t.edit(aNow, (r) => ({ ...r, at: Date.now() - 31 * day, until: Date.now() + day }));
  check("换下的时刻超过 30 天、到期时刻写坏了的也不认", (await t.restore(A, { key: aNow })).status === 400);
  check("超过 30 天的不列进状态", (await t.status(A)).json.data.retired.every((r) => r.id !== sha256hex(aNow).slice(0, 12)));
}

console.log("\n★ 群组：升级之前换下的地址不能再恢复");
{
  const t = await keyEnv();
  const A = await t.owner("f");
  const personal = A.key;
  await t.rotate(A);
  const upgrade = await t.send("PATCH", t.base(A), { secret: A.secret, body: { group: true } });
  check("设为群组（前置）", upgrade.status === 200, JSON.stringify(upgrade.json));
  check("★ 升级时把之前换下的封死", t.record(personal)?.sealed === true, JSON.stringify(t.record(personal)));
  check("通道记下升级时刻", typeof JSON.parse(t.env.PIGEON_KV.store.get(`chan:${A.cid}`)).groupAt === "number");
  const refused = await t.restore(A, { key: personal });
  check("★ 恢复升级前换下的 → 403 group_upgrade", refused.status === 403 && refused.json.data?.reason === "group_upgrade", JSON.stringify(refused.json));
  check("状态里标着不能恢复", (await t.status(A)).json.data.retired.find((r) => r.id === sha256hex(personal).slice(0, 12))?.restorable === false);
  check("封死的照样回 410「地址已停用」", (await t.send("GET", `/${personal}?body=x`)).status === 410);

  // 封死没写成（清单只记 20 个）：靠通道上的升级时刻兜底
  t.edit(personal, (r) => { const { sealed: _s, ...rest } = r; return rest; });
  check("★ 没封到的、早于升级时刻的 → 照样 403", (await t.restore(A, { key: personal })).status === 403);

  // 升级之后、作为群换下的：可以恢复
  const groupKey = await t.keyOf(A);
  await t.rotate(A);
  check("换下时就是群 → 记 group: true", t.record(groupKey)?.group === true, JSON.stringify(t.record(groupKey)));
  const ok = await t.restore(A, { key: groupKey });
  check("★ 升级之后换下的 → 能恢复", ok.status === 200 && (await t.keyOf(A)) === groupKey, JSON.stringify(ok.json));
}

console.log("\n★ 群组：第一个人加入（国际服务的个人通道邀请了人也算群）同样封死之前的地址");
{
  const t = await keyEnv();
  const A = await t.owner("g");
  const M = await t.owner("h");
  const personal = A.key;
  await t.rotate(A);
  const code = (await t.send("POST", `${t.base(A)}/invites`, { secret: A.secret })).json.data.code;
  const joined = await t.send("POST", `/account/${M.id}/invites/${code}`, { secret: M.secret });
  check("成员加入（前置）", joined.status === 200, JSON.stringify(joined.json));
  check("★ 加入时封死", t.record(personal)?.sealed === true, JSON.stringify(t.record(personal)));
  check("★ 恢复 → 403", (await t.restore(A, { key: personal })).status === 403);
  check("成员看不到状态、也不能恢复（只有创建者）", (await t.send("GET", `/account/${M.id}/channels/${A.cid}/key-status`, { secret: M.secret })).status === 403 &&
    (await t.send("POST", `/account/${M.id}/channels/${A.cid}/key-restore`, { secret: M.secret, body: { key: personal } })).status === 403);
}

console.log("\n★ 上线之前留下、没记缘由的旧记录：通道是群组就不认，不是群组照常恢复");
{
  const t = await keyEnv();
  const A = await t.owner("i");
  const legacy = A.key;
  await t.rotate(A);
  const strip = (r) => { const { reason: _r, group: _g, sealed: _s, ...rest } = r; return rest; };
  t.edit(legacy, strip);
  const personal = await t.restore(A, { key: legacy });
  check("★ 个人通道 → 能恢复", personal.status === 200 && (await t.keyOf(A)) === legacy, JSON.stringify(personal.json));

  // 上线之前就已经是群的（没有升级时刻、没封过）：旧记录一律不认
  const G = await t.owner("j");
  const made = (await t.send("POST", `/account/${G.id}/channels`, { secret: G.secret, body: { name: "值班群", group: true } })).json.data.channel;
  const gKey = made.key ?? (await t.keyOf(G, made.id));
  await t.rotate(G, made.id);
  t.edit(gKey, strip);
  const group = await t.restore(G, { key: gKey }, made.id);
  check("★ 群组 → 403 group_upgrade", group.status === 403 && group.json.data?.reason === "group_upgrade", JSON.stringify(group.json));
  // 同一个群、新记录（换下时就是群）可以
  const now = await t.keyOf(G, made.id);
  await t.rotate(G, made.id);
  check("同一个群里换下、带缘由的新记录 → 能恢复", (await t.restore(G, { key: now }, made.id)).status === 200);
}

console.log("\n★ 恢复按账号限次数：每小时 10 次，成不成都算");
{
  const t = await keyEnv();
  const A = await t.owner("k");
  const tries = [];
  for (let i = 0; i < 10; i++) tries.push((await t.restore(A, { key: `abcdefghijklmnopqrst${String(i).padStart(2, "0")}` })).status);
  check("前 10 次照常回答（400）", tries.every((s) => s === 400), tries.join(","));
  const over = await t.send("POST", `${t.base(A)}/key-restore`, { secret: A.secret, body: { key: A.key } });
  check("★ 第 11 次 → 429，带 Retry-After", over.status === 429 && Number(over.headers.get("retry-after")) > 0, `${over.status} ${JSON.stringify(over.json)}`);
  const B = await t.owner("l");
  check("别的账号不受影响", (await t.restore(B, { key: B.key })).status === 200);
}

// ── 旧地址再用 7 天（tokens.ts「旧地址再用 7 天」、db.ts rotateKey / resolveChannel）──────────

const DAY = 86400_000;
/** 把钟往后拨一段再做事：宽限、提醒、30 天都按 Date.now() 算 */
async function later(ms, work) {
  const real = Date.now;
  Date.now = () => real() + ms;
  try {
    return await work();
  } finally {
    Date.now = real;
  }
}
/** 从 from 起截下的 APNs 请求里，给创建者的「旧地址还在用」提醒 */
const graceNotices = (from) => apns.slice(from).filter((r) => r.payload?.aps?.alert?.title === "旧地址还在用");
const chanOf = (t, a) => JSON.parse(t.env.PIGEON_KV.store.get(`chan:${a.cid}`));

console.log("\n★ 旧地址再用 7 天：这几天照常推，每天提醒一次，到期自动停用");
{
  const t = await keyEnv();
  const A = await t.owner("m");
  const old = A.key;
  check("key-status 说服务端支持几天（grace_days: 7）", (await t.status(A)).json.data.grace_days === 7);
  const rotated = await t.send("POST", `${t.base(A)}/key`, { secret: A.secret, body: { grace_days: 7 } });
  const fresh = rotated.json?.data?.key;
  const until = rotated.json?.data?.grace_until;
  check("★ 换地址 → 200，回 grace_until（7 天后）", rotated.status === 200 && fresh && fresh !== old &&
    Math.abs(until - (Date.now() + 7 * DAY)) < 60_000 && rotated.json.data.grace_refused === undefined, JSON.stringify(rotated.json));
  check("通道上记着旧地址和停用时刻，不给 App", chanOf(t, A).keyGrace?.key === old && chanOf(t, A).keyGrace.until === until &&
    (await t.send("GET", `/account/${A.id}`, { secret: A.secret })).json.data.channels.every((c) => !("keyGrace" in c) && !("key_grace" in c)));
  const pointerTtl = t.env.PIGEON_KV.ttl.get(`ch:${old}`);
  check("旧指针留着、带上过期时间（7 天加 1 小时）", t.env.PIGEON_KV.store.has(`ch:${old}`) && pointerTtl > 7 * 86400 && pointerTtl <= 7 * 86400 + 3600 + 5, String(pointerTtl));
  const tomb = t.record(old);
  check("★ 墓碑换下时就立好：停用时刻、30 天从停用算", tomb?.graceUntil === until && tomb.until === until + 30 * DAY && tomb.reason === "rotate" && tomb.group === false, JSON.stringify(tomb));

  const before = apns.length;
  const viaOld = await t.send("GET", `/${old}?body=${encodeURIComponent("旧地址还能推")}`, { headers: { "user-agent": "curl/8.4.0" } });
  check("★ 旧地址照常推 → 200、送到了", viaOld.status === 200 && viaOld.json.data.delivered >= 1, JSON.stringify(viaOld.json));
  check("回应里提示：换下来的旧推送地址，7 天后停用", (viaOld.json.data.warnings ?? []).some((w) => w.includes("换下来的旧推送地址，7 天后停用")), JSON.stringify(viaOld.json.data.warnings));
  const first = graceNotices(before);
  const firstText = first[0]?.payload?.aps?.alert?.body ?? "";
  check("★ 创建者收到一条「旧地址还在用」：7 天后停用、写明入口和程序", first.length === 1 && firstText.includes("7 天后停用") && firstText.includes("/{key} · curl/8.4.0"), firstText);
  check("提醒是静默的", first[0]?.headers?.["apns-priority"] === "5" || first[0]?.payload?.aps?.["interruption-level"] === "passive", JSON.stringify(first[0]?.payload?.aps));
  const firstAlert = first[0]?.payload?.aps?.alert ?? {};
  check("★ 提醒带本地化的键（英文、繁体、日文界面按自己的语言显示）：天数和来源是参数，正文就是键填上参数",
    firstAlert["title-loc-key"] === "旧地址还在用" && firstAlert["loc-key"]?.includes("换下的旧地址还在推送，%@ 天后停用") &&
    // 来源写成入口的路径和程序名，各种语言都一样（不放「路径式推送」这种要翻译的字）
    JSON.stringify(firstAlert["loc-args"]) === JSON.stringify([chanOf(t, A).name, "7", "/{key} · curl/8.4.0"]) &&
    firstAlert.body === firstAlert["loc-key"].replace(/%@/g, (() => { let i = 0; return () => firstAlert["loc-args"][i++]; })()), JSON.stringify(firstAlert));
  check("★ 键在 server-loc-keys.json 上、填好参数和标题正文一字不差（serverloc.mjs）", locProblems(first[0]?.payload).length === 0, locProblems(first[0]?.payload).join(" | "));
  const batch = await t.send("POST", "/push", { body: { device_key: old, body: "批量接口也行" } });
  check("批量接口 /push 用旧地址也照常推、带同样的提示", batch.status === 200 && JSON.stringify(batch.json).includes("换下来的旧推送地址"), JSON.stringify(batch.json));
  const hook = await t.send("POST", `/hook/${old}/json`, { body: { title: "hook", text: "x" } });
  check("★ /hook 用旧地址也照常推，回应 warnings 里同样提示", hook.status === 200 && (hook.json.data.warnings ?? []).some((w) => w.includes("换下来的旧推送地址，7 天后停用")), JSON.stringify(hook.json));
  const robot = await t.send("POST", `/robot/send?access_token=${old}`, { body: { msgtype: "text", text: { content: "机器人格式" } } });
  check("★ 群机器人格式用旧地址也照常推，回应 warnings 里同样提示", robot.status === 200 && robot.json?.errcode === 0 && (robot.json.warnings ?? []).some((w) => w.includes("换下来的旧推送地址")), JSON.stringify(robot.json));
  check("★ 一天只提醒一次：又推了三条，提醒还是一条", graceNotices(before).length === 1);
  const viaNew = await t.send("GET", `/${fresh}?body=x`);
  check("新地址照常推，没有旧地址的提示", viaNew.status === 200 && !(viaNew.json.data.warnings ?? []).some((w) => w.includes("旧推送地址")), JSON.stringify(viaNew.json));
  const row = (await t.status(A)).json.data.retired[0];
  check("★ 状态里那一项带 grace_until、能恢复、记着最近一次提醒", row?.id === sha256hex(old).slice(0, 12) && row.grace_until === until && row.restorable === true &&
    typeof row.noticed_at === "number", JSON.stringify(row));

  // 第二天
  const nextDay = await later(25 * 3600_000, () => t.send("GET", `/${old}?body=x`));
  const second = graceNotices(before);
  check("★ 第二天再用旧地址：照常推，又提醒一次（6 天后停用）", nextDay.status === 200 && second.length === 2 &&
    (second[1]?.payload?.aps?.alert?.body ?? "").includes("6 天后停用"), second.map((n) => n.payload?.aps?.alert?.body).join(" | "));
  const lastDay = await later(7 * DAY - 3600_000, () => t.send("GET", `/${old}?body=x`));
  const lastAlert = graceNotices(before)[2]?.payload?.aps?.alert ?? {};
  check("最后一天：提醒说一天之内停用（另一个键，参数只有通道名和来源）", lastDay.status === 200 && (lastAlert.body ?? "").includes("一天之内停用") &&
    lastAlert["loc-key"]?.includes("换下的旧地址还在推送，一天之内停用") && lastAlert["loc-args"]?.length === 2, JSON.stringify(lastAlert));
  check("最后一天的提醒：键对得上（serverloc.mjs）", locProblems(graceNotices(before)[2]?.payload).length === 0, locProblems(graceNotices(before)[2]?.payload).join(" | "));

  // 到期
  const beforeStop = apns.length;
  const retiredNotices = (from) => apns.slice(from).filter((r) => r.payload?.aps?.alert?.title === "旧地址还有人在用");
  const stopped = await later(7 * DAY + 60_000, () => t.send("GET", `/${old}?body=x`));
  check("★ 到期自动停用：旧地址回 410「地址已停用」", stopped.status === 410 && /地址已停用/.test(stopped.json?.message ?? ""), JSON.stringify(stopped.json));
  // 一小时前刚在宽限里提醒过：停用之后第一条被拒的照样马上提醒，不等到第二天（两种提醒分开记）
  const rejectedNotice = retiredNotices(beforeStop);
  const rejectedAlert = rejectedNotice[0]?.payload?.aps?.alert ?? {};
  check("★ 停用后第一条被拒的推送：马上提醒「旧地址还有人在用…已拒收」，不因当天宽限里提醒过就不说", rejectedNotice.length === 1 &&
    (rejectedAlert.body ?? "").includes("已拒收") && rejectedAlert["title-loc-key"] === "旧地址还有人在用" && rejectedAlert["loc-args"]?.length === 2,
    JSON.stringify(apns.slice(beforeStop).map((r) => r.payload?.aps?.alert)));
  check("「已拒收」的提醒：键对得上（serverloc.mjs）", locProblems(rejectedNotice[0]?.payload).length === 0, locProblems(rejectedNotice[0]?.payload).join(" | "));
  check("墓碑上两种提醒的时刻分开记", typeof t.record(old)?.graceNoticedAt === "number" && t.record(old).noticedAt > t.record(old).graceNoticedAt, JSON.stringify(t.record(old)));
  await later(7 * DAY + 120_000, () => t.send("GET", `/${old}?body=x`));
  check("停用之后照样一天最多一次", retiredNotices(beforeStop).length === 1);
  const after = await later(8 * DAY, () => t.status(A));
  const afterRow = after.json.data.retired[0];
  check("到期之后：状态里不再有 grace_until，照样能恢复", afterRow && afterRow.grace_until === undefined && afterRow.restorable === true, JSON.stringify(afterRow));
  const renamed = await later(8 * DAY, () => t.send("PATCH", t.base(A), { secret: A.secret, body: { name: "改个名" } }));
  check("到期之后下一次改动通道：通道上的旧地址删掉", renamed.status === 200 && chanOf(t, A).keyGrace === undefined, JSON.stringify(chanOf(t, A).keyGrace));
  // 30 天从停用那天算：换下 35 天（停用 28 天）还能恢复，停用 31 天就不行
  const tooLate = await later(38 * DAY + 60_000, () => t.restore(A, { key: old }));
  check("停用超过 30 天 → 不能恢复", tooLate.status === 400, JSON.stringify(tooLate.json));
  const restored = await later(35 * DAY, () => t.restore(A, { key: old }));
  check("★ 换下 35 天、停用 28 天 → 还能恢复（30 天从停用那天算）", restored.status === 200 && (await t.keyOf(A)) === old, JSON.stringify(restored.json));
}

console.log("\n★ 地址泄露了、老 App、群组：一律立即停用");
{
  const t = await keyEnv();
  const A = await t.owner("n");
  const leaked = await t.send("POST", `${t.base(A)}/key`, { secret: A.secret, body: { grace_days: 7, leaked: true } });
  check("★ 带 leaked: true → 立即停用，回 grace_refused: leaked，没有 grace_until", leaked.status === 200 && leaked.json.data.grace_refused === "leaked" &&
    leaked.json.data.grace_until === undefined, JSON.stringify(leaked.json));
  check("★ 泄露的旧地址马上回 410，指针删了，通道上没记", (await t.send("GET", `/${A.key}?body=x`)).status === 410 && !t.env.PIGEON_KV.store.has(`ch:${A.key}`) && !chanOf(t, A).keyGrace);
  check("墓碑没有宽限：30 天从现在算", t.record(A.key)?.graceUntil === undefined && t.record(A.key).until - t.record(A.key).at === 30 * DAY);

  const B = await t.owner("o");
  const plain = await t.send("POST", `${t.base(B)}/key`, { secret: B.secret });
  check("★ 老 App 什么都不带 → 照旧立即停用，回应只有 key", plain.status === 200 && Object.keys(plain.json.data).join() === "key" &&
    (await t.send("GET", `/${B.key}?body=x`)).status === 410, JSON.stringify(plain.json));
  const zero = await t.send("POST", `${t.base(B)}/key`, { secret: B.secret, body: { grace_days: 0 } });
  check("grace_days: 0 → 立即停用", zero.status === 200 && zero.json.data.grace_until === undefined && zero.json.data.grace_refused === undefined);
  const capped = await t.send("POST", `${t.base(B)}/key`, { secret: B.secret, body: { grace_days: 30 } });
  check("grace_days 给多了按 7 天", capped.status === 200 && Math.abs(capped.json.data.grace_until - (Date.now() + 7 * DAY)) < 60_000, JSON.stringify(capped.json));

  const G = await t.owner("p");
  const made = (await t.send("POST", `/account/${G.id}/channels`, { secret: G.secret, body: { name: "值班群", group: true } })).json.data.channel;
  const gKey = made.key ?? (await t.keyOf(G, made.id));
  const group = await t.send("POST", `${t.base(G, made.id)}/key`, { secret: G.secret, body: { grace_days: 7 } });
  check("★ 群组 → 不给宽限，回 grace_refused: group，旧地址立即停用", group.status === 200 && group.json.data.grace_refused === "group" &&
    group.json.data.grace_until === undefined && (await t.send("GET", `/${gKey}?body=x`)).status === 410, JSON.stringify(group.json));
}

console.log("\n★ 删掉的发送令牌还有人在用：提醒创建者，键对得上");
{
  const t = await keyEnv();
  const A = await t.owner("tk");
  const tokens = `${t.base(A)}/tokens`;
  const notices = (from) => apns.slice(from).filter((r) => r.payload?.aps?.alert?.title === "删掉的发送令牌还有人在用");
  const named = (await t.send("POST", tokens, { secret: A.secret, body: { name: "NAS" } })).json?.data;
  check("（前置）建了令牌 NAS", typeof named?.value === "string" && typeof named?.token?.id === "string", JSON.stringify(named));
  await t.send("DELETE", `${tokens}/${named.token.id}`, { secret: A.secret });
  const before = apns.length;
  const gone = await t.send("GET", `/${named.value}?body=x`, { headers: { "user-agent": "curl/8.4.0" } });
  const alert = notices(before)[0]?.payload?.aps?.alert ?? {};
  check("★ 删掉的令牌 → 410，创建者收到提醒：令牌名字当参数", gone.status === 410 && notices(before).length === 1 &&
    alert["title-loc-key"] === "删掉的发送令牌还有人在用" && alert["loc-args"]?.[1] === "NAS" && locProblems(notices(before)[0].payload).length === 0,
    JSON.stringify([gone.status, alert, locProblems(notices(before)[0]?.payload)]));

  // 删的时候已经读不到令牌的记录（名字没了）：换一个不带名字的键，不拿要翻译的「未命名」当参数
  const lost = (await t.send("POST", tokens, { secret: A.secret, body: { name: "旧脚本" } })).json?.data;
  const entry = JSON.parse(t.env.PIGEON_KV.store.get(`stok:ch:${A.cid}`) ?? "{}").tokens?.find((x) => x.id === lost?.token?.id);
  check("（前置）令牌的记录在 stok:{摘要}", entry && t.env.PIGEON_KV.store.has(`stok:${entry.hash}`));
  if (entry) t.env.PIGEON_KV.store.delete(`stok:${entry.hash}`);
  await t.send("DELETE", `${tokens}/${lost?.token?.id}`, { secret: A.secret });
  const beforeLost = apns.length;
  const goneLost = await t.send("GET", `/${lost?.value}?body=x`);
  const lostAlert = notices(beforeLost)[0]?.payload?.aps?.alert ?? {};
  check("★ 没名字的：键里不带令牌名，参数只有通道名和来源，正文里没有「未命名」", goneLost.status === 410 &&
    lostAlert["loc-key"]?.startsWith("「%@」删掉的一个发送令牌又收到了推送") && lostAlert["loc-args"]?.length === 2 && !(lostAlert.body ?? "").includes("未命名") &&
    locProblems(notices(beforeLost)[0]?.payload).length === 0, JSON.stringify([goneLost.status, lostAlert, locProblems(notices(beforeLost)[0]?.payload)]));
}

console.log("\n★ 宽限里变成群组：旧地址当场停用、封死");
{
  const t = await keyEnv();
  const A = await t.owner("q");
  const old = A.key;
  await t.send("POST", `${t.base(A)}/key`, { secret: A.secret, body: { grace_days: 7 } });
  check("宽限里旧地址能推（前置）", (await t.send("GET", `/${old}?body=x`)).status === 200);
  const upgrade = await t.send("PATCH", t.base(A), { secret: A.secret, body: { group: true } });
  check("设为群组（前置）", upgrade.status === 200, JSON.stringify(upgrade.json));
  check("★ 旧地址当场停用：回 410", (await t.send("GET", `/${old}?body=x`)).status === 410);
  const tomb = t.record(old);
  check("★ 墓碑封死、停用时刻改成升级那一刻", tomb?.sealed === true && Math.abs(tomb.graceUntil - Date.now()) < 60_000 && Math.abs(tomb.until - (Date.now() + 30 * DAY)) < 60_000, JSON.stringify(tomb));
  check("通道上不再记旧地址，旧指针删了", !chanOf(t, A).keyGrace && !t.env.PIGEON_KV.store.has(`ch:${old}`));
  check("恢复 → 403 group_upgrade", (await t.restore(A, { key: old })).status === 403);
  // 指针没删掉、通道上的宽限没写掉（换了别的样子变成群）：推送时群组一概不认
  t.env.PIGEON_KV.store.set(`ch:${old}`, JSON.stringify({ id: A.cid }));
  const record = chanOf(t, A);
  t.env.PIGEON_KV.store.set(`chan:${A.cid}`, JSON.stringify({ ...record, keyGrace: { key: old, until: Date.now() + DAY } }));
  check("★ 兜底：通道是群组时，记着的宽限也不认", (await t.send("GET", `/${old}?body=x`)).status === 410);

  const C = await t.owner("r");
  const M = await t.owner("s");
  const cOld = C.key;
  await t.send("POST", `${t.base(C)}/key`, { secret: C.secret, body: { grace_days: 7 } });
  const code = (await t.send("POST", `${t.base(C)}/invites`, { secret: C.secret })).json.data.code;
  const joined = await t.send("POST", `/account/${M.id}/invites/${code}`, { secret: M.secret });
  check("第一个人加入（前置）", joined.status === 200, JSON.stringify(joined.json));
  check("★ 第一个人加入：宽限里的旧地址同样当场停用、封死", (await t.send("GET", `/${cOld}?body=x`)).status === 410 && t.record(cOld)?.sealed === true);
}

console.log("\n★ 宽限和撤销、再换一次、现在停用");
{
  const t = await keyEnv();
  const A = await t.owner("t");
  const rotateKeeping = async () => (await t.send("POST", `${t.base(A)}/key`, { secret: A.secret, body: { grace_days: 7 } })).json.data.key;
  const k0 = A.key;
  const k1 = await rotateKeeping();
  const undo = await t.restore(A, { key: k0 });
  check("★ 宽限里撤销更换 → 旧地址回来", undo.status === 200 && (await t.keyOf(A)) === k0, JSON.stringify(undo.json));
  check("撤销之后：通道上不再记宽限，回来的地址推送不带提示", !chanOf(t, A).keyGrace &&
    !((await t.send("GET", `/${k0}?body=x`)).json.data.warnings ?? []).some((w) => w.includes("旧推送地址")));
  check("刚换出的新地址停用 → 410", (await t.send("GET", `/${k1}?body=x`)).status === 410);

  const k2 = await rotateKeeping(); // k0 进宽限
  const k3 = await rotateKeeping(); // 再换一次：k0 当场停用，k2 进宽限
  check("★ 宽限里再换一次：上一个旧地址当场停用", (await t.send("GET", `/${k0}?body=x`)).status === 410);
  const k0tomb = t.record(k0);
  check("它的墓碑改成从现在停用、30 天从现在算，指针删了", Math.abs(k0tomb?.graceUntil - Date.now()) < 60_000 &&
    Math.abs(k0tomb.until - (Date.now() + 30 * DAY)) < 60_000 && !t.env.PIGEON_KV.store.has(`ch:${k0}`), JSON.stringify(k0tomb));
  check("刚换下的那个照常推（宽限只给最近的一个）", (await t.send("GET", `/${k2}?body=x`)).status === 200 && (await t.send("GET", `/${k3}?body=x`)).status === 200);
  const statusRows = (await t.status(A)).json.data.retired;
  check("状态里只有最近换下的那一个带 grace_until", statusRows.filter((r) => r.grace_until).length === 1 &&
    statusRows.find((r) => r.grace_until)?.id === sha256hex(k2).slice(0, 12), JSON.stringify(statusRows));

  check("前置：刚才用 k2 推的那条让创建者收到了宽限里的提醒", typeof t.record(k2)?.graceNoticedAt === "number", JSON.stringify(t.record(k2)));
  const ended = await t.send("DELETE", `${t.base(A)}/key-grace`, { secret: A.secret });
  check("★ 现在停用旧地址 → ended: true", ended.status === 200 && ended.json.data.ended === true && Math.abs(ended.json.data.retired_until - (Date.now() + 30 * DAY)) < 60_000, JSON.stringify(ended.json));
  const beforeRejected = apns.length;
  check("★ 旧地址马上回 410，指针删了，通道上不再记", (await t.send("GET", `/${k2}?body=x`)).status === 410 && !t.env.PIGEON_KV.store.has(`ch:${k2}`) && !chanOf(t, A).keyGrace);
  check("★ 提前停用之后第一条被拒的推送也马上提醒创建者（宽限里提醒过也不耽误）",
    apns.slice(beforeRejected).filter((r) => r.payload?.aps?.alert?.title === "旧地址还有人在用").length === 1,
    JSON.stringify(apns.slice(beforeRejected).map((r) => r.payload?.aps?.alert?.title)));
  check("停用之后照样能恢复", (await t.status(A)).json.data.retired.find((r) => r.id === sha256hex(k2).slice(0, 12))?.restorable === true);
  const again = await t.send("DELETE", `${t.base(A)}/key-grace`, { secret: A.secret });
  check("没有在宽限里的 → ended: false", again.status === 200 && again.json.data.ended === false, JSON.stringify(again.json));
  check("GET …/key-grace → 405、…/key-grace/x → 404、没带凭据 → 401",
    (await t.send("GET", `${t.base(A)}/key-grace`, { secret: A.secret })).status === 405 &&
    (await t.send("DELETE", `${t.base(A)}/key-grace/x`, { secret: A.secret })).status === 404 &&
    (await t.send("DELETE", `${t.base(A)}/key-grace`)).status === 401);

  // 宽限里恢复别的旧地址：还在宽限里的那个随之停用
  const k4 = await rotateKeeping(); // k3 进宽限
  const back = await t.restore(A, { key: k2 });
  check("★ 宽限里恢复别的旧地址 → 成功，宽限里的那个当场停用", back.status === 200 && (await t.keyOf(A)) === k2 &&
    (await t.send("GET", `/${k3}?body=x`)).status === 410 && (await t.send("GET", `/${k4}?body=x`)).status === 410 && !chanOf(t, A).keyGrace, JSON.stringify(back.json));

  // 删通道：宽限里的旧指针一起删
  const extra = (await t.send("POST", `/account/${A.id}/channels`, { secret: A.secret, body: { name: "第二个" } })).json.data.channel;
  const extraKey = extra.key ?? (await t.keyOf(A, extra.id));
  await t.send("POST", `${t.base(A, extra.id)}/key`, { secret: A.secret, body: { grace_days: 7 } });
  check("前置：第二个通道的旧地址在宽限里", t.env.PIGEON_KV.store.has(`ch:${extraKey}`));
  const removed = await t.send("DELETE", t.base(A, extra.id), { secret: A.secret });
  check("★ 删通道：宽限里的旧地址指针一起删，推不进来", removed.status === 200 && !t.env.PIGEON_KV.store.has(`ch:${extraKey}`) &&
    (await t.send("GET", `/${extraKey}?body=x`)).status === 404, JSON.stringify(removed.json));
}

console.log(failures === 0 ? "\n全部通过\n" : `\n${failures} 项失败\n`);
process.exit(failures === 0 ? 0 : 1);
