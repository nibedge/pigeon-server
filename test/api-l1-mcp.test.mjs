/**
 * 接入面：MCP 入口 /mcp/{key} —— 上一代（initialize 握手）与新一代（每个请求自带版本）两种客户端。
 *
 * 直接调 Worker 的 fetch，KV 放内存里，APNs 换成截获请求的假 fetch（见 l1-harness.mjs）—— 推出去的 payload
 * 看得见，所以能断言「推出去的正是想要的」。包由 l1-harness.mjs 自己打，不依赖别的 npm 脚本先跑过。
 * 文件名以 api 开头只是为了让 run-api.sh 顺带跑它；它不用 BASE，不连本地 wrangler dev。
 */
import { apns, call, check, finish, lastPush, load, makeEnv, newAccount } from "./l1-harness.mjs";

const worker = (await load("index")).default;

// ── MCP ──────────────────────────────────────────────────────────────

console.log("\n★ MCP：上一代客户端（initialize 握手）");
{
  const env = makeEnv();
  const a = await newAccount(env);
  const rpc = (body, headers = {}, path = `/mcp/${a.key}`) =>
    call(env, "POST", path, { json: body, headers: { accept: "application/json, text/event-stream", ...headers } });

  let r = await rpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } });
  check("★ initialize → 回同一个协议版本、tools 能力、serverInfo、使用说明", r.status === 200 && r.json?.result?.protocolVersion === "2025-06-18" && r.json.result.capabilities?.tools && r.json.result.serverInfo?.name === "pigeon" && r.json.result.instructions.includes("notify"), r.text);
  check("★ 不发会话 id", r.headers.get("mcp-session-id") === null);
  check("回的是 application/json", (r.headers.get("content-type") ?? "").startsWith("application/json"));
  r = await rpc({ jsonrpc: "2.0", id: 2, method: "initialize", params: { protocolVersion: "2099-01-01", capabilities: {} } });
  check("不认得的版本：回支持的最新一版", r.json?.result?.protocolVersion === "2025-11-25", r.text);
  r = await rpc({ jsonrpc: "2.0", method: "notifications/initialized" });
  check("★ 通知 → 202 空响应", r.status === 202 && r.text === "");
  r = await rpc({ jsonrpc: "2.0", id: 3, method: "tools/list" }, { "mcp-protocol-version": "2025-06-18" });
  const tool = r.json?.result?.tools?.[0];
  check("★ tools/list：notify、ask、check、retract、resolve 五个工具", r.json?.result?.tools?.map((t) => t.name).join(",") === "notify,ask,check,retract,resolve", r.text);
  const notifyProps = Object.keys(tool?.inputSchema?.properties ?? {});
  check("★ notify 收推送接口的整套参数，多给的也收（additionalProperties: true）", ["title", "subtitle", "body", "markdown", "level", "url", "id", "status", "repeat", "group", "sound", "image", "call", "ttl", "copy", "tags", "isArchive"].every((p) => notifyProps.includes(p)) && tool.inputSchema.additionalProperties === true && tool.inputSchema.properties.level.enum.includes("critical"), notifyProps.join(","));
  const askTool = r.json?.result?.tools?.find((t) => t.name === "ask");
  check("ask：question、options 必填，选项 2–3 个", askTool?.inputSchema?.required?.join(",") === "question,options" && askTool.inputSchema.properties.options.minItems === 2 && askTool.inputSchema.properties.options.maxItems === 3 && askTool.description.includes("个人通道"), JSON.stringify(askTool));
  check("check 标成只读", r.json?.result?.tools?.find((t) => t.name === "check")?.annotations?.readOnlyHint === true);
  check("tools/list 的描述里说明内容是明文", tool?.description.includes("明文"));
  r = await rpc({ jsonrpc: "2.0", id: 4, method: "ping" });
  check("ping → {}", JSON.stringify(r.json?.result) === "{}", r.text);

  const before = apns.length;
  r = await rpc({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "notify", arguments: { title: "任务完成", body: "测试全过", level: "timeSensitive", id: "job-1", url: "https://ci.example/1" } } }, { "mcp-protocol-version": "2025-11-25" });
  const p = lastPush();
  check("★ tools/call notify → 走正常投递推出去", apns.length === before + 1 && p.alert.title === "任务完成" && p.alert.body === "测试全过" && p.level === "time-sensitive" && p.sent.id === "job-1" && p.sent.url === "https://ci.example/1", JSON.stringify(p));
  check("★ 结果里有给 AI 看的文字和结构化数据", r.json?.result?.content?.[0]?.text.includes("已推送") && r.json.result.structuredContent?.id === "job-1" && r.json.result.structuredContent.delivered === 1 && r.json.result.isError === undefined, r.text);
  r = await rpc({ jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "notify", arguments: { title: "t", repeat: 5, id: "job-2" } } });
  check("repeat：排上重复提醒，结果里说明", r.json?.result?.structuredContent?.repeat?.every === 5 && r.json.result.content[0].text.includes("每 5 分钟"), r.text);
  r = await rpc({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "notify", arguments: { title: "t", id: "job-2", status: "resolved" } } });
  check("status=resolved 停下重复提醒", ![...env.PIGEON_KV.store.keys()].some((k) => k.startsWith("repeat:") && k.endsWith(":job-2")), r.text);

  r = await rpc({ jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "notify", arguments: { level: "loud" } } });
  check("★ 参数不对 → 工具执行错误（isError），中文原因让 AI 自己改", r.status === 200 && r.json?.result?.isError === true && r.json.result.content[0].text.includes("至少给一个"), r.text);
  r = await rpc({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "notify", arguments: { title: "t", level: "loud" } } });
  check("level 取值不对 → isError", r.json?.result?.isError === true && r.json.result.content[0].text.includes("level"), r.text);
  r = await rpc({ jsonrpc: "2.0", id: 10, method: "tools/call", params: { name: "notify", arguments: { title: "t", foo: "bar" } } });
  check("★ 多给了不认识的参数 → 照推，warnings 里说忽略了哪个", r.json?.result?.isError === undefined && r.json.result.structuredContent?.warnings?.some((w) => w.includes("foo")) && r.json.result.content[0].text.includes("foo"), r.text);
  r = await rpc({ jsonrpc: "2.0", id: 11, method: "tools/call", params: { name: "delete_everything", arguments: {} } });
  check("★ 不存在的工具 → JSON-RPC 错误 -32602，说出有哪几个", r.json?.error?.code === -32602 && r.json.error.message.includes("ask"), r.text);
  r = await rpc({ jsonrpc: "2.0", id: 12, method: "resources/list" });
  check("不认得的方法 → -32601", r.json?.error?.code === -32601, r.text);
  r = await rpc({ jsonrpc: "2.0", id: 13, method: "tools/list" }, { "mcp-protocol-version": "1999-01-01" });
  check("MCP-Protocol-Version 头不认得 → 400", r.status === 400, r.text);
  r = await rpc({ jsonrpc: "2.0", id: 14, method: "tools/call", params: { name: "notify", arguments: { title: "t" } } }, {}, "/mcp/nosuchkey000");
  check("★ key 不存在 → 404 + JSON-RPC 错误，中文原因", r.status === 404 && r.json?.error?.message.includes("key 不存在") && r.json.id === 14, r.text);
  r = await rpc({ jsonrpc: "2.0", id: 15, method: "tools/list" }, { authorization: `Bearer ${a.key}` }, "/mcp");
  check("★ /mcp + Authorization: Bearer {key} 也行", r.json?.result?.tools?.[0]?.name === "notify", r.text);
  r = await rpc({ jsonrpc: "2.0", id: 16, method: "tools/list" }, {}, "/mcp");
  check("/mcp 没带 key → 400 说明地址该怎么写", r.status === 400 && r.json?.error?.message.includes("/mcp/{key}"), r.text);
  r = await call(env, "GET", `/mcp/${a.key}`);
  check("★ GET → 405，说明该怎么配", r.status === 405 && r.headers.get("allow")?.includes("POST") && r.json?.message.includes("Streamable HTTP"), r.text);
  r = await call(env, "POST", `/mcp/${a.key}`, { raw: "{bad", headers: { "content-type": "application/json" } });
  check("写坏的 JSON → 400 -32700", r.status === 400 && r.json?.error?.code === -32700, r.text);
  r = await rpc([{ jsonrpc: "2.0", id: 1, method: "ping" }]);
  check("批量请求 → 400", r.status === 400 && r.json?.error?.code === -32600, r.text);
  r = await rpc({ jsonrpc: "2.0", id: 17, result: {} });
  check("客户端发来的响应 → 202", r.status === 202);
  const pre = await worker.fetch(new Request(`https://nfo.im/mcp/${a.key}`, { method: "OPTIONS", headers: { origin: "https://app.example", "access-control-request-headers": "mcp-protocol-version, mcp-method, mcp-name" } }), env, {});
  check("★ 浏览器预检：放行 MCP 的几个头", pre.status === 204 && ["mcp-protocol-version", "mcp-method", "mcp-name"].every((h) => pre.headers.get("access-control-allow-headers").includes(h)));

  const e2e = makeEnv();
  const b = await newAccount(e2e);
  await call(e2e, "PATCH", `/account/${b.id}/channels/${b.channelId}`, { secret: b.secret, json: { policy: { e2eOnly: true } } });
  r = await call(e2e, "POST", `/mcp/${b.key}`, { json: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "notify", arguments: { title: "明文" } } } });
  check("★ 只收加密的通道：isError，说明 MCP 是明文", r.json?.result?.isError === true && r.json.result.content[0].text.includes("明文"), r.text);
}

