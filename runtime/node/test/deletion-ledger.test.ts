import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync, writeFileSync, unlinkSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomBytes } from "node:crypto";
import Database from "better-sqlite3";
import { DeletionLedger } from "../deletion-ledger";
import { AuditStore } from "../audit-store";
import { SqliteKV } from "../kv-sqlite";
import { SecurityService } from "../security-service";
import { createBackup, restoreBackup } from "../backup";
import { createAccount, getAccount, getChannel } from "../../../src/db";
import type { Env } from "../../../src/types";
test("deletion journal encrypts, survives reopen, and detects removed/tampered records",async()=>{
 const dir=mkdtempSync(join(tmpdir(),"pigeon-ledger-test-"));const key=randomBytes(32);let now=Date.parse("2026-11-20T00:00:00Z");let ledger=new DeletionLedger(dir,key,()=>now);const day=join(dir,"deletions-2026-11-20.enc");
 try{await ledger.record({accountId:"synthetic-account",deletedAt:now});await ledger.record({accountId:"second-account",deletedAt:now+1});assert.equal(readFileSync(day).includes(Buffer.from("synthetic-account")),false);ledger.close();ledger=new DeletionLedger(dir,key,()=>now,true);assert.equal(ledger.entries(now).length,2);
 const bytes=readFileSync(day);writeFileSync(day,bytes.toString().split("\n")[0]+"\n",{mode:0o600});assert.throws(()=>ledger.entries(now),/truncated/);writeFileSync(day,bytes,{mode:0o600});unlinkSync(day);assert.throws(()=>ledger.entries(now),/missing/);writeFileSync(day,bytes,{mode:0o600});
 now=Date.parse("2027-05-23T00:00:00Z");assert.equal(ledger.purgeExpired(),1);assert.throws(()=>ledger.entries(Date.parse("2026-11-20T00:00:00Z")),/coverage/);
 }finally{ledger.close();rmSync(dir,{recursive:true,force:true});}
});
test("old business snapshots cannot restore an account deleted in the independent journal",async()=>{
 const dir=mkdtempSync(join(tmpdir(),"pigeon-restore-test-"));const data=join(dir,"data");let now=Date.now()-10000;const dataKey=randomBytes(32),backupKey=randomBytes(32);const ledger=new DeletionLedger(join(dir,"independent-ledger"),dataKey,()=>now);
 const kv=new SqliteKV(join(data,"business.sqlite"));const audit=new AuditStore(join(data,"audit.sqlite"),randomBytes(32));const security=new SecurityService({filename:join(data,"security.sqlite"),encryptionKey:dataKey,audit:(e,c)=>audit.append(e,c),origin:"https://pigeon.example",registrationEnabled:false,clock:()=>now,recordDeletion:e=>ledger.record(e)});
 const env:Env={PIGEON_KV:kv.asNamespace(),APNS_KEY_P8:"",APNS_KEY_ID:"",APNS_TEAM_ID:"",APNS_TOPIC:"test"};
 try{const {account}=await createAccount(env,{token:"0".repeat(64),env:"sandbox",name:"synthetic",addedAt:now});const channel=(await getChannel(env,account.channelIds[0]!))!;
 security.db.prepare("INSERT INTO identities(account_id,phone_hash,phone,verified_at,policy_version,receipt) VALUES(?,?,?,?,?,?)").run(account.id,"synthetic-hash","synthetic-sealed-placeholder",now,"test","test");
 now+=1000;const snapshotAt=now;const file=join(dir,"backup.enc");await createBackup(data,file,backupKey,snapshotAt);now+=1000;await security.deleteIdentity(account.id);
 const target=join(dir,"restored");await restoreBackup(file,target,backupKey,{ledger});assert.equal(existsSync(join(target,"RESTORE_REVIEW_REQUIRED")),true);const restored=new SqliteKV(join(target,"business.sqlite"));
 try{assert.equal(await getAccount({...env,PIGEON_KV:restored.asNamespace()},account.id),null);assert.equal(await restored.get("ch:"+channel.key),null);}finally{restored.close();}
 const s=new Database(join(target,"security.sqlite"),{readonly:true});try{assert.equal((s.prepare("SELECT suspended FROM identities WHERE account_id=?").get(account.id) as {suspended:number}).suspended,1);assert.ok((s.prepare("SELECT deleted_at FROM identities WHERE account_id=?").get(account.id) as {deleted_at:number}).deleted_at);}finally{s.close();}
 const result=JSON.parse(readFileSync(join(target,"deletion-reconciliation.json"),"utf8"));assert.equal(result.deletedAccounts,1);assert.equal(JSON.stringify(result).includes(account.id),false);
 }finally{security.close();audit.close();kv.close();ledger.close();rmSync(dir,{recursive:true,force:true});}
});
