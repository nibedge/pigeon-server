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
      // 只看同一句话里：别的段落（Apple 的「up to 30 days」、头像「不进 iCloud 和电脑备份」）挨在一行上不算
      assert.doesNotMatch(body, /30 days[^.<]*backup|backups?[^.<]*30 days|备份最多保存30天/i);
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

// 大陆服务和国际服务跑同一套代码：消息分组设置（prefs.groups 的摘要）、换下的地址和「旧地址再用 7 天」在这里同样存，
// 政策要写到；手表登记大陆服务不收（src/routes/account.ts addWrist），政策照实说不存
test("both privacy languages disclose group-setting digests, replaced-URL records and the 7-day grace, and that watch registration is not accepted", async () => {
  const f = fixture();
  try {
    const chinese = await (await worker.fetch(new Request("https://pigeon.fhr.cool/privacy"), f.env)).text();
    const english = await (await worker.fetch(new Request("https://pigeon.fhr.cool/en/privacy"), f.env)).text();
    assert.match(chinese, /分组名的摘要（不保存分组名本身）/);
    assert.match(chinese, /SHA-256 摘要另行记录/);
    assert.match(chinese, /「旧地址再用 7 天」/);
    assert.match(chinese, /暂不接收 Apple Watch 的单独推送登记/);
    assert.match(english, /only a digest of the group name is stored/);
    assert.match(english, /recorded only as a SHA-256 hash/);
    assert.match(english, /Keep Old URL for 7 Days/);
    assert.match(english, /does not yet accept separate push registration for Apple Watch/);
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
