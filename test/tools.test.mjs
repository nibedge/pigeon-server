/**
 * 加密推送工具的测试。App 那边用同一组向量核对（Tests/main.swift）——
 * 发送端和接收端只要有一边对格式的理解不同，消息就是一串解不开的乱码。
 */
import { spawn, spawnSync } from "node:child_process";
import { createDecipheriv, hkdfSync } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { MAX_AGE_MS, problemsOf } from "../scripts/check-live.mjs";
import { decodeKey, encrypt, failedBeforeSending, fallbackUrl } from "../tools/pigeon-send.mjs";

let failures = 0;
function check(label, cond, detail = "") {
  if (cond) console.log(`  ✓ ${label}`);
  else {
    failures++;
    console.log(`  ✗ ${label}${detail ? `  → ${detail}` : ""}`);
  }
}

console.log("\n密钥");
const keyText = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8";
const key = decodeKey(keyText);
check("base64url 解出 32 字节", key.length === 32 && key[0] === 0 && key[31] === 31);
check("标准 base64 也认", decodeKey(key.toString("base64")).equals(key));
let threw = false;
try { decodeKey("short"); } catch { threw = true; }
check("长度不对直接拒绝", threw);

console.log("\n加密");
const iv = Buffer.from(Array.from({ length: 12 }, (_, i) => 0xa0 + i));
const content = { title: "磁盘满了", body: "剩余 3%", tags: "warning" };
const sealed = encrypt(content, key, iv);
check("iv 原样带出", sealed.iv === iv.toString("base64"));
const raw = Buffer.from(sealed.ciphertext, "base64");
const decipher = createDecipheriv("aes-256-gcm", key, iv);
decipher.setAuthTag(raw.subarray(raw.length - 16));
const plain = Buffer.concat([decipher.update(raw.subarray(0, raw.length - 16)), decipher.final()]).toString("utf8");
check("往返解密一致", JSON.parse(plain).title === "磁盘满了" && JSON.parse(plain).tags === "warning");
check("★ 密文里看不到明文", !raw.toString("utf8").includes("磁盘"));
check("随机 nonce：同一条内容两次加密结果不同", encrypt(content, key).ciphertext !== encrypt(content, key).ciphertext);
const tampered = Buffer.from(raw); tampered[0] ^= 1;
let rejected = false;
try {
  const d = createDecipheriv("aes-256-gcm", key, iv);
  d.setAuthTag(tampered.subarray(tampered.length - 16));
  Buffer.concat([d.update(tampered.subarray(0, tampered.length - 16)), d.final()]);
} catch { rejected = true; }
check("★ 密文被改动一个比特就解不开（GCM 认证）", rejected);

const channelKey = Buffer.from(hkdfSync("sha256", Buffer.alloc(32, 0x42), "pigeon-e2e-v1", "channel:chanTEST01", 32));
console.log(`VECTOR ${JSON.stringify({ ciphertext: sealed.ciphertext, iv: sealed.iv, hkdf: channelKey.toString("hex") })}`);

// 命令行：原先不认识的参数照单全收、发的时候悄悄丢掉 —— --repeat 5 没生效、拼错的 --titel 也不报错
console.log("\n命令行参数");
const tool = fileURLToPath(new URL("../tools/pigeon-send.mjs", import.meta.url));
/** 真的跑一遍这个脚本（--dry-run 不联网），拿退出码和输出 */
const cli = (args, env = {}) => {
  const r = spawnSync(process.execPath, [tool, ...args], { encoding: "utf8", env: { ...process.env, PIGEON_KEY: "", ...env } });
  let json = null;
  try {
    json = JSON.parse(r.stdout);
  } catch {
    // 出错时没有 JSON
  }
  return { code: r.status, out: r.stdout, err: r.stderr, json };
};
const URL_ = "https://nfo.im/KEY";

const typo = cli([URL_, "--key", keyText, "--titel", "磁盘满了", "--dry-run"]);
check("★ 拼错的参数（--titel）→ 退出码 2", typo.code === 2, `${typo.code} ${typo.err}`);
check("★ 报错说出是哪个参数，并猜到想写的是 --title", typo.err.includes("--titel") && typo.err.includes("--title"), typo.err);
check("报错时什么也不输出到 stdout", typo.out === "");

