import { escapeHtml } from "./invite";
import type { SiteLanguage } from "./publicsite";

/**
 * 网页发送页：https://nfo.im/send#{推送 key}
 *
 * 给不写代码的人用。通道的创建者把这个链接发出去，拿到的人在浏览器里填好内容就能发一条通知，
 * 不必知道什么是 curl、什么是 webhook。
 *
 * key 放在 # 之后：浏览器从不把这一段发给服务器，页面本身是一份不含任何 key 的静态文件，
 * 可以放心缓存；访问日志、Referer 里也不会出现它。页面上的脚本读出 key，照常 POST 到 /{key}，
 * 和其他推送走同一条路（同样的策略、同样的报错），没有为网页开任何后门。
 *
 * 端到端加密：链接写成 /send#{推送 key}&k={通道加密密钥}，脚本在浏览器里用 WebCrypto 的 AES-GCM 把标题和内容加密好再发，
 * 格式和加密工具 pigeon-send 一样。密钥同样在 # 之后，服务器看不到；只收加密的通道也能用网页发。
 *
 * 不加载任何外部脚本：这一页手里握着推送凭据，多引一个第三方文件就多一个能把它带走的地方。
 * 中文、英文两版（看浏览器的语言，见 publicsite.ts siteLanguage），脚本是同一段，按 <html lang> 选文字。
 */
const SEND_TEXT = {
  zh: {
    title: "网页发送 — Pigeon",
    eyebrow: "网页发送",
    h1: "发一条通知",
    emptyWhy: "这个页面要配合一个发送链接使用，而你打开的地址里没有它。",
    emptyHow: "发送链接由通道的创建者提供：在 Pigeon App 里打开「通道设置 → 网页发送」，复制链接发给要发通知的人。",
    lede: "填好内容点「发送」，这个通道的接收者会立刻收到。",
    sealedNote: "🔒 内容会先在这个浏览器里加密，再发出去：服务器只经手密文。",
    titleLabel: "标题",
    optional: "（可选）",
    bodyLabel: "内容",
    level: "级别",
    normal: "普通",
    normalHint: "正常提醒",
    urgent: "重要",
    urgentHint: "时效性通知",
    send: "发送",
    leak: "拿到这个链接的人都能给这个通道发通知；链接泄露了，在 App 里「更换推送地址」即可作废。",
    plainNote: "从网页发出的内容不做端到端加密：它以明文经过服务器转交给 Apple。通道设了重复提醒时，会暂存到提醒结束（最长约 70 分钟）；发往个人通道、接收的设备开着「离线补收」时，会替那台设备暂存到它报告收到（最长 72 小时）。",
    sealedFoot: "链接里带着通道加密密钥（# 后面那段，服务器看不到）：标题和内容在浏览器里加密，Pigeon 和 Apple 都看不到原文。",
    help: "帮助",
    privacy: "隐私政策",
    terms: "使用条款",
    query: "",
  },
  en: {
    title: "Web Send — Pigeon",
    eyebrow: "WEB SEND",
    h1: "Send a notification",
    emptyWhy: "This page needs a send link, and the address you opened doesn’t include one.",
    emptyHow: "The channel owner can copy a send link in the Pigeon app under Channel Settings → Web Send.",
    lede: "Fill in the message and tap Send. Everyone on this channel gets it right away.",
    sealedNote: "🔒 Your message is encrypted in this browser before it’s sent. The server only sees ciphertext.",
    titleLabel: "Title",
    optional: "(optional)",
    bodyLabel: "Message",
    level: "Level",
    normal: "Normal",
    normalHint: "Regular alert",
    urgent: "Important",
    urgentHint: "Time-sensitive",
    send: "Send",
    leak: "Anyone with this link can send to this channel. If it leaks, use “Change Push URL” in the app to revoke it.",
    plainNote: "Messages sent from this page aren’t end-to-end encrypted: they pass through the server to Apple in plain text. If the channel uses repeating alerts, the message is held until the alerts stop (about 70 minutes at most); if it goes to a personal channel whose receiving device has Offline Catch-Up on, a copy is held for that device until it reports receiving it (72 hours at most).",
    sealedFoot: "This link carries the channel’s encryption key (after the #, which never reaches the server). The title and message are encrypted in your browser, so neither Pigeon nor Apple can read them.",
    help: "Help",
    privacy: "Privacy",
    terms: "Terms",
    query: "?lang=en",
  },
} as const;

