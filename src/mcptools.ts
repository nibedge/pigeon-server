import { canVerifyActions, compactActions, interactionRejection, MAX_LABEL, parseActions } from "./actions";
import { explainFailures } from "./apns";
import { hasInlineMarkdown } from "./compat/text";
import { contentRejection } from "./contentfilter";
import { clearAck, getAck, newId } from "./db";
import { authorizeChannelInteraction, isGroupChannel, SecurityGateError } from "./group-security";
import { plaintextRejection } from "./policy";
import {
  cancelRepeat,
  deliver,
  hasContent,
  ignoredParams,
  paramsFromJson,
  pushGate,
  pushLimits,
  REPEAT_MAX_MINUTES,
  scopedMessageId,
  throttledMessage,
  withDefaults,
  type DeliveryReport,
} from "./push";
import { allow } from "./ratelimit";
import { getReceipt, type ReceiptAction, type ReceiptRecord } from "./receipts";
import { limitToToken, oldKeyNotes, senderOptions, senderRefusal, tokenIdScope, type Sender } from "./tokens";
import type { Channel, Env, PushParams } from "./types";

/**
 * MCP 入口的五个工具（协议那一层在 routes/mcp.ts）：
 *
 * - notify：推一条通知。参数和推送接口一致；schema 里没列的推送参数照样认、照样推，结果里提一句
 * - ask：在用户手机上问一句，带 2–3 个选项按钮，等他点。只用在个人通道 —— 群组只接收消息，群里不能发问
 * - check：查一条有没有回应（「知道了」、认领、点了哪个按钮）、ask 的答案。不查已读：已读位置只用来多设备同步，
 *   隐私说明里没说过会告诉发送方（见 privacy.ts「已读位置」），持推送 key 的也可能是别人的服务
 * - retract：撤回一条
 * - resolve：标成已了结，停掉重复提醒
 *
 * 推送一律走 deliver，和别的入口一模一样：去重、免打扰、重复提醒、限流、只收加密、群组违禁词、发送令牌的限制。
 * 用发送令牌连进来的，消息 id 落在这个令牌自己的地盘里（见 tokens.ts tokenIdScope）：check、retract、resolve
 * 碰得到的也只有它自己推的消息。
 *
 * 群组只接收消息：ask 在群组通道上直接回绝；notify 推到群里的通知也不带让成员做选择、回话的按钮（http、reply）——
 * 按钮点按连同点的人会交回发送方（check、回执），换个工具就成了 ask 不让做的群投票。
 *
 * ask 不多存任何东西：选项就是通知上的「只回报」按钮（http、不带地址），用户点了，App 照常交回服务端，
 * 记进回执（见 routes/actions.ts、receipts.ts）；ask 读回执等答案。回执在 KV 里：同一个机房点的，
 * 几秒内就读得到；别的机房点的，要等这边的缓存过期（见 freshReceipt）。等不到就把 id 交给 AI，让它过会儿用 check 查。
 * 大陆部署的 KV 是本机 SQLite，强一致，点了就读得到。
 */

// ── 工具定义 ────────────────────────────────────────────────────────

/** 给 AI 看的使用说明：什么时候用哪个工具、怎么写、同一件事怎么收尾 */
export const INSTRUCTIONS = [
  "用 Pigeon 的工具在用户手机上提醒他、问他。",
  "notify：一项较长的任务做完了、失败了、卡住需要用户回来时，各推一条；别为每个小步骤都推。title 写一句话结论（锁屏上只显示一行），body 写要点和下一步，可以带 url 让用户点开看详情。",
  "ask：要用户拍板才能往下做时（批准部署、二选一），在他手机上问一句，给 2–3 个简短选项。最多等 45 秒；没等到就先做别的，过一会儿用 check 查答案，别重复问。只能用在个人通道。",
  "check：查一条通知用户有没有回应（点了「知道了」、点了哪个按钮）、ask 的答案。",
  "同一件事用同一个 id：再推会原地替换旧通知；事情了结时用 resolve（重复提醒随之停下），推错了用 retract 撤回。",
  "level=timeSensitive 会穿过专注模式，只在真的需要用户马上看时用；经 MCP 最高到 timeSensitive。repeat 会每隔几分钟再提醒，直到用户点「知道了」或你 resolve。",
  "内容以明文经过 Pigeon 服务器，别放密码、密钥之类的机密。",
].join("\n");

const LEVEL_PROPERTY = {
  type: "string",
  enum: ["passive", "active", "timeSensitive", "critical"],
  description: "提醒强度：passive 静默送达；active 普通（默认）；timeSensitive 穿过专注模式，只在需要马上看时用。critical 经 MCP 按 timeSensitive 送达",
};

const ID_PROPERTY = { type: "string", description: "消息 id：notify 或 ask 返回的那个" };

/** notify：参数名、取值和推送接口一致。没列的推送参数（icon、soundUrl、badge、actions……）也认 */
export const NOTIFY_TOOL = {
  name: "notify",
  title: "推送到手机",
  description:
    "把一条通知推到用户手机上的 Pigeon App。任务完成、失败、需要用户介入时使用；要用户在几个选项里拿主意，用 ask。同一件事用同一个 id：再推会替换旧通知，事情了结时用 resolve。参数和推送接口一致，这里没列的推送参数也照样认。内容以明文经过服务器。",
  inputSchema: {
    type: "object",
    properties: {
      title: { type: "string", description: "标题：一句话结论，锁屏上只显示一行" },
      subtitle: { type: "string", description: "副标题：标题下面的一行小字" },
      body: { type: "string", description: "正文：要点和下一步，支持加粗、链接这类简单 Markdown" },
      markdown: { type: "string", description: "Markdown 正文（列表、代码块、表格）：App 里按格式显示，锁屏上是去掉记号的纯文字" },
      level: LEVEL_PROPERTY,
      url: { type: "string", description: "点通知打开的链接，比如 PR、构建日志、文档" },
      id: { type: "string", description: "同一件事的标识（64 字节以内）。同 id 的新通知原地替换旧的" },
      status: {
        type: "string",
        enum: ["firing", "resolved"],
        description: "firing 进行中；resolved 已了结（带同一个 id），重复提醒随之停下",
      },
      repeat: {
        type: "integer",
        minimum: 0,
        maximum: REPEAT_MAX_MINUTES,
        description: "每隔几分钟再提醒一次（5–60），直到用户点「知道了」，最长一小时。0 或不给 = 不重复",
      },
      group: { type: "string", description: "通知分组：同一组的通知在通知中心叠在一起" },
      sound: { type: "string", description: "铃声：内置铃声名，none 静音；不给按用户给这个通道选的" },
      image: { type: "string", description: "大图的 https 地址，展开通知时显示" },
      call: { type: "boolean", description: "true：铃声连响约 30 秒，把人叫醒。只在真的要马上处理时用" },
      ttl: { type: "integer", description: "有效期（秒）：到期从手机上删掉。0 = 不存进 App 历史" },
      copy: { type: "string", description: "点通知、按「复制」时复制的内容，比如一条命令、一个单号" },
      tags: { type: "array", items: { type: "string" }, description: "标签。warning、rotating_light 这类表情短码显示成表情" },
      isArchive: { type: "boolean", description: "false：不存进 App 历史（只在通知中心里看一眼的）" },
    },
    additionalProperties: true,
  },
  annotations: {
    title: "推送到手机",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: true,
  },
};

