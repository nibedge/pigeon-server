import { downloadButton, escapeHtml, inAppBrowser, shell } from "./invite";
import type { SiteLanguage } from "./publicsite";

/**
 * 第三方工具「连接 Pigeon」的网页：https://{site}/connect?name=…&icon=…&state=…&callback=…
 *
 * 装了 App 的手机点这条链接会被通用链接直接送进 App（AASA 里的 /connect，见 appstore.ts），由 App 弹确认页；
 * 走到这一页的是没装 App、在电脑浏览器里打开、或者聊天软件的内置浏览器拦了通用链接的。
 * 这一页只做两件事：一个「用 Pigeon 打开」（pigeon://connect?…，查询串原样转交，App 自己核对），一个去下载。
 *
 * 链接里的东西都是第三方工具写的，一个字都不信：
 * - 每个值都转义了才拼进页面；callback、icon 不渲染成链接和图片 —— 没确认的链接不该让浏览器替它发任何请求，
 *   也不能把这一页变成跳去任意地址的跳板；
 * - 不设 Cookie、不缓存（no-store），查询串不进日志、不进审计（index.ts 把 /connect 算作公开读取）。
 * 真正的规矩（callback 只收 https 或别的 App、只交出发送令牌、群组不能当目标）在 App 里，见 iOS 的 ConnectRequest
 */
const CONNECT_TEXT = {
  zh: {
    eyebrow: "连接 Pigeon",
    title: (name: string) => `「${name}」想给你发通知`,
    anonymous: "有个工具想给你发通知",
    lede: "用 Pigeon 打开这条链接，在 App 里确认之后，它拿到的是一个只能往你挑的通道发通知的地址（发送令牌），随时能在通道设置里停用。账号、密钥都不会交出去。",
    open: "用 Pigeon 打开",
    hint: "在这里点「用 Pigeon 打开」可能没反应：点右上角 ···，选「在 Safari 中打开」，再点一次。",
    notInstalled: "Pigeon 还没装？装好之后回到这一页，再点「用 Pigeon 打开」。",
    desktop: "在电脑上打开的话，把这条链接发到装了 Pigeon 的 iPhone 上再点。",
  },
  en: {
    eyebrow: "CONNECT PIGEON",
    title: (name: string) => `“${name}” wants to send you notifications`,
    anonymous: "A tool wants to send you notifications",
    lede: "Open this link in Pigeon and confirm. The tool then gets an address that can only send notifications to the channel you pick (a send token), and you can turn it off in channel settings at any time. Your account and keys are never shared.",
    open: "Open in Pigeon",
    hint: "“Open in Pigeon” may not work here: tap ··· in the top-right corner, choose “Open in Safari”, then tap it again.",
    notInstalled: "Don’t have Pigeon yet? Install it, come back to this page and tap “Open in Pigeon” again.",
    desktop: "On a computer? Send this link to an iPhone with Pigeon and open it there.",
  },
};

/** 工具名：去掉控制字符，最多 20 个字（和 App 里发送令牌的名字一样长），再转义 */
function toolName(raw: string | null): string | null {
  const cleaned = Array.from((raw ?? "").replace(/[\u0000-\u001f\u007f]/g, "").trim()).slice(0, 20).join("");
  return cleaned ? escapeHtml(cleaned) : null;
}

/**
 * search：请求地址里 ? 之后的原文（不带 ?），原样接到 pigeon://connect? 后面 —— 不解码再编码，App 看到的和工具写的一字不差。
 * 拼进 href 前整体转义（& 写成 &amp;，引号、尖括号都转义），出不了这个属性
 */
export function connectPage(host: string, search: string, language: SiteLanguage, userAgent = ""): string {
  const t = CONNECT_TEXT[language];
  const params = new URLSearchParams(search);
  const name = toolName(params.get("name"));
  const hint = inAppBrowser(userAgent) ? `<p class="hint" role="note">${t.hint}</p>\n` : "";
  const heading = name ? t.title(name) : t.anonymous;
  return shell(host, heading, `
${hint}<p class="eyebrow">${t.eyebrow}</p>
<h1>${heading}</h1>
<p class="lede">${t.lede}</p>
<a class="open" href="${escapeHtml(`pigeon://connect?${search}`)}">${t.open}</a>
<div class="get">
  <p>${t.notInstalled}</p>
  ${downloadButton(language)}
</div>
<ul class="notes">
  <li>${t.desktop}</li>
</ul>`, language);
}
