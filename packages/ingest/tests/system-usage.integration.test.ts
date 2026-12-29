import { LiekanService } from '../../integrations/src/liekan/service.js';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { startTestDatabase, type TestDatabase } from '../../database/tests/postgres.js';
import type { ApiKeyIdentity } from '../../authn/src/api-keys.js';
import type { Actor } from '../../authz/src/index.js';
import { withOrgTransaction, type ConnectionPool } from '../../database/src/transactions.js';
import { EvidenceService } from '../../work/src/evidence.js';
import { emptyUsageToolCounts } from '../../contracts/src/collector.js';
import { SystemUsageService } from '../src/system-usage.js';
import { UsageService } from '../src/usage.js';
import { DashboardService } from '../../analytics/src/dashboard.js';
import { lockWorkDate, requestWorkRefresh } from '../../work/src/reports.js';
import { DigestService } from '../../work/src/digests.js';
import { DigestPipeline } from '../../work/src/pipeline.js';
import { PriceBookService } from '../../pricing/src/books.js';
import { repriceUsage } from '../src/costs.js';
import { repriceTaskCosts } from '../../work/src/costs.js';

let db: TestDatabase; let org: string; let staff: string; let source: string; let identity: ApiKeyIdentity; let actor: Actor; let service: SystemUsageService;
const now = () => new Date('2026-11-13T08:00:00Z');
const call = (externalId = 'call-1') => ({ member: 'staff@example.com', externalId, project: 'Acme', model: 'model-a', occurredAt: '2026-11-13T04:30:00Z', input: 1_000_000, output: 0 });
beforeAll(async () => { db = await startTestDatabase(); });
beforeEach(async () => {
  org = (await db.owner.query("INSERT INTO boss.orgs(name,timezone) VALUES('Acme','America/New_York') RETURNING id")).rows[0].id;
  staff = (await db.owner.query("INSERT INTO boss.members(org_id,kind,name,email) VALUES($1,'human','Staff','staff@example.com') RETURNING id", [org])).rows[0].id;
  source = (await db.owner.query("INSERT INTO boss.sources(org_id,kind,name) VALUES($1,'system','Acme API') RETURNING id", [org])).rows[0].id;
  identity = { id: source, orgId: org, sourceId: source, scopes: ['usage:write'], allowedMemberIds: [staff] };
  actor = { orgId: org, memberId: staff, departmentId: null, grants: [{ role: 'boss', scope: { kind: 'org' } }, { role: 'system_admin', scope: { kind: 'org' } }] };
  service = new SystemUsageService(db.runtime, { lock:lockWorkDate, request: requestWorkRefresh }, now);
});
afterAll(async () => { await db?.close(); });

