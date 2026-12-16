/**
 * 群组邀请页：认出应用内的浏览器并提示换到 Safari、显示群主、「复制完整邀请链接」的脚本（在假的 DOM 里跑）。
 *
 * 直接调 Worker 的 fetch，KV 放内存里，APNs 换成截获请求的假 fetch（见 web-harness.mjs）。
 * 由 npm run test:web 在同一次构建之后运行。
 */
import { createHash } from "node:crypto";
import { inAppBrowser, INVITE_SCRIPT } from "../.test-build/s3web/invite.mjs";
import { call, makeEnv, makeGroup, plain } from "./web-harness.mjs";

let failures = 0;
function check(label, cond, detail = "") {
  if (cond) console.log(`  ✓ ${label}`);
  else {
    failures++;
    console.log(`  ✗ ${label}${detail ? `  → ${detail}` : ""}`);
  }
}

// ── 邀请页 ──────────────────────────────────────────────────────────

const UA = {
  safari: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1",
  chromeIos: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/126.0 Mobile/15E148 Safari/604.1",
  inApp: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 SomeChat/8.0.49 NetType/WIFI Language/zh_CN",
  inAppIpad: "Mozilla/5.0 (iPad; CPU OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 SomeWork/7.1",
  android: "Mozilla/5.0 (Linux; Android 14; Pixel 8; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/126.0 Mobile Safari/537.36",
  mac: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15",
};

