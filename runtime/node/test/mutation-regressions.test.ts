import test from "node:test";
import assert from "node:assert/strict";
import { EntityLocks, SqliteKV } from "../kv-sqlite";
import {
  addChannel, blockOwner, createAccount, createInvite, getAccount, getChannel,
  joinChannel, putAccount, removeMember, unblockOwner,
} from "../../../src/db";
import { ban, getGroupState, openInvite, recordInvite, revokeAllInvites, revokeInvite, saveGroupState, unban } from "../../../src/groups";
import { handleAddChannel, handleBlock, handleJoinInvite } from "../../../src/routes/account";
import type { Env } from "../../../src/types";

// These tests use real SQLite storage and handlers, with no live credentials or network.
const originalFetch = globalThis.fetch;
test.before(() => { globalThis.fetch = async () => { throw new Error("Unexpected external request in mutation regression"); }; });
test.after(() => { globalThis.fetch = originalFetch; });

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

function fixture() {
  const kv = new SqliteKV(":memory:");
  const locks = new EntityLocks();
  const env: Env = {
    PIGEON_KV: kv.asNamespace(), APNS_KEY_P8: "", APNS_KEY_ID: "", APNS_TEAM_ID: "", APNS_TOPIC: "test",
    WITH_MUTATION_LOCK: (key, work) => locks.run(key, work),
  };
  let sequence = 0;
  const account = () => createAccount(env, {
    token: (++sequence).toString(16).padStart(64, "0"), name: "Synthetic device", env: "sandbox", addedAt: Date.now(),
  });
  // Pause the next local mutation at its queue boundary. Reads and authorization
  // before that boundary have already completed; another request may commit first.
  function pauseNextMutation() {
    const reached = deferred(); const resume = deferred(); let armed = true;
    env.WITH_MUTATION_LOCK = async (key, work) => {
      if (armed) { armed = false; reached.resolve(); await resume.promise; }
      return locks.run(key, work);
    };
    return { reached: reached.promise, resume: resume.resolve };
  }
  return { env, kv, account, pauseNextMutation };
}

test("an invitation revoked before a queued join commits cannot admit a new member", { timeout: 5000 }, async () => {
  const f = fixture();
  try {
    const owner = await f.account(); const guest = await f.account();
    owner.account.devices = []; await putAccount(f.env, owner.account);
    const channel = await addChannel(f.env, owner.account, "Synthetic group", undefined, true);
    const invite = await createInvite(f.env, channel, owner.account.id);
    await recordInvite(f.env, invite);
    const gate = f.pauseNextMutation();
    const response = handleJoinInvite(new Request(`https://test.invalid/account/${guest.account.id}/invites/${invite.code}`, {
      method: "POST", headers: { authorization: `Bearer ${guest.secret}` },
    }), f.env, guest.account.id, invite.code);
    await gate.reached;
    assert.equal(await revokeInvite(f.env, channel.id, invite.code), invite.code);
    gate.resume();
    const result = await response;
    assert.ok([403, 404].includes(result.status), `revoked invitation must fail admission, got ${result.status}`);
    assert.equal((await getChannel(f.env, channel.id))!.memberIds.includes(guest.account.id), false);
    assert.equal((await getAccount(f.env, guest.account.id))!.channelIds.includes(channel.id), false);
  } finally { f.kv.close(); }
});

test("a queued join cannot restore membership after a completed ban and removal", { timeout: 5000 }, async () => {
  const f = fixture();
  try {
    const owner = await f.account(); const guest = await f.account();
    owner.account.devices = []; await putAccount(f.env, owner.account);
    const channel = await addChannel(f.env, owner.account, "Synthetic group", undefined, true);
    await joinChannel(f.env, channel, guest.account);
    const invite = await createInvite(f.env, channel, owner.account.id);
    await recordInvite(f.env, invite);
    const gate = f.pauseNextMutation();
    const response = handleJoinInvite(new Request(`https://test.invalid/account/${guest.account.id}/invites/${invite.code}`, {
      method: "POST", headers: { authorization: `Bearer ${guest.secret}` },
    }), f.env, guest.account.id, invite.code);
    await gate.reached;
    const state = await getGroupState(f.env, channel.id);
    ban(state, guest.account.id); await saveGroupState(f.env, channel.id, state);
    assert.equal(await removeMember(f.env, channel, guest.account.id), true);
    gate.resume();
    const result = await response;
    assert.equal(result.status, 403, "a freshly banned account must be refused at membership commit");
    assert.equal((await getChannel(f.env, channel.id))!.memberIds.includes(guest.account.id), false);
    assert.equal((await getAccount(f.env, guest.account.id))!.channelIds.includes(channel.id), false);
  } finally { f.kv.close(); }
});