console.log("\n★ MCP：新一代客户端（每个请求自带版本）");
{
  const env = makeEnv();
  const a = await newAccount(env);
  const V = "2026-07-28";
  const meta = { "io.modelcontextprotocol/protocolVersion": V, "io.modelcontextprotocol/clientCapabilities": {}, "io.modelcontextprotocol/clientInfo": { name: "t", version: "1" } };
  const modern = (method, params = {}, headers = {}) =>
    call(env, "POST", `/mcp/${a.key}`, {
      json: { jsonrpc: "2.0", id: 1, method, params: { ...params, _meta: params._meta ?? meta } },
      headers: { accept: "application/json, text/event-stream", "mcp-protocol-version": V, "mcp-method": method, ...(method === "tools/call" ? { "mcp-name": params.name } : {}), ...headers },
    });
  let r = await modern("server/discover");
  check("★ server/discover：支持的版本、能力、说明、缓存提示、resultType", r.status === 200 && r.json?.result?.resultType === "complete" && r.json.result.supportedVersions.includes(V) && r.json.result.supportedVersions.includes("2025-11-25") && r.json.result.capabilities.tools && typeof r.json.result.ttlMs === "number" && r.json.result.cacheScope === "public", r.text);
  check("结果的 _meta 里带 serverInfo", r.json?.result?._meta?.["io.modelcontextprotocol/serverInfo"]?.name === "pigeon", r.text);
  r = await modern("tools/list");
  check("★ tools/list：resultType、ttlMs、cacheScope", r.json?.result?.resultType === "complete" && r.json.result.tools[0].name === "notify" && r.json.result.ttlMs > 0 && r.json.result.cacheScope === "public", r.text);
  const before = apns.length;
  r = await modern("tools/call", { name: "notify", arguments: { title: "新一代", body: "推送" } });
  check("★ tools/call → 推出去，resultType complete", apns.length === before + 1 && lastPush().alert.title === "新一代" && r.json?.result?.resultType === "complete", r.text);
  r = await modern("tools/call", { name: "notify", arguments: { title: "x" } }, { "mcp-name": `=?base64?${Buffer.from("notify").toString("base64")}?=` });
  check("Mcp-Name 用 base64 写法也认", r.json?.result?.resultType === "complete", r.text);
  r = await modern("tools/call", { name: "notify", arguments: { title: "x" } }, { "mcp-name": "other" });
  check("★ Mcp-Name 和请求体对不上 → 400 -32020", r.status === 400 && r.json?.error?.code === -32020, r.text);
  r = await modern("tools/list", {}, { "mcp-method": "tools/call" });
  check("★ Mcp-Method 对不上 → 400 -32020", r.status === 400 && r.json?.error?.code === -32020, r.text);
  r = await modern("tools/list", {}, { "mcp-protocol-version": "2025-11-25" });
  check("★ MCP-Protocol-Version 头和 _meta 不一致 → 400 -32020", r.status === 400 && r.json?.error?.code === -32020, r.text);
  r = await modern("tools/list", { _meta: { ...meta, "io.modelcontextprotocol/protocolVersion": "2030-01-01" } }, { "mcp-protocol-version": "2030-01-01" });
  check("★ 不支持的版本 → 400 -32022，列出支持的", r.status === 400 && r.json?.error?.code === -32022 && r.json.error.data.supported.includes(V) && r.json.error.data.requested === "2030-01-01", r.text);
  r = await modern("tools/list", { _meta: { "io.modelcontextprotocol/protocolVersion": V } });
  check("★ 缺 clientCapabilities → 400 -32602", r.status === 400 && r.json?.error?.code === -32602, r.text);
  r = await modern("prompts/list");
  check("★ 不认得的方法 → 404 -32601", r.status === 404 && r.json?.error?.code === -32601, r.text);
  r = await call(env, "POST", `/mcp/${a.key}`, { json: { jsonrpc: "2.0", id: 1, method: "tools/list" }, headers: { "mcp-protocol-version": V } });
  check("头说新一代、请求体没带 _meta → 400 -32602", r.status === 400 && r.json?.error?.code === -32602, r.text);
}

