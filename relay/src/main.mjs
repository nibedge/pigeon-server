/**
 * Pigeon 自建加密中继的命令行入口：读配置、开 HTTP 端口、把请求交给 relay.mjs。
 *
 *   node pigeon-relay.mjs --config relay.json          启动
 *   node pigeon-relay.mjs --config relay.json --check  只检查配置
 *
 * 只用 Node 自带的模块（18 及以上），不装任何依赖。日志只写到标准输出：什么时候转发失败、排了几条，
 * 不写消息内容，不写 key 和令牌。
 */
// 必须是第一个 import：Node 18 补上全局的 crypto（见 webcrypto.mjs）
import "./webcrypto.mjs";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ConfigError, describeChannel, parseConfig } from "./config.mjs";
import { createRelay, RELAY_VERSION } from "./relay.mjs";

export { ConfigError, parseConfig } from "./config.mjs";
export { compact, replayPayload, STALE_MS } from "./queue.mjs";
export { createRelay, RELAY_VERSION } from "./relay.mjs";
export { decodeKey, digest, digestKey, open, seal, wirePayload } from "./seal.mjs";

/** 一个请求最多收这么多（同官方服务 /hook 的上限）：超了回 413，不往内存里收 */
const MAX_REQUEST_BYTES = 1024 * 1024;

const USAGE = `Pigeon 自建加密中继 ${RELAY_VERSION}

用法：node pigeon-relay.mjs [--config relay.json] [--check]
  --config <文件>  配置文件，默认是当前目录的 relay.json（也可以用环境变量 PIGEON_RELAY_CONFIG）
  --data <目录>    离线队列放哪儿，默认是配置文件旁边的 pigeon-relay-data
  --check          只检查配置，不启动
  --version        版本号

配置文件在 Pigeon App 的「接入 → 自建加密中继」里生成。`;

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const [name, inline] = argv[i].split(/=(.*)/s, 2);
    const value = () => inline ?? argv[++i];
    if (name === "--config" || name === "-c") args.config = value();
    else if (name === "--data") args.data = value();
    else if (name === "--check") args.check = true;
    else if (name === "--version" || name === "-v") args.version = true;
    else if (name === "--help" || name === "-h") args.help = true;
    else throw new ConfigError(`不认识的参数 ${name}（--help 看用法）`);
  }
  return args;
}

/** 读配置文件。出错的说明里不带文件内容：里面有密钥 */
export function readConfig(file) {
  let raw;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (err) {
    if (err?.code === "ENOENT") throw new ConfigError(`找不到配置文件 ${file}`);
    if (err?.code) throw new ConfigError(`读不了配置文件 ${file}（${err.code}）`);
    throw new ConfigError(`配置文件 ${file} 不是合法的 JSON：检查逗号、引号、括号`);
  }
  return parseConfig(raw, dirname(resolve(file)));
}

function timestamped(line) {
  console.log(`${new Date().toISOString()} ${line}`);
}

/** 读请求体，超过上限返回 null（剩下的照读照丢，回应发得出去） */
function readLimited(req, limit) {
  return new Promise((done, reject) => {
    const chunks = [];
    let size = 0;
    let over = false;
    req.on("data", (chunk) => {
      if (over) return;
      size += chunk.length;
      if (size > limit) {
        over = true;
        chunks.length = 0;
        done(null);
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (!over) done(Buffer.concat(chunks));
    });
    req.on("error", reject);
  });
}

function toRequest(req, body) {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (Array.isArray(value)) for (const v of value) headers.append(name, v);
    else if (value !== undefined) headers.set(name, value);
  }
  const method = req.method ?? "GET";
  // 拼字符串而不是 new URL(path, base)：「//x」开头的路径不会被当成另一个主机
  return new Request(`http://relay.local${req.url}`, {
    method,
    headers,
    ...(method === "GET" || method === "HEAD" ? {} : { body }),
  });
}

async function send(res, response, method, close = false) {
  const headers = Object.fromEntries(response.headers);
  if (close) headers.connection = "close";
  const body = method === "HEAD" ? undefined : Buffer.from(await response.arrayBuffer());
  res.writeHead(response.status, headers);
  res.end(body);
}