it('records one business call into real pricing, scoped reports and the correct business day', async () => {
  expect(await service.record(identity, [call()])).toEqual([{ index: 0, status: 'accepted' }]);
  const usage = await new UsageService(db.runtime, now).overview(actor, { days: 7, tool: 'api' });
  expect(usage.totals).toMatchObject({ total: 1_000_000, cost: 1500, sessions: 1 });
  expect(usage.daily.find(day => day.date === '2026-11-12')?.cost).toBe(1500);
  const dashboard = await new DashboardService(db.runtime, now).summary(actor, { days: 7 });
  expect(dashboard.members[0]!.tools).toEqual({ ...emptyUsageToolCounts(), codex: 0, claude_code: 0, api: 1_000_000 });
  expect(dashboard.daily.find(day => day.date === '2026-11-12')).toMatchObject({ api: 1_000_000, claudeCode: 0, codex: 0 });
  expect((await new DashboardService(db.runtime, now).hourly(actor, { days: 7 })).hours.find(hour => hour.total > 0)).toMatchObject({ api: 1_000_000, claudeCode: 0 });
  const pipeline = new DigestPipeline(db.runtime, null, { now }); await pipeline.run(org, staff, '2026-11-12');
  const digest = await new DigestService(db.runtime, pipeline, now).view(actor, { memberId: staff, date: '2026-11-12' });
  expect(digest.usage).toMatchObject({ total: 1_000_000, api: 1_000_000, claudeCode: 0 }); expect(digest.tasks[0]).toMatchObject({ tokens: 1_000_000, cost: 1500 });
});
it('deduplicates retries across keys from the same source and keeps other sources separate', async () => {
  const retry = await Promise.all(Array.from({ length: 4 }, () => service.record(identity, [call()])));
  expect(retry.flat().filter(row => row.status === 'accepted')).toHaveLength(1); expect(retry.flat().filter(row => row.status === 'duplicate')).toHaveLength(3);
  expect(await service.record({ ...identity, id: staff }, [call()])).toEqual([{ index: 0, status: 'duplicate' }]);
  expect(await service.record(identity, [{ ...call(), input: 5 }])).toEqual([{ index: 0, status: 'rejected', reason: 'IDEMPOTENCY_CONFLICT' }]);
  const other = (await db.owner.query("INSERT INTO boss.sources(org_id,kind,name) VALUES($1,'system','Second') RETURNING id", [org])).rows[0].id;
  expect(await service.record({ ...identity, sourceId: other }, [call()])).toEqual([{ index: 0, status: 'accepted' }]);
  expect((await new UsageService(db.runtime, now).overview(actor, { days: 7 })).totals.total).toBe(2_000_000);
});
it('rejects malformed, unlisted, inactive and cross-organization members before writing receipts', async () => {
  await expect(service.record({ ...identity, scopes: ['events:write'] }, [call()])).rejects.toMatchObject({ code: 'FORBIDDEN' });
  expect(await service.record({ ...identity, allowedMemberIds: [] }, [call()])).toEqual([{ index: 0, status: 'rejected', reason: 'NOT_FOUND' }]);
  const otherOrg = (await db.owner.query("INSERT INTO boss.orgs(name) VALUES('Other') RETURNING id")).rows[0].id;
  const otherMember = (await db.owner.query("INSERT INTO boss.members(org_id,kind,name,email) VALUES($1,'human','Other','other@example.com') RETURNING id", [otherOrg])).rows[0].id;
  expect(await service.record({ ...identity, allowedMemberIds: [otherMember] }, [{ ...call(), member: 'other@example.com' }])).toEqual([{ index: 0, status: 'rejected', reason: 'NOT_FOUND' }]);
  expect((await service.record(identity, [{ ...call(), sourceId: source }, call('valid')])).map(row => row.status)).toEqual(['rejected', 'accepted']);
  await db.owner.query("UPDATE boss.members SET status='disabled' WHERE id=$1", [staff]);
  expect(await service.record(identity, [call('inactive')])).toEqual([{ index: 0, status: 'rejected', reason: 'NOT_FOUND' }]);
  await expect(service.record({ ...identity, sourceId: otherMember }, [call()])).rejects.toMatchObject({ code: 'NOT_FOUND' });
  expect((await db.owner.query('SELECT count(*)::int AS n FROM boss.system_usage WHERE org_id=$1', [org])).rows[0].n).toBe(1);
});
it('preserves a mixed batch order, normalizes instants and treats identical duplicates in one batch once', async () => {
  const result = await service.record(identity, [call(), { ...call(), occurredAt: '2026-11-12T23:30:00-05:00' }, { ...call('invalid'), input: -1 }, call('second')]);
  expect(result.map(row => row.status)).toEqual(['accepted', 'duplicate', 'rejected', 'accepted']);
  expect((await new UsageService(db.runtime, now).overview(actor, { days: 7 })).totals).toMatchObject({ total: 2_000_000, cost: 3000 });
});
it('uses new effective prices and atomically rolls back calls that exceed the money limit', async () => {
  await service.record(identity, [call()]);
  const books = new PriceBookService(db.runtime, { reprice: async (tx, scope) => { await repriceUsage(tx, scope); await repriceTaskCosts(tx, scope); } });
  await books.create(actor, { baseVersion: 0, effectiveFrom: '2026-11-12', items: [{ modelPattern: '*', input: 2_000_000_000, output: 0, cacheRead: 0, cacheWrite: 0 }] });
  await expect(service.record(identity, [{ ...call('huge-a'), input: 3_000_000_000_000 }, { ...call('huge-b'), input: 3_000_000_000_000 }])).rejects.toMatchObject({ code: 'VALIDATION' });
  expect((await db.owner.query('SELECT count(*)::int AS n FROM boss.system_usage WHERE org_id=$1', [org])).rows[0].n).toBe(1);
  expect((await db.owner.query('SELECT count(*)::int AS n FROM boss.ai_sessions WHERE org_id=$1', [org])).rows[0].n).toBe(1);
  expect((await new UsageService(db.runtime, now).overview(actor, { days: 7 })).totals.cost).toBe(2_000_000_000);
});
it('forces RLS and append-only source receipts and keeps device tools restricted', async () => {
  await service.record(identity, [call()]);
  expect((await db.runtime.query('SELECT * FROM boss.system_usage')).rows).toEqual([]);
  await expect(withOrgTransaction(db.runtime, { orgId: org }, ({ client }) => client.query('DELETE FROM boss.system_usage'))).rejects.toMatchObject({ code: '42501' });
  const flags = (await db.owner.query("SELECT relrowsecurity,relforcerowsecurity FROM pg_class WHERE oid='boss.system_usage'::regclass")).rows[0];
  expect(flags).toEqual({ relrowsecurity: true, relforcerowsecurity: true });
});