test("unblocking the last old entry preserves a concurrently added blocked owner", async () => {
  const f = fixture();
  try {
    const { account } = await f.account();
    blockOwner(account, "old-owner", "Old owner"); await putAccount(f.env, account);
    const removing = (await getAccount(f.env, account.id))!;
    const adding = (await getAccount(f.env, account.id))!;
    assert.equal(unblockOwner(removing, "old-owner"), true);
    blockOwner(adding, "new-owner", "New owner");
    await putAccount(f.env, adding); await putAccount(f.env, removing);
    assert.deepEqual((await getAccount(f.env, account.id))!.blocked?.map(entry => entry.id), ["new-owner"]);
  } finally { f.kv.close(); }
});

test("a new ban still commits when another request clears the last group-state field", async () => {
  const f = fixture();
  try {
    const { account } = await f.account(); const channelId = account.channelIds[0]!;
    const initial = await getGroupState(f.env, channelId); ban(initial, "old-member");
    await saveGroupState(f.env, channelId, initial);
    const clearing = await getGroupState(f.env, channelId);
    const adding = await getGroupState(f.env, channelId);
    assert.equal(unban(clearing, "old-member"), true); ban(adding, "new-member");
    await saveGroupState(f.env, channelId, clearing);
    assert.ok(await getChannel(f.env, channelId), "the channel itself remains live");
    await saveGroupState(f.env, channelId, adding);
    assert.deepEqual((await getGroupState(f.env, channelId)).banned, ["new-member"]);
  } finally { f.kv.close(); }
});

test("blocking an owner both leaves the group and persists the block", async () => {
  const f = fixture();
  try {
    const owner = await f.account(); const member = await f.account();
    const channel = await addChannel(f.env, owner.account, "Synthetic group", undefined, true);
    await joinChannel(f.env, channel, member.account);
    const response = await handleBlock(new Request(`https://test.invalid/account/${member.account.id}/channels/${channel.id}/block`, {
      method: "POST", headers: { authorization: `Bearer ${member.secret}` },
    }), f.env, member.account.id, channel.id);
    assert.equal(response.status, 200);
    const stored = (await getAccount(f.env, member.account.id))!;
    assert.equal(stored.channelIds.includes(channel.id), false);
    assert.equal((await getChannel(f.env, channel.id))!.memberIds.includes(member.account.id), false);
    assert.ok(stored.blocked?.some(entry => entry.id === owner.account.id), "a successful block must remain stored after leaving");
  } finally { f.kv.close(); }
});

test("creating a group persists the terms acceptance supplied with that request", async () => {
  const f = fixture();
  try {
    const owner = await f.account();
    assert.equal(owner.account.termsAcceptedAt, undefined);
    const response = await handleAddChannel(new Request(`https://test.invalid/account/${owner.account.id}/channels`, {
      method: "POST", headers: { authorization: `Bearer ${owner.secret}`, "content-type": "application/json" },
      body: JSON.stringify({ name: "Synthetic group", group: true, accept_terms: true }),
    }), f.env, owner.account.id);
    assert.equal(response.status, 200);
    const stored = (await getAccount(f.env, owner.account.id))!;
    assert.equal(stored.channelIds.length, 2);
    assert.ok(typeof stored.termsAcceptedAt === "number" && stored.termsAcceptedAt > 0, "the same successful request must persist acceptance");
  } finally { f.kv.close(); }
});

test("late storage of an older revoke-all cannot make an already revoked invitation valid again", async () => {
  const f = fixture();
  try {
    const { account } = await f.account();
    const channel = (await getChannel(f.env, account.channelIds[0]!))!;
    const older = await getGroupState(f.env, channel.id);
    const newer = await getGroupState(f.env, channel.id);
    // Both requests read before this invitation existed. Their explicit clock
    // arguments model an invitation created between the two revocations.
    const before = Date.now() - 100;
    await revokeAllInvites(f.env, older, before);
    const invite = await createInvite(f.env, channel, account.id);
    const after = invite.createdAt + 100;
    await revokeAllInvites(f.env, newer, after);
    await saveGroupState(f.env, channel.id, newer, after);
    assert.equal(await openInvite(f.env, invite.code), null, "the later watermark already revoked this invitation");
    await saveGroupState(f.env, channel.id, older, after);
    assert.equal((await getGroupState(f.env, channel.id)).invitesRevokedAt, after, "a revocation watermark must never move backwards");
    assert.equal(await openInvite(f.env, invite.code), null, "a late write must not restore access");
  } finally { f.kv.close(); }
});
