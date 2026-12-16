/**
 * 服务端自己写、推给用户看的话（监控告警、心跳、限流和旧地址的提醒、通知体检……）。
 *
 * 推出去时连同本地化的键一起给（PushParams.loc → aps.alert 的 title-loc-key / loc-key 和参数，见 push.ts localize）：
 * App 按自己选的语言查表、填参数，群里说不同语言的成员各看各的语言。键就是中文原文，%@ 依次换成参数；
 * App 的目录里没有这个键（旧版 App）时，iOS 拿键本身当格式串，显示的还是这句中文。所以：
 * - 参数里只放各种语言都通用的东西：名字、网址、数字、HTTP 状态码、发送方自己写的说明。要翻译的字一律写进键里，
 *   几种说法就是几个键（比如「暂停期间」「维护窗口内」各一套）；
 * - 键里只用 %@，不用 %d、%lld，也不出现单独的 %：旧版 App 由 iOS 按格式串填参数，别的格式符会读错参数；
 * - 时长例外：「1 小时 30 分钟」照旧按中文写进参数（旧版 App、简体中文照用），另在 durations 里记下秒数，
 *   推出去是 payload 顶层的 loc_dur（和 loc-args 一一对应，不是时长的位置是 null）。新版 App 按所选语言把这几个参数重新写一遍。
 *
 * 每个键都要在 App 的字符串目录（ios/Pigeon/Shared/Localizable.xcstrings）里有各语言的翻译。
 * 这些键不是从 Swift 代码里抽出来的：加了新键先写进 test/fixtures/server-loc-keys.json，再手动补进目录
 * （test/serverloc.mjs 核对测试里推出去的键都在表上，test/push.test.mjs 核对目录里的翻译）
 */
import type { PushParams } from "./types";

export interface ServerText {
  /** 本地化的键：中文原文，%@ 是参数 */
  key: string;
  args: string[];
  /** 和 args 一一对应：这个参数是时长时记秒数（按参数里写到的精度截好），别的位置 null */
  durations?: (number | null)[];
}

/** 一句话：键和参数 */
export function said(key: string, ...args: string[]): ServerText {
  return { key, args };
}

/**
 * 没起名字的群成员，db.ts 的 displayName 叫他「成员·账号 id 后四位」。「成员」要翻译，不能整个当参数
 * （英文界面会显示「成员·a1b2 joined the group」）
 */
const UNNAMED_MEMBER = /^成员·([A-Za-z0-9_-]{4})$/;

/**
 * 以人开头的一句话（键里第一个 %@ 是谁，比如「%@ 加入了群组」）。起了名字的，名字当参数；
 * 没起名字的换成另一个键「成员·%@ …」，参数只放 id 后四位。填好参数和原来一字不差
 */
export function saidBy(key: string, who: string, ...args: string[]): ServerText {
  const unnamed = UNNAMED_MEMBER.exec(who);
  return unnamed?.[1] && key.startsWith("%@") ? said(`成员·${key}`, unnamed[1], ...args) : said(key, who, ...args);
}

/** 一段时长当参数：text 是按中文写好的（「1 小时 30 分钟」），seconds 是它说的秒数 */
export function lasting(key: string, text: string, seconds: number): ServerText {
  return { key, args: [text], durations: [seconds] };
}

/** 几段接成一句：键接键、参数接参数，时长跟着参数的位置走 */
export function joinText(...parts: ServerText[]): ServerText {
  const key = parts.map((p) => p.key).join("");
  const args = parts.flatMap((p) => p.args);
  const timed = parts.some((p) => p.durations?.some((d) => typeof d === "number"));
  if (!timed) return { key, args };
  const durations = parts.flatMap((p) => p.args.map((_, i) => p.durations?.[i] ?? null));
  return { key, args, durations };
}

/** 键里的 %@ 依次换成参数。一次扫完原串：参数里带 %@ 或 $& 也不会串位（和 App 的 NotificationText.fill 一致） */
export function fillText(key: string, args: readonly string[]): string {
  let next = 0;
  return key.replace(/%@/g, () => args[next++] ?? "");
}

export function textOf(text: ServerText): string {
  return fillText(text.key, text.args);
}

/**
 * 整句只是一个参数（键是 %@，比如「网址\nHTTP 503」、任务自己附的说明）：没有要翻译的字，不带键 ——
 * 带了 App 也只会查一个叫 %@ 的键
 */
function translatable(text: ServerText): boolean {
  return text.key !== "%@";
}

/**
 * 标题、正文 → PushParams 的 title / body / loc。title 给 null 表示标题不是服务端写的话（比如「🔔 监控名」只有名字），
 * 照原样另外给，只本地化正文
 */
export function serverMessage(title: ServerText | null, body?: ServerText): Pick<PushParams, "title" | "body" | "loc"> {
  const loc: NonNullable<PushParams["loc"]> = {};
  if (title && translatable(title)) loc.title = [title.key, ...title.args];
  if (body && translatable(body)) {
    loc.body = [body.key, ...body.args];
    if (body.durations?.some((d) => typeof d === "number")) loc.durations = body.args.map((_, i) => body.durations?.[i] ?? null);
  }
  return {
    ...(title ? { title: textOf(title) } : {}),
    ...(body ? { body: textOf(body) } : {}),
    ...(loc.title || loc.body ? { loc } : {}),
  };
}

/** 已经带着 loc 的推送参数 → 它的正文（补一句话时接在后面用）。没带正文的键：正文整段当一个参数 */
export function bodyTextOf(params: Pick<PushParams, "body" | "loc">): ServerText {
  const body = params.loc?.body;
  if (body?.[0]) {
    const args = body.slice(1);
    const durations = params.loc?.durations;
    return durations?.some((d) => typeof d === "number")
      ? { key: body[0], args, durations: args.map((_, i) => durations[i] ?? null) }
      : { key: body[0], args };
  }
  return said("%@", params.body ?? "");
}
