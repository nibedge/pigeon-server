import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { SecurityService } from "../security-service";
import { SqliteKV } from "../kv-sqlite";
import { mainlandPage } from "../mainland-pages";
import worker from "../../../src/index";
import type { Env } from "../../../src/types";

function fixture() {
  const kv = new SqliteKV(":memory:");
  const security = new SecurityService({ filename: ":memory:", encryptionKey: randomBytes(32), origin: "https://pigeon.fhr.cool", registrationEnabled: false, audit: async () => {} });
  const env: Env = {
    PIGEON_KV: kv.asNamespace(), DEPLOYMENT_REGION: "mainland", SECURITY: security,
    APNS_KEY_P8: "", APNS_KEY_ID: "", APNS_TEAM_ID: "", APNS_TOPIC: "test",
  };
  return { env, security, close() { security.close(); kv.close(); } };
}

test("English public routes reach mainland policies through the real worker and security service", async () => {
  const f = fixture();
  try {
    for (const path of ["/en", "/en/", "/en/privacy", "/en/privacy/", "/en/terms", "/en/support"]) {
      const response = await worker.fetch(new Request(`https://pigeon.fhr.cool${path}`), f.env);
      assert.equal(response.status, 200, path);
      assert.equal(response.headers.get("content-language"), "en", path);
      assert.equal(response.headers.get("cache-control"), "no-store", path);
      const body = await response.text();
      assert.match(body, /<html lang="en">/);
      assert.match(body, /Pigeon Mainland China Service/);
      assert.match(body, /苏ICP备2026077197号-3A/);
      assert.match(body, /href="\/en\/privacy"/);
      assert.doesNotMatch(body, /href="https:\/\/nfo\.im\/(privacy|terms|support)/);
      if (path === "/en") assert.match(body, /Public registration is not yet open/);
    }
  } finally { f.close(); }
});

test("both privacy languages disclose actual local retention separately from unconfirmed SMS-provider retention", async () => {
  const f = fixture();
  try {
    const english = await (await worker.fetch(new Request("https://pigeon.fhr.cool/en/privacy"), f.env)).text();
    const chinese = await (await worker.fetch(new Request("https://pigeon.fhr.cool/privacy?lang=en"), f.env)).text();
    for (const body of [english, chinese]) {
      assert.match(body, /pigeon\.fhr\.cool/);
      assert.match(body, /阿里巴巴云计算（北京）有限公司/);
      assert.match(body, /阿里云计算有限公司/);
      assert.match(body, /14/);
      assert.doesNotMatch(body, /30 days.*backup|备份最多保存30天/);
    }
    assert.match(english, /We have not yet confirmed.*retention periods/);
    assert.match(english, /telecommunications operator/);
    assert.match(english, /six calendar months plus a one-day/);
    assert.match(english, /does not verify your name or identity document/);
    assert.match(chinese, /尚未确认.*各自保存期限/);
    assert.match(chinese, /本地验证有效期和删除安排不代表/);
    assert.match(chinese, /六个日历月加一天/);
  } finally { f.close(); }
});

test("docs and section links keep mainland destinations and explicitly label external international reference", async () => {
  const f = fixture();
  try {
    for (const path of ["/docs", "/docs/tokens", "/en/docs", "/en/docs/tokens"]) {
      const response = await worker.fetch(new Request(`https://pigeon.fhr.cool${path}`), f.env);
      assert.equal(response.status, 200, path);
      assert.equal(response.headers.get("location"), null, "documentation must not silently redirect to another service");
      const body = await response.text();
      assert.match(body, /curl https:\/\/pigeon\.fhr\.cool\/ \\\n/);
      assert.doesNotMatch(body, /curl https:\/\/nfo\.im/);
      assert.match(body, /YOUR_MAINLAND_CHANNEL_KEY/);
      if (path.startsWith("/en")) {
        assert.match(body, /external site: nfo\.im/);
        assert.match(body, /href="https:\/\/nfo\.im\/docs\?lang=en"/);
        assert.match(body, /href="\/en\/privacy"/);
      } else {
        assert.match(body, /外部网站 nfo\.im/);
        assert.match(body, /href="\/privacy"/);
      }
    }
  } finally { f.close(); }
});

test("page routing leaves API paths and bearer-root push requests to their existing handlers", async () => {
  const f = fixture();
  try {
    for (const path of ["/identity/sms", "/identity/verify", "/account/example", "/push", "/unknown"]) assert.equal(mainlandPage(path, false), null);
    assert.equal(await f.security.handleRequest(new Request("https://pigeon.fhr.cool/", { headers: { authorization: "Bearer synthetic-key" } })), null);
    assert.equal(await f.security.handleRequest(new Request("https://pigeon.fhr.cool/en/privacy", { method: "POST" })), null);
  } finally { f.close(); }
});