/** ask 最多等多少秒。MCP 客户端多半一分钟就放弃一次工具调用，留出余量 */
export const ASK_WAIT_MAX_SECONDS = 45;

/**
 * 大陆部署 ask、check 最多等多少秒。那边前面是 nginx（deploy/mainland/nginx.conf.example），
 * 上游一段时间一个字节都不回就断开、回 504；等回答时整个回应是一个 JSON，等完才发，中途一个字节也没有。
 * 断在半路时问题已经推到手机上了，AI 拿不到消息 id，多半再问一遍。按 30 秒的旧配置留出推送本身的几秒
 */
export const MAINLAND_ASK_WAIT_MAX_SECONDS = 25;

/** 这台服务端 ask、check 最多等几秒 */
export function askWaitMax(env: Pick<Env, "DEPLOYMENT_REGION">): number {
  return env.DEPLOYMENT_REGION === "mainland" ? MAINLAND_ASK_WAIT_MAX_SECONDS : ASK_WAIT_MAX_SECONDS;
}

/** ask 的定义。maxWait：这台服务端最多等几秒（见 askWaitMax），说明和参数表里写的都是它 */
const askTool = (maxWait: number) => ({
  name: "ask",
  title: "在手机上问一句",
  description:
    `在用户手机上弹出一个问题和 2–3 个选项按钮（比如「批准部署」「先别」），等他点。最多等 ${maxWait} 秒：点了就返回他选了哪个；没等到就返回消息 id，先做别的，过一会儿用 check 查答案，别重复问。只能用在个人通道（群组只接收消息，不能在群里提问）。问题和选项以明文经过服务器。`,
  inputSchema: {
    type: "object",
    properties: {
      question: { type: "string", description: "问题：一句话，锁屏上显示成标题" },
      options: {
        type: "array",
        items: { type: "string" },
        minItems: 2,
        maxItems: 3,
        description: `2–3 个选项，各 ${MAX_LABEL} 字以内，显示成通知上的按钮`,
      },
      detail: { type: "string", description: "补充说明：要点、影响、你建议选哪个。显示在选项那一行下面" },
      url: { type: "string", description: "点通知打开的链接，比如要批准的 PR" },
      level: { ...LEVEL_PROPERTY, description: "提醒强度，默认 active；等着回答的事可以用 timeSensitive" },
      unlock: {
        type: "boolean",
        description: "默认 true：要先解锁手机（面容 ID、触控 ID 或密码）才点得了选项，锁屏上拿到手机的人替不了用户拍板。无关紧要的问题可以设 false",
      },
      wait: {
        type: "integer",
        minimum: 0,
        maximum: maxWait,
        description: `最多等几秒（默认 ${maxWait}）。0 = 推出去就返回，之后用 check 查`,
      },
    },
    required: ["question", "options"],
    additionalProperties: false,
  },
  annotations: {
    title: "在手机上问一句",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: true,
  },
});

export const ASK_TOOL = askTool(ASK_WAIT_MAX_SECONDS);