export function sendPage(host: string, language: SiteLanguage = "zh"): string {
  const t = SEND_TEXT[language];
  return `<!doctype html>
<html lang="${language === "en" ? "en" : "zh-CN"}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<meta name="referrer" content="no-referrer">
<title>${t.title}</title>
<link rel="icon" type="image/png" href="/favicon.png">
<link rel="apple-touch-icon" href="/apple-touch-icon.png">
<style>
  :root{
    --paper:#F4F6F8; --surface:#fff; --line:#D6DCE4;
    --ink:#131820; --ink-2:#3D4652; --ink-3:#6B7684; --signal:#C4632A; --on-signal:#fff;
    --ok:#2E7D4F; --bad:#B3261E;
  }
  @media (prefers-color-scheme:dark){
    :root{
      --paper:#0E1218; --surface:#161C24; --line:#2C3540;
      --ink:#E7EBF0; --ink-2:#B3BCC8; --ink-3:#7E8A96; --signal:#E08A4E; --on-signal:#10141A;
      --ok:#6CC894; --bad:#F2867D;
    }
  }
  *{box-sizing:border-box}
  body{
    margin:0; background:var(--paper); color:var(--ink);
    font:16px/1.7 -apple-system,BlinkMacSystemFont,"PingFang SC","Hiragino Sans GB",
         "Microsoft YaHei",Helvetica,Arial,sans-serif;
    -webkit-font-smoothing:antialiased;
  }
  .wrap{max-width:460px;margin:0 auto;padding:clamp(2.5rem,10vw,5rem) 1.25rem 3rem}
  .eyebrow{margin:0 0 .6rem;font-size:.75rem;letter-spacing:.14em;color:var(--signal);font-weight:700}
  h1{margin:0 0 .5rem;font-size:clamp(1.8rem,7vw,2.4rem);line-height:1.2;font-weight:800;
     letter-spacing:-.02em;text-wrap:balance}
  .lede{margin:0 0 1.8rem;color:var(--ink-2)}
  label{display:block;font-size:.85rem;font-weight:600;margin:0 0 .4rem;color:var(--ink-2)}
  label .opt{font-weight:400;color:var(--ink-3)}
  input[type=text],textarea{
    display:block;width:100%;font:inherit;color:var(--ink);background:var(--surface);
    border:1px solid var(--line);border-radius:12px;padding:.75rem .9rem;margin:0 0 1.2rem;
    -webkit-appearance:none;appearance:none;
  }
  textarea{min-height:8.5rem;resize:vertical}
  input[type=text]:focus,textarea:focus{outline:2px solid var(--signal);outline-offset:1px;border-color:transparent}
  fieldset{border:0;margin:0 0 1.6rem;padding:0}
  legend{font-size:.85rem;font-weight:600;margin:0 0 .4rem;padding:0;color:var(--ink-2)}
  .seg{display:grid;grid-template-columns:1fr 1fr;gap:4px;padding:4px;background:var(--surface);
       border:1px solid var(--line);border-radius:12px}
  .seg input{position:absolute;opacity:0;pointer-events:none}
  .seg label{margin:0;text-align:center;padding:.55rem .5rem;border-radius:9px;cursor:pointer;
             font-weight:600;color:var(--ink-2)}
  .seg label small{display:block;font-weight:400;font-size:.75rem;color:var(--ink-3);line-height:1.4}
  .seg input:checked + label{background:var(--signal);color:var(--on-signal)}
  .seg input:checked + label small{color:var(--on-signal);opacity:.85}
  .seg input:focus-visible + label{outline:2px solid var(--ink);outline-offset:2px}
  button{
    display:block;width:100%;font:inherit;font-weight:700;border:0;cursor:pointer;
    background:var(--signal);color:var(--on-signal);padding:.95rem 1rem;border-radius:12px;
  }
  button:disabled{opacity:.55;cursor:default}
  button:focus-visible{outline:3px solid var(--ink);outline-offset:3px}
  .status{min-height:1.7em;margin:.9rem 0 0;font-size:.9rem;overflow-wrap:anywhere}
  .status.ok{color:var(--ok)}
  .status.bad{color:var(--bad)}
  .empty{padding:1.1rem 1.2rem;background:var(--surface);border:1px solid var(--line);border-radius:12px}
  .empty p{margin:0 0 .6rem;color:var(--ink-2);font-size:.92rem}
  .empty p:last-child{margin-bottom:0}
  .notes{margin:2rem 0 0;padding-left:1.1rem;font-size:.82rem;color:var(--ink-3)}
  .notes li{margin-bottom:.35rem}
  .sealed{margin:0 0 1.2rem;font-size:.88rem;color:var(--ok)}
  footer{margin-top:2.6rem;font-size:.78rem;color:var(--ink-3)}
  footer a{color:inherit}
  [hidden]{display:none !important}
</style>
</head>
<body>
<main class="wrap">
<p class="eyebrow">${t.eyebrow}</p>
<h1>${t.h1}</h1>

<div id="empty" class="empty">
  <p id="empty-why">${t.emptyWhy}</p>
  <p>${t.emptyHow}</p>
</div>

<form id="form" hidden novalidate>
  <p class="lede">${t.lede}</p>
  <p id="sealed" class="sealed" hidden>${t.sealedNote}</p>
  <label for="title">${t.titleLabel} <span class="opt">${t.optional}</span></label>
  <input id="title" type="text" maxlength="100" autocomplete="off" enterkeyhint="next">
  <label for="body">${t.bodyLabel}</label>
  <textarea id="body" maxlength="1000" required></textarea>
  <fieldset>
    <legend>${t.level}</legend>
    <div class="seg">
      <input type="radio" name="level" id="lv-active" value="active" checked>
      <label for="lv-active">${t.normal}<small>${t.normalHint}</small></label>
      <input type="radio" name="level" id="lv-urgent" value="timeSensitive">
      <label for="lv-urgent">${t.urgent}<small>${t.urgentHint}</small></label>
    </div>
  </fieldset>
  <button id="send" type="submit">${t.send}</button>
  <p id="status" class="status" role="status" aria-live="polite"></p>
</form>

<ul class="notes">
  <li>${t.leak}</li>
  <li id="plain-note">${t.plainNote}</li>
  <li id="sealed-note" hidden>${t.sealedFoot}</li>
</ul>

<footer>Pigeon · ${escapeHtml(host)} · <a href="/support${t.query}">${t.help}</a> · <a href="/privacy${t.query}">${t.privacy}</a> · <a href="/terms${t.query}">${t.terms}</a></footer>
</main>
<script>${SEND_SCRIPT}</script>
</body>
</html>`;
}