// ── 工具：notify 的整套参数、ask、check、retract、resolve ──────────────

/** 调某个 key（或发送令牌）的工具：tool("notify", {...}) → 工具结果；出 JSON-RPC 错误时是 { error } */
function tools(env, key) {
  return async (name, args) => {
    const r = await call(env, "POST", `/mcp/${key}`, {
      json: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
      headers: { accept: "application/json, text/event-stream" },
    });
    return r.json?.result ?? { error: r.json?.error, status: r.status, text: r.text };
  };
}
const text = (res) => res?.content?.[0]?.text ?? JSON.stringify(res);
const warned = (res, word) => (res?.structuredContent?.warnings ?? []).some((w) => w.includes(word));
const repeatKeys = (env) => [...env.PIGEON_KV.store.keys()].filter((k) => k.startsWith("repeat:"));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** 等「APNs」收到第 n 条：ask 在等回答的时候，问题已经推出去了 */
async function pushedAt(n) {
  for (let i = 0; i < 200 && apns.length < n; i++) await sleep(10);
  return apns[n - 1]?.payload;
}
/** 用户在锁屏上点了第 index 个按钮：App 把 payload 里的按钮定义和凭据原样交回 */
const tap = (env, a, payload, index) =>
  call(env, "POST", `/account/${a.id}/channels/${a.channelId}/actions`, {
    secret: a.secret,
    json: { message_id: payload.id, index, actions: payload.actions, act_sig: payload.act_sig },
  });

