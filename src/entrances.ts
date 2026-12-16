/**
 * 官方国际服务的入口：主地址和备用入口（设计文档里的方案 C，只做国际服务）。
 *
 * 备用入口是同一个 Worker 的另一个域名（wrangler.toml 里一条 custom domain 路由），账号、通道、推送地址里的 key
 * 两边通用。主域名的 DNS、线路、路由出问题（某地网络到主域名不通、域名被误封、路由配坏了）时还能从它进来。
 * 它不防整个服务停摆：两扇门后面是同一套 Cloudflare 设施，Cloudflare 整体出事时一起不通。
 *
 * 谁会换过去（都是「主地址在请求发出去之前就失败」才换：DNS、拒绝连接、TLS、连接超时；服务端回了 4xx、5xx 不换）：
 *   - App 自己访问服务（ios/Pigeon/Core/ServiceFailover.swift），地址页上同时列出备用推送地址；
 *   - 命令包装器 tools/pigeon.sh、加密发送工具 tools/pigeon-send.mjs；
 *   - 自建加密中继（relay/src/config.mjs：server 是官方主地址、没写 backup_server 时用这里的）。
 *
 * 备用域名还没开通：OFFICIAL_BACKUP_ORIGIN 是空串，上面这些一律照旧。开通的步骤（README「备用入口」）：
 * 买域名 → wrangler.toml 里照注释加路由 → 实测 https://备用域名/info 回的是 Pigeon → 再把地址（只写到域名）
 * 同时填进这几处同一个常量：这里、tools/pigeon.sh 的 OFFICIAL_BACKUP、tools/pigeon-send.mjs 的 OFFICIAL_BACKUP、
 * App 的 ServiceRegion.backup（随新版本送审）。test/tools.test.mjs 核对服务端这三处一致。
 *
 * 备用地址只写死在代码里，服务端从不在接口里下发它：App 和工具不会因为网上的一句话把凭据带到别的主机去。
 *
 * **备用域名一旦填进来，就要一直续费、加注册商锁**：只要还有装着它的 App、工具、中继在用，主地址连不上时
 * 它们就会把账号 secret、推送 key、发送令牌发往这个域名。域名过期被别人注册，新主人就收到这些凭据。
 * 要弃用它：先发去掉它的新版 App 和工具，旧版本没人用之前域名继续停放，绝不释放。
 *
 * 和 workers.dev 别名的关系：wrangler.toml 的 workers_dev = true 让同一个 Worker 也挂在 pigeon.{账号子域}.workers.dev 上，
 * 那是部署时顺带的别名，不是这里的备用入口。它不填进这几处常量，因为大陆的 DNS 污染它、不少公司网络整个封 *.workers.dev，
 * 主域名在国内连不上这种最常见的情况它帮不上；账号子域一改，旧名字就不归自己了，会不会被别人占去不由自己控制。
 * 运营者愿意的话可以先拿它顶上（照上面的步骤填进这几处，不用买域名、加路由），README「备用入口」写了取舍。
 *
 * 对外写出去的地址（邀请链接、发送令牌的推送地址和网页、心跳的报到地址、公开页面的 canonical）一律用 publicOrigin / siteHost：
 * 从备用入口进来的请求拿到的也是主域名下的地址。这些地址会被抄进脚本、crontab 和中继配置里一直用下去，
 * 不能因为某一刻 App 正走着备用入口，就把备用域名永久写进去。
 */

export const OFFICIAL_ORIGIN = "https://nfo.im";

/** 备用入口，形如 "https://备用域名"。空串：还没开通 */
export const OFFICIAL_BACKUP_ORIGIN: string = "";

/** 备用入口的主机名（文档、隐私政策里写它）。没开通是空串 */
export const OFFICIAL_BACKUP_HOST: string = OFFICIAL_BACKUP_ORIGIN ? new URL(OFFICIAL_BACKUP_ORIGIN).host : "";

/** 只比协议、主机、端口 */
function originOf(text: string): string | undefined {
  try {
    const url = new URL(text);
    return url.protocol === "https:" ? url.origin : undefined;
  } catch {
    return undefined;
  }
}

/** 官方主地址 → 备用入口。别的地址（自建、大陆服务）、还没开通时 undefined */
export function backupOriginFor(server: string): string | undefined {
  if (!OFFICIAL_BACKUP_ORIGIN) return undefined;
  return originOf(server) === OFFICIAL_ORIGIN ? OFFICIAL_BACKUP_ORIGIN : undefined;
}

/** 这个主机名是不是官方的备用入口。没开通时永远不是 */
export function isBackupHost(host: string): boolean {
  return Boolean(OFFICIAL_BACKUP_HOST) && host.toLowerCase() === OFFICIAL_BACKUP_HOST;
}

/**
 * 写进对外地址的来源：从备用入口进来的也写主地址。用在邀请链接、发送令牌的 push_url / page_url、心跳的报到地址、
 * 提示里给出的工具地址上。通用链接（apple-app-site-association）只挂在主域名上，旧版 App 也只认得主地址的邀请；
 * 抄进脚本、crontab、中继配置的地址要一直能用，不能跟着某一刻走的那扇门写成备用域名。
 * 别的请求（自建、大陆服务、本地开发）照请求自己的来源
 */
export function publicOrigin(url: URL): string {
  return isBackupHost(url.host) ? OFFICIAL_ORIGIN : url.origin;
}

/** 公开页面的 canonical、og:url、sitemap 用的主机名：备用入口上的页面也指回主域名，搜索引擎不把它当成另一个站 */
export function siteHost(host: string): string {
  return isBackupHost(host) ? new URL(OFFICIAL_ORIGIN).host : host;
}