/**
 * 网页发送和发送令牌网页（tokenpage.ts）共用的两段：文字表、在浏览器里加密。
 * 拼进各自的脚本常量里 —— 脚本得是一成不变的常量，CSP 的哈希才对得上
 */
export const PAGE_SCRIPT_SHARED = `
  var EN = (document.documentElement && document.documentElement.lang) === "en";
  var T = EN ? {
    empty: "Please enter a message.",
    sending: "Sending…",
    failed: "Couldn’t send. Please try again later.",
    rejected: "Not sent: ",
    duplicate: "Same as the last message, so it was merged per this channel’s settings. No repeat alert.",
    sentTo: function (name, n) { return (name ? "Sent to “" + name + "”" : "Sent") + ", delivered to " + n + " device" + (n === 1 ? "" : "s") + "."; },
    offline: "Network error, not sent. Your message is still here; try again in a moment.",
    tooLong: "Too long to encrypt into one notification. Please shorten it (about 1,800 letters or 600 Chinese characters).",
    noCrypto: "This browser can’t encrypt, so nothing was sent. Try a recent Safari or Chrome.",
    badKey: "The encryption key in this link is incomplete. Ask the channel owner for the link again.",
    incomplete: "This send link is incomplete. It may have been cut off when copied. Ask the channel owner to send it again."
  } : {
    empty: "内容不能为空",
    sending: "正在发送…",
    failed: "发送失败，请稍后再试",
    rejected: "",
    duplicate: "和刚发过的一条一模一样，按这个通道的设置合并掉了，没有重复提醒。",
    sentTo: function (name, n) { return (name ? "已发到「" + name + "」" : "已发送") + "，送达 " + n + " 台设备。"; },
    offline: "网络不通，没发出去。内容还在，稍后再试。",
    tooLong: "内容太长，加密后放不进一条通知。请删短一些（大约 600 个汉字）。",
    noCrypto: "这个浏览器不支持加密，没有发出去。请换用新一些的 Safari 或 Chrome。",
    badKey: "链接里的加密密钥不完整。请让通道的创建者重新发一次链接。",
    incomplete: "这个发送链接不完整，可能是复制时少了一截。请让通道的创建者重新发一次。"
  };

  // # 后面的 k=…：通道加密密钥（base64url，App 里复制的那串；标准 base64 也认）。只认 32 字节的
  function keyFrom(hash) {
    var m = /(?:^|&)k=([A-Za-z0-9_+\/-]{43}=?)(?:&|$)/.exec(hash);
    if (!m) return null;
    try {
      var b64 = m[1].replace(/-/g, "+").replace(/_/g, "/").replace(/=+$/, "");
      while (b64.length % 4) b64 += "=";
      var bin = atob(b64);
      if (bin.length !== 32) return null;
      var bytes = new Uint8Array(32);
      for (var i = 0; i < 32; i++) bytes[i] = bin.charCodeAt(i);
      return bytes;
    } catch (e) {
      return null;
    }
  }

  function base64(bytes) {
    var s = "";
    for (var i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
    return btoa(s);
  }

  // 和加密工具 pigeon-send 同一种格式：AES-256-GCM，12 字节随机 nonce，ciphertext = base64(密文 ‖ 16 字节标签)。
  // 推送最多 4KB、密文没法截短：明文 JSON 超过 1900 字节就不发，请人删短
  function seal(content, keyBytes) {
    var plain = new TextEncoder().encode(JSON.stringify(content));
    if (plain.length > 1900) return Promise.reject(new Error("tooLong"));
    if (!window.crypto || !crypto.subtle) return Promise.reject(new Error("noCrypto"));
    var iv = crypto.getRandomValues(new Uint8Array(12));
    return crypto.subtle.importKey("raw", keyBytes, { name: "AES-GCM" }, false, ["encrypt"])
      .then(function (key) { return crypto.subtle.encrypt({ name: "AES-GCM", iv: iv }, key, plain); })
      .then(function (sealed) { return { ciphertext: base64(new Uint8Array(sealed)), iv: base64(iv) }; });
  }

  // 要发出去的请求体：带了密钥就先加密标题和内容，只发密文和级别
  function payloadOf(title, text, level, keyBytes) {
    if (!keyBytes) return Promise.resolve({ title: title, body: text, level: level });
    return seal(title ? { title: title, body: text } : { body: text }, keyBytes).then(function (box) {
      return { ciphertext: box.ciphertext, iv: box.iv, level: level };
    });
  }

  function request(payload) {
    return { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) };
  }

  function answer(res) {
    return res.json().catch(function () { return null; }).then(function (json) {
      return { ok: res.ok, json: json };
    });
  }
`;

