import { isBackupHost, siteHost } from "./entrances";
import { escapeHtml } from "./invite";

/**
 * 公开页面给搜索引擎和链接预览看的东西：robots.txt、sitemap.xml，各页 <head> 里的 canonical 与 og 标签。
 *
 * 公开的只有这几页。其余路径都是接口：/{key} 一打开就是一次推送，/hb/{id} 一打开就是一次报到 ——
 * 守规矩的爬虫一律别碰。预览爬虫、预取已经在入口挡掉了（见 preview.ts），这里是再早一道
 */
export const PUBLIC_PAGES = ["/", "/docs", "/support", "/privacy", "/terms"] as const;

export function robotsTxt(host: string): string {
  // 官方备用入口（见 entrances.ts）上是同一个站：整个不让抓，免得搜索引擎收进一份重复的站点、分走主域名
  if (isBackupHost(host)) {
    return ["# Pigeon 的备用入口：和主域名是同一个站，不收录", "User-agent: *", "Disallow: /", ""].join("\n");
  }
  return [
    "# Pigeon。公开的只有下面这几页；其余路径都是接口（推送、webhook、心跳），抓一次就是推一次、报到一次",
    "User-agent: *",
    "Allow: /$",
    "Allow: /?lang=en$",
    "Allow: /?lang=zh$",
    ...PUBLIC_PAGES.filter((p) => p !== "/").map((p) => `Allow: ${p}`),
    "Allow: /favicon.png",
    "Allow: /apple-touch-icon.png",
    "Disallow: /",
    "",
    `Sitemap: https://${host}/sitemap.xml`,
    "",
  ].join("\n");
}

export function sitemapXml(host: string): string {
  const site = escapeHtml(siteHost(host));
  const urls = PUBLIC_PAGES.flatMap((p) => [
    `  <url><loc>https://${site}${p}</loc></url>`,
    `  <url><loc>https://${site}${p}?lang=zh</loc></url>`,
    `  <url><loc>https://${site}${p}?lang=en</loc></url>`,
  ]).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls}
</urlset>
`;
}

/**
 * 一页的 canonical、description 和 og 标签。链接被贴进聊天、被搜索到时，显示的是这里写的标题和一句话，
 * 而不是页面第一段。host 取自请求（路由只放行自己的域名），照样转义
 */
export function pageMeta(host: string, path: string, title: string, description: string, language: "zh" | "en" = "zh"): string {
  // 备用入口上的页面也指回主域名（siteHost）；publicsite.ts 给 ?lang=zh 改 canonical 时按同一个主机名找
  const base = `https://${escapeHtml(siteHost(host))}${path}`;
  const url = language === "en" ? `${base}?lang=en` : base;
  const t = escapeHtml(title);
  const d = escapeHtml(description);
  return [
    `<meta name="description" content="${d}">`,
    `<link rel="canonical" href="${url}">`,
    `<link rel="alternate" hreflang="zh-Hans" href="${base}?lang=zh">`,
    `<link rel="alternate" hreflang="en" href="${base}?lang=en">`,
    `<link rel="alternate" hreflang="x-default" href="${base}">`,
    `<meta property="og:type" content="website">`,
    `<meta property="og:site_name" content="Pigeon">`,
    `<meta property="og:locale" content="${language === "en" ? "en_US" : "zh_CN"}">`,
    `<meta property="og:locale:alternate" content="${language === "en" ? "zh_CN" : "en_US"}">`,
    `<meta property="og:title" content="${t}">`,
    `<meta property="og:description" content="${d}">`,
    `<meta property="og:url" content="${url}">`,
    `<meta property="og:image" content="https://${escapeHtml(host)}/apple-touch-icon.png">`,
  ].join("\n");
}

export function textResponse(body: string, type: string): Response {
  return new Response(body, {
    headers: {
      "content-type": `${type}; charset=utf-8`,
      "cache-control": "public, max-age=3600",
      "x-content-type-options": "nosniff",
    },
  });
}
