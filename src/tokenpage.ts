import { escapeHtml } from "./invite";
import type { SiteLanguage } from "./publicsite";
import { PAGE_SCRIPT_SHARED } from "./send";
import type { TokenLevel } from "./tokens";

/**
 * 发送令牌的网页：https://nfo.im/s/{令牌}
 *
 * 和 /send#{key} 是一回事，只是给的是一个发送令牌：通道创建者新建一个「家人网页」令牌、把链接发出去，
 * 拿到的人在浏览器里填标题、内容、级别就能发。和 /send 的两处不同：
 * - 令牌在路径里，服务器看得到，于是页面上能先写明「发给：{通道名}」—— 发之前知道自己发给了谁
 * - 令牌可以被单独停用、限级别，停用之后这一页直接说「已停用」，不必等点了发送才知道
 *
 * 端到端加密：链接写成 /s/{令牌}#k={通道加密密钥}，标题和内容在浏览器里加密好再发（见 send.ts PAGE_SCRIPT_SHARED）。
 * 只收加密的通道：链接里没带密钥时只说明怎么办、不给能发明文的表单；带了密钥就能发。
 *
 * 页面只能发通知：看不到这个通道收到的其他消息，也改不了它的任何设置。不加载任何外部脚本（理由同 send.ts）。
 * 中文、英文两版，按浏览器的语言（见 publicsite.ts siteLanguage）
 */

export type TokenPageState =
  | { kind: "ready"; channelName: string; tokenName: string; maxLevel?: TokenLevel; sealed?: boolean }
  | { kind: "disabled" | "retired" | "missing" | "suspended" | "limited" };

const STATUS: Record<TokenPageState["kind"], number> = {
  ready: 200,
  disabled: 403,
  suspended: 403,
  retired: 410,
  missing: 404,
  limited: 429,
};

export function tokenPageStatus(state: TokenPageState): number {
  return STATUS[state.kind];
}

type Closed = Exclude<TokenPageState["kind"], "ready">;

const TEXT = {
  zh: {
    title: "发一条通知 — Pigeon",
    eyebrow: "网页发送",
    h1: "发一条通知",
    closed: {
      disabled: ["这个发送链接已停用", "通道的创建者停用了它。要恢复，请找他在 Pigeon App 里重新启用。"],
      retired: ["这个发送链接已失效", "通道的创建者删除了它。要继续发通知，请向他要一个新的链接。"],
      missing: ["找不到这个发送链接", "链接可能不完整（复制时少了一截），或者这个通道已经删除了。请向通道的创建者要一次。"],
      suspended: ["这个通道已被停用", "它因违反《使用条款》被停用，暂时发不了通知。"],
      limited: ["请稍后再试", "你所在的网络查询发送链接太频繁了，请过一分钟再刷新这一页。"],
    } satisfies Record<Closed, [string, string]>,
    sealedTitle: "这个通道只收端到端加密的消息",
    sealedText: "这个链接里没有通道加密密钥，网页发出的明文发不进去。请向通道的创建者要一个带加密密钥的链接（# 后面带着 k=…）。",
    to: "发给：",
    from: (name: string) => `收到的人会看到「来自：${name}」。填好内容点「发送」，他们会立刻收到。`,
    sealedNote: "🔒 内容会先在这个浏览器里加密，再发出去：服务器只经手密文。",
    titleLabel: "标题",
    optional: "（可选）",
    bodyLabel: "内容",
    level: "级别",
    normal: "普通",
    normalHint: "正常提醒",
    urgent: "重要",
    urgentHint: "时效性通知",
    passiveOnly: "这个链接发的是静默通知：不响铃、不亮屏，直接进通知中心和历史。",
    activeOnly: "这个链接发的是普通通知。",
    send: "发送",
    only: "这个链接只能发通知：看不到这个通道收到的其他消息，也改不了它的设置。链接泄露了，请通道的创建者在 App 里停用它。",
    plainNote: "从网页发出的内容不做端到端加密：它以明文经过服务器转交给 Apple。通道设了重复提醒时，会暂存到提醒结束（最长约 70 分钟）；发往个人通道、接收的设备开着「离线补收」时，会替那台设备暂存到它报告收到（最长 72 小时）。",
    sealedFoot: "链接里带着通道加密密钥（# 后面那段，服务器看不到）：标题和内容在浏览器里加密，Pigeon 和 Apple 都看不到原文。",
    help: "帮助",
    privacy: "隐私政策",
    terms: "使用条款",
    query: "",
  },
  en: {
    title: "Send a notification — Pigeon",
    eyebrow: "WEB SEND",
    h1: "Send a notification",
    closed: {
      disabled: ["This send link is turned off", "The channel owner turned it off. Ask them to turn it back on in the Pigeon app."],
      retired: ["This send link no longer works", "The channel owner deleted it. Ask them for a new link."],
      missing: ["Send link not found", "The link may be incomplete (cut off when copied), or the channel was deleted. Ask the channel owner for it again."],
      suspended: ["This channel is suspended", "It was suspended for violating the Terms of Use and can’t receive messages for now."],
      limited: ["Please try again later", "Your network looked up send links too often. Refresh this page in a minute."],
    } satisfies Record<Closed, [string, string]>,
    sealedTitle: "This channel only accepts end-to-end encrypted messages",
    sealedText: "This link doesn’t include the channel’s encryption key, and plain text from the web would be rejected. Ask the channel owner for a link with the encryption key (k=… after the #).",
    to: "To: ",
    from: (name: string) => `Recipients will see “From: ${name}”. Fill in the message and tap Send; they get it right away.`,
    sealedNote: "🔒 Your message is encrypted in this browser before it’s sent. The server only sees ciphertext.",
    titleLabel: "Title",
    optional: "(optional)",
    bodyLabel: "Message",
    level: "Level",
    normal: "Normal",
    normalHint: "Regular alert",
    urgent: "Important",
    urgentHint: "Time-sensitive",
    passiveOnly: "This link sends passive notifications: no sound, no screen wake. They go straight to Notification Center and history.",
    activeOnly: "This link sends normal notifications.",
    send: "Send",
    only: "This link can only send notifications. It can’t read other messages on this channel or change its settings. If it leaks, ask the channel owner to turn it off in the app.",
    plainNote: "Messages sent from this page aren’t end-to-end encrypted: they pass through the server to Apple in plain text. If the channel uses repeating alerts, the message is held until the alerts stop (about 70 minutes at most); if it goes to a personal channel whose receiving device has Offline Catch-Up on, a copy is held for that device until it reports receiving it (72 hours at most).",
    sealedFoot: "This link carries the channel’s encryption key (after the #, which never reaches the server). The title and message are encrypted in your browser, so neither Pigeon nor Apple can read them.",
    help: "Help",
    privacy: "Privacy",
    terms: "Terms",
    query: "?lang=en",
  },
};

