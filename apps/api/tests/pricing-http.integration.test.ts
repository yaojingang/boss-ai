import { DeviceCredentials } from '../../../packages/authn/src/devices.js';
import { DeviceService } from '../../../packages/ingest/src/devices.js';
import type { INestApplication } from '@nestjs/common';
import { afterAll,beforeAll,beforeEach,expect,it } from 'vitest';
import { chromium,expect as browserExpect } from '@playwright/test';
import { createServer } from 'vite';
import { resolve } from 'node:path';
import { mkdirSync } from 'node:fs';
import { AuthService } from '../../../packages/authn/src/auth-service.js';
import { MemberService } from '../../../packages/iam/src/members.js';
import { startTestDatabase,type TestDatabase } from '../../../packages/database/tests/postgres.js';
import { IngestService } from '../../../packages/ingest/src/ingest.js';
import { UsageService } from '../../../packages/ingest/src/usage.js';
import { repriceUsage } from '../../../packages/ingest/src/costs.js';
import { repriceTaskCosts } from '../../../packages/work/src/costs.js';
import { ValueModelService } from '../../../packages/work/src/value-models.js';
import { PriceBookService } from '../../../packages/pricing/src/books.js';
import { createApplication } from '../src/application.js';
import { Browser } from './browser.js';
let db:TestDatabase;let app:INestApplication;let base:string;let org:string;let owner:string;let device:string;
const admin=new Browser(()=>base);const staff=new Browser(()=>base);const input={baseVersion:0,effectiveFrom:'2026-11-10',items:[{modelPattern:'*',input:1000,output:2000,cacheRead:100,cacheWrite:500}]};
beforeAll(async()=>{
 db=await startTestDatabase();const auth=new AuthService(db.auth);const members=new MemberService(db.runtime,auth);
 org=(await db.owner.query<{id:string}>("INSERT INTO boss.orgs(name) VALUES('Pricing acceptance') RETURNING id")).rows[0]!.id;
 for(const name of ['admin','staff']){
  const id=(await db.owner.query<{id:string}>("INSERT INTO boss.members(org_id,kind,name,email) VALUES($1,'human',$2,$3) RETURNING id",[org,name,name+'@example.test'])).rows[0]!.id;
  await auth.setPassword({orgId:org,memberId:id,email:name+'@example.test'},'fixture password 1');
  if(name==='admin'){owner=id;await db.owner.query("INSERT INTO boss.grants(org_id,member_id,role_code,scope_kind) VALUES($1,$2,'system_admin','org'),($1,$2,'boss','org')",[org,id]);}
 }
 device=(await db.owner.query<{id:string}>("INSERT INTO boss.devices(org_id,member_id,name,platform) VALUES($1,$2,'Fixture','darwin') RETURNING id",[org,owner])).rows[0]!.id;
 const priceBooks=new PriceBookService(db.runtime,{reprice:async(tx,scope)=>{await repriceUsage(tx,scope);await repriceTaskCosts(tx,scope);}});
 app=await createApplication({auth,members,priceBooks,devices:new DeviceService(db.runtime,new DeviceCredentials(db.auth)),ingest:new IngestService(db.runtime),valueModels:new ValueModelService(db.runtime),usage:new UsageService(db.runtime,()=>new Date('2026-11-11T08:00:00Z')),cookieSecure:false,probes:{database:async()=>'ok',redis:async()=>'ok',worker:async()=>'ok'}});
 await app.listen(0,'127.0.0.1');base='http://127.0.0.1:'+(app.getHttpServer().address()as{port:number}).port;
 for(const[name,browser]of[['admin',admin],['staff',staff]]as const)expect((await browser.login(name+'@example.test','fixture password 1')).status).toBe(200);
 await new IngestService(db.runtime).recordSessions({orgId:org,memberId:owner,deviceId:device},[{tool:'codex',externalId:'session',project:'Pricing acceptance',turns:1,startedAt:'2026-11-10T08:00:00Z',endedAt:'2026-11-10T09:00:00Z'}]);
});
beforeEach(async()=>{
 await db.owner.query('DELETE FROM boss.usage_daily');await db.owner.query('DELETE FROM boss.usage_records');await db.owner.query('DELETE FROM boss.price_items');await db.owner.query('DELETE FROM boss.price_books');
 await new IngestService(db.runtime).recordUsage({orgId:org,memberId:owner,deviceId:device},[{tool:'codex',sessionExternalId:'session',model:'gpt-5',bucketStart:'2026-11-10T08:00:00Z',input:1_000_000,output:0,cacheRead:0,cacheWrite:0}]);
});
afterAll(async()=>{await app?.close();await db?.close();});
it('requires login, organization model management and CSRF for price publication',async()=>{
 for(const method of ['GET','POST'])expect((await new Browser(()=>base).request(method,'/api/price-books',method==='POST'?input:undefined)).status).toBe(401);
 expect((await staff.request('GET','/api/price-books')).body).toMatchObject({canManage:false,versions:[]});
 expect((await staff.request('POST','/api/price-books',input)).status).toBe(403);
 expect((await admin.request('POST','/api/price-books',input,{csrf:false})).status).toBe(403);
 const response=await admin.request('GET','/api/price-books');expect(response.headers.get('cache-control')).toBe('no-store');
});
it('publishes a version over HTTP, reprices stored usage and rejects stale or forged inputs',async()=>{
 for(const patch of [{orgId:'forged'},{effectiveFrom:'2026-02-29'},{items:[]},{items:[{...input.items[0],input:-1}]}])expect((await admin.request('POST','/api/price-books',{...input,...patch})).status).toBe(422);
 const created=await admin.request('POST','/api/price-books',input);expect(created.status).toBe(201);expect(created.body.version).toBe(1);
 expect((await admin.request('POST','/api/price-books',input)).status).toBe(409);
 expect((await admin.request('GET','/api/usage?days=7')).body).toMatchObject({totals:{cost:1000},price:{sample:false,input:1000}});
 expect((await staff.request('GET','/api/price-books')).body.versions).toHaveLength(1);
});
it('uses real Edge to publish and inspect a price book, correct cost labels and bounded mobile layout',async()=>{
 const web=await createServer({configFile:resolve('apps/web/vite.config.ts'),server:{port:0,proxy:{'^/(api|v1|readyz|healthz)(/|$)':{target:base}}}});
 let browser:Awaited<ReturnType<typeof chromium.launch>>|undefined;
 try{
  await web.listen();const url='http://127.0.0.1:'+(web.httpServer!.address()as{port:number}).port;
  browser=await chromium.launch({channel:'msedge'});const page=await browser.newPage({viewport:{width:1440,height:1000}});
  await page.goto(url+'/model');await page.getByLabel('账号').fill('admin@example.test');await page.getByLabel('密码').fill('fixture password 1');await page.getByRole('button',{name:'登录',exact:true}).click();
  await page.getByRole('button',{name:'价目版本',exact:true}).click();await page.getByRole('button',{name:'新建价目版本'}).click();
  await page.getByLabel('价目生效日期').fill('2026-11-10');await page.getByLabel('模型规则 1').fill('*');
  for(const[label,value]of[['输入价格 1','1000'],['输出价格 1','2000'],['缓存读取价格 1','100'],['缓存写入价格 1','500']]as const)await page.getByLabel(label).fill(value);
  await page.getByRole('button',{name:'保存并重算'}).click();await browserExpect(page.getByText('价目已保存，成本已重算',{exact:true})).toBeVisible();
  mkdirSync('.local/evidence',{recursive:true});await page.evaluate(()=>window.scrollTo(0,0));await page.screenshot({path:'.local/evidence/pricing-desktop.png',fullPage:true});
  await page.goto(url+'/usage');await browserExpect(page.getByText('按价目表计算',{exact:true})).toBeVisible();await browserExpect(page.locator('.metric').filter({has:page.getByText('等价成本',{exact:true})}).getByText('¥10',{exact:true})).toBeVisible();
  const mobile=await browser.newPage({viewport:{width:375,height:900}});await mobile.context().addCookies(await page.context().cookies());await mobile.goto(url+'/model');await mobile.getByRole('button',{name:'价目版本',exact:true}).click();
  await browserExpect(mobile.getByLabel('价目版本选择')).toBeVisible();expect(await mobile.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
  await mobile.getByRole('button',{name:'新建价目版本'}).click();expect(await mobile.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);await mobile.evaluate(()=>window.scrollTo(0,0));await mobile.screenshot({path:'.local/evidence/pricing-mobile.png',fullPage:true});
  await mobile.setViewportSize({width:320,height:900});expect(await mobile.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);await mobile.screenshot({path:'.local/evidence/pricing-320.png',fullPage:true});
 }finally{await browser?.close();await web.close();}
});