console.log("\n★ MCP 工具：notify 的整套参数");
{
  const env = makeEnv();
  const a = await newAccount(env);
  const tool = tools(env, a.key);
  let res = await tool("notify", { title: "构建完成", subtitle: "main 分支", body: "全绿", group: "ci", copy: "npm test", tags: ["warning"], isArchive: false, ttl: 600 });
  let p = lastPush();
  check("★ subtitle、group、copy、tags、isArchive、ttl 都推出去了", p.alert.subtitle === "main 分支" && p.alert.body === "全绿" && p.sent.group === "ci" && p.sent.copy === "npm test" && p.sent.tags === "warning" && p.sent.isarchive === "0" && typeof p.sent.expires === "number", JSON.stringify(p.sent));
  check("结果里有 sent_at（毫秒），没有提示", typeof res.structuredContent?.sent_at === "number" && Math.abs(res.structuredContent.sent_at - Date.now()) < 10_000 && res.structuredContent.warnings === undefined, text(res));
  res = await tool("notify", { title: "快来", call: true, sound: "alarm" });
  p = lastPush();
  check("call、sound 推出去", res.isError === undefined && p.sent.call === "1" && typeof p.sent.aps.sound !== "undefined", JSON.stringify(p.sent));
  res = await tool("notify", { title: "大图", image: "https://img.example/a.png" });
  check("image 推出去", res.isError === undefined && JSON.stringify(lastPush().sent).includes("https://img.example/a.png"), JSON.stringify(lastPush().sent));
  res = await tool("notify", { markdown: "**构建** 失败\n\n- lint" });
  check("只给 markdown 也能推", res.isError === undefined && lastPush().sent.markdown?.includes("**构建**"), text(res));

  res = await tool("notify", { title: "紧急", level: "critical" });
  check("★ level=critical → 按 timeSensitive 送达，warnings 里说明", lastPush().level === "time-sensitive" && lastPush().sent.level === "timeSensitive" && warned(res, "critical"), text(res));
  res = await tool("notify", { title: "换个写法", Level: "critical" });
  check("★ 换个大小写的同名参数不透传：绕不过级别上限", !["time-sensitive", "critical"].includes(lastPush().level) && lastPush().sent.aps?.sound?.critical === undefined && warned(res, "Level"), JSON.stringify(lastPush().sent));
  res = await tool("notify", { title: "带图标", icon: "https://img.example/i.png" });
  check("★ schema 里没列、推送接口认得的参数（icon）照样带上，warnings 里说一句", lastPush().sent.icon === "https://img.example/i.png" && warned(res, "icon") && text(res).includes("icon"), text(res));
  res = await tool("notify", { title: "按钮", actions: [{ type: "http", label: "重启", url: "https://example.com/restart" }] });
  check("透传 actions：按钮和凭据都在", res.isError === undefined && JSON.parse(lastPush().sent.actions ?? "[]")[0]?.l === "重启" && typeof lastPush().sent.act_sig === "string" && warned(res, "actions"), text(res));
  res = await tool("notify", { title: "t", ciphertext: "abc", iv: "def" });
  check("ciphertext、iv 不收：明文入口，指向 pigeon-send", res.isError === undefined && !lastPush().sent.ciphertext && warned(res, "pigeon-send"), text(res));
  res = await tool("notify", { title: "不是撤回", id: "keep", delete: "1" });
  check("delete 不收：照常推这一条，指向 retract", lastPush().sent.delete === undefined && lastPush().alert.title === "不是撤回" && warned(res, "retract"), text(res));
  for (const [args, word] of [
    [{ title: "t", tags: 3 }, "tags"],
    [{ title: "t", call: "maybe" }, "call"],
    [{ title: "t", ttl: "soon" }, "ttl"],
    [{ title: "t", subtitle: 5 }, "subtitle"],
    [{ title: "t", url: "javascript:alert(1)" }, "url"],
    [{ title: "t", repeat: 99 }, "repeat"],
  ]) {
    res = await tool("notify", args);
    check(`参数不对 → isError（${word}）`, res.isError === true && text(res).includes(word), text(res));
  }
}

