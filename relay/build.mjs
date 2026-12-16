/**
 * 打包自建加密中继：relay/src/main.mjs 连同它用到的服务端代码（src/push.ts 的解析、src/compat、src/adapters……）
 * 打成一个文件。用户只下这一个文件，node 就能跑，不装任何依赖；认的写法和官方服务是同一份代码，不会两边各认各的。
 *
 *   node relay/build.mjs        → relay/dist/pigeon-relay.mjs 和 relay/dist/pigeon-relay.mjs.sha256
 *
 * 不压缩、不混淆：打出来的文件就是能读的源码。同一份源码、同一版 esbuild 打出来逐字节一样 ——
 * 谁都可以自己打一遍，和官方服务 /tools/pigeon-relay.mjs.sha256 对一下。
 * scripts/embed-tools.mjs 也调它，把打好的文件嵌进 Worker 由 /tools/ 下发
 */
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

/** server/ 目录：打包按它解析路径，输出里的路径注释也相对它，和放在哪台机器上无关 */
const SERVER_DIR = fileURLToPath(new URL("..", import.meta.url));

export const RELAY_FILE = "pigeon-relay.mjs";

const BANNER = [
  "#!/usr/bin/env node",
  "// Pigeon 自建加密中继。由 server/relay/build.mjs 从 server/relay/src 和 server/src 打包生成，不要手改。",
  "// 用法：node pigeon-relay.mjs --config relay.json（Node 18 及以上，不需要装任何依赖）",
].join("\n");

/** 打包。返回打好的文本和它的 SHA-256（十六进制）；给了 outDir 就连同校验和文件一起写进去 */
export async function buildRelay({ outDir } = {}) {
  const result = await build({
    absWorkingDir: SERVER_DIR,
    entryPoints: ["relay/src/main.mjs"],
    outfile: `relay/dist/${RELAY_FILE}`,
    bundle: true,
    platform: "node",
    target: "node18",
    format: "esm",
    charset: "utf8",
    legalComments: "none",
    banner: { js: BANNER },
    write: false,
    logLevel: "error",
  });
  const output = result.outputFiles[0];
  const sha256 = createHash("sha256").update(output.contents).digest("hex");
  if (outDir) {
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, RELAY_FILE), output.contents, { mode: 0o644 });
    writeFileSync(join(outDir, `${RELAY_FILE}.sha256`), `${sha256}  ${RELAY_FILE}\n`);
  }
  return { code: output.text, sha256, bytes: output.contents.length };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const outDir = join(SERVER_DIR, "relay", "dist");
  const { sha256, bytes } = await buildRelay({ outDir });
  console.log(`${join(outDir, RELAY_FILE)}（${Math.round(bytes / 1024)} KB）`);
  console.log(`SHA-256  ${sha256}`);
  console.log(`核对：cd ${outDir} && (sha256sum -c ${RELAY_FILE}.sha256 || shasum -a 256 -c ${RELAY_FILE}.sha256)`);
}
