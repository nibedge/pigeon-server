import { DOC_STYLE } from "./docstyle";
import { OFFICIAL_BACKUP_HOST } from "./entrances";
import { escapeHtml } from "./invite";
import { pageMeta } from "./seo";

/**
 * 文档站：https://nfo.im/docs
 *
 * 一页写完，按节排：每节是一段 Markdown（DOC_SECTIONS 里的一项），渲染成 HTML 时套用隐私政策、帮助页那套样式。
 * 以后加内容就在 DOC_SECTIONS 里追加一节 —— README 里新写的接口说明原样贴进来就能用（{site} 换成当前域名）。
 * 这一页和 README 讲同一套功能：README 给读源码的人、写得更全，这里按功能分节给接入的人；改了接口两边一起改
 * （test/api-l1-docs.test.mjs 核对 README 参数表里的每个参数、README 列出的每个接口，这里都讲到了）。
 * 渲染器只认这里用到的几种写法（见 renderMarkdown），不是完整的 Markdown。
 *
 * 示例命令照抄就要能用：test/api-l1-docs.test.mjs 把每一条 curl https://{site}/{key}… 用真的 curl 跑一遍。
 * 页面没有脚本，CSP 按 script-src 'none' 出。
 */

export interface DocSection {
  /** 锚点：/docs#id，/docs/id 也跳到这里 */
  id: string;
  title: string;
  /** Markdown。{site} 换成当前域名；代码块用 ~~~ 围起来（模板字符串里少写反引号） */
  md: string;
}

export const DOCS_UPDATED = "2026-12-01";

/** 「备用入口」那一节的开头：开通了就写出域名（见 entrances.ts），没开通照实说 */
const FALLBACK_LEAD = OFFICIAL_BACKUP_HOST
  ? `官方国际服务的备用入口是 \`${OFFICIAL_BACKUP_HOST}\``
  : "官方国际服务可以再开一个备用入口（目前还没开通，开通后写在这里，App 的推送地址页上也会出现）";