console.log("\n★ MCP 工具：ask（在手机上问一句）与 check");
{
  const env = makeEnv();
  const a = await newAccount(env);
  const tool = tools(env, a.key);
  const before = apns.length;
  let res = await tool("ask", { question: "部署到生产？", options: ["批准", "先别"], wait: 0 });
  const p = apns.at(-1)?.payload ?? {};
  const buttons = JSON.parse(p.actions ?? "[]");
  check("★ ask：问题当标题、选项列在正文、两个只回报的按钮（http、不带地址）、带按钮凭据", apns.length === before + 1 && p.aps?.alert?.title === "部署到生产？" && p.aps.alert.body === "批准 / 先别" && buttons.map((b) => `${b.t}:${b.l}:${b.u ?? ""}`).join(",") === "http:批准:,http:先别:" && typeof p.act_sig === "string", JSON.stringify(p));
  check("★ ask 的选项默认要先解锁才点得了（a:1）：锁屏上拿到手机的人替不了用户「批准」", buttons.length === 2 && buttons.every((b) => b.a === 1), JSON.stringify(buttons));
  check("★ wait=0：马上返回 id，告诉 AI 之后用 check 查、别重复问", res.structuredContent?.answered === false && res.structuredContent.id === p.id && /^ask-/.test(p.id) && text(res).includes("check") && text(res).includes("别重复"), text(res));
  const askId = res.structuredContent?.id;
  res = await tool("check", { id: askId });
  check("check：还没有回答", res.structuredContent?.kind === "ask" && res.structuredContent.answered === false && text(res).includes("还没有回答"), text(res));
  const tapped = await tap(env, a, p, 1);
  check("点按钮 → 200（只回报：服务端不替谁发请求）", tapped.status === 200, tapped.text);
  res = await tool("check", { id: askId });
  check("★ check：用户选了「先别」", res.structuredContent?.answered === true && res.structuredContent.answer === "先别" && res.structuredContent.actions?.length === 1 && res.structuredContent.changed_from === undefined && text(res).includes("先别"), text(res));
  // 点过之后按钮还在，手机上显示后点的那个：改选了，回答跟着改
  await sleep(5);
  await tap(env, a, p, 0);
  res = await tool("check", { id: askId });
  check("★ 改选：answer 是后点的「批准」，changed_from 是「先别」，文字里说了", res.structuredContent?.answer === "批准" && res.structuredContent.changed_from === "先别" && text(res).includes("又改") && !text(res).includes("按钮："), text(res));

  // 等着回答：问题推出去之后用户点了，ask 自己返回答案
  const n = apns.length + 1;
  const asking = tool("ask", { question: "回滚吗？", options: ["回滚", "不回滚", "再看看"], detail: "错误率 3%", wait: 10 });
  const q = await pushedAt(n);
  check("★ 给了 detail：正文第一行还是选项（锁屏上看得出有得选），说明接在下面", q?.aps?.alert?.body === "回滚 / 不回滚 / 再看看\n错误率 3%", JSON.stringify(q));
  const started = Date.now();
  await tap(env, a, q ?? {}, 0);
  res = await asking;
  check("★ ask 等到了回答：answer、answer_index、answered_by", res.structuredContent?.answered === true && res.structuredContent.answer === "回滚" && res.structuredContent.answer_index === 0 && typeof res.structuredContent.answered_by === "string" && text(res).includes("回滚"), text(res));
  check("点了之后几秒内返回，不等满 10 秒", Date.now() - started < 8000, `${Date.now() - started} ms`);

  // 没人点：等满 wait 秒返回
  const t0 = Date.now();
  res = await tool("ask", { question: "要不要重试？", options: ["重试", "算了"], wait: 1 });
  const waited = Date.now() - t0;
  check("★ 没等到：answered=false，等了约 wait 秒，让 AI 之后用 check", res.structuredContent?.answered === false && waited >= 900 && waited < 4000 && text(res).includes("check"), `${waited} ms ${text(res)}`);
  res = await tool("check", { id: res.structuredContent?.id, wait: 1 });
  check("check 带 wait：没有新动静，到点返回", res.structuredContent?.answered === false, text(res));

  res = await tool("ask", { question: "午饭吃什么？", options: ["面", "饭"], unlock: false, wait: 0 });
  check("unlock=false：选项不带 a（锁屏上直接点）", res.isError === undefined && JSON.parse(lastPush().sent.actions ?? "[]").every((b) => b.a === undefined), lastPush().sent.actions);

  // 等回答的中途读回执出错：问题已经推出去了，照样交回 id、让 AI 之后用 check 查，不回 500
  const flaky = env.PIGEON_KV.get;
  const m2 = apns.length + 1;
  const failing = tool("ask", { question: "要不要扩容？", options: ["扩", "不扩"], wait: 20 });
  await pushedAt(m2);
  env.PIGEON_KV.get = async (key, type) => {
    if (String(key).startsWith("rcpt:")) throw new Error("KV GET failed: 503");
    return flaky.call(env.PIGEON_KV, key, type);
  };
  const t1 = Date.now();
  res = await failing;
  env.PIGEON_KV.get = flaky;
  check("★ 等的中途读不到回执：不抛 500，马上交回 id 和 check 提示", res.isError === undefined && res.structuredContent?.answered === false && /^ask-/.test(res.structuredContent.id ?? "") && text(res).includes("check") && text(res).includes("出了错") && Date.now() - t1 < 6000, `${Date.now() - t1} ms ${text(res)}`);
  env.PIGEON_KV.get = async (key, type) => {
    if (String(key).startsWith("rcpt:")) throw new Error("KV GET failed: 503");
    return flaky.call(env.PIGEON_KV, key, type);
  };
  res = await tool("check", { id: res.structuredContent?.id });
  env.PIGEON_KV.get = flaky;
  check("check 读不到回执：工具错误，让 AI 过会儿再查", res.isError === true && text(res).includes("过一会儿"), text(res));

  for (const [args, word] of [
    [{ question: "x", options: ["只有一个"] }, "options"],
    [{ question: "x", options: ["a", "b", "c", "d"] }, "options"],
    [{ question: "x", options: ["一样", "一样"] }, "重复"],
    [{ question: "x", options: ["这一个选项写得实在是太长太长了已经超过二十个字", "b"] }, "最多"],
    [{ options: ["a", "b"] }, "question"],
    [{ question: "x", options: ["a", "b"], url: "ftp://x" }, "url"],
    [{ question: "x", options: ["a", "b"], level: "loud" }, "level"],
    [{ question: "x", options: ["a", "b"], unlock: "maybe" }, "unlock"],
  ]) {
    res = await tool("ask", args);
    check(`ask 参数不对 → isError（${word}）`, res.isError === true && text(res).includes(word), text(res));
  }
  res = await tool("ask", { question: "x", options: ["a", "b"], level: "critical", wait: 0 });
  check("ask 的 level=critical 也按 timeSensitive 送", lastPush().level === "time-sensitive" && warned(res, "critical"), text(res));

  // check 一条普通通知：有没有回应
  res = await tool("notify", { title: "报告好了", id: "report-1" });
  res = await tool("check", { id: "report-1" });
  check("check 普通通知：还没回应 → responded=false（不叫 seen：没回应不等于没看），说明只看了没点的查不出来", res.structuredContent?.kind === "message" && res.structuredContent.responded === false && !("seen" in res.structuredContent) && res.structuredContent.acked === false && text(res).includes("还没有回应"), text(res));
  // 已读位置只用来同步自己的设备（隐私说明），不告诉发送方：App 里读过了，check 也不说
  const read = await call(env, "PATCH", `/account/${a.id}`, { secret: a.secret, json: { prefs_patch: { readThrough: { [a.channelId]: Date.now() } } } });
  res = await tool("check", { id: "report-1" });
  check("★ 已读位置不外露：App 里读过了，check 里也没有 read，responded 还是 false", read.status === 200 && !("read" in (res.structuredContent ?? { read: 1 })) && res.structuredContent.responded === false, `${read.text} ${text(res)}`);
  env.PIGEON_KV.store.set(`ack:${a.channelId}:report-1`, JSON.stringify({ accountId: a.id, name: "我", at: Date.now() }));
  res = await tool("check", { id: "report-1" });
  check("★ 点了「知道了」→ acked、acked_by、responded", res.structuredContent?.acked === true && res.structuredContent.acked_by === "我" && res.structuredContent.responded === true && text(res).includes("知道了"), text(res));
  res = await tool("check", {});
  check("check 没给 id → isError", res.isError === true && text(res).includes("id"), text(res));
  res = await tool("check", { id: "report-1", wait: "soon" });
  check("wait 不对 → isError", res.isError === true && text(res).includes("wait"), text(res));

  const unsigned = makeEnv({ APNS_KEY_P8: undefined });
  const u = await newAccount(unsigned);
  res = await tools(unsigned, u.key)("ask", { question: "x", options: ["a", "b"] });
  check("没有签名密钥的实例：ask → isError（按钮核对不了，问了也收不到回答）", res.isError === true && text(res).includes("签名密钥"), text(res));
}