function plain(status, message) {
  return new Response(JSON.stringify({ code: status, message, timestamp: Math.floor(Date.now() / 1000) }), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

/** 开 HTTP 端口，把请求交给 relay.handle */
export function serve(relay, listen, log = timestamped) {
  const server = createServer(async (req, res) => {
    const method = req.method ?? "GET";
    try {
      if (!req.url?.startsWith("/")) return await send(res, plain(400, "地址不对"), method, true);
      let body;
      if (method !== "GET" && method !== "HEAD") {
        body = await readLimited(req, MAX_REQUEST_BYTES);
        if (body === null) return await send(res, plain(413, "内容太长：请求体不能超过 1 MB"), method, true);
      }
      let request;
      try {
        request = toRequest(req, body);
      } catch {
        return await send(res, plain(400, "请求头不合法"), method, true);
      }
      await send(res, await relay.handle(request), method);
    } catch (err) {
      log(`回应出错：${err instanceof Error ? err.name : "未知错误"}`);
      if (!res.headersSent) res.writeHead(500, { "content-type": "application/json; charset=utf-8" });
      res.end();
    }
  });
  server.requestTimeout = 30_000;
  server.headersTimeout = 15_000;
  server.listen(listen.port, listen.host);
  return server;
}

/** 返回退出码；启动成功时返回 undefined，进程由 HTTP 服务撑着 */
export async function main(argv = process.argv.slice(2), env = process.env) {
  let args;
  let config;
  let file;
  try {
    args = parseArgs(argv);
    if (args.help) {
      console.log(USAGE);
      return 0;
    }
    if (args.version) {
      console.log(RELAY_VERSION);
      return 0;
    }
    file = args.config ?? env.PIGEON_RELAY_CONFIG ?? "relay.json";
    config = readConfig(file);
    if (args.data) config.dataDir = args.data;
  } catch (err) {
    if (err instanceof ConfigError) {
      console.error(`配置有误：${err.message}`);
      return 2;
    }
    throw err;
  }
  try {
    if ((statSync(file).mode & 0o077) !== 0) {
      console.error(`提醒：${file} 里有通道密钥和发送令牌，别的用户也读得到。建议 chmod 600 ${file}`);
    }
  } catch {
    // 读不了权限（有的网络盘）：不影响运行
  }
  if (args.check) {
    console.log(`配置没问题：转给 ${config.server}${config.servers[1] ? `（备用 ${config.servers[1]}）` : ""}，${config.channels.length} 个通道`);
    for (const channel of config.channels) console.log(`  ${describeChannel(channel)}`);
    return 0;
  }

  const relay = createRelay(config, { log: timestamped });
  const server = serve(relay, config.listen, timestamped);
  server.on("error", (err) => {
    console.error(`开不了端口 ${config.listen.port}：${err.code ?? err.message}`);
    process.exit(1);
  });
  server.on("listening", () => {
    relay.start();
    const where = config.listen.host ? `${config.listen.host}:${config.listen.port}` : `端口 ${config.listen.port}`;
    timestamped(`Pigeon 自建加密中继 ${RELAY_VERSION} 在 ${where} 收推送，加密后转给 ${config.server}；${config.channels.length} 个通道，排队 ${relay.queue.length} 条`);
  });
  const stop = async (signal) => {
    timestamped(`收到 ${signal}，存好队列后退出`);
    server.close();
    await relay.close();
    process.exit(0);
  };
  process.once("SIGTERM", () => void stop("SIGTERM"));
  process.once("SIGINT", () => void stop("SIGINT"));
  return undefined;
}

/** 直接运行（node pigeon-relay.mjs）时才启动；被 import（测试）时不启动 */
function invokedDirectly() {
  try {
    return Boolean(process.argv[1]) && realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (invokedDirectly()) {
  main().then(
    (code) => {
      if (typeof code === "number") process.exitCode = code;
    },
    (err) => {
      console.error(`中继启动失败：${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
    },
  );
}
