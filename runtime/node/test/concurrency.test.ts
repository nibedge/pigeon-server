import test from "node:test";
import assert from "node:assert/strict";
import { SqliteKV, EntityLocks } from "../kv-sqlite";
import { createAccount, addChannel, getAccount, getChannel, joinChannel, leaveChannel, deleteChannel, deleteAccount, putAccount, putChannel, updateAccount, createInvite, createWatch, countWatches, listChannels, deleteWatch, writeWatchState, putWatchConfig, getWatch } from "../../../src/db";
import { getGroupState, saveGroupState, recordInvite, ban, unban } from "../../../src/groups";
import type { Env } from "../../../src/types";
function fixture() { const kv = new SqliteKV(":memory:"); const locks = new EntityLocks(); const env: Env = { PIGEON_KV: kv.asNamespace(), APNS_KEY_P8: "", APNS_KEY_ID: "", APNS_TEAM_ID: "", APNS_TOPIC: "test", WITH_MUTATION_LOCK: (key, work) => locks.run(key, work) }; return { env, kv }; }
const device = (i: number) => ({ token: i.toString(16).padStart(64, "0"), env: "sandbox" as const, name: "synthetic", addedAt: Date.now() });
test("concurrent joins, exits and account channel creation retain every member/index", async () => {
 const f=fixture(); try { const owner=(await createAccount(f.env,device(1))).account; const group=await addChannel(f.env,owner,"group",undefined,true);
 const people=await Promise.all(Array.from({length:20},(_,i)=>createAccount(f.env,device(i+2)).then(r=>r.account)));
 await Promise.all(people.map(async person=>joinChannel(f.env,(await getChannel(f.env,group.id))!,person)));
 assert.equal((await getChannel(f.env,group.id))!.memberIds.length,20);
 await Promise.all(people.slice(0,10).map(async person=>leaveChannel(f.env,(await getChannel(f.env,group.id))!,person)));
 assert.deepEqual(new Set((await getChannel(f.env,group.id))!.memberIds),new Set(people.slice(10).map(p=>p.id)));
 for(const person of people)assert.equal((await getAccount(f.env,person.id))!.channelIds.includes(group.id),people.indexOf(person)>=10);
 await Promise.all(Array.from({length:10},async(_,i)=>addChannel(f.env,(await getAccount(f.env,owner.id))!,`channel${i}`)));
 assert.equal((await getAccount(f.env,owner.id))!.channelIds.length,12);
 }finally{f.kv.close();}
});

test("concurrent channel and watch creation cannot exceed their persisted account limits",async()=>{
 const f=fixture();try{const account=(await createAccount(f.env,device(1))).account;
 const channels=await Promise.allSettled(Array.from({length:105},()=>addChannel(f.env,account,"synthetic")));
 assert.equal(channels.filter(r=>r.status==="fulfilled").length,99);
 assert.equal((await listChannels(f.env,(await getAccount(f.env,account.id))!)).length,100);
 const watches=await Promise.allSettled(Array.from({length:25},()=>createWatch(f.env,account.id,{kind:"heartbeat",name:"synthetic",channelId:account.channelIds[0]!,intervalMinutes:5})));
 assert.equal(watches.filter(r=>r.status==="fulfilled").length,20);assert.equal(await countWatches(f.env,account.id),20);
 const old=(watches.find(r=>r.status==="fulfilled") as PromiseFulfilledResult<Awaited<ReturnType<typeof createWatch>>>).value;
 await deleteWatch(f.env,old);await assert.rejects(writeWatchState(f.env,old,Date.now()+300000));await assert.rejects(putWatchConfig(f.env,old));assert.equal(await getWatch(f.env,old.id),null);
 }finally{f.kv.close();}
});
test("concurrent preference edits merge, and stale writes cannot resurrect deleted records",async()=>{
 const f=fixture();try{const account=(await createAccount(f.env,device(1))).account;
 const first=(await getAccount(f.env,account.id))!,second=(await getAccount(f.env,account.id))!;
 first.prefs={aliases:{one:"first"}};second.prefs={aliases:{two:"second"}};
 await Promise.all([putAccount(f.env,first),putAccount(f.env,second)]);
 assert.deepEqual((await getAccount(f.env,account.id))!.prefs?.aliases,{one:"first",two:"second"});
 await Promise.all(Array.from({length:20},async(_,i)=>updateAccount(f.env,(await getAccount(f.env,account.id))!,a=>{a.prefs??={};a.prefs.aliases??={};a.prefs.aliases[`k${i}`]=String(i);})));assert.equal(Object.keys((await getAccount(f.env,account.id))!.prefs!.aliases!).length,22);
 const stale=(await getAccount(f.env,account.id))!;const channel=(await getChannel(f.env,stale.channelIds[0]!))!;const staleChannel=(await getChannel(f.env,channel.id))!;
 await deleteChannel(f.env,channel);staleChannel.name="stale";await assert.rejects(putChannel(f.env,staleChannel));assert.equal(await getChannel(f.env,channel.id),null);
 await deleteAccount(f.env,(await getAccount(f.env,account.id))!);stale.name="stale";await assert.rejects(putAccount(f.env,stale));assert.equal(await getAccount(f.env,account.id),null);
 }finally{f.kv.close();}
});
test("simultaneous group invitations and ban changes preserve unrelated state",async()=>{
 const f=fixture();try{const account=(await createAccount(f.env,device(1))).account;const channel=(await getChannel(f.env,account.channelIds[0]!))!;
 const invitations=await Promise.all(Array.from({length:20},()=>createInvite(f.env,channel,account.id)));
 await Promise.all(invitations.map(invite=>recordInvite(f.env,invite)));
 assert.equal((await getGroupState(f.env,channel.id)).invites?.length,20);
 const one=await getGroupState(f.env,channel.id),two=await getGroupState(f.env,channel.id);ban(one,"member-one");ban(two,"member-two");await Promise.all([saveGroupState(f.env,channel.id,one),saveGroupState(f.env,channel.id,two)]);
 assert.deepEqual(new Set((await getGroupState(f.env,channel.id)).banned),new Set(["member-one","member-two"]));
 const three=await getGroupState(f.env,channel.id),four=await getGroupState(f.env,channel.id);unban(three,"member-one");ban(four,"member-three");await Promise.all([saveGroupState(f.env,channel.id,three),saveGroupState(f.env,channel.id,four)]);assert.deepEqual(new Set((await getGroupState(f.env,channel.id)).banned),new Set(["member-two","member-three"]));
 }finally{f.kv.close();}
});