function levelField(t: (typeof TEXT)[SiteLanguage], maxLevel?: TokenLevel): string {
  if (maxLevel === "passive") {
    return `<p class="hint" data-level="passive">${t.passiveOnly}</p>`;
  }
  if (maxLevel === "active") {
    return `<p class="hint" data-level="active">${t.activeOnly}</p>`;
  }
  return `<fieldset>
    <legend>${t.level}</legend>
    <div class="seg">
      <input type="radio" name="level" id="lv-active" value="active" checked>
      <label for="lv-active">${t.normal}<small>${t.normalHint}</small></label>
      <input type="radio" name="level" id="lv-urgent" value="timeSensitive">
      <label for="lv-urgent">${t.urgent}<small>${t.urgentHint}</small></label>
    </div>
  </fieldset>`;
}

export function tokenSendPage(host: string, state: TokenPageState, language: SiteLanguage = "zh"): string {
  const t = TEXT[language];
  // 只收加密的通道：没带密钥时表单藏着，只给说明；脚本认出 # 后面的密钥才把表单亮出来
  const sealed = state.kind === "ready" && state.sealed;
  const main =
    state.kind === "ready"
      ? `<p class="to">${t.to}<strong>${escapeHtml(state.channelName)}</strong></p>
${sealed ? `<div class="closed" id="need-key">
  <h2>${t.sealedTitle}</h2>
  <p>${t.sealedText}</p>
</div>
` : ""}<p class="lede">${t.from(escapeHtml(state.tokenName))}</p>
<form id="form" novalidate${sealed ? " hidden data-sealed=\"1\"" : ""}>
  <p id="sealed" class="sealed" hidden>${t.sealedNote}</p>
  <label for="title">${t.titleLabel} <span class="opt">${t.optional}</span></label>
  <input id="title" type="text" maxlength="100" autocomplete="off" enterkeyhint="next">
  <label for="body">${t.bodyLabel}</label>
  <textarea id="body" maxlength="1000" required></textarea>
  ${levelField(t, state.maxLevel)}
  <button id="send" type="submit">${t.send}</button>
  <p id="status" class="status" role="status" aria-live="polite"></p>
</form>
<ul class="notes">
  <li>${t.only}</li>
  <li id="plain-note"${sealed ? " hidden" : ""}>${t.plainNote}</li>
  <li id="sealed-note" hidden>${t.sealedFoot}</li>
</ul>`
      : `<div class="closed">
  <h2>${t.closed[state.kind][0]}</h2>
  <p>${t.closed[state.kind][1]}</p>
</div>`;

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
  .to{margin:0 0 .3rem;font-size:1.05rem;overflow-wrap:anywhere}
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
  .hint{margin:0 0 1.6rem;font-size:.88rem;color:var(--ink-2)}
  button{
    display:block;width:100%;font:inherit;font-weight:700;border:0;cursor:pointer;
    background:var(--signal);color:var(--on-signal);padding:.95rem 1rem;border-radius:12px;
  }
  button:disabled{opacity:.55;cursor:default}
  button:focus-visible{outline:3px solid var(--ink);outline-offset:3px}
  .status{min-height:1.7em;margin:.9rem 0 0;font-size:.9rem;overflow-wrap:anywhere}
  .status.ok{color:var(--ok)}
  .status.bad{color:var(--bad)}
  .closed{padding:1.1rem 1.2rem;background:var(--surface);border:1px solid var(--line);border-radius:12px}
  .closed h2{margin:0 0 .4rem;font-size:1.05rem}
  .closed p{margin:0;color:var(--ink-2);font-size:.92rem}
  .notes{margin:2rem 0 0;padding-left:1.1rem;font-size:.82rem;color:var(--ink-3)}
  .notes li{margin-bottom:.35rem}
  .sealed{margin:0 0 1.2rem;font-size:.88rem;color:var(--ok)}
  #need-key{margin:0 0 1.2rem}
  [hidden]{display:none !important}
  footer{margin-top:2.6rem;font-size:.78rem;color:var(--ink-3)}
  footer a{color:inherit}
</style>
</head>
<body>
<main class="wrap">
<p class="eyebrow">${t.eyebrow}</p>
<h1>${t.h1}</h1>
${main}
<footer>Pigeon · ${escapeHtml(host)} · <a href="/support${t.query}">${t.help}</a> · <a href="/privacy${t.query}">${t.privacy}</a> · <a href="/terms${t.query}">${t.terms}</a></footer>
</main>
${state.kind === "ready" ? `<script>${TOKEN_SEND_SCRIPT}</script>` : ""}
</body>
</html>`;
}

/**
 * 页面上唯一的脚本。单独成一个常量：CSP 按它的哈希放行（见 respond.ts 的 scriptHash）。
 * 令牌从地址里读，不拼进脚本 —— 脚本得是一成不变的常量，哈希才对得上
 */
export const TOKEN_SEND_SCRIPT = `
(function () {
  // 和服务端的令牌格式一致，不合格的一概不用：它要拼进请求路径
  var match = /^\\/s\\/(st_[A-Za-z0-9_-]{43})\\/?$/.exec(location.pathname);
  var form = document.getElementById("form");
  if (!match || !form) return;
  var token = match[1];
${PAGE_SCRIPT_SHARED}
  // # 后面的 k=…：通道加密密钥，服务器看不到。带了就在浏览器里加密
  var hash = location.hash.replace(/^#/, "");
  var sealKey = keyFrom(hash);
  window.addEventListener("hashchange", function () { location.reload(); });
  if (form.getAttribute("data-sealed") && !sealKey) return;
  form.hidden = false;
  var needKey = document.getElementById("need-key");
  if (needKey) needKey.hidden = true;
  if (sealKey) {
    document.getElementById("sealed").hidden = false;
    document.getElementById("sealed-note").hidden = false;
    document.getElementById("plain-note").hidden = true;
  }

  var title = document.getElementById("title");
  var body = document.getElementById("body");
  var button = document.getElementById("send");
  var status = document.getElementById("status");
  var fixed = form.querySelector("[data-level]");

  function show(text, kind) {
    status.textContent = text;
    status.className = "status" + (kind ? " " + kind : "");
  }

  function level() {
    if (fixed) return fixed.getAttribute("data-level");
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
    if (/(?:^|&)k=/.test(hash) && !sealKey) {
      show(T.badKey, "bad");
      return;
    }
    button.disabled = true;
    show(T.sending);
    payloadOf(title.value.trim(), text, level(), sealKey)
      .then(function (payload) { return fetch("/" + token, request(payload)); })
      .then(answer)
      .then(function (r) {
        var data = (r.json && r.json.data) || {};
        if (!r.ok) {
          // 服务端的报错本来就是写给人看的中文，原样给出；内容留着，改一改还能再发
          show((r.json && r.json.message) ? T.rejected + r.json.message : T.failed, "bad");
          return;
        }
        if (data.suppressed) show(T.duplicate, "ok");
        else show(T.sentTo("", data.delivered || 0), "ok");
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

  // 在内容框里按 ⌘/Ctrl + 回车直接发送
  body.addEventListener("keydown", function (event) {
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) button.click();
  });
})();
`;
