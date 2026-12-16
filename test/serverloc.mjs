/**
 * 服务端自己写的推送带的本地化键（见 src/servertext.ts），几个测试共用的核对：
 * - 键在 test/fixtures/server-loc-keys.json 的表上（App 的字符串目录照这张表补翻译）；
 * - 键里的 %@ 按参数填好，和推出去的 title / body 一字不差 —— 旧版 App 查不到键时，iOS 按键填参数显示的就是它；
 * - 键里只有 %@：别的格式符旧版 App 会读错参数；
 * - loc_dur 和 loc-args 一样长。
 */
import { readFileSync } from "node:fs";

const table = JSON.parse(readFileSync(new URL("./fixtures/server-loc-keys.json", import.meta.url), "utf8"));

/** 表上所有的键 */
export const SERVER_LOC_KEYS = new Set(Object.values(table.groups).flat());

/** 键里的 %@ 依次换成参数（和 App 的 NotificationText.fill、服务端的 fillText 一样一次扫完） */
export function fillLoc(key, args = []) {
  let next = 0;
  return key.replace(/%@/g, () => args[next++] ?? "");
}

/** 一条推送的 payload 里本地化的部分有什么不对，一条一句；没带键的推送是空的 */
export function locProblems(payload) {
  const alert = payload?.aps?.alert;
  if (!alert || typeof alert !== "object") return [];
  const problems = [];
  const pairs = [
    ["title-loc-key", "title-loc-args", "title"],
    ["loc-key", "loc-args", "body"],
  ];
  for (const [keyField, argsField, textField] of pairs) {
    const key = alert[keyField];
    if (key === undefined) continue;
    const args = alert[argsField] ?? [];
    if (!SERVER_LOC_KEYS.has(key)) problems.push(`${keyField} 不在 server-loc-keys.json 上：${JSON.stringify(key)}`);
    if (/%(?!@)/.test(key)) problems.push(`${keyField} 里有 %@ 以外的格式符：${JSON.stringify(key)}`);
    if ((key.match(/%@/g) ?? []).length !== args.length) problems.push(`${keyField} 的 %@ 和参数个数对不上：${JSON.stringify([key, ...args])}`);
    if (!args.every((a) => typeof a === "string")) problems.push(`${argsField} 不全是字符串：${JSON.stringify(args)}`);
    if (fillLoc(key, args) !== alert[textField]) problems.push(`${textField} 和键填好参数的不一样：${JSON.stringify(alert[textField])} ≠ ${JSON.stringify(fillLoc(key, args))}`);
  }
  if (payload.loc_dur !== undefined) {
    const args = alert["loc-args"] ?? [];
    const ok = Array.isArray(payload.loc_dur) && payload.loc_dur.length === args.length &&
      payload.loc_dur.every((n) => n === null || (Number.isInteger(n) && n >= 0));
    if (!ok) problems.push(`loc_dur 和 loc-args 对不上：${JSON.stringify(payload.loc_dur)} / ${JSON.stringify(args)}`);
  }
  return problems;
}

/** 这条推送带的键（标题的、正文的） */
export function locKeysOf(payload) {
  const alert = payload?.aps?.alert;
  if (!alert || typeof alert !== "object") return [];
  return [alert["title-loc-key"], alert["loc-key"]].filter((k) => typeof k === "string");
}