console.log("\n★ 邀请页：认出应用内的浏览器");
{
  check("iPhone Safari → 不是", !inAppBrowser(UA.safari));
  check("iPhone 上的其他浏览器（带 Safari/）→ 不是", !inAppBrowser(UA.chromeIos));
  check("★ 聊天软件里的网页视图（没有 Safari/）→ 是", inAppBrowser(UA.inApp));
  check("iPad 上的网页视图 → 是", inAppBrowser(UA.inAppIpad));
  check("安卓、Mac、空 UA → 不是", !inAppBrowser(UA.android) && !inAppBrowser(UA.mac) && !inAppBrowser(""));

  const env = makeEnv();
  const g = await makeGroup(env, "值班群");
  const inside = await call(env, "GET", `/i/${g.code}`, { headers: { "user-agent": UA.inApp } });
  check("★ 应用内打开 → 顶部提示「在 Safari 中打开」", inside.status === 200 && plain(inside.text).includes("选「在 Safari 中打开」"), inside.text.slice(0, 200));
  const safari = await call(env, "GET", `/i/${g.code}`, { headers: { "user-agent": UA.safari } });
  check("Safari 打开 → 没有这行提示", safari.status === 200 && !safari.text.includes("在 Safari 中打开"));
  check("★ 显示群主是谁", plain(safari.text).includes("由 老王 创建"));
  check("有「复制完整邀请链接」按钮（没脚本时藏着）", /<button type="button" class="copy" id="copy" hidden>复制完整邀请链接<\/button>/.test(safari.text));
  check("加密群的提醒默认藏着，有密钥时由脚本显示", /<p class="e2e" id="e2e" hidden>/.test(safari.text));
  // 各版本的 App 都要找得到：1.0、1.1 在「群组」页（1.0 直接摆着「加入群组」按钮，1.1 收进它右上角的 ＋），
  // 之后「群组」页拿掉了，收进「消息」页右上角的 ＋。说明以按钮的名字为准，入口按新旧版各交代一句 ——
  // 只写「群组」页的话，新版的人找不到；只写「消息」页的 ＋，旧版的人找不到
  check("★ 手动加入的说明以「加入群组」这个名字为准", plain(safari.text).includes("在 Pigeon 里点「加入群组」"));
  check("★ 新版的入口：「消息」页右上角的 ＋", plain(safari.text).includes("新版在「消息」页右上角的 ＋ 里"));
  check("★ 旧版的入口也交代了：「群组」页", plain(safari.text).includes("旧版在「群组」页"));
  check("不再只把人送去「群组」页", !plain(safari.text).includes("「群组」页里点"));
  const english = await call(env, "GET", `/i/${g.code}?lang=en`, { headers: { "user-agent": UA.safari } });
  check("英文页同样以 Join Group 为准，新旧入口都交代", english.status === 200 && ["tap Join Group", "top-right corner of Messages", "on the Groups tab"].every((s) => plain(english.text).includes(s)), plain(english.text).slice(0, 400));
  const csp = safari.headers.get("content-security-policy") ?? "";
  const scripts = [...safari.text.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  const hash = (s) => `'sha256-${createHash("sha256").update(s, "utf8").digest("base64")}'`;
  check("改过的脚本仍按哈希放行", scripts.length === 1 && csp.includes(hash(scripts[0])) && scripts[0] === INVITE_SCRIPT, csp);
  // 名字按 base64 存，免得这条检查本身把名字带进仓库（同 push.test.mjs 的 FORBIDDEN_NAMES）
  const names = ["TWljcm9NZXNzZW5nZXI=", "TGFyaw==", "RmVpc2h1", "RGluZ1RhbGs=", "5b6u5L+h", "6aOe5Lmm", "6ZKJ6ZKJ"]
    .map((b64) => Buffer.from(b64, "base64").toString("utf8").toLowerCase());
  const lowered = inside.text.toLowerCase();
  check("页面上没有别家软件的名字", !names.some((name) => lowered.includes(name)));
}

/** 在假的 DOM 里跑一遍邀请页的脚本 */
function runInviteScript({ hash = "", search = "", clipboard, execCommand = () => false }) {
  const listeners = {};
  const appended = [];
  const els = {
    open: { href: "pigeon://invite?c=ABCD2345" },
    e2e: { hidden: true },
    copied: { textContent: "" },
    copy: { hidden: true, addEventListener: (type, fn) => (listeners[type] = fn) },
  };
  const document = {
    getElementById: (id) => els[id],
    createElement: () => ({ style: {}, value: "", setAttribute() {}, select() {}, setSelectionRange() {} }),
    body: { appendChild: (el) => appended.push(el), removeChild: (el) => appended.splice(appended.indexOf(el), 1) },
    execCommand,
  };
  const location = { hash, search, origin: "https://nfo.im", pathname: "/i/ABCD2345", href: `https://nfo.im/i/ABCD2345${search}${hash}` };
  const navigator = clipboard ? { clipboard } : {};
  new Function("document", "location", "navigator", INVITE_SCRIPT)(document, location, navigator);
  return { els, click: () => listeners.click?.(), appended };
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

console.log("\n★ 邀请页脚本：复制完整链接");
{
  const k = "A".repeat(43);
  const written = [];
  const a = runInviteScript({ hash: `#k=${k}`, search: "?from=chat", clipboard: { writeText: async (t) => written.push(t) } });
  check("有脚本就露出复制按钮", a.els.copy.hidden === false);
  check("密钥照旧转交给「用信鸽打开」", a.els.open.href === `pigeon://invite?c=ABCD2345&k=${k}`);
  check("带密钥 → 显示加密群的提醒", a.els.e2e.hidden === false);
  a.click();
  await settle();
  check("★ 复制的是路径 + #k，聊天软件加的参数去掉", written[0] === `https://nfo.im/i/ABCD2345#k=${k}`, written[0]);
  check("复制成功后告诉人下一步去哪粘贴（新旧版的入口都说）", ["已复制", "「加入群组」", "「消息」页右上角的 ＋", "旧版在「群组」页"].every((s) => a.els.copied.textContent.includes(s)), a.els.copied.textContent);

  const b = runInviteScript({ clipboard: { writeText: async () => {} } });
  check("没有密钥：不显示加密提醒", b.els.e2e.hidden === true);
  const noKey = [];
  const b2 = runInviteScript({ clipboard: { writeText: async (t) => noKey.push(t) } });
  b2.click();
  await settle();
  check("没有密钥：复制的就是邀请页地址", noKey[0] === "https://nfo.im/i/ABCD2345", noKey[0]);

  let copiedText = null;
  const c = runInviteScript({ hash: `#k=${k}`, execCommand: (cmd) => cmd === "copy" && (copiedText = "ok") === "ok" });
  c.click();
  await settle();
  check("没有剪贴板接口 → 退回老办法复制", copiedText === "ok" && c.els.copied.textContent.includes("已复制") && c.appended.length === 0);

  const d = runInviteScript({
    hash: `#k=${k}`,
    clipboard: { writeText: async () => { throw new Error("denied"); } },
    execCommand: () => { throw new Error("nope"); },
  });
  d.click();
  await settle();
  check("★ 两种都不行 → 把完整链接摆出来让人手动复制", d.els.copied.textContent.includes(`https://nfo.im/i/ABCD2345#k=${k}`), d.els.copied.textContent);
}

// ── 连接 Pigeon 的网页 ───────────────────────────────────────────────

console.log("\n★ /connect：没装 App 时的说明页");
{
  const env = makeEnv();
  const query = "name=%E5%AE%B6%E9%87%8C%E7%9A%84NAS&state=s1&callback=https%3A%2F%2Fnas.example.com%2Fdone&icon=https%3A%2F%2Fnas.example.com%2Fi.png";
  const page = await call(env, "GET", `/connect?${query}`, { headers: { "user-agent": UA.safari } });
  check("★ → 200 页面，不缓存、不设 Cookie", page.status === 200 && page.headers.get("cache-control") === "no-store" && !page.headers.get("set-cookie") && (page.headers.get("content-type") ?? "").startsWith("text/html"));
  check("★ 写明是哪个工具", plain(page.text).includes("「家里的NAS」想给你发通知"), plain(page.text).slice(0, 200));
  check("★「用 Pigeon 打开」把查询串原样转给 pigeon://connect", page.text.includes(`href="pigeon://connect?${query.replaceAll("&", "&amp;")}"`), page.text.match(/href="pigeon:[^"]*"/)?.[0]);
  check("★ callback、icon 不渲染成链接或图片", !page.text.includes('href="https://nas.example.com') && !/<img/i.test(page.text));
  check("没有脚本：CSP 按 script-src 'none'", !/<script/i.test(page.text) && /script-src 'none'/.test(page.headers.get("content-security-policy") ?? ""));
  check("有下载入口", plain(page.text).includes("Pigeon 还没装"));

  const hostile = await call(env, "GET", `/connect?name=%3Cimg%20src%3Dx%20onerror%3Dalert(1)%3E&callback=javascript%3Aalert(1)`);
  check("★ 名字里的标签转义后才显示（最多 20 个字）", hostile.status === 200 && !hostile.text.includes("<img src=x") && hostile.text.includes("<h1>「&lt;img src=x onerror=a」想给你发通知</h1>"), hostile.text.match(/<h1>.*<\/h1>/)?.[0]);
  check("★ javascript: 的 callback 只留在转给 App 的查询串里，不成为链接", !hostile.text.includes('href="javascript:'));
  const quote = await call(env, "GET", `/connect?state=a%22%3E%3Cb%3E`);
  check("查询串里的引号、尖括号出不了 href 属性", !quote.text.includes('"><b>') && quote.text.includes("pigeon://connect?state=a%22%3E%3Cb%3E"));
  const nameless = await call(env, "GET", "/connect");
  check("没写名字：照样给打开按钮", nameless.status === 200 && plain(nameless.text).includes("有个工具想给你发通知") && nameless.text.includes('href="pigeon://connect?"'));
  const en = await call(env, "GET", `/connect?${query}&lang=en`);
  check("?lang=en → 英文", plain(en.text).includes("“家里的NAS” wants to send you notifications") && en.headers.get("content-language") === "en");
  const inside = await call(env, "GET", `/connect?${query}`, { headers: { "user-agent": UA.inApp } });
  check("应用内的浏览器 → 提示换到 Safari", plain(inside.text).includes("在 Safari 中打开"));
  check("/connect 下面没有别的页面 → 404", (await call(env, "GET", "/connect/x")).status === 404);
  check("只接受 GET", (await call(env, "POST", "/connect")).status === 405);
  const aasa = await call(env, "GET", "/.well-known/apple-app-site-association");
  check("★ AASA 里有 /connect（装了 App 的手机直接进 App）", JSON.stringify(aasa.json?.applinks?.details?.[0]?.components ?? []).includes('"/connect"'), aasa.text);
}

console.log(failures === 0 ? "\n全部通过\n" : `\n${failures} 项失败\n`);
process.exit(failures === 0 ? 0 : 1);