console.log("\n★ MCP 工具：retract、resolve");
{
  const env = makeEnv();
  const a = await newAccount(env);
  const tool = tools(env, a.key);
  await tool("notify", { title: "推错了", id: "oops" });
  let res = await tool("retract", { id: "oops" });
  check("★ retract：推一条同 id 的撤回", lastPush().sent.delete === "1" && lastPush().sent.id === "oops" && res.structuredContent?.retracted === true, text(res));
  res = await tool("retract", {});
  check("retract 没给 id → isError", res.isError === true, text(res));

  await tool("notify", { title: "磁盘快满了", id: "disk", repeat: 5 });
  check("排上了重复提醒", repeatKeys(env).some((k) => k.endsWith(":disk")), repeatKeys(env).join(","));
  const before = apns.length;
  res = await tool("resolve", { id: "disk" });
  check("★ resolve 不带内容：停掉重复提醒，不再推", !repeatKeys(env).some((k) => k.endsWith(":disk")) && res.structuredContent?.repeat_stopped === true && apns.length === before, text(res));
  res = await tool("resolve", { id: "disk" });
  check("再 resolve 一次：说没有在响的提醒", res.structuredContent?.repeat_stopped === false && text(res).includes("没有在响"), text(res));

  await tool("notify", { title: "部署中", id: "deploy", repeat: 5, level: "timeSensitive" });
  env.PIGEON_KV.store.set(`ack:${a.channelId}:deploy`, JSON.stringify({ accountId: a.id, name: "我", at: Date.now() }));
  res = await tool("resolve", { id: "deploy", title: "部署完成", body: "全绿" });
  const p = lastPush();
  check("★ resolve 带内容：推一版 status=resolved、默认 passive 原地替换，重复提醒停了", p.sent.id === "deploy" && p.sent.status === "resolved" && p.level === "passive" && p.alert.title === "部署完成" && !repeatKeys(env).some((k) => k.endsWith(":deploy")) && res.structuredContent?.resolved === true, JSON.stringify(p.sent));
  check("了结时清掉认领", !env.PIGEON_KV.store.has(`ack:${a.channelId}:deploy`));
  res = await tool("resolve", { id: "deploy", title: "x", level: "loud" });
  check("resolve 的 level 不对 → isError", res.isError === true && text(res).includes("level"), text(res));
}

