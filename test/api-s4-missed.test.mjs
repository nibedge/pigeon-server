/**
 * 离线补收的接口（routes/missed.ts）经真的路由走一遍：打开、取、报收到、关掉，账号视图里看得到开没开。
 * 存什么、什么时候存在 test/missed.test.mjs 里用内存 KV 和假 APNs 测；这里本地没有 APNs 私钥，推送送不到，
 * 只核对接口本身。
 *
 *   BASE=http://localhost:8799 node test/api-s4-missed.test.mjs
 */
const BASE = process.env.BASE || "http://localhost:8799";

let failures = 0;
function check(label, cond, detail = "") {
  if (cond) console.log(`  ✓ ${label}`);
  else {
    failures++;
    console.log(`  ✗ ${label}${detail ? `  → ${detail}` : ""}`);
  }
}

async function call(method, path, { body, secret } = {}) {
  const headers = { "x-pigeon-client": "ios/1.2 (200)" };
  if (body !== undefined) headers["content-type"] = "application/json";
  if (secret) headers.authorization = `Bearer ${secret}`;
  const res = await fetch(BASE + path, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
  let json = null;
  try {
    json = await res.json();
  } catch {
    /* 交给断言 */
  }
  return { status: res.status, json, data: json?.data };
}

const run = Date.now().toString(36);
const token = (seed) => (seed + run).repeat(64).slice(0, 64);

console.log("\n离线补收：接口");
{
  const phone = token("msa");
  const created = await call("POST", "/account", { body: { device_token: phone, environment: "sandbox", device_name: "iPhone" } });
  const id = created.data?.account_id;
  const secret = created.data?.secret;
  check("建账号（前置）", created.status === 200 && id && secret, JSON.stringify(created.json));
  const prefix = phone.slice(0, 12);
  const base = `/account/${id}/devices/${prefix}`;

  let r = await call("GET", `${base}/missed?since=0`, { secret });
  check("★ 没开时也能取：missed=false、一条都没有", r.status === 200 && r.data?.missed === false && Array.isArray(r.data?.messages) && r.data.messages.length === 0 && typeof r.data?.now === "number", JSON.stringify(r.json));
  check("新建的设备在账号视图里没有 missed", created.data?.devices?.[0]?.missed === undefined);

  r = await call("PUT", `${base}/missed`, { secret });
  check("★ PUT 打开：72 小时、200 条", r.status === 200 && r.data?.missed === true && r.data?.keep_hours === 72 && r.data?.max_messages === 200, JSON.stringify(r.json));
  const view = await call("GET", `/account/${id}`, { secret });
  check("★ 账号视图的设备项里多了 missed: true", view.data?.devices?.[0]?.missed === true, JSON.stringify(view.data?.devices));
  r = await call("PUT", `${base}/missed`, { secret });
  check("再开一次照样 200（已经开着就不写）", r.status === 200 && r.data?.missed === true);

  r = await call("GET", `${base}/missed?since=${Date.now() - 3600_000}`, { secret });
  check("★ GET：服务端这边开着", r.status === 200 && r.data?.missed === true && r.data?.more === false, JSON.stringify(r.json));

  r = await call("POST", `${base}/received`, { secret, body: { messages: [{ channel_id: created.data?.channels?.[0]?.id ?? "x", id: "nope", sent_at: Date.now() }] } });
  check("★ POST received：没存过的报了也不出错，removed=0", r.status === 200 && r.data?.removed === 0, JSON.stringify(r.json));
  r = await call("POST", `${base}/received`, { secret, body: { ids: [] } });
  check("请求体没有 messages：400", r.status === 400);

  r = await call("GET", `${base}/missed`, { secret: "wrong-secret" });
  check("凭据不对：401", r.status === 401);
  r = await call("GET", `/account/${id}/devices/ffffffffffff/missed`, { secret });
  check("不是这个账号的设备：404", r.status === 404);
  r = await call("POST", `${base}/missed`, { secret });
  check("别的方法：405", r.status === 405);
  r = await call("GET", `${base}/received`, { secret });
  check("received 只收 POST：405", r.status === 405);

  r = await call("DELETE", `${base}/missed`, { secret });
  check("★ DELETE 关掉", r.status === 200 && r.data?.missed === false && r.data?.deleted === 0, JSON.stringify(r.json));
  const after = await call("GET", `/account/${id}`, { secret });
  check("关掉之后账号视图里没有 missed", after.data?.devices?.[0]?.missed === undefined);

  r = await call("DELETE", `/account/${id}`, { secret });
  check("删账号（收尾）", r.status === 200, JSON.stringify(r.json));
}

console.log(failures === 0 ? "\n全部通过\n" : `\n${failures} 项失败\n`);
process.exit(failures === 0 ? 0 : 1);
