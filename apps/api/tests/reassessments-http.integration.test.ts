import type { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { chromium, expect as browserExpect } from '@playwright/test';
import { createServer } from 'vite';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { AuthService } from '../../../packages/authn/src/auth-service.js';
import { startTestDatabase, type TestDatabase } from '../../../packages/database/tests/postgres.js';
import { MemberService } from '../../../packages/iam/src/members.js';
import { DigestPipeline } from '../../../packages/work/src/pipeline.js';
import { DigestService } from '../../../packages/work/src/digests.js';
import type { DigestModel } from '../../../packages/work/src/model.js';
import { ReassessmentService } from '../../../packages/work/src/reassessments.js';
import { ValueModelService } from '../../../packages/work/src/value-models.js';
import { createApplication } from '../src/application.js';
import { Browser } from './browser.js';
let db:TestDatabase;let app:INestApplication;let base:string;let service:ReassessmentService;let task:string;
const admin=new Browser(()=>base);const staff=new Browser(()=>base);const config=new Browser(()=>base);
const body={from:'2026-11-13',to:'2026-11-13',baseVersion:'v2'};
beforeAll(async()=>{
  db=await startTestDatabase();const auth=new AuthService(db.auth);const members=new MemberService(db.runtime,auth);
  const org=(await db.owner.query<{id:string}>("INSERT INTO boss.orgs(name) VALUES('Acme') RETURNING id")).rows[0]!.id;
  const ids:Record<string,string>={};
  for(const name of ['admin','staff','config']){
    ids[name]=(await db.owner.query<{id:string}>("INSERT INTO boss.members(org_id,kind,name,email) VALUES($1,'human',$2,$3) RETURNING id",[org,name,name+'@example.com'])).rows[0]!.id;
    await auth.setPassword({orgId:org,memberId:ids[name]!,email:name+'@example.com'},'example password 1');
    if(name!=='staff')await db.owner.query("INSERT INTO boss.grants(org_id,member_id,role_code,scope_kind) VALUES($1,$2,'system_admin','org')",[org,ids[name]]);
  }
  await db.owner.query("INSERT INTO boss.grants(org_id,member_id,role_code,scope_kind) VALUES($1,$2,'boss','org')",[org,ids.admin]);
  task=(await db.owner.query<{id:string}>("INSERT INTO boss.tasks(org_id,member_id,local_date,group_key,title,project,type,status,tokens,cost_minor,sessions,started_at,ended_at) VALUES($1,$2,'2026-11-13','task','Public task','Acme','产品能力','done',1000,5,1,now(),now()) RETURNING id",[org,ids.staff])).rows[0]!.id;
  await db.owner.query("INSERT INTO boss.value_assessments(org_id,task_id,model_version,dimensions,score,grade,reason) VALUES($1,$2,'v1','{}',70,'B','Old evidence')",[org,task]);
  const model:DigestModel={name:'fixture',promptVersion:'fixture-v1',async complete(input){return{output:{summary:'Unused',next:[],tasks:input.candidates.map(c=>({index:c.index,title:c.project,status:'done',type:'产品能力',business:70,completion:70,reuse:70,strategy:90,reason:'Focus project evidence'}))}};}};
  const pipeline=new DigestPipeline(db.runtime,model);service=new ReassessmentService(db.runtime,pipeline);
  const valueModels=new ValueModelService(db.runtime);
  await valueModels.create((await members.loadActor(org,ids.admin!))!,{baseVersion:'v1',weights:{business:0,completion:0,reuse:0,strategy:100,efficiency:0},gradeBands:{A:80,B:60,C:40},focusProjects:['Acme']});
  app=await createApplication({auth,members,cookieSecure:false,valueModels,reassessments:service,digests:new DigestService(db.runtime,pipeline,()=>new Date('2026-11-13T08:00:00Z')),probes:{database:async()=> 'ok',redis:async()=> 'ok',worker:async()=> 'ok'}});
  await app.listen(0,'127.0.0.1');base='http://127.0.0.1:'+(app.getHttpServer().address()as{port:number}).port;
  for(const[name,browser]of[['admin',admin],['staff',staff],['config',config]]as const)expect((await browser.login(name+'@example.com','example password 1')).status).toBe(200);
});
beforeEach(async()=>{await db.owner.query('DELETE FROM boss.reassessment_runs');});
afterAll(async()=>{await app?.close();await db?.close();});
it('requires login, organization model management and CSRF without exposing task data',async()=>{
  for(const method of ['GET','POST']){
    expect((await new Browser(()=>base).request(method,'/api/value-models/reassessments',method==='POST'?body:undefined)).status).toBe(401);
    expect((await staff.request(method,'/api/value-models/reassessments',method==='POST'?body:undefined)).status).toBe(403);
  }
  expect((await admin.request('POST','/api/value-models/reassessments',body,{csrf:false})).status).toBe(403);
  const view=await admin.request('GET','/api/value-models/reassessments');expect(view.status).toBe(200);expect(view.headers.get('cache-control')).toBe('no-store');expect(view.body.runs).toEqual([]);
});
it('accepts a bounded request, exposes progress and rejects stale or forged input',async()=>{
  for(const patch of [{orgId:'other'},{from:'2026-10-01'},{baseVersion:'v1'}])expect((await admin.request('POST','/api/value-models/reassessments',{...body,...patch})).status).toBe(patch.baseVersion?409:422);
  expect((await admin.request('POST','/api/value-models/reassessments',body)).status).toBe(201);
  expect((await admin.request('POST','/api/value-models/reassessments',body)).status).toBe(409);
  await service.processNext();
  const progress=(await admin.request('GET','/api/value-models/reassessments')).body;
  expect(progress.runs[0]).toMatchObject({status:'completed',updatedTasks:1});
  expect(JSON.stringify(progress)).not.toMatch(/Public task|taskIds|memberId|requester_id/);
  expect((await config.request('GET','/api/value-models/reassessments')).body.runs[0]).toMatchObject({updatedTasks:null,skipped:null,failed:null});
});
it('uses real Edge to submit a range, view progress and open immutable review history',async()=>{
  const web=await createServer({configFile:resolve('apps/web/vite.config.ts'),server:{port:0,proxy:{'^/(api|v1|readyz|healthz)(/|$)':{target:base}}}});
  let browser:Awaited<ReturnType<typeof chromium.launch>>|undefined;
  try{
    await web.listen();const url='http://127.0.0.1:'+(web.httpServer!.address()as{port:number}).port;
    browser=await chromium.launch({channel:'msedge'});const page=await browser.newPage({viewport:{width:1440,height:1000}});
    await page.goto(url+'/model');await page.getByLabel('账号').fill('admin@example.com');await page.getByLabel('密码').fill('example password 1');await page.getByRole('button',{name:'登录'}).click();
    await page.getByRole('button',{name:'按日期重评'}).click();
    await page.getByLabel('重评开始日期').fill('2026-11-13');await page.getByLabel('重评结束日期').fill('2026-11-13');
    await page.getByRole('button',{name:'提交重评'}).click();await browserExpect(page.getByText('等待处理',{exact:true})).toBeVisible();
    await service.processNext();await browserExpect(page.getByText('重评完成',{exact:true})).toBeVisible({timeout:8000});
    await browserExpect(page.getByText('已更新 1 项评分')).toBeVisible();
    mkdirSync('.local/followup',{recursive:true});await page.screenshot({path:'.local/followup/edge-reassessment.png',fullPage:true});
    expect((await admin.request('PUT',`/api/tasks/${task}/review`,{score:95,reason:'Verified delivery'})).status).toBe(204);
    await page.goto(url+'/tasks');await page.getByRole('button',{name:'复核记录：Public task'}).click();
    await browserExpect(page.getByText('9 分 → 9.5 分')).toBeVisible();await browserExpect(page.getByText('Verified delivery',{exact:true}).last()).toBeVisible();
    await page.screenshot({path:'.local/followup/edge-history.png',fullPage:true});
    const mobile=await browser.newPage({viewport:{width:375,height:900}});await mobile.context().addCookies(await page.context().cookies());
    await mobile.goto(url+'/model');await mobile.getByRole('button',{name:'按日期重评'}).click();await browserExpect(mobile.getByLabel('重评开始日期')).toBeVisible();
    expect(await mobile.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
    await mobile.screenshot({path:'.local/followup/edge-mobile.png',fullPage:true});
  }finally{await browser?.close();await web.close();}
},60000);
