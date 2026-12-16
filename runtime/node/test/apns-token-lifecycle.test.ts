import test from "node:test";
import assert from "node:assert/strict";
import http2, { type ClientHttp2Session, type ServerHttp2Stream } from "node:http2";
import { generateKeyPairSync } from "node:crypto";
import { createApnsTransport } from "../apns-http2";
import { explainFailure, pushToDevice } from "../../../src/apns";
import type { Env } from "../../../src/types";

const minute = 60_000;
async function fixture(timeoutMs = 1000) {
  let now = 0;
  const server = http2.createServer();
  const connections: ClientHttp2Session[] = [];
  const received: { session: object; authorization: string }[] = [];
  let held: ServerHttp2Stream | undefined;
  let observed!: () => void;
  const sawHold = new Promise<void>(resolve => { observed = resolve; });
  server.on("stream", (stream, headers) => {
    received.push({ session: stream.session!, authorization: String(headers.authorization) });
    if (headers["apns-collapse-id"] === "synthetic-hold") { held = stream; observed(); return; }
    stream.respond({ ":status": 200 }); stream.end();
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); assert.ok(address && typeof address !== "string");
  const connect = (() => {
    const session = http2.connect(`http://127.0.0.1:${address.port}`); connections.push(session); return session;
  }) as typeof http2.connect;
  const transport = createApnsTransport({ connect, clock: () => now, timeoutMs });
  const send = (token: string, sandbox = false, hold = false) => transport.fetch(
    `https://${sandbox ? "api.sandbox.push.apple.com" : "api.push.apple.com"}/3/device/${"0".repeat(64)}`,
    { method: "POST", headers: { authorization: `bearer synthetic-${token}`, ...(hold ? { "apns-collapse-id": "synthetic-hold" } : {}) }, body: "{}" },
  );
  return { transport, connections, received, send, sawHold, time: (value: number) => { now = value; },
    releaseHeld() { assert.ok(held && !held.destroyed); held.respond({ ":status": 200 }); held.end(); },
    async close() { await transport.close(); await new Promise<void>(resolve => server.close(() => resolve())); },
  };
}

test("a late first use of the shared JWT rotates only the origin whose connection is younger than 20 minutes", async () => {
  const f = await fixture();
  try {
    await f.send("old");
    f.time(39 * minute); await f.send("old", true);
    f.time(40 * minute); await f.send("new"); await f.send("new", true);
    assert.equal(f.connections.length, 3);
    assert.equal(f.received[0]!.session, f.received[2]!.session);
    assert.notEqual(f.received[1]!.session, f.received[3]!.session);
  } finally { await f.close(); }
});

test("at 20 minutes the connection can reuse a new JWT; concurrent requests with that JWT share it", async () => {
  const f = await fixture();
  try {
    await f.send("old"); f.time(20 * minute);
    await Promise.all(Array.from({ length: 24 }, () => f.send("new")));
    assert.equal(f.connections.length, 1);
    assert.equal(new Set(f.received.map(row => row.session)).size, 1);
    f.time(39 * minute); await f.send("next");
    assert.equal(f.connections.length, 2); // The clock resets at the last change, not at session creation.
  } finally { await f.close(); }
});

test("late requests with an older JWT do not update a newer connection too soon", async () => {
  const f = await fixture();
  try {
    await f.send("old"); f.time(minute); await f.send("new");
    await f.send("old"); await f.send("old");
    assert.equal(f.connections.length, 3);
    assert.equal(new Set(f.received.slice(0, 3).map(row => row.session)).size, 3);
    assert.equal(f.received[2]!.session, f.received[3]!.session);
  } finally { await f.close(); }
});

test("retiring a connection drains an existing stream and shutdown also waits for that retired session", async () => {
  const f = await fixture();
  try {
    const old = f.send("old", false, true);
    await f.sawHold; f.time(minute);
    assert.equal((await f.send("new")).status, 200);
    assert.equal(f.connections[0]!.destroyed, false);
    let stopped = false;
    const closing = f.transport.close().then(() => { stopped = true; });
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(stopped, false);
    f.releaseHeld(); assert.equal((await old).status, 200); await closing;
    assert.ok(f.connections.every(session => session.closed));
    await assert.rejects(f.send("new"), /APNs destination is not permitted/);
  } finally { await f.close(); }
});

test("a stalled retired stream is bounded by its timeout and cleaned up during shutdown", async () => {
  const f = await fixture(50);
  try {
    const old = f.send("old", false, true).then(() => false, error => error instanceof Error && error.message === "APNs HTTP\/2 transport failed");
    await f.sawHold; f.time(minute); await f.send("new");
    await f.transport.close(); assert.equal(await old, true);
    assert.ok(f.connections.every(session => session.closed));
  } finally { await f.close(); }
});

test("provider-token throttling is reported as a server connection limit, while device throttling remains 429", () => {
  const provider = explainFailure({ status: 429, reason: "TooManyProviderTokenUpdates", deviceToken: "synthetic", env: "sandbox" });
  assert.equal(provider.status, 502); assert.match(provider.message, /服务端推送连接暂时受限/);
  assert.doesNotMatch(provider.message, /发得太频繁/); assert.equal(provider.reason, "TooManyProviderTokenUpdates");
  assert.equal(explainFailure({ status: 429, reason: "TooManyRequests", deviceToken: "synthetic", env: "sandbox" }).status, 429);
});

test("shutdown while a request body is pending cannot create another APNs connection", async () => {
  let body!: ReadableStreamDefaultController<Uint8Array>;
  const f = await fixture();
  try {
    const stream = new ReadableStream<Uint8Array>({ start(controller) { body = controller; } });
    const request = new Request(`https://api.push.apple.com/3/device/${"0".repeat(64)}`, {
      method: "POST", headers: { authorization: "bearer synthetic-old" }, body: stream, duplex: "half",
    } as RequestInit);
    const result = f.transport.fetch(request).then(() => false, error => error instanceof Error && error.message === "APNs transport closed");
    await f.transport.close(); body.enqueue(new TextEncoder().encode("{}")); body.close();
    assert.equal(await result, true); assert.equal(f.connections.length, 0);
  } finally { await f.close(); }
});

test("the existing signer shares one JWT across ordinary/send-token/origin requests for 40 minutes and retains it after provider throttling", async () => {
  const originalNow = Date.now; const originalFetch = globalThis.fetch;
  let now = originalNow(); let nextStatus = 200; const auths: string[] = [];
  const key = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({ format: "pem", type: "pkcs8" }).toString();
  const env = { APNS_KEY_P8: key, APNS_KEY_ID: "LIFECYCLE1", APNS_TEAM_ID: "SYNTHETIC2", APNS_TOPIC: "test.lifecycle",
    APNS_FETCH: (async (_input: RequestInfo | URL, init?: RequestInit) => {
      auths.push(new Headers(init?.headers).get("authorization")!);
      return new Response(nextStatus === 429 ? JSON.stringify({ reason: "TooManyProviderTokenUpdates" }) : null, { status: nextStatus });
    }) as typeof fetch,
  } as Env;
  const send = (sandbox = true, viaToken = false) => pushToDevice(env, { token: "0".repeat(64), env: sandbox ? "sandbox" : "production" },
    { aps: { alert: "synthetic" }, ...(viaToken ? { from: "Synthetic NAS" } : {}) });
  try {
    Date.now = () => now;
    globalThis.fetch = async () => { throw new Error("No external network allowed"); };
    await Promise.all(Array.from({ length: 20 }, () => send()));
    assert.equal(new Set(auths).size, 1);
    now += 39 * minute; await send(false); await send(true, true);
    assert.equal(new Set(auths).size, 1);
    nextStatus = 429; const before = auths.length;
    assert.equal((await send()).reason, "TooManyProviderTokenUpdates"); assert.equal(auths.length, before + 1);
    nextStatus = 200; await send(); assert.equal(new Set(auths).size, 1);
    now += minute; const first = auths.length;
    await Promise.all(Array.from({ length: 20 }, () => send()));
    assert.equal(new Set(auths.slice(first)).size, 1); assert.equal(new Set(auths).size, 2);
  } finally { Date.now = originalNow; globalThis.fetch = originalFetch; }
});
