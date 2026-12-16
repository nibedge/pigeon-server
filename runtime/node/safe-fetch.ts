import { lookup as dnsLookup } from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import { isIP } from "node:net";
import ipaddr from "ipaddr.js";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import type { Readable } from "node:stream";

export interface Address { address: string; family: number }
export interface SafeFetchOptions {
  lookup?: (hostname: string) => Promise<Address[]>;
  forbiddenAddresses?: string[];
  forbiddenHosts?: string[];
  timeoutMs?: number;
  responseBytes?: number;
  maxConcurrent?: number;
  /** Dependency injection for isolated tests; never exposed as a runtime setting. */
  request?: typeof https.request;
}
const PRIVATE_NAMES = ["localhost", ".localhost", ".local", ".internal", ".intranet", ".lan", ".home", ".corp", ".private"];
export function canonicalIp(address: string): string {
  const parsed = ipaddr.parse(address.split("%")[0]!);
  return parsed.kind() === "ipv6" && (parsed as ipaddr.IPv6).isIPv4MappedAddress() ? (parsed as ipaddr.IPv6).toIPv4Address().toString() : parsed.toString();
}
export function isPublicAddress(address: string): boolean {
  try {
    const parsed = ipaddr.parse(canonicalIp(address));
    return parsed.range() === "unicast";
  } catch { return false; }
}
export async function resolvePublicTarget(url: URL, options: SafeFetchOptions = {}): Promise<Address[]> {
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) throw new Error("Outbound target is not permitted");
  const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if ((!hostname.includes(".") && !isIP(hostname)) || PRIVATE_NAMES.some(name => hostname === name || hostname.endsWith(name.startsWith(".") ? name : `.${name}`))) throw new Error("Outbound target is not permitted");
  if (options.forbiddenHosts?.some(host => hostname === host || hostname.endsWith(`.${host}`))) throw new Error("Outbound target is not permitted");
  const addresses = isIP(hostname) ? [{ address: hostname, family: isIP(hostname) }] : await (options.lookup ?? (name => dnsLookup(name, { all: true, verbatim: true })))(hostname);
  const forbidden = new Set((options.forbiddenAddresses ?? []).map(canonicalIp));
  if (!addresses.length || addresses.some(item => !isPublicAddress(item.address) || forbidden.has(canonicalIp(item.address)))) throw new Error("Outbound target is not public");
  return addresses;
}

