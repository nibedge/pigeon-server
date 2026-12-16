// 把 tools/ 下的两个工具原样嵌进 Worker，由 /tools/… 下发：
//   tools/pigeon-send.mjs → src/generated/sender.ts（端到端加密发送工具）
//   tools/pigeon.sh       → src/generated/wrapper.ts（命令行包装器）
// 测试会核对线上下发的内容和这里的源码逐字节一致 —— 用户审计的就是他跑的。
import { existsSync, readFileSync, writeFileSync } from "node:fs";

function embed(source, target, name) {
  const text = readFileSync(new URL(`../tools/${source}`, import.meta.url), "utf8");
  writeFileSync(
    new URL(`../src/generated/${target}`, import.meta.url),
    `// 由 scripts/embed-tools.mjs 生成，不要手改。源文件：tools/${source}\n` +
      `export const ${name} = ${JSON.stringify(text)};\n`,
  );
}

embed("pigeon-send.mjs", "sender.ts", "SENDER_SCRIPT");
embed("pigeon.sh", "wrapper.ts", "WRAPPER_SCRIPT");

// 自建加密中继：relay/build.mjs 打成一个文件（连同它用到的服务端解析代码）→ src/generated/relay.ts，
// 由 /tools/pigeon-relay.mjs 下发，/tools/pigeon-relay.mjs.sha256 给校验和。
// 打包要 esbuild（wrangler 自带）；没有的话保留上一次生成的，不让整个 embed 失败
const relayTarget = new URL("../src/generated/relay.ts", import.meta.url);
try {
  const { buildRelay } = await import("../relay/build.mjs");
  const { code, sha256 } = await buildRelay();
  writeFileSync(
    relayTarget,
    "// 由 scripts/embed-tools.mjs 生成，不要手改。源文件：relay/src/*.mjs 和它用到的 src/*.ts（relay/build.mjs 打包）\n" +
      `export const RELAY_SHA256 = ${JSON.stringify(sha256)};\n` +
      `export const RELAY_SCRIPT = ${JSON.stringify(code)};\n`,
  );
} catch (err) {
  console.warn(`没能打包自建加密中继（${err instanceof Error ? err.message : err}），/tools/pigeon-relay.mjs 用上一次生成的`);
  if (!existsSync(relayTarget)) {
    writeFileSync(relayTarget, "// 由 scripts/embed-tools.mjs 生成：打包失败时的占位，/tools/pigeon-relay.mjs 回 404\nexport const RELAY_SHA256 = \"\";\nexport const RELAY_SCRIPT = \"\";\n");
  }
}
