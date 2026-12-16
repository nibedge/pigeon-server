import test from "node:test";
import assert from "node:assert/strict";
import http2 from "node:http2";
import { Readable } from "node:stream";
import { EventEmitter } from "node:events";
import type https from "node:https";
import { createApnsTransport } from "../apns-http2";
import { isPublicAddress, resolvePublicTarget, createSafeFetch } from "../safe-fetch";

test("SSRF rejects private, mapped, reserved and mixed DNS answers", async () => {
  for (const value of ["127.0.0.1", "10.1.2.3", "172.16.1.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "::1", "fc00::1", "fe80::1", "::ffff:127.0.0.1", "198.18.0.1", "2001:db8::1"]) assert.equal(isPublicAddress(value), false, value);
  assert.equal(isPublicAddress("8.8.8.8"), true); assert.equal(isPublicAddress("2606:4700:4700::1111"), true);
  await assert.rejects(resolvePublicTarget(new URL("https://example.com"), { lookup: async () => [{ address: "8.8.8.8", family: 4 }, { address: "127.0.0.1", family: 4 }] }));
  await assert.rejects(resolvePublicTarget(new URL("https://example.com"), { lookup: async () => [{ address: "8.8.8.8", family: 4 }], forbiddenAddresses: ["8.8.8.8"] }));
  for (const url of ["https://localhost", "https://machine.internal", "http://2130706433", "https://user:pass@example.com", "file:///etc/passwd"]) await assert.rejects(resolvePublicTarget(new URL(url)));
});

test("safe transport pins the validated address and revalidates redirect destinations", async () => {
  let resolved = 0; let connected = 0; let pinned: unknown;
  const request = ((_url: unknown, options: { lookup: (...args: unknown[]) => void }, callback: (response: unknown) => void) => {
    connected++; options.lookup("ignored.example", {}, (_error: unknown, address: unknown) => { pinned = address; });
    const client = new EventEmitter() as EventEmitter & { end(): void };
    client.end = () => {
      const response = Readable.from([Buffer.from("redirect")]) as Readable & { statusCode: number; headers: object };
      response.statusCode = 302; response.headers = { location: "http://127.0.0.1/private" }; callback(response);
    };
    return client;
  }) as unknown as typeof https.request;
  const safe = createSafeFetch({ request, lookup: async () => { resolved++; return [{ address: "8.8.8.8", family: 4 }]; } });
  await assert.rejects(safe("https://example.com")); assert.equal(resolved, 1); assert.equal(connected, 1); assert.equal(pinned, "8.8.8.8");
});

test("safe transport bounds response bodies and does not expose raw socket errors", async () => {
  const dnsFailure = createSafeFetch({ lookup: async () => { throw new Error("synthetic-private-host: resolver details"); } });
  await assert.rejects(dnsFailure("https://example.com"), error => error instanceof Error && error.message === "Outbound request failed");
  const request = ((_url: unknown, _options: unknown, callback: (response: unknown) => void) => {
    const client = new EventEmitter() as EventEmitter & { end(): void };
    client.end = () => { const response = Readable.from([Buffer.alloc(50)]) as Readable & { statusCode: number; headers: object }; response.statusCode = 200; response.headers = {}; callback(response); };
    return client;
  }) as unknown as typeof https.request;
  const safe = createSafeFetch({ request, responseBytes: 10, lookup: async () => [{ address: "8.8.8.8", family: 4 }] });
  const response = await safe("https://example.com"); await assert.rejects(response.text(), /Outbound response failed/);
});

test("APNs uses HTTP/2, enforces Apple endpoints and handles failures without a real push", async () => {
  const server = http2.createServer(); const paths: string[] = [];
  server.on("stream", (stream, headers) => { paths.push(String(headers[":path"])); stream.respond({ ":status": 400, "content-type": "application/json" }); stream.end(JSON.stringify({ reason: "BadDeviceToken" })); });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); assert.ok(address && typeof address !== "string");
  const transport = createApnsTransport({ connect: (() => http2.connect(`http://127.0.0.1:${address.port}`)) as typeof http2.connect });
  try {
    const response = await transport.fetch(`https://api.push.apple.com/3/device/${"0".repeat(64)}`, { method: "POST", headers: { authorization: "bearer test-only" }, body: "{}" });
    assert.equal(response.status, 400); assert.deepEqual(await response.json(), { reason: "BadDeviceToken" }); assert.equal(paths.length, 1);
    await assert.rejects(transport.fetch("https://evil.example/3/device/test", { method: "POST" }));
    await assert.rejects(transport.fetch(`https://api.push.apple.com/3/device/${"0".repeat(64)}`, { method: "POST", signal: AbortSignal.abort() }));
  } finally { await transport.close(); await new Promise<void>(resolve => server.close(() => resolve())); }
});