const full = cli([URL_, "--key", keyText, "--title", "磁盘满了", "--body", "剩余 3%", "--repeat", "5", "--isArchive", "0", "--id", "disk-1", "--level", "timeSensitive", "--dry-run"]);
check("正常参数照常跑（退出码 0）", full.code === 0, full.err);
check("★ --repeat 不再被丢掉：明文带出去", full.json?.repeat === "5", full.out);
check("★ --isArchive 明文带出去", full.json?.isArchive === "0", full.out);
check("id、level 照旧明文", full.json?.id === "disk-1" && full.json?.level === "timeSensitive");
check("★ 标题正文仍在密文里，明文里没有", Boolean(full.json?.ciphertext) && !full.out.includes("磁盘") && full.json?.title === undefined);
const opened = (() => {
  const raw = Buffer.from(full.json.ciphertext, "base64");
  const d = createDecipheriv("aes-256-gcm", key, Buffer.from(full.json.iv, "base64"));
  d.setAuthTag(raw.subarray(raw.length - 16));
  return JSON.parse(Buffer.concat([d.update(raw.subarray(0, raw.length - 16)), d.final()]).toString("utf8"));
})();
check("解开密文就是标题和正文", opened.title === "磁盘满了" && opened.body === "剩余 3%" && opened.repeat === undefined, JSON.stringify(opened));

check("参数名不分大小写（--isarchive）", cli([URL_, "--key", keyText, "--body", "b", "--isarchive", "0", "--dry-run"]).json?.isArchive === "0");

const sealOpen = (json) => {
  const raw = Buffer.from(json.ciphertext, "base64");
  const d = createDecipheriv("aes-256-gcm", key, Buffer.from(json.iv, "base64"));
  d.setAuthTag(raw.subarray(raw.length - 16));
  return JSON.parse(Buffer.concat([d.update(raw.subarray(0, raw.length - 16)), d.final()]).toString("utf8"));
};
const rich = cli([URL_, "--key", keyText, "--body", "b", "--image", "https://x.example/y.png", "--icon", "https://x.example/i.png", "--copy", "482913",
  "--autoCopy", "1", "--sound_url", "https://tts.example/a.mp3", "--call", "1", "--ttl", "600", "--action", "alert", "--dry-run"]);
const richSealed = rich.json ? sealOpen(rich.json) : {};
check("★ --image --icon --copy --autoCopy --soundUrl 一起加密进密文（App 接上了），明文里看不到", rich.code === 0 && richSealed.image === "https://x.example/y.png" &&
  richSealed.icon === "https://x.example/i.png" && richSealed.copy === "482913" && richSealed.autoCopy === "1" && richSealed.sound_url === "https://tts.example/a.mp3" &&
  !rich.out.includes("x.example") && !rich.out.includes("482913"), rich.err + JSON.stringify(richSealed));
check("★ 链接铃声在密文里叫 sound_url（和 payload 顶层一致）", richSealed.soundUrl === undefined && richSealed.sound_url !== undefined);
check("★ --call --ttl --action 明文带出去（服务端投递要用）", rich.json?.call === "1" && rich.json?.ttl === "600" && rich.json?.action === "alert" && richSealed.call === undefined);
const badged = cli([URL_, "--key", keyText, "--body", "b", "--badge", "0", "--dry-run"]);
const badgedSealed = badged.json ? sealOpen(badged.json) : {};
check("★ --badge 加密进密文（0 也带上：清掉图标上的数字），明文里没有", badged.code === 0 && badgedSealed.badge === "0" && badged.json?.badge === undefined,
  badged.err + JSON.stringify(badged.json));