it('prices and rolls up the actual call day in a timezone with a half-hour offset', async () => {
  await db.owner.query("UPDATE boss.orgs SET timezone='Asia/Kolkata' WHERE id=$1", [org]);
  await service.record(identity, [{ ...call(), occurredAt: '2026-11-12T18:45:00Z' }]);
  expect((await db.owner.query("SELECT to_char(local_date,'YYYY-MM-DD') AS day,input::text FROM boss.usage_daily WHERE org_id=$1", [org])).rows).toEqual([{ day: '2026-11-13', input: '1000000' }]);
});

it('keeps business calls outside gateway-versus-local reconciliation and attention totals', async () => {
  await service.record(identity,[call()]);
  await db.owner.query("INSERT INTO boss.liekan_calls(org_id,source_id,external_id,member_id,member_email,model,occurred_at,input,output,cache_read,cache_write,cost_minor,request_hash) VALUES($1,$2,'gateway-1',$3,'staff@example.com','model-a','2026-11-13T04:30:00Z',1000000,0,0,0,1,repeat('a',64))",[org,source,staff]);
  await db.owner.query("INSERT INTO boss.liekan_pulls(org_id,source_id,local_date,status,lease_id,lease_until,calls) VALUES($1,$2,'2026-11-12','complete',gen_random_uuid(),now(),1)",[org,source]);
  const gateway=new LiekanService(db.runtime,{orgId:org,portalUrl:'https://example.com',gateway:{sourceId:source,url:'https://example.com/calls',token:'fixture'},outputs:[]},{integrationSource:async()=>{},touchIntegration:async()=>{}},{recordExternal:async()=>0},now);
  expect((await gateway.reconciliation(actor,'2026-11-12')).items).toMatchObject([{localTokens:'0',gatewayTokens:'1000000',difference:'1000000'}]);
  const attention=await withOrgTransaction(db.runtime,actor,({client})=>gateway.attention(client,[staff],'2026-11-13','America/New_York'));
  expect(attention).toMatchObject([{kind:'gateway',difference:'1000000'}]);
});