console.log("\n★ MCP 工具：群组只接收消息，ask 不能用");
{
  const env = makeEnv();
  const a = await newAccount(env);
  const tool = tools(env, a.key);
  const patched = await call(env, "PATCH", `/account/${a.id}/channels/${a.channelId}`, { secret: a.secret, json: { group: true } });
  check("通道设成群组", patched.status === 200, patched.text);
  const before = apns.length;
  let res = await tool("ask", { question: "大家投个票？", options: ["A", "B"], wait: 0 });
  check("★ 群组通道上 ask → isError，说明群组只接收消息、改用 notify，什么都没推", res.isError === true && text(res).includes("群组只接收消息") && text(res).includes("notify") && apns.length === before, text(res));
  res = await tool("notify", { title: "群通知" });
  check("群组通道上 notify 照常", res.isError === undefined && lastPush().alert.title === "群通知", text(res));
  res = await tool("check", { id: "x" });
  check("群组通道上 check 照常（只有按钮和认领）", res.isError === undefined && res.structuredContent?.responded === false && text(res).includes("还没有人点按钮或认领"), text(res));

  // 换个工具也发不起群投票：notify 透传的「只回报」按钮加上 check 按人列出谁点了什么，就是 ask 不让做的事
  res = await tool("notify", { title: "上线吗", id: "vote", actions: [{ type: "http", label: "赞成" }, { type: "http", label: "反对" }] });
  check("★ 群组上 notify 带只回报按钮：照推、按钮去掉，warnings 里说群组只接收消息", res.isError === undefined && lastPush().alert.title === "上线吗" && lastPush().sent.actions === undefined && lastPush().sent.act_sig === undefined && warned(res, "群组只接收消息") && text(res).includes("赞成"), `${JSON.stringify(lastPush().sent)} ${text(res)}`);
  res = await tool("notify", { title: "看看", actions: [{ type: "open", label: "打开", url: "https://example.com/x" }, { type: "copy", label: "单号", value: "SF1" }, { type: "http", label: "重启", url: "https://example.com/restart" }] });
  const kept = JSON.parse(lastPush().sent.actions ?? "[]").map((b) => `${b.t}:${b.l}`).join(",");
  check("群组上 notify：打开链接、复制的按钮留着，带地址的 http 也去掉（点按连同点的人一样记进回执）", res.isError === undefined && kept === "open:打开,copy:单号" && typeof lastPush().sent.act_sig === "string" && warned(res, "重启"), `${kept} ${text(res)}`);
  res = await tool("notify", { title: "说两句", actions: [{ type: "reply", label: "回一句" }] });
  check("群组上 notify：回一句也去掉", res.isError === undefined && lastPush().sent.actions === undefined && warned(res, "回一句"), `${JSON.stringify(lastPush().sent)} ${text(res)}`);
  check("群组拒绝 ask 的文字不再让 AI 用 notify 重造问题：说明群里的通知不带让成员选择的按钮", text(await tool("ask", { question: "q", options: ["a", "b"] })).includes("不带让成员做选择的按钮"));

  await tool("notify", { title: "磁盘快满了", id: "disk", repeat: 5 });
  res = await tool("resolve", { id: "disk" });
  check("群组上不带内容的 resolve：停了提醒，说明成员手机上还显示原来的认领人", res.isError === undefined && res.structuredContent?.repeat_stopped === true && text(res).includes("认领人"), text(res));
}

