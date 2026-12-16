import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import net from "node:net";
import { isMainModule } from "../entrypoint";
const runtimeDirectory=fileURLToPath(new URL("../",import.meta.url).toString());

test("real symlink CLI entries execute admin/backup and start the review server",async()=>{
 const parent=join(runtimeDirectory,".test-build");mkdirSync(parent,{recursive:true});const directory=mkdtempSync(join(parent,"entrypoint-"));const release=join(directory,"release"),current=join(directory,"current");mkdirSync(release);symlinkSync(release,current,"dir");
 let child:ReturnType<typeof spawn>|undefined;let exited:Promise<unknown>|undefined;
 try{
  await build({entryPoints:["server.ts","admin.ts","backup.ts"].map(p=>join(runtimeDirectory,p)),outdir:release,outExtension:{".js":".mjs"},bundle:true,platform:"node",target:"node24",format:"esm",packages:"external",logLevel:"silent"});
  assert.equal(isMainModule(new URL(`file://${join(release,"admin.mjs")}`).href,join(current,"admin.mjs")),true);assert.equal(isMainModule(import.meta.url,join(directory,"missing")),false);
  const admin=spawnSync(process.execPath,[join(current,"admin.mjs"),"--help"],{encoding:"utf8",env:{PATH:dirname(process.execPath)}});assert.equal(admin.status,0,admin.stderr);assert.match(admin.stdout,/Pigeon local administrator CLI/);
  const backups=join(directory,"empty-backups");mkdirSync(backups);const backup=spawnSync(process.execPath,[join(current,"backup.mjs"),"prune",backups],{encoding:"utf8",env:{PATH:dirname(process.execPath)}});assert.equal(backup.status,0,backup.stderr);assert.deepEqual(JSON.parse(backup.stdout),{removed:0});
  const preload=join(directory,"no-outbound.mjs");writeFileSync(preload,'import http2 from "node:http2"; import https from "node:https"; import http from "node:http"; const reject=()=>{console.error(new Error("https://synthetic.example/PRIVATE-MESSAGE?token=SECRET-CLI-TEST"));throw new Error("Synthetic test forbids external transport")}; http2.connect=reject;https.request=reject;http.request=reject;globalThis.fetch=reject;');
  const probe=net.createServer();await new Promise<void>(resolve=>probe.listen(0,"127.0.0.1",resolve));const address=probe.address();assert.ok(address&&typeof address!=="string");const port=address.port;await new Promise<void>(resolve=>probe.close(()=>resolve()));
  const privateKey=generateKeyPairSync("ec",{namedCurve:"prime256v1",privateKeyEncoding:{type:"pkcs8",format:"pem"},publicKeyEncoding:{type:"spki",format:"pem"}}).privateKey;
  const apns=join(directory,"synthetic-apns.p8"),audit=join(directory,"synthetic-audit.key"),data=join(directory,"synthetic-data.key");for(const [file,value] of [[apns,privateKey],[audit,randomBytes(32)],[data,randomBytes(32)]] as const)writeFileSync(file,value,{mode:0o600});
  let stderr="";child=spawn(process.execPath,["--import",preload,join(current,"server.mjs")],{env:{PATH:dirname(process.execPath),PIGEON_MODE:"review",PIGEON_REGISTRATION_ENABLED:"false",PIGEON_PORT:String(port),PIGEON_DATA_DIR:join(directory,"data"),PIGEON_LEDGER_DIR:join(directory,"ledger"),PIGEON_PUBLIC_ORIGIN:"https://pigeon.example",PIGEON_APNS_KEY_FILE:apns,PIGEON_AUDIT_KEY_FILE:audit,PIGEON_DATA_KEY_FILE:data,APNS_KEY_ID:"SYNTHETIC1",APNS_TEAM_ID:"SYNTHETIC2",APNS_TOPIC:"test.synthetic"},stdio:["ignore","pipe","pipe"]});exited=once(child,"exit");child.stderr!.on("data",chunk=>{stderr=(stderr+String(chunk)).slice(-4096);});
  let healthy=false;for(let i=0;i<150;i++){if(child.exitCode!==null)throw Error(`CLI exited before listening: ${stderr}`);try{const response=await fetch(`http://127.0.0.1:${port}/healthz`,{signal:AbortSignal.timeout(100)});const body=await response.json() as any;if(response.status===200){assert.equal(body.mode,"review");assert.equal(body.registration_enabled,false);healthy=true;break;}}catch{}await new Promise(resolve=>setTimeout(resolve,20));}
  assert.equal(healthy,true,stderr);child.kill("SIGTERM");const result=await exited as [number|null,string|null];assert.equal(result[0],0,stderr);assert.match(stderr,/application\.console/);assert.doesNotMatch(stderr,/SECRET-CLI-TEST|PRIVATE-MESSAGE|synthetic\.example/);child=undefined;
 }finally{if(child){child.kill("SIGKILL");await exited;}rmSync(directory,{recursive:true,force:true});}
});
