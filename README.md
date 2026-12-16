# Pigeon · 服务端

[![test-and-deploy](https://github.com/nibedge/pigeon-server/actions/workflows/deploy.yml/badge.svg)](https://github.com/nibedge/pigeon-server/actions/workflows/deploy.yml)

Pigeon 的开源推送服务端，用于接收 Webhook 事件、监控告警和脚本结果，并推送到 iOS 设备。基于 Cloudflare Workers 与 KV 构建，采用 [AGPL-3.0-only](LICENSE) 许可证。

线上实例：<https://nfo.im> · 文档：<https://nfo.im/docs> · 隐私政策：<https://nfo.im/privacy>

English: [Website](https://nfo.im/?lang=en) · [Documentation](https://nfo.im/docs?lang=en) · [Support](https://nfo.im/support?lang=en) · [Privacy](https://nfo.im/privacy?lang=en) · [Terms](https://nfo.im/terms?lang=en)

## 功能概览

- **消息接入**：HTTP API，以及 GitHub、Grafana、Uptime Kuma、Alertmanager 等 Webhook 适配器。
- **事件处理**：重复提醒、恢复通知、认领、通知按钮与消息回执。
- **监控与分发**：网址监控、任务心跳、群组通知和多设备接收；手机离线期间漏掉的个人通道消息，回到前台时补回（[离线补收](#离线补收)）。
- **内容加密**：支持通知内容的端到端加密，使用方式见[端到端加密](#端到端加密)。

## 推送

每个通道一个推送地址 `https://nfo.im/{key}`，在 App 的通道设置里复制。

```bash
curl https://nfo.im/{key}/服务器挂了                       # 路径里直接写一句正文
curl https://nfo.im/{key} -d "磁盘满了，剩余 3%"             # 请求体直接是一句话：整句当正文
curl https://nfo.im/{key} --data-urlencode "title=磁盘告警" --data-urlencode "body=剩余 3%，/data 快满了"
curl https://nfo.im/{key} -H "Title: 磁盘告警" -H "Priority: 4" -d "剩余 3%"
curl https://nfo.im/{key} -H 'content-type: application/json' \
     -d '{"title":"磁盘满了","body":"剩余 3%","level":"timeSensitive","tags":"warning,prod"}'
```

内容里有空格，或者 `&` `#` `+` `%` `/` `?` 这些字符时，别拼进地址里（带空格的地址 curl 直接拒绝，没加引号的话 shell 会把它拆成两截），放进请求体：`--data-urlencode "body=…"` 或者 JSON。

要紧的事可以一直提醒，直到有人处理：

```bash
# 每 5 分钟再响一次，直到有人点「知道了 / 我来处理」，最长一小时
curl https://nfo.im/{key} -d id=db-01 -d repeat=5 -d level=timeSensitive \
     --data-urlencode "title=主库连不上" --data-urlencode "body=db-01 无响应"
# 修好了：同一个 id 推一条 status=resolved，提醒随之停下，App 里显示这件事持续了多久
curl https://nfo.im/{key} -d id=db-01 -d status=resolved --data-urlencode "body=已恢复"
# 或者整条撤回
curl https://nfo.im/{key} -d id=db-01 -d delete=1
```

### 实时活动（灵动岛）

一件事从出事到恢复，一直挂在锁屏和灵动岛上：

```bash
# 带 id 的 status=firing 加 live=1：接收者的锁屏和灵动岛上出现「主库连不上 · 已持续 12:34」，按秒走
curl https://nfo.im/{key} -d id=db-01 -d status=firing -d live=1 -d level=timeSensitive \
     --data-urlencode "title=主库连不上"
# 群里有人点了「我来处理」（通知上、小组件上、实时活动上都行）：每个人的那一块换成「张三 正在处理」
# 恢复了：定格成「已恢复 · 持续 18 分钟」，15 分钟后收起；撤回（delete=1）立即收起
curl https://nfo.im/{key} -d id=db-01 -d status=resolved --data-urlencode "body=已恢复"
# JSON 里写成开关也行
curl https://nfo.im/{key} -H 'content-type: application/json' \
     -d '{"id":"db-01","status":"firing","live":true,"level":"timeSensitive","title":"主库连不上"}'
```

- 只认发送方给的 `id`：恢复、认领、撤回都靠它找到那一块。同一个 `id` 在进行中再推 `firing`（周期性重发）不会叠出第二块。恢复、撤回不用带 `live`。
- 接收者这边：iOS 17.2 及以上，App 的「设置 → 实时活动 → 事件用实时活动显示」开着（默认开，按设备各自设），系统设置里没关掉 Pigeon 的实时活动。
- 和普通通知一样会被压低：接收者给这个通道开了免打扰（`critical` 只对通道创建者和允许了紧急的成员例外）、设了更高的最低提醒级别、赶上通道的免打扰时段、级别是 `passive`，都只推普通通知，不开实时活动；`critical` 到了没授权的成员那里降成时效性，照样开（见[群组](#群组)）。
- 不想每条都带 `live=1`：通道的创建者在 App 的通道详情里「这个通道的默认值」一栏打开「进行中的事件用实时活动显示」，这个通道带 `id` 的 `firing` 就都会开，GitHub、Grafana、Uptime Kuma 的告警和监控的掉线、失联告警也一样。单独某一条不想开，带 `live=0`。
- 标题在开始那一刻随推送发到手机上，服务端不留；端到端加密的消息服务端看不到标题，手机上解开之后显示真标题。

### 参数

| 参数 | 说明 |
|---|---|
| `title` | 标题 |
| `subtitle` | 副标题。也可以叫 `summary` `short` |
| `body` | 正文，原样显示（`2*3*4`、`__init__.py` 不当格式）。也可以叫 `text` `message` `content` `msg` `desp` `description` |
| `markdown` | Markdown 原文：锁屏和通知中心里是去掉记号的纯文字（`aps.alert.body`；链接写成「文字（地址）」，地址不丢 —— 只认 body 的旧版 App 就靠它），原文另放在 payload 的 `markdown`、带 `fmt=md`，新版 App 按格式显示。和 `body` 一起给时以它为准。`desp`、`template=markdown`、HTML 正文、群机器人的 markdown 消息都按这个规矩走 |
| `level` | `passive` 静默 · `active` 普通（默认） · `timeSensitive` 时效性，专注模式下也会提醒 · `critical`（未获 Apple 授权前按时效性送）。critical 会突破接收者自己的免打扰，但只对通道的创建者、以及在 App 里给这个群打开了「允许紧急消息」的成员；其余成员按时效性收到，照样守自己的免打扰（见[群组](#群组)） |
| `sound` | 铃声：内置的 32 个（`alert_` 开头的告警类，比如 `alert_siren` `alert_heartbeat`；`chime_` 开头的提示类，比如 `chime_soft` `chime_bell`；`soft_` 开头的轻柔类，比如 `soft_drop`。名单是 `src/push.ts` 的 `BUILTIN_SOUNDS`，每个听起来什么样见文档站「铃声」一节），或 `default`；不给就用系统默认，`none`（以及 `silence` `silent` `mute`）静音，`passive` 的消息本来就不出声。接收者在 App 里给这个通道选过铃声的，以接收者选的为准。别的推送工具常用的铃声名（`alarm` `bell` `glass` `minuet` `newmail` `telegraph`……，带不带 `.caf`）一律换成听起来最接近的内置铃声，接收者在 App 里给自己的铃声起了同样的名字也不例外（对照表见 `src/push.ts` 的 `SOUND_ALIASES`）。旧版 App（登记设备时没报 `supports: ["expiry"]` 的）只有最早的 5 个，推给它时后加的 27 个换成其中最接近的（`FOR_OLD_APP`）。其余不是内置的、接收者也没同步过的名字，响应的 `warnings` 里提醒 |
| `soundUrl` | 链接铃声：一段音频的 http 或 https 地址（512 字节以内；家里 Home Assistant 的 TTS 这种局域网 http 也行），payload 里叫 `sound_url`，新版 App 下载后当这条的铃声；只跟着出声的通知下发。没报 `httpmedia` 的旧版 App 只认 https：推给它们时公网的 http 换成同一个地址的 https。只在接收者自己建的通道里生效：群成员的手机不下载、响自己给这个群选的铃声，推给有成员的群时 `warnings` 里说一声（`call` 不受影响）。也可以写 `sound_url`。只收加密的通道要放进密文 |
| `call` | `1`：铃声连响约 30 秒（新版 App 在通知扩展里拼长铃声）。不出声的通知（`passive`、`sound=none`、免打扰降级）不带它，`warnings` 里说明 |
| `url` | 点通知打开的链接。新版 App 也打开别的 App 的地址（`shortcuts://`、`tel:`……），加入的群先问一次 |
| `action` | `none`：点通知只打开 App；`alert`：打开这条消息并弹出复制、分享（新版 App）。别的值去掉，`warnings` 里说明 |
| `group` | 通知中心里的分组：`aps.thread-id` 是「通道 id:分组」，不同通道的同名分组不叠在一起；不给就按通道分组 |
| `tags` | 逗号或竖线分隔，最多 5 个。认得的表情短码（`warning` `rotating_light` `white_check_mark`…）显示成表情，其余显示成可筛选的标签 |
| `image` | 大图地址（http 或 https，10 MB 以内；更大的 20 MB 以内的 JPEG、HEIC 新版 App 缩小了再显示），显示在通知里，App 历史里也留着。加入别人的群时，默认不加载群里的图片，接收者可以在通道详情里打开。不是 http、https 网址的去掉，`warnings` 里写明。http（公网的、局域网的都行，2026-12-02 起）：新版 App（登记时报了 `httpmedia`）在接收者自己建的通道里原样加载，局域网的要手机连着同一个网络、允许「本地网络」，`warnings` 里提醒；旧版 App（1.1 (155) 及更早，没报 `httpmedia`）只加载 https：推给它们时公网的 http 换成同一个地址的 https，局域网的 http 它们不显示（`warnings` 里说有几台）。群里（有成员）：成员的手机只认 https —— http 换成同一个地址的 https 去取，局域网的（局域网 IP、`.local`、不带点的名字、`.lan`、`.home.arpa`、一串数字的 IP 写法）不加载；群主自己的手机照原样，`warnings` 里说明。http 是明文，同一个网络里的人看得到、改得了 |
| `images` | 第 2 张起的图（新版 App），连 `image` 一共最多 4 张，每张的规矩同 `image`。JSON 里写数组，query、表单里重复写 `images=`（或 `images[]`），也可以一个值里用换行、空格分开（逗号后面紧跟 `http` 的也拆，地址里本身的逗号不拆）。只给了 `images` 时第一张挪进 `image`。payload 里是字符串数组 `images`；通知上显示第一张，长按展开左右翻，App 历史里每张都在。旧版 App 只显示 `image`，推给它们不带 `images`。4KB 放不下时先拿掉它（`warnings` 里写明），正文不截 |
| `icon` | 小图地址（https，2 MB 以内），显示成通知右侧的缩略图。同时给了 `image` 时让位给大图。地址的规矩同 `image`。新版 App 在个人通道（自己建的、不是群组）里把 https 图标显示成通知左边的发送方头像：粗体那一行是通道名，原来的标题、副标题用「 · 」连起来挪到正文第一行（和通道名一样的不重复），这时图标不占附件位，`image` 照旧在右边。头像在通知扩展里换（iOS 的通信通知），服务端照常下发 `icon` 和 `channel_name`，没有新字段。图标缓存在手机上（同一地址 3 天内不再下载，最多 64 个、8 MB）；接收者关了这个通道的图片自动加载就不下载、没有头像；下不来又没有缓存的照普通样子显示、不带图标。群组、局域网 http 的图标、旧版 App 照旧 |
| `copy` | 要一键复制的内容：通知上多一个「复制」按钮，App 历史里也能一键复制。没给时 App 会自己从文字里认验证码 |
| `autoCopy` | `1`：展开通知或点开进 App 时自动复制 `copy`，没给 `copy` 时复制正文（新版 App；认出的验证码总是自动复制）。也可以写 `automaticallyCopy`。群组里不替成员改剪贴板，`warnings` 里说明 |
| `isArchive` | `0`：不存进 App 历史 |
| `ttl` | 有效期（秒，最长 30 天）：payload 里换算成到期时刻 `expires`（Unix 秒），新版 App 到点从历史和通知中心删掉；同一个时刻也作为 `apns-expiration` 交给 APNs，手机离线时过了期就不再投递；5 分钟以上、`id` 不超过 64 字节的，服务端到点推一条到期撤回（`reason=expired`），只推给当初收到了这条、登记时报了 `supports: ["expiry"]` 的设备，到点还得是这个通道的接收者（之后才加入的成员不推）。旧版 App（1.1 (155) 及更早）不报，也不认 `ttl`：不给它推，这条在它那里照常留着 —— 推给它会被当成发送方撤回，连收藏的一起删。`0` 或负数：不存进历史 |
| `id` | 同一件事的标识。同 id 的新消息原地替换旧的（通知中心和 App 历史都是），撤回、停止重复提醒也靠它。超过 64 字节照样送达，只是不能原地替换，也排不上重复提醒 |
| `status` | `firing` / `resolved`。同一个 `id` 从进行中变成已恢复，App 会算出持续了多久；恢复之后这件事的认领随之结束，下次再触发要重新有人接手。`resolved` 从不被去重 |
| `repeat` | 重复提醒：每隔几分钟再推一次（5–60，`1` / `true` 即 5），直到有人点「知道了 / 我来处理」、同 `id` 推来 `status=resolved` 或 `delete=1`，最长一小时。`passive` 的消息不重复。响应里的 `repeat.id` 就是这条消息的 `id`。每个通道同时最多 10 条、同一个人名下的通道加起来最多 30 条在重复提醒，满了的照常送达，只是不再重复 |
| `live` | `1`：带 `id` 的 `status=firing` 在接收者的锁屏和灵动岛上开一个实时活动，显示已持续多久、谁在处理，恢复后定格，见下文「实时活动」。`0`：这条不开（盖过通道默认值） |
| `occurredAt` | 原始发生时间：Unix 秒、毫秒或 ISO 8601，也可以写 `occurred_at`。只认 72 小时之内、不晚于现在的（发送方的钟快 5 分钟以内按现在算），其余不生效、`warnings` 里说明；不能设成通道默认值。payload 里放成 `occurred_at`（毫秒），`sent_at` 照旧是服务端收下的时刻 —— 多设备已读、离线补收都按 `sent_at` 算。自建加密中继（`relay/`）补发排队的消息时带上它 |
| `delete` | `1` 撤回同 `id` 的消息，必须带 `id`，不用给标题正文：锁屏和通知中心里的原通知换成「此消息已撤回」，App 历史里删掉这条（旧版 App 是把历史里那条换成「此消息已撤回」）；它的重复提醒和认领也一并结束。已经被人看到的收不回来 |
| `actions` | 通知上的自定义按钮，最多 3 个：长按通知就能「打开链接、复制、由服务端代发请求、回一句话」。JSON 数组或简写，见下文《通知按钮》 |
| `callback` | 事件回调地址（https）：有人认领、点了按钮，或重复提醒响到头还没人认领时，服务端 POST 一条带签名的 JSON 事件到这里。不进推送内容，接收的人看不到。也可以设成通道默认值（App 里通道设置的「通知按钮与回调」）。见下文《回执与回调》 |
| `ciphertext` `iv` | 端到端加密的内容，见下 |
| `badge` | App 图标上的数字（不小于 0 的整数，`0` 清掉）。不进 `aps.badge`，放在 payload 顶层：接收方在新版 App 的「设置 → 通知与铃声 → 图标上的数字」里选了「由某个通道设」、选的就是这个通道时，通知扩展才照它设；只能选自己建的、不是群组的通道，群组里带了服务端直接去掉。没选时图标上照旧是 App 自己算的数（默认未读条数），`warnings` 里提醒一句。重复提醒的补发不带它；撤回带的不生效（`warnings` 里说一句）。`0` 只清数字、历史还在；iOS 在图标数字变成 0 时可能会顺带收起通知中心里信鸽的通知（系统的做法） |
| `volume` | 认得，但这一版不生效：只对真正的 critical 有用 |

`volume` 会列在响应的 `data.ignored` 里，免得对着一个不生效的参数调半天。别家推送服务特有、Pigeon 用不上的参数（见下面的「兼容别家格式」）也列在这里。`level=critical` 在拿到 Apple 授权之前按时效性送达，`warnings` 里说明。

### 写法

参数可以放在路径、query、请求头、请求体（JSON、表单）里，后面的覆盖前面的，路径最优先。通道在 App 里设过默认值的，垫在最底下。

- 路径式：`/{key}/{正文}`、`/{key}/{标题}/{正文}`、`/{key}/{标题}/{副标题}/{正文}`。只适合没有空格和特殊字符的短句，其余放请求体。正文里有没编码的 `/` 时（比如一个网址），从某一段起以 `https:` 这类协议名结尾、后面跟着 `//` 的部分按原样拼回正文；没有网址、但超过三段的，第一段当标题、其余拼回正文。拼过的 `warnings` 里提醒。
- 请求体直接是一句话也行：`text/*`、没写类型，或者 `curl -d "…"` 这种没有字段名的表单，整句当正文。以 `{` 开头、能解析成 JSON 对象的请求体一律按 JSON 读，不看 Content-Type（`text/plain` 里装着 JSON、表单类型发来的 JSON 都算）。
- 请求体里的 `device_key` / `device_keys`（以及 `device_keys[]`）只用来找通道，路径式推送、`/push` 都从请求体里拿掉，不进推送内容，也不会被通用 JSON 兜底排成「键：值」（嵌套在对象、数组里的也一样跳过，见 `src/compat/generic.ts` 的 `SECRET_KEY`）。
- JSON 请求体里没有认得的正文字段时，按通用 JSON 兜底：标题取 `title` `name` `event` `status` 这类常见字段（状态接在后面：「备份 · failed」），正文取前 6 个字段排成「键：值」，字段名像凭据的（token、secret、password、sign……）一律不进推送；响应的 `warnings` 里说明。什么也取不出（比如 `{}`）时回 400 并说明原因。
- 认出了标题、没有正文（`{"title":"备份失败","host":"nas","error":"disk full"}`）：其余字段排成「键：值」当正文，Pigeon 自己的参数（`id` `level` `url`……）不排进去。认出了正文、没有标题：有 `subject` 就拿它当标题（`{"subject":…,"message":…}` 这种邮件式的写法）。这样猜出来的标题正文，不盖过 query、请求头里明写的。
- 请求头认 `Title`、`Subtitle`、`Priority`（`1`–`5` 或 `min` `low` `default` `high` `max` `urgent`，最高到 `timeSensitive`）、`Tags`、`Click`（点通知打开的链接）、`Id`。标题、副标题可以直接写中文。
- 合上通道默认值之后还是没有标题、`markdown` 的第一行正好是一级标题 `# 某某`（`##` 及以下不算）时，「某某」去掉记号当标题（链接、图片只留文字，网址不进标题；超过 300 字的一行不当标题），这一行从 `markdown` 原文和 `body` 里都去掉；去掉之后什么都不剩，正文就写标题。纯文字的 `body` 不猜；带 `ciphertext` 的不动（服务端看不到内容，加密消息由 App 解开之后自己处理）；撤回不动（`src/push.ts` 的 `promoteHeading`）。
- 参数名不分大小写。开关参数（`isArchive` `autoCopy` `call` `delete` `live`）写 `true` / `false` / `yes` / `no` 等同 `1` / `0`。
- key 也可以放在 `Authorization: Bearer {key}` 里，地址写根路径 `https://nfo.im/`。地址末尾的 `.send` 会被忽略。根路径没带 key 的推送回 400。
- 凡是能写 key 的地方（路径、`Authorization: Bearer`、`/push` 的 `device_key(s)`、`/hook/{key}/…`、群机器人的兼容地址、`/mcp/{key}`、回执 `/{key}/receipt/…`）都可以换成[发送令牌](#发送令牌)。
- 推给一群人：用群组的推送地址，一个地址就推到全组每个人的每台设备，不受下面的批量上限（见[群组](#群组)）。
- `POST https://nfo.im/push`：请求体 JSON、表单、multipart、`text/plain` 里装着 JSON 都认，和路径式用同一套解析（`src/push.ts` 的 `collectBatch` → `gather`）；JSON 数组回 400（一次推一条消息）。key 取自请求体的 `device_key` / `device_keys`、query 的 `?device_key=` / `?device_keys=`，这些都没有时用 `Authorization: Bearer {key}`。query、请求头（`Title` `Subtitle` `Priority` `Tags` `Click` `Id`）、请求体依次覆盖，其余参数同上，每个 key 各自合上自己通道的默认值。
- `device_keys` 可以是列表、用逗号 / 空格 / 换行隔开的一串，表单里可以重复写，也可以写 `device_keys[]`；和 `device_key` 合在一起去重（保持先后）之后再数上限。上限从一次请求的子请求预算算出来（`BATCH_BUDGET` 900，`PERSONAL_KEY_COST` 32，下限 `MIN_BATCH_KEYS` 20）：一次最多 28 个 key。`PERSONAL_KEY_COST` 是一个人一台设备、离线补收和实时活动都开着（新版 App 的默认）、推带 `id` 的消息时的开销，所以每人一台设备的 28 个 key 怎么推都放得下；每人两台设备、开着补收的，不带 `id` 的推送也放得下（实时活动只有带 `id` 的推送才走，不带的不算这一路）。实际开销逐个 key 按真实情况算：群组的 key 按牵涉的人数、设备数算（每人一次读取，每台设备三个推送请求，离线补收和实时活动另算），设备更多的人也占得多。一批牵涉的超过预算时整批回 400，说明照这一批的样子放得下前几个，请分批发送。
- 结果逐个列在 `data.results` 里：每项有 `key` 和数字的 `code`（`200` 推出去了或被去重压掉；其余同单发时的状态码：`404` key 不存在、`410` 换掉的 key 或删掉的令牌、没有可用设备、`403` 停用、`429` 额度用完、`413` 内容太长、`400` 内容不对、`502` Apple 那边失败），失败的带 `error`；推出去的各有自己的 `id`、`warnings`、按需的 `truncated` `live`（顶层没有这几项）；被去重压掉的标 `"suppressed": "duplicate"`，不算失败。只要有一个推出去了就回 200；全失败时状态码跟着原因走：都是内容太长回 413、都是限流回 429、都是换掉的 key 或删掉的令牌回 410、都是 Apple 那边失败回 502，其余（包括全是 key 不存在、全是没有可用设备）回 400，`message` 是「全部推送失败：」加第一个 key 的原因。全是 key 不存在时回 400 而不是 404，是因为 App 补发推送时认的就是 400 加「key 不存在」，据此重新拿一次推送地址。
- **后台排队（最多 500 个）**：部署里有 `PUSH_QUEUE` 绑定（Cloudflare Queues，要付费版，配法见 `wrangler.toml` 里注释着的那几行）时，超过 28 个 key、或者一批牵涉的人和设备超过预算的，去重之后最多 500 个，回 `202`：`data.batch` 是批次编号（随机 128 位），另有 `status_url`、`total`、`queued`、`expires_at`（毫秒）、`ignored`。请求按来源 IP 每分钟最多收约 30 批（`RL_IP` 的 `batch:{ip}`），多了回 429。收下之前随机抽查最多 8 个 key（`probeBatch`，位置随机，发送方没法把唯一一个真 key 摆在抽查的位置上），查到一个存在的就收下；抽查的全不存在回 404、不排队，抽查里查不到的照样按来源 IP 计数（`nokey:{ip}`，同当场推的），超了回 429 —— 不然一个匿名请求带 500 个编出来的字符串就能换来队列消息和十几次 KV 写入。（一批放不下才排队的那种，入口已经整批查过，不再抽查。）每 28 个一段送进队列，每段带着这次的推送参数（含标题正文）；队列的消费者（同一个 Worker 的 `queue()`，`src/batch.ts` 的 `handleBatchQueue`）一次调用推一段，和当场推的一样逐个 key 检查、按通道限流、按预算算开销，放不下的剩下几个从下一个序号起再排一次队；一个 key 自己就超过预算（大群、设备很多）的，作为这次调用的第一个照推，和路径式推送一样。顺序是先推、再记下结果（连同剩下那几个从哪个序号起）、最后才把剩下的交回队列；同一段被重复投递时，看到已有这一段的结果就不再推，剩下那段还没有结果的再交一次（上次交回之前断了也不丢）。推到一半断了（结果没记下）的那一段重来时，已经收到的人会再收一次；交回队列之后、确认之前断了的，剩下那段会多一份，两份几乎同时跑时那几个人也可能收两次。排了 24 小时还没推的不再推。消费者里查不到的 key 按这一批计数（`RL_IP` 的 `nokey:batch:{批次名字的摘要}`，不含 IP），一批里超过约 30 个的回 429；一个 key 出了没接住的异常只记它自己 502。有效期（`ttl`）从收下这一批时算起，排队期间就到期的不推、记 410「排队期间已过有效期」；没写 `occurredAt` 的记成收下的时刻，App 卡片上照实显示「几点发出 · 几点才送达」。
  - 查结果：`GET /push/batch/{编号}`，带这一批里任意一个 key 或发送令牌（`Authorization: Bearer` 或 `?device_key=`）。不带回 401；编号不对、过期、带的 key 不在这一批里一律回同一句 404。回 `status`（`pending` / `done`）、`total`、`done`、`pending`、`delivered`、`created_at`、`expires_at`、`results`（和当场推的同一个形状，多一个序号 `i`，按原来的顺序，还没推到的不列）、`ignored`。只有查的人自己带的那个 key 完整显示；别的 key 只露后四位（`…abcd`），没推成的 `error` 换成一句通用的话，不带 `warnings`、`live`、`muted` —— key 就是推送凭据，原因里有别人通道、令牌的名字：一个服务推给几百个订阅者，其中一位拿到查询地址、用自己的 key 来查，看不到同一批里别人的推送地址。发送方手里有整批的 key 和顺序，按 `i` 对得上；要看某一个的完整原因，带上那个 key 再查；排了半小时还没推完的带 `"stalled": true`（多半是推到一半出了错，那几个 key 推没推出去说不准）。按来源 IP 每分钟最多查约 30 次（`batchget:{ip}`）。
  - KV 里只有 `batch:{编号的摘要}`（几个 key、建立时刻、每个 key 加了编号的摘要）和 `batch:{摘要}:{序号}`（那一段每个 key 的结果），都用编号派生的 AES-GCM 密钥加密、24 小时过期；编号本身只在 202 的响应和队列里的消息里，所以翻 KV、翻备份都读不出 key 和结果。推送内容只在队列里，推完即删（队列的留存期设成一天）。
  - 没有 `PUSH_QUEUE` 的部署（还没开通、自建）照旧：超过 28 个回 400「一次最多推 28 个」，超预算的回 400 说明放得下前几个。大陆运行时没有子请求上限，也没有队列：最多 500 个当场推完，直接回逐个结果。当场推不止一个 key 时（两边都是），一个 key 出了没接住的异常只记它自己 502（大陆不把异常的文字写进日志），其余照推、整批照回 200 —— 不然整批回 5xx 而其余的已经推出，发送方照着重试，每个人收两遍；只推一个 key 的照旧交给兜底。`/info` 的 `batch` 写着 `max_keys`（一次最多收几个）、`sync_keys`（当场推完的最多几个）、`queued`（超过的是不是排进后台）。

```bash
curl https://nfo.im/push -H 'content-type: application/json' \
     -d '{"device_keys":["{key1}","{key2}"],"title":"发版完成","body":"v2.3 已上线"}'
curl https://nfo.im/push/batch/{编号} -H 'Authorization: Bearer {key1}'
curl https://nfo.im/push -H 'Subtitle: 生产环境' -d 'device_keys={key1},{key2}' --data-urlencode 'markdown=# 发版完成
v2.3 已上线'
```

**不推送的请求**：`HEAD`、浏览器的预取（带 `Sec-Purpose` / `Purpose: prefetch`）、聊天软件抓链接预览的 GET，一律回 200 `{"ok":true,"skipped":"preview"}`，什么也不推 —— 把推送地址贴进聊天里不会误推一条。

**限流**：每个通道每分钟照常推 60 条（路径式、`/push`、`/hook`、群机器人格式、MCP 和心跳告警共用一份）；再多的照样送到，只是静默（不响、不亮屏，进通知中心和历史，不排重复提醒，响应里 `"throttled": "quiet"`，`warnings` 里写明）；一分钟超过 300 条才回 429，带 `Retry-After: 60` 和中文原因（心跳撞上时这次报到不记）。创建者可以给自己的个人通道打开「高频通道」：`PATCH /account/{id}/channels/{cid}` 交 `{"burst": true}`，`{"burst": false}` 关掉，只改这一项、别的策略不动（App 就这么交）。也可以写在 `policy.burst` 里，但 `policy` 是整份替换：免打扰、去重、只收加密要一起带上，不然会被清掉。两处都没写就留着原来的；群组回 400 `burst_personal_only`；部署里没配 `RL_PUSH_BURST` 时不存（照常 200，回来的通道里没有 `burst`）。打开后每分钟照常推 300 条、1200 条以内静默送达，计数在 `RL_PUSH_BURST`、`RL_PUSH_BURST_HARD` 两个绑定上。没开的个人通道被限流时，回给发送方的话和给创建者的提醒都会指一下这个开关。路径式、`/push`、`/hook`（含 Alertmanager）的响应带 `RateLimit-Policy: "ring";q=60;w=60, "max";q=300;w=60`（按通道的实际两档；没配 `RL_PUSH` 的部署谁也不拦，不带），静默送达的另带 `RateLimit: "ring";r=0;t=60`，429 另带 `RateLimit: "max";r=0;t=60`。绑定按节点各自计数，数字都是近似值。两种情况通道创建者都会收到一条提醒，一小时最多一次，说的是这个通道实际的条数。没配 `RL_PUSH_HARD` 绑定的部署照旧：超过 60 条就回 429。同一个 IP 查询不存在的 key，每分钟最多 30 次；推送这一路不会因为别的错误按 IP 封禁。

**长度上限**：Apple 限制一条推送最多 4KB，扣掉其它字段，标题加正文大约放得下 1100 个汉字。超出的部分由服务端截掉、末尾标上「…（已截断）」，照常送达，响应里带 `"truncated": true`（先整个拿掉 `markdown` 原文 —— 文字都还在纯文字的正文里，只是没了格式，`warnings` 里说明，不算截断；再依次截 `body` `copy` `subtitle` `title`）。端到端加密的消息没法截，超出直接回 413，并写明当前字节数和上限。请求体最多 64 KB（`/hook` 最多 1 MB），超了回 413。

### 响应

都是 JSON：`{"code": 状态码, "message": "说明", "data": {…}, "timestamp": 秒}`。

- 推送接口的响应带 `Server-Timing`：`deliver;dur=…` 是从开始投递到 APNs 全部回话的毫秒数，`total;dur=…` 从收下请求算起。推送统计、失效令牌的记账放到回应发出之后做（`ctx.waitUntil`），不挡着回应。
- `data.id` 是这条消息的 `id`（没给就由服务端生成，之后替换、撤回、停提醒都靠它）；`data.delivered` / `data.devices` 是送到了几台、一共几台；`data.warnings` 是中文提示，比如截短了什么、`id` 太长当不了折叠标识；`data.ignored` 列出这一版不生效的参数；要了实时活动时 `data.live` 是开出了几个（`started`），恢复、撤回时是收起了几个（`ended`）。
- 撤回的响应带 `"retracted": true`；排上了重复提醒带 `repeat`（隔几分钟、到几点、消息 `id`）；要求了重复提醒、但同时在响的已经满额时带 `"repeat_skipped"`（`channel_limit` 或 `account_limit`）；赶上通道的免打扰时段、被降成静默送达时带 `"quieted": true`；有接收者把这个通道静音了、给它设了更高的最低提醒级别、或者把这条消息的分组（`group`）设成了免打扰或只静默送达时，`muted` 是静默送达的设备数 —— 查「为什么没响」先看这两个。用发送令牌推、被令牌的限制改了级别或去掉了重复提醒的，`warnings` 里写明。

| 状态码 | 意思 |
|---|---|
| 200 | 收下了。`data.suppressed` 为 `"duplicate"` 时是和刚才那条一模一样、被去重合并了（开了去重的通道），不必重发；`skipped` 为 `"preview"` 时是链接预览，什么也没推 |
| 400 | 请求本身有问题：没有内容可推、只收加密的通道收到了明文、撤回没带 `id`、地址少了 key、`/push` 一次太多或请求体是 JSON 数组，`message` 里写着具体原因 |
| 403 | 这个通道已被停用，或者这个发送令牌被通道的创建者停用了 |
| 404 | key 不存在：检查推送地址有没有抄错 |
| 410 | 地址已停用：通道换了推送地址、或者删掉了这个发送令牌（30 天内都这样回，同时一天最多提醒创建者一次「旧地址还有人在用」）。也可能是这个通道下没有能收的设备，或者设备都已失效（之后不再推给它们）—— 在手机上重新打开 App 即可恢复。`message` 写明是哪一种 |
| 413 | 太长：请求体超过上限，或者截短文字之后仍然放不下（加密的内容没法截） |
| 429 | 发得太频繁，等一会儿再发：超了通道每分钟 300 条（60 条以上的已经是静默送达），或者发送令牌自己的每分钟上限。本服务的限流带 `Retry-After: 60` |
| 502 | 服务端或 Apple 的问题，不是你的请求出错，稍后再试。原始原因在 `data.reason` 里 |

### App 用的接口：实时活动令牌

实时活动的令牌由 App 自己登记，发送方用不着。列在这里是为了能核对服务端存了什么（见隐私政策「实时活动令牌」）。都要 `Authorization: Bearer {账号凭据}`：

| 请求 | 说明 |
|---|---|
| `PUT /account/{id}/devices/{推送令牌}/activity-start-token` | body `{"token": "…"}`：这台设备的 push-to-start 令牌（十六进制）。推送令牌可以只给 12 位以上的前缀。和记着的一样就不写。响应 `{"live_activities": true}`；账号视图的设备项里随之多一个 `activity_start_token_prefix`（前 12 位） |
| `DELETE /account/{id}/devices/{推送令牌}/activity-start-token` | 本机关掉了「事件用实时活动显示」：删掉，之后不再给这台开。响应 `{"live_activities": false}` |
| `PUT /account/{id}/activities/{通道 id}/{消息 id}` | body `{"token": "…", "device": "{推送令牌}", "started_at": 毫秒}`：某件事的活动在这台设备上开起来了，登记它的更新令牌（群成员也可以）。响应 `{"registered": true, "status": "firing"}`，已经有人认领时 `"status": "acked", "ack_by": "张三"`；这件事已经结束了（结束得不早于 `started_at`）就不登记，回 `{"registered": false, "ended": true, "status": "resolved" 或 "retracted", "ended_at": 毫秒}`，App 当场收起 |

两者共用一份额度：同一个账号每分钟最多 20 次，超了回 429。消息 id 里有 `/` 之类的字符要百分号编码。

### 直接接第三方 webhook

`POST https://nfo.im/hook/{key}/{适配器}`，不用写任何转换代码：

| 适配器 | 说明 |
|---|---|
| `github` | 构建失败或超时、需要审批、PR / Issue 的新建关闭合并、Release、push（含删分支、推标签）。取消和跳过的构建、check_run 这类细碎的 CI 事件不推。在仓库 Settings → Webhooks 里 Content type 选 `application/json`，事件选「Let me select individual events」并勾上 Workflow runs、Issues、Pull requests、Releases —— 默认只有 push |
| `grafana` | 告警触发与恢复（同一组告警合并成一件事，显示持续时长）。建好 contact point 之后，要在 Notification policies 里把它挂上才会收到 |
| `uptimekuma` | 掉线与恢复（待确认、维护中安静地推），证书和域名快到期的提醒。JSON 和 form-data 两种格式都认。要在每个监控项的设置里勾上这条通知 |
| `alertmanager` | Prometheus Alertmanager 的 `webhook_configs`（记得 `send_resolved: true`）。每条告警单独一条消息：`id` 是 `am-{fingerprint}`，几台机器上同名的告警各自计时、各自恢复；`severity` 为 `critical` 的按时效性提醒、`warning` 普通、`info` 静默，恢复一律静默；副标题写着「本组 N 条触发」，同一组在通知中心叠在一起；点开是 `runbook_url`，没有就是 `generatorURL`。组里有变化（新触发、刚恢复）时只推变了的：推过哪几条按组记在服务端（`amseen:`，只有告警指纹和触发时刻），推过、还在触发的不再响一遍、在新消息里点名；没推出去的（额度用完、推送失败）不记，下次照推；没有记录时（第一次见到这一组）按 `startsAt` 猜，30 分钟内触发的算新的。什么都没变的重发（`repeat_interval` 到了）整组照推。一次最多推 10 条消息，超出的并成最后一条「另有 N 条」（它不重复提醒）；通道每分钟的额度按条算。响应的 `data.messages` 逐条列出 `id`、`status`、`delivered` |
| `json` | 任意 JSON：标题取常见字段、正文取成段的文字或前 6 个字段（规则同上面的通用 JSON 兜底）。请求体里的 `id` `level` `repeat` 不当推送参数 —— 别的服务的这几个字段和 Pigeon 的意思多半对不上；`severity` `priority` `level` 这类字段只按严重程度读（`critical` `high` → 时效性，`warning` `error` → 普通，`info` `low` → 静默） |

推出去的通知带 `from`（App 里显示「来自：GitHub」「来自：Grafana」「来自：Uptime Kuma」「来自：Alertmanager」，适配器的 `source`，见 `src/adapters/util.ts`；`json` 没有）。用[发送令牌](#发送令牌)推的，令牌名优先（`src/push.ts` 的 `withSource` 只在没有来源时补上）。

Alertmanager 的配置：

```yaml
receivers:
  - name: pigeon
    webhook_configs:
      - url: https://nfo.im/hook/{key}/alertmanager
        send_resolved: true
```

### 兼容别家格式

**群机器人地址**：只会往群机器人发消息的工具，把地址的域名换成 `nfo.im`、key 换成 Pigeon 的（或者一个[发送令牌](#发送令牌)），请求体不用改（App 的「通道设置 → 从别的工具迁过来」列着这个通道的每一条，粘贴原地址能认出该换哪条）。代码只按消息结构命名：

| 地址 | 消息结构（按结构命名） | 成功时回 |
|---|---|---|
| `/cgi-bin/webhook/send?key={key}` | msgtype 风格：`{msgtype, text \| markdown \| markdown_v2 \| link \| actionCard \| feedCard \| news \| template_card, at}` | `{"errcode":0,"errmsg":"ok"}` |
| `/robot/send?access_token={key}` | 同上；后面拼的 `timestamp` `sign` 不看 | 同上 |
| `/open-apis/bot/v2/hook/{key}` | msg_type 风格：`{msg_type: text \| post \| interactive, content, card}`；请求体里的 `timestamp` `sign` 不看 | `{"code":0,"msg":"success",…}` |
| `/api/webhooks/{任意}/{key}`（也认 `/api/v10/webhooks/…`、`/api/webhooks/{key}`） | embeds 风格：`{content, embeds: [{title, description, url, fields, image, thumbnail}]}` | `204`；带 `?wait=true` 时回 `{"id":…}` |
| `/services/{任意…}/{key}` | blocks 风格：`{text, blocks, attachments}`（也认表单里的 `payload`） | 纯文字 `ok` |

- 这四种结构的 JSON 直接推到 `/{key}` 也认（路径里没有正文时），回话按认出的结构。只有 `text` 或只有 `content` 的，仍按 Pigeon 自己的参数读、回 Pigeon 的信封。兼容地址上只有 `content`（embeds 风格的地址）或只有 `text`（blocks 风格的地址）的，按地址的格式读：多行时第一行当标题，`<url|文字>`、`<!channel>` 照样转。
- 取法：卡片、图文的标题当标题；多行文字第一行（不超过 60 字）当标题、其余当正文；一句话的 `content` 加一张没标题的卡片时，`content` 当标题。按钮和标题上的链接当点击链接（`私有协议://…?url=` 和 `…/web_url/open?url=` 这类客户端内打开的包装会拆掉），都没有时用名字里带 URL、链接、地址的字段；图片当大图、缩略图当小图。字段排成「名字：值」（「**名字**」换行再写值的，并成一行）。块级 Markdown 标记去掉或换掉（`#` 标题、`>` 引用去掉，`-` 列表换成「• 」，表格一行排成「a · b」，代码块的围栏去掉），标题里的 `<font>` 这类标签去掉，加粗和链接保留；换之前的原文放在 payload 的 `markdown` 里。`<url|文字>` 写成 `[文字](url)`、`*加粗*` 写成 `**加粗**`。一次带好几条的，第一条展开、其余列标题。图片、文件、语音只推一句「[图片]」之类，`warnings` 里说明。
- @所有人（`at.isAtAll`、`mentioned_list: ["@all"]`、`<at user_id="all">`、`<!channel>` `<!here>` `<!everyone>`、`@everyone` `@here`）→ `level=timeSensitive`。
- embeds、blocks 风格的消息带了 `username` 的，推出去带 `from`（App 里显示「来自：{username}」，最长 20 字）；用发送令牌推的，令牌名优先。群组里这个名字和标题正文一样过违禁词表，命中整条回 400（`src/routes/robot.ts`）。路径式推送、`/push` 不收 `from` 参数。
- 地址后面可以拼 Pigeon 参数（`&level=passive&repeat=5&id=…`），盖过从消息里读出来的；`ignored` 只看这些。
- 失败时 HTTP 状态码照实给（400、403、404、410、413、429 带 `Retry-After`、502），正文用对方的形状、中文原因：`{"errcode":404,"errmsg":"…"}`、`{"code":404,"msg":"…"}`、`{"code":404,"message":"…"}` 或纯文字。兼容地址收到的请求体不是这几种结构时，先按 Pigeon 自己的参数读，再按通用 JSON 兜底。请求体上限 1 MB。

**国内推送服务的参数写法**（路径式推送、query、表单、JSON 都认）：

| 写法 | Pigeon 怎么读 |
|---|---|
| `text` + `desp` | `text` 是标题、`desp` 是正文（只有 `text` 时它是正文） |
| `title` + `desp` / `content` / `msg` | 标题 + 正文。`desp` 按 Markdown 读（那一家本来就这样渲染）：`##` 标题、`>` 引用去掉，列表换成「• 」，表格一行排成「a · b」 |
| `content` + `summary` / `short` | 正文 + 副标题 |
| `template=html`、`contentType=2`、`type=html` | 正文是 HTML：转成文字，加粗和链接保留成 Markdown。带着 `token`、没写格式、正文像 HTML 的也按 HTML 转 |
| `template=json` | 正文是一段 JSON：排成「键：值」 |
| `template=markdown`、`contentType=3`、`type=markdown` | 正文按 Markdown 读，块级标记同 `desp` 的处理 |
| `template=txt`、`contentType=1`、`type=text` | 照原样 |
| `type=image` | 正文是图片地址：当大图，正文写「[图片]」 |
| `tags=a\|b` | 竖线分隔的标签 |
| `channel` `openid` `noip` `topic` `topicIds` `uids` `webhook` `callbackUrl` `to` `pre` `option` `appToken` `verifyPay` `verifyPayType` `token` `pushkey` `sendkey` `spt` `timestamp` `sign`，以及认不出取值的 `template` `contentType` `type` | 不生效，列在 `data.ignored` 里，值不进推送 |

### AI 助手（MCP）

`POST https://nfo.im/mcp/{key}`（或 `POST https://nfo.im/mcp` 加 `Authorization: Bearer {key}`；key 也可以换成[发送令牌](#发送令牌)），Streamable HTTP、无状态：每个请求回一个 `application/json` 的 JSON-RPC 响应，不发会话 id、不开 SSE 流；`GET` 回 405 并说明怎么配。

```json
{ "mcpServers": { "pigeon": { "type": "http", "url": "https://nfo.im/mcp/{key}" } } }
```

key 放请求头的写法：

```json
{ "mcpServers": { "pigeon": { "type": "http", "url": "https://nfo.im/mcp", "headers": { "Authorization": "Bearer {key}" } } } }
```

在助手的 MCP 设置里加一个远程服务器（Streamable HTTP），填上面任一种就行。App 的「接入 → 开发与服务 → AI 编程助手」里能一键复制填好这个通道地址的 MCP 地址和配置。换过推送地址、改用别的通道时，把助手配置里 pigeon 这一项的地址（或请求头里的 key）换成新的；App 的步骤和文档站都写了。

- 协议版本：`2026-07-28`（没有握手，每个请求在 `params._meta` 里带 `io.modelcontextprotocol/protocolVersion` 和 `clientCapabilities`，头 `MCP-Protocol-Version`、`Mcp-Method`、`tools/call` 的 `Mcp-Name` 必须和请求体一致，否则 400 `-32020`；版本不认得 400 `-32022`；方法不认得 404 `-32601`；实现 `server/discover`，`tools/list` 带 `ttlMs`、`cacheScope`）；也认 `2025-11-25`、`2025-06-18`、`2025-03-26`（先 `initialize`、`notifications/initialized`）。方法：`initialize`、`server/discover`、`ping`、`tools/list`、`tools/call`；通知一律 202。
- 五个工具（`src/mcptools.ts`；协议那一层在 `src/routes/mcp.ts`）。推送一律走 `deliver`：去重、免打扰、重复提醒、每分钟额度、只收加密、群组违禁词、发送令牌的限制都一样。
  - `notify`：参数 `title` `subtitle` `body` `markdown` `level` `url` `id` `status`（`firing` / `resolved`）`repeat`（0–60 分钟）`group` `sound` `image` `call` `ttl` `copy` `tags` `isArchive`，`title`、`body`、`markdown` 至少一个；`additionalProperties: true`：没列的推送参数（`icon` `badge` `actions` `callback`……）按推送接口的同名参数带上，推送接口也不认得的忽略，两样都写进 `warnings`；`ciphertext` `iv` `delete` 不收（明文入口；撤回用 `retract`）。群组通道上透传的 `actions` 去掉 `http`（带不带地址都去：点按连同点的人记进回执，check 一查就是群投票）和 `reply`，`open` `copy` 留着，`warnings` 里说明（`withoutGroupChoices`）。`level=critical` 一律降成 `timeSensitive` 并在 `warnings` 里说明（发送令牌没有「允许紧急」这一项，紧急提醒不交给 AI 发）。
  - `ask`：`question` + 2–3 个 `options`（各 20 字以内、不重复），可加 `detail` `url` `level`（默认 `active`）`wait`（0–45 秒，默认 45，从调用开始算：推送本身慢的，整次调用也不超过客户端常见的 60 秒；大陆部署 0–25 秒，默认 25，前面 nginx 的 `proxy_read_timeout` 等不了那么久，见 `askWaitMax`）`unlock`（默认 true：按钮带 `auth`，要先解锁才点得了）。正文第一行是选项，`detail` 接在下面。推一条带「只回报」按钮（`http`、不带地址）的通知，消息 id 是 `ask-{发出时刻 36 进制}-{随机}`；用户点了照常记进回执（`rcpt:`），ask 每 2–5 秒读一次回执（读时带 `cacheTtl` 30 秒：同一机房点的几秒内读到，别的机房点的要等这边的缓存过期、写入传过来，KV 只保证一分钟左右；大陆部署是本机 SQLite，点了就读到），读到返回 `answer` `answer_index` `answered_by` `answered_at`，到点返回 `answered: false` 和 id，由 AI 之后用 `check` 查；等的中途读回执出错也一样交回 id，不回 500（问题已经推出去了，AI 拿不到 id 会再问一遍）。回答取最后一次点按（点过之后按钮还在，手机上显示后点的那个），改选过的带 `changed_from`。不另存任何东西。群组通道回工具错误（群组只接收消息）；没有签名密钥（`canVerifyActions`）回工具错误。
  - `check`：`id`，可加 `wait`（0–45 秒，大陆部署 0–25 秒，有新动静就返回）。返回 `actions`（回执里的按钮点按）、`acked` / `acked_by` / `acked_at`（认领）、ask 的 `answered` / `answer` / `changed_from`、`responded`（有过回应；不叫 seen：没回应不等于没看）—— 和回执查询给的一样多。不给已读：多设备已读位置在隐私说明里只用来同步自己的设备，推送 key、发送令牌常交给别人的服务。和回执查询共用 `receipt:{通道 id}` 每分钟 60 次。
  - `retract`：`id`，等于推 `{id, delete: "1"}`。
  - `resolve`：`id`，带 `title` / `body` 就推一版 `status=resolved`（`level` 默认 `passive`）原地替换；都不带只停重复提醒（`cancelRepeat`）、了结认领，手机上那条不动（群组成员手机上还显示原来的认领人，结果里说明），和 check 共用 `receipt:{通道 id}` 每分钟 60 次。
  - 用发送令牌连进来的：check、retract、resolve 的 id 落在这个令牌自己的地盘里（`tokenIdScope`），碰不到别人推的消息。
- 参数不对、推送失败、限流（含发送令牌的每分钟上限）、只收加密的通道、群组上的 ask → 结果里 `isError: true` 加中文原因（AI 看得到、能自己改）；工具名不对 → JSON-RPC `-32602`。key 不存在 404、通道停用或发送令牌停用 403、换掉的地址和删掉的令牌 410、查不存在的 key 太频繁 429，错误码是 HTTP 状态码的负数（MCP 要求自定义错误码放在 JSON-RPC 保留段之外）。
- 不做新一代协议的异步任务（tasks）：服务端无状态，ask 等不到就交回 id，由 AI 用 check 查。
- 建议给每个助手一个单独的[发送令牌](#发送令牌)：推出去的通知写着「来自：{令牌名}」，可以限定最高级别和每分钟条数，不想让它推了删掉那一个就行。
- 成功的结果：文字说明加 `structuredContent`（notify：`id` `sent_at` `delivered` `devices` `channel`，按需 `repeat` `suppressed` `warnings`；其余工具见上）。
- 经 MCP 发来的内容以明文经过服务端；`Origin` 头不拦（公网服务，凭据是 key，推送接口本身也对任何来源开放），CORS 放行 `mcp-protocol-version` `mcp-method` `mcp-name` `mcp-session-id` `last-event-id`。

### 命令包装器

`https://nfo.im/tools/pigeon.sh` 就是本仓库的 `tools/pigeon.sh`（逐字节一致，只要 `sh` 和 `curl`）：

```bash
mkdir -p ~/.local/bin ~/.config/pigeon            # 没有这个目录时 curl -o 会失败（macOS 默认没有，也不在 PATH 里）
curl -fsSL https://nfo.im/tools/pigeon.sh -o ~/.local/bin/pigeon
chmod +x ~/.local/bin/pigeon
echo '{key}' > ~/.config/pigeon/key && chmod 600 ~/.config/pigeon/key   # 或者环境变量 PIGEON_KEY；写发送令牌、整个推送地址也行
pigeon send "备份完成" "用了 3 分钟"             # 一个参数时它是正文；正文写 - 从标准输入读
pigeon run --id nightly -- ./backup.sh          # 跑完推「✅ 成功 / ❌ 失败 · 命令」，正文是退出码、用时、机器名、最后 5 行
```

- App 的「接入 → 开发与服务 → 命令行工具」里有填好推送地址的安装命令（key 文件里写的是整个推送地址，服务器地址跟着走）。
- `run` 照常输出（标准输出和标准错误并在一起），退出码就是命令的退出码；失败默认 `timeSensitive`，`--quiet` 让成功的静默送达；带 `--id` 时失败推 `status=firing`、成功推 `status=resolved`。其他选项 `--level` `--url` `--group` `--sound` `--repeat` `--status` `--title` `--encrypt`。
- 端到端加密：设了通道加密密钥（`PIGEON_E2E_KEY` 或 `~/.config/pigeon/e2e-key`），标题、正文、链接在本机加密（node，没有就用 python3 + `cryptography`）后只发密文；两样都没有就报错、不发明文。`--encrypt` 要求必须加密。明文 JSON 超过 1900 字节时先截短正文，保证密文放得进一条推送。
- 推送 key 经标准输入交给 curl（`curl --config -`），不出现在命令行参数里；发到根路径 `Authorization: Bearer`。`PIGEON_KEY` 是 43 位的（`pigeon-send.mjs` 的通道加密密钥）直接拒绝，不发给服务器；[发送令牌](#发送令牌)（`st_` 开头）照用。`PIGEON_SERVER` 换服务器地址。

### 心跳监控

定时任务（备份、cron 脚本）跑完来报个到，过了约定的时间没来就提醒你。在 App 的监控里新建「心跳」，拿到报到地址：

```bash
curl -fsS https://nfo.im/hb/{id}                     # 跑完报到（GET / POST / HEAD 都行）
curl -fsS https://nfo.im/hb/{id}/fail -d "磁盘满了"  # 出错时报告失败，立刻提醒；只收 POST，说明也可以放在 ?msg= 里
curl -fsS https://nfo.im/hb/{id}/start               # 开始跑了：下一次报到算出这次用了多久
curl -fsS https://nfo.im/hb/{id}/$?                  # 按退出码报：0 是正常报到，1–255 是失败，提醒里写「退出码 N」
```

一个脚本从头到尾这样接：

```bash
curl -fsS https://nfo.im/hb/{id}/start
./backup.sh
curl -fsS https://nfo.im/hb/{id}/$?
```

第一次报到之前不会提醒；失联只提醒一次，任务回来报到时推「恢复」。心跳删掉（或者它推给的通道、所在的账号删掉）之后地址随之作废，报到回 404；通道被停用期间回 403。
报告失败只收 POST（`curl -X POST` 或 `-d`），GET 回 405：地址贴进聊天时，链接预览不会替你报失败。退出码的地址 GET 也收（`curl …/$?` 默认就是 GET）；链接预览和浏览器预取来的请求一律回 200，不算报到。

调过 `/start` 的，下一次报到（正常、失败、退出码都算）的回应里带 `duration_ms`，失败和恢复的提醒里写「这次用时 3 分 20 秒」，App 的监控详情里能看到每次的用时。开始了却一直没报到的，「没有按时上报」里会多一句「这一轮已经跑了 40 分钟，还没结束」：一眼分得清是任务根本没跑起来，还是跑起来卡住了。`/start` 本身不算报到：不改状态、不影响失联的判定；离上次记下的开始不到 4 分钟的不记（比约定还勤的任务只记一部分用时）。退出码只认 0–255，别的数字回 404。

**暂停和维护窗口**：监控可以暂停（到某个时刻，或者一直暂停到手动恢复），也可以设每周的维护窗口（比如每周日 03:00–04:00，按你选的时区）。暂停期间网址不抓、心跳不判失联；维护窗口里照常检查、照常记录，只是不推告警。这两段时间里压下的告警不会丢：结束时还没恢复，补推一条并写明「维护窗口内掉线，到现在还没恢复」；期间已经好了就什么都不推。之前推过「掉线了」的事在这期间恢复，照样推「恢复了」，只是静默送达。心跳暂停结束（或手动恢复）后重新计时，给一整个「间隔 + 宽限」。

**服务端写的话按 App 的语言显示**：监控和心跳的告警、暂停检查、限流和旧地址的提醒、认领和点按钮的广播、新成员加入、通知体检和告警演练，这些服务端自己写的标题和正文都带本地化的键（`aps.alert` 的 `title-loc-key` / `loc-key` 和参数；键就是中文原文，见 `src/servertext.ts`）。App 按自己选的界面语言（简体中文、繁体中文、英文、日文、韩文、意大利文、土耳其文）查表、填参数，群里说不同语言的成员各看各的。参数只放名字、网址、数字、状态码、任务自己附的说明这类各种语言都一样的东西，要翻译的字都写在键里（「暂停期间」「维护窗口内」各有一套键），入口写成接口的路径（`/{key}`、`/push`）。时长（「1 小时 30 分钟」）在参数里照旧按中文写，另在 payload 顶层的 `loc_dur` 里给秒数（和 `loc-args` 一样长，不是时长的位置是 `null`），新版 App 按所选语言重写这几个参数。旧版 App 的字符串表里没有的键，iOS 显示键本身填上参数，就是原来那句中文。`body` 字段照旧是中文全文。服务端会推的键全列在 `test/fixtures/server-loc-keys.json`，App 的字符串表里每个都要有各语言的翻译（这些键不是从 Swift 代码里抽出来的，加了新键要手动补；`npm run test:push` 逐个核对，缺一种语言就算失败）；运营者自己收的（审核通道的举报、巡检出错）只写中文。几处例外：正文太长要截短时，先拿掉正文的键（网址很长的掉线告警，网址在正文和参数里各有一遍），这条就照中文原文显示；实时活动（锁屏、灵动岛上的那块）的标题取的是推送的 `title`，还不带键，照中文显示；没起名字的群成员，提醒里写「成员·后四位」，「成员」写进键里（`成员·%@ 加入了群组` 这样一套），跟着翻译。

网站监控从 Cloudflare 的境外节点发起，每次最多等 5 秒；连续两次失败才推「掉线了」。关键词只在 2xx 的文本页面里找，错误页、验证页判断不了就保持上次的状态。连续多次等不到回应的，改成每天试一次，并告诉你一声。

### 监控管理接口

App 用的接口，凭账号的 `Authorization: Bearer {secret}`，只有监控的创建者能调，别人的一律 404。

| 接口 | 说明 |
|---|---|
| `GET /account/{id}/watches` | 我建的全部监控 |
| `POST /account/{id}/watches` | 新建：`kind`（`up` / `keyword` / `heartbeat`）、`channelId`、`url`、`keyword`、`present`、`intervalMinutes`、`graceMinutes`、`name`、`level`、`repeat`、`maintenance`（写法见下） |
| `PATCH /account/{id}/watches/{wid}` | 编辑，见下 |
| `POST /account/{id}/watches/{wid}/check` | 立即检测（网址监控） |
| `GET /account/{id}/watches/{wid}/history?tz=Asia/Shanghai` | 历史与可用率 |
| `DELETE /account/{id}/watches/{wid}` | 删除；它排着的重复提醒一并停掉 |

**编辑**：body 里只放要改的字段，字段名同新建（也认列表里的下划线写法 `interval_minutes` `grace_minutes` `channel_id`），校验和新建完全一样，写错回 400 并说明原因。心跳改了什么报到地址都不变。

- `name` `url` `keyword` `present` `intervalMinutes` `graceMinutes` `channelId`：同新建。换通道时新通道也得是自己建的、没被停用、不是只收加密的。名字当初没起（用的是网址的域名）的，换网址时名字跟着换；心跳的宽限当初是缺省值的，改间隔时按新间隔重算
- `kind`：掉线（`up`）和关键词（`keyword`）可以互换；网址监控和心跳不能互相改
- `level` `repeat`：给 `null` / `0` 去掉
- `paused_until`：毫秒时刻 = 暂停到那时（最长一年），`0` = 一直暂停，`null` = 恢复
- `maintenance`：`{"days": [7], "start": "03:00", "end": "04:00", "tz": "Asia/Shanghai"}`，`null` 去掉。`days` 是窗口开始的那几天（1 = 周一 … 7 = 周日），`end` 不晚于 `start` 时跨到第二天，两者相同是整整 24 小时

换网址后下一轮就查新网址；换了盯法（类型、关键词、出现还是消失）按新建处理，第一次检查不提醒。暂停、换通道、换盯法时，原来那件事排着的重复提醒一并停掉。

**立即检测**：现在就抓一次，回 `{"result": {"status", "ok", "detail", "response_ms", "checked_at"}, "alerted", "watch"}`。结果和定时检查走同一条路：真的掉线了照样推告警，而且同一次掉线只推一次 —— 手动查出来推过的，定时检查不会再推。每个监控每分钟最多一次（刚被定时检查过也算），超了回 429 和 `Retry-After`。心跳没有网址可查，回 400。

**历史**：`changes` 最近 20 次状态变化（`at` `status` `detail`，暂停或维护期间发生的带 `quiet`）；`checks` 最近 24 小时的每次检查（`at` `ok` `ms`，心跳是每次报到，`ms` 是运行用时）；`daily` 最近 30 天按 `tz` 的日期汇总（`date` `up_seconds` `down_seconds` `uptime`，没数据的日子不列）；`uptime_24h` `uptime_7d` `uptime_30d`。`tz` 不给就用维护窗口的时区，再没有按 UTC。

可用率按时长算：每次检查时，上一次以来的那段时间算在上一次的结论名下；暂停期间、维护窗口里的异常不计入；往下取两位，有过异常就不会显示成 100。还没有数据时是 `null`。改版之前建的监控从第一次检查起开始记。

**监控视图**（列表、新建、编辑、立即检测都回）在原有字段之外多几项：`ref`、`paused_until`（暂停着才有）、`maintenance` 和 `in_maintenance`、`uptime_24h` `uptime_7d` `uptime_30d`、`last_response_ms`（网址监控）或 `last_duration_ms`（心跳）、`running_since`（心跳调过 `/start` 还没报到）。

**告警里的 `watch_id`**：监控和心跳的告警 payload 都带 `watch_id`，值等于这个监控视图里的 `ref`，App 凭它打开监控详情。网址监控的 `ref` 就是监控 id；心跳的 id 就是报到地址里的凭据，群成员不该拿到，所以 `ref` 是由 id 单向推出来的一串（和心跳告警的消息 id 相同）。`watch_id` 不是推送参数，发送方给不了。

### 网页发送

不写代码的人也能发：把 `https://nfo.im/send#{key}` 发给他，在浏览器里填好就能推。key 在 `#` 之后，浏览器不会把它发给服务器。

更好的办法是给他一个[发送令牌](#发送令牌)的网页链接 `https://nfo.im/s/{令牌}`：页面先写明「发给：{通道名}」，只能填标题、内容和级别；令牌可以单独停用、限定最高级别，用不着把通道的地址交出去。令牌停用、删掉之后，这一页直接说「已停用」「已失效」。

链接 `#` 之后再带上通道加密密钥（`/send#{key}&k={通道加密密钥}`、`/s/{令牌}#k={通道加密密钥}`），标题和内容就在浏览器里用 WebCrypto 的 AES-256-GCM 加密好再发，格式和 `pigeon-send.mjs` 一样，密钥服务器看不到。不带密钥时网页发出的是明文。通道设了「只接受加密消息」时，令牌网页的链接里没带密钥就只说明怎么办、不给能发明文的表单。两个页面都按浏览器的语言显示中文或英文（`?lang=en` / `?lang=zh` 优先）。

### 连接 Pigeon

第三方工具要推送地址时，给用户一条 `pigeon://connect?name=…&state=…&callback=…`（或者 `https://nfo.im/connect?…`，AASA 里有这个路径，装了 App 直接进 App）。用户在 App 里同意后，App 新建一枚以工具命名的发送令牌，打开 `callback?push_url=…&server=…&key=…&state=…`；拒绝时 `callback?error=denied&state=…`。`callback` 只认 https 和别的 App 的 scheme，群组不能当目标，交出去的只有发送令牌。规矩都在 App 里核对；服务端只有 `GET /connect` 这一页给没装 App 的人看：工具名转义后显示，查询串原样转给 `pigeon://connect`，`callback`、`icon` 不渲染成链接或图片，不缓存、不设 Cookie、不记审计。详见文档站 `/docs#connect`。

## 发送令牌

一个通道除了自己的推送地址，还可以发出最多 10 个**发送令牌**：给 NAS 一个、给 Grafana 一个、给家里人的网页链接一个。每个令牌有名字，推出去的通知上写着「来自：NAS」（payload 带 `from`，重复提醒的补发也带）；可以单独停用、限定最高级别和每分钟条数，哪个来源最吵也看得出来。令牌只能推送，看不到通道收到的其他消息，也改不了任何设置。

令牌长这样：`st_` 加 43 个字符（和 22 个字符的推送 key 一眼分得开）。凡是能写 key 的地方都能用它 —— 路径、`Authorization: Bearer`、`/push`、`/hook/{令牌}/…`（Alertmanager 的每一条都按令牌的限制收）、群机器人的兼容地址、`/mcp/{令牌}`、回执查询：

```bash
curl https://nfo.im/st_xxxx/备份完成
curl https://nfo.im/ -H "Authorization: Bearer st_xxxx" -d "磁盘满了"
curl https://nfo.im/hook/st_xxxx/grafana -H 'content-type: application/json' -d @alert.json
node pigeon-send.mjs https://nfo.im/st_xxxx --key {通道加密密钥} --body "剩余 3%"   # 加密工具也认令牌
```

令牌推的消息，id 前面自动加上这个令牌的前缀（`~` + 8 个字符 + `~`，响应里的 `id` 就是加过的；加上之后超过 64 字节的换成摘要）。同一个令牌之后带原来的 id 或响应里的 id 都行 —— 替换、撤回、`status=resolved`、查回执；别的来源用了同一个 id 也互不影响：令牌碰不着群主和别的令牌推的消息，也查不到它们的回执。用推送 key 查令牌推的消息，要用加过前缀的 id。Alertmanager 一组里单独推出去的每一条都占令牌的每分钟条数。

令牌推的消息可以带[通知按钮](#通知按钮)里的打开链接、复制和不带地址的按钮；要服务端代发请求的按钮（`http`、带地址的 `reply`）不行，回 400 —— 代发的请求带着通道回调密钥的签名，去哪、带什么只能由通道的创建者定：用推送 key 推，或者请创建者设成通道默认按钮。`callback` 照常能带。

管理接口只有通道的创建者能调（成员 403），请求头都是 `Authorization: Bearer {账号凭据}`：

| 接口 | 说明 |
|---|---|
| `GET /account/{id}/channels/{cid}/tokens` | 全部令牌：`{"tokens": [令牌…], "limit": 10}`，不含令牌明文 |
| `POST /account/{id}/channels/{cid}/tokens` | 新建。请求体 `{"name", "max_level"?, "per_minute"?}`；响应 `{"token": 令牌, "value": "st_…", "push_url", "page_url"}`。**令牌明文只有这一次**：服务端只存它的 SHA-256，丢了就删掉重建 |
| `PATCH /account/{id}/channels/{cid}/tokens/{tid}` | 改名、改限制、停用或恢复：`name`、`max_level`、`per_minute`（给 `null` 去掉限制）、`disabled`（true / false）。响应 `{"token": 令牌}` |
| `DELETE /account/{id}/channels/{cid}/tokens/{tid}` | 删除：`{"deleted": tid}`。之后 30 天里还用它推的，收到 410 |

一个「令牌」是 `{"id", "name", "hint", "max_level"?, "per_minute"?, "disabled", "created_at", "count", "last_used_at"?}`：`hint` 是令牌的末四位，`count` 和 `last_used_at` 是用了几次、最近一次的时刻（毫秒，最多晚一分钟）。

- `name`：必填，20 字以内，同一个通道里不重名 —— 通知上靠它分出是谁发的
- `max_level`：`passive` / `active` / `timeSensitive`。高于它的按它送，响应的 `warnings` 里写明；设在 `active` 及以下的，也不能要求重复提醒（`repeat` 被去掉）。不设、或给 `null`、`critical` 就是不限
- `per_minute`：1–60。超了回 429，不占通道每分钟 60 条的额度 —— 一个吵闹的来源先被拦下，别的照常推得进来
- 一个通道最多 10 个；通道删掉时，它的令牌一并删掉
- 网页 `GET /s/{令牌}`：200 可以发；403 令牌停用了、通道被停用了、或者通道只收加密消息；410 令牌删掉了；404 没有这个令牌；429 同一网络查不存在的地址太频繁。页面不缓存，打开它不算「用过」

**换了推送地址之后**（App 里「更换推送地址」，即 `POST /account/{id}/channels/{cid}/key`）旧地址立即失效，30 天内再用它推的收到 410「地址已停用：请到 App 里复制新地址」，而不是「key 不存在」；通道的创建者一天最多收到一条静默提醒「旧地址还有人在用」，写明请求从哪个入口、用什么程序发来（比如 `/{key} · curl/8.4.0`、`/hook/{key}/grafana · Grafana/10.2.0`；入口写接口的路径，不写中文说法：它是提醒正文的参数，原样进每种语言的译文），方便找出还没换地址的脚本。删掉的发送令牌同样处理。

**换错了可以撤销**：这 30 天里，换地址的那台手机在通道设置里点「撤销更换，恢复旧地址」；别的设备粘贴旧地址也能恢复（`POST /account/{id}/channels/{cid}/key-restore`，请求体 `{"key": "旧地址或 key"}`，仅创建者，每个账号每小时最多 10 次）。只认这个通道自己 30 天内换下来的地址；通道升级成群组之后，升级之前换下的一律不能恢复（升级时封死，另按通道上记的升级时刻兜底；这项上线之前留下、没记缘由的旧记录，通道现在是群组就不认）。恢复后刚才在用的地址同样停用、回 410，存储有缓存，一分钟内各处生效。`GET …/key-status` 列出 30 天内换下来的地址：到哪天为止回「地址已停用」、最近一次提醒、能不能恢复。这两个接口刻意不放在 `…/key` 下面，`…/key` 后面多一段一律 404：还没更新的服务端对新路径回 404，App 据此不显示撤销和恢复，不会被当成再换一次地址。

**旧地址再用 7 天**（可选，默认不选）：个人通道换地址时请求体带 `{"grace_days": 7}`（1–7，多给按 7），旧地址到期之前照常能推，用它推的回应 `warnings` 里多一句提示（路径式、`/push`、`/hook`、群机器人格式、MCP；Alertmanager 的一组告警不加），创建者每天最多收到一条「旧地址还在用，X 天后停用」（提醒时刻记在旧地址墓碑的 `graceNoticedAt` 上，和停用后的提醒 `noticedAt` 分开记：到期停用后第一条被拒的推送照样马上提醒）。提醒的标题、正文带本地化的键（`loc`），App 按自己选的界面语言显示（简体中文、繁体中文、英文、日文、韩文、意大利文、土耳其文）。在用的地址被另一台设备同时换掉时，墓碑和宽限立在加锁后真正换下的那个上（`db.ts rotateChannelKey`）。通道上记着旧地址和停用时刻（`Channel.keyGrace`），旧指针带着过期时间留到那时；推送时只认通道上记着的那一个（`db.ts resolveChannel`），群组一概不认。到期自动停用，之后和别的换下来的地址一样，30 天从停用那天算。`"leaked": true` 一律立即停用；群组不给；同一时刻只有一个旧地址在宽限里 —— 再换一次、恢复别的旧地址、升级为群组、`DELETE /account/{id}/channels/{cid}/key-grace`（「现在停用旧地址」）都让它当场停用，删指针、墓碑改成从那一刻算。换地址的回应带 `grace_until`，要了没留的带 `grace_refused`（`leaked` / `group`）；`GET …/key-status` 带 `grace_days`（App 凭它决定给不给这个选项），宽限里的那一项带 `grace_until`。老 App 换地址什么都不带，照旧立即停用。

## 端到端加密

标题、正文、链接、标签在发送端就加密好，服务端和 Apple 只经手密文，由你设备上的 App 解密。

```bash
curl -sO https://nfo.im/tools/pigeon-send.mjs          # 就是本仓库的 tools/pigeon-send.mjs，逐字节一致
node pigeon-send.mjs https://nfo.im/{key} --key {通道加密密钥} --title "磁盘满了" --body "剩余 3%"
node pigeon-send.mjs https://nfo.im/{key} --key {通道加密密钥} --id db-01 --repeat 5 --title "主库连不上" --body "db-01 无响应"
node pigeon-send.mjs https://nfo.im/{key} --delete --id db-01    # 撤回：只发 id，用不着密钥
```

密钥也可以放在环境变量 `PIGEON_KEY` 里。拼错或不认识的参数直接报错（退出码 2），不会悄悄丢掉。`--markdown` `--copy` `--autoCopy` `--image` `--icon` `--soundUrl` `--badge` 和标题正文一起加密（新版 App 才会从密文里取后几项）；`--call` `--ttl` `--action` 和级别一样明文带上。没有 Node 的机器用命令包装器（设 `PIGEON_E2E_KEY`），不写代码的人用带密钥的网页发送链接。

通道加密密钥在 App 的「通道设置 → 端到端加密」里。通道可以设成「只接受加密消息」：没带密文的推送，和在密文之外还带着明文标题、副标题、正文、Markdown、链接、标签、复制内容、链接铃声的推送，服务端一律回 400（创建者在 App 里设的通道默认值不算）；明文的图片、图标地址照收，`warnings` 里提醒。

格式（写别的语言的发送端时照这个来）：

- 算法：AES-256-GCM，12 字节随机 nonce，16 字节认证标签
- `ciphertext` = base64(密文 ‖ 标签)，`iv` = base64(nonce)
- 明文是 UTF-8 的 JSON 对象，键都可选：`title` `subtitle` `body` `markdown` `url` `tags` `copy` `autoCopy` `image` `images`（字符串数组）`icon` `sound_url` `group` `sound` `badge`。旧版 App 只认 `title` `subtitle` `body` `url` `tags`（别的键忽略），只给 `markdown` 时也放一份 `body`
- `level` `id` `status` `group` `sound` `call` `repeat` `isArchive` `ttl` `action` `delete` `live` 放在密文外 —— 服务端投递时要用
- 自检向量：密钥 `AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8`、nonce `oKGio6Slpqeoqaqr`、明文 `{"title":"磁盘满了","body":"剩余 3%","tags":"warning"}` → `ciphertext` `nToIRDGnZ51YR2Bwhp1bRpYX+PQoMWBAvmxJ4gaJTyM3/+4bErtzDnq+KOp9G+SKZSFkPwOidBcvOSkjWGWxUVsob+zLHnLJsROK3A==`。Python、Go、PHP 的写法见[文档](https://nfo.im/docs#e2e)
- 通道密钥 = HKDF-SHA256(账号主密钥, salt `pigeon-e2e-v1`, info `channel:{通道 id}`)，32 字节。主密钥在设备上生成、从不上传；群成员从邀请链接 `#` 后面那段拿到群密钥，浏览器从不把这一段发给服务器
- 换密钥（密钥泄露之后，App 里「更换加密密钥」）：通道记一个版本号 `e2eVersion`（没有 = 1），版本 n ≥ 2 的 info 是 `channel:{通道 id}:v{n}`，版本 1 和上面一模一样。服务端只存这个数字；群组另存群主交来的包裹 `e2eSteps`（新密钥用上一把包好，服务端解不开，最多 10 步），只在通道视图里给在册成员，现有邀请一并作废。App 把换下来的旧密钥再留 7 天，期间旧密钥发来的消息照样解开、标上「旧密钥」

边界：通道名、推送时间、级别这类投递要用的字段不加密，明文给出的图标、图片网址照样以明文经过服务端；第三方 webhook 不会替你加密，发往适配器的内容以明文经过服务端（处理完即释放，通道设了重复提醒时暂存到提醒结束）。完整的说明见[隐私政策](https://nfo.im/privacy)。

### 自建加密中继

发送端改不了（第三方 webhook、群机器人格式、只会填一个地址的工具）又想端到端加密：在自己的机器上跑 `relay/`。发送端推到中继，中继用服务端同一份解析代码认出内容、在本机加密（分组名也只在密文里）、把 `id` 换成摘要，再用发送令牌交给官方服务；连不上时离线排队（只存密文，同一 `id` 只留最新状态），恢复后带着 `occurredAt` 补发，排久了的除还在触发的告警外不再按原样响，超了上限把最早的普通消息并成一条「中继补发了 N 条」。打包好的单文件由 `https://nfo.im/tools/pigeon-relay.mjs` 下发，校验和在 `https://nfo.im/tools/pigeon-relay.mjs.sha256`（`npm run embed` 生成，可复现）。代码和安全说明见 [`relay/README.md`](relay/README.md)，用法见[文档](https://nfo.im/docs#relay)。

## 群组

一个通道可以邀请别人一起接收。只有创建者能看到推送地址、改设置、管成员 —— 成员调管理接口一律 403，接口和推送里都拿不到地址。邀请码 8 位、7 天有效，加入前必须确认。群组通知带「我来处理」按钮：第一个认领的人会广播给所有人，各人的原通知被原地替换成「某某 正在处理」。认领管到这件事结束：同一个 `id` 推来 `status=resolved` 或被撤回之后，下次再触发要重新有人接手；同一次触发的重发（没写 `status` 或仍是 `firing`）不会把认领清掉。

**群组只接收**：群里的消息都来自推送地址和[发送令牌](#发送令牌)，谁都不能在 App 里往群里发消息。旧版 App 还留着的「允许成员发消息」（`PATCH` 带 `"member_send": true`）和 `POST /account/{id}/channels/{cid}/messages` 已停用，一律回 403，`data.reason` 为 `group_messages_retired`。

**接收者自己说了算**：群主定的是「这条消息长什么样」，每个接收者还可以按自己的意思调，存在账号的偏好里（`PATCH /account/{id}` 的 `prefs_patch`，逐条合并）：

- `critical`：`{通道 id: true}` 允许这个群的 `critical` 突破自己的免打扰。**没有条目就是不允许**：群主或拿到地址的人写 `critical`，到你这里按时效性送，免打扰、通道的免打扰时段照样管它。自己建的通道不看这一项，照旧能突破
- `minLevel`：`{通道 id: "passive" | "active" | "timeSensitive" | "critical"}` 最低提醒级别，低于它的一律静默送达（照样进通知中心和历史）。比如设成 `timeSensitive`，这个通道只有要紧的才响；设成 `critical` 就只有紧急的响 —— 和免打扰不同，没授权的紧急照样按时效性响
- `groups`：`{"通道 id:分组名的摘要": {"mute": 截止毫秒（0 = 一直）, "quiet": true, "sound": "x.caf"}}` 分组设置，按推送的 `group` 给一类消息免打扰到某个时刻、或者一直只静默送达。服务端投递时就照办（这个人所有的设备、离线补收的都是静默的），和通道免打扰一个规矩，没授权的紧急也压下。只因为分组设置静默的那一份另带 `ring`（原本那一版的 `level`、`aps.sound`、`call`，见 `src/push.ts` 的 `groupQuietPayload`）：新版 App 历史里记原本的级别；刚在这台手机上点了「恢复提醒」、改动还没同步上或者刚同步上不到三分钟（KV 缓存）的，这台手机照原样响，别的情况照静默。账号快照里的 `receiver_rules: true` 告诉 App 这台服务端存这几项。摘要 = SHA-256(通道 id + U+001F + 去掉首尾空白的分组名) 的前 16 字节，32 个小写十六进制（`src/receivers.ts` 的 `groupSettingKey`，和 App 共用样例 `test/fixtures/group-keys.json`），分组名不存。一条整条替换、`null` 删掉；最多 200 条，过期的免打扰不算；`sound` 和逐通道的铃声一样校验，服务端不看。同一份格式里还有 `levelSounds`（`{"timeSensitive" | "critical": "x.caf"}`，按级别的铃声）和 `channelSoundsFirst`（只存 `true`），服务端只存着给各台设备同步。老版 App 整份提交偏好时不带这三项，原样保留

## 通知按钮

`actions` 让通知上带按钮，最多 3 个。长按通知（或在通知里展开）就能直接处理，不用先打开 App。

```bash
# 简写：名字=目标，分号或换行隔开。名字前加 ! 是危险操作（红色、点之前要解锁手机）
curl https://nfo.im/{key} -d id=deploy-42 --data-urlencode "title=生产要发版" \
     --data-urlencode "actions=查看=https://ci.example.com/run/42; !回滚=POST https://ci.example.com/rollback/42"
# JSON 写法，字段更全
curl https://nfo.im/{key} -H 'content-type: application/json' \
     -d '{"title":"验证码 482910","body":"有人在登录","actions":[{"type":"copy","label":"复制","value":"482910"},{"type":"reply","label":"回一句","url":"https://bot.example.com/reply"}]}'
```

每个按钮的字段：

| 字段 | 说明 |
|---|---|
| `type` | `open` 打开链接 · `http` 由服务端代发请求 · `copy` 复制内容 · `reply` 弹出输入框回一句话。不写时按其它字段猜：有 `url` 无方法是 `open`，有方法/请求头/请求体是 `http` |
| `label` | 按钮名，最多 20 字（必填） |
| `url` | `open`/`http` 的目标地址；只收 https 的公网域名（不收 IP、内网域名、带账号密码的地址）。`open` 另外也收别的 App 的地址（`shortcuts://`、`tel:`、App 的深链；`javascript:` `data:` `file:` `ftp:` 不收），新版 App 在加入的群里先问一句。`reply` 给了 `url` 就把回复也发过去 |
| `method` | `http` 的方法：`GET` `POST`（默认）`PUT` `PATCH` `DELETE` |
| `headers` | `http` 自带的请求头（英文、最多 8 个；`Host`、`X-Pigeon-*` 这类由服务端定的不能改）。按钮连同请求头会发到每个接收者手机上：`Authorization`、`Cookie`、`Proxy-*` 这类凭据不收，别的头里也别放密钥 —— 接收方靠签名确认请求来自 Pigeon |
| `body` | `http` 的请求体原文；不给时 `POST`/`PUT`/`PATCH` 发一份说明「谁点了什么」的 JSON |
| `value` | `copy` 要复制的内容（也可写成 `text`） |
| `destructive` | `true` 按钮显示成红色 |
| `auth` | `true` 点之前要解锁手机 |

`open`、`copy` 在手机上就地完成。`http`、`reply` 交给服务端代发：推送 payload 里带着按钮定义和一份服务端签的 `act_sig`，点按时 App 把它们原样交回 `POST /account/{id}/channels/{cid}/actions`（请求体 `{message_id, index, actions, act_sig, reply_text}`，回 `{status, ok, error}`：对方回的状态码、成没成、没成的原因），服务端核对签名（确认这组按钮真是从这个通道推出去、一个字没改过），再替你去请求。所以按钮的定义会算进 4KB 的额度（最多约 1.5KB），也不能带进只收加密的通道（按钮的名字和地址没法加密）：推送带了、设成通道默认值都回 400，打开「只收加密」之前设下的默认按钮也不再随推送下发。

服务端代发的请求原样带上按钮给的方法、请求头、请求体，再加上通道回调密钥的签名头，接收方据此确认请求确实出自 Pigeon：

```
X-Pigeon-Timestamp: <秒级时间戳>
X-Pigeon-Signature: sha256=<hex(HMAC-SHA256(通道回调密钥, 时间戳 + "\n" + 方法 + "\n" + 完整地址 + "\n" + 事件 + "\n" + 请求体))>
X-Pigeon-Event: action          （回话的按钮是 reply）
User-Agent: Pigeon-Callback/1
```

签名绑着这一次请求的方法、完整地址和事件名：完整地址就是 Pigeon 请求的那个地址 —— `https://` + 主机名 + 路径和查询（主机名小写、默认端口不写、`#` 之后的不算），也就是你这个接收地址本身。别处收到的签名挪到你这里、或者改了 `X-Pigeon-Event`，都核对不过。

按钮没给 `body` 时，`POST`/`PUT`/`PATCH` 发一份说明谁点了什么的 JSON，和下文的回调事件同一个形状，多一个按钮序号 `index`；`GET`/`DELETE` 不带请求体，签名里请求体那一段是空的：

```json
{"event":"action","channel_id":"…","id":"deploy-42","by":"李四","at":1700000000000,"action":"回滚","index":1}
```

代发只走 https、只请求公网域名（Pigeon 自己的地址也不行），最多等 5 秒，重定向只跟同主机、同端口的 https，最多 3 跳 —— 这个代发口子不会被拿去探内网或把带签名的请求引到别处。点按钮的人拿到的结果就是对方回的状态码（「回滚 · 200」）；5 秒没回、跳去了别的主机，写明原因。群里有人点了按钮，会像认领那样原地广播一条「李四 点了「回滚」· 200」（回话的原文不广播，只进回执和回调）。

在 App 里：点完按钮，那条通知原地换成结果（「回滚 · 200」，没成就写原因，按钮还在、再点就是重试）；
带按钮的消息在历史的卡片和详情里也能点，详情里列出谁点过（群主看自己的群时取的是回执，别人回的原文也在）。通知上「复制」「我来处理」排最前，发送方的按钮跟在后面、一个不丢。
另外，普通和群组的通知默认带「30 分钟后再提醒」「本通道免打扰 1 小时」两个按钮（带了 `group` 的还有「本分组免打扰 1 小时」；验证码、个人通道的重复提醒不带），
只在还有空位时补上；接收的人可以在「设置 → 通知与铃声」里关掉。没有自定义按钮的通知另有「复制全文」，不受这个开关影响。

## 回执与回调

想让脚本知道「谁、几点处理了」，有两条路：

- **回调**（即时）：推送时带 `callback=https://…`（或者给通道设个默认的），下面这几件事一发生，服务端就 POST 一条带上面同一套签名头的 JSON 事件，`X-Pigeon-Event` 头就是事件名：

  | 事件 | 什么时候 | 额外的字段 |
  |---|---|---|
  | `ack` | 第一个人认领（点了「我来处理 / 知道了」） | `by` |
  | `action` | 有人点了 `http` 按钮 | `by` `action`（按钮名） |
  | `reply` | 有人点了 `reply` 按钮、写了一句 | `by` `action` `reply`（写的原文） |
  | `expired` | 重复提醒（`repeat`）的最后一次也响过了，还是没人认领。之后仍可能有人认领，那时照样再来一条 `ack` | `reminders`（连原消息一共响了几次） |

  ```json
  {"event":"reply","channel_id":"…","id":"deploy-42","by":"李四","at":1700000000000,"action":"回一句","reply":"稍等，我在看"}
  ```

  回调只发元数据、不带推送正文，地址本身也不进推送内容。尽力而为：最多等 5 秒、失败不重试 —— 靠下面的回执兜底。

- **回执**（查询 / 长轮询）：`GET https://nfo.im/{key}/receipt/{消息 id}?wait=0..60&since=毫秒`，用推送的 key 或[发送令牌](#发送令牌)鉴权（能推的人才查得到，令牌只查得到自己推的消息；删掉的令牌、换掉的地址回 410）：

  ```bash
  curl "https://nfo.im/{key}/receipt/deploy-42?wait=60"
  ```

  返回 `{acked_by, acked_at, actions:[{by, at, label, type, status, ok, reply}]}`：谁认领的、几点（毫秒），点过哪些按钮、代发请求的状态码和成没成、回的原文。
  `wait` 大于 0 时长轮询：有人认领或点按钮就立刻返回，到点还没有就返回当前状态。拿到一次结果之后想接着等下一件事，把其中最晚的 `at` 作为 `since` 带上，否则有过动作的回执每次都立刻返回。
  回执存在各地机房的缓存里：别处刚发生的事，可能要约一分钟才查得到，所以长轮询头几秒每两三秒看一次、之后每 10 秒看一次 —— 要即时就用回调。每个通道每分钟最多查 60 次，回执保留 7 天。

签名的核对方法（以 Python 为例；请求体要用收到的原始字节，别先解析再序列化；地址用你对外公开的这个接收地址，和按钮、回调里写的一致 —— 放在反向代理后面时别拿内网看到的地址）：

```python
import hashlib, hmac, time
def from_pigeon(secret: str, headers, method: str, url: str, raw_body: bytes) -> bool:
    ts = headers["X-Pigeon-Timestamp"]
    signed = f"{ts}\n{method}\n{url}\n{headers['X-Pigeon-Event']}\n".encode() + raw_body
    expected = "sha256=" + hmac.new(secret.encode(), signed, hashlib.sha256).hexdigest()
    # 时间戳也要看：5 分钟以外的当重放丢掉
    return hmac.compare_digest(expected, headers["X-Pigeon-Signature"]) and abs(time.time() - int(ts)) < 300

# Flask：from_pigeon(secret, request.headers, request.method, "https://hooks.example.com" + request.full_path.rstrip("?"), request.get_data())
```

**通道回调密钥**用来签名上面这些出站请求，只有创建者看得到、能重置（App 里在通道设置的「通知按钮与回调」，显示、复制、重置之前先验本人）：

```bash
curl -H "Authorization: Bearer {secret}" https://nfo.im/account/{id}/channels/{cid}/callback-secret        # 查看（没有就生成一把）
curl -X POST -H "Authorization: Bearer {secret}" https://nfo.im/account/{id}/channels/{cid}/callback-secret  # 重置：旧的立即失效
```

**通道默认的回调地址**：同一个地方还能设「默认回调地址」，之后这个通道的每条推送都按它回调，推送自己带的 `callback` 优先。它存在通道的默认参数里（`defaults.callback`，最多 200 字）；默认的 `callback`、`actions` 保存时就校验，写错了回 400，不会等到推送时才悄悄丢掉。

## 通知体检与告警演练

App 设置里的「通知体检」调的是 `POST /account/{id}/selftest`（带账号凭据 `Authorization: Bearer {secret}`，每个账号每分钟最多 20 次）。
「设置全开却收不到」的原因多半出在服务端和 Apple 之间看不见的那一段：本机不在账号里、登记的推送环境和 App 对不上、令牌早已失效、Apple 拒收……
这里把服务端这一侧能查的都查一遍，每台设备给一个 APNs 的原始答复。请求体（JSON，都可选）：

| 字段 | 说明 |
|---|---|
| `token_prefix` | 本机推送令牌的前 12 位（或完整令牌）。给了就只给本机推测试通知，同账号的其它设备只发后台探测、不打扰人，并回 `this_device`：本机在不在账号里（`registered`）、登记的推送环境 |
| `environment` | 本机 App 实际用的推送环境 `sandbox` / `production`，和登记的比对，回 `this_device.environment_matches` |
| `drill` | `true` = 告警演练，见下 |
| `channel_id` | 演练用哪个通道。不给就挑第一个只有自己、不要求加密的通道 |
| `drill_resolve` | 演练的 `id`：推一条「已恢复」收尾 |

**往返测速**（默认）：测试通知是静默的、不进历史，10 分钟内没送到就作废。payload 里带 `selftest`（这一次的随机标识）和 `sent_at`，App 的通知扩展收到后记下送达时刻，和发请求的时刻一比，就是「服务器 → 本机」花了多久。响应：

- `nonce`、`sent_at`、`expires_at`（毫秒）
- `devices`：每台设备 `{token_prefix, name, environment, kind, status, reason?, this_device?}`。`kind` 为 `alert`（推了测试通知）或 `probe`（只探测）；`status` 是 APNs 的 HTTP 状态码，200 是收下了，失败时 `reason` 是 APNs 的原始原因
- `delivered`：APNs 收下的测试通知条数
- `silenced`：此刻被压成静默的通道 `{channel_id, name, muted_until?, quiet_hours?, min_level?}` —— 自己开了免打扰的（`muted_until` 毫秒，`0` 是一直），正在通道免打扰时段里的（带上时段），自己把最低提醒级别设到了 `timeSensitive` 或 `critical`、普通消息不响的（带上 `min_level`，见[群组](#群组)里的接收方设置）。这些通道的消息照常送达，只是不响、不亮屏
- `problems`：查出来的毛病 `{code, message, token_prefix?}`，`message` 可以直接给人看。`code` 有 `not_registered`（本机不在账号里）、`environment_mismatch`、`device_invalid`（令牌已失效）、`push_failed`、`no_devices`，演练还有 `repeat_skipped`、`quiet_hours`、`muted`、`min_level`（最低提醒级别设成了只提醒紧急的，时效性的演练静默送达）

**告警演练**（`drill: true`）走真告警的全套路子：在一个只有自己的通道上推一条时效性的测试告警，带「知道了，别再提醒」按钮；约一分钟后的那一轮重复提醒巡检补发一次（时刻在 `drill.remind_at`），之后不再补；点「知道了」走平常的认领接口；最后 `{"drill_resolve": id}` 推一条 `status=resolved` 的「已恢复」，响应里 `drill.acked` 说明之前有没有人点过「知道了」，重复调用不再推。
真告警会碰上的免打扰时段、个人静音、自己设的最低提醒级别、重复提醒满额，演练一样会碰上，写在 `drill.quieted`、`drill.muted`、`drill.repeat_skipped` 和 `problems` 里。
演练和真告警一样推给账号里的每台设备，不进历史；通道默认开了实时活动的，演练也在锁屏上开一块，收尾时收起；群组（补发会吵到全群）和只收加密的通道不能演练；本机不在账号里时回 409。

体检记录存在 KV 的 `selftest:{账号 id}:{nonce}`，只有时刻和通道 id，10 分钟后自动删除。

## 多设备已读

账号偏好里的 `readThrough`（`PATCH /account/{id}` 的 `prefs_patch`）：通道 id → 毫秒时刻，这个通道里发出时刻（`sent_at`）不晚于它的消息都算读过了。一台设备上读了，别的设备刷新账号时照着它标成已读。

- 只进不退：交上来的比已有的早就不理，按项合并（`prefs_patch`）和整份提交（`prefs`）都一样；老版 App 整份提交时不带这一项，原样保留。条目给 `null` 才删掉
- 比服务端此刻晚 10 分钟以上的截到那一刻：时钟快了的设备不会把之后来的消息都标成已读
- 删除通道、退出群组时，对应的条目一起清掉

## 离线补收

手机关机、没信号、开着飞行模式的时候，Apple 只替每台设备留最后一条通知，之前的都丢了。设备开着「离线补收」（App 的「设置 → 隐私与安全」，默认开）时，服务端把**个人通道**推给这台设备的每条消息另存一份；App 回到前台时取回离线期间漏掉的，写进历史、标上「离线补收」。发送方什么都不用改。实现见 `src/missed.ts`。

- 只存个人通道、APNs 收下了的（200）。加入的群组、自己建的群不存；发送方关了归档的（`isArchive=0`、`ttl` ≤ 0）、通知体检、重复提醒的补发不存
- 存的是推给这台设备的那份 payload 原样（端到端加密的只有密文），键 `miss:{账号 id}:{设备摘要}:{消息摘要}`，metadata 只有发出时刻和通道 id。72 小时自动过期（带 `ttl` 的到期就过期），每台设备最多 200 条，满了先删最早的
- 同一个 `id` 的新一版顶掉旧的；撤回把存着的换成不带内容的撤回记号（App 取到它就从历史里删掉那条）；到期撤回不写记号
- 收到了就删：通知扩展攒够一批、App 回到前台时报「收到了」。关掉、移除设备、删账号时当场全删；关掉、移除设备之后，别的机房里正在推的几条读到的还是旧账号、会再存进来，所以记一个 `missclear:{账号 id}:{设备摘要}`（删账号是 `missclear:{账号 id}`），补发提醒的 cron 过两分半钟以后再删一遍（单台设备的只删记下之后 90 秒以内发出的，这台又打开了的只删打开之前发出的 —— KV 的列表也会慢，撤掉了的标记可能还列得出来）
- 同一毫秒发出的两版分不出先后，算同一版：报收到其中一版，存着的那一版也删
- 旧版 App 不开这个功能，服务端就不替它存；开过之后装回旧版，存下的到点自己过期

App 用的接口（都要 `Authorization: Bearer {账号凭据}`；推送令牌可以只给 12 位以上的前缀；同一台设备每分钟取、报各 20 次）：

| 请求 | 说明 |
|---|---|
| `PUT /account/{id}/devices/{推送令牌}/missed` | 打开。已经开着就不写。响应 `{"missed": true, "keep_hours": 72, "max_messages": 200}`；账号视图的设备项里随之多一个 `"missed": true` |
| `DELETE /account/{id}/devices/{推送令牌}/missed` | 关掉：不再存，存着的当场删掉。响应 `{"missed": false, …, "deleted": 删了几条}` |
| `GET /account/{id}/devices/{推送令牌}/missed?since={毫秒}&limit={条数}` | 发出时刻晚于 `since` 的，最早的在前，一次最多 200 条。响应 `{"missed": 服务端这边开没开, "messages": [{"at": 发出时刻, "payload": {…}}], "more": 还有没有, "now": 服务端此刻}`。已经退出、删掉的通道的不给，顺手删掉 |
| `POST /account/{id}/devices/{推送令牌}/received` | body `{"messages": [{"channel_id": "…", "id": "…", "sent_at": 毫秒}]}`，一次最多 500 条：删掉这些。只删发出时刻不晚于 `sent_at` 的那一版 —— 之后又存进来的新一版、撤回记号留着。响应 `{"removed": 删了几条}` |

## 举报、屏蔽与停用

群组成员可以在 App 里举报整个群，或其中一条消息；也可以屏蔽群主 —— 立即退群，此后这个人再发邀请也进不来。
[使用条款](https://nfo.im/terms) 对违规内容零容忍，这也是 App Store 对用户生成内容的要求。

群组（有成员的通道）的明文标题、副标题、正文在推送入口过一遍最小的违禁词表（`src/contentfilter.ts`），命中回 400、不送达。
词表可以用 KV 的 `config:blocklist` 整份替换（JSON 字符串数组，`[]` 为关闭），一分钟内生效：

```bash
npx wrangler kv key put --binding PIGEON_KV --remote config:blocklist '["词一","词二"]'
```

举报存在 KV 的 `report:` 下，90 天自动删除。**服务端没有任何管理接口**，处理举报用的是本机 wrangler 的登录态 ——
能处理举报的，只有能部署这个 Worker 的人：

```bash
npm run mod -- reports                       # 看举报
npm run mod -- suspend <通道 id> 理由          # 停用：推送、邀请、认领一律拒绝
npm run mod -- restore <通道 id>               # 恢复
npm run mod -- suspend-owner <账号 id> 理由    # 停用这个人创建的全部通道
npm run mod -- inbox <通道 id>                 # 指定接收举报通知的通道
```

## 数据存储

KV 里只有这几类记录 —— `acct:` 账号、`chan:` 通道、`ch:` 推送地址指针、`stok:` 发送令牌（令牌只存摘要和明文的末 4 位，明文只在新建时给创建者一次；另有每个通道的令牌清单和各令牌的使用次数）、`oldkey:` 换掉的推送地址和删掉的令牌（摘要、所属通道、时刻，删掉的令牌还有名字，换掉的地址还有换下的缘由和当时是不是群组，30 天过期；删通道时最近的 20 个一并删掉，恢复成现在的地址时删掉那一条）、`rl:keyrestore:` 每个账号每小时尝试恢复旧地址的次数（2 小时过期）、`cbsec:` 通道回调密钥（存原值，服务端要用它给回调签名）、`inv:` 邀请码（7 天过期）、`ack:` 认领记录（24 小时过期）、`rcpt:` 回执（谁、几点点了哪个按钮、代发请求的状态码、回复的那句话、推送带的回调地址，不含标题正文，7 天过期）、`dedupe:` 去重哈希（最长 1 小时过期）、`report:` 举报记录（90 天过期）、`watch:` 网站监控与心跳的配置（`wown:` 按创建者的索引、`hbstate:` / `wstate:` 最近一次状态和历史 —— 最近 20 次状态变化、24 小时的每次检查、30 天按小时的可用时长、`watchdel:` 刚删除的监控，10 分钟过期）、`repeat:` 重复提醒（最长约 70 分钟过期）、`miss:` 离线补收替设备暂存的消息（推给那台设备的 payload 原样，加密的只有密文；设备报收到即删，最长 72 小时过期，每台最多 200 条，见「离线补收」）、`la:` 实时活动（每件事的开始结束时刻、认领人、各台设备的活动令牌，不含内容，最长 12 小时过期）、`rptslot:` 重复提醒占位（只有 id，用来数同时在响几条，最长一小时过期）、`expire:` 带 `ttl` 的消息等着到期撤回（只有通道 id、消息 id、到期和发出时刻，以及收到了这条的设备的令牌摘要，最长 31 天过期，每个通道同时最多 100 条）、`amseen:` Alertmanager 每组告警里推过哪几条（只有告警指纹和触发时刻，2 天过期）、`rlnote:` 推送被限流时「已通知过创建者」的标记（静默送达、拒收各一个，1 小时过期）、`missclear:` 关掉离线补收、移除设备、删账号之后等 cron 再删一遍的标记（只有账号 id 和设备摘要，删完即去，最长 30 分钟过期）、`stat:` 通道的推送条数、`susp:` 通道停用标记、`dead:` 已失效推送令牌的摘要（30 天过期）、`rmdev:` 被移出账号的设备（令牌的摘要，30 天过期）、`sweep:` 定时巡检最近一轮的时刻和条数、`selftest:` 通知体检记录（随机标识、时刻、演练用的通道，10 分钟过期）、`batch:` 后台排队推送的批次和每个 key 的结果（不含内容，用只回给发送方的批次编号加密，24 小时过期）、`config:` 服务端设置。设备的实时活动开始令牌、账号偏好（含已读位置、最低提醒级别、紧急授权）都在 `acct:` 账号记录里。**推送内容不落盘**（例外只有五个：举报时举报人自己选择附上的那条消息；要求重复提醒的消息在提醒期间暂存，有人处理、消息恢复或满一小时即删除；设备开着离线补收时，个人通道推给它的消息暂存到设备报告收到，最长 72 小时；有人点了通知按钮时回执里记下的按钮名和回复，7 天；一次推给超过 28 个 key、或者一批牵涉的人和设备太多、后台排队推的消息在 Cloudflare Queues 里暂存，推完即删，最长 24 小时）。

## 备份与恢复

KV 是这个服务唯一的存储：账号、通道、群组、监控全在里面。和处理举报一样，备份用本机 wrangler 的登录态直接读 KV，
服务端没有导出接口。能部署这个 Worker 的人才备份得了、恢复得了：

```bash
npm run backup                                    # 导出线上 KV 的每一个键：值、metadata、过期时刻
npm run backup -- --verify ~/pigeon-backups/pigeon-kv-20260927-031500.json.gz   # 检查备份
npm run backup -- --restore <备份文件>              # 演练恢复：只说会写哪些键，什么都不写
npm run backup -- --restore <备份文件> --apply      # 真的写回（先问一句，--yes 不问）
```

- **导出**：默认存到 `~/pigeon-backups/pigeon-kv-{年月日-时分秒}.json.gz`（`--out` 换目录或文件名，或者设 `PIGEON_BACKUP_DIR`），gzip 压缩的 JSON，文件权限 600。
  备份里有账号凭据的摘要、设备推送令牌、举报原文和暂存的重复提醒 —— 和线上数据一样敏感，脚本不许把它写进仓库目录。
  离线补收暂存的消息（`miss:`）不导出，除非用 `--prefix miss:` 明说。
  每个键要单独读一次（wrangler 一次只读一个），线上每秒约 3 个，一千个键五六分钟。`--prefix acct:` 可以只导出某些前缀（能叠加）。
  导出过程中别处还在写 KV，备份是这几分钟里陆续读到的样子，不是同一瞬间的快照。
- **检查**（`--verify`）：格式版本、条数、整份的 SHA-256 校验和、每一条的键名长度、值、metadata 大小、过期时刻，按前缀列出条数。改过一个字节都会报出来。
- **恢复**（`--restore`）：先检查备份，再列出目标里现有的键，说清会新建几个、覆盖几个、跳过几个已经过期的，目标里另有几个键不在备份里（不会动它们）。
  只有加 `--apply` 才写，用的是 `wrangler kv bulk put`。只写不删：要回到备份那一刻的完整状态，得先自己清空命名空间。
  `--prefix` 可以只恢复一部分，比如只把一个账号的记录写回去：`--restore <文件> --prefix acct:{账号 id} --apply`（它建的通道在 `chan:`、`ch:` 下，要一起恢复就再加上）。

以上都能加 `--local`，对本地 `wrangler dev` 的那份 KV 做，先拿它试一遍恢复流程；本地库直接打开读写，上千个键一两秒。
`--persist-to <目录>` 指定别的本地库目录（隐含 `--local`，和 `wrangler dev --persist-to` 同一个意思）。演练灾难恢复就用它，全程不碰线上：

```bash
npm run backup -- --restore ~/pigeon-backups/pigeon-kv-….json.gz --persist-to /tmp/pigeon-drill --apply   # 写进一个空目录
npx wrangler dev --local --persist-to /tmp/pigeon-drill                                             # 用它起一个本地服务
curl -H "Authorization: Bearer {secret}" http://localhost:8787/account/{id}                        # 账号、通道都回来了没有
```

定时备份在运营者自己的电脑上跑（备份不进 GitHub Actions：隐私政策写的是存在运营者电脑上）：`npx wrangler login` 之后 `npm run backup:schedule`，launchd 每天 4:30 导出、校验，留最近 14 份，没跑成弹一条系统通知。`npm run backup:schedule -- --uninstall` 卸掉。

## 运维

`GET /info` 返回当前运行的 `commit`。线上只从本仓库的 `main` 分支经 GitHub Actions 自动部署，构建日志公开。

推送发不出去时，推给运营者的提醒也发不出去，所以看线上死活的路不经过 APNs：

- **日志**：APNs 没接的原因记进 Workers 日志（状态码和 reason，同一个原因一分钟一条，不含设备令牌）。用户删 App 造成的失效令牌不记。
- **探测**：每轮监控巡检用一个全 0 的设备令牌打一次 APNs，回 `BadDeviceToken` 说明连接和签名都是好的。`/info` 的 `apns_ok_at` 是最后一次通过的时刻，`last_sweep_at`、`last_reminder_sweep_at` 是最近一轮巡检的时刻。
- **外部监控**：`.github/workflows/monitor.yml` 每 15 分钟跑一次 `scripts/check-live.mjs`，这三个时刻隔了 20 分钟没动或者 `/info` 连不上，工作流变红，GitHub 发邮件。公开仓库 60 天没有提交时 GitHub 会停掉定时工作流，Actions 页面上点一下就恢复。

### 备用入口

国际服务可以再挂一个域名，指向同一个 Worker：账号、通道、推送 key、发送令牌两边通用。它防主域名的 DNS、线路、路由出问题，**不防整个服务停摆**（两扇门后面是同一套 Cloudflare，Cloudflare 整体出事时一起不通）。大陆服务不做：每个域名都要备案，后端也只有一台机器。

主地址在请求发出去之前就失败（域名解析不了、拒绝连接、TLS 没建立、连接超时）时，下面这几处自动换备用入口再发一次；服务端回了 4xx、5xx 不换，连上以后才断的、等回应超时的也不换（免得同一条推两遍）：

- App 自己访问服务（`ios/Pigeon/Core/ServiceFailover.swift`）：换过去之后先走备用入口，10 分钟后再试主地址，通了就回去。推送地址页同时列出「备用推送地址」。
- `tools/pigeon.sh`、`tools/pigeon-send.mjs`：推送地址是官方主地址时用内置的备用入口；自建的服务用环境变量 `PIGEON_SERVER_FALLBACK` 指定自己的（只写到域名）。
- 自建加密中继：`server` 是官方主地址、没写 `backup_server` 时用内置的。

备用地址只写死在代码里，服务端从不在接口里下发：App 和工具不会因为网上的一句话把账号凭据带到别的主机去。从备用入口进来的请求，写出去的地址仍是主域名（`src/entrances.ts publicOrigin`、`siteHost`）：邀请链接（通用链接只挂在主域名上）、新建发送令牌回的 `push_url` / `page_url`、心跳的报到地址、提示里的工具地址、公开页面的 canonical 和 sitemap。这些地址会被抄进脚本、crontab 和中继配置里一直用，不能因为 App 某一刻正走着备用入口就写成备用域名。备用入口上的 `robots.txt` 整个 `Disallow`，搜索引擎不会收进一份重复的站。文档提醒用户只拿备用推送地址当后备：和主地址一起配进 Alertmanager、Grafana 这类工具，每条告警会推两遍。

**域名要一直续费、加注册商锁。** 备用地址编进了发出去的 App、`pigeon.sh`、`pigeon-send.mjs` 和中继里，主地址连不上时它们会把账号 secret、推送 key、发送令牌发往备用域名 —— 这件事能被路上的人故意触发（把主域名拦掉就行）。只要还有装着它的版本在用，域名就不能过期、不能转手：被别人注册，新主人就收到所有这些凭据。要弃用：先发去掉它的新版 App 和工具，旧版本没人用之前域名继续停放，绝不释放。

**和 workers.dev 别名的关系。** `wrangler.toml` 的 `workers_dev = true` 让同一个 Worker 也挂在 `pigeon.{账号子域}.workers.dev` 上，早先当「备用入口」留着，代码注释里也这么叫过。它不是这里内置的备用入口：2026-09-27 实测大陆的 DNS 污染它，不少公司网络整个封 `*.workers.dev`，主域名在国内连不上这种最常见的情况它帮不上；账号子域一改，旧名字就不归你了，之后会不会被别人占去不由你控制（占去了凭据就跟着过去）；名字里带着账号子域，填进去就公开写进 App 和这个仓库。它可以拿来先顶上，只帮大陆以外、网络没封 workers.dev 的用户：确认 `https://pigeon.{账号子域}.workers.dev/info` 回的是 Pigeon，把这个地址当成下面第 4 步的「备用域名」填进去，跳过第 1、2 步；以后换成自己的域名时，同样要先等旧版本没人用。

**现在还没开通**（`src/entrances.ts` 的 `OFFICIAL_BACKUP_ORIGIN` 是空串，一切照旧）。开通的步骤：

1. 买域名（最好和主域名不同注册商、不同顶级域），开自动续费和注册商锁，加进同一个 Cloudflare 账号；
2. `wrangler.toml` 里照注释打开备用入口那条 `[[routes]]`（custom domain 会自己建 DNS 记录），部署；
3. 实测 `https://备用域名/info` 回的是 `"name":"pigeon"`，拿一个测试通道推一条；
4. 把 `https://备用域名` 同时填进 `src/entrances.ts` 的 `OFFICIAL_BACKUP_ORIGIN`、`tools/pigeon.sh` 的 `OFFICIAL_BACKUP`、`tools/pigeon-send.mjs` 的 `OFFICIAL_BACKUP`（`npm run test:tools` 核对三处一致），以及 App 的 `ServiceRegion.backup`（随新版本送审）。隐私政策里写服务地址的那一句会自动带上备用域名，记得改「最后更新」的日期。

## 自建

可以部署自己的实例（`wrangler deploy`）来研究、审计，但要知道：**iOS 推送必须用 App 开发者的密钥签名**，官方 Pigeon App 只能收到 nfo.im 发出的推送，别人部署的实例推不到它；自己编译的 App 要配上自己的 Bundle ID、APNs 密钥和自己部署的服务端才收得到推送。想让服务端看不到内容，用上面的端到端加密。

`wrangler.toml` 里的 KV id、Team ID、自定义域名都是线上实例的值，自己部署时换成你自己的。

## 文档站

公开页面支持中文和英文，按浏览器语言显示；`?lang=zh` / `?lang=en` 可固定语言。页面内容位于 `src/*.ts` 与对应的 `src/*.en.ts`，功能、数据处理或文档变更须同步两种语言。

`https://nfo.im/docs` 是给用户看的文档（`src/docs.ts`：每节一段 Markdown，按顺序渲染；`/docs/{节}` 跳到对应锚点）。它和这份 README 讲的是同一套东西：README 给读源码的人，写得更全；/docs 按功能分节，给接入的人。改了接口两边一起改 —— `test/api-l1-docs.test.mjs` 核对每一节都在、README 参数表里的每个参数 /docs 里都有、README 里列出的接口 /docs 里都讲到了，并把文档里每条带 `{key}` 的 curl 用真的 curl 跑一遍。`/robots.txt` 只放行首页、文档、帮助、隐私政策、使用条款（其余路径都是接口，抓一次就是推一次），`/sitemap.xml` 列出这几页，各页带 `canonical` 和 `og:` 标签。

## 开发

```bash
npm install
npm test          # 单元测试 + 起一个本地 Worker 跑端到端的 API 测试
npm run dev       # 本地 wrangler dev
```

本地调试需要 `.dev.vars` 里的 `APNS_KEY_P8`（不入库）。

API 测试共用的那个本地 Worker 没有 APNs 私钥，推到投递就是 502。要看 Apple 实际收到的 payload，下面几个测试各自另起一个 wrangler dev：临时生成的私钥、`APNS_HOST` 指到测试进程里的假 APNs（openssl 现签的自签证书，经 `NODE_EXTRA_CA_CERTS` 信任），服务端代码不为测试改一行，只连本机、不碰线上。需要本机有 `openssl`。

- `test/api-l1-e2e.test.mjs`：群机器人格式、国内推送服务的写法、通用 JSON、Alertmanager、MCP、`pigeon.sh`，照着真实工具发的样子推一遍
- `test/api-l2-e2e.test.mjs`：通知按钮和回调，另起一个本机回声服务接住服务端代发的请求（`PIGEON_TEST_OUTBOUND`，只在测试里设）
- `test/api-l3-lifecycle.test.mjs`：一个状态码随时可改的假网站，拨着巡检的钟，把网址监控和心跳从掉线、恢复、维护窗口、暂停到退出码、失联整条链路真推一遍
- `test/api-l4-e2e.test.mjs`：群里每个人按自己的设置拿到哪一版、令牌推的带不带 `from`

几条功能之间的衔接（发送令牌在每个入口上、偏好里各项互不吃掉、实时活动跟着接收方的设置、路由没有互相遮挡）在 `test/api-cross-*.test.mjs` 里。
回执长轮询读几次存储、同一秒两人点同一条时回执和回调怎么办、回调密钥第一次生成撞在一起，要数读写、让某次写入失败、拨快时钟，在进程里跑：`test/api-l2-receipts.test.mjs`。

改了实时活动推送或登记接口的样子，`test/api-l6-live-samples.test.mjs` 会失败：确认 App 解得开之后，
`UPDATE_FIXTURES=1 node test/api-l6-live-samples.test.mjs` 重新生成 `test/fixtures/live-activity-samples.json` —— App 的测试拿同一份样本按系统的规矩解码。

## 许可

AGPL-3.0-only。你可以自由使用、修改、自建；拿去对外提供服务时，改动也必须以同样的许可公开。
