/**
 * 换端到端加密密钥（密钥泄露之后）的服务端部分：版本号、给在册成员的包裹、并发保护、作废邀请。
 *
 * 服务端碰不到任何密钥：它只把版本号加一、替群主保管「新密钥用旧密钥包好」的那串密文，
 * 并且只在通道视图里发给在册成员。直接调接口处理函数，KV 放内存里（同 groups.test.mjs）。
 * 最后核对一组跨语言向量：版本 1 的派生和换密钥之前一模一样，版本 2 起换 info —— iOS 的测试核对同一组数。
 */
import { generateKeyPairSync, hkdfSync } from "node:crypto";
import {
  handleAddChannel,
  handleCreateAccount,
  handleCreateInvite,
  handleGetAccount,
  handleJoinInvite,
  handleRemoveMember,
  handleRotateE2eKey,
  MAX_E2E_STEPS,
} from "../.test-build/s3/routes/account.mjs";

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

// 有人入群时服务端会推一条给群主：APNs 请求截下来，不出网
globalThis.fetch = async () => new Response("", { status: 200 });

function makeEnv() {
  return {
    PIGEON_KV: memoryKV(),
    APNS_KEY_P8: privateKey,
    APNS_KEY_ID: "ABC1234DEF",
    APNS_TEAM_ID: "TEAM567890",
    APNS_TOPIC: "im.nfo.pigeon",
  };
}