export const DOC_SECTIONS: DocSection[] = [
  {
    id: "start",
    title: "快速开始",
    md: `
Pigeon 把一次 HTTP 请求变成一条 iOS 通知。每个通道有一个推送地址 \`https://{site}/{key}\`，在 Pigeon App 的通道设置里复制；\`{key}\` 是地址最后那一段，拿到它的人都能往这个通道推送，别公开贴出来。

~~~
curl https://{site}/{key}/服务器挂了
curl https://{site}/{key} --data-urlencode "title=磁盘告警" --data-urlencode "body=剩余 3%"
curl https://{site}/{key} -H 'content-type: application/json' -d '{"title":"发版完成","body":"v2.3 已上线","tags":"white_check_mark"}'
~~~

接下来看你手里有什么：

- 一个会发 webhook 的服务（GitHub、Grafana、Uptime Kuma、Alertmanager……）：用[适配器](#adapters)，不写代码。
- 一个原本推到群机器人、或者别家推送服务的工具：[换个域名就行](#compat)。
- 好几个来源往同一个通道推：给每个来源一个[发送令牌](#tokens)，通知上写着「来自：NAS」，哪个吵就停哪个，不必把通道的 key 交出去。
- 一条定时任务：用[心跳](#heartbeat)盯着它有没有按时跑完；网站和定时任务的暂停、维护窗口、可用率见[监控管理](#watches)。
- 一条要跑很久的命令：用[命令包装器](#cli)，跑完把成败推过来。
- 一个 AI 助手、编码助手：用 [MCP](#mcp) 让它自己推。
- 你做的工具想让用户一步接上：用[连接 Pigeon](#connect)，用户在 App 里点同意，工具就拿到推送地址。
- 要紧的事：[重复提醒](#repeat)到有人处理为止；进行中的事挂在锁屏和灵动岛上，用[实时活动](#live)。
- 想在通知上直接处理（回滚、复制单号、回一句话），想让脚本知道谁几点处理了：[通知按钮](#actions)、[回执与回调](#receipts)。
- 一家人、一个值班组一起收：[群组](#groups)。
- 不想让服务器看到内容：用[端到端加密](#e2e)。
`,
  },
  {
    id: "params",
    title: "参数",
    md: `
参数可以放在路径、query、请求头、请求体（JSON 或表单）里，后面的覆盖前面的，路径最优先；通道在 App 里设过的默认值垫在最底下。参数名不分大小写。

| 参数 | 说明 |
|---|---|
| \`title\` | 标题。没给时，\`markdown\` 第一行的一级标题 \`# …\` 当标题（见下面的写法） |
| \`subtitle\` | 副标题。也可以叫 \`summary\` \`short\` |
| \`body\` | 正文，原样显示：\`2*3*4\`、\`__init__.py\` 不会被当成格式。要加粗、列表、代码块就用 \`markdown\`。也可以叫 \`text\` \`message\` \`content\` \`msg\` \`desp\` \`description\` |
| \`markdown\` | Markdown 原文。锁屏和通知中心里显示去掉记号的纯文字（链接写成「文字（地址）」，地址不丢），新版 App 里按格式显示（标题、列表、引用、代码块、表格）；和 \`body\` 一起给时以它为准：App 里显示它，\`body\` 只当不认 Markdown 的旧版 App 的通知文字。推出去带 \`fmt=md\` |
| \`level\` | \`passive\` 静默 · \`active\` 普通（默认） · \`timeSensitive\` 时效性，专注模式下也会提醒 · \`critical\`（未获 Apple 授权前按时效性送）。critical 只突破通道创建者、以及自己允许了的群成员的免打扰，其余成员按时效性收到，见[群组](#groups) |
| \`sound\` | 铃声，写[内置铃声](#sounds)的名字；不给就用系统默认，\`none\`（或 \`silence\` \`silent\` \`mute\`）静音。新版 App 也认接收者自己录的、导入的铃声在 App 里的名字（不分大小写），比如 \`sound=我的闹钟\`（[铃声](#sounds)对照表里的名字除外）。接收者给这个通道选过铃声的，以接收者选的为准。写了手机上没有的名字，响应的 \`warnings\` 里会提醒 |
| \`soundUrl\` | 一段音频的 http 或 https 地址（比如每条消息合成的一句语音、家里 Home Assistant 的 TTS），新版 App 下载后当这条的铃声，30 秒以内；下载不了就用 \`sound\`。静默的消息不下载；只在接收者自己建的通道里生效，加入的群里成员不下载、响自己给这个群选的铃声。也可以写 \`sound_url\`，见[铃声](#sounds) |
| \`call\` | \`1\`：铃声连响约 30 秒（新版 App），把人叫醒。静默送达的不响；和 \`repeat\` 一起用时，每次提醒都连响 |
| \`url\` | 点通知打开的链接：网页（https）；新版 App 也能打开别的 App 的地址，比如 \`shortcuts://run-shortcut?name=…\`、\`tel:\`，加入的群里会先问一次 |
| \`action\` | 点通知做什么：\`none\` 只打开 App；\`alert\` 从下方弹出这条消息的打开链接（带了 \`url\` 的话）、复制、分享、稍后提醒、收藏等操作；\`copy\` 点了就把要复制的复制好（\`copy\` 参数、认出的验证码，没有就是正文；群里成员当 \`alert\`，不替成员写剪贴板）。新版 App 才认 \`alert\` 的弹出和 \`copy\`。不给就按默认：有 \`url\` 打开链接，否则打开这条消息。收件人可以在通道设置里改「点通知时」，以收件人的为准 |
| \`group\` | 通知中心里的分组：同一个通道里同一个分组的叠在一起（不同通道的同名分组不混）；不给就按通道分组 |
| \`tags\` | 逗号或竖线分隔，最多 5 个。认得的表情短码（\`warning\` \`rotating_light\` \`white_check_mark\`…）显示成表情 |
| \`image\` | 大图地址（http 或 https，10 MB 以内；20 MB 以内的大照片新版 App 缩小了再显示）。http 的公网地址、局域网里的摄像头和 NAS（\`http://192.168.1.20/snap.jpg\`、\`http://nas.local/…\`）都行，只在接收者自己建的通道里原样加载；加入的群里成员的手机只认 https，会换成同一个地址的 https 去取，局域网的地址不加载。旧版 App 只加载 https：公网的 http 推给它们时换成 https，局域网的 http 它们不显示。见[图片](#images) |
| \`images\` | 第 2 张起的图（新版 App），连 \`image\` 一共最多 4 张。JSON 里写数组，表单、query 里重复写 \`images=\`。通知上显示第一张，长按展开左右翻，App 历史里每张都在。见[图片](#images) |
| \`icon\` | 小图地址（https，2 MB 以内），规矩同 \`image\`。新版 App：个人通道（不是群组）带了 https 图标时，图标显示成通知左边的发送方头像；粗体那一行按接收者给通道选的，写消息标题（通道名在它下面另起一行；在 App 里新建的通道默认这样）或者通道名（原来的标题、副标题挪到正文第一行，和通道名一样的标题不重复写；之前建的通道默认这样），认出验证码的那一条照写通道名；\`image\` 照旧在右边。接收者在通道设置的「通知头像」里改粗体那一行，也可以给通道选一个头像（通道图标或相册里的照片），不带 \`icon\` 的推送也显示；带了 \`icon\` 的以推送的为准。图标缓存在手机上，同一个地址 3 天内不再下载，换图最好换个地址。接收者给这个通道关了图片自动加载的，不下载图标；下载不了（10 秒为限）又没有缓存的，这一条用接收者选的头像，没选就照普通样子显示、不带图标。群组、局域网 http 的图标、旧版 App 照旧：通知右侧的缩略图，同时给了 \`image\` 时让位给大图 |
| \`copy\` | 要一键复制的内容；没给时 App 会自己认验证码 |
| \`autoCopy\` | \`1\`：展开通知或点开 App 时自动复制 \`copy\`，没给 \`copy\` 就复制正文（新版 App）。也可以写 \`automaticallyCopy\`。群组里不替成员改剪贴板，只留复制按钮 |
| \`isArchive\` | \`0\`：不存进 App 历史 |
| \`ttl\` | 有效期（秒，最长 30 天）：到点新版 App 从历史和通知中心删掉这条（收藏的、稍后处理的不删）。5 分钟以上的，服务端到点再给收到了这条的新版 App 推一条到期撤回，锁屏上的也跟着消失。旧版 App 不认 \`ttl\`，这条照常留着。手机离线时 Apple 替它存着的那一条，过了有效期也不再投递。\`0\`：不存进历史 |
| \`id\` | 同一件事的标识（64 字节以内）。同 id 的新消息原地替换旧的；撤回、停止重复提醒、实时活动、回执也靠它 |
| \`status\` | \`firing\` / \`resolved\`：同一个 \`id\` 从进行中变成已恢复，App 算出持续了多久 |
| \`repeat\` | 每隔几分钟再提醒一次（5–60），直到有人处理，最长一小时。见[重复提醒与认领](#repeat) |
| \`live\` | \`1\`：带 \`id\` 的 \`status=firing\` 在接收者的锁屏和灵动岛上开一个实时活动，见[实时活动](#live)；\`0\`：这条不开（盖过通道默认值） |
| \`occurredAt\` | 原始发生时间：Unix 秒、毫秒或 ISO 8601，也可以写 \`occurred_at\`。只认 72 小时之内、不晚于现在的，其余不生效、\`warnings\` 里说明；payload 里放成 \`occurred_at\`，\`sent_at\` 照旧是服务端收下的时刻。新版 App 拿它当发出时刻：晚到的写成「几点发出 · 几点才送达」，事件持续多久也按它算。[自建加密中继](#relay)补发排队的消息时带上它 |
| \`actions\` | 通知上的按钮，最多 3 个：打开链接、复制、由服务端代发请求、回一句话。见[通知按钮](#actions) |
| \`callback\` | 事件回调地址（https）：有人认领、点了按钮、重复提醒响到头还没人认领时，服务端 POST 一条签名事件过去。不进推送内容。见[回执与回调](#receipts) |
| \`badge\` | App 图标上的数字（不小于 0 的整数，\`0\` 清掉）。只在接收方在新版 App 的「设置 → 通知与铃声 → 图标上的数字」里选了「由某个通道设」、选的就是这个通道时生效；只能选自己建的、不是群组的通道，群组里带了也不生效。没选时图标上照旧是 App 自己算的数（默认是未读条数），响应的 \`warnings\` 里会提醒一句。打开 App、读消息都不会改掉它，只有这个通道推来的下一个 \`badge\` 改（重复提醒的补发、撤回带的不算）。\`0\` 只清图标上的数字，历史里的消息都还在；iOS 在图标数字变成 0 时可能会顺带收起通知中心里信鸽已送达的通知（系统的做法，信鸽不另外去删） |
| \`delete\` | \`1\`：撤回同 \`id\` 的消息，必须带 \`id\` |
| \`ciphertext\` \`iv\` | 端到端加密的内容，见[端到端加密](#e2e) |

\`volume\`（只对真正的紧急提醒有用）认得但这一版不生效，会列在响应的 \`data.ignored\` 里。\`level=critical\` 在拿到 Apple 的紧急提醒权限之前按时效性送达，手机调成静音时不会响，响应的 \`warnings\` 里会说明。

### 写法

- 路径式：\`/{key}/{正文}\`、\`/{key}/{标题}/{正文}\`、\`/{key}/{标题}/{副标题}/{正文}\`。只适合没有空格和特殊字符的短句。正文里有没编码的 \`/\`（比如一个网址）时，多出来的部分按原样拼回正文，\`warnings\` 里提醒一声 —— 不会悄悄丢掉一截。
- 内容里有空格，或者 \`&\` \`#\` \`+\` \`%\` \`/\` \`?\` 这些字符时，别拼进地址，用 \`--data-urlencode\` 或 JSON。
- 请求体直接是一句话也行：\`curl -d "磁盘满了"\` 整句当正文。
- JSON 里有标题、没有正文字段的，其余字段排成「键：值」当正文；有正文、没有标题的，\`subject\` 当标题。什么都认不出的按[通用 JSON](#adapters)取。
- 请求头认 \`Title\`、\`Subtitle\`、\`Priority\`（\`1\`–\`5\` 或 \`min\` \`low\` \`default\` \`high\` \`max\` \`urgent\`）、\`Tags\`、\`Click\`、\`Id\`，标题、副标题可以直接写中文。同一个参数 query、请求头、请求体里都有时，请求体的为准，其次请求头。
- 没有标题（通道的默认值里也没有）、\`markdown\` 的第一行正好是一级标题 \`# 某某\` 时，「某某」当标题（里面的链接只留文字），这一行从正文里去掉；去掉之后正文空了，正文就写标题。\`##\` 及以下不算；纯文字的 \`body\` 不猜标题；端到端加密的内容服务端看不到，不动。
- 开关参数（\`isArchive\` \`autoCopy\` \`call\` \`delete\` \`live\`）写 \`true\` / \`false\` / \`yes\` / \`no\` 等同 \`1\` / \`0\`。
- key 也可以放在 \`Authorization: Bearer {key}\` 里，地址写根路径 \`https://{site}/\`，免得 key 进各种日志。凡是能写 key 的地方都可以换成[发送令牌](#tokens)。
- 推给一群人：用[群组](#groups)的推送地址，一个地址就推到全组每个人的每台设备，不受下面的批量上限。
- \`POST https://{site}/push\`：请求体可以是 JSON、表单、multipart，或者 \`text/plain\` 里装着 JSON（以 \`{\` 开头、能解析成对象的一律按 JSON 读，不看 Content-Type；JSON 数组回 400）。key 写在请求体的 \`device_key\` / \`device_keys\` 里，或者 \`?device_key=\`，这两处都没有时用 \`Authorization: Bearer {key}\`。\`device_key\`、\`device_keys\` 只用来找通道，不进推送内容。其余参数同上。
- 一次推给几个 key：\`device_keys\` 可以是列表，也可以是用逗号、空格或换行隔开的一串；表单里可以重复写 \`device_keys\`，也可以写 \`device_keys[]\`。和 \`device_key\` 合在一起、去掉重复（保持先后）之后再数：一次最多 28 个个人通道的 key（每人一两台设备时都放得下；设备更多的，或者带 \`id\` 推给开着实时活动的人，占得多一些）；群组的 key 按它牵涉的人数和设备数算，大群占得多。一批放不下时回 400，说明照这一批的样子放得下前几个。每个 key 的结果逐个列在 \`data.results\` 里：\`key\`、数字的 \`code\`（\`200\` 推出去了；其余同单发时的状态码，比如 \`404\` key 不存在、\`410\` key 已换掉或令牌已删、\`403\` 令牌停用、\`429\` 额度用完），失败的带 \`error\`，推出去的带 \`id\`、\`warnings\`、\`truncated\`、\`live\`。
- 超过 28 个（最多 500 个）、或者一批放不下的：服务端开了后台排队时，回 \`202\`，\`data.batch\` 是批次编号，在后台分几次推完。收下前随机抽查几个 key，抽查的全不存在时整批回 404、一条不推。每个 key 照样各算各的检查和额度（一批里查不到的 key 太多时，多出来的回 429）；有效期（\`ttl\`）从收下时算起，排队期间就到期的不推（回 410）；没写 \`occurredAt\` 的按收下的时刻算。结果用 \`GET https://{site}/push/batch/{id}\` 查（\`{id}\` 换成批次编号），要带上这一批里任意一个 key（\`Authorization: Bearer {key}\` 或 \`?device_key=\`），保留 24 小时：\`results\` 和上面同一个形状，多一个序号 \`i\`（从 0 起，就是你发来的顺序），还没推到的不列。只有你查时带的那个 key 完整显示，其余的只露后四位，没推成的只给 \`code\`；要看某一个的完整原因，带上那个 key 再查。\`pending\` 是还剩几个，推完了 \`status\` 是 \`done\`。刚推完的那一段可能晚几十秒才查得到。没开后台排队的服务端照旧回 400，请分批发送；中国大陆服务一次最多 500 个，当场推完、直接回结果。\`/info\` 里的 \`batch.max_keys\` 是这台服务端一次收几个。

~~~
curl https://{site}/{key} -H "Title: 磁盘告警" -H "Priority: 4" -d "剩余 3%"
curl https://{site}/ -H "Authorization: Bearer {key}" --data-urlencode "body=key 不在地址里"
curl https://{site}/{key} -H 'content-type: application/json' -d '{"markdown":"## 日报\\n- 完成 **3** 项\\n- \`make test\` 通过"}'
curl https://{site}/{key} --data-urlencode "title=验证码" -d body=482913 -d ttl=600 -d autoCopy=1
curl https://{site}/push -H 'content-type: application/json' -d '{"device_keys":["{key}"],"markdown":"# 部署完成\\n- v2.1 已上线\\n- 耗时 **3** 分钟"}'
curl https://{site}/push -H "Subtitle: 生产环境" -d "device_keys={key}" --data-urlencode "body=v2.1 已上线"
curl https://{site}/push/batch/{id} -H "Authorization: Bearer {key}"
~~~
`,
  },
  {
    id: "sounds",
    title: "铃声",
    md: `
\`sound\` 写下面的名字（带不带 \`.caf\` 都行）。名字按类开头：\`alert_\` 告警类，响、急，适合盯生产、值班和连响；\`chime_\` 提示类，日常提醒；\`soft_\` 轻柔类，小声、不打扰。接收者在 App 里给这个通道选过铃声的，以他选的为准；他自己录的、导入的铃声只在他手机上有，参数在 App 的铃声列表里长按复制，也可以直接写它在 App 里显示的名字（不分大小写，比如 \`sound=我的闹钟\`；下面对照表里的名字除外）。

| 名字 | 听起来 | 时长 |
|---|---|---|
| \`alert_urgent\` | 紧急三连：急促三声高音 | 0.7 秒 |
| \`alert_siren\` | 警笛：来回扫频，最抓耳 | 1.4 秒 |
| \`alert_radar\` | 雷达：低频脉冲，稳而不燥，适合值班 | 1.0 秒 |
| \`alert_ringer\` | 电铃：老式电铃一阵猛响，叫得醒人 | 1.5 秒 |
| \`alert_klaxon\` | 喇叭：粗响的两声长鸣 | 1.0 秒 |
| \`alert_whistle\` | 汽笛：一短一长两声，响亮不尖 | 1.3 秒 |
| \`alert_morse\` | 电码：滴滴答答的电报码 | 1.3 秒 |
| \`alert_digital\` | 电子：一串电子音飞快跳动 | 0.9 秒 |
| \`alert_bulletin\` | 快讯：几下铜管和弦，像插播新闻 | 0.8 秒 |
| \`alert_buzz\` | 嗡嗡：像手机在桌上震动 | 1.0 秒 |
| \`alert_heartbeat\` | 心跳：低沉的咚咚声，一秒一拍，适合值班 | 1.5 秒 |
| \`alert_fail\` | 出错音：两声往下沉，出错、构建失败 | 0.7 秒 |
| \`chime_soft\` | 清铃：清脆一声，日常提醒 | 0.5 秒 |
| \`chime_rise\` | 上行叮咚：三音上行，完成、恢复 | 0.6 秒 |
| \`chime_bell\` | 钟声：敲一下钟，余音悠长 | 2.6 秒 |
| \`chime_windbell\` | 风铃：几根铃管轻轻碰响 | 2.7 秒 |
| \`chime_crystal\` | 水晶：两下清亮的玻璃声 | 1.3 秒 |
| \`chime_marimba\` | 木琴：四个音的小句，轻快 | 1.1 秒 |
| \`chime_harp\` | 琶音：一串拨弦往上走 | 2.0 秒 |
| \`chime_sparkle\` | 闪烁：一把亮晶晶的高音 | 1.4 秒 |
| \`chime_steps\` | 台阶：五个音一级级往上 | 1.5 秒 |
| \`chime_fall\` | 下行：四个音往下走，收尾、结束 | 1.6 秒 |
| \`chime_door\` | 门铃：叮—咚，有人找 | 2.0 秒 |
| \`chime_success\` | 成功音：往上一跳，短促明亮 | 0.9 秒 |
| \`chime_fanfare\` | 号声：嗒、嗒、嗒——，报喜 | 0.8 秒 |
| \`chime_gong\` | 锣：低沉的一记，余音发暗 | 2.8 秒 |
| \`soft_whoosh\` | 嗖：嗖的一下，像发出去了 | 0.8 秒 |
| \`soft_night\` | 晚安：三个柔和的音慢慢往下 | 2.2 秒 |
| \`soft_drop\` | 水滴：两滴水，很轻 | 0.5 秒 |
| \`soft_tick\` | 滴答：几下轻巧的木块声 | 0.6 秒 |
| \`soft_chirp\` | 鸟鸣：几声清脆的啾啾 | 0.7 秒 |
| \`soft_flute\` | 笛音：一句短笛，悠扬 | 1.1 秒 |
| \`default\` | 系统默认 | — |
| \`none\` | 静音（\`silence\` \`silent\` \`mute\` 也算） | — |

从别的推送工具迁过来、脚本里写的是那边的铃声名的，不用改：下面这些名字（带不带 \`.caf\` 都行）一律换成听起来最接近的内置铃声，接收者在 App 里给自己的铃声起了同样的名字也不例外。

| 写的名字 | 响 |
|---|---|
| \`alarm\` | \`alert_ringer\` |
| \`anticipate\` | \`chime_rise\` |
| \`bell\` | \`chime_bell\` |
| \`birdsong\` | \`soft_chirp\` |
| \`bloom\` | \`soft_drop\` |
| \`calypso\` | \`chime_marimba\` |
| \`chime\` | \`chime_windbell\` |
| \`choo\` | \`alert_whistle\` |
| \`descent\` | \`chime_fall\` |
| \`electronic\` | \`alert_digital\` |
| \`fanfare\` | \`chime_fanfare\` |
| \`glass\` | \`chime_crystal\` |
| \`gotosleep\` | \`soft_night\` |
| \`healthnotification\` | \`chime_soft\` |
| \`horn\` | \`alert_klaxon\` |
| \`ladder\` | \`chime_steps\` |
| \`mailsent\` | \`soft_whoosh\` |
| \`minuet\` | \`chime_harp\` |
| \`multiwayinvitation\` | \`chime_door\` |
| \`newmail\` | \`chime_soft\` |
| \`newsflash\` | \`alert_bulletin\` |
| \`noir\` | \`chime_gong\` |
| \`paymentsuccess\` | \`chime_success\` |
| \`shake\` | \`alert_buzz\` |
| \`sherwoodforest\` | \`soft_flute\` |
| \`spell\` | \`chime_sparkle\` |
| \`suspense\` | \`alert_heartbeat\` |
| \`telegraph\` | \`alert_morse\` |
| \`tiptoes\` | \`soft_tick\` |
| \`typewriters\` | \`alert_urgent\` |
| \`update\` | \`soft_drop\` |

- 写了这两张表以外、接收者手机上也没有的名字，照样送达，响默认铃声；响应的 \`warnings\` 里会提醒一句。
- 旧版 App 只带最早的 5 个：\`alert_urgent\` \`alert_siren\` \`alert_radar\` \`chime_soft\` \`chime_rise\`。写了别的内置铃声（包括对照表换过去的），推给旧版时换成这 5 个里最接近的那个；接收者更新 App 之后就响上表写的。
- \`call=1\`：铃声连响约 30 秒（新版 App 在手机上把铃声接成一段长的），适合把人叫醒。和 \`repeat\` 一起用，就是每隔几分钟连响一次，直到有人点「知道了」。
- \`soundUrl\`：给一段音频的 http 或 https 地址，新版 App 下载后当这条的铃声 —— 比如服务器给每条告警合成一句语音，或者家里 Home Assistant 的 TTS（见[图片](#images)里的例子）。caf、m4a、mp3、wav 都行，6 MB、30 秒以内；10 秒内下载不完就用 \`sound\`。手机按地址缓存（30 天没用过才删），同一个地址不再下载：内容变了要换个地址（TTS 的地址按念的字算，字不同地址就不同）。旧版 App 不播链接铃声，响 \`sound\`。只在接收者自己建的通道里生效（这个通道关了「加载图片」也不下载）；加入的群里成员不下载，响的是自己给这个群选的铃声。\`call=1\` 不受影响，群里照样连响。
- 静默送达的消息（\`passive\`、免打扰时段、接收者静音了这个通道）一律不响，\`call\`、\`soundUrl\` 也不例外。
- 普通 App 的通知压不过静音键。真正突破静音要 Apple 单独批的「紧急提醒」权限，拿到之前 \`level=critical\` 按时效性送达。

~~~
curl https://{site}/{key} --data-urlencode "title=机房温度过高" -d sound=alert_siren -d call=1 -d level=timeSensitive
~~~
`,
  },
  {
    id: "images",
    title: "图片",
    md: `
\`image\` 给一张大图，\`images\` 再给几张（连 \`image\` 一共最多 4 张，新版 App）。通知右边显示第一张；长按通知展开，左右划着看每一张；App 历史里每张都在，点开全屏能存相册、复制、分享。

~~~
curl https://{site}/{key} -H 'content-type: application/json' -d '{"title":"门口有人","image":"https://cam.example.com/a.jpg","images":["https://cam.example.com/b.jpg","https://cam.example.com/c.jpg"]}'
~~~

- 地址写 http 或 https。手机自己去这个地址下载，服务器不经手、不转存。每张 10 MB 以内；20 MB 以内的大照片（JPEG、HEIC）新版 App 缩小了再显示，像素太多的大 PNG 通知上不显示（App 历史里照样能点开）。
- http：公网的、局域网里的（家里的摄像头、NAS、Home Assistant）都行，新版 App 在接收者自己建的通道里原样加载。http 是明文：同一个网络里的人看得到、改得了这张图、这段语音。局域网的地址要手机连着同一个网络才下得下来；第一次要在 App 里允许「本地网络」，通知体检里看得到开没开。
- 加入的群：成员的手机只认 https —— http 换成同一个地址的 https 去取，取不到就不显示；局域网的地址（局域网 IP、\`.local\`、不带点的名字、\`.lan\`、\`.home.arpa\`）不加载：群主写的地址不能让成员的手机去请求成员自己家里的设备。群主自己的手机照原样。
- 旧版 App 只显示 \`image\`，只加载 https：公网的 http 推给它们时换成同一个地址的 https，局域网的 http 它们不显示。响应的 \`warnings\` 里说有几台旧版。
- 每条推送到达时手机都重新下载：地址不变、图在变的（摄像头的 \`snapshot.jpg\`），每条通知拿到的都是推送那一刻的新画面，下好的那份存在手机上。当时没下成的（不在家、关了自动加载），之后在历史里点开才去取，那时拿到的是那时的画面。
- 4KB 放不下时先拿掉第 2 张起的图，还放不下才截正文，\`warnings\` 里写明。

### 例子：Home Assistant 的摄像头截图和语音播报

Home Assistant 在家里的局域网里：图片、语音直接给它自己的地址，不用传到公网。先在 \`configuration.yaml\` 里加两个 \`rest_command\`：\`pigeon\` 推送（\`{key}\` 换成通道的推送 key），\`tts_url\` 让 Home Assistant 把一句话合成好、给出 mp3 的地址（它自己的 REST 接口 \`POST /api/tts_get_url\`）：

~~~
rest_command:
  pigeon:
    url: "https://{site}/{key}"
    method: POST
    content_type: "application/json"
    payload: '{"title": "{{ title }}", "body": "{{ body }}", "image": "{{ image }}", "soundUrl": "{{ sound }}"}'
  tts_url:
    url: "http://localhost:8123/api/tts_get_url"
    method: POST
    headers:
      authorization: !secret ha_bearer
    content_type: "application/json"
    payload: '{"engine_id": "tts.google_translate_zh_cn", "message": "{{ message }}"}'
~~~

\`secrets.yaml\` 里写 \`ha_bearer: "Bearer 长期访问令牌"\`（令牌在 Home Assistant 个人资料页最下面创建）；\`engine_id\` 换成你用的 TTS 实体。自动化里先合成、再推送：

~~~
- action: rest_command.tts_url
  data:
    message: 前门有人
  response_variable: tts
- action: rest_command.pigeon
  data:
    title: 门口有人
    body: 前门的摄像头拍到了人
    image: "http://homeassistant.local:8123{{ state_attr('camera.front_door', 'entity_picture') }}"
    sound: "http://homeassistant.local:8123{{ tts.content.path }}"
~~~

- 截图：摄像头实体的 \`entity_picture\`（\`/api/camera_proxy/…?token=…\`）里带的 token 几分钟换一次。推送时现取的地址当场有效，手机收到就下载、存一份，拿到的是推送那一刻的画面；之后在历史里看的是存好的那份。
- 语音：\`tts.content.path\` 是 \`/api/tts_proxy/….mp3\`，按念的字算，同一句话地址不变 —— 手机按地址缓存，念过的不再下载。

手机在家里的 Wi-Fi 上时，通知里就是这张截图，铃声念的是这句话；在外面用流量时下不下来，通知照常到，响原来的铃声。
`,
  },
  {
    id: "responses",
    title: "返回码",
    md: `
都是 JSON：\`{"code": 状态码, "message": "说明", "data": {…}, "timestamp": 秒}\`。\`data.id\` 是这条消息的 id（没给就由服务端生成）；\`data.delivered\` / \`data.devices\` 是送到了几台、一共几台；\`data.warnings\` 是中文提示（截短了什么、发送令牌的限制改了什么）；\`data.ignored\` 是这一版不生效的参数；要了实时活动时 \`data.live\` 是开出了几个（\`started\`），恢复、撤回时是收起了几个（\`ended\`）。

| 状态码 | 意思 |
|---|---|
| 200 | 收下了。\`data.suppressed\` 为 \`"duplicate"\` 是和刚才那条一样、被去重合并了，不必重发；\`quieted\` 说明赶上了通道的免打扰时段，\`muted\` 是因为接收者静音了这个通道、给它设了更高的最低提醒级别、或者把这条消息的分组（\`group\`）设成了免打扰或只静默送达而静默送达的设备数；\`throttled\` 为 \`"quiet"\` 是这一分钟推得太多、这条静默送达了（见[一分钟能推多少条](#faq)） |
| 400 | 请求本身有问题：没有内容可推、只收加密的通道收到了明文、撤回没带 \`id\`、按钮或回调地址写错了，\`message\` 里写着原因 |
| 403 | 这个通道已被停用，或者这个发送令牌被通道的创建者停用了 |
| 404 | key 不存在：检查推送地址有没有抄错 |
| 410 | 地址已停用：通道换了推送地址、或者删掉了这个发送令牌（30 天内都这样回）。也可能是这个通道下没有能收的设备 —— 在手机上重新打开 App 即可恢复。\`message\` 写明是哪一种 |
| 413 | 太长：请求体超过 64 KB（\`/hook\` 和兼容地址 1 MB），或者截短文字之后仍然放不下 |
| 429 | 发得太频繁：每个通道一分钟里超过约 60 条的照样送到、只是静默（不响、不亮屏，\`throttled: "quiet"\`，\`warnings\` 里写明），超过约 300 条才回 429；开了「高频通道」的个人通道是约 300 条、约 1200 条。发送令牌还可以有自己的每分钟上限。带 \`Retry-After\`，详见[一分钟能推多少条](#faq) |
| 502 | 服务端或 Apple 的问题，不是你的请求出错，稍后再试 |

推送接口的响应带 \`Server-Timing\` 头：\`deliver\` 是交给 Apple 到 Apple 回话用了多少毫秒，\`total\` 是从收下请求算起。慢在哪一段，\`curl -v\` 一眼看得到。

还带标准的 \`RateLimit-Policy\` 头（IETF 的 RateLimit 头字段草案），写明这个通道每分钟的两档：\`"ring";q=60;w=60, "max";q=300;w=60\` —— \`ring\` 是照常响的条数，\`max\` 是最多收的条数。静默送达的那条另带 \`RateLimit: "ring";r=0;t=60\`，429 另带 \`RateLimit: "max";r=0;t=60\`。脚本读这两个头就知道该放慢到多少，不必解析中文。

\`data.warnings\` 里常见的几种：路径里的 \`/\` 拼回了正文；图片地址不是网址、是局域网的 http、给旧版 App 换成了 https；\`sound\` 不是内置铃声；\`level=critical\` 暂时按时效性送达；\`call=1\` 的这条不出声所以不连响；\`ttl\` 超过 30 天；这一分钟推得太多、这条静默送达；Markdown 太长只推了纯文字版。都只是提醒，消息照常送达。

群机器人格式的请求按原来那一家的样子回话，见[兼容别家格式](#compat)；MCP 回 JSON-RPC，见 [MCP](#mcp)。
`,
  },
  {
    id: "tokens",
    title: "发送令牌：给每个来源一个地址",
    md: `
一个通道除了自己的推送地址，还可以发出最多 10 个发送令牌：给 NAS 一个、给 Grafana 一个、给家里人的网页链接一个。每个令牌有名字，推出去的通知上写着「来自：NAS」（payload 带 \`from\`，重复提醒的补发也带）；可以单独停用、限定最高级别和每分钟条数，哪个来源最吵也看得出来。令牌只能推送，看不到通道收到的其他消息，也改不了任何设置。在 App 的通道设置里「发送令牌」一节新建。

令牌长这样：\`st_\` 加 43 个字符。凡是能写 key 的地方都能用它：路径、\`Authorization: Bearer\`、\`/push\`、\`/hook/{令牌}/…\`、群机器人的兼容地址、\`/mcp/{令牌}\`、回执查询、[加密工具](#e2e)。

~~~
curl https://{site}/st_xxxx/备份完成
curl https://{site}/ -H "Authorization: Bearer st_xxxx" -d "磁盘满了"
curl https://{site}/hook/st_xxxx/grafana -H 'content-type: application/json' -d @alert.json
~~~

- **最高级别**：\`passive\` / \`active\` / \`timeSensitive\`。高于它的按它送，响应的 \`warnings\` 里写明；设在 \`active\` 及以下的，也不能要求重复提醒。
- **每分钟条数**：1–60。超了回 429，不占通道每分钟的额度 ——一个吵闹的来源先被拦下，别的照常推得进来。Alertmanager 一组里单独推出去的每一条都算一条。
- **停用**：推送回 403「已被通道的创建者停用」，恢复之后照常能用。
- **消息 id**：令牌推的消息，id 前面自动加上这个令牌的前缀（\`~\` + 8 个字符 + \`~\`，响应里的 \`id\` 就是加过的；加上之后超过 64 字节的换成摘要）。同一个令牌之后带原来的 id 或响应里的 id 都行 —— 替换、撤回、\`status=resolved\`、查回执；别的来源用了同一个 id 也互不影响：令牌碰不着群主和别的令牌推的消息，也查不到它们的回执。用推送 key 查令牌推的消息，要用加过前缀的 id。
- **按钮**：令牌推的消息可以带打开链接、复制和不带地址的[按钮](#actions)；要服务端代发请求的按钮（\`http\`、带地址的 \`reply\`）回 400 —— 代发的请求带着通道回调密钥的签名，去哪、带什么只能由通道的创建者定：用推送 key 推，或者请他设成通道默认按钮。
- **令牌明文只在新建时给一次**：服务端只存它的 SHA-256，丢了就删掉重建。
- **网页**：每个令牌还有一个 \`https://{site}/s/{令牌}\`，打开先写明「发给：{通道名}」，只能填标题、内容和级别，适合发给不写代码的人。令牌停用、删掉之后这一页直接说「已停用」「已失效」。链接末尾带上 \`#k={通道加密密钥}\` 时内容在浏览器里加密好再发，只收加密消息的通道也能用；没带密钥的，这样的通道打开就说明要带密钥、不给能发明文的表单（见[网页发送](#web)）。

**换了推送地址之后**（App 里「更换推送地址」，即 \`POST /account/{id}/channels/{cid}/key\`），旧地址立即失效，30 天内再用它推的收到 410「地址已停用：请到 App 里复制新地址」，而不是「key 不存在」；通道的创建者一天最多收到一条静默提醒「旧地址还有人在用」，写明请求从哪个入口、用什么程序发来（比如「/{key} · curl/8.4.0」「/hook/{key}/grafana · Grafana/10.2.0」），方便找出还没换地址的脚本。删掉的发送令牌同样处理。

**换错了可以撤销**：这 30 天里，换地址的那台手机在通道设置里点「撤销更换，恢复旧地址」；别的设备上点「粘贴旧地址恢复」、贴上旧地址也能恢复（\`POST /account/{id}/channels/{cid}/key-restore\`，请求体 \`{"key": "旧地址或 key"}\`，只有创建者能用，每个账号每小时最多 10 次）。服务端只认这个通道自己 30 天内换下来的地址，别的通道的、编的、更早的一律不认；通道升级成群组之后，升级之前换下的地址不能再恢复。恢复后刚才在用的新地址同样停用、回 410，一分钟内各处生效。如果当初是因为地址泄露才换的，恢复后拿到旧地址的人又能推送。\`GET …/key-status\` 列出换下来的地址到哪天为止回「地址已停用」、最近一次提醒是哪天。

**计划内的更换，可以让旧地址再用 7 天**：个人通道换地址时选「旧地址再用 7 天」（请求体 \`{"grace_days": 7}\`，最多 7 天），这 7 天里新旧两个地址都能推，慢慢把各处的配置改过来，告警不断。用旧地址推的照常送达，路径式、\`/push\`、\`/hook\`、群机器人格式和 MCP 的回应 \`warnings\` 里多一句「这是换下来的旧推送地址，X 天后停用」（Alertmanager 不看回应，它的那一组照常推、不加这句）；你每天最多收到一条静默提醒「旧地址还在用」，写明入口和程序。到期自动停用，之后和立即停用的一样：回 410、每天提醒、30 天内能恢复（30 天从停用那天算）；停用之后第一条被拒的推送就会提醒你，不会因为当天在宽限里提醒过就等到第二天。默认不选，旧地址立即停用；地址泄露了、被人滥发时就该立即停用（请求体带 \`"leaked": true\` 时服务端一律立即停用）；群组不能选。换地址的回应里带 \`grace_until\`（旧地址停用的时刻，毫秒），要了却没留的带 \`grace_refused\`（\`leaked\` 或 \`group\`）。这几天里再换一次地址、恢复别的旧地址、通道变成群组，还在用的旧地址都会当场停用；改完了想提前停用，点「现在停用旧地址」（\`DELETE /account/{id}/channels/{cid}/key-grace\`）。\`GET …/key-status\` 里还在宽限里的那一项带 \`grace_until\`，回应带 \`grace_days\` 说明服务端支持这个选项。

管理接口只有通道的创建者能调（成员 403），请求头 \`Authorization: Bearer {账号凭据}\`：

| 接口 | 说明 |
|---|---|
| \`GET /account/{id}/channels/{cid}/tokens\` | 全部令牌，不含明文：\`{"tokens": [{id, name, hint, max_level?, per_minute?, disabled, created_at, count, last_used_at?}], "limit": 10}\` |
| \`POST /account/{id}/channels/{cid}/tokens\` | 新建：\`{"name", "max_level"?, "per_minute"?}\`，名字 20 字以内、同一通道不重名；回 \`{"token", "value": "st_…", "push_url", "page_url"}\` |
| \`PATCH /account/{id}/channels/{cid}/tokens/{tid}\` | 改 \`name\`、\`max_level\`、\`per_minute\`（给 \`null\` 去掉限制）、\`disabled\` |
| \`DELETE /account/{id}/channels/{cid}/tokens/{tid}\` | 删除；之后 30 天里还用它推的收到 410 |
`,
  },
  {
    id: "adapters",
    title: "适配器：直接接第三方 webhook",
    md: `
\`POST https://{site}/hook/{key}/{适配器}\`，把这个地址填进对应服务的 webhook 设置，不用写转换代码。

| 适配器 | 说明 |
|---|---|
| \`github\` | 构建失败、需要审批、PR 与 Issue、Release、push。Content type 选 \`application/json\`，事件勾上 Workflow runs、Issues、Pull requests、Releases |
| \`grafana\` | 告警触发与恢复，同一组告警合并成一件事、显示持续时长。建好 contact point 后要在 Notification policies 里挂上 |
| \`uptimekuma\` | 掉线与恢复、证书快到期。要在每个监控项里勾上这条通知 |
| \`alertmanager\` | 每条告警单独一条消息：按 fingerprint 各自计时、各自恢复；严重程度决定提醒强度；点开是 runbook 或告警来源 |
| \`json\` | 任意 JSON：标题取 title、name、event、status 这类常见字段，正文取前 6 个字段，排成「键：值」 |

推出去的通知上写着来源：「来自：GitHub」「来自：Grafana」「来自：Uptime Kuma」「来自：Alertmanager」（\`json\` 不写）。地址里的 key 可以换成[发送令牌](#tokens)：这时写的是「来自：{令牌名}」，按令牌的限制收。

### Alertmanager

~~~
receivers:
  - name: pigeon
    webhook_configs:
      - url: https://{site}/hook/{key}/alertmanager
        send_resolved: true
~~~

- 每条告警的 \`id\` 是 \`am-{fingerprint}\`：几台机器上同名的告警各算各的，一台恢复只了结它自己。
- \`severity\` 是 \`critical\` 的按时效性提醒，\`warning\` 普通，\`info\` 静默；恢复一律静默。
- 一组有好几条时，副标题写着「本组 3 条触发」，通知中心里按组叠在一起。组里有新告警加入、有告警恢复时，只推新的和恢复的；已经推过、还在触发的不再响一遍，在新消息里点名。推过哪几条按组记在服务端（只有告警指纹和触发时刻）；没推出去的不记，下次照推。
- 组里什么都没变的重发（\`repeat_interval\` 到了）整组照推：那是 Alertmanager 在提醒「还没好」。
- 通道额度用完、或者 Apple 没接，还有触发中的告警没推出去：回 503 和 \`Retry-After\`，Alertmanager 过一会儿整组重发，推过的不会再响，只补上没推出去的。
- 一次最多推 10 条消息：超出的并成最后一条「另有 N 条」（它不重复提醒）。通道每分钟的额度按条算。
- 点开通知打开 \`runbook_url\`，没有就打开 \`generatorURL\`。

### 任意 JSON

~~~
curl https://{site}/hook/{key}/json -H 'content-type: application/json' -d '{"event":"备份","status":"失败","host":"nas","disk":"/data"}'
~~~

推出去是「备份 · 失败」，正文是 \`host：nas\`、\`disk：/data\`。字段名像凭据的（token、secret、password、sign……）一律不进推送。\`severity\`（或 \`level\`、\`priority\`）按严重程度读：\`critical\`、\`high\` 按时效性提醒，\`info\`、\`low\` 静默送达；请求体里的 \`id\`、\`repeat\` 不当推送参数。直接推到 \`/{key}\` 的 JSON 里没有认得的正文字段时，也按这个规则兜底。
`,
  },
  {
    id: "compat",
    title: "兼容别家格式：换个域名就能迁过来",
    md: `
### 工具自带的推送选项：key 紧跟在域名后面

不少面板、监控、签到工具自带一种「iOS 推送」选项，只让你填「服务器地址」和「key」，或者填一个完整的推送地址。服务器填 \`https://{site}\`，key 填 Pigeon 的（或者一个[发送令牌](#tokens)）；只有一个地址框的，填完整推送地址 \`https://{site}/{key}\`。请求怎么拼都不用改，下面这几种 Pigeon 都认：

| 请求长这样 | 说明 |
|---|---|
| \`GET /{key}/{正文}\`、\`/{key}/{标题}/{正文}\`、\`/{key}/{标题}/{副标题}/{正文}\` | 路径式。正文里有没编码的 \`/\` 时，多出来的部分拼回正文 |
| \`GET /{key}?title=…&body=…\`、\`POST /{key}\`（表单或 JSON） | 参数同[参数表](#params) |
| \`POST /push\`，请求体（JSON、表单）里给 \`device_key\` 或 \`device_keys\` | 一次推给几个 key，规矩见[写法](#params)。推给一群人用群组的推送地址，不受批量上限 |
| 请求体里是 \`ciphertext\` + \`iv\` | Pigeon 自己的加密格式（AES-256-GCM），见[端到端加密](#e2e) |

和你原来的工具可能不一样的几处：

| 参数 | Pigeon 怎么处理 |
|---|---|
| \`call=1\` | 新版 App 把铃声连响约 30 秒 |
| \`level=critical\` | 拿到 Apple 的紧急提醒权限之前按时效性送达，\`warnings\` 里写明 |
| \`sound\` | 认[内置铃声](#sounds)的名字；别的工具常用的铃声名（\`alarm\` \`bell\` \`glass\` \`minuet\`……）换成听起来最接近的内置铃声，对照表见[铃声](#sounds)；其余手机上没有的名字响默认铃声，\`warnings\` 里写明。\`silence\` \`silent\` \`mute\` 都是静音 |
| \`soundUrl\` | 新版 App 下载后当这条的铃声 |
| \`ttl\` | 有效期：新版 App 到点从历史里删掉，5 分钟以上的，锁屏上的也撤掉；旧版 App 照常留着 |
| \`action\` | \`none\` 只打开 App，\`alert\` 弹出复制、分享等操作，\`copy\` 点了就复制好（群里当 \`alert\`；新版 App） |
| \`autoCopy\`、\`automaticallyCopy\` | 自动复制；没给 \`copy\` 时复制正文 |
| \`markdown\` | 锁屏上是纯文字，App 里按格式显示 |
| \`badge\` | 接收方在 App 里选了由这个通道设图标数字才生效（只限自己建的、不是群组的通道），没选时图标上照旧是未读条数，\`warnings\` 里提醒一句；\`0\` 清掉图标上的数字（iOS 可能会顺带收起通知中心里信鸽的通知，历史里的还在）。群组里不生效 |
| \`volume\` | 不生效，列在 \`data.ignored\` 里 |
| \`ciphertext\` | 只认 AES-256-GCM（Pigeon 的加密工具、命令包装器、网页发送都是这一种），别的加密方式解不开 |

明文 http 的请求一律回 400，不跳转：推送地址和内容在路上会被人看到，这是有意的。

~~~
curl https://{site}/{key}/备份完成/NAS/用了3分钟
curl https://{site}/push -H 'content-type: application/json' -d '{"device_key":"{key}","title":"备份完成","body":"用了 3 分钟","sound":"chime_rise"}'
~~~

### 群机器人地址

只会往群机器人发消息的工具（面板、监控、CI、签到脚本），把机器人地址的域名换成 \`{site}\`、把 key 换成 Pigeon 的（或者一个[发送令牌](#tokens)）就行，请求体不用改。Pigeon App 的「通道设置 → 从别的工具迁过来」里列着这个通道的每一条，点一下就复制；把原来的地址粘贴进去，它会认出该换哪条。

| 原来的地址长这样 | 换成 |
|---|---|
| \`https://…/cgi-bin/webhook/send?key=…\` | \`https://{site}/cgi-bin/webhook/send?key={key}\` |
| \`https://…/robot/send?access_token=…\` | \`https://{site}/robot/send?access_token={key}\` |
| \`https://…/open-apis/bot/v2/hook/…\` | \`https://{site}/open-apis/bot/v2/hook/{key}\` |
| \`https://…/api/webhooks/{数字}/…\` | \`https://{site}/api/webhooks/0/{key}\` |
| \`https://…/services/…/…/…\` | \`https://{site}/services/x/{key}\` |

~~~
curl 'https://{site}/cgi-bin/webhook/send?key={key}' -H 'content-type: application/json' -d '{"msgtype":"text","text":{"content":"部署完成\\nv2.3 已上线"}}'
~~~

- 认得四种消息结构：\`{msgtype, text | markdown | link | actionCard | feedCard | news | template_card}\`、\`{msg_type, content: {text | post}, card}\`、\`{content, embeds: [{title, description, url, fields, image}]}\`、\`{text, blocks, attachments}\`。这几种结构的 JSON 直接推到 \`https://{site}/{key}\` 也认。
- 取法：卡片或图文的标题当标题；多行文字第一行当标题、其余当正文；按钮和标题上的链接当点击链接，没有时用名字里带 URL、链接、地址的字段；图片当大图；字段排成「名字：值」。块级的 Markdown 标记换成通知里读得顺的样子（\`#\` 标题、\`>\` 引用去掉，列表换成「• 」，表格一行排成「a · b」），\`<font>\` 这类标签去掉，加粗和链接保留。图文、卡片一次带好几条的，第一条展开，其余列出标题。
- 消息里 @ 了所有人（\`isAtAll\`、\`@all\`、\`<!channel>\`、\`@everyone\`……）的，按时效性提醒。
- embeds、blocks 风格的消息带了 \`username\` 的，通知上写「来自：{username}」；用[发送令牌](#tokens)推的，写令牌名。推给群组时，这个名字和标题、正文一样不能含群组里不允许的内容。
- 请求里的 \`timestamp\`、\`sign\` 不看：Pigeon 靠地址里的 key 认人，地址本身就是凭据。
- 回话也按原来那一家的样子：成功回 \`{"errcode":0,"errmsg":"ok"}\`、\`{"code":0,"msg":"success"}\`、\`204\`（带 \`?wait=true\` 时回带 \`id\` 的消息）或纯文字 \`ok\`；失败时 HTTP 状态码照实给（停用的令牌 403、换掉的地址和删掉的令牌 410），原因是中文。
- 地址后面还可以拼 Pigeon 自己的参数，比如 \`&level=passive\`、\`&repeat=5\`、\`&actions=…\`，它们盖过从消息里读出来的。
- 图片、文件、语音这类消息转不过来，只推一句「[图片]」提示。

### 国内推送服务的参数写法

签到脚本、面板、RSS 工具里内置的写法，换掉域名和 key 照样能用：

| 写法 | Pigeon 怎么读 |
|---|---|
| \`/{key}.send?title=…&desp=…\` | 地址末尾的 \`.send\` 忽略；\`desp\` 是正文，按 Markdown 读：标题、引用的记号去掉，列表换成「• 」，表格一行排成「a · b」 |
| \`text\` + \`desp\` | \`text\` 是标题、\`desp\` 是正文（只有 \`text\` 时它是正文） |
| \`title\` + \`content\` | 标题 + 正文 |
| \`content\` + \`summary\` | 正文 + 摘要（摘要当副标题） |
| \`template\`、\`contentType\`、\`type\` | 正文的格式：\`html\`（或 \`contentType=2\`）转成文字；\`json\` 排成「键：值」；\`markdown\`（或 \`contentType=3\`）同 \`desp\` 的处理；\`txt\` 照原样；\`type=image\` 时正文是图片地址 |
| \`tags=a\\|b\` | 竖线分隔的标签 |
| \`channel\` \`topic\` \`token\` \`openid\` \`callbackUrl\` \`uids\` … | 别家特有、Pigeon 用不上：不生效，列在响应的 \`data.ignored\` 里，值不进推送 |

~~~
curl https://{site}/{key}.send --data-urlencode "title=签到成功" --data-urlencode "desp=连续 12 天"
curl https://{site}/{key} -d text=构建完成 --data-urlencode "desp=**main** 分支 · 用时 3 分钟"
~~~
`,
  },
  {
    id: "heartbeat",
    title: "心跳：定时任务有没有按时跑完",
    md: `
在 App 的监控里新建「心跳」，拿到报到地址。定时任务跑完来报个到，过了约定的时间没来就提醒你：

~~~
curl -fsS https://{site}/hb/{id}
curl -fsS https://{site}/hb/{id}/fail -d "磁盘满了"
curl -fsS https://{site}/hb/{id}/start
curl -fsS https://{site}/hb/{id}/$?
~~~

- 报到用 GET、POST、HEAD 都行；报告失败只收 POST（\`-d\` 或 \`-X POST\`），失败会立刻提醒，说明也可以放在 \`?msg=\` 里。
- 按退出码报：\`/hb/{id}/0\` 是正常报到，\`1\`–\`255\` 是失败，提醒里写「退出码 N」。\`curl …/$?\` 默认是 GET，也收。
- \`/start\` 记下开始跑的时刻：下一次报到（正常、失败、退出码都算）的回应里带 \`duration_ms\`，提醒里写「这次用时 3 分 20 秒」；开始了却一直没报到的，「没有按时上报」里会多一句「这一轮已经跑了 40 分钟，还没结束」，分得清是没跑起来还是跑起来卡住了。\`/start\` 本身不算报到；离上次记下的开始不到 4 分钟的不记。
- 第一次报到之前不会提醒；失联只提醒一次，任务回来报到时推「恢复」。
- 监控和心跳的提醒是服务端写的，标题和正文按 App 里选的语言显示（简体中文、繁体中文、英文、日文、韩文、意大利文、土耳其文），群里每个人看自己的语言；任务附的说明照原样。实时活动（锁屏、灵动岛）上的标题暂时还是中文。
- 地址贴进聊天时，链接预览和浏览器预取不算报到，也不会替你报失败。
- 和[命令包装器](#cli)一起用：\`pigeon run -- ./backup.sh && curl -fsS https://{site}/hb/{id}\`，失败时有详细输出，成功时只报到。

一个脚本从头到尾这样接：

~~~
curl -fsS https://{site}/hb/{id}/start
./backup.sh
curl -fsS https://{site}/hb/{id}/$?
~~~

网站监控也在 App 的监控里建：从 Cloudflare 的境外节点访问，每次最多等 5 秒，连续两次失败才推「掉线了」。暂停、每周的维护窗口、立即检测、历史和可用率见[监控管理](#watches)。
`,
  },
  {
    id: "watches",
    title: "监控管理：暂停、维护窗口、立即检测、可用率",
    md: `
这些在 App 的监控详情里都点得到；下面是 App 用的接口，凭账号的 \`Authorization: Bearer {secret}\`，只有监控的创建者能调，别人的一律 404。

| 接口 | 说明 |
|---|---|
| \`GET /account/{id}/watches\` | 我建的全部监控 |
| \`POST /account/{id}/watches\` | 新建：\`kind\`（\`up\` / \`keyword\` / \`heartbeat\`）、\`channelId\`、\`url\`、\`keyword\`、\`present\`、\`intervalMinutes\`、\`graceMinutes\`、\`name\`、\`level\`、\`repeat\`、\`maintenance\` |
| \`PATCH /account/{id}/watches/{wid}\` | 编辑：只放要改的字段，校验和新建一样 |
| \`POST /account/{id}/watches/{wid}/check\` | 立即检测（网址监控） |
| \`GET /account/{id}/watches/{wid}/history?tz=Asia/Shanghai\` | 历史与可用率 |
| \`DELETE /account/{id}/watches/{wid}\` | 删除；它排着的重复提醒一并停掉 |

### 暂停和维护窗口

- \`paused_until\`：毫秒时刻 = 暂停到那时（最长一年），\`0\` = 一直暂停，\`null\` = 恢复。暂停期间网址不抓、心跳不判失联；恢复后心跳重新计时，给一整个「间隔 + 宽限」。
- \`maintenance\`：每周的维护窗口，\`{"days": [7], "start": "03:00", "end": "04:00", "tz": "Asia/Shanghai"}\`，\`null\` 去掉。\`days\` 是窗口开始的那几天（1 = 周一 … 7 = 周日），\`end\` 不晚于 \`start\` 时跨到第二天，两者相同是整整 24 小时。窗口里照常检查、照常记录，只是不推告警。
- 这两段时间里压下的告警不会丢：结束时还没恢复，补推一条并写明「维护窗口内掉线，到现在还没恢复」；期间已经好了就什么都不推。之前推过「掉线了」的事在这期间恢复，照样推「恢复了」，只是静默送达。

### 编辑的规矩

- 掉线（\`up\`）和关键词（\`keyword\`）可以互换；网址监控和心跳不能互相改。心跳改了什么报到地址都不变。
- 换通道时新通道也得是自己建的、没被停用、不是只收加密的。\`level\`、\`repeat\` 给 \`null\` / \`0\` 去掉。
- 名字当初没起的，换网址时跟着换；心跳的宽限当初是缺省值的，改间隔时按新间隔重算。
- 换了盯法（类型、关键词、出现还是消失）按新建处理，第一次检查不提醒；暂停、换通道、换盯法时，原来那件事排着的重复提醒一并停掉。

### 立即检测、历史

- 立即检测回 \`{"result": {"status", "ok", "detail", "response_ms", "checked_at"}, "alerted", "watch"}\`。真的掉线了照样推告警，同一次掉线只推一次。每个监控每分钟最多一次（刚被定时检查过也算），超了回 429；心跳没有网址可查，回 400。
- 历史：\`changes\` 最近 20 次状态变化；\`checks\` 最近 24 小时的每次检查（心跳是每次报到，\`ms\` 是运行用时）；\`daily\` 最近 30 天按 \`tz\` 的日期汇总；\`uptime_24h\` \`uptime_7d\` \`uptime_30d\`。可用率按时长算，暂停期间、维护窗口里的异常不计入，还没有数据时是 \`null\`。
- 监控和心跳的告警 payload 都带 \`watch_id\`，等于监控视图里的 \`ref\`，App 凭它打开监控详情。心跳的 \`ref\` 由报到地址单向推出来，群成员拿不到报到凭据。
`,
  },
  {
    id: "repeat",
    title: "重复提醒与认领",
    md: `
要紧的事可以一直提醒，直到有人处理：

~~~
curl https://{site}/{key} -d id=db-01 -d repeat=5 -d level=timeSensitive --data-urlencode "title=主库连不上" --data-urlencode "body=db-01 无响应"
curl https://{site}/{key} -d id=db-01 -d status=resolved --data-urlencode "body=db-01 已恢复"
curl https://{site}/{key} -d id=db-01 -d delete=1
~~~

- \`repeat\` 是间隔分钟数（5–60，\`1\` / \`true\` 即 5），从第一次推送算起最长一小时。\`passive\` 的消息不重复。
- 停下来的办法：点通知上的「知道了，别再提醒」（个人通道）或「我来处理」（群组）；同一个 \`id\` 推 \`status=resolved\`；或者 \`delete=1\` 撤回。
- 群组里第一个点「我来处理」的人会广播给所有人，各人的原通知原地换成「某某 正在处理」。同一个 \`id\` 推来 \`status=resolved\` 之后，下次再触发要重新有人接手。
- 每个通道同时最多 10 条、同一个人名下的通道加起来最多 30 条在重复提醒；满了的照常送达，只是不再重复，响应里带 \`repeat_skipped\`。
- 推送带了 \`callback\` 的，最后一次提醒也响过了还没人认领时，回调收到一条 \`expired\` 事件，见[回执与回调](#receipts)。
- 撤回（\`delete=1\`）：锁屏和通知中心里的原通知换成「此消息已撤回」，App 历史里删掉这条。已经被人看到的收不回来。
`,
  },
  {
    id: "actions",
    title: "通知按钮",
    md: `
\`actions\` 让通知上带按钮，最多 3 个。长按通知（或在通知里展开）就能直接处理，不用先打开 App；历史里的卡片和详情里也点得到。

~~~
curl https://{site}/{key} -d id=deploy-42 --data-urlencode "title=生产要发版" --data-urlencode "actions=查看=https://ci.example.com/run/42; !回滚=POST https://ci.example.com/rollback/42"
curl https://{site}/{key} -H 'content-type: application/json' -d '{"title":"验证码 482910","body":"有人在登录","actions":[{"type":"copy","label":"复制","value":"482910"},{"type":"reply","label":"回一句","url":"https://bot.example.com/reply"}]}'
~~~

简写是 \`名字=目标\`，分号或换行隔开；名字前加 \`!\` 是危险操作（红色、点之前要解锁手机）：

| 简写 | 按钮 |
|---|---|
| \`查看=https://…\` | 打开链接。也可以是别的 App 的地址：\`shortcuts://run-shortcut?name=…\`、\`tel:10086\` |
| \`回滚=POST https://…\` | 由服务端代发请求（\`GET\` \`PUT\` \`PATCH\` \`DELETE\` 同理） |
| \`单号=copy:SF1234\` | 复制 |
| \`回复=reply\` 或 \`回复=reply https://…\` | 弹出输入框回一句话，给了地址就把回复也发过去 |
| \`收到\` | 只有名字：点了只记进回执、发给回调 |

JSON 写法每个按钮的字段：\`type\`（\`open\` \`http\` \`copy\` \`reply\`）、\`label\`（必填，20 字以内）、\`url\`、\`method\`、\`headers\`（最多 8 个，\`Host\`、\`X-Pigeon-*\` 这类由服务端定的不能改；按钮连同请求头会发到每个接收者手机上，\`Authorization\`、\`Cookie\` 这类凭据不收，别的头里也别放密钥 —— 接收方靠[签名](#receipts)确认请求来自 Pigeon）、\`body\`、\`value\`（\`copy\` 要复制的内容）、\`destructive\`、\`auth\`。

- \`open\`、\`copy\` 在手机上就地完成。\`http\`、\`reply\` 交给服务端代发：payload 里带着按钮定义和服务端签的 \`act_sig\`，点按时 App 原样交回 \`POST /account/{id}/channels/{cid}/actions\`（\`{message_id, index, actions, act_sig, reply_text}\`，回 \`{status, ok, error}\`），服务端确认这组按钮真是这个通道推出去、一个字没改过，再替你去请求。
- 群组只接收消息，不支持 \`reply\`（回一句）按钮：推到群组时这类按钮会被去掉，\`warnings\` 里说明原因。
- 代发（\`http\`、\`reply\`）的地址只收 https 的公网域名（不收 IP、内网域名、带账号密码的地址、Pigeon 自己）。代发最多等 5 秒，重定向只跟同主机、同端口的 https，最多 3 跳。
- \`open\` 是手机自己打开：网页的规矩同上，另外也收别的 App 的地址（\`shortcuts://\`、\`tel:\`、App 的深链）；\`javascript:\`、\`data:\`、\`file:\`、\`ftp:\` 和带账号密码的不收。新版 App 在你自己的通道里直接打开，加入的群里先问一句；旧版 App 只打开 https。
- 按钮的定义算进 4KB 的额度（最多约 1.5KB）；只收加密的通道不收按钮（名字和地址没法加密）：推送带了、设成通道默认值都回 400，打开「只收加密」之前设下的默认按钮也不再随推送下发。写错了当场回 400。
- 代发的请求带上通道回调密钥的签名头（\`X-Pigeon-Timestamp\`、\`X-Pigeon-Signature\`、\`X-Pigeon-Event: action\` 或 \`reply\`，签名绑着方法、地址和事件，核对方法见[回执与回调](#receipts)）。按钮没给 \`body\` 时，\`POST\` / \`PUT\` / \`PATCH\` 发一份说明谁点了什么的 JSON：\`{"event","channel_id","id","by","at","action","index"}\`。
- 点完按钮，那条通知原地换成结果（「回滚 · 200」，没成就写原因，再点就是重试）。群里有人点了，会像认领那样原地广播一条「李四 点了「回滚」· 200」。
- 普通和群组的通知默认还带「30 分钟后再提醒」「本通道免打扰 1 小时」（带了 \`group\` 的还有「本分组免打扰 1 小时」），只在还有空位时补上；接收的人可以在 App 的「设置 → 通知与铃声」里关掉。没有自定义按钮的通知另有「复制全文」，不受这个开关影响。
`,
  },
  {
    id: "receipts",
    title: "回执与回调",
    md: `
想让脚本知道「谁、几点处理了」，有两条路：回调（即时）和回执（查询、长轮询）。

### 回调

推送时带 \`callback=https://…\`（或者给通道设个默认的），下面这几件事一发生，服务端就 POST 一条带签名的 JSON 事件过去，\`X-Pigeon-Event\` 头就是事件名：

| 事件 | 什么时候 | 额外的字段 |
|---|---|---|
| \`ack\` | 第一个人认领（点了「我来处理 / 知道了」） | \`by\` |
| \`action\` | 有人点了 \`http\` 按钮 | \`by\` \`action\`（按钮名） |
| \`reply\` | 有人点了 \`reply\` 按钮、写了一句 | \`by\` \`action\` \`reply\`（写的原文） |
| \`expired\` | 重复提醒的最后一次也响过了，还是没人认领 | \`reminders\`（连原消息一共响了几次） |

~~~
{"event":"reply","channel_id":"…","id":"deploy-42","by":"李四","at":1700000000000,"action":"回一句","reply":"稍等，我在看"}
~~~

回调只发元数据、不带推送正文，地址本身也不进推送内容。尽力而为：最多等 5 秒、失败不重试 —— 靠回执兜底。通道的创建者可以在 App 的通道设置「通知按钮与回调」里设一个默认回调地址（\`defaults.callback\`），推送自己带的 \`callback\` 优先；默认的 \`callback\`、\`actions\` 保存时就校验，写错了回 400。

### 回执

\`GET https://{site}/{key}/receipt/{消息 id}?wait=0..60&since=毫秒\`，用推送的 key 或发送令牌鉴权（能推的人才查得到；令牌只查得到自己推的消息）：

~~~
curl "https://{site}/{key}/receipt/deploy-42?wait=30"
~~~

返回 \`{acked_by, acked_at, actions: [{by, at, label, type, status, ok, reply}]}\`。\`wait\` 大于 0 时长轮询：有人认领或点按钮就立刻返回，到点还没有就返回当前状态；接着等下一件事时把最晚的 \`at\` 作为 \`since\` 带上。回执存在各地机房的缓存里，别处刚发生的事可能要约一分钟才查得到，所以长轮询头几秒每两三秒看一次、之后每 10 秒看一次 —— 要即时就用回调。每个通道每分钟最多查 60 次，回执保留 7 天。

### 签名

回调和代发的按钮请求都带这几个头，签名用的是通道回调密钥（只有创建者看得到、能重置，App 里在通道设置的「通知按钮与回调」）：

~~~
X-Pigeon-Timestamp: <秒级时间戳>
X-Pigeon-Signature: sha256=<hex(HMAC-SHA256(通道回调密钥, 时间戳 + "\\n" + 方法 + "\\n" + 完整地址 + "\\n" + 事件 + "\\n" + 请求体))>
X-Pigeon-Event: ack | action | reply | expired
User-Agent: Pigeon-Callback/1
~~~

签名绑着这一次请求的方法、完整地址和事件名。完整地址就是 Pigeon 请求的那个地址：\`https://\` + 主机名 + 路径和查询（主机名小写、默认端口不写、\`#\` 之后的不算），也就是你这个接收地址本身 —— 别处收到的签名挪到你这里、改了 \`X-Pigeon-Event\`，都核对不过。核对时请求体要用收到的原始字节（没有请求体时那一段是空的），地址用你对外公开的那个（放在反向代理后面时别拿内网看到的地址），5 分钟以外的时间戳当重放丢掉：

~~~
import hashlib, hmac, time
def from_pigeon(secret, headers, method, url, raw_body):
    ts = headers["X-Pigeon-Timestamp"]
    signed = f"{ts}\\n{method}\\n{url}\\n{headers['X-Pigeon-Event']}\\n".encode() + raw_body
    expected = "sha256=" + hmac.new(secret.encode(), signed, hashlib.sha256).hexdigest()
    return hmac.compare_digest(expected, headers["X-Pigeon-Signature"]) and abs(time.time() - int(ts)) < 300
~~~

创建者也可以用接口读取、重置这把密钥：\`GET\` / \`POST /account/{id}/channels/{cid}/callback-secret\`（\`Authorization: Bearer {账号凭据}\`；\`POST\` 重置，旧的立即失效）。
`,
  },
  {
    id: "live",
    title: "实时活动（灵动岛）",
    md: `
一件事从出事到恢复，一直挂在锁屏和灵动岛上：「主库连不上 · 已持续 12:34」，按秒走；群里有人认领就换成「张三 正在处理」；恢复了定格成「已恢复 · 持续 18 分钟」，15 分钟后收起。

~~~
curl https://{site}/{key} -d id=db-01 -d status=firing -d live=1 -d level=timeSensitive --data-urlencode "title=主库连不上"
curl https://{site}/{key} -d id=db-01 -d status=resolved --data-urlencode "body=已恢复"
~~~

- 只认发送方给的 \`id\`：恢复、认领、撤回都靠它找到那一块。同一个 \`id\` 在进行中再推 \`firing\` 不会叠出第二块；恢复、撤回不用带 \`live\`，撤回（\`delete=1\`）立即收起。
- 接收者这边：iOS 17.2 及以上，App 的「设置 → 实时活动 → 事件用实时活动显示」开着（默认开），系统设置里没关掉 Pigeon 的实时活动。
- 和普通通知一样会被压低：接收者静音了这个通道、设了更高的最低提醒级别、赶上通道的免打扰时段、级别是 \`passive\`，都只推普通通知，不开实时活动；\`critical\` 到了没授权的成员那里降成时效性，照样开。
- 不想每条都带 \`live=1\`：通道的创建者在 App 的通道详情里打开「进行中的事件用实时活动显示」（通道默认值 \`live\`），这个通道带 \`id\` 的 \`firing\` 就都会开，适配器和监控的告警也一样；单独某一条不想开，带 \`live=0\`。
- 标题在开始那一刻随推送发到手机上，服务端不留；端到端加密的消息服务端看不到标题，手机上解开之后显示真标题。

实时活动的令牌由 App 自己登记，发送方用不着，列在这里是为了能核对服务端存了什么（都要 \`Authorization: Bearer {账号凭据}\`，同一个账号每分钟最多 20 次）：

| 请求 | 说明 |
|---|---|
| \`PUT /account/{id}/devices/{推送令牌}/activity-start-token\` | \`{"token"}\`：这台设备的 push-to-start 令牌；账号视图的设备项里随之多一个 \`activity_start_token_prefix\` |
| \`DELETE /account/{id}/devices/{推送令牌}/activity-start-token\` | 本机关掉了「事件用实时活动显示」 |
| \`PUT /account/{id}/activities/{通道 id}/{消息 id}\` | \`{"token", "device", "started_at"}\`：登记某件事在这台设备上的更新令牌；这件事已经结束了就回 \`{"registered": false, "ended": true, …}\`，App 当场收起 |
`,
  },
  {
    id: "groups",
    title: "群组：一起收、认领、各人自己的提醒级别",
    md: `
一个通道可以邀请别人一起接收。只有创建者能看到推送地址、改设置、管成员；成员调管理接口一律 403，接口和推送里都拿不到地址。邀请码 8 位、7 天有效，加入前必须确认。群组通知带「我来处理」按钮，见[重复提醒与认领](#repeat)。

群组只接收：群里的消息都来自推送地址和[发送令牌](#tokens)，谁都不能在 App 里往群里发消息。旧版 App 还留着的「允许成员发消息」（\`"member_send": true\`）和往群里发消息的接口（\`POST /account/{id}/channels/{cid}/messages\`）已停用，一律回 403，\`data.reason\` 为 \`group_messages_retired\`。

### 接收者自己说了算

群主定的是「这条消息长什么样」，每个接收者还可以在 App 的通道设置「提醒级别」里按自己的意思调（存在账号偏好里，\`PATCH /account/{id}\` 的 \`prefs_patch\` 逐条合并）：

- **允许紧急**（\`critical\`：\`{通道 id: true}\`）：允许这个群的 \`critical\` 突破自己的免打扰。没有条目就是不允许 —— 群主或拿到地址的人写 \`critical\`，到你这里按时效性送，免打扰、通道的免打扰时段照样管它。自己建的通道不看这一项，照旧能突破。
- **最低提醒级别**（\`minLevel\`：\`{通道 id: "passive" | "active" | "timeSensitive" | "critical"}\`）：低于它的一律静默送达（照样进通知中心和历史）。设成 \`timeSensitive\`，这个通道只有要紧的才响；设成 \`critical\` 就只有紧急的响 —— 和免打扰不同，没授权的紧急照样按时效性响。
- **分组设置**（\`groups\`：\`{"通道 id:分组名的摘要": {"mute": 截止毫秒（0 = 一直）, "quiet": true, "sound": "x.caf"}}\`）：按推送的 \`group\` 给某一类消息免打扰到某个时刻，或者一直只静默送达，在 App 的通道设置「分组」里设。服务端投递时就照办：这个人所有的设备、离线补收回来的都是静默的；和通道免打扰一个规矩，没授权的紧急也压下。摘要是 SHA-256(通道 id + U+001F + 去掉首尾空白的分组名) 的前 16 字节（32 个十六进制），服务端不存分组名。分组名只放在密文里的，服务端对不上，由 App 自己在本机静默。只因为分组设置静默送达的那一份另带 \`ring\`（原本的 \`level\`、\`sound\`、\`call\`）：新版 App 历史里照原本的级别记；刚在这台手机上点了「恢复提醒」、服务端还没跟上时（通常不到一分钟），这台手机照原样响。

推送的响应里 \`muted\` 把这几种压下的都算进去；[实时活动](#live)跟着一起压。
`,
  },
  {
    id: "e2e",
    title: "端到端加密",
    md: `
标题、正文、链接、图片、复制内容这些在发送端就加密好，Pigeon 服务器和 Apple 只经手密文，由你设备上的 App 解密。

~~~
curl -sO https://{site}/tools/pigeon-send.mjs
PIGEON_KEY={通道加密密钥} node pigeon-send.mjs https://{site}/{key} --title "磁盘满了" --body "剩余 3%" --copy "df -h"
~~~

- 工具就是源码仓库里的 \`tools/pigeon-send.mjs\`，逐字节一致，只用 Node 自带的模块。通道加密密钥在 App 的「通道设置 → 端到端加密」里，放在环境变量 \`PIGEON_KEY\` 里（不进 shell 历史），也可以用 \`--key\`。地址里的 key 可以换成[发送令牌](#tokens)。
- 没有 Node 的机器（路由器、NAS、定时任务）：用[命令包装器](#cli) \`pigeon.sh\`，设了 \`PIGEON_E2E_KEY\` 就自动加密（用 node，没有就用 python3）。不写代码的人：[网页发送](#web)的链接带上密钥，在浏览器里加密。
- 格式：AES-256-GCM，12 字节随机 nonce；\`ciphertext\` = base64(密文 ‖ 16 字节标签)，\`iv\` = base64(nonce)。明文是一个 JSON 对象，能放这些键：\`title\` \`subtitle\` \`body\` \`markdown\` \`url\` \`tags\` \`copy\` \`autoCopy\` \`image\` \`images\`（字符串数组）\`icon\` \`sound_url\` \`group\` \`sound\` \`badge\`。旧版 App 只认前三个和 \`url\` \`tags\`，其余的要新版 App；只给 \`markdown\` 时最好也放一份 \`body\`，旧版 App 才有字可看。
- \`level\` \`id\` \`status\` \`group\` \`sound\` \`call\` \`repeat\` \`isArchive\` \`ttl\` \`action\` \`delete\` \`live\` 放在密文外面：服务端投递时要用（\`group\` \`sound\` 也可以放进密文，新版 App 照办，但服务端就不知道该不该出声、怎么分组了）。通知按钮和回调地址没法加密（服务端要照着它们去请求）。
- 通道可以设成「只接受加密消息」：没带密文、或者在密文之外还带着明文的标题、正文、链接、复制内容、链接铃声的推送，一律回 400；也不收按钮。明文的图片、图标地址照收，\`warnings\` 里提醒一句。第三方 webhook、群机器人格式、MCP 发来的都是明文，这样的通道收不了。
- 密钥泄露了（比如示例命令贴进了公开的日志）：在 App 的「通道设置 → 端到端加密」里点「更换加密密钥」，再把发送端换成新密钥。7 天之内旧密钥发来的消息照样能看，历史里会标出「旧密钥」，提醒你还有发送端没换；7 天后就解不开了。群组换密钥时，在册成员的设备会自动换上新密钥，现有的邀请链接一并作废。

### 自己写发送端

照上面的格式，用哪种语言都行。下面每段都从环境变量 \`PIGEON_KEY\` 读通道加密密钥（命令行里不出现密钥），推送地址换成你自己的。

Python（\`pip install cryptography requests\`）：

~~~
import base64, json, os, requests
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

k = os.environ["PIGEON_KEY"].replace("-", "+").replace("_", "/")
key = base64.b64decode(k + "=" * (-len(k) % 4))
nonce = os.urandom(12)
plain = json.dumps({"title": "磁盘满了", "body": "剩余 3%"}, ensure_ascii=False).encode()
sealed = AESGCM(key).encrypt(nonce, plain, None)
requests.post("https://{site}/{key}", json={
    "ciphertext": base64.b64encode(sealed).decode(),
    "iv": base64.b64encode(nonce).decode(),
    "level": "timeSensitive",
})
~~~

Go（只用标准库）：

~~~
package main

import (
	"bytes"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"os"
	"strings"
)

func main() {
	k := strings.TrimRight(strings.NewReplacer("-", "+", "_", "/").Replace(os.Getenv("PIGEON_KEY")), "=")
	key, _ := base64.RawStdEncoding.DecodeString(k)
	block, _ := aes.NewCipher(key)
	gcm, _ := cipher.NewGCM(block)
	nonce := make([]byte, 12)
	rand.Read(nonce)
	plain, _ := json.Marshal(map[string]string{"title": "磁盘满了", "body": "剩余 3%"})
	body, _ := json.Marshal(map[string]string{
		"ciphertext": base64.StdEncoding.EncodeToString(gcm.Seal(nil, nonce, plain, nil)),
		"iv":         base64.StdEncoding.EncodeToString(nonce),
	})
	http.Post("https://{site}/{key}", "application/json", bytes.NewReader(body))
}
~~~

PHP（自带的 openssl 扩展）：

~~~
$k = strtr(getenv('PIGEON_KEY'), '-_', '+/');
$key = base64_decode($k . str_repeat('=', (4 - strlen($k) % 4) % 4));
$nonce = random_bytes(12);
$plain = json_encode(['title' => '磁盘满了', 'body' => '剩余 3%'], JSON_UNESCAPED_UNICODE);
$sealed = openssl_encrypt($plain, 'aes-256-gcm', $key, OPENSSL_RAW_DATA, $nonce, $tag);
$ch = curl_init('https://{site}/{key}');
curl_setopt($ch, CURLOPT_HTTPHEADER, ['content-type: application/json']);
curl_setopt($ch, CURLOPT_POSTFIELDS, json_encode(['ciphertext' => base64_encode($sealed . $tag), 'iv' => base64_encode($nonce)]));
curl_exec($ch);
~~~

自检用的一组固定数据：密钥 \`AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8\`、nonce \`oKGio6Slpqeoqaqr\`（字节 a0 到 ab）、明文 \`{"title":"磁盘满了","body":"剩余 3%","tags":"warning"}\`，加密出来的 \`ciphertext\` 应该正好是 \`nToIRDGnZ51YR2Bwhp1bRpYX+PQoMWBAvmxJ4gaJTyM3/+4bErtzDnq+KOp9G+SKZSFkPwOidBcvOSkjWGWxUVsob+zLHnLJsROK3A==\`。你的代码算出来一样，App 就解得开。
`,
  },
  {
    id: "relay",
    title: "自建加密中继",
    md: `
发送端改不了、又想端到端加密（路由器、监控系统、只会填一个 webhook 地址的工具）：在自己的 NAS 或服务器上跑一个中继。发送端照旧推，只把地址换成中继的；中继在你的机器上加密，再用[发送令牌](#tokens)交给 Pigeon。Pigeon 服务器和 Apple 只经手密文。

1. 在 App 的「接入 → 自建加密中继」里选一个自己的个人通道：App 新建一个发送令牌、生成配置（存成文件直接放进 NAS 的共享文件夹，或者复制、扫码），顺手建一个[心跳监控](#heartbeat) —— 中继停了、断网了，推送告诉你；并建议把通道设成[只接受加密消息](#e2e)。
2. 下载中继，先核对校验和。只有一个文件，只用 Node 自带的模块（Node 18 及以上），不装任何依赖。它就是源码仓库里的 \`relay/\` 打包出来的，谁都可以自己打一遍（\`node relay/build.mjs\`），得到同一个校验和。
3. 配置存成 \`relay.json\`（\`chmod 600\`：里面有通道加密密钥和发送令牌），启动。用 Docker 就不用装 Node，离线队列存在当前目录的 \`pigeon-relay-data\` 里。
4. 发送端把 \`https://{site}/{key}\` 换成 \`http://中继的地址:8080/{中继的 key}\`，别的照旧。

~~~
curl -fsSO https://{site}/tools/pigeon-relay.mjs
curl -fsSO https://{site}/tools/pigeon-relay.mjs.sha256
sha256sum -c pigeon-relay.mjs.sha256 || shasum -a 256 -c pigeon-relay.mjs.sha256
node pigeon-relay.mjs --config relay.json
~~~

~~~
docker run -d --name pigeon-relay --restart unless-stopped -p 8080:8080 -v "$PWD:/data" -w /data --user "$(id -u):$(id -g)" -e TZ=Asia/Shanghai node:22-alpine node pigeon-relay.mjs --config relay.json
~~~

- **认的写法和服务端一样**：路径、query、JSON、表单、请求头，\`POST /push\`，\`/hook/{key}/{适配器}\`（GitHub、Grafana、Uptime Kuma、Alertmanager……），[群机器人格式](#compat)和它们的兼容地址 —— 解析用的就是服务端同一份代码，打包在一起。中继的 key 是你在配置里自己定的：想让老脚本只改域名，就写成原来地址里那一段。
- **加密什么**：标题、副标题、正文、Markdown、链接、标签、复制内容、图片、图标、链接铃声和分组名都放进密文，格式同[端到端加密](#e2e)。旧版 App 解得开标题、正文和链接；图片、复制按钮、分组名这些要新版 App。读得出来的消息 \`id\`（\`db-01\` 这种）换成用通道密钥算的摘要：替换、撤回、恢复照常生效，服务端从摘要里读不出原文。分组名只在密文里，外面不带（新版 App 解开后照它归组）。级别、铃声名、\`status\`、重复提醒、\`ttl\` 这些投递要用的仍是明文。
- **离线队列**：官方服务连不上（断网、DNS、服务端出错、限流）时，中继回 200 并排队 —— 存的是加密后的，磁盘上没有原文。同一件事（同一个 \`id\`）排着好几版的只留最新的：告警触发之后又恢复了，补发的只有「已恢复」。恢复后按收到的先后、一条一条补发，带上原始时间 \`occurred_at\`（新版 App 写成「几点发出 · 几点才送达」，事件持续多久也按它算）。排了 5 分钟以上才补发的不再按原来的响法响：还在触发中的告警照原样；时效性的响一次，不重复提醒、不按来电响；其余（普通消息、恢复）静默送达，历史和通知中心里照样有。带 \`ttl\` 的从中继收到时算有效期，排队期间过期了就不发。默认最多排 200 条、24 小时（\`queue.max_messages\` 10–2000，\`queue.max_hours\` 1–72），超了从最早的普通消息开始并成一条「中继补发了 N 条」，正文列出是哪几条；恢复和撤回不会因为排太久被并掉，条数超了也最后才动。同一个通道的推送一条接一条地交出去，先收到的先到。
- **配置**：\`listen\`（端口，或「地址:端口」）、\`server\`、可选的 \`backup_server\`（主地址在请求发出去之前就失败 —— DNS、拒绝连接、TLS、连接超时 —— 时换它；连上了、等回应超时的不换，免得同一条推两遍；\`server\` 是官方主地址时不写也行，用内置的[备用入口](#fallback)）、\`language\`（中继自己写的那句汇总、心跳报失败时的说明用哪种语言：\`zh-Hans\` \`zh-Hant\` \`en\` \`ja\` \`it\` \`tr\` \`ko\`）、\`queue\`、可选的 \`heartbeat\`（一个[心跳监控](#heartbeat)的地址：中继每 5 分钟报到一次，停了、断网了你会收到推送；排着的消息 15 分钟发不出去也报失败）、\`channels\`（每个：\`name\` \`key\` \`token\` \`e2e_key\`，可选的 \`dedupe_seconds\` 在中继这边去重）。\`--check\` 只检查配置；\`GET /healthz\` 看排了几条、转发了多少。
- **限制**：这一版只用于自己的个人通道。通知按钮（\`actions\`）和回调（\`callback\`）不转发 —— 服务端要照着地址去请求，没法加密。查回执直接问官方服务。中继本身只说 http、知道 key 就能推（和推送地址一样）：放在局域网里；要从外网推进来，前面自己加 HTTPS 和访问控制。
- **服务端仍看得到的**：推送的时刻（含原始时间）、级别、推到哪个通道、发送令牌的名字、事件状态（触发、恢复、撤回）、重复提醒的间隔、铃声名、有效期（\`ttl\`）、是否开实时活动、是否按来电响、是否存进历史、点开后的动作，以及 id 的摘要（只看得出两条是不是同一件事）、密文的大小和中继所在网络的 IP 地址。标题、正文、链接、图片、分组名这些内容只有密文。
`,
  },
  {
    id: "fallback",
    title: "备用入口",
    md: `
${FALLBACK_LEAD}：同一套服务的另一个域名，账号、通道、推送 key、[发送令牌](#tokens)两边通用，推到的是同一个通道。

- **防什么**：主域名的 DNS、线路、路由出问题 —— 某地网络到主域名不通、域名解析出错、路由配坏了。**不防整个服务停摆**：两个入口后面是同一套后端，后端出事时一起不通；那时靠[自建加密中继](#relay)的离线队列，恢复后补发。
- **谁会自己换过去**：Pigeon App、[命令包装器](#cli)、\`pigeon-send.mjs\`（见[端到端加密](#e2e)）和[自建加密中继](#relay)。只在主地址的请求发出去之前就失败（域名解析不了、连不上、TLS 没建立、连接超时）时换；服务端回了 4xx、5xx 不换，连上以后才断的、等回应超时的也不换，免得同一条推两遍。App 换过去之后先走备用入口，过 10 分钟再试主地址，通了就回去。
- **别的发送方**：App 的推送地址页同时列出「备用推送地址」，只是换了域名。只拿它当后备：脚本里在主地址连不上（请求没发出去）时改发备用地址，或者出事时临时把主地址换成它。**别在监控里把两个地址同时配上**：Alertmanager、Grafana、Uptime Kuma 这类工具会往每个地址各发一遍，两扇门都通的平常日子里每条告警都推两遍。真要同时配，在 App 的通道设置里打开「合并重复消息」，窗口内内容完全相同的第二份就不再推。
- **安全**：备用地址写死在 App 和工具里，服务端从不在接口里下发它，账号凭据只发往这两个内置的地址。自建的服务端不会换到官方的备用入口；命令包装器和 \`pigeon-send.mjs\` 可以用环境变量 \`PIGEON_SERVER_FALLBACK\` 给自建的服务指定自己的备用地址（只写到域名）。
- 中国大陆服务没有备用入口。
`,
  },
  {
    id: "web",
    title: "网页发送",
    md: `
不写代码的人也能发：把 \`https://{site}/send#{key}\` 发给他，在浏览器里填好就能推。key 在 \`#\` 之后，浏览器不会把它发给服务器。

更好的办法是给他一个[发送令牌](#tokens)的网页链接 \`https://{site}/s/{令牌}\`：页面先写明「发给：{通道名}」，只能填标题、内容和级别；令牌可以单独停用、限定最高级别，用不着把通道的地址交出去。

- **加密发送**：链接末尾加上通道加密密钥 —— \`https://{site}/send#{key}&k={通道加密密钥}\`、\`https://{site}/s/{令牌}#k={通道加密密钥}\`。标题和内容在浏览器里用 AES-256-GCM 加密好再发（和加密工具同一种格式），密钥同样在 \`#\` 之后、服务器看不到。只收加密消息的通道也就能用网页发了；它的令牌网页在链接里没带密钥时，只说明怎么办、不给能发明文的表单。
- 不带密钥时，网页发出的内容是明文：经过服务器转交给 Apple。通道设了重复提醒的，暂存到提醒结束（最长约 70 分钟）；发往个人通道、接收的设备开着[离线补收](#missed)的，替那台设备暂存到它报告收到（最长 72 小时）。
- 页面按浏览器的语言显示中文或英文。
`,
  },
  {
    id: "connect",
    title: "连接 Pigeon：让工具自己来要地址",
    md: `
别的工具（NAS 面板、家庭自动化、你自己写的 App）想给用户推通知，不必让用户去复制地址再粘回来：给一条链接，用户在 Pigeon 里点「同意」，工具就拿到一个推送地址。

~~~
pigeon://connect?name=家里的NAS&state=随机串&callback=https://nas.example.com/pigeon/done
https://{site}/connect?name=家里的NAS&state=随机串&callback=https://nas.example.com/pigeon/done
~~~

| 参数 | 说明 |
|---|---|
| \`name\` | 工具的名字，20 字以内：确认页上的称呼，也是新通道和发送令牌的名字。不给就用 \`callback\` 的域名 |
| \`state\` | 随机串，512 字以内，原样带回：用它认出回来的是自己发起的那一次 |
| \`callback\` | 用户同意或拒绝之后打开的地址：\`https://\`，或者你自己 App 的 scheme（比如 \`homelab://pigeon\`）。\`http:\`、\`tel:\`、\`sms:\`、\`mailto:\`、\`javascript:\` 这类不收 |
| \`icon\` | 工具图标（https）。目前不加载：用户还没确认，手机不替这条链接发任何请求 |

- 用户可以新建一个以工具命名的通道，或者挑一个自己的通道。群组不能当目标（群组只接收推送），只收加密消息的通道、停用的通道也不行。
- 同意后 App 打开 \`callback?push_url=…&server=…&key=…&state=…\`：\`push_url\` 是一个以工具命名的[发送令牌](#tokens)的推送地址，拿去 POST 就能推；\`key\` 是令牌本身、\`server\` 是服务器根地址，给只让填「服务器 + key」的工具用。\`callback\` 里原有的参数照留。
- 拒绝时打开 \`callback?error=denied&state=…\`。
- 交出去的只是发送令牌：只能往那一个通道发通知，通知上写着「来自：{工具名}」，用户在通道设置的「发送令牌」里随时能停用、删除。账号、通道自己的 key、加密密钥都不会交出去。
- https 的写法：装了 Pigeon 的 iPhone 点了直接进 App；没装、或者在电脑上打开的，看到一个说明页，上面有「用 Pigeon 打开」和下载入口。这一页不设 Cookie、不缓存，链接里的参数只原样转给 App。

### 快捷指令

「快捷指令」里有这几个 Pigeon 的动作，自动化里拿推送地址、发通知都不用打开 App：

- **用 Pigeon 发通知**：展开后还能填点开的链接、铃声、持续响铃、图片地址、分组、复制的内容、消息 id、每隔几分钟再提醒。结果是这条消息的 id，后面的动作拿它更新或撤回同一条。
- **获取 Pigeon 推送地址**：某个通道的推送地址、只有 key，或者网页发送链接。没网也能用（从本机取）。
- **新建 Pigeon 通道**：结果是新通道的推送地址。
`,
  },
  {
    id: "mcp",
    title: "AI 助手（MCP）",
    md: `
支持 MCP 的 AI 助手、编码助手可以自己往 Pigeon 推通知、在你手机上问一句：长任务做完了、出错了、需要你拍板时，手机上响一下。在助手的 MCP 设置里加一个远程服务器，传输方式选 Streamable HTTP（有的写作 \`http\`），地址填：

~~~
https://{site}/mcp/{key}
~~~

用配置文件的，把这一项合并进去（已经有 \`mcpServers\` 的只加 \`pigeon\` 这一项）：

~~~
{
  "mcpServers": {
    "pigeon": { "type": "http", "url": "https://{site}/mcp/{key}" }
  }
}
~~~

Pigeon App 的「接入 → 开发与服务 → AI 编程助手」里能一键复制填好这个通道地址的 MCP 地址和配置。不想把 key 写进地址的，地址写 \`https://{site}/mcp\`，另加请求头 \`Authorization: Bearer {key}\`：

~~~
{
  "mcpServers": {
    "pigeon": { "type": "http", "url": "https://{site}/mcp", "headers": { "Authorization": "Bearer {key}" } }
  }
}
~~~

换过推送地址、或要改用别的通道时，把助手 MCP 设置里 pigeon 这一项的地址（或请求头里的 key）换成新的；已经装过同名的一项时，先删掉旧的再加。

它提供五个工具：

- \`notify\`：推一条。参数和推送接口一致：\`title\`、\`subtitle\`、\`body\`、\`markdown\`、\`level\`、\`url\`、\`id\`、\`status\`（\`firing\` / \`resolved\`）、\`repeat\`（分钟）、\`group\`、\`sound\`、\`image\`、\`call\`、\`ttl\`、\`copy\`、\`tags\`、\`isArchive\`。没列出的推送参数（\`icon\`、\`badge\`、\`actions\`……）也照样带上，结果的 \`warnings\` 里说一句；推送接口也不认得的忽略，同样说一句。推到群组的通知不带让成员做选择、回话的按钮（\`http\`、\`reply\`），打开链接、复制的照常：群组只接收消息。\`level=critical\` 经 MCP 按 \`timeSensitive\` 送达：穿透静音的紧急提醒不交给 AI 发。结果里有消息 \`id\` 和发出时刻 \`sent_at\`（毫秒）。
- \`ask\`：在你手机上弹出一个问题和 2–3 个选项按钮（\`question\`、\`options\`，可加 \`detail\`、\`url\`、\`level\`、\`unlock\`），等你点。正文第一行列出选项，\`detail\` 接在下面。选项默认要先解锁手机才点得了，锁屏上拿到你手机的人替不了你拍板；无关紧要的问题可以 \`unlock: false\`。最多等 45 秒（中国大陆服务 25 秒；从调用开始算，\`wait\` 可以改短，0 = 不等）：点了就返回 \`answer\`；没等到就返回消息 \`id\`，助手过会儿用 \`check\` 查。只能用在个人通道：群组只接收消息，在群组通道上调用 ask 回工具错误。选项是「只回报」的按钮，服务端要配了签名密钥才用得了。
- \`check\`：查一条通知的回应：点了哪个按钮（\`actions\`）、有没有人点「知道了」或认领（\`acked_by\`）、ask 的答案（\`answer\`；改选过的以最后点的为准，\`changed_from\` 是之前点的那个），和[回执查询](#receipts)给的一样多。\`responded\` 表示有过回应；只看了、没点的查不出来：已读位置只用来同步你自己的设备，不告诉发送方。\`wait\` 最多等 45 秒（中国大陆服务 25 秒），有新动静就返回。和回执查询共用每个通道每分钟 60 次。
- \`retract\`：撤回一条，同 \`delete=1\`。
- \`resolve\`：标成已了结，停掉重复提醒。带上 \`title\`、\`body\` 就原地换成已了结的这一版（默认 \`passive\`，不再响）；不带只停提醒，手机上那条不动（和 check 共用每分钟 60 次）。

用[发送令牌](#tokens)连进来的，check、retract、resolve 只碰得到这个令牌自己推的消息。推送走的是同一条路：去重、免打扰、重复提醒、限流、群组规则都一样。

~~~
curl https://{site}/mcp/{key} -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"notify","arguments":{"title":"测试","body":"来自 MCP"}}}'
~~~

- 无状态：不发会话 id、不开 SSE 流，每个请求回一个 JSON。协议版本认 \`2026-07-28\`（每个请求自带版本，要带 \`MCP-Protocol-Version\`、\`Mcp-Method\` 头），也认 \`2025-11-25\`、\`2025-06-18\`、\`2025-03-26\`（先 \`initialize\` 握手）。
- 经 MCP 发来的内容以**明文**经过 Pigeon 服务器，别让助手把密码、密钥写进通知；要端到端加密，用 [pigeon-send.mjs](#e2e)。只收加密的通道用不了 MCP。
- 建议给每个助手一个单独的[发送令牌](#tokens)，地址写 \`https://{site}/mcp/{令牌}\`：通知上写着「来自：{令牌名}」，可以限定最高级别和每分钟条数，想关掉时删掉那一个就行（之后它收到 410）。
`,
  },
  {
    id: "cli",
    title: "命令包装器",
    md: `
一个 POSIX shell 脚本，只要 \`sh\` 和 \`curl\`。Pigeon App 的「接入 → 开发与服务 → 命令行工具」里有填好这个通道推送地址的安装命令：

~~~
mkdir -p ~/.local/bin ~/.config/pigeon
curl -fsSL https://{site}/tools/pigeon.sh -o ~/.local/bin/pigeon
chmod +x ~/.local/bin/pigeon
echo '{key}' > ~/.config/pigeon/key && chmod 600 ~/.config/pigeon/key
~~~

macOS 默认没把 \`~/.local/bin\` 放进 \`PATH\`：想直接敲 \`pigeon\`，往 \`~/.zshrc\` 里加一行 \`export PATH="$HOME/.local/bin:$PATH"\`，或者写全路径 \`~/.local/bin/pigeon\`。

~~~
pigeon send "备份完成" "用了 3 分钟"
df -h | pigeon send "磁盘" -
pigeon run -- make release
pigeon run --id nightly -- ./backup.sh
~~~

- \`pigeon run\` 照常把输出显示在终端上，跑完推「✅ 成功」或「❌ 失败」，正文是退出码、用时、机器名和最后 5 行输出；失败的按时效性提醒。它自己的退出码就是那条命令的退出码，放进脚本和 cron 里不改变原来的行为。
- 带 \`--id\` 时，失败推 \`status=firing\`、成功推 \`status=resolved\`：上次失败时排下的[重复提醒](#repeat)随着这次成功停下。\`--quiet\` 让成功的静默送达，只有失败才响。
- 其他选项：\`--level\`、\`--url\`、\`--group\`、\`--sound\`、\`--repeat\`、\`--status\`、\`--title\`、\`--encrypt\`。
- 推送 key 读环境变量 \`PIGEON_KEY\`，没有再读 \`~/.config/pigeon/key\`；写 key、[发送令牌](#tokens)或整个推送地址都行。key 经标准输入交给 curl，不出现在命令行参数里。
- **端到端加密**：把通道加密密钥放进环境变量 \`PIGEON_E2E_KEY\` 或 \`~/.config/pigeon/e2e-key\`，标题、正文、链接就在这台机器上加密好再发。加密用 node，没有 node 用 python3（要装 \`cryptography\`）；两样都没有就报错、不发，不会悄悄发明文。\`--encrypt\` 表示必须加密：没设密钥也报错。太长的正文先截短，保证密文放得进一条推送。
- \`--sound\` 指定铃声（见[铃声](#sounds)）。
- 脚本就是源码仓库里的 \`tools/pigeon.sh\`，逐字节一致，下载前可以先在浏览器里[打开看看](/tools/pigeon.sh)。
`,
  },
  {
    id: "selftest",
    title: "通知体检与告警演练",
    md: `
App 的「设置 → 通知体检」查的是「设置全开却收不到」的那一段：本机不在账号里、登记的推送环境和 App 对不上、令牌早已失效、Apple 拒收……它先看手机上的通知设置，再让服务端真推一条，量「服务器 → 本机」花了多久。背后是 \`POST /account/{id}/selftest\`（\`Authorization: Bearer {账号凭据}\`，每个账号每分钟最多 20 次），请求体都可选：

| 字段 | 说明 |
|---|---|
| \`token_prefix\` | 本机推送令牌的前 12 位（或完整令牌）。给了就只给本机推测试通知，其它设备只发后台探测、不打扰人 |
| \`environment\` | 本机实际用的推送环境 \`sandbox\` / \`production\`，和登记的比对 |
| \`drill\` | \`true\` = 告警演练 |
| \`channel_id\` | 演练用哪个通道，不给就挑第一个只有自己、不要求加密的 |
| \`drill_resolve\` | 演练的 \`id\`：推一条「已恢复」收尾 |

- **往返测速**：测试通知是静默的、不进历史，10 分钟内没送到就作废，payload 里带 \`selftest\`（这一次的随机标识）。响应列出每台设备 APNs 的原始答复（\`devices\`）、本机的登记情况（\`this_device\`）、此刻被压成静默的通道（\`silenced\`：自己开的免打扰、通道的免打扰时段、把最低提醒级别设到了时效性或紧急的），和查出来的毛病（\`problems\`：\`not_registered\`、\`environment_mismatch\`、\`device_invalid\`、\`push_failed\`、\`no_devices\`）。
- **告警演练**：在一个只有自己的通道上推一条时效性的测试告警，带「知道了，别再提醒」；约一分钟后的那一轮巡检补发一次（\`drill.remind_at\`）；点「知道了」走平常的认领；最后 \`drill_resolve\` 推「已恢复」。真告警会碰上的免打扰时段、个人静音、最低提醒级别、重复提醒满额，演练一样会碰上，写在 \`problems\` 里（\`quiet_hours\`、\`muted\`、\`min_level\`、\`repeat_skipped\`）。通道默认开了[实时活动](#live)的，演练也在锁屏上开一块，收尾时收起。群组和只收加密的通道不能演练。
- 体检记录只有随机标识、时刻和通道 id，10 分钟后自动删除。
`,
  },
  {
    id: "readthrough",
    title: "多设备已读",
    md: `
一台设备上读了，别的设备刷新时照着它标成已读、收走通知中心里读过的那几条。存在账号偏好的 \`readThrough\` 里：通道 id → 毫秒时刻，这个通道里发出时刻（\`sent_at\`）不晚于它的消息都算读过了（\`PATCH /account/{id}\` 的 \`prefs_patch\`）。

- 只进不退：交上来的比已有的早就不理，逐条合并和整份提交都一样；老版 App 整份提交时不带这一项，原样保留。条目给 \`null\` 才删掉。
- 比服务端此刻晚 10 分钟以上的截到那一刻：时钟快了的设备不会把之后来的消息都标成已读。
- 只是一个时间点，不记读了哪几条；删除通道、退出群组时对应的条目一起清掉。
`,
  },
  {
    id: "missed",
    title: "离线补收",
    md: `
手机关机、没信号、开着飞行模式的时候，Apple 只替每台设备留最后一条通知，之前的都丢了。开着「离线补收」的设备（App 的「设置 → 隐私与安全」，默认开），服务端把**个人通道**推给它的每条消息另存一份，App 回到前台时取回离线期间漏掉的，写进历史、标上「离线补收」。发送方什么都不用改。

- 只存个人通道：加入的群组、自己建的群都不存。发送方关了归档的（\`isArchive=0\`、\`ttl\` ≤ 0）、通知体检、重复提醒的补发不存。
- 存的就是推给那台设备的那份通知内容，端到端加密的只有密文。每台设备最多 200 条，满了先删最早的；72 小时后自动删除，带 \`ttl\` 的到期就删。
- 同一个 \`id\` 的新一版顶掉旧的；撤回（\`delete=1\`）把存着的换成不带内容的撤回记号，离线期间撤回的消息，手机取的时候也从历史里删掉。
- 收到了就删：通知扩展攒够一批、App 回到前台时，把收到的 id 报给服务端。旧版 App 不开这个功能，服务端不替它存。

这几个接口由 App 自己调，发送方用不着，列在这里是为了能核对服务端存了什么（都要 \`Authorization: Bearer {账号凭据}\`；\`{推送令牌}\` 可以是完整的，也可以是不少于 12 位的前缀）：

| 请求 | 说明 |
|---|---|
| \`PUT /account/{id}/devices/{推送令牌}/missed\` | 打开。回 \`{"missed": true, "keep_hours": 72, "max_messages": 200}\`；账号视图的设备项里随之多一个 \`"missed": true\` |
| \`DELETE /account/{id}/devices/{推送令牌}/missed\` | 关掉：不再存，存着的当场删掉（\`deleted\` 是删了几条） |
| \`GET /account/{id}/devices/{推送令牌}/missed?since={毫秒}\` | 取发出时刻晚于 \`since\` 的，最早的在前，一次最多 200 条：\`{"missed", "messages": [{"at", "payload"}], "more", "now"}\`。\`payload\` 和推给这台设备的一模一样；撤回记号的 \`payload\` 带 \`delete: "1"\` |
| \`POST /account/{id}/devices/{推送令牌}/received\` | \`{"messages": [{"channel_id", "id", "sent_at"}]}\`，一次最多 500 条：删掉这些（只删发出时刻不晚于 \`sent_at\` 的那一版），回 \`{"removed"}\` |
`,
  },
  {
    id: "backup",
    title: "备份与恢复（运营者）",
    md: `
KV 是这个服务唯一的存储。服务端没有导出接口：备份用本机 wrangler 的登录态直接读 KV，能部署这个 Worker 的人才备份得了、恢复得了。

~~~
npm run backup
npm run backup -- --verify ~/pigeon-backups/pigeon-kv-20260927-031500.json.gz
npm run backup -- --restore <备份文件>
npm run backup -- --restore <备份文件> --apply
~~~

- 导出：默认存到 \`~/pigeon-backups/\`，gzip 压缩的 JSON，文件权限 600，带整份的 SHA-256；和线上数据一样敏感，脚本不许把它写进仓库目录。\`--prefix\` 可以只导出某些前缀。[离线补收](#missed)暂存的消息（\`miss:\`）不导出，除非用 \`--prefix miss:\` 明说。
- 检查（\`--verify\`）：格式版本、条数、校验和、每一条的形状，改过一个字节都会报出来。
- 恢复（\`--restore\`）默认只演练：说清会新建几个、覆盖几个、跳过几个已经过期的；加 \`--apply\` 才写，只写不删。
- 都能加 \`--local\`（本地 \`wrangler dev\` 的 KV）或 \`--persist-to <目录>\`（别的本地库），全程不碰线上地演练一遍灾难恢复。
`,
  },
  {
    id: "faq",
    title: "常见问题",
    md: `
### 收不到通知

- 先在 App 的「设置 → 通知体检」里测一次：它会说出是哪一段出了问题，见[通知体检](#selftest)。
- 系统「设置 → 通知 → Pigeon」要允许通知；专注模式可能把它挡住，要紧的消息用 \`level=timeSensitive\`。
- 看推送的响应：\`delivered\` 是送到了几台设备，\`muted\` 是其中因为接收者静音了这个通道、设了更高的最低提醒级别、或者把这个分组（\`group\`）设成了免打扰或只静默送达而静默送达的，\`quieted\` 说明赶上了通道的免打扰时段。

### 推送地址泄露了

打开通道设置，点「更换推送地址」：旧地址立即失效（30 天内再用它推的收到 410），配在别处的服务要改成新地址。以后给每个来源一个[发送令牌](#tokens)，泄露了只删那一个。

### 一分钟能推多少条

- 每个通道每分钟约 60 条照常响；再多的照样送到，只是静默 —— 不响、不亮屏，照样进通知中心和历史，响应里 \`throttled\` 为 \`"quiet"\`、\`warnings\` 里写明。超过约 300 条才回 429，带 \`Retry-After\`，过一分钟再推就行。
- 自己的个人通道可以在 App 的通道设置里打开「高频通道」：每分钟约 300 条照常响，约 1200 条以内静默送达。短信转发、批量任务这类一阵一阵来的用它。群组不能开 —— 群里每条推送都会响在每个成员的手机上。接口：\`PATCH /account/{id}/channels/{cid}\`，请求体 \`{"burst": true}\` 打开、\`{"burst": false}\` 关掉，只改这一项；群组回 400。用接口开关：\`PATCH /account/{id}/channels/{cid}\`，请求体 \`{"burst": true}\` 打开、\`{"burst": false}\` 关掉（\`Authorization: Bearer {账号凭据}\`，只有创建者能改，只动这一项、别的策略不变）；群组回 400 \`burst_personal_only\`。
- 数字都是「约」：计数分在各个节点上各自进行，是近似值，不是精确到条的配额。路径式、\`/push\`、\`/hook\` 推送的响应头 \`RateLimit-Policy\` 写着这个通道的两档（见[返回码](#responses)）。没开高频的个人通道被限流时，回应里的提示和给创建者的提醒都会指一下这个开关。
- 超出照常响的那些是静默送达，不是丢掉；只有超过上限的才拒收。路径式、\`/push\`、\`/hook\`、群机器人格式、MCP 和心跳告警共用一份额度。被限流时通道的创建者会收到一条提醒，一小时最多一次。
- 不会因为报错多就封你的 IP。推送这一路只有查不存在的 key 才按来源 IP 计数（每分钟 30 次，超了那一分钟回 429），正常推送不受影响。
- 一个失控的脚本：给它一个单独的[发送令牌](#tokens)，设上每分钟条数。它先被自己的上限拦下，不占通道的额度，别的来源照常推得进来。
- Apple 也可能对单台设备节流：短时间里给同一台手机推得太多，Apple 会推迟投递；手机离线时 Apple 每个 App 只替它存最后一条。这一层服务端管不了 —— 个人通道离线时漏掉的由[离线补收](#missed)补回。同一件事的更新用同一个 \`id\` 原地替换，别一条一条地刷。

### 能推多长

Apple 限制一条推送最多 4KB，标题加正文大约放得下 1100 个汉字。超出的部分由服务端截掉、末尾标上「…（已截断）」，照常送达，响应里带 \`"truncated": true\`。

### 可以用 http 吗

不行。明文 http 的推送一律回 400：推送地址和内容在路上会被看到。

### 服务端存了什么

推送内容不落盘，例外只有五个：要求重复提醒的消息在提醒期间暂存（最长约 70 分钟），开着[离线补收](#missed)的设备，个人通道推给它的消息替它暂存到报告收到（最长 72 小时），发送方一次推给很多 key、在后台排队推时，排队期间暂存（推完即删，最长 24 小时；每个 key 的结果加密保存 24 小时，不含内容），举报时举报人自己附上的那条，有人点了通知按钮时回执里记下的按钮名和回复（7 天）。完整清单见[隐私政策](/privacy)；服务端[开源](https://github.com/nibedge/pigeon-server)，\`/info\` 给出线上正在跑的 commit，可以对照。

### 能自己部署服务端吗

可以部署来研究、审计。但 iOS 推送必须用 App 开发者的密钥签名，官方 Pigeon App 只接收 {site} 发出的推送。想让服务端看不到内容，用[端到端加密](#e2e)。

更多问题见[帮助与支持](/support)。
`,
  },
];

