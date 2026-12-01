import { createHmac, randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AuthService } from '../../../packages/authn/src/auth-service.js';
import { ApiKeyCredentials } from '../../../packages/authn/src/api-keys.js';
import { startTestDatabase, type TestDatabase } from '../../../packages/database/tests/postgres.js';
import { withOrgTransaction } from '../../../packages/database/src/transactions.js';
import { MemberService } from '../../../packages/iam/src/members.js';
import { SourceService } from '../../../packages/ingest/src/sources.js';
import { GitWebhookService } from '../../../packages/ingest/src/git-webhooks.js';
import { EvidenceService } from '../../../packages/work/src/evidence.js';
import { DigestPipeline } from '../../../packages/work/src/pipeline.js';
import { DigestService } from '../../../packages/work/src/digests.js';
import { refreshDigests } from '../../../packages/work/src/scheduler.js';
import { createApplication } from '../src/application.js';
import { Browser } from './browser.js';
let database: TestDatabase; let app: INestApplication; let base: string; let orgId: string; let staffId: string; let otherMember: string; let otherSource: string; let sourceId: string; let giteeId: string; let taskId: string;
const clock = () => new Date('2026-11-13T08:00:00Z'); const date = '2026-11-13'; const secret = 'synthetic-signature-secret-for-tests';
const admin = new Browser(() => base); const staff = new Browser(() => base);
const seen: unknown[] = [];
let pipeline: DigestPipeline;
let waitForModel: Promise<void> | null = null; let modelStarted: (()=>void) | null = null; let modelUnavailable = false;
const push = (sha = 'a'.repeat(40), email = 'staff@example.com', at = '2026-11-13T01:00:00Z') => ({ ref: 'refs/heads/main', repository: { full_name: 'acme/app', html_url: 'https://gitee.com/acme/app' }, commits: [{ id: sha, message: 'Deliver report\nCODE MUST STAY OUT', timestamp: at, author: { email }, added: ['private.ts'] }] });
const hook = async (id: string, body: unknown, { provider = 'github', delivery = randomUUID() as string, sign = true, event = 'push', ping = false } = {}) => {
  const raw = typeof body === 'string' ? body : JSON.stringify(body); const timestamp = String(clock().getTime());
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (provider === 'github') { headers['X-GitHub-Event'] = event; headers['X-GitHub-Delivery'] = delivery; if (sign) headers['X-Hub-Signature-256'] = 'sha256=' + createHmac('sha256', secret).update(raw).digest('hex'); }
  else { if(ping) headers['X-Gitee-Ping']='true'; headers['X-Gitee-Event'] = event; headers['X-Gitee-Timestamp'] = timestamp; if (sign) headers['X-Gitee-Token'] = encodeURIComponent(createHmac('sha256', secret).update(timestamp + '\n' + secret).digest('base64')); }
  const response = await fetch(base + '/hooks/git/' + id, { method: 'POST', headers, body: raw });
  return { status: response.status, body: await response.json() };
};
beforeAll(async () => {
  database = await startTestDatabase(); const auth = new AuthService(database.auth); const members = new MemberService(database.runtime, auth);
  orgId = (await database.owner.query("INSERT INTO boss.orgs (name) VALUES ('Acme') RETURNING id")).rows[0].id;
  const otherOrg = (await database.owner.query("INSERT INTO boss.orgs (name) VALUES ('Other Acme') RETURNING id")).rows[0].id;
  for (const name of ['admin', 'staff']) {
    const id = (await database.owner.query("INSERT INTO boss.members (org_id, kind, name, email) VALUES ($1,'human',$2,$3) RETURNING id", [orgId,name,name+'@example.com'])).rows[0].id;
    if (name === 'admin') await database.owner.query("INSERT INTO boss.grants (org_id, member_id, role_code, scope_kind) VALUES ($1,$2,'system_admin','org')",[orgId,id]); else staffId=id;
    await auth.setPassword({orgId,memberId:id,email:name+'@example.com'},'test password 1');
  }
  otherMember=(await database.owner.query("INSERT INTO boss.members (org_id,kind,name,email) VALUES ($1,'human','Other','other@example.com') RETURNING id",[otherOrg])).rows[0].id;
  const registry = new Map<string,{sourceId:string;orgId:string;secret:string}>();
  const sources = new SourceService(database.runtime,new ApiKeyCredentials(database.auth,clock),clock,registry);
  const actor=(await members.loadActor(orgId,(await database.owner.query("SELECT id FROM boss.members WHERE org_id=$1 AND name='admin'",[orgId])).rows[0].id))!;
  sourceId=(await sources.create(actor,{kind:'git',name:'Acme GitHub',provider:'github',repository:'acme/app',project:'Acme product'})).id;
  giteeId=(await sources.create(actor,{kind:'git',name:'Acme Gitee',provider:'gitee',repository:'acme/app',project:'Acme product'})).id;
  otherSource=(await database.owner.query("INSERT INTO boss.sources (org_id,kind,name) VALUES ($1,'git','Other') RETURNING id",[otherOrg])).rows[0].id;
  registry.set(sourceId,{sourceId,orgId,secret});registry.set(giteeId,{sourceId:giteeId,orgId,secret});
  const evidence=new EvidenceService(database.runtime);
  pipeline=new DigestPipeline(database.runtime,{name:'test-model',promptVersion:'digest-v3',complete:async input=>{seen.push(input); const waiting=waitForModel; if(waiting){modelStarted?.();await waiting;} if(modelUnavailable)throw new Error('MODEL_UNAVAILABLE');return{output:{summary:'Acme work',next:[],tasks:input.candidates.map(c=>({index:c.index,title:'Deliver Acme product',status:'done' as const,type:'产品能力' as const,business:60,completion:c.evidence?.length?95:20,reuse:60,strategy:60,reason:`${c.evidence?.length??0} 条 Git 产出`}))}};}},{now:clock});
  const session=(await database.owner.query("INSERT INTO boss.ai_sessions (org_id,member_id,tool,external_id,project,prompt_summary,started_at,ended_at) VALUES ($1,$2,'codex','acme','Acme product','Deliver product','2026-11-13T00:00:00Z','2026-11-13T01:00:00Z') RETURNING id",[orgId,staffId])).rows[0].id;
  await database.owner.query("INSERT INTO boss.usage_records (org_id,member_id,session_id,tool,model,bucket_start,input,output,cache_read,cache_write) VALUES ($1,$2,$3,'codex','test','2026-11-13T00:00:00Z',100,100,0,0)",[orgId,staffId,session]);
  await pipeline.run(orgId,staffId,date);taskId=(await database.owner.query('SELECT id FROM boss.tasks WHERE member_id=$1',[staffId])).rows[0].id;
  app=await createApplication({probes:{database:async()=> 'ok',redis:async()=> 'ok',worker:async()=> 'ok'},auth,members,cookieSecure:false,sources,git:new GitWebhookService(database.runtime,registry,evidence,clock),evidence,digests:new DigestService(database.runtime,pipeline,clock)});
  await app.listen(0,'127.0.0.1');base='http://127.0.0.1:'+(app.getHttpServer().address() as {port:number}).port;
  expect((await admin.login('admin@example.com','test password 1')).status).toBe(200);expect((await staff.login('staff@example.com','test password 1')).status).toBe(200);
  // The existing scheduled refresh is used to reevaluate after new evidence.
  refresh = () => refreshDigests(database.runtime,pipeline,clock());
});
let refresh: () => Promise<unknown>;
afterAll(async()=>{await app?.close();await database?.close();});
describe('signed Git webhook and evidence integration',()=>{
  it('reads the member digest with viewer-scoped task evidence',async()=>{
    const result=await staff.request('GET','/api/digests?date='+date);expect(result.status).toBe(200);expect(result.body.member.id).toBe(staffId);expect(result.body.tasks[0].evidence).toMatchObject({commits:0,pullRequests:0});
  });
  it('requires signatures, binds repository and organization, and preserves raw bytes',async()=>{
    expect((await hook(sourceId,push(),{sign:false})).status).toBe(401);
    expect((await hook(randomUUID(),push())).status).toBe(404);
    expect((await hook(otherSource,push())).status).toBe(404);
    expect((await hook(sourceId,{...push(),repository:{full_name:'other/app'}})).status).toBe(404);
    expect((await hook(sourceId,JSON.stringify(push(),null,2),{delivery:'raw-delivery'})).status).toBe(200);
    expect((await hook(sourceId,push(),{delivery:'raw-delivery'})).status).toBe(409);
  });
  it('deduplicates delivery retries and commit references, matching only the member, business date and mapped project',async()=>{
    const results=await Promise.all(Array.from({length:4},()=>hook(sourceId,push('b'.repeat(40)),{delivery:'same-delivery'})));
    expect(results.every(r=>r.status===200)).toBe(true);expect(results.filter(r=>r.body.status==='accepted')).toHaveLength(1);
    expect((await hook(sourceId,push('b'.repeat(40)))).status).toBe(200);
    expect((await database.owner.query("SELECT count(*)::int AS n FROM boss.artifacts WHERE ref=$1",['b'.repeat(40)])).rows[0].n).toBe(1);
    await hook(sourceId,push('c'.repeat(40),'staff@example.com','2026-11-12T15:59:59Z'));
    await hook(sourceId,push('d'.repeat(40),'staff@example.com','2026-11-12T16:00:00Z'));
    const view=await staff.request('GET','/api/tasks?days=7');const task=view.body.items.find((t:{id:string})=>t.id===taskId);
    expect(task.evidence.commits).toBe(3);expect(task.evidence.items.map((e:{ref:string})=>e.ref)).not.toContain('c'.repeat(40));
    expect(JSON.stringify(task.evidence)).not.toMatch(/CODE MUST|private.ts/);
    expect((await admin.request('GET','/api/tasks?days=7')).body.items).toEqual([]);
  });
  it('feeds only title/type summaries into the next scoring run and keeps human review scores',async()=>{
    const before=(await staff.request('GET','/api/tasks?days=7')).body.items[0].score;
    await refresh();const after=(await staff.request('GET','/api/tasks?days=7')).body.items[0];expect(after.score).toBeGreaterThan(before);
    const input=seen.at(-1) as {candidates:{evidence:{title:string;kind:string}[]}[]};expect(input.candidates[0]!.evidence.length).toBeGreaterThan(0);
    expect(input.candidates[0]!.evidence[0]).toEqual({title:'Deliver report',kind:'commit'});
    expect(JSON.stringify(input)).not.toMatch(/CODE MUST|private.ts|staff@example.com|https:/);
    await database.owner.query('UPDATE boss.value_assessments SET reviewed_score=77,reviewed_by=$2,reviewed_reason=$3,reviewed_at=now() WHERE task_id=$1',[taskId,staffId,'Reviewed']);
    await refresh();expect((await staff.request('GET','/api/tasks?days=7')).body.items[0]).toMatchObject({score:77,reviewed:true});
  });
  it('keeps unknown emails and PR identities pending, authorizes claims, and learns aliases for later deliveries',async()=>{
    await hook(sourceId,push('e'.repeat(40),'alias@example.com'));
    const pending=await admin.request('GET',`/api/sources/${sourceId}/artifacts?pending=true`);expect(pending.status).toBe(200);expect(pending.body.items[0]).toMatchObject({member:null,authorEmail:'alias@example.com'});const id=pending.body.items[0].id;
    const path=`/api/sources/${sourceId}/artifacts/${id}/claim`;
    expect((await new Browser(()=>base).request('POST',path,{memberId:staffId})).status).toBe(401);
    expect((await staff.request('POST',path,{memberId:staffId})).status).toBe(403);
    expect((await admin.request('POST',path,{memberId:staffId},{csrf:false})).status).toBe(403);
    expect((await admin.request('POST',path,{memberId:otherMember})).status).toBe(404);
    expect((await admin.request('POST',`/api/sources/${otherSource}/artifacts/${id}/claim`,{memberId:staffId})).status).toBe(404);
    expect((await admin.request('POST',path,{memberId:staffId})).status).toBe(204);
    await hook(sourceId,push('f'.repeat(40),'alias@example.com'));
    expect((await admin.request('GET',`/api/sources/${sourceId}/artifacts?pending=true`)).body.items).toEqual([]);
    const pr={number:4,title:'Product PR',created_at:'2026-11-13T02:00:00Z',user:{id:42,email:null}};
    await hook(sourceId,{repository:{full_name:'acme/app'},action:'opened',pull_request:pr},{event:'pull_request'});
    const waiting=(await admin.request('GET',`/api/sources/${sourceId}/artifacts?pending=true`)).body.items[0];
    expect((await admin.request('POST',`/api/sources/${sourceId}/artifacts/${waiting.id}/claim`,{memberId:staffId})).status).toBe(204);
    await hook(sourceId,{repository:{full_name:'acme/app'},action:'closed',pull_request:{...pr,merged:true,merged_at:'2026-11-13T03:00:00Z'}},{event:'pull_request'});
    expect((await admin.request('GET',`/api/sources/${sourceId}/artifacts?pending=true`)).body.items).toEqual([]);
    expect((await staff.request('GET','/api/tasks?days=7')).body.items[0].evidence.pullRequests).toBe(2);
  });
  it('accepts Gitee sign mode, deduplicates bodies without delivery IDs and denies cross-organization author matching',async()=>{
    expect((await hook(giteeId,push('1'.repeat(40),'other@example.com'),{provider:'gitee',event:'Push Hook'})).status).toBe(200);
    const retry=await hook(giteeId,push('1'.repeat(40),'other@example.com'),{provider:'gitee',event:'Push Hook'});expect(retry.body.status).toBe('duplicate');
    const records=(await admin.request('GET',`/api/sources/${giteeId}/artifacts?pending=true`)).body.items;expect(records).toHaveLength(1);expect(records[0].member).toBeNull();
    expect((await hook(giteeId,push(),{provider:'gitee',event:'Push Hook',sign:false})).status).toBe(401);
    expect((await admin.request('GET',`/api/sources/${otherSource}/artifacts`)).status).toBe(404);
    expect((await staff.request('GET',`/api/sources/${sourceId}/artifacts`)).status).toBe(403);
    expect((await admin.request('GET',`/api/sources/${sourceId}/artifacts?limit=201`)).status).toBe(422);
  });
  it('reevaluates late evidence for a historical business date during the next scheduled refresh',async()=>{
    const yesterday='2026-11-12';
    await database.owner.query(`INSERT INTO boss.tasks (org_id,member_id,local_date,group_key,title,project,status,started_at,ended_at,origin)
      VALUES ($1,$2,$3,'historical','Historical product','Acme product','done','2026-11-12T00:00:00Z','2026-11-12T01:00:00Z','edited')`,[orgId,staffId,yesterday]);
    const row=(await database.owner.query(`INSERT INTO boss.ai_sessions (org_id,member_id,tool,external_id,project,started_at,ended_at) VALUES ($1,$2,'codex','yesterday','Acme product','2026-11-12T00:00:00Z','2026-11-12T01:00:00Z') RETURNING id`,[orgId,staffId])).rows[0];
    await database.owner.query(`INSERT INTO boss.usage_records (org_id,member_id,session_id,tool,model,bucket_start,input,output,cache_read,cache_write) VALUES ($1,$2,$3,'codex','test','2026-11-12T00:00:00Z',1,1,0,0)`,[orgId,staffId,row.id]);
    await hook(sourceId,push('4'.repeat(40),'staff@example.com','2026-11-12T01:00:00Z'));
    const before=seen.length;await refresh();
    expect((seen.slice(before) as {date:string}[]).map(input=>input.date)).toContain(yesterday);
  });
  it('validates source creation and mutation boundaries, pagination and identity conflicts',async()=>{
    const body={kind:'git',name:'Acme duplicate',provider:'github',repository:'acme/app',project:'Acme product'};
    expect((await admin.request('POST','/api/sources',body)).status).toBe(409);
    expect((await staff.request('POST','/api/sources',{...body,repository:'acme/other'})).status).toBe(403);
    expect((await admin.request('POST','/api/sources',{...body,repository:'../app'})).status).toBe(422);
    expect((await admin.request('POST',`/api/sources/${sourceId}/keys`,{scopes:['events:write'],allowedMemberIds:[staffId]})).status).toBe(404);
    const list=await admin.request('GET','/api/sources');expect(list.body.items.find((row:{id:string})=>row.id===sourceId).git).toMatchObject({configured:true,provider:'github',project:'Acme product'});
    expect(JSON.stringify(list.body)).not.toContain(secret);
    const adminIdForPage=(await database.owner.query("SELECT id FROM boss.members WHERE org_id=$1 AND name='admin'",[orgId])).rows[0].id;
    const grant=(await database.owner.query("INSERT INTO boss.grants (org_id,member_id,role_code,scope_kind) VALUES ($1,$2,'boss','org') RETURNING id",[orgId,adminIdForPage])).rows[0];
    const first=await admin.request('GET',`/api/sources/${sourceId}/artifacts?limit=1`);
    expect(first.status).toBe(200);
    expect(first.body.nextCursor).not.toBeNull();
    {const second=await admin.request('GET',`/api/sources/${sourceId}/artifacts?limit=1&cursor=${first.body.nextCursor}`);expect(second.body.items[0].id).not.toBe(first.body.items[0].id);}
    await database.owner.query('UPDATE boss.grants SET revoked_at=now() WHERE id=$1',[grant.id]);
    expect((await admin.request('POST',`/api/sources/${sourceId}/artifacts/invalid/claim`,{memberId:staffId})).status).toBe(404);
    expect((await admin.request('POST',`/api/sources/${sourceId}/artifacts/${randomUUID()}/claim`,{memberId:staffId})).status).toBe(404);
    expect((await admin.request('POST',`/api/sources/${sourceId}/artifacts/${randomUUID()}/claim`,{})).status).toBe(422);
    await database.owner.query("UPDATE boss.members SET status='disabled' WHERE id=$1",[staffId]);
    await hook(sourceId,push('3'.repeat(40)));
    const pending=(await admin.request('GET',`/api/sources/${sourceId}/artifacts?pending=true`)).body.items.find((row:{ref:string})=>row.ref==='3'.repeat(40));expect(pending).toBeDefined();
    expect((await admin.request('POST',`/api/sources/${sourceId}/artifacts/${pending.id}/claim`,{memberId:staffId})).status).toBe(404);
    await database.owner.query("UPDATE boss.members SET status='active' WHERE id=$1",[staffId]);
    const adminId=(await database.owner.query("SELECT id FROM boss.members WHERE org_id=$1 AND name='admin'",[orgId])).rows[0].id;
    expect((await admin.request('POST',`/api/sources/${sourceId}/artifacts/${pending.id}/claim`,{memberId:adminId})).status).toBe(409);
    expect((await admin.request('POST',`/api/sources/${sourceId}/artifacts/${pending.id}/claim`,{memberId:staffId})).status).toBe(204);
    await database.owner.query("UPDATE boss.sources SET status='disabled' WHERE id=$1",[giteeId]);
    expect((await hook(giteeId,push(),{provider:'gitee',event:'Push Hook'})).status).toBe(401);
    await database.owner.query("UPDATE boss.sources SET status='active' WHERE id=$1",[giteeId]);
  });
  it('keeps newer refresh revisions when evidence arrives during model evaluation and retries unavailable models',async()=>{
    let release!:()=>void;let started!:()=>void;const began=new Promise<void>(resolve=>{started=resolve;});
    waitForModel=new Promise<void>(resolve=>{release=resolve;});modelStarted=started;
    const running=pipeline.run(orgId,staffId,date);
    try{
      await began;waitForModel=null;
      const body=push('5'.repeat(40));body.commits[0]!.message='Concurrent delivery';expect((await hook(sourceId,body)).status).toBe(200);
    }finally{release();waitForModel=null;modelStarted=null;}
    await running;
    expect((await database.owner.query('SELECT revision FROM boss.evidence_refreshes WHERE member_id=$1 AND local_date=$2 AND revision>processed_revision',[staffId,date])).rows).toHaveLength(1);
    modelUnavailable=true;await refresh();
    expect((await database.owner.query('SELECT revision FROM boss.evidence_refreshes WHERE member_id=$1 AND local_date=$2 AND revision>processed_revision',[staffId,date])).rows).toHaveLength(1);
    modelUnavailable=false;await refresh();
    expect((await database.owner.query('SELECT revision FROM boss.evidence_refreshes WHERE member_id=$1 AND local_date=$2 AND revision>processed_revision',[staffId,date])).rows).toHaveLength(0);
    expect(JSON.stringify(seen.at(-1))).toContain('Concurrent delivery');
  });
  it('rolls back deliveries, output and refresh requests together when persistence fails',async()=>{
    await database.owner.query(`CREATE FUNCTION boss.reject_refresh() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'Injected refresh persistence failure'; END $$;
      CREATE TRIGGER reject_refresh BEFORE INSERT ON boss.evidence_refreshes FOR EACH ROW EXECUTE FUNCTION boss.reject_refresh()`);
    try{expect((await hook(sourceId,push('6'.repeat(40)),{delivery:'rollback-delivery'})).status).toBe(500);
      expect((await database.owner.query('SELECT id FROM boss.artifacts WHERE ref=$1',['6'.repeat(40)])).rows).toEqual([]);
      expect((await database.owner.query("SELECT id FROM boss.git_deliveries WHERE external_id='rollback-delivery'")).rows).toEqual([]);
    }finally{await database.owner.query('DROP TRIGGER reject_refresh ON boss.evidence_refreshes; DROP FUNCTION boss.reject_refresh()');}
    expect((await hook(sourceId,push('6'.repeat(40)),{delivery:'rollback-delivery'})).body.status).toBe('accepted');
  });
  it('allows one concurrent claim of output without an author identity',async()=>{
    const body=push('7'.repeat(40));const unknown={...body,commits:[{...body.commits[0],author:{email:null}}]};await hook(sourceId,unknown);
    const item=(await admin.request('GET',`/api/sources/${sourceId}/artifacts?pending=true`)).body.items.find((row:{ref:string})=>row.ref==='7'.repeat(40));
    const adminId=(await database.owner.query("SELECT id FROM boss.members WHERE org_id=$1 AND name='admin'",[orgId])).rows[0].id;
    const results=await Promise.all([admin.request('POST',`/api/sources/${sourceId}/artifacts/${item.id}/claim`,{memberId:staffId}),admin.request('POST',`/api/sources/${sourceId}/artifacts/${item.id}/claim`,{memberId:adminId})]);
    expect(results.map(result=>result.status).sort()).toEqual([204,409]);
  });
  it('ignores provider test payloads and unsupported events without poisoning later deliveries',async()=>{
    const body=push('8'.repeat(40));
    expect((await hook(giteeId,body,{provider:'gitee',event:'Push Hook',ping:true})).body.status).toBe('ignored');
    expect((await database.owner.query('SELECT id FROM boss.artifacts WHERE ref=$1',[body.commits[0]!.id])).rows).toEqual([]);
    expect((await hook(giteeId,body,{provider:'gitee',event:'Push Hook'})).body.status).toBe('accepted');
    expect((await hook(sourceId,push('9'.repeat(40)),{event:'issues',delivery:'header-test'})).body.status).toBe('ignored');
    expect((await hook(sourceId,push('9'.repeat(40)),{delivery:'header-test'})).body.status).toBe('accepted');
  });
  it('rejects a slow stale evaluation after a newer evidence version has already been assessed',async()=>{
    let release!:()=>void;let started!:()=>void;const began=new Promise<void>(resolve=>{started=resolve;});
    waitForModel=new Promise<void>(resolve=>{release=resolve;});modelStarted=started;const slow=pipeline.run(orgId,staffId,date);
    let freshReason:string;
    try{await began;waitForModel=null;const body=push('ab'.repeat(20));body.commits[0]!.message='Latest evidence version';await hook(sourceId,body);await pipeline.run(orgId,staffId,date);
      freshReason=(await database.owner.query('SELECT reason FROM boss.value_assessments WHERE task_id=$1',[taskId])).rows[0].reason;
    }finally{release();waitForModel=null;modelStarted=null;}
    expect((await slow).skipped).toBe('stale');
    expect((await database.owner.query('SELECT reason FROM boss.value_assessments WHERE task_id=$1',[taskId])).rows[0].reason).toBe(freshReason!);
  });
  it('refreshes only the requested member on historical dates',async()=>{
    const peer=(await database.owner.query("INSERT INTO boss.members (org_id,kind,name,email) VALUES ($1,'human','Acme peer','peer@example.com') RETURNING id",[orgId])).rows[0].id;
    const session=(await database.owner.query(`INSERT INTO boss.ai_sessions (org_id,member_id,tool,external_id,project,started_at,ended_at) VALUES ($1,$2,'codex','peer-yesterday','Acme peer project','2026-11-12T00:00:00Z','2026-11-12T01:00:00Z') RETURNING id`,[orgId,peer])).rows[0].id;
    await database.owner.query(`INSERT INTO boss.usage_records (org_id,member_id,session_id,tool,model,bucket_start,input,output,cache_read,cache_write) VALUES ($1,$2,$3,'codex','test','2026-11-12T00:00:00Z',1,1,0,0)`,[orgId,peer,session]);
    await pipeline.run(orgId,peer,'2026-11-12');
    await hook(sourceId,push('cd'.repeat(20),'staff@example.com','2026-11-12T01:00:00Z'));
    const before=seen.length;await refresh();
    const refreshed=seen.slice(before) as {member:string;date:string}[];expect(refreshed.filter(input=>input.date==='2026-11-12').map(input=>input.member)).toContain('staff');expect(refreshed.map(input=>input.member)).not.toContain('Acme peer');
  });
  it('retains a newly queued request when two runs cross consumption of an older request',async()=>{
    await hook(sourceId,push('ef'.repeat(20)));let release!:()=>void;let started!:()=>void;const began=new Promise<void>(resolve=>{started=resolve;});
    waitForModel=new Promise<void>(resolve=>{release=resolve;});modelStarted=started;const slow=pipeline.run(orgId,staffId,date);
    try{await began;waitForModel=null;await pipeline.run(orgId,staffId,date);await hook(sourceId,push('12'.repeat(20)));}
    finally{release();waitForModel=null;modelStarted=null;}
    await slow;expect((await database.owner.query('SELECT revision FROM boss.evidence_refreshes WHERE member_id=$1 AND local_date=$2 AND revision>processed_revision',[staffId,date])).rows).toHaveLength(1);
    await refresh();
  });
  it('keeps private-task links behind task visibility and freezes confirmed digests',async()=>{
    await staff.request('PATCH',`/api/tasks/${taskId}`,{private:true});
    const adminId=(await database.owner.query("SELECT id FROM boss.members WHERE org_id=$1 AND name='admin'",[orgId])).rows[0].id;
    await database.owner.query("INSERT INTO boss.grants (org_id,member_id,role_code,scope_kind) VALUES ($1,$2,'boss','org')",[orgId,adminId]);
    expect((await admin.request('GET','/api/tasks?days=7')).body.items.map((row:{id:string})=>row.id)).not.toContain(taskId);
    const visibleEvidence=(await admin.request('GET',`/api/sources/${sourceId}/artifacts`)).body.items;
    expect(visibleEvidence.map((row:{ref:string})=>row.ref)).not.toContain('b'.repeat(40));
    await staff.request('PATCH',`/api/tasks/${taskId}`,{private:false});
    await staff.request('POST','/api/digests/confirm',{date});
    const count=(await database.owner.query('SELECT count(*)::int AS n FROM boss.task_artifacts WHERE task_id=$1',[taskId])).rows[0].n;
    await hook(sourceId,push('2'.repeat(40)));await refresh();
    expect((await database.owner.query('SELECT count(*)::int AS n FROM boss.task_artifacts WHERE task_id=$1',[taskId])).rows[0].n).toBe(count);
    await withOrgTransaction(database.runtime,{orgId},async({client})=>expect((await client.query('SELECT id FROM boss.artifacts WHERE org_id<>$1',[orgId])).rows).toEqual([]));
    await expect(database.auth.query('SELECT * FROM boss.artifacts')).rejects.toThrow(/permission denied/);
  });
});