function req(method, path, { body, secret } = {}) {
  const headers = {};
  if (body) headers["content-type"] = "application/json";
  if (secret) headers.authorization = `Bearer ${secret}`;
  return new Request(`https://nfo.im${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
}

async function json(res) {
  return { status: res.status, json: await res.json() };
}

const fakeToken = (seed) => seed.repeat(64).slice(0, 64);

async function newAccount(env, seed) {
  const r = await json(await handleCreateAccount(req("POST", "/account", {
    body: { device_token: fakeToken(seed), environment: "sandbox", device_name: `${seed} 的手机` },
  }), env));
  return { id: r.json.data.account_id, secret: r.json.data.secret };
}

async function view(env, who) {
  return (await json(await handleGetAccount(req("GET", `/account/${who.id}`, { secret: who.secret }), env, who.id))).json.data;
}

const channelIn = (snapshot, id) => snapshot.channels.find((c) => c.id === id);

function rotate(env, who, cid, body) {
  return handleRotateE2eKey(req("POST", `/account/${who.id}/channels/${cid}/e2e`, { secret: who.secret, body }), env, who.id, cid).then(json);
}

/** 包裹的样子：和 iOS E2E.wrap 一样是 base64url（nonce‖密文‖标签，60 字节 → 80 个字符） */
const blob = (seed) => Buffer.alloc(60, seed).toString("base64url");

console.log("\n★ 群组换密钥：版本号加一，包裹只给在册成员");
{
  const env = makeEnv();
  const O = await newAccount(env, "o");
  const M = await newAccount(env, "m");
  const X = await newAccount(env, "x");
  const made = await json(await handleAddChannel(req("POST", `/account/${O.id}/channels`, {
    secret: O.secret, body: { name: "值班群", group: true, accept_terms: true },
  }), env, O.id));
  const gid = made.json.data.channel.id;
  const code = (await json(await handleCreateInvite(req("POST", `/account/${O.id}/channels/${gid}/invites`, { secret: O.secret }), env, O.id, gid))).json.data.code;
  await handleJoinInvite(req("POST", `/account/${M.id}/invites/${code}`, { secret: M.secret }), env, M.id, code);

  check("没换过：不给版本号（App 按 1 算）", channelIn(await view(env, O), gid).e2e_version === undefined);
  check("没换过：成员那边也没有包裹", channelIn(await view(env, M), gid).e2e_steps === undefined);

  const first = await rotate(env, O, gid, { from: 1, wrapped: blob(1) });
  check("群主换密钥 → 200", first.status === 200, JSON.stringify(first.json).slice(0, 200));
  check("回新的版本号 2", first.json.data?.e2e_version === 2);
  check("回带着账号快照，App 直接采纳", Array.isArray(first.json.data?.channels) && channelIn(first.json.data, gid)?.e2e_version === 2);
  check("群：现有的邀请一起作废（旧邀请链接带着旧密钥）", first.json.data?.revoked_invites === 1);

  const owner = channelIn(await view(env, O), gid);
  check("群主看得到版本号", owner.e2e_version === 2);
  check("群主的视图里没有包裹（他由主密钥直接派生）", owner.e2e_steps === undefined);
  const member = channelIn(await view(env, M), gid);
  check("成员看得到版本号", member.e2e_version === 2);
  check("成员拿到包裹：版本和密文原样", JSON.stringify(member.e2e_steps) === JSON.stringify([{ v: 2, wrapped: blob(1) }]), JSON.stringify(member.e2e_steps));
  check("成员看不到推送 key（老规矩不变）", member.key === undefined);

  const late = await json(await handleJoinInvite(req("POST", `/account/${X.id}/invites/${code}`, { secret: X.secret }), env, X.id, code));
  check("★ 旧邀请码进不来了", late.status === 404, String(late.status));
  check("外人的账号里没有这个通道，也就没有包裹", channelIn(await view(env, X), gid) === undefined);

  const stale = await rotate(env, O, gid, { from: 1, wrapped: blob(2) });
  check("★ 拿着过时的版本号再换 → 409，不会跳过一版", stale.status === 409, String(stale.status));
  check("409 里带着现在的版本号", stale.json.data?.e2e_version === 2);
  check("409 之后版本号没动", channelIn(await view(env, O), gid).e2e_version === 2);

  const byMember = await rotate(env, M, gid, { from: 2, wrapped: blob(3) });
  check("成员不能换密钥 → 403", byMember.status === 403, String(byMember.status));
  const byOutsider = await rotate(env, X, gid, { from: 2, wrapped: blob(3) });
  check("外人 → 404（不暴露通道在不在）", byOutsider.status === 404, String(byOutsider.status));

  for (const bad of [{}, { from: 0 }, { from: "2" }, { from: 1.5 }, { from: -1 }, { from: 2, wrapped: "短" }, { from: 2, wrapped: 42 }]) {
    const r = await rotate(env, O, gid, bad);
    check(`请求体不对 → 400：${JSON.stringify(bad)}`, r.status === 400, String(r.status));
  }
  const unwrapped = await rotate(env, O, gid, { from: 2 });
  check("★ 已经有成员、却没带给成员的包裹 → 409（成员换不到新密钥；App 刷新一下再换），带着现在的版本号",
    unwrapped.status === 409 && unwrapped.json.data?.e2e_version === 2, JSON.stringify(unwrapped.json).slice(0, 200));
  check("被拒的请求都没动版本号", channelIn(await view(env, O), gid).e2e_version === 2);

  const second = await rotate(env, O, gid, { from: 2, wrapped: blob(4) });
  check("接着再换 → 3", second.json.data?.e2e_version === 3);
  check("包裹按版本依次排着", JSON.stringify(channelIn(await view(env, M), gid).e2e_steps?.map((s) => s.v)) === "[2,3]");

  const removed = await json(await handleRemoveMember(req("DELETE", `/account/${O.id}/channels/${gid}/members/${M.id}`, { secret: O.secret }), env, O.id, gid, M.id));
  check("移出成员", removed.status === 200, String(removed.status));
  check("★ 被移出的人再也看不到这个通道和它的包裹", channelIn(await view(env, M), gid) === undefined);
}

console.log("\n个人通道：只有版本号，不存包裹");
{
  const env = makeEnv();
  const A = await newAccount(env, "a");
  const made = await json(await handleAddChannel(req("POST", `/account/${A.id}/channels`, { secret: A.secret, body: { name: "服务器" } }), env, A.id));
  const cid = made.json.data.channel.id;
  const r = await rotate(env, A, cid, { from: 1 });
  check("不带包裹也能换", r.status === 200 && r.json.data?.e2e_version === 2, JSON.stringify(r.json).slice(0, 200));
  check("个人通道没有邀请可作废", r.json.data?.revoked_invites === 0);
  const stored = JSON.parse(env.PIGEON_KV.store.get(`chan:${cid}`));
  check("通道记录里只多了一个数字", stored.e2eVersion === 2 && stored.e2eSteps === undefined);
}

console.log("\n★ 个人通道发过邀请：换密钥一样作废（旧链接 # 后面带的是旧密钥）");
{
  const env = makeEnv();
  const A = await newAccount(env, "q");
  const Y = await newAccount(env, "y");
  const made = await json(await handleAddChannel(req("POST", `/account/${A.id}/channels`, { secret: A.secret, body: { name: "服务器" } }), env, A.id));
  const cid = made.json.data.channel.id;
  const code = (await json(await handleCreateInvite(req("POST", `/account/${A.id}/channels/${cid}/invites`, { secret: A.secret, body: { accept_terms: true } }), env, A.id, cid))).json.data?.code;
  check("个人通道也能发邀请（还没人加入，不算群）", typeof code === "string");
  const r = await rotate(env, A, cid, { from: 1 });
  check("★ 还没人加入：不带包裹照样能换，邀请一并作废", r.status === 200 && r.json.data?.e2e_version === 2 && r.json.data?.revoked_invites === 1, JSON.stringify(r.json).slice(0, 200));
  const late = await json(await handleJoinInvite(req("POST", `/account/${Y.id}/invites/${code}`, { secret: Y.secret }), env, Y.id, code));
  check("★ 泄露出去的旧链接进不来了", late.status === 404, String(late.status));
}

console.log("\n包裹只留最近几步");
{
  const env = makeEnv();
  const A = await newAccount(env, "b");
  const made = await json(await handleAddChannel(req("POST", `/account/${A.id}/channels`, {
    secret: A.secret, body: { name: "群", group: true, accept_terms: true },
  }), env, A.id));
  const cid = made.json.data.channel.id;
  for (let from = 1; from <= MAX_E2E_STEPS + 2; from++) await rotate(env, A, cid, { from, wrapped: blob(from) });
  const stored = JSON.parse(env.PIGEON_KV.store.get(`chan:${cid}`));
  check(`最多 ${MAX_E2E_STEPS} 步`, stored.e2eSteps.length === MAX_E2E_STEPS, String(stored.e2eSteps.length));
  check("留下的是最新的那几步", stored.e2eSteps.at(-1).v === MAX_E2E_STEPS + 3 && stored.e2eSteps[0].v === 4, JSON.stringify(stored.e2eSteps.map((s) => s.v)));
}

console.log("\n★ 派生向量：版本 1 和换密钥之前一样，版本 2 起换 info（iOS Tests/main.swift 核对同一组数）");
{
  const master = Buffer.alloc(32, 0x42);
  const derive = (info) => Buffer.from(hkdfSync("sha256", master, "pigeon-e2e-v1", info, 32)).toString("hex");
  check("v1 = channel:<id>（已有的向量）", derive("channel:chanTEST01") === "da8ad750aa93dab73a7334d07fe7e89346b7c01e5ec145ba88ca879ffe555791");
  check("v2 = channel:<id>:v2", derive("channel:chanTEST01:v2") === "753582d6ce107cf6b688bc57c4c7868e32f37003e9e32fb8b7fc9365d5eb46d9");
}

console.log(failures === 0 ? "\n全部通过\n" : `\n${failures} 项失败\n`);
process.exit(failures === 0 ? 0 : 1);
