import { createCipheriv, createHash, randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { startTestDatabase, type TestDatabase } from '../../../packages/database/tests/postgres.js';
import { withOrgTransaction } from '../../../packages/database/src/transactions.js';
import { FeishuCardCallbacks } from '../../../packages/push/src/feishu-card-callbacks.js';
import { DigestCardService } from '../../../packages/work/src/digest-cards.js';
import { MemberDigestService, type PrivateChannel } from '../../../packages/push/src/member-digests.js';
import { runPushCycle } from '../../../packages/push/src/service.js';
import { createApplication } from '../src/application.js';
import type { FeishuCallbackConfig } from '../../../packages/push/src/feishu-callback-protocol.js';

let db:TestDatabase;let app:INestApplication;let base:string;let org:string;let member:string;let otherOrg:string;let otherMember:string;let config:FeishuCallbackConfig;let delivery:string;
const now=new Date('2026-11-13T15:30:00Z');const date='2026-11-13';
const cards=new DigestCardService();
const sent:unknown[]=[];
const channel:PrivateChannel={appId:'cli_acme',async lookupEmails(){return new Map([['staff@example.com','ou_staff']]);},async send(card){sent.push(card);return {status:'sent',externalMessageId:'om_private'};}};
function values(card:unknown):Record<string,unknown>[] {const result:Record<string,unknown>[]=[];const visit=(v:unknown)=>{if(!v||typeof v!=='object')return;if(Array.isArray(v)){v.forEach(visit);return;}const o=v as Record<string,unknown>;if(o.kind==='digest')result.push(o);Object.values(o).forEach(visit);};visit(card);return result;}
const button=(card:unknown,action:string)=>values(card).find(value=>value.action===action)!;
const actor=()=>({orgId:org,memberId:member,departmentId:null,grants:[]});
function body(value:unknown,eventId=randomUUID()) {return {schema:'2.0',header:{event_id:eventId,event_type:'card.action.trigger',token:config.verificationToken,app_id:config.appId,tenant_key:config.tenantKey},event:{operator:{open_id:'ou_staff',tenant_key:config.tenantKey},context:{open_message_id:'om_private'},action:{tag:'button',value}}};}
async function post(value:unknown,options:{encrypt?:boolean;signature?:boolean;raw?:string;timestamp?:string}={}){
 let raw=options.raw??JSON.stringify(value);
 if(options.encrypt){const iv=Buffer.alloc(16,3);const cipher=createCipheriv('aes-256-cbc',createHash('sha256').update(config.encryptKey).digest(),iv);raw=JSON.stringify({encrypt:Buffer.concat([iv,cipher.update(raw),cipher.final()]).toString('base64')});}
 const timestamp=options.timestamp??String(now.getTime()/1000);const nonce='test_nonce';const headers:Record<string,string>={'content-type':'application/json'};
 if(options.signature!==false)Object.assign(headers,{'x-lark-request-timestamp':timestamp,'x-lark-request-nonce':nonce,'x-lark-signature':createHash('sha256').update(timestamp+nonce+config.encryptKey).update(raw).digest('hex')});
 const response=await fetch(`${base}/hooks/feishu/card`,{method:'POST',headers,body:raw});return {status:response.status,body:await response.json() as { toast: { type: string; content: string }; card: { type: string; data: unknown } },headers:response.headers};
}
async function counts(){return (await db.owner.query("SELECT (SELECT count(*)::int FROM boss.feishu_card_receipts) AS receipts,(SELECT count(*)::int FROM boss.audit_events WHERE action IN ('digest.confirmed','digest.todo_updated')) AS audits")).rows[0];}
async function digest(){return (await db.owner.query('SELECT status,todo,todo_edited FROM boss.daily_digests WHERE member_id=$1',[member])).rows[0]!;}
beforeAll(async()=>{
 db=await startTestDatabase();org=(await db.owner.query("INSERT INTO boss.orgs(name) VALUES('Acme') RETURNING id")).rows[0].id;otherOrg=(await db.owner.query("INSERT INTO boss.orgs(name) VALUES('Other') RETURNING id")).rows[0].id;
 for(const [orgId,name] of [[org,'staff'],[otherOrg,'other']]){const id=(await db.owner.query("INSERT INTO boss.members(org_id,kind,name,email) VALUES($1,'human',$2,$3) RETURNING id",[orgId,name,`${name}@example.com`])).rows[0].id;if(orgId===org)member=id;else otherMember=id;}
 config={orgId:org,appId:'cli_acme',tenantKey:'tenant_acme',verificationToken:'test-verification-token',encryptKey:'test-encrypt-key'};
 app=await createApplication({probes:{database:async()=>'ok',redis:async()=>'ok',worker:async()=>'ok'},feishuCallbacks:new FeishuCardCallbacks(db.runtime,config,cards,'https://boss.example.com',()=>now)});
 await app.listen(0,'127.0.0.1');base=`http://127.0.0.1:${(app.getHttpServer().address() as {port:number}).port}`;
});
afterAll(async()=>{await app?.close();await db?.close();});
beforeEach(async()=>{
 sent.length=0;await db.owner.query('DELETE FROM boss.feishu_card_receipts');await db.owner.query('DELETE FROM boss.push_outbox');await db.owner.query('DELETE FROM boss.audit_events');await db.owner.query('DELETE FROM boss.tasks');await db.owner.query('DELETE FROM boss.daily_digests');await db.owner.query('DELETE FROM boss.usage_daily');await db.owner.query('DELETE FROM boss.member_channels');
 await db.owner.query("UPDATE boss.members SET status='active',email='staff@example.com' WHERE id=$1",[member]);
 await db.owner.query("INSERT INTO boss.daily_digests(org_id,member_id,local_date,summary,todo,source,pipeline_version,generated_at) VALUES($1,$2,$3,'RAW SUMMARY MUST STAY PRIVATE',$4,'rules','v1',$5)",[org,member,date,JSON.stringify({done:[{text:'Public task',tag:'Acme'}],doing:[],next:[{text:'Next item',tag:'Keep tag'}]}),now]);
 await db.owner.query("INSERT INTO boss.tasks(org_id,member_id,local_date,group_key,title,project,status,started_at,ended_at) VALUES($1,$2,$3,'t','Public task','Acme','done',$4,$4)",[org,member,date,now]);
 await db.owner.query("INSERT INTO boss.usage_daily(org_id,member_id,local_date,tool,model,project,input,output,cache_read,cache_write,cost_minor,sessions) VALUES($1,$2,$3,'codex','example','Acme',100,0,0,0,1,1)",[org,member,date]);
 const service=new MemberDigestService(db.runtime,channel,{orgId:org,read:(client,actor,date)=>cards.read(client,actor,date)});
 await service.sync({...actor(),grants:[{role:'system_admin',scope:{kind:'org'}}]});await runPushCycle(db.runtime,null,'https://boss.example.com',now,service);
 delivery=(await db.owner.query('SELECT id FROM boss.push_outbox')).rows[0].id;
 expect(sent).toHaveLength(1);expect(button(sent[0],'confirm')).toMatchObject({outboxId:delivery,revision:expect.any(String)});
});

describe('signed Feishu card callbacks with PostgreSQL',()=>{
 it('accepts real-provider Go timestamps and rejects stale or future ones before business writes',async()=>{
  for(const timestamp of ['2026-11-13 23:24:59 +0800 CST m=+1.1','2026-11-13 23:35:01 +0800 CST m=+1.1']) {
   expect((await post(body(button(sent[0],'confirm')),{encrypt:true,timestamp})).status).toBe(401);
  }
  expect(await counts()).toEqual({receipts:0,audits:0});
  const result=await post(body(button(sent[0],'confirm')),{encrypt:true,timestamp:'2026-11-13 23:30:00.000000001 +0800 CST m=+163751.523408801'});
  expect(result.status).toBe(200);expect(result.body.toast.type).toBe('success');
  expect(await digest()).toMatchObject({status:'confirmed'});expect(await counts()).toEqual({receipts:1,audits:1});
 });
 it('answers encrypted setup challenges, requires signed action callbacks and never caches responses',async()=>{
  expect(await post({type:'url_verification',token:config.verificationToken,challenge:'abc'},{encrypt:true,signature:false})).toMatchObject({status:200,body:{challenge:'abc'}});
  const unsigned=await post(body(button(sent[0],'confirm')),{signature:false});expect(unsigned.status).toBe(401);
  const result=await post(body(button(sent[0],'confirm')),{encrypt:true});expect(result.status).toBe(200);expect(result.headers.get('cache-control')).toBe('no-store');expect(result.body.toast.type).toBe('success');expect(result.body.card.type).toBe('raw');expect(JSON.stringify(result.body)).toContain('已确认');expect(JSON.stringify(result.body)).not.toContain('RAW SUMMARY');
  expect(await digest()).toMatchObject({status:'confirmed'});expect(await counts()).toEqual({receipts:1,audits:1});
 });
 it('edits all three lists inline, preserves unchanged tags and requires explicit confirmation after saving',async()=>{
  const edit=await post(body(button(sent[0],'edit')));expect(edit.body.toast.type).toBe('info');expect(JSON.stringify(edit.body.card)).toContain('multiline_text');expect(await counts()).toEqual({receipts:1,audits:0});
  const save=body(button(edit.body.card,'save'));Object.assign(save.event.action,{form_value:{done:'Public task\nNew item',doing:'In progress',next:'Next item'}});
  const saved=await post(save);expect(saved.body.toast.type).toBe('success');expect(await digest()).toMatchObject({status:'draft',todo_edited:true,todo:{done:[{text:'Public task',tag:'Acme'},{text:'New item',tag:''}],doing:[{text:'In progress',tag:''}],next:[{text:'Next item',tag:'Keep tag'}]}});
  expect((await post(body(button(saved.body.card,'confirm')))).body.toast.type).toBe('success');expect(await counts()).toEqual({receipts:3,audits:2});
 });
 it('preserves the stored ToDo when task project names change before inline editing',async()=>{
  await db.owner.query('UPDATE boss.tasks SET project=$1',['长'.repeat(31)]);
  const refreshed=await post(body(button(sent[0],'edit')));
  const edit=await post(body(button(refreshed.body.card,'edit')));
  const save=body(button(edit.body.card,'save'));Object.assign(save.event.action,{form_value:{done:'Public task',doing:'',next:'Next item'}});
  expect((await post(save)).body.toast.type).toBe('success');
  expect((await digest()).todo.done[0].tag).toBe('Acme');
 });
 it('confirms the exact stored ranked ToDo shown on the web, even when task order differs',async()=>{
  await db.owner.query("UPDATE boss.daily_digests SET todo=jsonb_set(todo,'{done}','[{\"text\":\"Stored ranked task\",\"tag\":\"ranked\"}]')");
  const refreshed=await post(body(button(sent[0],'confirm')));
  expect(JSON.stringify(refreshed.body.card)).toContain('Stored ranked task');
  expect(JSON.stringify(refreshed.body.card)).not.toContain('Public task');
  const result=await post(body(button(refreshed.body.card,'confirm')));expect(result.body.toast.type).toBe('success');
  expect((await digest()).todo.done).toEqual([{text:'Stored ranked task',tag:'ranked'}]);
 });
 it('cancels inline edits without writing the digest',async()=>{const edit=await post(body(button(sent[0],'edit')));const result=await post(body(button(edit.body.card,'cancel')));expect(result.status).toBe(200);expect(button(result.body.card,'confirm')).toBeDefined();expect(await counts()).toEqual({receipts:2,audits:0});});
 it('processes concurrent duplicate deliveries once and rejects event ID reuse with changed actions',async()=>{
  const event=body(button(sent[0],'confirm'));const results=await Promise.all([post(event),post(event),post(event,{encrypt:true})]);expect(results.map(x=>x.status)).toEqual([200,200,200]);expect(await counts()).toEqual({receipts:1,audits:1});
  event.event.action.value=button(sent[0],'edit');expect((await post(event)).status).toBe(409);expect(await counts()).toEqual({receipts:1,audits:1});
 });
 it('refreshes stale cards after a web edit, then accepts the current revision',async()=>{
  await db.owner.query("UPDATE boss.daily_digests SET todo_edited=true,todo=jsonb_set(todo,'{done}', '[{\"text\":\"New web edit\",\"tag\":\"\"}]') WHERE member_id=$1",[member]);
  const stale=await post(body(button(sent[0],'confirm')));expect(stale.body.toast.type).toBe('warning');expect(JSON.stringify(stale.body.card)).toContain('New web edit');expect(await digest()).toMatchObject({status:'draft'});
  expect((await post(body(button(stale.body.card,'confirm')))).body.toast.type).toBe('success');
 });
 it('shows the confirmed state after a web confirmation and does not repeat the audit',async()=>{
  await db.owner.query("UPDATE boss.daily_digests SET status='confirmed' WHERE member_id=$1",[member]);const result=await post(body(button(sent[0],'confirm')));expect(JSON.stringify(result.body)).toContain('已确认');expect(button(result.body.card,'confirm')).toBeUndefined();expect(await counts()).toEqual({receipts:1,audits:0});
 });
 it('rejects malformed form fields, too many lines, long items and unknown fields without partial updates',async()=>{
  const edit=await post(body(button(sent[0],'edit')));
  for(const form of [{done:'x',doing:''},{done:Array(6).fill('x').join('\n'),doing:'',next:''},{done:'x'.repeat(61),doing:'',next:''},{done:7,doing:'',next:''},{done:'x',doing:'',next:'',secret:'bad'}]){const event=body(button(edit.body.card,'save'));Object.assign(event.event.action,{form_value:form});const result=await post(event);expect(result.status).toBe(200);expect(result.body.toast.type).toBe('warning');}
  expect(await digest()).toMatchObject({status:'draft',todo_edited:false});expect((await counts()).audits).toBe(0);
 });
 it('excludes newly private tasks and blocks inline edits that could overwrite private todo',async()=>{
  const edit=await post(body(button(sent[0],'edit')));await db.owner.query("UPDATE boss.tasks SET private=true,title='PRIVATE TASK'");await db.owner.query("UPDATE boss.daily_digests SET todo_edited=true,todo='{\"done\":[{\"text\":\"PRIVATE TODO\",\"tag\":\"secret\"}],\"doing\":[],\"next\":[]}'");
  const stale=await post(body(button(edit.body.card,'save')));expect(stale.body.toast.type).toBe('warning');expect(JSON.stringify(stale.body)).not.toMatch(/PRIVATE TASK|PRIVATE TODO|RAW SUMMARY/);
  const current=button(stale.body.card,'edit');const blocked=await post(body(current));expect(blocked.body.toast.type).toBe('warning');expect(JSON.stringify(blocked.body)).not.toContain('multiline_text');expect(await digest()).toMatchObject({todo_edited:true,todo:{done:[{text:'PRIVATE TODO',tag:'secret'}]}});
 });
 it.each(['operator','message','app','tenant','operatorTenant','recipient','recipientApp','email','disabled','binding','unverified','channel','pending','foreign','missing','expired'])('denies %s changes and leaves all business state untouched',async(field)=>{
  const event=body(button(sent[0],'confirm'));
  if(field==='operator')event.event.operator.open_id='ou_attacker';if(field==='message')event.event.context.open_message_id='om_forwarded';if(field==='app')event.header.app_id='cli_other';if(field==='tenant')event.header.tenant_key='other';if(field==='operatorTenant')event.event.operator.tenant_key='other';
  if(field==='recipient')await db.owner.query("UPDATE boss.push_outbox SET recipient='ou_other'");if(field==='recipientApp')await db.owner.query("UPDATE boss.push_outbox SET recipient_app_id='cli_other'");if(field==='email')await db.owner.query("UPDATE boss.members SET email='new@example.com' WHERE id=$1",[member]);if(field==='disabled')await db.owner.query("UPDATE boss.members SET status='disabled' WHERE id=$1",[member]);if(field==='binding')await db.owner.query("UPDATE boss.member_channels SET external_user_id='ou_new'");if(field==='unverified')await db.owner.query('UPDATE boss.member_channels SET external_user_id=NULL,verified_at=NULL');if(field==='channel')await db.owner.query("UPDATE boss.push_outbox SET kind='test'");if(field==='pending')await db.owner.query("UPDATE boss.push_outbox SET status='pending'");if(field==='foreign')await db.owner.query('UPDATE boss.push_outbox SET org_id=$1,recipient_member_id=$2',[otherOrg,otherMember]);if(field==='missing')event.event.action.value={...button(sent[0],'confirm'),outboxId:randomUUID()};if(field==='expired')await db.owner.query("UPDATE boss.push_outbox SET created_at=$1",[new Date(now.getTime()-15*86400000)]);
  expect([401,404]).toContain((await post(event)).status);expect(await digest()).toMatchObject({status:'draft'});expect(await counts()).toEqual({receipts:0,audits:0});
 });
 it('rechecks bindings for replays and protects receipts with forced RLS and append-only runtime grants',async()=>{
  const event=body(button(sent[0],'confirm'));await post(event);await db.owner.query("UPDATE boss.members SET status='disabled' WHERE id=$1",[member]);expect((await post(event)).status).toBe(404);
  expect(await withOrgTransaction(db.runtime,{orgId:otherOrg},async({client})=>(await client.query('SELECT * FROM boss.feishu_card_receipts')).rows)).toEqual([]);
  await expect(withOrgTransaction(db.runtime,{orgId:otherOrg},({client})=>client.query("INSERT INTO boss.feishu_card_receipts(org_id,app_id,event_id,request_hash) VALUES($1,'cli_acme','forged',$2)",[org,'a'.repeat(64)]))).rejects.toThrow(/row-level security/);
  for(const sql of ['UPDATE boss.feishu_card_receipts SET event_id=event_id','DELETE FROM boss.feishu_card_receipts'])await expect(withOrgTransaction(db.runtime,{orgId:org},({client})=>client.query(sql))).rejects.toThrow(/permission denied/);
 });
 it('returns promptly when a concurrent digest update holds the lock and records no receipt',async()=>{
  const lock=await db.owner.connect();try{await lock.query('BEGIN');await lock.query('SELECT pg_advisory_xact_lock(hashtext($1))',[`digest:${member}:${date}`]);const started=Date.now();const result=await post(body(button(sent[0],'confirm')));expect(result.status).toBe(200);expect(result.body.toast.type).toBe('warning');expect(Date.now()-started).toBeLessThan(2500);expect(await counts()).toEqual({receipts:0,audits:0});}finally{await lock.query('ROLLBACK');lock.release();}
 });
 it('rolls back the receipt, digest and audit when the domain operation fails, then accepts a retry',async()=>{
  const event=body(button(sent[0],'confirm'));
  const failed=new FeishuCardCallbacks(db.runtime,config,{async interact(...args){await cards.interact(...args);throw new Error('sensitive provider data');}},null,()=>now);
  const raw=Buffer.from(JSON.stringify(event));const timestamp=String(now.getTime()/1000);const nonce='nonce';const headers={'x-lark-request-timestamp':timestamp,'x-lark-request-nonce':nonce,'x-lark-signature':createHash('sha256').update(timestamp+nonce+config.encryptKey).update(raw).digest('hex')};
  await expect(failed.receive(headers,raw)).rejects.toMatchObject({code:'CHANNEL_UNAVAILABLE',message:'CHANNEL_UNAVAILABLE'});
  expect(await digest()).toMatchObject({status:'draft'});expect(await counts()).toEqual({receipts:0,audits:0});
  expect((await post(event)).status).toBe(200);expect(await counts()).toEqual({receipts:1,audits:1});
 });
 it('rejects a delivery whose digest disappeared',async()=>{await db.owner.query('DELETE FROM boss.daily_digests');expect((await post(body(button(sent[0],'confirm')))).status).toBe(404);expect(await counts()).toEqual({receipts:0,audits:0});});
 it('serializes distinct confirmation events to one audit',async()=>{const results=await Promise.all([post(body(button(sent[0],'confirm'))),post(body(button(sent[0],'confirm')))]);expect(results.map(x=>x.status)).toEqual([200,200]);expect(await counts()).toEqual({receipts:2,audits:1});});
 it('bounds pool acquisition and releases a late connection without starting a transaction or applying actions',async()=>{
  let grant:((client:import('pg').PoolClient)=>void)|undefined;let completed=false;let result:unknown;
  const delayed={connect:()=>new Promise<import('pg').PoolClient>(resolve=>{grant=resolve;})};
  const callback=new FeishuCardCallbacks(delayed,config,cards,null,()=>now);
  const raw=Buffer.from(JSON.stringify(body(button(sent[0],'confirm'))));const timestamp=String(now.getTime()/1000);const nonce='nonce';const headers={'x-lark-request-timestamp':timestamp,'x-lark-request-nonce':nonce,'x-lark-signature':createHash('sha256').update(timestamp+nonce+config.encryptKey).update(raw).digest('hex')};
  const pending=callback.receive(headers,raw).then(value=>{completed=true;result=value;});
  const late=await db.runtime.connect();let released=false;const release=late.release.bind(late);late.release=(...args)=>{released=true;release(...args);};
  try{await new Promise(resolve=>setTimeout(resolve,750));expect(completed).toBe(true);expect(result).toMatchObject({toast:{type:'warning'}});expect(await counts()).toEqual({receipts:0,audits:0});}
  finally{grant!(late);await pending;await new Promise(resolve=>setTimeout(resolve,0));}
  expect(released).toBe(true);expect(await digest()).toMatchObject({status:'draft'});expect(await counts()).toEqual({receipts:0,audits:0});
 });
 it('caps the entire PostgreSQL transaction, including several individually fast queries',async()=>{
  const callback=new FeishuCardCallbacks(db.runtime,config,{async interact(...args){for(let i=0;i<4;i++)await args[0].query('SELECT pg_sleep(0.55)');return cards.interact(...args);}},null,()=>now);
  const raw=Buffer.from(JSON.stringify(body(button(sent[0],'confirm'))));const timestamp=String(now.getTime()/1000);const nonce='nonce';const headers={'x-lark-request-timestamp':timestamp,'x-lark-request-nonce':nonce,'x-lark-signature':createHash('sha256').update(timestamp+nonce+config.encryptKey).update(raw).digest('hex')};
  const started=Date.now();expect(await callback.receive(headers,raw)).toMatchObject({toast:{type:'warning'}});expect(Date.now()-started).toBeLessThan(2500);expect(await digest()).toMatchObject({status:'draft'});expect(await counts()).toEqual({receipts:0,audits:0});
 });
 it('handles connection errors before and after acquisition timeout without exposing error text',async()=>{
  const raw=Buffer.from(JSON.stringify(body(button(sent[0],'confirm'))));const timestamp=String(now.getTime()/1000);const nonce='nonce';const headers={'x-lark-request-timestamp':timestamp,'x-lark-request-nonce':nonce,'x-lark-signature':createHash('sha256').update(timestamp+nonce+config.encryptKey).update(raw).digest('hex')};
  const callback=new FeishuCardCallbacks({connect:async()=>{throw new Error('private database connection');}},config,cards,null,()=>now);
  await expect(callback.receive(headers,raw)).rejects.toMatchObject({code:'CHANNEL_UNAVAILABLE',message:'CHANNEL_UNAVAILABLE'});
  let rejectLate:((error:Error)=>void)|undefined;const late=new FeishuCardCallbacks({connect:()=>new Promise((_,reject)=>{rejectLate=reject;})},config,cards,null,()=>now);
  expect(await late.receive(headers,raw)).toMatchObject({toast:{type:'warning'}});rejectLate!(new Error('private late error'));await new Promise(resolve=>setTimeout(resolve,0));expect(await counts()).toEqual({receipts:0,audits:0});
 });
 it.each(['BEGIN','COMMIT','ROLLBACK'])('destroys a stalled %s connection before the callback deadline and cannot commit late',async(stage)=>{
  const actual=await db.runtime.connect();let resume:(()=>void)|undefined;let destroyed=false;let released=0;const gate=new Promise<void>(resolve=>{resume=resolve;});
  const stalled=new Proxy(actual,{get(target,key){if(key==='release')return(destroy?:boolean)=>{destroyed=Boolean(destroy);released++;actual.release(destroy);};if(key==='query')return(...args:unknown[])=>{if(args[0]===stage)return gate.then(()=>Reflect.apply(target.query,target,args));return Reflect.apply(target.query,target,args);};const value=Reflect.get(target,key);return typeof value==='function'?value.bind(target):value;}});
  const callback=new FeishuCardCallbacks({connect:async()=>stalled},config,{async interact(...args){const result=await cards.interact(...args);if(stage==='ROLLBACK')throw new Error('rollback test');return result;}},null,()=>now);
  const raw=Buffer.from(JSON.stringify(body(button(sent[0],'confirm'))));const timestamp=String(now.getTime()/1000);const nonce='nonce';const headers={'x-lark-request-timestamp':timestamp,'x-lark-request-nonce':nonce,'x-lark-signature':createHash('sha256').update(timestamp+nonce+config.encryptKey).update(raw).digest('hex')};
  let result:unknown;let completed=false;const started=Date.now();const pending=callback.receive(headers,raw).then(value=>{result=value;completed=true;});
  try{await new Promise(resolve=>setTimeout(resolve,2700));expect(completed).toBe(true);expect(Date.now()-started).toBeLessThan(3000);expect(result).toMatchObject({toast:{type:'warning'}});expect(destroyed).toBe(true);expect(released).toBe(1);}
  finally{resume!();await pending;await new Promise(resolve=>setTimeout(resolve,20));}
  expect(await digest()).toMatchObject({status:'draft'});expect(await counts()).toEqual({receipts:0,audits:0});expect(released).toBe(1);
 });
 it('leaves cards as web links when callback configuration is absent or belongs to another organization',async()=>{
  for(const orgId of [undefined,otherOrg]){const service=new MemberDigestService(db.runtime,channel,orgId?{orgId,read:(client,actor,date)=>cards.read(client,actor,date)}:undefined);const result=await withOrgTransaction(db.runtime,actor(),({client})=>service.refresh(client,delivery,now,'https://boss.example.com'));expect(values(result.card)).toEqual([]);expect(JSON.stringify(result.card)).toContain('/digest');}
  const disabled=new FeishuCardCallbacks(db.runtime,null,cards,null,()=>now);await expect(disabled.receive({},Buffer.from('{}'))).rejects.toMatchObject({code:'NOT_FOUND'});
 });
});