// ── 渲染 ────────────────────────────────────────────────────────────

/** 行内：`代码`、**加粗**、[文字](链接)。先按反引号切开，代码里的只转义、不再处理 */
function inline(text: string): string {
  return text
    .split(/(`[^`]+`)/)
    .map((part) => {
      if (part.length >= 2 && part.startsWith("`") && part.endsWith("`")) return `<code>${escapeHtml(part.slice(1, -1))}</code>`;
      return escapeHtml(part)
        .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
        .replace(/\[([^\]]+)\]\(((?:https?:\/\/|\/|#)[^)\s]*)\)/g, '<a href="$2">$1</a>');
    })
    .join("");
}

/** 表格的一行：去掉首尾的竖线，按竖线切；\| 是单元格里的竖线 */
function cells(line: string): string[] {
  return line
    .trim()
    .replace(/^\||\|$/g, "")
    .split(/(?<!\\)\|/)
    .map((c) => c.trim().replace(/\\\|/g, "|"));
}

const BLOCK_START = /^(~~~|```|#{3,4}\s|\||- |\d+\.\s|>\s?)/;

/**
 * 文档用到的 Markdown：### 小标题、段落、- 列表、1. 列表、| 表格 |、> 提示框、~~~ 代码块、行内的代码加粗链接。
 * 所有文字都转义；链接只放行 http(s)、站内路径和锚点
 */
export function renderMarkdown(md: string): string {
  const lines = md.replace(/\r\n?/g, "\n").split("\n");
  const out: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? "";
    if (!line.trim()) {
      i += 1;
      continue;
    }
    const fence = /^(~~~|```)/.exec(line.trim());
    if (fence) {
      const code: string[] = [];
      i += 1;
      while (i < lines.length && !(lines[i] ?? "").trim().startsWith(fence[1] ?? "~~~")) code.push(lines[i++] ?? "");
      i += 1;
      out.push(`<pre>${escapeHtml(code.join("\n"))}</pre>`);
      continue;
    }
    const heading = /^(#{3,4})\s+(.+)$/.exec(line);
    if (heading) {
      const tag = heading[1] === "###" ? "h3" : "h4";
      out.push(`<${tag}>${inline(heading[2] ?? "")}</${tag}>`);
      i += 1;
      continue;
    }
    if (line.trim().startsWith("|")) {
      const rows: string[][] = [];
      while (i < lines.length && (lines[i] ?? "").trim().startsWith("|")) rows.push(cells(lines[i++] ?? ""));
      const [head = [], , ...body] = rows;
      out.push(
        `<div class="table"><table>\n<tr>${head.map((c) => `<th>${inline(c)}</th>`).join("")}</tr>\n` +
          body.map((r) => `<tr>${r.map((c) => `<td>${inline(c)}</td>`).join("")}</tr>`).join("\n") +
          "\n</table></div>",
      );
      continue;
    }
    const bullet = /^(- |\d+\.\s)/.exec(line);
    if (bullet) {
      const ordered = bullet[1] !== "- ";
      const items: string[] = [];
      while (i < lines.length && /^(- |\d+\.\s)/.test(lines[i] ?? "")) {
        let item = (lines[i++] ?? "").replace(/^(- |\d+\.\s)/, "");
        // 缩进的续行并进这一项
        while (i < lines.length && /^\s{2,}\S/.test(lines[i] ?? "")) item += ` ${(lines[i++] ?? "").trim()}`;
        items.push(`<li>${inline(item)}</li>`);
      }
      out.push(ordered ? `<ol>\n${items.join("\n")}\n</ol>` : `<ul>\n${items.join("\n")}\n</ul>`);
      continue;
    }
    if (line.startsWith(">")) {
      const quoted: string[] = [];
      while (i < lines.length && (lines[i] ?? "").startsWith(">")) quoted.push((lines[i++] ?? "").replace(/^>\s?/, ""));
      out.push(`<div class="callout"><p>${inline(quoted.join(" "))}</p></div>`);
      continue;
    }
    const para: string[] = [];
    while (i < lines.length && (lines[i] ?? "").trim() && !BLOCK_START.test(lines[i] ?? "")) para.push((lines[i++] ?? "").trim());
    out.push(`<p>${inline(para.join(""))}</p>`);
  }
  return out.join("\n");
}

const EXTRA_STYLE = `
  :root{color-scheme:light dark}
  pre{
    margin:0 0 1rem;background:var(--surface);border:1px solid var(--line);border-radius:8px;
    padding:.8rem 1rem;overflow-x:auto;font:13px/1.65 ui-monospace,"SF Mono",Menlo,Consolas,monospace;color:var(--ink-2);
  }
  .table{overflow-x:auto;margin:0 0 1rem}
  .table table{margin:0}
  td code{overflow-wrap:anywhere}
  .toc{columns:2 12rem;column-gap:1.5rem;margin:0 0 1rem;padding-left:1.3rem;color:var(--ink-2)}
  .toc li{margin-bottom:.3rem;break-inside:avoid}
  section{scroll-margin-top:1rem}
  h2 a.self{color:inherit;text-decoration:none}
  h2 a.self:hover::after{content:" #";color:var(--ink-3)}
`;

/** 把 {site} 换成当前域名 */
function withSite(md: string, host: string): string {
  return md.replaceAll("{site}", host);
}

export function docsPage(host: string, sections: DocSection[] = DOC_SECTIONS): string {
  const site = escapeHtml(host);
  const toc = sections.map((s) => `<li><a href="#${escapeHtml(s.id)}">${escapeHtml(s.title)}</a></li>`).join("\n");
  const body = sections
    .map(
      (s) =>
        `<section id="${escapeHtml(s.id)}">\n<h2><a class="self" href="#${escapeHtml(s.id)}">${escapeHtml(s.title)}</a></h2>\n${renderMarkdown(withSite(s.md, host))}\n</section>`,
    )
    .join("\n\n");

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>文档 — Pigeon</title>
${pageMeta(host, "/docs", "Pigeon 文档", "推送参数、返回码、发送令牌、适配器、群机器人与国内推送服务的兼容写法、心跳与监控、重复提醒、通知按钮与回执、实时活动、群组、端到端加密、MCP 与命令包装器。")}
<link rel="icon" type="image/png" href="/favicon.png">
<link rel="apple-touch-icon" href="/apple-touch-icon.png">
<style>${DOC_STYLE}${EXTRA_STYLE}</style>
</head>
<body>
<div class="wrap">

<h1>文档</h1>
<p class="meta">Pigeon · 最后更新 ${DOCS_UPDATED}</p>

<ul class="toc">
${toc}
</ul>

${body}

<footer>Pigeon · ${site} · <a href="/">首页</a> · <a href="/support">帮助与支持</a> · <a href="/privacy">隐私政策</a> · <a href="/terms">使用条款</a></footer>

</div>
</body>
</html>`;
}

/** /docs/{id}：有这一节就跳到 /docs#{id}；没有返回 null（入口回 404） */
export function docsRedirect(id: string): string | null {
  return DOC_SECTIONS.some((s) => s.id === id) ? `/docs#${id}` : null;
}