it('makes late model writers recheck work revision after a concurrent business call commits', async () => {
  await service.record(identity,[call()]);
  let modelEntered!:()=>void,releaseModel!:()=>void,callEntered!:()=>void,releaseCall!:()=>void;
  const modelReady=new Promise<void>(resolve=>{modelEntered=resolve;});const modelHold=new Promise<void>(resolve=>{releaseModel=resolve;});
  const callReady=new Promise<void>(resolve=>{callEntered=resolve;});const callHold=new Promise<void>(resolve=>{releaseCall=resolve;});
  const pipeline=new DigestPipeline(db.runtime,{name:'fixture',promptVersion:'fixture',async complete(input){modelEntered();await modelHold;return{output:{summary:'Fixture',next:[],tasks:input.candidates.map(c=>({index:c.index,title:'Task',status:'done' as const,type:'产品能力' as const,business:70,completion:70,reuse:70,strategy:70,reason:'Fixture'}))}};}},{now});
  const pending=pipeline.run(org,staff,'2026-11-12');await modelReady;
  const work={lock:async(client:Parameters<typeof requestWorkRefresh>[0],memberId:string,date:string)=>{await client.query('SELECT pg_advisory_xact_lock(hashtext($1))',['digest:'+memberId+':'+date]);},request:async(...args:Parameters<typeof requestWorkRefresh>)=>{callEntered();await callHold;await requestWorkRefresh(...args);}};
  const uploading=new SystemUsageService(db.runtime,work,now).record(identity,[call('late')]);await callReady;
  try{
    releaseModel();await expect.poll(async()=>(await db.owner.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event='advisory'")).rows[0].n).toBeGreaterThan(0);
    releaseCall();await uploading;expect(await pending).toMatchObject({skipped:'stale'});
    expect((await db.owner.query('SELECT count(*)::int AS n FROM boss.tasks WHERE org_id=$1',[org])).rows[0].n).toBe(0);
    await pipeline.run(org,staff,'2026-11-12');expect((await db.owner.query('SELECT sum(tokens)::text AS tokens FROM boss.tasks WHERE org_id=$1',[org])).rows[0].tokens).toBe('2000000');
  }finally{releaseModel();releaseCall();await Promise.allSettled([uploading,pending]);}
});

it('rejects PostgreSQL-incompatible timestamps and text per item without rolling back valid calls',async()=>{
 const result=await service.record(identity,[call(),{...call('bad-year'),occurredAt:'0000-01-01T00:00:00Z'},{...call('bad-fraction'),occurredAt:'2026-11-12T18:29:59.9999999Z'},{...call('bad-text'),model:'bad\x00model'}]);
 expect(result).toEqual([{index:0,status:'accepted'},{index:1,status:'rejected',reason:'VALIDATION'},{index:2,status:'rejected',reason:'VALIDATION'},{index:3,status:'rejected',reason:'VALIDATION'}]);
});

it('serializes multi-day evidence, a pipeline and business calls without a three-way lock cycle', async () => {
  await db.owner.query("UPDATE boss.orgs SET timezone='UTC' WHERE id=$1",[org]);
  const session=(await db.owner.query("INSERT INTO boss.ai_sessions(org_id,member_id,tool,external_id,project,started_at,ended_at) VALUES($1,$2,'codex','seed','Acme','2026-11-13T00:00:00Z','2026-11-13T01:00:00Z') RETURNING id",[org,staff])).rows[0].id;
  await db.owner.query("INSERT INTO boss.usage_records(org_id,member_id,session_id,tool,model,bucket_start,input,output,cache_read,cache_write) VALUES($1,$2,$3,'codex','model-a','2026-11-13T00:00:00Z',1000,0,0,0)",[org,staff,session]);
  await db.owner.query("INSERT INTO boss.evidence_refreshes(org_id,member_id,local_date) VALUES($1,$2,'2026-11-12')",[org,staff]);
  let releasePipeline!:()=>void,pipelineEntered!:()=>void,evidenceEntered!:()=>void,usageEntered!:()=>void;
  const pipelineReady=new Promise<void>(resolve=>{pipelineEntered=resolve;});const pipelineHold=new Promise<void>(resolve=>{releasePipeline=resolve;});
  const evidenceReady=new Promise<void>(resolve=>{evidenceEntered=resolve;});const usageReady=new Promise<void>(resolve=>{usageEntered=resolve;});
  const hooked=(hook:(sql:unknown,args:unknown)=>Promise<void>):ConnectionPool=>({connect:async()=>{
    const client=await db.runtime.connect();return new Proxy(client,{get(target,key){
      if(key==='query')return async(sql:unknown,args:unknown)=>{await hook(sql,args);return target.query(sql as string,args as unknown[]);};
      const value=Reflect.get(target,key);return typeof value==='function'?value.bind(target):value;
    }});
  }});
  const pipeline=new DigestPipeline(hooked(async(sql,args)=>{if(typeof sql==='string'&&sql.includes('pg_advisory_xact_lock')&&Array.isArray(args)&&args[0]==='cost-totals:'+org){pipelineEntered();await pipelineHold;}}),null,{now});
  const pending=pipeline.run(org,staff,'2026-11-13');await pipelineReady;
  const evidence=new EvidenceService(db.runtime);
  const recording=withOrgTransaction(hooked(async(sql,args)=>{if(typeof sql==='string'&&sql.includes('pg_advisory_xact_lock')&&Array.isArray(args)&&args[0]===`digest:${staff}:2026-11-13`)evidenceEntered();}),{orgId:org},tx=>evidence.recordExternal(tx,source,'Acme',['2026-11-12','2026-11-13'].map((day,index)=>({kind:'commit',ref:'concurrent-'+index,url:'https://example.com/'+index,title:'Actual output',authorEmail:'staff@example.com',authorAccount:null,occurredAt:day+'T00:00:00Z'}))));
  await evidenceReady;
  const work={lock:async(...args:Parameters<typeof lockWorkDate>)=>{usageEntered();await lockWorkDate(...args);},request:async(...args:Parameters<typeof requestWorkRefresh>)=>{usageEntered();await requestWorkRefresh(...args);}};
  const uploading=new SystemUsageService(db.runtime,work,now).record(identity,[{...call('concurrent'),occurredAt:'2026-11-12T12:00:00Z'}]);
  try{
    await usageReady;releasePipeline();
    expect((await Promise.allSettled([pending,recording,uploading])).map(result=>result.status)).toEqual(['fulfilled','fulfilled','fulfilled']);
    expect((await db.owner.query('SELECT count(*)::int AS n FROM boss.system_usage WHERE org_id=$1',[org])).rows[0].n).toBe(1);
    expect((await db.owner.query('SELECT count(*)::int AS n FROM boss.artifacts WHERE org_id=$1',[org])).rows[0].n).toBe(2);
  }finally{releasePipeline();await Promise.allSettled([pending,recording,uploading]);}
});

it('rejects organization business days outside AD years 1 through 9999 per item',async()=>{
  expect(await service.record(identity,[call(),{...call('before-ad'),occurredAt:'0001-01-01T00:00:00Z'}])).toEqual([{index:0,status:'accepted'},{index:1,status:'rejected',reason:'VALIDATION'}]);
  await db.owner.query("UPDATE boss.orgs SET timezone='Asia/Kolkata' WHERE id=$1",[org]);
  expect(await service.record(identity,[{...call('after-9999'),occurredAt:'9999-12-31T23:59:59Z'}])).toEqual([{index:0,status:'rejected',reason:'VALIDATION'}]);
  expect((await db.owner.query('SELECT count(*)::int AS n FROM boss.usage_records WHERE org_id=$1',[org])).rows[0].n).toBe(1);
  expect((await db.owner.query('SELECT sum(cost_minor)::text AS cost FROM boss.usage_daily WHERE org_id=$1',[org])).rows[0].cost).toBe('1500');
});
