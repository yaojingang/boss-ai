import { randomUUID } from 'node:crypto';
import { withOrgTransaction } from '../../database/src/transactions.js';
import { ReportService } from '../../work/src/reports.js';
import { skillRunSchema, taskReportSchema } from '../../contracts/src/skills.js';
import { DigestService } from '../../work/src/digests.js';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import type { Actor } from '../../authz/src/index.js';
import { startTestDatabase, type TestDatabase } from '../../database/tests/postgres.js';
import { IngestService } from '../../ingest/src/ingest.js';
import { UsageService } from '../../ingest/src/usage.js';
import { DashboardService } from '../../analytics/src/dashboard.js';
import { repriceUsage } from '../../ingest/src/costs.js';
import { repriceTaskCosts } from '../../work/src/costs.js';
import { DigestPipeline } from '../../work/src/pipeline.js';
import type { DigestModel } from '../../work/src/model.js';
import { PriceBookService } from '../src/books.js';
let db:TestDatabase;let org:string;let staff:string;let device:string;let admin:Actor;let employee:Actor;let books:PriceBookService;
const day='2026-11-10';const now=()=>new Date('2026-11-11T08:00:00Z');
const input=(baseVersion=0,effectiveFrom=day,rate=1000)=>({baseVersion,effectiveFrom,items:[{modelPattern:'*',input:rate,output:0,cacheRead:0,cacheWrite:0}]});
const callbacks={reprice:async(tx:Parameters<typeof repriceUsage>[0],scope:Parameters<typeof repriceUsage>[1])=>{await repriceUsage(tx,scope);await repriceTaskCosts(tx,scope);}};
beforeAll(async()=>{db=await startTestDatabase();});
beforeEach(async()=>{
 org=(await db.owner.query<{id:string}>("INSERT INTO boss.orgs(name) VALUES('Acme prices') RETURNING id")).rows[0]!.id;
 const adminId=(await db.owner.query<{id:string}>("INSERT INTO boss.members(org_id,kind,name) VALUES($1,'human','Admin') RETURNING id",[org])).rows[0]!.id;
 staff=(await db.owner.query<{id:string}>("INSERT INTO boss.members(org_id,kind,name) VALUES($1,'human','Staff') RETURNING id",[org])).rows[0]!.id;
 device=(await db.owner.query<{id:string}>("INSERT INTO boss.devices(org_id,member_id,name,platform) VALUES($1,$2,'Fixture','darwin') RETURNING id",[org,staff])).rows[0]!.id;
 admin={orgId:org,memberId:adminId,departmentId:null,grants:[{role:'system_admin',scope:{kind:'org'}},{role:'boss',scope:{kind:'org'}}]};
 employee={orgId:org,memberId:staff,departmentId:null,grants:[]};books=new PriceBookService(db.runtime,callbacks);
 await new IngestService(db.runtime).recordSessions({orgId:org,memberId:staff,deviceId:device},[{tool:'codex',externalId:'session',project:'Acme',turns:1,startedAt:day+'T00:00:00Z',endedAt:'2026-11-12T00:00:00Z'}]);
});
afterAll(async()=>{await db?.close();});
const upload=(bucket:string,model='gpt-5',tokens=1_000_000)=>new IngestService(db.runtime).recordUsage({orgId:org,memberId:staff,deviceId:device},[{tool:'codex',sessionExternalId:'session',model,bucketStart:bucket,input:tokens,output:0,cacheRead:0,cacheWrite:0}]);
const amounts=async()=>(await db.owner.query("SELECT to_char(bucket_start,'YYYY-MM-DD HH24') AS bucket,cost_minor::text AS cost,price_sample FROM boss.usage_records WHERE org_id=$1 ORDER BY bucket_start",[org])).rows;
it('publishes immutable history and atomically reprices raw, daily, session, digest and dashboard costs',async()=>{
 await upload(day+'T08:00:00Z');expect((await books.view(employee)).latestVersion).toBe(0);
 const saved=await books.create(admin,input());expect(saved).toMatchObject({version:1,effectiveFrom:day});
 expect(await amounts()).toMatchObject([{cost:'1000',price_sample:false}]);
 const usage=await new UsageService(db.runtime,now).overview(employee,{days:7});expect(usage.totals.cost).toBe(1000);expect(usage.price).toMatchObject({sample:false,input:1000});
 expect((await new UsageService(db.runtime,now).sessions(employee,{days:7,limit:30})).items[0]!.cost).toBe(1000);
 const dashboard=await new DashboardService(db.runtime,now).summary(admin,{days:7});expect(dashboard.totals.cost).toBe(1000);expect(dashboard.price.sample).toBe(false);
 expect(dashboard.daily.reduce((sum,row)=>sum+row.cost,0)).toBe(1000);
 expect((await db.owner.query("SELECT count(*)::int AS n FROM boss.audit_events WHERE org_id=$1 AND action='price_book.created'",[org])).rows[0]!.n).toBe(1);
 expect((await books.view(employee)).canManage).toBe(false);
});
it('changes only the effective interval and retains later versions and earlier sample estimates',async()=>{
 await upload('2026-11-09T08:00:00Z');await upload(day+'T08:00:00Z');await upload('2026-11-11T08:00:00Z');
 await books.create(admin,input(0,'2026-11-11',3000));await books.create(admin,input(1,day,2000));
 expect((await amounts()).map(row=>row.cost)).toEqual(['1500','2000','3000']);
 const overview=await new UsageService(db.runtime,now).overview(employee,{days:7});expect(overview.price).toMatchObject({sample:true,mixed:true,input:null});expect(overview.totals.cost).toBe(6500);
 expect((await books.view(admin)).versions.map(book=>book.version)).toEqual([2,1]);
});
it('supports scheduled versions and explicit same-day corrections',async()=>{
 await upload(day+'T08:00:00Z');await books.create(admin,input());await books.create(admin,input(1,'2099-01-01',5000));
 expect((await books.view(admin)).current?.version).toBe(1);expect((await amounts())[0]!.cost).toBe('1000');
 await books.create(admin,input(2,day,2000));expect((await amounts())[0]!.cost).toBe('2000');expect((await books.view(admin)).current?.version).toBe(3);
});
it('rejects unauthorized, stale and forged requests before changing data',async()=>{
 await expect(books.create(employee,input())).rejects.toMatchObject({code:'FORBIDDEN'});
 await expect(books.create(admin,{...input(),orgId:'forged'})).rejects.toMatchObject({code:'VALIDATION'});
 await books.create(admin,input());await expect(books.create(admin,input())).rejects.toMatchObject({code:'PRICE_BOOK_CHANGED'});
 const configOnly={...admin,grants:[{role:'system_admin' as const,scope:{kind:'org' as const}}]};
 const view=await books.view(configOnly);expect(JSON.stringify(view)).not.toMatch(/Staff|memberId|updatedTasks|totalCost/);
});
it('rolls back the published book, cost changes and audit when a recalculation fails',async()=>{
 await upload(day+'T08:00:00Z');
 const failing=new PriceBookService(db.runtime,{reprice:async(tx,scope)=>{await repriceUsage(tx,scope);throw new Error('Fixture repricing failure');}});
 await expect(failing.create(admin,input())).rejects.toThrow('Fixture repricing failure');
 expect((await books.view(admin)).versions).toEqual([]);expect((await amounts())[0]).toMatchObject({cost:'1500',price_sample:true});
 expect((await db.owner.query('SELECT count(*)::int AS n FROM boss.audit_events WHERE org_id=$1',[org])).rows[0]!.n).toBe(0);
});
it('serializes concurrent publications and applies prices to repeated uploads',async()=>{
 const results=await Promise.allSettled([books.create(admin,input()),books.create(admin,input())]);
 expect(results.filter(result=>result.status==='fulfilled')).toHaveLength(1);
 expect(results.find(result=>result.status==='rejected')).toMatchObject({reason:{code:'PRICE_BOOK_CHANGED'}});
 await upload(day+'T08:00:00Z');await upload(day+'T08:00:00Z','gpt-5',2_000_000);
 expect((await amounts()).map(row=>row.cost)).toEqual(['2000']);
 expect((await db.owner.query('SELECT cost_minor::text AS cost FROM boss.usage_daily WHERE org_id=$1',[org])).rows).toEqual([{cost:'2000'}]);
});
it('makes uploads wait for an in-flight price publication and commit using its prices',async()=>{
 let entered!:()=>void;let release!:()=>void;const ready=new Promise<void>(done=>{entered=done;});const hold=new Promise<void>(done=>{release=done;});
 const blocked=new PriceBookService(db.runtime,{reprice:async(tx,scope)=>{entered();await hold;await callbacks.reprice(tx,scope);}});
 const saving=blocked.create(admin,input());await ready;const uploading=upload(day+'T08:00:00Z');
 try{
  await expect.poll(async()=>(await db.owner.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event='advisory' AND query LIKE '%pg_advisory_xact_lock_shared%'" )).rows[0]!.n).toBeGreaterThan(0);
  release();await saving;await uploading;expect((await amounts())[0]).toMatchObject({cost:'1000',price_sample:false});
 }finally{release();await Promise.allSettled([saving,uploading]);}
});
it('retains both concurrent uploads within one business-day rollup',async()=>{
 await books.create(admin,input());await Promise.all([upload(day+'T08:00:00Z'),upload(day+'T09:00:00Z')]);
 expect((await db.owner.query('SELECT input::text AS input,cost_minor::text AS cost FROM boss.usage_daily WHERE org_id=$1',[org])).rows).toEqual([{input:'2000000',cost:'2000'}]);
});
it('skips a late model result after prices change without invoking a real model',async()=>{
 await books.create(admin,input());await upload(day+'T08:00:00Z');let finish!:()=>void;let entered!:()=>void;
 const ready=new Promise<void>(done=>{entered=done;});const hold=new Promise<void>(done=>{finish=done;});
 const model:DigestModel={name:'fixture',promptVersion:'fixture',async complete(input){entered();await hold;return{output:{summary:'Fixture',next:[],tasks:input.candidates.map(c=>({index:c.index,title:'Task',status:'done',type:'产品能力',business:70,completion:70,reuse:70,strategy:70,reason:'Fixture'}))}};}};
 const pipeline=new DigestPipeline(db.runtime,model);const pending=pipeline.run(org,staff,day);await ready;
 try{await books.create(admin,input(1,day,2000));finish();expect(await pending).toMatchObject({skipped:'superseded'});}
 finally{finish();await pending;}
 await pipeline.run(org,staff,day);expect((await db.owner.query('SELECT cost_minor::text AS cost FROM boss.tasks WHERE org_id=$1',[org])).rows).toEqual([{cost:'2000'}]);
});

it('rejects prices that exceed exact integer currency limits and rolls the update back',async()=>{
 await upload(day+'T08:00:00Z','gpt-5',10_000_000_000_000);
 await expect(books.create(admin,input(0,day,2_147_483_647))).rejects.toMatchObject({code:'VALIDATION'});
 expect((await books.view(admin)).versions).toEqual([]);
 expect((await amounts())[0]).toMatchObject({cost:'15000000000',price_sample:true});
});

it('rejects a price publication whose combined model costs exceed the supported aggregate amount',async()=>{
 await upload(day+'T08:00:00Z','a',3_000_000_000_000);await upload(day+'T08:00:00Z','b',3_000_000_000_000);
 await expect(books.create(admin,input(0,day,2_000_000_000))).rejects.toMatchObject({code:'VALIDATION'});
 expect((await books.view(admin)).versions).toEqual([]);
 expect((await new UsageService(db.runtime,now).overview(employee,{days:7})).totals.cost).toBe(9_000_000_000);
});

it('serializes the aggregate limit across uploads on different business days',async()=>{
 await books.create(admin,input(0,day,2_000_000_000));
 const lease=await db.owner.connect();await lease.query('SELECT pg_advisory_lock(hashtext($1))',['cost-totals:'+org]);
 const uploads=[upload(day+'T08:00:00Z','a',3_000_000_000_000),upload('2026-11-11T08:00:00Z','b',3_000_000_000_000)];
 const settled=Promise.allSettled(uploads);
 try{
  await expect.poll(async()=>(await db.owner.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event='advisory' AND query LIKE '%pg_advisory_xact_lock(%'")).rows[0]!.n).toBeGreaterThanOrEqual(2);
  await lease.query('SELECT pg_advisory_unlock(hashtext($1))',['cost-totals:'+org]);
  const results=await settled;expect(results.filter(result=>result.status==='fulfilled')).toHaveLength(1);expect(results.find(result=>result.status==='rejected')).toMatchObject({reason:{code:'VALIDATION'}});
  expect(await amounts()).toHaveLength(1);expect((await new UsageService(db.runtime,now).overview(employee,{days:7})).totals.cost).toBe(6_000_000_000_000_000);
 }finally{await lease.query('SELECT pg_advisory_unlock(hashtext($1))',['cost-totals:'+org]);lease.release();await settled;}
});
it('accepts large costs separated by more than the longest supported query window',async()=>{
 await upload(day+'T08:00:00Z','a',3_000_000_000_000);await upload('2026-12-11T08:00:00Z','b',3_000_000_000_000);
 await books.create(admin,input(0,day,2_000_000_000));expect((await amounts()).map(row=>row.cost)).toEqual(['6000000000000000','6000000000000000']);
 expect((await new UsageService(db.runtime,now).overview(employee,{days:30})).totals.cost).toBe(6_000_000_000_000_000);
});
it('preserves confirmed contents and task costs while repricing usage and retaining manual review scores',async()=>{
 await upload(day+'T08:00:00Z');await upload('2026-11-11T08:00:00Z');
 const session=(await db.owner.query<{id:string}>('SELECT id FROM boss.ai_sessions WHERE org_id=$1',[org])).rows[0]!.id;
 for(const [date,title]of [[day,'Reviewed'],['2026-11-11','Confirmed']]as const){
  const task=(await db.owner.query<{id:string}>("INSERT INTO boss.tasks(org_id,member_id,local_date,group_key,title,project,status,cost_minor,tokens,sessions,started_at,ended_at) VALUES($1,$2,$3,$4,$4,'Acme','done',1500,1000000,1,now(),now()) RETURNING id",[org,staff,date,title])).rows[0]!.id;
  await db.owner.query('INSERT INTO boss.task_sessions(org_id,task_id,session_id) VALUES($1,$2,$3)',[org,task,session]);
  await db.owner.query("INSERT INTO boss.value_assessments(org_id,task_id,model_version,dimensions,score,grade,reason,reviewed_score) VALUES($1,$2,'v1','{}',70,'B','Original evidence',$3)",[org,task,title==='Reviewed'?85:null]);
  await db.owner.query("INSERT INTO boss.daily_digests(org_id,member_id,local_date,status,summary,todo,source,pipeline_version,generated_at) VALUES($1,$2,$3,$4,'Employee summary','{\"done\":[],\"doing\":[],\"next\":[]}','rules','fixture',now())",[org,staff,date,title==='Confirmed'?'confirmed':'draft']);
 }
 const frozen=(await db.owner.query('SELECT to_jsonb(d) AS row FROM boss.daily_digests d WHERE org_id=$1 ORDER BY local_date',[org])).rows;
 await books.create(admin,input());
 expect((await db.owner.query('SELECT t.title,t.cost_minor::text AS cost,a.reviewed_score FROM boss.tasks t JOIN boss.value_assessments a ON a.task_id=t.id WHERE t.org_id=$1 ORDER BY t.title',[org])).rows).toEqual([{title:'Confirmed',cost:'1500',reviewed_score:null},{title:'Reviewed',cost:'1000',reviewed_score:85}]);
 expect((await db.owner.query('SELECT to_jsonb(d) AS row FROM boss.daily_digests d WHERE org_id=$1 ORDER BY local_date',[org])).rows).toEqual(frozen);
 const digest=await new DigestService(db.runtime,new DigestPipeline(db.runtime,null),now).view(employee,{date:'2026-11-11'});
 expect(digest.usage).toMatchObject({cost:1000,price:{sample:false}});expect(digest.tasks[0]!.cost).toBe(1500);expect(digest.digest?.summary).toBe('Employee summary');
});
it('does not claim a single unit price when configured models have different rates',async()=>{
 await upload(day+'T08:00:00Z','small');await upload(day+'T08:00:00Z','large');
 await books.create(admin,{...input(),items:[{...input().items[0],modelPattern:'small',input:500},{...input().items[0],modelPattern:'large',input:2000}]});
 const overview=await new UsageService(db.runtime,now).overview(employee,{days:7});expect(overview.price).toEqual({input:null,output:null,cacheRead:null,cacheWrite:null,sample:false});expect(overview.totals.cost).toBe(2500);
 const dashboard=await new DashboardService(db.runtime,now).summary(admin,{days:7});expect(dashboard.daily.reduce((sum,row)=>sum+Object.values(row.costParts).reduce((a,b)=>a+b,0),0)).toBe(2500);
});
it('retains the currently effective version even beyond fifty scheduled revisions',async()=>{
 await books.create(admin,input());
 const rows=(await db.owner.query<{id:string}>("INSERT INTO boss.price_books(org_id,version,effective_from,created_by) SELECT $1,i,DATE '2099-01-01'+i,$2 FROM generate_series(2,55) i RETURNING id",[org,admin.memberId])).rows;
 for(const row of rows)await db.owner.query("INSERT INTO boss.price_items(org_id,price_book_id,model_pattern,input,output,cache_read,cache_write) VALUES($1,$2,'*',1000,0,0,0)",[org,row.id]);
 const view=await books.view(admin);expect(view.current?.version).toBe(1);expect(view.versions).toHaveLength(51);expect(view.versions.at(-1)?.version).toBe(1);expect(view.latestVersion).toBe(55);
});

it('validates task totals including frozen snapshots when new rates reduce confirmed usage costs',async()=>{
 const rates=(a:number,b:number)=>[{...input().items[0],modelPattern:'a',input:a},{...input().items[0],modelPattern:'b',input:b}];
 await books.create(admin,{...input(),items:rates(2_000_000_000,0)});
 await upload(day+'T08:00:00Z','a',3_000_000_000_000);await upload('2026-11-11T08:00:00Z','b',3_000_000_000_000);
 const pipeline=new DigestPipeline(db.runtime,null);await pipeline.run(org,staff,day);await pipeline.run(org,staff,'2026-11-11');
 await db.owner.query("UPDATE boss.daily_digests SET status='confirmed' WHERE org_id=$1 AND local_date=$2",[org,day]);
 await expect(books.create(admin,{...input(1),items:rates(0,2_000_000_000)})).rejects.toMatchObject({code:'VALIDATION'});
 expect((await books.view(admin)).latestVersion).toBe(1);
 expect((await amounts()).map(row=>row.cost)).toEqual(['6000000000000000','0']);
 expect((await db.owner.query('SELECT cost_minor::text AS cost FROM boss.tasks WHERE org_id=$1 ORDER BY local_date',[org])).rows).toEqual([{cost:'6000000000000000'},{cost:'0'}]);
});


it('reprices linked reports while preserving the reported content and confirmed snapshots',async()=>{
 await upload(day+'T08:00:00Z');
 const session=(await db.owner.query<{id:string}>('SELECT id FROM boss.ai_sessions WHERE org_id=$1',[org])).rows[0]!.id;
 const report=await new ReportService(db.runtime,now).report(employee,taskReportSchema.parse({external_id:'priced-report',title:'员工汇报标题',project:'Acme',status:'done',occurred_at:day+'T09:00:00Z',session_id:session,artifacts:[{title:'交付记录',kind:'report',url:'https://example.com/report'}],next:['客户回访']}),'priced-report');
 const pipeline=new DigestPipeline(db.runtime,null,{now});await pipeline.run(org,staff,day);
 const reported=(await db.owner.query('SELECT to_jsonb(r) AS row FROM boss.reported_tasks r WHERE task_id=$1',[report.id])).rows;
 await books.create(admin,input());
 expect((await db.owner.query('SELECT title,status,tokens::text,cost_minor::text AS cost,origin FROM boss.tasks WHERE id=$1',[report.id])).rows).toEqual([{title:'员工汇报标题',status:'done',tokens:'1000000',cost:'1000',origin:'reported'}]);
 await pipeline.run(org,staff,day);
 expect((await db.owner.query('SELECT to_jsonb(r) AS row FROM boss.reported_tasks r WHERE task_id=$1',[report.id])).rows).toEqual(reported);
 await db.owner.query("UPDATE boss.daily_digests SET status='confirmed' WHERE org_id=$1",[org]);
 const snapshot=async()=>(await db.owner.query('SELECT to_jsonb(t) AS task,to_jsonb(d) AS digest FROM boss.tasks t JOIN boss.daily_digests d ON d.member_id=t.member_id AND d.local_date=t.local_date WHERE t.id=$1',[report.id])).rows;
 const frozen=await snapshot();await books.create(admin,input(1,day,2000));
 expect(await snapshot()).toEqual(frozen);expect((await amounts())[0]).toMatchObject({cost:'2000',price_sample:false});
});
it('retains standalone Skill bigint usage and its existing cost when publishing prices',async()=>{
 const reports=new ReportService(db.runtime,now);
 const id=await withOrgTransaction(db.runtime,employee,tx=>reports.skillRun(tx,randomUUID(),skillRunSchema.parse({skill:'priced-skill',version:'1.0.0',member_id:staff,project:'Independent',started_at:day+'T09:00:00Z',duration_ms:1000,tokens:'9007199254740993',status:'succeeded',result:'独立运行完成'})));
 const pipeline=new DigestPipeline(db.runtime,null,{now});await pipeline.run(org,staff,day);await books.create(admin,input());await pipeline.run(org,staff,day);
 expect((await db.owner.query('SELECT tokens::text,cost_minor::text AS cost FROM boss.tasks WHERE id=$1',[id])).rows).toEqual([{tokens:'9007199254740993',cost:'0'}]);
 expect(await amounts()).toEqual([]);
});