/** check 的定义，maxWait 同 askTool */
const checkTool = (maxWait: number) => ({
  name: "check",
  title: "查一条通知的回应",
  description:
    `查一条通知的回应：点了哪个按钮、谁点了「知道了」或认领了，ask 的答案（用户改选过的，以最后点的为准）。只看了、没点的查不出来（已读不告诉发送方）。给 wait 就最多等这么多秒（0–${maxWait}），等到有新动静就返回。`,
  inputSchema: {
    type: "object",
    properties: {
      id: ID_PROPERTY,
      wait: {
        type: "integer",
        minimum: 0,
        maximum: maxWait,
        description: "最多等几秒，等到新的回应就返回。默认 0：查一下就返回",
      },
    },
    required: ["id"],
    additionalProperties: false,
  },
  annotations: {
    title: "查一条通知的回应",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
});

export const CHECK_TOOL = checkTool(ASK_WAIT_MAX_SECONDS);

export const RETRACT_TOOL = {
  name: "retract",
  title: "撤回通知",
  description: "撤回之前推的一条：锁屏和通知中心里那条换成「此消息已撤回」，App 历史里删掉。推错了、事情已经不成立时用。",
  inputSchema: {
    type: "object",
    properties: { id: ID_PROPERTY },
    required: ["id"],
    additionalProperties: false,
  },
  annotations: {
    title: "撤回通知",
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: true,
  },
};

export const RESOLVE_TOOL = {
  name: "resolve",
  title: "标为已了结",
  description:
    "把一件事标成已了结，停掉它的重复提醒。带上 title（可以沿用原来的标题）和 body，手机上那条原地换成「已了结」的这一版，App 里算出持续了多久；不带就只停提醒、手机上那条不动。",
  inputSchema: {
    type: "object",
    properties: {
      id: ID_PROPERTY,
      title: { type: "string", description: "了结之后的标题，比如「部署完成」" },
      body: { type: "string", description: "了结之后的正文：结果、后续" },
      level: { ...LEVEL_PROPERTY, description: "默认 passive：好消息不必再响一次" },
    },
    required: ["id"],
    additionalProperties: false,
  },
  annotations: {
    title: "标为已了结",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
};

export const TOOLS = [NOTIFY_TOOL, ASK_TOOL, CHECK_TOOL, RETRACT_TOOL, RESOLVE_TOOL];

const MAINLAND_TOOLS = [NOTIFY_TOOL, askTool(MAINLAND_ASK_WAIT_MAX_SECONDS), checkTool(MAINLAND_ASK_WAIT_MAX_SECONDS), RETRACT_TOOL, RESOLVE_TOOL];

/** 这台服务端的工具表（tools/list）：同一批工具，只是大陆部署 ask、check 的 wait 上限短一些（见 askWaitMax） */
export function toolsFor(env: Pick<Env, "DEPLOYMENT_REGION">): typeof TOOLS {
  return env.DEPLOYMENT_REGION === "mainland" ? MAINLAND_TOOLS : TOOLS;
}

// ── 结果 ────────────────────────────────────────────────────────────

export type ToolOutcome =
  | { result: Record<string, unknown> }
  | { error: { code: number; message: string } };

/** 工具执行出错：放在结果里（isError），让 AI 看得到原因、自己改了再试 */
export function toolError(text: string): ToolOutcome {
  return { result: { content: [{ type: "text", text }], isError: true } };
}

function done(text: string, structured: Record<string, unknown>): ToolOutcome {
  return { result: { content: [{ type: "text", text }], structuredContent: structured } };
}

type Runner = (request: Request, env: Env, args: Record<string, unknown>, sender: Sender) => Promise<ToolOutcome>;

/** 工具名 → 执行。不在这里的工具名由 routes/mcp.ts 回 -32602 */
export const RUNNERS: Record<string, Runner> = {
  notify: runNotify,
  ask: runAsk,
  check: runCheck,
  retract: runRetract,
  resolve: runResolve,
};

/** 执行一个工具。mainland 部署的权限关卡抛出的 SecurityGateError 也变成工具错误：AI 看得到原因 */
export async function runTool(name: string, request: Request, env: Env, args: Record<string, unknown>, sender: Sender): Promise<ToolOutcome | null> {
  const runner = Object.hasOwn(RUNNERS, name) ? RUNNERS[name] : undefined;
  if (!runner) return null;
  try {
    return await runner(request, env, args, sender);
  } catch (err) {
    if (err instanceof SecurityGateError) return toolError(err.message);
    throw err;
  }
}

// ── 级别上限 ────────────────────────────────────────────────────────

/**
 * critical 交给 AI：拿到 Apple 的紧急提醒权限之后，它能穿透静音、勿扰把人叫醒。发送令牌没有「允许紧急」这一项，
 * 所以经 MCP 一律按时效性送，结果里说一句。通道默认值里的 critical 是主人自己在 App 里设的，不在此列
 */
export const MCP_CRITICAL_CAPPED = "level=critical：经 MCP 最高按时效性（timeSensitive）送达，紧急提醒（穿透静音）不交给 AI 发";

const LEVELS = ["passive", "active", "timeSensitive", "critical"];

// ── notify ──────────────────────────────────────────────────────────

/** notify 的 inputSchema 里列出的参数 */
const NOTIFY_FIELDS = [
  "title", "subtitle", "body", "markdown", "level", "url", "id", "status", "repeat",
  "group", "sound", "image", "call", "ttl", "copy", "tags", "isArchive",
] as const;
const TEXT_FIELDS = ["title", "subtitle", "body", "markdown", "level", "url", "id", "group", "sound", "image", "copy"] as const;
const SWITCH_FIELDS = ["call", "isArchive"] as const;

/** MCP 不经手的推送参数：密文（MCP 是明文入口，AI 手里没有通道密钥）、撤回（有 retract） */
const NOT_VIA_MCP = new Map<string, string>([
  ["ciphertext", "ciphertext 不收：MCP 是明文入口，要加密请用 pigeon-send"],
  ["iv", "iv 不收：MCP 是明文入口，要加密请用 pigeon-send"],
  ["delete", "delete 不收：撤回请用 retract"],
]);

/** 透传的参数名：普通的字母数字。__proto__ 这类名字一概当不认识 */
const PASS_NAME = /^[A-Za-z][A-Za-z0-9_]{0,40}$/;

const isSwitch = (v: unknown) =>
  v === undefined || typeof v === "boolean" || v === 0 || v === 1 || (typeof v === "string" && /^(1|0|true|false|yes|no|on|off)$/i.test(v.trim()));

/**
 * notify 的参数 → 推送参数和给 AI 的提示。校验失败返回中文原因。
 *
 * schema 里没列、推送接口认得的参数（icon、soundUrl、badge、live、actions、callback……）照样带上，warnings 里说一句；
 * 推送接口也不认得的忽略，同样说一句 —— 原先整条拒掉，有的客户端按 schema 在本地就把多的参数删了，有的没删，
 * AI 拿到的是一句「不认识的参数」，通知也没推出去
 */
export function notifyParams(args: Record<string, unknown>): { params: PushParams; warnings: string[] } | { problem: string } {
  for (const field of TEXT_FIELDS) {
    if (args[field] !== undefined && typeof args[field] !== "string") return { problem: `${field} 要是字符串` };
  }
  if (args.tags !== undefined && typeof args.tags !== "string" && !(Array.isArray(args.tags) && args.tags.every((t) => typeof t === "string"))) {
    return { problem: "tags 要是字符串数组" };
  }
  for (const field of SWITCH_FIELDS) {
    if (!isSwitch(args[field])) return { problem: `${field} 要是 true 或 false` };
  }

  const source: Record<string, unknown> = {};
  for (const field of NOTIFY_FIELDS) {
    if (args[field] !== undefined && args[field] !== "") source[field] = args[field];
  }
  const warnings: string[] = [];
  const passed: string[] = [];
  const ignored: string[] = [];
  for (const [name, value] of Object.entries(args)) {
    if ((NOTIFY_FIELDS as readonly string[]).includes(name)) continue;
    const refusal = NOT_VIA_MCP.get(name.toLowerCase());
    if (refusal) {
      warnings.push(refusal);
      continue;
    }
    const recognised = PASS_NAME.test(name) ? Object.keys(paramsFromJson({ [name]: value })) : [];
    // 换个写法的同名参数（Level、REPEAT、priority 之类）不透传：级别上限、取值校验只看 schema 里那一个。
    // 正文、副标题的别名（text、message、summary……）例外：没给 body 时把它当正文，比整条推不出去强
    const duplicate = recognised.some((p) => (NOTIFY_FIELDS as readonly string[]).includes(p) && (source[p] !== undefined || !["body", "subtitle"].includes(p)));
    if (recognised.length === 0 || duplicate) {
      ignored.push(name);
      continue;
    }
    source[name] = value;
    passed.push(name);
  }
  if (passed.length) warnings.push(`${passed.join("、")} 不在 notify 的参数表里，已按推送接口的同名参数带上`);
  if (ignored.length) warnings.push(`不认识的参数，已忽略：${ignored.join("、")}`);

  // repeat 0 = 不重复：参数里不带
  if (source.repeat !== undefined && Number(source.repeat) === 0) delete source.repeat;
  // 正文说好了支持加粗、链接：带着这类记号的按 Markdown 推，锁屏上是去掉记号的纯文字，App 里按格式显示
  if (typeof source.body === "string" && source.markdown === undefined && hasInlineMarkdown(source.body)) {
    source.markdown = source.body;
    delete source.body;
  }
  const params = paramsFromJson(source);
  if (!hasContent(params)) return { problem: "没有内容可推：title、body、markdown 至少给一个" };

  if (args.level !== undefined && !LEVELS.includes(String(args.level))) {
    return { problem: "level 只能是 passive、active、timeSensitive、critical" };
  }
  if (args.status !== undefined && !["firing", "resolved"].includes(String(args.status))) {
    return { problem: "status 只能是 firing 或 resolved" };
  }
  if (args.repeat !== undefined) {
    const n = Number(args.repeat);
    if (!Number.isInteger(n) || n < 0 || n > REPEAT_MAX_MINUTES) return { problem: `repeat 是 0–${REPEAT_MAX_MINUTES} 的整数（分钟）` };
  }
  if (args.ttl !== undefined && (typeof args.ttl === "boolean" || !Number.isFinite(Number(args.ttl)) || String(args.ttl).trim() === "")) {
    return { problem: "ttl 是秒数（整数）" };
  }
  const urlProblem = httpUrlProblem(args.url);
  if (urlProblem) return { problem: urlProblem };

  if (params.level === "critical") {
    params.level = "timeSensitive";
    warnings.push(MCP_CRITICAL_CAPPED);
  }
  return { params, warnings };
}

function httpUrlProblem(url: unknown): string | null {
  return typeof url === "string" && url && !/^https?:\/\//i.test(url) ? "url 要以 http:// 或 https:// 开头" : null;
}

/**
 * 群组只接收消息：推到群里的通知去掉让成员做选择、回话的按钮（http —— 不管带不带地址，点按连同点的人都记进回执，
 * check 一查就是谁选了什么 —— 和 reply）。打开链接、复制的按钮留着。就地改 params，返回去掉的按钮名。
 * 写错了的 actions 不动：由 send 和推送接口一样当场回绝
 */
export function withoutGroupChoices(params: PushParams, ownHost?: string): string[] {
  if (params.actions === undefined || params.actions === "") return [];
  const parsed = parseActions(params.actions, ownHost);
  if ("error" in parsed) return [];
  const kept = parsed.actions.filter((a) => a.type !== "http" && a.type !== "reply");
  if (kept.length === parsed.actions.length) return [];
  if (kept.length) params.actions = compactActions(kept);
  else delete params.actions;
  return parsed.actions.filter((a) => !kept.includes(a)).map((a) => a.label);
}

export const GROUP_CHOICES_DROPPED = "群组只接收消息：通知上不带让成员做选择、回话的按钮";

async function runNotify(request: Request, env: Env, args: Record<string, unknown>, sender: Sender): Promise<ToolOutcome> {
  const checked = notifyParams(args);
  if ("problem" in checked) return toolError(checked.problem);
  if (isGroupChannel(sender.channel)) {
    const dropped = withoutGroupChoices(checked.params, new URL(request.url).host);
    if (dropped.length) checked.warnings.push(`${GROUP_CHOICES_DROPPED}，已去掉「${dropped.join("」「")}」；打开链接、复制的按钮照常`);
  }
  const sentAt = Date.now();
  const sent = await send(request, env, sender, checked.params, sentAt, checked.warnings);
  if (!("report" in sent)) return sent;
  const { report, warnings } = sent;
  const structured: Record<string, unknown> = {
    id: report.messageId,
    sent_at: sentAt,
    delivered: report.delivered,
    devices: report.results.length,
    channel: sender.channel.name,
    ...(report.suppressed ? { suppressed: "duplicate" } : {}),
    ...(report.repeat ? { repeat: report.repeat } : {}),
    ...(warnings.length ? { warnings } : {}),
  };
  const tail = warnings.length ? `\n提示：${warnings.join("；")}` : "";
  if (report.suppressed) {
    return done(`和刚才那条一模一样，已按去重合并，没有再推一次。${tail}`, structured);
  }
  const repeatNote = report.repeat ? `；每 ${report.repeat.every} 分钟再提醒一次，直到用户点「知道了」或你用 resolve 了结它` : "";
  return done(
    `已推送到「${sender.channel.name}」：送达 ${report.delivered}/${report.results.length} 台设备，消息 id：${report.messageId}${repeatNote}。${tail}`,
    structured,
  );
}

// ── 推出去 ──────────────────────────────────────────────────────────

interface Sent {
  report: DeliveryReport;
  warnings: string[];
}

/**
 * 推一条：和推送接口同样的关卡、同一个 deliver。没推出去（被拒、没有设备、一台都没送到）返回工具错误；
 * 被去重压掉的算推了（返回报告，report.suppressed），由调用方说明
 */
async function send(
  request: Request,
  env: Env,
  sender: Sender,
  own: PushParams,
  sentAt: number,
  notes: string[] = [],
): Promise<Sent | ToolOutcome> {
  const { channel, recipients } = sender;
  const refused = await senderRefusal(env, sender);
  if (refused) return toolError(refused.message);
  // 超过软上限的照收、静默送达（见 push.ts pushGate）
  const gate = await pushGate(env, channel, recipients);
  if (gate === "hard") return toolError(throttledMessage(channel, pushLimits(env, channel)));
  // 用发送令牌推的：按令牌的级别上限收一收
  const limited = limitToToken(withDefaults(channel, own), sender.token);
  const params = limited.params;
  if (!hasContent(params)) return toolError("没有内容可推：title 和 body 至少给一个");
  const rejection = plaintextRejection(channel, params, own);
  if (rejection) return toolError(`${rejection}。MCP 发来的是明文，这个通道用不了 MCP`);
  // 透传进来的 actions、callback 和推送接口一样当场验：发送令牌不能带要服务端代发的按钮
  const badAction = interactionRejection(channel, own, new URL(request.url).host, sender.token);
  if (badAction) return toolError(badAction);
  const blocked = await contentRejection(env, channel, params);
  if (blocked) return toolError(blocked);

  const report = await deliver(env, channel, recipients, params, {
    ...senderOptions(sender.token, channel),
    sentAt,
    ...(gate === "soft" ? { throttled: true } : {}),
  });
  if (report.rejection) return toolError(report.rejection.message);
  const noop = ignoredParams(own);
  const warnings = [
    ...notes,
    ...limited.warnings,
    // 用还在「再用 7 天」里的旧地址推的：提示几天后停用（同路径式，见 tokens.ts oldKeyNotes）
    ...oldKeyNotes(sender),
    ...(noop.length ? [`${noop.join("、")} 在 Pigeon 里不生效，已忽略`] : []),
    ...(report.warnings ?? []),
  ];
  if (report.suppressed) return { report, warnings };
  if (report.results.length === 0) return toolError("这个通道下没有可用设备：请在手机上打开 Pigeon App 重新登记");
  if (report.delivered === 0) return toolError(explainFailures(report.results).message);
  if (report.quieted) warnings.push("通道的免打扰时段：这条静默送达，用户可能一时看不到");
  else if (report.muted) warnings.push("用户把这个通道设成了免打扰（或调高了最低级别）：这条静默送达");
  return { report, warnings };
}

// ── ask ─────────────────────────────────────────────────────────────

export const ASK_GROUP_REFUSED =
  "ask 只能用在个人通道：群组只接收消息，不能在群里提问、收集成员的选择。要告诉群里一件事，用 notify 推一条通知（推到群里的通知不带让成员做选择的按钮）";
const ASK_NO_SIGNING = "这个服务器没有配置签名密钥，通知按钮用不了，ask 也就用不了。用 notify 通知用户";

/** ask 的消息 id：ask- + 发出时刻（毫秒，36 进制）+ 随机。check 由它认出这是一次提问、什么时候问的 */
const ASK_PREFIX = "ask-";
const ASK_ID = /^(?:~[^~]{1,16}~)?ask-([0-9a-z]{6,11})-[A-Za-z0-9_-]{4,}$/;

export function newAskId(sentAt: number): string {
  return `${ASK_PREFIX}${sentAt.toString(36)}-${newId().slice(0, 10)}`;
}

/** ask 的 id 里记着的发出时刻（毫秒）。不是 ask 的 id、或者时刻不像话（今后、一年前）返回 undefined */
export function askSentAt(id: string, now = Date.now()): number | undefined {
  const m = ASK_ID.exec(id);
  if (!m) return undefined;
  const at = parseInt(m[1] ?? "", 36);
  return Number.isFinite(at) && at <= now + 10 * 60_000 && at >= now - 365 * 86_400_000 ? at : undefined;
}

export interface AskInput {
  question: string;
  options: string[];
  detail?: string;
  url?: string;
  level: string;
  wait: number;
  /** 选项要先解锁手机才点得了（默认）。false：锁屏上直接点 */
  unlock: boolean;
  warnings: string[];
}

const ASK_FIELDS = ["question", "options", "detail", "url", "level", "wait", "unlock"];

/** ask 的参数。校验失败返回中文原因。maxWait：这台服务端最多等几秒（见 askWaitMax），超过的收到它 */
export function askParams(args: Record<string, unknown>, maxWait = ASK_WAIT_MAX_SECONDS): AskInput | { problem: string } {
  const question = typeof args.question === "string" ? args.question.trim() : "";
  if (!question) return { problem: "question 要是一句话（字符串）：锁屏上显示成标题" };
  if (!Array.isArray(args.options) || args.options.length < 2 || args.options.length > 3) {
    return { problem: "options 要是 2–3 个选项的数组，比如 [\"批准\", \"先别\"]" };
  }
  const options: string[] = [];
  for (const raw of args.options) {
    const label = typeof raw === "string" ? raw.trim() : "";
    if (!label) return { problem: "每个选项都要是一段不空的文字" };
    if (/[\u0000-\u001f\u007f]/.test(label)) return { problem: `选项「${label.slice(0, 20)}」里有控制字符` };
    if (Array.from(label).length > MAX_LABEL) return { problem: `选项最多 ${MAX_LABEL} 个字：「${label}」太长，显示成按钮会被截掉` };
    if (options.includes(label)) return { problem: `选项「${label}」重复了：每个选项要不一样，才分得清用户点的是哪个` };
    options.push(label);
  }
  if (args.detail !== undefined && typeof args.detail !== "string") return { problem: "detail 要是字符串" };
  if (args.url !== undefined && typeof args.url !== "string") return { problem: "url 要是字符串" };
  const urlProblem = httpUrlProblem(args.url);
  if (urlProblem) return { problem: urlProblem };
  const warnings: string[] = [];
  let level = "active";
  if (args.level !== undefined) {
    if (!LEVELS.includes(String(args.level))) return { problem: "level 只能是 passive、active、timeSensitive、critical" };
    level = String(args.level);
    if (level === "critical") {
      level = "timeSensitive";
      warnings.push(MCP_CRITICAL_CAPPED);
    }
  }
  let wait = maxWait;
  if (args.wait !== undefined) {
    const n = Number(args.wait);
    if (typeof args.wait === "boolean" || !Number.isFinite(n) || n < 0) return { problem: `wait 是 0–${maxWait} 的秒数` };
    wait = Math.min(maxWait, Math.floor(n));
  }
  if (!isSwitch(args.unlock)) return { problem: "unlock 要是 true 或 false" };
  const unlock = args.unlock === undefined || !/^(0|false|no|off)$/i.test(String(args.unlock).trim());
  const unknown = Object.keys(args).filter((k) => !ASK_FIELDS.includes(k));
  if (unknown.length) warnings.push(`ask 不认识这些参数，已忽略：${unknown.join("、")}`);
  const detail = typeof args.detail === "string" && args.detail.trim() ? args.detail.trim() : undefined;
  const url = typeof args.url === "string" && args.url ? args.url : undefined;
  return { question, options, ...(detail ? { detail } : {}), ...(url ? { url } : {}), level, wait, unlock, warnings };
}

/**
 * 一次提问推出去的样子：问题当标题，选项是「只回报」的按钮（http、不带地址：点了只记进回执，服务端不替谁发请求，
 * 发送令牌也能用）。正文第一行总是把选项列一遍，补充说明接在下面 —— 按钮要长按通知才露出来，
 * 锁屏上得看得出有得选；说明写长了，锁屏只显示前几行，选项那一行放前面才不会被截掉。
 * 选项默认要先解锁才点得了（auth，1.0 起的 App 都认）：问的多半是「批准部署」这类事，锁屏上捡到手机的人不能替用户拍板
 */
export function askPush(input: AskInput, id: string): PushParams {
  const choices = input.options.join(" / ");
  return {
    title: input.question,
    body: input.detail ? `${choices}\n${input.detail}` : choices,
    id,
    level: input.level,
    actions: JSON.stringify(input.options.map((label) => ({ type: "http", label, ...(input.unlock ? { auth: true } : {}) }))),
    ...(input.url ? { url: input.url } : {}),
  };
}

/** 回执里「只回报」按钮的点按。options 给了的，只认其中的选项 */
function choiceTaps(record: Pick<ReceiptRecord, "actions"> | null, options?: string[]): ReceiptAction[] {
  return (record?.actions ?? []).filter((a) => a.type === "http" && (!options || options.includes(a.label)));
}

/** 时刻最晚的一次；一样晚的取后记下的 */
function latest(taps: ReceiptAction[]): ReceiptAction | null {
  return taps.reduce<ReceiptAction | null>((last, a) => (last === null || a.at >= last.at ? a : last), null);
}

/**
 * 回执里用户的回答：最后一次「只回报」按钮点按。点过之后按钮还在（App 原地换成「批准 · 已记录」），
 * 点错了再点一次，手机上显示的是后点的那个 —— 回答跟着手机上的走
 */
export function answerOf(record: Pick<ReceiptRecord, "actions"> | null, options?: string[]): ReceiptAction | null {
  return latest(choiceTaps(record, options));
}

/** 改选之前点的是哪个：比回答早、和回答不一样的最后一次点按。没改选过返回 undefined */
export function changedFrom(record: Pick<ReceiptRecord, "actions"> | null, answer: ReceiptAction | null, options?: string[]): string | undefined {
  if (!answer) return undefined;
  return latest(choiceTaps(record, options).filter((a) => a !== answer && a.at <= answer.at && a.label !== answer.label))?.label;
}

async function runAsk(request: Request, env: Env, args: Record<string, unknown>, sender: Sender): Promise<ToolOutcome> {
  const input = askParams(args, askWaitMax(env));
  if ("problem" in input) return toolError(input.problem);
  // 群组只接收消息：在群里发问、把成员的选择交回发送方，等于发起投票
  if (isGroupChannel(sender.channel)) return toolError(ASK_GROUP_REFUSED);
  // 没有签名密钥，手机交回来的按钮服务端核对不了，一律不收：问了也收不到回答
  if (!canVerifyActions(env)) return toolError(ASK_NO_SIGNING);

  const sentAt = Date.now();
  // 等到几点从调用开始算，不从推送完成算：推送本身可能要好几秒（APNs 往返、设备多、大陆网络），
  // 再等满 45 秒，整次调用就过了客户端常见的 60 秒超时 —— 结果连同 id 一起丢掉，AI 多半会再问一遍
  const deadline = sentAt + input.wait * 1000;
  const sent = await send(request, env, sender, askPush(input, newAskId(sentAt)), sentAt, input.warnings);
  if (!("report" in sent)) return sent;
  const { report, warnings } = sent;
  // 令牌推的，id 已经换进它的地盘（加了前缀）：之后 check 用的就是这一个
  const id = report.messageId ?? "";
  const waited = input.wait > 0 ? await waitForAnswer(env, sender.channel.id, id, deadline, input.options) : { record: null, failed: false };
  const answer = answerOf(waited.record, input.options);
  const previous = changedFrom(waited.record, answer, input.options);

  const structured: Record<string, unknown> = {
    id,
    sent_at: sentAt,
    answered: answer !== null,
    ...(answer ? { answer: answer.label, answer_index: input.options.indexOf(answer.label), answered_by: answer.by, answered_at: new Date(answer.at).toISOString() } : {}),
    ...(previous ? { changed_from: previous } : {}),
    options: input.options,
    delivered: report.delivered,
    devices: report.results.length,
    channel: sender.channel.name,
    ...(warnings.length ? { warnings } : {}),
  };
  const tail = warnings.length ? `\n提示：${warnings.join("；")}` : "";
  if (answer) {
    const change = previous ? `，先点了「${previous}」又改的` : "";
    return done(`用户选了「${answer.label}」（${ago(answer.at)}${change}）。消息 id：${id}${tail}`, structured);
  }
  const waitNote = waited.failed ? "读回答时出了错，没再等下去" : input.wait > 0 ? `等了 ${input.wait} 秒还没有回答` : "没有等";
  return done(
    `已在「${sender.channel.name}」的手机上提问（送达 ${report.delivered}/${report.results.length} 台设备），${waitNote}。消息 id：${id}。先做别的，过一会儿用 check（id 填这个，可以带 wait 再等一会儿）查用户选了什么；别重复提问。${tail}`,
    structured,
  );
}

// ── 等回执 ──────────────────────────────────────────────────────────

/**
 * 等的时候每两次读之间隔多久：头几秒勤一点（同一个机房里点的，马上就读得到），之后每 5 秒一次。
 * 读得再勤，别的机房点的也要等这边的缓存过期才读得到，每一轮却都是一次计费的读
 */
const POLL_STEPS_MS = [2000, 2000, 3000, 3000];
const POLL_STEP_MAX_MS = 5000;

/**
 * 等回答时回执在边缘缓存多久（秒）。KV 默认 60 秒，「查不到」也缓存 —— 第一次读在提问后两秒，
 * 别的机房点的按钮要到一分钟后才读得到，ask 的 45 秒整个落空。短一点，等的后半段就读得到别处点的。
 * 有的环境（旧的本地模拟器）不收 60 以下的值：被拒一次就记住，这个实例之后按默认读
 */
const ANSWER_CACHE_TTL_SECONDS = 30;
let shortCacheRefused = false;

async function freshReceipt(env: Env, channelId: string, messageId: string): Promise<ReceiptRecord | null> {
  if (!shortCacheRefused) {
    try {
      return await getReceipt(env, channelId, messageId, ANSWER_CACHE_TTL_SECONDS);
    } catch (err) {
      if (/cache.?ttl/i.test(err instanceof Error ? err.message : String(err))) shortCacheRefused = true;
    }
  }
  return getReceipt(env, channelId, messageId);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 隔一会儿读一次，直到 finished 或到点。到点也返回最后读到的那一次 */
async function pollUntil<T>(deadline: number, probe: () => Promise<T>, finished: (value: T) => boolean): Promise<T> {
  for (let round = 0; ; round++) {
    const left = deadline - Date.now();
    // 最后一轮对准截止时刻：wait=1 就是 1 秒后回，不多等到下一个间隔
    await sleep(Math.max(0, Math.min(POLL_STEPS_MS[round] ?? POLL_STEP_MAX_MS, left)));
    const value = await probe();
    if (finished(value) || deadline - Date.now() <= 0) return value;
  }
}

/**
 * 等回答，返回最后读到的回执。读出错（KV 一时不可用）就不等了、failed：问题已经推出去了，
 * 这时抛出去，客户端拿到的是 500、没有 id，AI 多半会再问一遍，用户就收到两次 —— 交回 id、让它之后用 check 查
 */
async function waitForAnswer(
  env: Env,
  channelId: string,
  messageId: string,
  deadline: number,
  options?: string[],
): Promise<{ record: ReceiptRecord | null; failed: boolean }> {
  const state = { failed: false };
  const record = await pollUntil(
    deadline,
    async () => {
      try {
        return await freshReceipt(env, channelId, messageId);
      } catch {
        state.failed = true;
        return null;
      }
    },
    (r) => state.failed || answerOf(r, options) !== null,
  );
  return { record, failed: state.failed };
}

// ── check ───────────────────────────────────────────────────────────

/** id 参数：不空、不太长、没有控制字符。令牌的前缀由调用方加 */
function messageIdArg(raw: unknown): string | { problem: string } {
  if (typeof raw !== "string" || !raw.trim()) return { problem: "id 要给：notify 或 ask 返回的消息 id" };
  const id = raw.trim();
  if (id.length > 128 || /[\u0000-\u001f\u007f]/.test(id)) return { problem: "id 格式不对：用 notify 或 ask 返回的那个" };
  return id;
}

/** 这次连进来的凭据还管不管得着这个通道（大陆部署：通道升成了群组，个人凭据就不能再动它）。海外部署原样返回 */
async function authorizeSender(env: Env, sender: Sender): Promise<Channel> {
  if (!env.SECURITY) return sender.channel;
  const channel = await authorizeChannelInteraction(env, sender.channel);
  if (senderOptions(sender.token, sender.channel).credentialScope === "personal" && isGroupChannel(channel)) {
    throw new SecurityGateError("credential_scope_changed", "通道权限已改变，请使用新的群组凭据");
  }
  return channel;
}

/** 令牌推的消息 id 在令牌自己的地盘里：带原来的 id、或者返回的加过前缀的 id 都行 */
async function ownMessageId(sender: Sender, id: string): Promise<string> {
  const scope = tokenIdScope(sender.token);
  return scope ? scopedMessageId(scope, id) : id;
}

export interface MessageStatus {
  actions: ReceiptAction[];
  ackedBy: string | null;
  ackedAt: number | null;
}

/**
 * 一条消息此刻的回应：回执里的按钮点按、认领（「知道了」、「我来处理」）。和回执查询（GET /receipt）给的一样多。
 *
 * 不给已读：多设备已读位置在隐私说明里只用来同步自己的设备，没说过会告诉发送方；推送 key、发送令牌
 * 常常交给别人的服务，告诉它「用户看了没有」就是一项新的披露
 */
async function messageStatus(env: Env, channel: Channel, messageId: string): Promise<MessageStatus> {
  const [receipt, ack] = await Promise.all([freshReceipt(env, channel.id, messageId), getAck(env, channel.id, messageId)]);
  return {
    actions: receipt?.actions ?? [],
    ackedBy: ack?.name ?? null,
    ackedAt: ack?.at ?? null,
  };
}

/** 有没有新动静：点按多了、有人认领了 */
function statusKey(status: MessageStatus): string {
  return `${status.actions.length}|${status.ackedAt ?? ""}`;
}

async function runCheck(request: Request, env: Env, args: Record<string, unknown>, sender: Sender): Promise<ToolOutcome> {
  const raw = messageIdArg(args.id);
  if (typeof raw !== "string") return toolError(raw.problem);
  let wait = 0;
  const maxWait = askWaitMax(env);
  if (args.wait !== undefined) {
    const n = Number(args.wait);
    if (typeof args.wait === "boolean" || !Number.isFinite(n) || n < 0) return toolError(`wait 是 0–${maxWait} 的秒数`);
    wait = Math.min(maxWait, Math.floor(n));
  }
  const { channel } = sender;
  // 和回执查询共用每个通道每分钟 60 次：等回答用 wait，别连续调
  if (!(await allow(env.RL_PUSH, `receipt:${channel.id}`))) {
    return toolError("查得太频繁了：每个通道每分钟最多 60 次。要等用户回应，用 wait 等，别连续调用");
  }
  const fresh = await authorizeSender(env, sender);
  const id = await ownMessageId(sender, raw);
  const asked = askSentAt(id);

  const probe = () => messageStatus(env, fresh, id);
  let status: MessageStatus;
  try {
    status = await probe();
  } catch {
    return toolError("暂时读不到这条消息的回应，过一会儿再查");
  }
  const answered = (s: MessageStatus) => asked !== undefined && answerOf({ actions: s.actions }) !== null;
  if (wait > 0 && !answered(status)) {
    const before = status;
    // 等的中途读出错：不等了，按已经读到的回 —— 不让一次读失败变成 500
    const state = { failed: false };
    const guarded = async () => {
      try {
        return await probe();
      } catch {
        state.failed = true;
        return before;
      }
    };
    status = await pollUntil(Date.now() + wait * 1000, guarded, (s) => state.failed || answered(s) || statusKey(s) !== statusKey(before));
  }

  const answer = asked !== undefined ? answerOf({ actions: status.actions }) : null;
  const previous = changedFrom({ actions: status.actions }, answer);
  // 有过回应（点了按钮、「知道了」、认领）。没回应不等于没看 —— 只看了、没点的，服务端不告诉发送方，
  // 所以字段不叫 seen：叫 seen，客户端、AI 读到 false 就会当成「用户还没看到」
  const responded = status.actions.length > 0 || status.ackedBy !== null;
  const structured: Record<string, unknown> = {
    id,
    kind: asked !== undefined ? "ask" : "message",
    ...(asked !== undefined ? { answered: answer !== null } : {}),
    ...(answer ? { answer: answer.label, answered_by: answer.by, answered_at: new Date(answer.at).toISOString() } : {}),
    ...(previous ? { changed_from: previous } : {}),
    actions: status.actions.map((a) => ({
      label: a.label,
      by: a.by,
      at: new Date(a.at).toISOString(),
      ...(a.status !== undefined ? { status: a.status } : {}),
      ...(a.reply ? { reply: a.reply } : {}),
    })),
    acked: status.ackedBy !== null,
    ...(status.ackedBy !== null ? { acked_by: status.ackedBy, acked_at: new Date(status.ackedAt ?? 0).toISOString() } : {}),
    responded,
  };

  const personal = !isGroupChannel(fresh);
  const lines: string[] = [];
  if (asked !== undefined) {
    const change = previous ? `，先点了「${previous}」又改的` : "";
    lines.push(answer ? `用户选了「${answer.label}」（${ago(answer.at)}${change}）。` : "还没有回答。");
  }
  // ask 的选项点按都算在回答里（改选过的上面说了），这里只列别的按钮
  const others = status.actions.filter((a) => (asked !== undefined ? a.type !== "http" : true));
  if (others.length) {
    lines.push(`按钮：${others.map((a) => `${a.by} 点了「${a.label}」（${ago(a.at)}）`).join("；")}。`);
  }
  if (status.ackedBy !== null) {
    lines.push(personal ? `用户点了「知道了」（${ago(status.ackedAt ?? Date.now())}）。` : `${status.ackedBy} 认领了，正在处理（${ago(status.ackedAt ?? Date.now())}）。`);
  }
  if (!responded && asked === undefined) {
    lines.push(personal ? "还没有回应：用户没点按钮，也没点「知道了」（只看了没点的查不出来）。" : "还没有人点按钮或认领。");
  }
  return done(lines.join(""), structured);
}

// ── retract ─────────────────────────────────────────────────────────

async function runRetract(request: Request, env: Env, args: Record<string, unknown>, sender: Sender): Promise<ToolOutcome> {
  const raw = messageIdArg(args.id);
  if (typeof raw !== "string") return toolError(raw.problem);
  const sent = await send(request, env, sender, { id: raw, delete: "1" }, Date.now());
  if (!("report" in sent)) return sent;
  const { report, warnings } = sent;
  const tail = warnings.length ? `\n提示：${warnings.join("；")}` : "";
  return done(
    `已撤回（消息 id：${report.messageId}）：锁屏和通知中心里那条换成了「此消息已撤回」，App 历史里删掉了，重复提醒也停了。${tail}`,
    { id: report.messageId, retracted: true, delivered: report.delivered, devices: report.results.length, ...(warnings.length ? { warnings } : {}) },
  );
}

// ── resolve ─────────────────────────────────────────────────────────

const RESOLVE_FIELDS = ["id", "title", "body", "level"];

async function runResolve(request: Request, env: Env, args: Record<string, unknown>, sender: Sender): Promise<ToolOutcome> {
  const raw = messageIdArg(args.id);
  if (typeof raw !== "string") return toolError(raw.problem);
  for (const field of ["title", "body", "level"] as const) {
    if (args[field] !== undefined && typeof args[field] !== "string") return toolError(`${field} 要是字符串`);
  }
  const warnings: string[] = [];
  const unknown = Object.keys(args).filter((k) => !RESOLVE_FIELDS.includes(k));
  if (unknown.length) warnings.push(`resolve 不认识这些参数，已忽略：${unknown.join("、")}`);
  let level = "passive";
  if (args.level !== undefined) {
    if (!LEVELS.includes(String(args.level))) return toolError("level 只能是 passive、active、timeSensitive、critical");
    level = String(args.level);
    if (level === "critical") {
      level = "timeSensitive";
      warnings.push(MCP_CRITICAL_CAPPED);
    }
  }
  const title = typeof args.title === "string" ? args.title.trim() : "";
  const body = typeof args.body === "string" ? args.body.trim() : "";

  if (title || body) {
    // 带了内容：推一版 status=resolved 原地替换。deliver 会停掉重复提醒、了结认领，App 算出持续了多久
    const own: PushParams = { id: raw, status: "resolved", level, ...(title ? { title } : {}) };
    if (body) {
      if (hasInlineMarkdown(body)) own.markdown = body;
      else own.body = body;
    }
    const sent = await send(request, env, sender, own, Date.now(), warnings);
    if (!("report" in sent)) return sent;
    const { report, warnings: notes } = sent;
    const tail = notes.length ? `\n提示：${notes.join("；")}` : "";
    return done(
      `已标为了结（消息 id：${report.messageId}）：手机上那条原地换成了这一版，重复提醒停了。${tail}`,
      { id: report.messageId, resolved: true, delivered: report.delivered, devices: report.results.length, ...(notes.length ? { warnings: notes } : {}) },
    );
  }

  // 没带内容：只停提醒、了结认领，手机上那条不动 —— 服务端不存推送内容，拿不出原来的标题替它换上「已了结」
  const refused = await senderRefusal(env, sender);
  if (refused) return toolError(refused.message);
  // 不推送也有读写（重复提醒、认领）：推送 key 连进来的也要有个上限，和 check、回执查询共用每个通道每分钟 60 次
  if (!(await allow(env.RL_PUSH, `receipt:${sender.channel.id}`))) {
    return toolError("调用得太频繁了：不带内容的 resolve 和 check 共用每个通道每分钟 60 次，过一会儿再试");
  }
  const fresh = await authorizeSender(env, sender);
  const id = await ownMessageId(sender, raw);
  const stopped = await cancelRepeat(env, fresh.id, id);
  // 和推一版 resolved 一样了结认领：同一个 id 下次再触发是新的一件事，要重新有人接手
  await clearAck(env, fresh.id, id);
  // 群组里认领人是推给每个成员的：不推新的一版，成员手机上那条还写着谁在处理
  const phones = isGroupChannel(fresh) ? "群成员手机上那条没有改，还显示原来的认领人" : "手机上那条没有改";
  const tail = warnings.length ? `\n提示：${warnings.join("；")}` : "";
  return done(
    `${stopped ? "已停掉这条的重复提醒" : "这条没有在响的重复提醒"}。${phones}：想让它显示成已了结，带上 title（可以沿用原来的标题）再调一次 resolve。${tail}`,
    { id, resolved: true, repeat_stopped: stopped, ...(warnings.length ? { warnings } : {}) },
  );
}

// ── 小工具 ──────────────────────────────────────────────────────────

/** 「3 分钟前」：给 AI 看的文字里用；结构化结果里是 ISO 时刻 */
export function ago(at: number, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - at) / 1000));
  if (s < 60) return `${s} 秒前`;
  if (s < 3600) return `${Math.round(s / 60)} 分钟前`;
  if (s < 86_400) return `${Math.round(s / 3600)} 小时前`;
  return `${Math.round(s / 86_400)} 天前`;
}