const badBadge = cli([URL_, "--key", keyText, "--body", "b", "--badge", "-1", "--dry-run"]);
check("--badge 不是不小于 0 的整数 → 退出码 2", badBadge.code === 2 && badBadge.err.includes("--badge"), badBadge.err);
const httpImage = cli([URL_, "--key", keyText, "--body", "b", "--image", "http://x.example/y.png", "--dry-run"]);
check("★ 图片不是 https → 退出码 2：服务端看不到密文，替不了你检查", httpImage.code === 2 && httpImage.err.includes("--image") && httpImage.err.includes("https"), httpImage.err);
const mdOnly = cli([URL_, "--key", keyText, "--markdown", "**磁盘满了**", "--dry-run"]);
const mdSealed = mdOnly.json ? sealOpen(mdOnly.json) : {};
check("★ 只给 --markdown：密文里正文也放一份，旧版 App 有字可看", mdOnly.code === 0 && mdSealed.markdown === "**磁盘满了**" && mdSealed.body === "**磁盘满了**", mdOnly.err + JSON.stringify(mdSealed));
const stray = cli([URL_, "--key", keyText, "--body", "磁盘", "满了", "--dry-run"]);
check("多出来的参数（值里有空格没加引号）→ 退出码 2", stray.code === 2 && stray.err.includes("满了") && stray.err.includes("引号"), stray.err);
const dangling = cli([URL_, "--key", keyText, "--body", "b", "--repeat"]);
check("参数后面少了值 → 退出码 2", dangling.code === 2 && dangling.err.includes("--repeat"), dangling.err);
check("没给正文 → 退出码 2 并打印用法", cli([URL_, "--key", keyText, "--dry-run"]).code === 2);

const viaEnv = cli([URL_, "--body", "b", "--dry-run"], { PIGEON_KEY: keyText });
check("密钥可以放在环境变量 PIGEON_KEY 里", viaEnv.code === 0 && Boolean(viaEnv.json?.ciphertext), viaEnv.err);

const retract = cli([URL_, "--delete", "--id", "disk-1", "--dry-run"]);
check("★ 撤回：只发 id 和 delete，不用密钥、没有密文", retract.code === 0 && JSON.stringify(retract.json) === JSON.stringify({ id: "disk-1", delete: "1" }), retract.out + retract.err);
check("撤回没带 id → 退出码 2", cli([URL_, "--delete", "--dry-run"]).code === 2);
check("撤回还带着内容 → 退出码 2（内容不会被发出去，别让人以为发了）", cli([URL_, "--delete", "--id", "x", "--title", "t", "--dry-run"]).code === 2);
check("--help 打印用法、退出码 0", (() => { const h = cli(["--help"]); return h.code === 0 && h.out.includes("用法"); })());

