import type { RateLimiter } from "./types";

/**
 * 查一次限流：放行返回 true。
 *
 * 绑定缺失（本地测试、自建环境没配）或者限流服务本身出错时一律放行 ——
 * 限流是挡滥用的护栏，不能因为它自己出问题就把正常推送拦下来。
 */
export async function allow(limiter: RateLimiter | undefined, key: string): Promise<boolean> {
  if (!limiter) return true;
  try {
    return (await limiter.limit({ key })).success;
  } catch {
    return true;
  }
}

/** 限流绑定的窗口长度（秒），与 wrangler.toml 的 period 一致。给 Retry-After 用 */
export const RATE_WINDOW_SECONDS = 60;

// ── 推送的两档额度 ──────────────────────────────────────────────────

/**
 * 一个通道每分钟的推送额度：
 * - ring  照常推（响铃、亮屏）的条数
 * - max   最多收几条。超过 ring 的静默送达（不响、不亮屏，照样进通知中心和历史），超过 max 才回 429
 */
export interface PushTier {
  ring: number;
  max: number;
}

/**
 * 普通通道。和 wrangler.toml 对应：RL_PUSH 的 limit 是 ring，RL_PUSH_HARD 的 limit 是 max - ring（只在超过 ring 之后才数）。
 * 大陆运行时按同样的数建本机的计数器（runtime/node/server.ts）
 */
export const NORMAL_TIER: PushTier = { ring: 60, max: 300 };
/**
 * 高频通道：创建者给自己的个人通道打开（policy.burst，见 push.ts pushLimits）。
 * 对应 RL_PUSH_BURST（ring）和 RL_PUSH_BURST_HARD（max - ring）。群组不能开 —— 群里每条都会响在每个成员的手机上
 */
export const BURST_TIER: PushTier = { ring: 300, max: 1200 };

/**
 * RateLimit-Policy 头（IETF httpapi 工作组的 RateLimit 头字段草案，结构化字段）：这个通道每分钟的两档。
 * "ring" 是照常响的条数，"max" 是最多收的条数，w 是窗口秒数。脚本读它就知道该放慢到多少，不必解析中文。
 * 例：RateLimit-Policy: "ring";q=60;w=60, "max";q=300;w=60
 *
 * 限流绑定按节点各自计数，是近似值：这里写的是额度，不保证分毫不差
 */
export function rateLimitPolicy(tier: PushTier): string {
  return `"ring";q=${tier.ring};w=${RATE_WINDOW_SECONDS}, "max";q=${tier.max};w=${RATE_WINDOW_SECONDS}`;
}

/**
 * 给推送的响应带上 RateLimit-Policy；用完了一档时再带 RateLimit（同一份草案）：
 * - "ring" 用完：这条静默送达了（throttled: "quiet"）
 * - "max" 用完：这条被拒收（429）
 * r=0 是这一档这一分钟没有余量了，t 是最多再等几秒（绑定不告诉我们窗口还剩多久，按整个窗口说，和 Retry-After 一致）。
 * 没有额度可说（tier 为空）就原样返回
 */
export function withRateLimit(res: Response, tier: PushTier | null | undefined, exhausted?: "ring" | "max"): Response {
  if (!tier) return res;
  res.headers.set("ratelimit-policy", rateLimitPolicy(tier));
  if (exhausted) res.headers.set("ratelimit", `"${exhausted}";r=0;t=${RATE_WINDOW_SECONDS}`);
  return res;
}

/**
 * 超出限流：429 + Retry-After。
 * 信封照旧带 code / message —— 旧版 App 只认 message；另带 error、retry_after 两个字段，给新版 App 和脚本直接读。
 * 发送方据 Retry-After 退避，而不是立刻重试、越试越多。
 * 是通道的推送额度用完了的，给上 tier：再带 RateLimit-Policy 和 RateLimit（见 withRateLimit）
 */
export function rateLimited(message: string, retryAfter = RATE_WINDOW_SECONDS, tier?: PushTier): Response {
  const res = new Response(
    JSON.stringify({
      code: 429,
      message,
      error: message,
      retry_after: retryAfter,
      timestamp: Math.floor(Date.now() / 1000),
    }),
    {
      status: 429,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        "retry-after": String(retryAfter),
      },
    },
  );
  return withRateLimit(res, tier, "max");
}
