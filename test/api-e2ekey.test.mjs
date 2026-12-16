/**
 * 换端到端加密密钥的接口，打真跑起来的 Worker（本地 wrangler dev）：路由接得上、版本号加一、
 * 拿着过时的版本号再换回 409、只收 POST、要凭据。群组的包裹、作废邀请在 test/e2ekey.test.mjs 里直接调处理函数测。
 *
 *   BASE=http://localhost:8799 node test/api-e2ekey.test.mjs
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

async function send(method, path, { json, secret } = {}) {
  const headers = {};
  if (json !== undefined) headers["content-type"] = "application/json";
  if (secret) headers.authorization = `Bearer ${secret}`;
  const res = await fetch(BASE + path, { method, headers, body: json !== undefined ? JSON.stringify(json) : undefined });
  let parsed = null;
  try {
    parsed = await res.json();
  } catch {
    /* 不是 JSON 的交给断言 */
  }
  return { status: res.status, json: parsed };
}

console.log("\n★ 换加密密钥：POST /account/{id}/channels/{cid}/e2e");
const created = await send("POST", "/account", {
  json: { device_token: "e2".repeat(32), environment: "sandbox", device_name: "换密钥测试 iPhone" },
});
const account = created.json?.data ?? {};
const channel = account.channels?.[0] ?? {};
check("建账号（前置）", created.status === 200 && typeof channel.id === "string", JSON.stringify(created.json).slice(0, 200));
check("新通道没有版本号（按 1 算）", channel.e2e_version === undefined);

const path = `/account/${account.account_id}/channels/${channel.id}/e2e`;
const first = await send("POST", path, { secret: account.secret, json: { from: 1 } });
check("★ 换一次 → 200，版本 2", first.status === 200 && first.json?.data?.e2e_version === 2, JSON.stringify(first.json).slice(0, 200));
check("回带账号快照", first.json?.data?.channels?.find((c) => c.id === channel.id)?.e2e_version === 2);

const stale = await send("POST", path, { secret: account.secret, json: { from: 1 } });
check("★ 过时的版本号 → 409，带着现在的版本号", stale.status === 409 && stale.json?.data?.e2e_version === 2, JSON.stringify(stale.json));

const view = await send("GET", `/account/${account.account_id}`, { secret: account.secret });
check("重读账号：版本号存住了", view.json?.data?.channels?.find((c) => c.id === channel.id)?.e2e_version === 2);

const anonymous = await send("POST", path, { json: { from: 2 } });
check("没带凭据 → 401", anonymous.status === 401, String(anonymous.status));
const wrongMethod = await send("GET", path, { secret: account.secret });
check("只收 POST", wrongMethod.status === 405, String(wrongMethod.status));
const bad = await send("POST", path, { secret: account.secret, json: { from: "2" } });
check("版本号不是整数 → 400", bad.status === 400, String(bad.status));

await send("DELETE", `/account/${account.account_id}`, { secret: account.secret });

console.log(failures === 0 ? "\n全部通过\n" : `\n${failures} 项失败\n`);
process.exit(failures === 0 ? 0 : 1);
