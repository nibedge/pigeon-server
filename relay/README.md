# Pigeon 自建加密中继

发送端改不了、又想端到端加密（路由器、监控系统、只会填一个 webhook 地址的工具）：在自己的 NAS 或服务器上跑这个中继。
发送端照旧推，只把地址换成中继的；中继在你的机器上加密，再用发送令牌交给 Pigeon。Pigeon 服务器和 Apple 只经手密文。

用户文档在 `/docs#relay`（源文件 `src/docs.ts`）。这里讲代码。

## 文件

| 文件 | 做什么 |
| --- | --- |
| `src/main.mjs` | 命令行入口：读配置、开 HTTP 端口、把请求转成 `Request` 交给 relay |
| `src/relay.mjs` | 收推送 → 检查 → 截到放得下 → 加密 → 交出去或排队；补发、心跳、Alertmanager |
| `src/seal.mjs` | 加密（AES-256-GCM，格式同 `tools/pigeon-send.mjs`）、id 的摘要 |
| `src/queue.mjs` | 离线队列：同一 id 只留最新、上限、合并规则、补发时排久了的改小声（`replayPayload`）、存盘（先写临时文件再改名，权限 600） |
| `src/webcrypto.mjs` | Node 18 补上全局的 `crypto`（服务端解析代码算摘要要用），最先加载 |
| `src/upstream.mjs` | 交给官方服务：成功、重试、不收三种结果；备用地址 |
| `src/config.mjs` | 配置文件的检查 |
| `src/text.mjs` | 中继自己写进通知的那几句话：补发汇总、心跳报失败的说明（七种语言，和 App 的界面语言一样） |
| `build.mjs` | 打包成一个文件：`dist/pigeon-relay.mjs` 和 `.sha256` |

解析推送用的是服务端自己的代码（`src/push.ts` 的 `collectRequest`、`src/routes/robot.ts`、`src/adapters/`……），
打包时一起打进来，两边认的写法不会分叉。中继只在它们外面加了加密和排队。

## 打包和核对

```
node relay/build.mjs
cd relay/dist && (sha256sum -c pigeon-relay.mjs.sha256 || shasum -a 256 -c pigeon-relay.mjs.sha256)
```

不压缩、不混淆，同一份源码、同一版 esbuild 打出来逐字节一样。`npm run embed` 把它嵌进 Worker，
由 `/tools/pigeon-relay.mjs` 下发、`/tools/pigeon-relay.mjs.sha256` 给校验和；`npm run test:relay` 核对两边是同一份。

## 运行

```
node pigeon-relay.mjs --config relay.json           # Node 18 及以上
node pigeon-relay.mjs --config relay.json --check   # 只检查配置
docker run -d --name pigeon-relay --restart unless-stopped -p 8080:8080 \
  -v "$PWD:/data" -w /data --user "$(id -u):$(id -g)" -e TZ=Asia/Shanghai \
  node:22-alpine node pigeon-relay.mjs --config relay.json
```

配置样例见 `relay.example.json`。App 的「接入 → 自建加密中继」生成的就是这个样子，带着真的令牌和密钥。

`server` 是官方主地址、没写 `backup_server` 时，中继用打包进来的官方备用入口（`src/entrances.ts`；还没开通时没有）：
主地址在请求发出去之前就失败（域名解析不了、拒绝连接、TLS 没建立、连接超时）才换过去，服务端回了 4xx、5xx 不换；
连接半路断了、等回应超时的也不换（主地址可能已经推出去了），排进队列稍后重发。写 `"backup_server": false` 不要备用地址。
备用入口只防域名、DNS、线路出问题，不防整个官方服务停摆 —— 那时靠离线队列。

## 安全上的几点

- 交给官方服务的请求里只有密文、id 的摘要、投递要用的明文字段（级别、铃声名、status、repeat、ttl……）。
  分组名只在密文里（外面带摘要的话，1.1 版 App 会把摘要当分组名显示）。
  摘要用通道密钥派生的另一把钥匙算（HKDF → HMAC-SHA256），没有密钥的人没法挨个猜。
- 离线队列存的是加密好的请求，汇总也加密存着；磁盘上没有消息原文。
- 日志不写消息内容，不写 key 和令牌；配置文件写坏了，报错里也不带文件内容。
- 发送令牌放在 `Authorization: Bearer` 里，不进地址。`server` 必须是 https（本机地址除外）；不跟随重定向。
- 中继自己只说 http、知道 key 就能推：放在局域网里。要从外网推进来，前面加 HTTPS 和访问控制。
- 按钮（`actions`）和回调（`callback`）不转发：服务端要照着地址去请求，没法加密。
