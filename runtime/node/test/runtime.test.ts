import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { createRuntime } from "../server";
import { Scheduler } from "../scheduler";
import type { RuntimeConfig } from "../config";
import type { SecurityServices, SecurityEvent, SecurityContext } from "../../../src/security";
import { createAccount, getChannel } from "../../../src/db";
const signingKey=generateKeyPairSync("ec",{namedCurve:"prime256v1",privateKeyEncoding:{type:"pkcs8",format:"pem"},publicKeyEncoding:{type:"spki",format:"pem"}}).privateKey;
function config(directory:string, extra:Partial<RuntimeConfig>={}):RuntimeConfig{return{bindHost:"127.0.0.1",port:0,publicOrigin:"https://pigeon.example",dataDir:join(directory,"data"),ledgerDir:join(directory,"ledger"),mode:"review",registrationEnabled:false,identityVerificationEnabled:false,groupsEnabled:false,reviewAllowlist:[],trustLocalProxy:true,forbiddenAddresses:[],apnsKey:signingKey,apnsKeyId:"TESTKEY123",apnsTeamId:"TESTTEAM12",apnsTopic:"test.pigeon",auditKey:randomBytes(32),dataKey:randomBytes(32),gitCommit:"synthetic-test",smsDailyLimit:0,smsMonthlyLimit:0,...extra};}
function security(events:{event:SecurityEvent;context?:SecurityContext}[],rejectPublication:()=>boolean):SecurityServices{return{
 groupsEnabled:true,createAnonymousAccount:async()=>{},cancelAccountCreation:async()=>{},handleIdentityRequest:async()=>new Response(null,{status:503}),assertGroupAccess:async()=>true,
 audit:async(event,context)=>{if(rejectPublication()&&event.action === "message.publish")throw Error("synthetic audit failure");events.push({event,context});},
 registration:async()=>new Response(null,{status:503}),cancelRegistration:async()=>{},bindIdentity:async()=>{},identityStatus:async()=>({verified:true,suspended:false,accountKnown:true,lifecycle:"active"}),deleteIdentity:async()=>{},storeReport:async()=>{},reportsFor:async()=>[],appealReport:async()=>false,handleRequest:async()=>null,assertPublishing:async()=>true,
};}
const origin=(runtime:ReturnType<typeof createRuntime>)=>{const address=runtime.server.address();assert.ok(address&&typeof address!=="string");return`http://127.0.0.1:${address.port}`;};
test("real Node ingress stays in review, ignores forged CF headers, and persists state across restart",async()=>{
 const dir=mkdtempSync(join(tmpdir(),"pigeon-http-test-"));const c=config(dir);let runtime=createRuntime(c,{startScheduler:false,transport:{fetch:async()=>{throw Error("unexpected APNs");},close:async()=>{}}});
 try{await runtime.listen();let base=origin(runtime);const health=await fetch(base+"/healthz");assert.deepEqual(await health.json(),{status:"ok",mode:"review",registration_enabled:false,identity_verification_enabled:false,groups_enabled:false,region:"mainland"});
 const blocked=await fetch(base+"/account",{method:"POST",headers:{"cf-connecting-ip":"8.8.8.8","content-type":"application/json"},body:"{}"});assert.equal(blocked.status,503);
 await runtime.kv.put("synthetic:persist","value");await runtime.close();runtime=createRuntime(c,{startScheduler:false,transport:{fetch:async()=>{throw Error("unexpected APNs");},close:async()=>{}}});await runtime.listen();base=origin(runtime);assert.equal(await runtime.kv.get("synthetic:persist"),"value");
 const caps=await fetch(base+"/service-capabilities");assert.equal(caps.status,200);assert.equal((await caps.json() as any).data.registration_enabled,false);
 }finally{await runtime.close();rmSync(dir,{recursive:true,force:true});}
});
test("HTTP publication preserves ciphertext, audits trusted ingress, and refuses delivery on audit failure",async()=>{
 const dir=mkdtempSync(join(tmpdir(),"pigeon-http-push-test-"));const events:{event:SecurityEvent;context?:SecurityContext}[]=[];let reject=false;const payloads:unknown[]=[];
 const runtime=createRuntime(config(dir,{reviewAllowlist:["8.8.8.8"]}),{security:security(events,()=>reject),startScheduler:false,transport:{fetch:(async(_input,init)=>{payloads.push(JSON.parse(String(init?.body)));return new Response(null,{status:200});}) as typeof fetch,close:async()=>{}}});
 try{await runtime.listen();const base=origin(runtime);const {account}=await createAccount(runtime.env,{token:"0".repeat(64),env:"sandbox",name:"synthetic",addedAt:Date.now()});const channel=(await getChannel(runtime.env,account.channelIds[0]!))!;
 const headers={"x-pigeon-client-ip":"8.8.8.8","x-pigeon-client-port":"41321","cf-connecting-ip":"1.1.1.1","content-type":"application/json"};
 const published=await fetch(base+"/push",{method:"POST",headers,body:JSON.stringify({device_key:channel.key,ciphertext:"c3ludGhldGljLWNpcGhlcg==",iv:"aXZpdml2aXZpdml2",id:"synthetic-message"})});assert.equal(published.status,200,await published.clone().text());assert.equal(payloads.length,1);assert.equal((payloads[0] as any).ciphertext,"c3ludGhldGljLWNpcGhlcg==");assert.ok(events.some(e=>e.context?.sourceIp==="8.8.8.8"&&e.context.sourcePort===41321));assert.equal(JSON.stringify(events).includes(channel.key),false);assert.equal(JSON.stringify(events).includes("c3ludGhldGlj"),false);
 reject=true;const failed=await fetch(base+"/push",{method:"POST",headers,body:JSON.stringify({device_key:channel.key,body:"synthetic message",id:"second-message"})});assert.equal(failed.status,503);assert.equal(payloads.length,1);
 const tooBig=await fetch(base+"/account",{method:"POST",headers,body:"x".repeat(1024*1024+1)});assert.equal(tooBig.status,413);assert.equal((await fetch(base+"/healthz")).status,200);
 }finally{await runtime.close();rmSync(dir,{recursive:true,force:true});}
});
test("restored databases cannot start in production while quarantine is present",()=>{
 const dir=mkdtempSync(join(tmpdir(),"pigeon-quarantine-test-"));try{const c=config(dir,{mode:"production",dataDir:dir});writeFileSync(join(dir,"RESTORE_REVIEW_REQUIRED"),"review");assert.throws(()=>createRuntime(c),/review/);}finally{rmSync(dir,{recursive:true,force:true});}
});
test("scheduler does not overlap running jobs or spin on failures",async()=>{
 let now=Date.parse("2026-11-20T00:00:00Z"),runs=0,failures=0;let release!:()=>void;const gate=new Promise<void>(resolve=>{release=resolve;});
 const scheduler=new Scheduler({scheduled:async()=>{runs++;await gate;throw Error("synthetic");}},{} as any,()=>{failures++;},()=>now);
 await scheduler.tick();await scheduler.tick();assert.equal(runs,2);now+=300_000;await scheduler.tick();assert.equal(runs,2);release();await scheduler.stop();assert.equal(failures,2);await scheduler.tick();await scheduler.stop();assert.equal(runs,4);await scheduler.tick();assert.equal(runs,4);
});
