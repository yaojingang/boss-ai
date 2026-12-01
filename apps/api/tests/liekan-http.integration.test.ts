import { createHmac, randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { beforeAll,afterAll,describe,it,expect } from 'vitest';
import { startTestDatabase,type TestDatabase } from '../../../packages/database/tests/postgres.js';
import { withOrgTransaction } from '../../../packages/database/src/transactions.js';
import { AuthService } from '../../../packages/authn/src/auth-service.js';
import { ApiKeyCredentials } from '../../../packages/authn/src/api-keys.js';
import { SourceService } from '../../../packages/ingest/src/sources.js';
import { MemberService } from '../../../packages/iam/src/members.js';
import { EvidenceService } from '../../../packages/work/src/evidence.js';
import { LiekanService } from '../../../packages/integrations/src/liekan/service.js';
import type { LiekanConfig } from '../../../packages/integrations/src/liekan/protocol.js';
import { createApplication } from '../src/application.js';
import { Browser } from './browser.js';
import { computeAttention } from '../../../packages/analytics/src/overview.js';
let db:TestDatabase;let app:INestApplication;let base:string;let orgId:string;let memberId:string;let otherOrg:string;let auth:AuthService;let service:LiekanService;let members:MemberService;
const sourceId=randomUUID(),gatewayId=randomUUID();const secret='synthetic-liekan-secret-32-characters';let now=new Date('2026-11-13T18:00:00Z');
const admin=new Browser(()=>base),staff=new Browser(()=>base);let pages:unknown[]=[];let requests:URL[]=[];let unavailable=false;
const call=(id='req1')=>({externalId:id,memberEmail:'staff@example.com',model:'model',occurredAt:'2026-11-13T01:00:00Z',input:'9007199254740993',output:'5',cacheRead:'0',cacheWrite:'0',costCents:'17'});
const output=(id='report1')=>({kind:'report',externalId:id,memberEmail:'staff@example.com',title:'完成报告',url:'https://geo.example.com/reports/1',occurredAt:'2026-11-13T01:00:00Z'});
const hook=async(body:unknown,delivery=randomUUID() as string,{sign=true,id=sourceId,stamp=String(now.getTime())}={})=>{
  const raw=JSON.stringify(body);const headers:Record<string,string>={'Content-Type':'application/json','X-Liekan-Timestamp':stamp,'X-Liekan-Delivery':delivery};
  if(sign)headers['X-Liekan-Signature']='sha256='+createHmac('sha256',secret).update(stamp+'\n'+delivery+'\n'+raw).digest('hex');
  const r=await fetch(base+'/hooks/liekan/'+id,{method:'POST',headers,body:raw});return{status:r.status,body:await r.json()};
};
beforeAll(async()=>{
  db=await startTestDatabase();auth=new AuthService(db.auth);members=new MemberService(db.runtime,auth);
  orgId=(await db.owner.query("INSERT INTO boss.orgs(name) VALUES('Acme') RETURNING id")).rows[0].id;
  otherOrg=(await db.owner.query("INSERT INTO boss.orgs(name) VALUES('Other') RETURNING id")).rows[0].id;
  for(const name of ['admin','staff']){
    const id=(await db.owner.query("INSERT INTO boss.members(org_id,kind,name,email) VALUES($1,'human',$2,$3) RETURNING id",[orgId,name,name+'@example.com'])).rows[0].id;
    if(name==='admin')await db.owner.query("INSERT INTO boss.grants(org_id,member_id,role_code,scope_kind) VALUES($1,$2,'system_admin','org'),($1,$2,'boss','org')",[orgId,id]);else memberId=id;
    await auth.setPassword({orgId,memberId:id,email:name+'@example.com'},'test password 1');
  }
  const config:LiekanConfig={orgId,portalUrl:'https://geo.example.com',outputs:[{sourceId,secret,project:'Acme'}],gateway:{sourceId:gatewayId,url:'https://geo.example.com/boss/calls',token:secret}};
  const sources=new SourceService(db.runtime,new ApiKeyCredentials(db.auth));
  service=new LiekanService(db.runtime,config,sources,new EvidenceService(db.runtime),()=>now,async(url,init)=>{
    requests.push(new URL(String(url)));expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer '+secret);
    if(unavailable)throw new Error('upstream secret must not escape');
    return new Response(JSON.stringify(pages[requests.length-1]??{items:[],nextCursor:null}),{headers:{'Content-Type':'application/json'}});
  });
  app=await createApplication({probes:{database:async()=> 'ok',redis:async()=> 'ok',worker:async()=> 'ok'},auth,members,cookieSecure:false,liekan:service});
  await app.listen(0,'127.0.0.1');base=await app.getUrl();
  await admin.login('admin@example.com','test password 1');await staff.login('staff@example.com','test password 1');
});
afterAll(async()=>{await app?.close();await db?.close();});
describe('Liekan BOSS consumer',()=>{
  it('exposes only safe capability metadata to administrators',async()=>{
    expect((await staff.request('GET','/api/integrations/liekan')).status).toBe(403);
    const r=await admin.request('GET','/api/integrations/liekan');expect(r.status).toBe(200);expect(r.body).toMatchObject({enabled:true,gateway:true,oidc:false});expect(JSON.stringify(r.body)).not.toContain(secret);
  });
  it('validates raw signatures, replay windows and server-bound source identity',async()=>{
    expect((await hook(output(),'unsigned',{sign:false})).status).toBe(401);
    expect((await hook(output(),'stale',{stamp:String(now.getTime()-300001)})).status).toBe(401);
    expect((await hook(output(),'unknown',{id:randomUUID()})).status).toBe(404);
    expect((await hook({...output(),orgId:otherOrg})).status).toBe(422);
    expect((await hook({...output(),url:'bad-url'})).status).toBe(422);
    expect((await hook({...output(),url:'https://other.example.com/r'})).status).toBe(422);
  });
  it('stores completed outputs once, redacts titles, strips URL credentials and refreshes historical task scoring',async()=>{
    const task=(await db.owner.query("INSERT INTO boss.tasks(org_id,member_id,local_date,group_key,title,project,status,started_at,ended_at,origin) VALUES($1,$2,'2026-11-13','report','Report','Acme','done','2026-11-13T00:00:00Z','2026-11-13T01:00:00Z','edited') RETURNING id",[orgId,memberId])).rows[0];
    const r=await hook({...output(),title:'报告 password=secret-value'} ,'delivery-1');expect(r).toMatchObject({status:200,body:{status:'accepted',artifacts:1}});
    expect((await hook({...output(),title:'报告 password=secret-value'},'delivery-1')).body.status).toBe('duplicate');
    expect((await hook(output(),'delivery-1')).status).toBe(409);
    const row=(await db.owner.query('SELECT a.*,t.task_id FROM boss.artifacts a JOIN boss.task_artifacts t ON t.artifact_id=a.id WHERE t.task_id=$1',[task.id])).rows[0];
    expect(row.member_id).toBe(memberId);expect(row.kind).toBe('report');expect(row.title).not.toContain('secret-value');
    expect((await db.owner.query('SELECT revision FROM boss.evidence_refreshes WHERE member_id=$1',[memberId])).rows).toHaveLength(1);
    expect((await hook({...output('unknown'),memberEmail:'nobody@example.com'})).status).toBe(200);
    expect((await db.owner.query("SELECT member_id FROM boss.artifacts WHERE ref='unknown'")).rows[0].member_id).toBeNull();
    await hook({...output('public-url'),url:'https://geo.example.com/report/2?token=private#private'});
    expect((await db.owner.query("SELECT url FROM boss.artifacts WHERE ref='public-url'")).rows[0].url).toBe('https://geo.example.com/report/2');
  });
  it('pulls paginated calls using exact integers, external-ID deduplication and a committed day receipt',async()=>{
    pages=[{items:[call()],nextCursor:'page-2'},{items:[call(),call('req2')],nextCursor:null}];requests=[];
    const r=await admin.request('POST','/api/integrations/liekan/pull',{});expect(r.status).toBe(200);expect(r.body).toMatchObject({status:'complete',calls:2});
    expect(requests).toHaveLength(2);expect(requests[0]!.searchParams.get('from')).toBe('2026-11-12T16:00:00.000Z');expect(requests[1]!.searchParams.get('cursor')).toBe('page-2');
    const rows=(await db.owner.query('SELECT input::text,cost_minor::text,member_id FROM boss.liekan_calls')).rows;expect(rows).toHaveLength(2);expect(rows[0]).toMatchObject({input:'9007199254740993',cost_minor:'17',member_id:memberId});
    expect((await admin.request('POST','/api/integrations/liekan/pull',{})).body.status).toBe('complete');expect(requests).toHaveLength(2);
    const reconciliation=await admin.request('GET','/api/integrations/liekan/reconciliation?date=2026-11-13');expect(reconciliation.status).toBe(200);expect(reconciliation.body.items[0]).toMatchObject({model:'model',gatewayTokens:'18014398509481996',localTokens:'0',difference:'18014398509481996',costCents:'34'});
    expect((await db.owner.query('SELECT * FROM boss.usage_daily')).rows).toHaveLength(0);
    await withOrgTransaction(db.runtime,{orgId},async({client})=>{
      const value=await computeAttention(client,{members:[{id:memberId,name:'Staff'}],date:'2026-11-14',timezone:'Asia/Shanghai',now,viewerId:memberId,gateway:service});
      expect(value.attention).toContainEqual(expect.objectContaining({kind:'gateway',memberId,difference:'18014398509481996',date:'2026-11-13'}));
      expect(await service.attention(client,[],'2026-11-14','Asia/Shanghai')).toEqual([]);
    });
  });
  it('denies mutation without CSRF, staff access, cross-org access and bypass of RLS',async()=>{
    expect((await admin.request('POST','/api/integrations/liekan/pull',{}, {csrf:false})).status).toBe(403);
    expect((await staff.request('POST','/api/integrations/liekan/pull',{})).status).toBe(403);
    const actor=(await members.loadActor(orgId,memberId))!;
    await expect(service.status({...actor,orgId:otherOrg})).rejects.toMatchObject({code:'NOT_FOUND'});
    await withOrgTransaction(db.runtime,{orgId:otherOrg},async({client})=>expect((await client.query('SELECT * FROM boss.liekan_calls')).rows).toHaveLength(0));
    await expect(db.runtime.query('SELECT * FROM boss_auth.oidc_identities')).rejects.toMatchObject({code:'42501'});
  });
  it('rolls back incomplete pagination, records a safe failure and retries the same day',async()=>{
    now=new Date('2026-11-14T18:00:00Z');requests=[];pages=[{items:[{...call('req3'),occurredAt:'2026-11-14T01:00:00Z'}],nextCursor:'repeat'},{items:[],nextCursor:'repeat'}];
    expect((await admin.request('POST','/api/integrations/liekan/pull',{})).status).toBe(503);
    expect((await db.owner.query("SELECT * FROM boss.liekan_calls WHERE external_id='req3'")).rows).toHaveLength(0);
    expect((await db.owner.query("SELECT status FROM boss.liekan_pulls WHERE local_date='2026-11-14'")).rows[0].status).toBe('failed');
    requests=[];pages=[];unavailable=true;expect((await admin.request('POST','/api/integrations/liekan/pull',{})).body).not.toContain(secret);
    unavailable=false;requests=[];expect((await admin.request('POST','/api/integrations/liekan/pull',{})).body.status).toBe('complete');
  });
  it('keeps the integration disabled without outbound requests',async()=>{
    const off=new LiekanService(db.runtime,null,new SourceService(db.runtime,new ApiKeyCredentials(db.auth)),new EvidenceService(db.runtime));
    const actor=(await members.loadActor(orgId,(await db.owner.query("SELECT id FROM boss.members WHERE name='admin'")).rows[0].id))!;
    expect(await off.status(actor)).toMatchObject({enabled:false});await expect(off.pull(actor)).rejects.toMatchObject({code:'INTEGRATION_NOT_CONFIGURED'});expect(await off.pullDue()).toMatchObject({status:'disabled'});
    await expect(off.receive(sourceId,{},undefined,{})).rejects.toMatchObject({code:'NOT_FOUND'});
    await withOrgTransaction(db.runtime,{orgId},async({client})=>expect(await off.attention(client,[memberId],'2026-11-13','Asia/Shanghai')).toEqual([]));
  });
  it('recovers prior failed days and missing dates after a manual later-day pull',async()=>{
    now=new Date('2026-11-17T18:00:00Z');pages=[];requests=[];
    expect((await admin.request('POST','/api/integrations/liekan/pull',{date:'2026-11-16'})).status).toBe(200);
    requests=[];await service.pullDue();expect(requests[0]!.searchParams.get('from')).toBe('2026-11-14T16:00:00.000Z');
    expect((await admin.request('POST','/api/integrations/liekan/pull',{date:'2026-11-18'})).status).toBe(422);
    expect((await admin.request('POST','/api/integrations/liekan/pull',{date:'bad'})).status).toBe(422);
  });
  it('paginates reconciliation after scope filtering without dropping the 201st model',async()=>{
    await db.owner.query(`INSERT INTO boss.usage_daily(org_id,member_id,local_date,tool,model,project,input,output,cache_read,cache_write,cost_minor,sessions)
      SELECT $1,$2,'2026-11-13','codex','unused-'||n,'Acme',1,1,0,0,0,1 FROM generate_series(1,201)n`,[orgId,memberId]);
    const session=(await db.owner.query("INSERT INTO boss.ai_sessions(org_id,member_id,tool,external_id,project,started_at,ended_at) VALUES($1,$2,'codex','page','Acme','2026-11-13T00:00:00Z','2026-11-13T01:00:00Z') RETURNING id",[orgId,memberId])).rows[0].id;
    await db.owner.query("INSERT INTO boss.usage_records(org_id,member_id,session_id,tool,model,bucket_start,input,output,cache_read,cache_write) SELECT $1,$2,$3,'codex','page-'||n,'2026-11-13T00:00:00Z',1,1,0,0 FROM generate_series(1,201)n",[orgId,memberId,session]);
    const first=await admin.request('GET','/api/integrations/liekan/reconciliation?date=2026-11-13&limit=200');expect(first.body.items).toHaveLength(200);expect(first.body.nextCursor).toBeTruthy();
    const next=await admin.request('GET','/api/integrations/liekan/reconciliation?date=2026-11-13&limit=200&cursor='+first.body.nextCursor);expect(next.body.items).toHaveLength(2);expect(next.body.nextCursor).toBeNull();
    expect((await admin.request('GET','/api/integrations/liekan/reconciliation?date=2026-11-13&cursor=invalid')).status).toBe(422);
    await withOrgTransaction(db.runtime,{orgId},async({client})=>expect(await service.attention(client,[memberId],'2026-11-13','Asia/Shanghai')).toContainEqual(expect.objectContaining({kind:'gateway',difference:'-2'})));
  });
});