console.log("\n官方服务的备用入口（src/entrances.ts、pigeon.sh、pigeon-send.mjs、App 里同一个值）");
{
  const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
  const entrances = read("../src/entrances.ts");
  const wrapper = read("../tools/pigeon.sh");
  const sender = read("../tools/pigeon-send.mjs");
  const server = {
    origin: /export const OFFICIAL_ORIGIN = "([^"]*)"/.exec(entrances)?.[1],
    backup: /export const OFFICIAL_BACKUP_ORIGIN: string = "([^"]*)"/.exec(entrances)?.[1],
  };
  const sh = { origin: /^OFFICIAL_ORIGIN=(\S*)$/m.exec(wrapper)?.[1], backup: /^OFFICIAL_BACKUP=(\S*)$/m.exec(wrapper)?.[1] };
  const mjs = { origin: /^const OFFICIAL_ORIGIN = "([^"]*)";$/m.exec(sender)?.[1], backup: /^const OFFICIAL_BACKUP = "([^"]*)";$/m.exec(sender)?.[1] };
  check("读出了三处的主地址和备用入口", server.origin !== undefined && server.backup !== undefined && sh.origin !== undefined && sh.backup !== undefined && mjs.origin !== undefined && mjs.backup !== undefined,
    JSON.stringify({ server, sh, mjs }));
  check("★ 三处写的是同一个主地址、同一个备用入口", JSON.stringify(server) === JSON.stringify(sh) && JSON.stringify(server) === JSON.stringify(mjs), JSON.stringify({ server, sh, mjs }));
  check("备用入口要么没开通，要么是只到域名的 https、不是主地址", server.backup === "" || (/^https:\/\/[a-z0-9.-]+$/.test(server.backup) && server.backup !== server.origin), server.backup);
  // App 的 ServiceRegion.backup 也要一起填（同一个仓库里有 ios/ 时才核对）
  const swiftPath = new URL("../../ios/Pigeon/Core/ServiceRegion.swift", import.meta.url);
  if (existsSync(swiftPath)) {
    const swift = readFileSync(swiftPath, "utf8");
    const app = /var backup: String\? \{[\s\S]*?case \.global: return (nil|"[^"]*")/.exec(swift)?.[1];
    check("★ App 里写的备用入口和服务端一致", app === (server.backup ? `"${server.backup}"` : "nil"), String(app));
  }

  check("没开通、没指定时：官方主地址也不换", fallbackUrl("https://nfo.im/KEY", {}) === (server.backup ? `${server.backup}/KEY` : undefined));
  check("★ PIGEON_SERVER_FALLBACK：只换来源，路径和查询照旧", fallbackUrl("https://push.example/KEY/标题?x=1", { PIGEON_SERVER_FALLBACK: "https://b.example/" }) === "https://b.example/KEY/%E6%A0%87%E9%A2%98?x=1");
  check("自建的地址没指定就不换", fallbackUrl("https://push.example/KEY", {}) === undefined);
  check("备用地址就是主地址：不换", fallbackUrl("https://b.example/KEY", { PIGEON_SERVER_FALLBACK: "https://b.example" }) === undefined);
  let refused = "";
  try { fallbackUrl("https://push.example/KEY", { PIGEON_SERVER_FALLBACK: "http://b.example" }); } catch (err) { refused = err.message; }
  check("★ 备用地址不是 https：拒绝（推送地址就是凭据）", refused.includes("https"), refused);

  const fail = (code, message = code) => new TypeError("fetch failed", { cause: Object.assign(new Error(message), { code }) });
  check("★ 域名解析不了、拒绝连接、连接超时、证书不对：请求没发出去，可以换", ["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "UND_ERR_CONNECT_TIMEOUT", "CERT_HAS_EXPIRED", "ERR_TLS_CERT_ALTNAME_INVALID"].every((c) => failedBeforeSending(fail(c))));
  check("★ 连上以后才断（对方关了连接、连接被重置）：不换，免得推两条", !failedBeforeSending(fail("UND_ERR_SOCKET", "other side closed")) && !failedBeforeSending(fail("ECONNRESET", "read ECONNRESET")));
  check("TLS 握手时就被掐断：换", failedBeforeSending(fail("ECONNRESET", "Client network socket disconnected before secure TLS connection was established")));
  check("别的错误不换", !failedBeforeSending(new Error("boom")) && !failedBeforeSending(undefined));

  // 真的跑一遍两个工具：主地址是一个关掉的端口（拒绝连接），备用地址是本地起的服务
  const got = [];
  let status = 200;
  const backup = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    got.push({ method: req.method, url: req.url, auth: req.headers.authorization, body: Buffer.concat(chunks).toString() });
    res.writeHead(status, { "content-type": "application/json" });
    res.end(status === 200 ? '{"code":200,"message":"success"}' : '{"code":503,"message":"服务暂时不可用"}');
  });
  await new Promise((resolve) => backup.listen(0, "127.0.0.1", resolve));
  const backupUrl = `http://127.0.0.1:${backup.address().port}`;
  const closed = http.createServer();
  await new Promise((resolve) => closed.listen(0, "127.0.0.1", resolve));
  const deadUrl = `http://127.0.0.1:${closed.address().port}`;
  await new Promise((resolve) => closed.close(resolve));

  const run = (cmd, args, env) => new Promise((resolve) => {
    const child = spawn(cmd, args, { env: { PATH: process.env.PATH, HOME: tmpdir(), ...env } });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("close", (code) => resolve({ code, out, err }));
    child.stdin.end();
  });
  const wrapperPath = fileURLToPath(new URL("../tools/pigeon.sh", import.meta.url));

  let r = await run("/bin/sh", [wrapperPath, "send", "主地址不通"], { PIGEON_SERVER: deadUrl, PIGEON_SERVER_FALLBACK: backupUrl, PIGEON_KEY: "testKey_123456" });
  check("★ pigeon.sh：主地址拒绝连接，换备用入口送到，key 照旧在 Authorization 里", r.code === 0 && got.length === 1 && got[0].auth === "Bearer testKey_123456" && got[0].body.includes("%E4%B8%BB"), `${r.code} ${r.err} ${JSON.stringify(got)}`);
  check("pigeon.sh：说了一句换到了备用入口", r.err.includes("备用入口"), r.err);
  r = await run("/bin/sh", [wrapperPath, "send", "主地址不通"], { PIGEON_SERVER: deadUrl, PIGEON_KEY: "testKey_123456" });
  check("pigeon.sh：没有备用地址时照旧报连不上（退出码 1）", r.code === 1 && got.length === 1 && r.err.includes("推送失败"), `${r.code} ${r.err}`);
  r = await run("/bin/sh", [wrapperPath, "send", "x"], { PIGEON_SERVER: deadUrl, PIGEON_SERVER_FALLBACK: "http://b.example", PIGEON_KEY: "testKey_123456" });
  check("★ pigeon.sh：备用地址不是 https → 退出码 2，什么也不发", r.code === 2 && r.err.includes("https") && got.length === 1, `${r.code} ${r.err}`);
  status = 503;
  const before = got.length;
  r = await run("/bin/sh", [wrapperPath, "send", "x"], { PIGEON_SERVER: backupUrl, PIGEON_SERVER_FALLBACK: deadUrl, PIGEON_KEY: "testKey_123456" });
  check("★ pigeon.sh：主地址回了 503：不换备用入口（同一套后端说的话）", r.code === 1 && !r.err.includes("备用入口") && got.length > before, `${r.code} ${r.err}`);
  check("pigeon.sh：主地址回 503 照旧在主地址上一共试三次（有备用入口时 curl 不自己重试，由脚本补上）", got.length - before === 3, String(got.length - before));
  status = 200;

  // 假的 curl：记下每次拿到的配置，按第几次回结果。看得到 curl 自己重试时藏起来的那几次
  {
    const fake = mkdtempSync(join(tmpdir(), "pigeon-fake-curl-"));
    writeFileSync(join(fake, "curl"), [
      "#!/bin/sh",
      'n=$(($(cat "$FAKE_DIR/count" 2>/dev/null || echo 0) + 1))',
      'echo "$n" > "$FAKE_DIR/count"',
      'cat > "$FAKE_DIR/config.$n"',
      'eval "$(printf %s "$FAKE_PLAN" | sed -n "${n}p")"',
      "",
    ].join("\n"));
    chmodSync(join(fake, "curl"), 0o755);
    const fakeRun = async (plan, env) => {
      for (const name of readdirSync(fake)) if (name !== "curl") rmSync(join(fake, name));
      const result = await run("/bin/sh", [wrapperPath, "send", "x"], {
        PATH: `${fake}:${process.env.PATH}`, FAKE_DIR: fake, FAKE_PLAN: plan.join("\n"), PIGEON_KEY: "testKey_123456", ...env,
      });
      const count = Number(existsSync(join(fake, "count")) ? readFileSync(join(fake, "count"), "utf8").trim() : 0);
      const configs = Array.from({ length: count }, (_, i) => readFileSync(join(fake, `config.${i + 1}`), "utf8"));
      return { ...result, configs };
    };
    const urlOf = (config) => /^url = "([^"]*)"/m.exec(config)?.[1] ?? "";
    const retryOf = (config) => /^retry = (\d+)$/m.exec(config)?.[1];
    const SENT_THEN_TIMEOUT = "printf '\\n000 0.512'; exit 28";
    const CONNECT_TIMEOUT = "printf '\\n000 0.000'; exit 28";
    const OK = "printf '{\"code\":200}\\n200 0.100'; exit 0";

    let f = await fakeRun([SENT_THEN_TIMEOUT, CONNECT_TIMEOUT, CONNECT_TIMEOUT], { PIGEON_SERVER: "https://p.example", PIGEON_SERVER_FALLBACK: "https://b.example" });
    check(
      "★ pigeon.sh：有备用入口时主地址先只试一次（retry = 0）；发出去之后才超时、再试时连接超时：不换备用入口（免得推两条）",
      f.configs.length === 2 && f.configs.every((c) => urlOf(c).startsWith("https://p.example/")) && retryOf(f.configs[0]) === "0" && retryOf(f.configs[1]) === "1" && f.code === 1 && !f.err.includes("备用入口"),
      `${f.code} ${f.configs.map((c) => `${urlOf(c)} retry=${retryOf(c)}`).join(" | ")} ${f.err}`,
    );
    f = await fakeRun([CONNECT_TIMEOUT, OK], { PIGEON_SERVER: "https://p.example", PIGEON_SERVER_FALLBACK: "https://b.example" });
    check(
      "★ pigeon.sh：主地址一上来就连接超时：不在主地址上白等三轮，直接换备用入口（照常重试）",
      f.code === 0 && f.configs.length === 2 && urlOf(f.configs[1]).startsWith("https://b.example/") && retryOf(f.configs[1]) === "2",
      `${f.code} ${f.configs.map((c) => `${urlOf(c)} retry=${retryOf(c)}`).join(" | ")} ${f.err}`,
    );
    f = await fakeRun([OK], { PIGEON_SERVER: "https://p.example" });
    check("pigeon.sh：没有备用入口时 curl 配置照旧（retry = 2，只发一次）", f.code === 0 && f.configs.length === 1 && retryOf(f.configs[0]) === "2", `${f.code} ${f.err}`);
    rmSync(fake, { recursive: true, force: true });
  }

  const senderPath = fileURLToPath(new URL("../tools/pigeon-send.mjs", import.meta.url));
  const sent = got.length;
  r = await run(process.execPath, [senderPath, `${deadUrl}/KEY123`, "--key", keyText, "--title", "主地址不通"], { PIGEON_SERVER_FALLBACK: backupUrl });
  check("★ pigeon-send：主地址拒绝连接，换备用入口送到，路径（推送 key）照旧", r.code === 0 && got.length === sent + 1 && got.at(-1).url === "/KEY123" && JSON.parse(got.at(-1).body).ciphertext, `${r.code} ${r.err}`);
  r = await run(process.execPath, [senderPath, `${deadUrl}/KEY123`, "--key", keyText, "--title", "x"], {});
  check("pigeon-send：没有备用地址时说清楚连不上，退出码 1（不再甩一屏堆栈）", r.code === 1 && r.err.startsWith("推送失败") && got.length === sent + 1, `${r.code} ${r.err}`);
  status = 503;
  r = await run(process.execPath, [senderPath, `${backupUrl}/KEY123`, "--key", keyText, "--title", "x"], { PIGEON_SERVER_FALLBACK: deadUrl });
  check("★ pigeon-send：主地址回 503：不换", r.code === 1 && !r.err.includes("备用入口") && r.out.startsWith("503"), `${r.code} ${r.out} ${r.err}`);
  backup.close();
}

console.log("\n从外面看线上（scripts/check-live.mjs）");
{
  const now = 1_800_000_000_000;
  const fresh = now - 3 * 60_000;
  const stale = now - (MAX_AGE_MS + 60_000);
  const info = { last_sweep_at: fresh, last_reminder_sweep_at: fresh, apns_ok_at: fresh };
  check("都在动：没问题", problemsOf(info, now).length === 0);
  check("★ 监控巡检停了：报出来", problemsOf({ ...info, last_sweep_at: stale }, now).some((p) => p.includes("监控巡检停了")));
  check("★ 重复提醒巡检停了：报出来", problemsOf({ ...info, last_reminder_sweep_at: stale }, now).some((p) => p.includes("重复提醒巡检停了")));
  check("★ APNs 探测好久没通过：报出来", problemsOf({ ...info, apns_ok_at: stale }, now).some((p) => p.includes("APNs 不通")));
  check("还没探过（刚上线）：不算问题", problemsOf({ ...info, apns_ok_at: null }, now).length === 0);
  check("/info 缺字段：报出来", problemsOf({}, now).length === 2);
}

console.log(failures === 0 ? "\n全部通过\n" : `\n${failures} 项失败\n`);
process.exit(failures === 0 ? 0 : 1);