/**
 * 发送页上唯一的脚本。单独成一个常量：CSP 按它的哈希放行（见 respond.ts 的 scriptHash），
 * 页面里多出来的任何脚本都不会执行
 */
export const SEND_SCRIPT = `
(function () {
  // 只改了 # 后面的部分，浏览器不会重新加载页面 —— 先打开了没带 key 的 /send、再把完整链接粘进同一个
  // 标签页的人，会一直停在「没有链接」。换了就整页重来，按新的 key 走
  window.addEventListener("hashchange", function () { location.reload(); });
${PAGE_SCRIPT_SHARED}
  // 推送 key 在 # 之后，服务器从来看不到这一段。格式与服务端的 id 规则一致，不合格的一概不用 ——
  // 它要拼进请求路径，不能让 ../ 之类的东西混进去。后面可以跟 &k={通道加密密钥}
  var raw = location.hash.replace(/^#/, "").trim();
  var first = raw.split("&")[0];
  var key = /^[A-Za-z0-9_-]{6,64}$/.test(first) ? first : "";
  var form = document.getElementById("form");
  if (!key) {
    if (raw) document.getElementById("empty-why").textContent = T.incomplete;
    return;
  }
  var sealKey = keyFrom(raw.slice(first.length + 1));
  document.getElementById("empty").hidden = true;
  form.hidden = false;
  if (sealKey) {
    document.getElementById("sealed").hidden = false;
    document.getElementById("sealed-note").hidden = false;
    document.getElementById("plain-note").hidden = true;
  }

  var title = document.getElementById("title");
  var body = document.getElementById("body");
  var button = document.getElementById("send");
  var status = document.getElementById("status");

  function show(text, kind) {
    status.textContent = text;
    status.className = "status" + (kind ? " " + kind : "");
  }

  function level() {
    var picked = form.querySelector("input[name=level]:checked");
    return picked ? picked.value : "active";
  }

  form.addEventListener("submit", function (event) {
    event.preventDefault();
    if (button.disabled) return;
    var text = body.value.trim();
    if (!text) {
      show(T.empty, "bad");
      body.focus();
      return;
    }
    if (/(?:^|&)k=/.test(raw) && !sealKey) {
      show(T.badKey, "bad");
      return;
    }
    button.disabled = true;
    show(T.sending);
    payloadOf(title.value.trim(), text, level(), sealKey)
      .then(function (payload) { return fetch("/" + key, request(payload)); })
      .then(answer)
      .then(function (r) {
        var data = (r.json && r.json.data) || {};
        if (!r.ok) {
          // 服务端的报错本来就是写给人看的中文，原样给出；内容留着，改一改还能再发
          show((r.json && r.json.message) ? T.rejected + r.json.message : T.failed, "bad");
          return;
        }
        if (data.suppressed) show(T.duplicate, "ok");
        else show(T.sentTo(data.channel, data.delivered || 0), "ok");
        body.value = "";
      })
      .catch(function (err) {
        var why = err && err.message;
        show(why === "tooLong" ? T.tooLong : why === "noCrypto" ? T.noCrypto : T.offline, "bad");
      })
      .then(function () {
        button.disabled = false;
      });
  });

  // 在内容框里按 ⌘/Ctrl + 回车直接发送。点按钮而不是 requestSubmit：老一些的 Safari 没有后者
  body.addEventListener("keydown", function (event) {
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) button.click();
  });
})();
`;
