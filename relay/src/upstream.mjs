/**
 * 交给官方服务：POST {server}/，令牌放在 Authorization: Bearer 里（不进地址，免得落进各处的日志），请求体是加密好的 JSON。
 *
 * 结果分三种：
 *   ok      收下了（送达、被去重压掉的都算）
 *   retry   这次没成、过一会儿再试：连不上、超时、429、5xx。排进离线队列
 *   refused 官方服务明确不收：令牌停用或删了、内容太长、没有可用设备……重试多少次都一样，不排队，原因回给发送方
 *
 * 配了 backup_server 时，主地址在请求发出去之前就失败（DNS、拒绝连接、TLS、连接超时）才换备用地址再试一次；
 * 主地址回了 4xx、5xx 不换 —— 那是同一套后端说的话，换个入口也一样。
 * 连上了、请求发出去了、等回应时超时的也不换：主地址可能已经收下、推出去了，再从备用地址推一遍手机上就是两条。
 * 这种排进队列稍后重发（发的是排队时存下的同一份密文，通道开了「去重」的话服务端能认出来）
 */

export const USER_AGENT = "pigeon-relay/1";
/**
 * 一次请求最多等这么久。比 Node 自带 fetch 的连接超时（10 秒）长：连不上时先报的是连接超时（可以换备用地址），
 * 走到这一步的是已经连上、请求发出去了还没等到回应。发送方（Alertmanager 之类）自己也有超时：等太久它会当成失败
 * 再发一遍，中继这边就多排一条重复的。连不上之后这个通道进入退避，后来的直接排队、不再等
 */
export const TIMEOUT_MS = 15_000;

/** 等回应时超时（不是连接这一层的失败）：主地址可能已经收下了 */
function answerTimedOut(err) {
  return err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
}

/** 请求发出去之前就失败的错误码（Node 的 fetch 放在 err.cause.code 里）：域名解析不了、拒绝连接、连不上、TLS 没建立 */
const BEFORE_SENDING = new Set([
  "ENOTFOUND", "EAI_AGAIN", "EAI_NONAME", "EAI_FAIL", "ECONNREFUSED", "EHOSTUNREACH", "ENETUNREACH", "EHOSTDOWN",
  "UND_ERR_CONNECT_TIMEOUT", "ERR_TLS_CERT_ALTNAME_INVALID", "CERT_HAS_EXPIRED", "CERT_NOT_YET_VALID",
  "DEPTH_ZERO_SELF_SIGNED_CERT", "SELF_SIGNED_CERT_IN_CHAIN", "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY", "ERR_SSL_WRONG_VERSION_NUMBER", "EPROTO",
]);

/**
 * 这次失败是不是在请求发出去之前：是的话换备用地址不会推两遍。
 * 连接半路断了（ECONNRESET、对方关了连接）说不准服务端收没收到，不算 —— 排进队列稍后重发；
 * 只有 TLS 握手时就被掐断（常见于线路上的拦截）才算
 */
export function failedBeforeSending(err) {
  const causes = [err, err?.cause, err?.cause?.cause].filter(Boolean);
  if (causes.some((c) => typeof c.code === "string" && BEFORE_SENDING.has(c.code))) return true;
  const text = causes.map((c) => String(c.message ?? "")).join(" ");
  return /ENOTFOUND|EAI_AGAIN|ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|Connect Timeout|before secure TLS connection|certificate/i.test(text);
}

function retryAfterMs(headers) {
  const value = Number(headers.get("retry-after"));
  return Number.isFinite(value) && value > 0 ? Math.min(value, 3600) * 1000 : undefined;
}

/** 状态码 → 三种结果之一 */
export function classify(status) {
  if (status >= 200 && status < 300) return "ok";
  if (status === 408 || status === 425 || status === 429 || status >= 500) return "retry";
  return "refused";
}

/**
 * 发一次。servers：主地址在前、备用在后。fetchImpl：测试换成假的
 */
export async function post(servers, token, payload, fetchImpl = fetch) {
  const body = JSON.stringify(payload);
  let lastError = "";
  for (const base of servers) {
    let res;
    try {
      res = await fetchImpl(`${base}/`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "user-agent": USER_AGENT },
        body,
        redirect: "error",
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (err) {
      if (answerTimedOut(err)) {
        return { kind: "retry", status: 0, message: `官方服务 ${TIMEOUT_MS / 1000} 秒没有回应`, server: base };
      }
      lastError = err instanceof Error ? (err.cause instanceof Error ? err.cause.message : err.message) : String(err);
      // 连接半路断了：服务端可能已经收下，不换地址再推一遍，排队稍后重发
      if (!failedBeforeSending(err)) return { kind: "retry", status: 0, message: `和官方服务的连接断了：${lastError}`, server: base };
      // 请求发出去之前的失败：换下一个地址
      continue;
    }
    const text = await res.text().catch(() => "");
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      // 不是 JSON（代理回的错误页）：只看状态码
    }
    const kind = classify(res.status);
    const message = typeof json?.message === "string" ? json.message : `HTTP ${res.status}`;
    return { kind, status: res.status, message, data: json?.data, server: base, retryAfterMs: retryAfterMs(res.headers) };
  }
  return { kind: "retry", status: 0, message: `连不上官方服务：${lastError || "网络错误"}`, server: servers[0] };
}

/** 心跳报到：GET 心跳地址（失败时 /fail，正文写原因）。连不上换备用地址；报不上去就算了，下一轮再报 */
export async function beat(url, servers, failure, fetchImpl = fetch) {
  const candidates = [url];
  // 心跳地址在主地址下面时，备用地址下面也有一份
  if (servers.length > 1 && url.startsWith(`${servers[0]}/`)) candidates.push(servers[1] + url.slice(servers[0].length));
  for (const target of candidates) {
    try {
      const res = await fetchImpl(failure ? `${target}/fail` : target, {
        method: failure ? "POST" : "GET",
        headers: { "user-agent": USER_AGENT, ...(failure ? { "content-type": "text/plain; charset=utf-8" } : {}) },
        ...(failure ? { body: failure } : {}),
        redirect: "error",
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      await res.arrayBuffer().catch(() => undefined);
      return res.ok;
    } catch {
      // 换下一个地址
    }
  }
  return false;
}
