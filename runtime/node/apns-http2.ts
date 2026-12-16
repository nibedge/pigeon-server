import http2, { type ClientHttp2Session } from "node:http2";
const ORIGINS = new Set(["https://api.push.apple.com", "https://api.sandbox.push.apple.com"]);
interface Options { connect?: typeof http2.connect; maxConcurrent?: number; timeoutMs?: number; clock?: () => number }
interface SessionEntry { session: ClientHttp2Session; authorization: string; tokenChangedAt: number }
const MIN_TOKEN_UPDATE_MS = 20 * 60_000;

/** No generic HTTP proxy: only Apple's two APNs origins and device endpoints are accepted. */
export function createApnsTransport(options: Options = {}): { fetch: typeof fetch; close(): Promise<void> } {
  const sessions = new Map<string, SessionEntry>();
  // Retiring sessions may still contain active streams; shutdown must include them.
  const allSessions = new Set<ClientHttp2Session>();
  const clock = options.clock ?? (() => performance.now());
  let inFlight = 0; let closed = false;
  const getSession = (origin: string, authorization: string): ClientHttp2Session => {
    const now = clock(); const old = sessions.get(origin);
    if (old && !old.session.closed && !old.session.destroyed) {
      if (old.authorization === authorization) return old.session;
      if (now - old.tokenChangedAt >= MIN_TOKEN_UPDATE_MS) {
        old.authorization = authorization; old.tokenChangedAt = now; return old.session;
      }
      // JWT age and this connection's first use are different clocks. A token
      // first used near its 40-minute refresh boundary must not change on this
      // connection a minute later. Drain existing streams without retrying them.
      sessions.delete(origin); old.session.close();
    }
    const session = (options.connect ?? http2.connect)(origin, { settings: { enablePush: false } });
    session.on("error", () => { if (sessions.get(origin)?.session === session) sessions.delete(origin); });
    session.on("goaway", () => { if (sessions.get(origin)?.session === session) sessions.delete(origin); session.close(); });
    session.on("close", () => { if (sessions.get(origin)?.session === session) sessions.delete(origin); allSessions.delete(session); });
    session.unref(); allSessions.add(session); sessions.set(origin, { session, authorization, tokenChangedAt: now }); return session;
  };
  const transport = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init); const url = new URL(request.url);
    if (closed || !ORIGINS.has(url.origin) || url.username || url.password || url.search || url.hash || request.method !== "POST" || !/^\/3\/device\/[a-fA-F0-9]{32,512}$/.test(url.pathname)) throw new Error("APNs destination is not permitted");
    if (request.signal.aborted) throw new Error("APNs request aborted");
    if (inFlight >= (options.maxConcurrent ?? 256)) throw new Error("APNs capacity reached");
    inFlight++;
    try {
      const body = Buffer.from(await request.arrayBuffer());
      if (body.length > 64 * 1024) throw new Error("APNs payload too large");
      if (closed) throw new Error("APNs transport closed");
      if (request.signal.aborted) throw new Error("APNs request aborted");
      const session = getSession(url.origin, request.headers.get("authorization") ?? "");
      const headers: http2.OutgoingHttpHeaders = { ":method": "POST", ":path": url.pathname };
      for (const [name, value] of request.headers) if (name === "authorization" || name === "content-type" || name.startsWith("apns-")) headers[name] = value;
      return await new Promise<Response>((resolve, reject) => {
        const stream = session.request(headers); let status = 502; let size = 0; const chunks: Buffer[] = []; let done = false;
        const responseHeaders = new Headers();
        const cleanup = () => { clearTimeout(timer); request.signal.removeEventListener("abort", abort); };
        const fail = () => { if (done) return; done = true; cleanup(); stream.close(http2.constants.NGHTTP2_CANCEL); reject(new Error("APNs HTTP/2 transport failed")); };
        const abort = () => fail();
        const timer = setTimeout(fail, options.timeoutMs ?? 10_000); timer.unref();
        request.signal.addEventListener("abort", abort, { once: true });
        stream.on("response", received => {
          status = Number(received[":status"]) || 502;
          for (const [name, value] of Object.entries(received)) if (!name.startsWith(":") && value !== undefined) responseHeaders.set(name, Array.isArray(value) ? value.join(", ") : String(value));
        });
        stream.on("data", (chunk: Buffer) => { size += chunk.length; if (size > 16 * 1024) fail(); else chunks.push(chunk); });
        stream.once("error", fail);
        stream.once("aborted", fail);
        stream.once("end", () => { if (done) return; done = true; cleanup(); resolve(new Response(Buffer.concat(chunks), { status, headers: responseHeaders })); });
        stream.once("close", () => { if (!done) fail(); });
        stream.end(body);
      });
    } finally { inFlight--; }
  }) as typeof fetch;
  return { fetch: transport, async close() {
    closed = true;
    await Promise.all([...allSessions].map(session => new Promise<void>(resolve => {
      if (session.destroyed) { resolve(); return; }
      const finish = () => { clearTimeout(timer); session.off("close", finish); resolve(); };
      const timer = setTimeout(() => { session.destroy(); finish(); }, 3000); timer.unref();
      session.once("close", finish);
      if (!session.closed) session.close();
    })));
    sessions.clear(); allSessions.clear();
  } };
}