/** Resolves every hop, pins connections to vetted IPs, and preserves HTTPS hostname verification. */
export function createSafeFetch(options: SafeFetchOptions = {}): typeof fetch {
  let inFlight = 0;
  const maximum = options.maxConcurrent ?? 64;
  const timeoutMs = options.timeoutMs ?? 10_000;
  const responseBytes = options.responseBytes ?? 1024 * 1024;
  const send = async (request: Request): Promise<Response> => {
    if (inFlight >= maximum) throw new Error("Outbound request capacity reached");
    inFlight++;
    const controller = new AbortController();
    const abort = () => controller.abort();
    request.signal.addEventListener("abort", abort, { once: true });
    if (request.signal.aborted) abort();
    const timer = setTimeout(abort, timeoutMs); timer.unref();
    let finalized = false;
    const finish = () => {
      if (finalized) return; finalized = true; clearTimeout(timer); request.signal.removeEventListener("abort", abort); inFlight--;
    };
    try {
      const url = new URL(request.url);
      const addresses = await Promise.race([
        resolvePublicTarget(url, options),
        new Promise<never>((_, reject) => { if (controller.signal.aborted) reject(new Error("Outbound request aborted")); else controller.signal.addEventListener("abort", () => reject(new Error("Outbound request aborted")), { once: true }); }),
      ]);
      if (controller.signal.aborted) throw new Error("Outbound request aborted");
      const address = addresses[0]!;
      const body = request.body ? Buffer.from(await request.arrayBuffer()) : undefined;
      if (body && body.length > 1024 * 1024) throw new Error("Outbound request body too large");
      const headers = Object.fromEntries(request.headers.entries());
      for (const name of ["host", "connection", "transfer-encoding", "content-length", "proxy-authorization", "proxy-connection", "upgrade"]) delete headers[name];
      headers["accept-encoding"] = "identity";
      if (body) headers["content-length"] = String(body.length);
      return await new Promise<Response>((resolve, reject) => {
        const transport = url.protocol === "https:" ? https : http;
        const req = (options.request ?? transport.request)(url.toString(), {
          method: request.method, headers, agent: false, signal: controller.signal,
          // Never resolve again between verification and connecting; servername remains the original host.
          lookup: ((_host: string, opts: unknown, callback: (...args: unknown[]) => void) => {
            if (typeof opts === "function") { (opts as (...args: unknown[]) => void)(null, address.address, address.family); return; }
            const all = typeof opts === "object" && opts !== null && "all" in opts && (opts as { all: boolean }).all;
            if (all) callback(null, [address]); else callback(null, address.address, address.family);
          }) as never,
        }, response => {
          const status = response.statusCode ?? 502;
          const responseHeaders = new Headers();
          for (const [key, value] of Object.entries(response.headers)) {
            if (value !== undefined && !["connection", "transfer-encoding"].includes(key)) responseHeaders.set(key, Array.isArray(value) ? value.join(", ") : value);
          }
          if (request.method === "HEAD" || [204, 205, 304].includes(status)) { response.resume(); response.once("end", finish); resolve(new Response(null, { status, headers: responseHeaders })); return; }
          let stream: Readable = response;
          const encoding = response.headers["content-encoding"]?.toLowerCase();
          if (encoding && encoding !== "identity") {
            const decoder = encoding === "gzip" ? createGunzip() : encoding === "deflate" ? createInflate() : encoding === "br" ? createBrotliDecompress() : null;
            if (!decoder) { response.destroy(); finish(); reject(new Error("Unsupported response encoding")); return; }
            response.on("error", () => decoder.destroy(new Error("Outbound response failed"))); response.pipe(decoder); stream = decoder;
            responseHeaders.delete("content-encoding"); responseHeaders.delete("content-length");
          }
          let size = 0; let ended = false;
          const readable = new ReadableStream<Uint8Array>({
            start(out) {
              stream.on("data", (chunk: Buffer) => {
                if (ended) return;
                size += chunk.length;
                if (size > responseBytes) { stream.destroy(new Error("Outbound response too large")); response.destroy(); return; }
                out.enqueue(Uint8Array.from(chunk));
                if ((out.desiredSize ?? 0) <= 0) stream.pause();
              });
              stream.once("end", () => { if (ended) return; ended = true; finish(); out.close(); });
              stream.once("error", () => { if (ended) return; ended = true; finish(); response.destroy(); out.error(new Error("Outbound response failed")); });
            },
            pull() { stream.resume(); },
            cancel() { ended = true; stream.destroy(); response.destroy(); finish(); },
          });
          resolve(new Response(readable, { status, headers: responseHeaders }));
        });
        req.once("error", () => { finish(); reject(new Error(controller.signal.aborted ? "Outbound request aborted" : "Outbound connection failed")); });
        if (body) req.end(body); else req.end();
      });
    } catch { finish(); throw new Error(controller.signal.aborted ? "Outbound request aborted" : "Outbound request failed"); }
  };
  return (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    let request = new Request(input, init);
    for (let hop = 0; ; hop++) {
      const response = await send(request);
      const location = response.headers.get("location");
      if (![301, 302, 303, 307, 308].includes(response.status) || !location || request.redirect === "manual") return response;
      await response.body?.cancel();
      if (request.redirect === "error" || hop >= 3) throw new Error("Outbound redirect refused");
      // Automatic redirects are only needed for GET/HEAD monitors. Never replay a secret-bearing body.
      if (!["GET", "HEAD"].includes(request.method)) throw new Error("Outbound redirect refused");
      const next = new URL(location, request.url); const current = new URL(request.url);
      if (current.protocol === "https:" && next.protocol !== "https:") throw new Error("Outbound HTTPS downgrade refused");
      const headers = new Headers(request.headers);
      if (next.origin !== current.origin) { headers.delete("authorization"); headers.delete("cookie"); for (const name of headers.keys()) if (name.startsWith("x-pigeon-")) headers.delete(name); }
      request = new Request(next, { method: request.method, headers, redirect: request.redirect, signal: request.signal });
    }
  }) as typeof fetch;
}