console.log("\n★ MCP 工具：发送令牌只碰得到自己推的消息");
{
  const env = makeEnv();
  const a = await newAccount(env);
  const made = await call(env, "POST", `/account/${a.id}/channels/${a.channelId}/tokens`, { secret: a.secret, json: { name: "编码助手" } });
  const token = made.json?.data?.value;
  check("新建发送令牌", typeof token === "string", made.text);
  const owner = tools(env, a.key);
  const agent = tools(env, token);
  await owner("notify", { title: "主人自己的", id: "mine", repeat: 5 });
  let res = await agent("notify", { title: "助手推的", id: "job" });
  const scoped = res.structuredContent?.id;
  check("★ 令牌推的 id 落在它自己的地盘（加了前缀）", typeof scoped === "string" && scoped !== "job" && scoped.endsWith("job") && lastPush().sent.id === scoped, text(res));
  res = await agent("retract", { id: "mine" });
  check("★ 令牌撤不了主人的消息：撤的是它自己地盘里的同名 id", lastPush().sent.delete === "1" && lastPush().sent.id !== "mine", JSON.stringify(lastPush().sent));
  res = await agent("resolve", { id: "mine" });
  check("★ 令牌停不了主人那条的重复提醒", repeatKeys(env).some((k) => k.endsWith(":mine")) && res.structuredContent?.repeat_stopped === false, text(res));
  res = await agent("check", { id: "job" });
  check("令牌 check 自己的消息：原来的 id 也认", res.isError === undefined && res.structuredContent?.id === scoped, text(res));
  res = await agent("ask", { question: "继续吗？", options: ["继续", "停"], wait: 0 });
  const askId = res.structuredContent?.id ?? "";
  check("令牌也能 ask（只回报按钮不用服务端代发）", res.isError === undefined && /^~[^~]+~ask-/.test(askId), text(res));
  await tap(env, a, lastPush().sent, 0);
  res = await agent("check", { id: askId });
  check("★ 令牌 check 自己的 ask：拿到答案", res.structuredContent?.answer === "继续", text(res));
}

console.log("\n★ mcptools：纯函数");
{
  const m = await load("mcptools");
  const at = Date.UTC(2026, 11, 2, 8, 0, 0);
  const id = m.newAskId(at);
  check("ask 的 id 里记着发出时刻（令牌前缀也认）", m.askSentAt(id, at + 1000) === at && m.askSentAt(`~abcdefgh~${id}`, at) === at, id);
  check("不是 ask 的 id、时刻不像话 → undefined", m.askSentAt("job-1", at) === undefined && m.askSentAt("ask-zzzzzzzzzzz-abcd", at) === undefined);
  const actions = [
    { type: "http", label: "B", by: "x", at: 5 },
    { type: "http", label: "A", by: "y", at: 3 },
    { type: "http", label: "Z", by: "z", at: 1 },
  ];
  check("answerOf：取最后点的一次（改选跟着手机上的走）、只认选项里的", m.answerOf({ actions }, ["A", "Z"])?.label === "A" && m.answerOf({ actions })?.label === "B");
  check("answerOf：没有回执 → null", m.answerOf(null) === null);
  check("changedFrom：改选前点的那个；没改选过 → undefined", m.changedFrom({ actions }, m.answerOf({ actions })) === "A" && m.changedFrom({ actions: [actions[0]] }, actions[0]) === undefined && m.changedFrom(null, null) === undefined);
  check("changedFrom：同一个选项点两次不算改选", m.changedFrom({ actions: [{ type: "http", label: "A", by: "x", at: 1 }, { type: "http", label: "A", by: "x", at: 2 }] }, { type: "http", label: "A", by: "x", at: 2 }) === undefined);
  const groupParams = { title: "t", actions: JSON.stringify([{ type: "open", label: "看", url: "https://example.com/x" }, { type: "http", label: "赞成" }]) };
  check("withoutGroupChoices：去掉 http、留下打开链接，返回去掉的按钮名", m.withoutGroupChoices(groupParams).join() === "赞成" && JSON.parse(groupParams.actions).length === 1);
  const onlyChoices = { title: "t", actions: "赞成; 反对" };
  check("withoutGroupChoices：只剩不下按钮 → 整个 actions 去掉；没按钮、写错的不动", m.withoutGroupChoices(onlyChoices).length === 2 && onlyChoices.actions === undefined && m.withoutGroupChoices({ title: "t" }).length === 0 && m.withoutGroupChoices({ title: "t", actions: "[bad" }).length === 0);
  const ask = (extra) => m.askParams({ question: "q", options: ["a", "b"], ...extra });
  check("askParams：unlock 默认 true，false / 0 / \"false\" 关掉", ask({}).unlock === true && ask({ unlock: false }).unlock === false && ask({ unlock: 0 }).unlock === false && ask({ unlock: "false" }).unlock === false && ask({ unlock: true }).unlock === true);
  check("askPush：给了 detail，正文第一行仍是选项", m.askPush({ ...ask({ detail: "说明" }) }, "ask-x").body === "a / b\n说明");
  const n = m.notifyParams({ title: "t", level: "critical", Level: "critical" });
  check("notifyParams：critical 降级、换写法的同名参数忽略", n.params?.level === "timeSensitive" && n.warnings.some((w) => w.includes("Level")), JSON.stringify(n));
  check("notifyParams：没有内容 → problem", "problem" in m.notifyParams({ level: "active" }));
  check("notifyParams：__proto__ 这类名字当不认识", m.notifyParams(JSON.parse('{"title":"t","__proto__":{"x":1}}')).warnings?.some((w) => w.includes("__proto__")));
  check("askParams：wait 超过 45 收到 45，默认 active", m.askParams({ question: "q", options: ["a", "b"], wait: 300 }).wait === 45 && m.askParams({ question: "q", options: ["a", "b"] }).level === "active");
}

finish();
