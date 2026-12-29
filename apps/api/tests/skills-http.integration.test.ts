import type { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { AuthService } from '../../../packages/authn/src/auth-service.js';
import { ApiKeyCredentials } from '../../../packages/authn/src/api-keys.js';
import { PersonalTokenCredentials } from '../../../packages/authn/src/personal-tokens.js';
import { PersonalAccessService } from '../../../packages/iam/src/personal-access.js';
import { MemberService } from '../../../packages/iam/src/members.js';
import { SourceService } from '../../../packages/ingest/src/sources.js';
import { SkillsService } from '../../../packages/skills/src/service.js';
import { ReportService } from '../../../packages/work/src/reports.js';
import { DigestService } from '../../../packages/work/src/digests.js';
import { DigestPipeline } from '../../../packages/work/src/pipeline.js';
import type { DigestInput } from '../../../packages/work/src/model.js';
import { DEFAULT_VALUE_MODEL } from '../../../packages/contracts/src/value-models.js';
import { refreshDigests } from '../../../packages/work/src/scheduler.js';
import { startTestDatabase, type TestDatabase } from '../../../packages/database/tests/postgres.js';
import { createApplication } from '../src/application.js';
import { Browser } from './browser.js';

let db: TestDatabase; let app: INestApplication; let base: string; let org: string; let staffId: string; let adminId: string; let agentId: string; let outsider: string; let sourceId: string; let key: string; let token: string;
const now = () => new Date('2026-11-13T04:00:00Z');
const admin = new Browser(() => base); const staff = new Browser(() => base);
const configOnly=new Browser(()=>base);
let pipeline: DigestPipeline;
const manifest = () => ({ name: 'acme-build', version: '1.0.0', owner: staffId, description: '构建产品', inputs: { project: 'string' }, outputs: { url: 'string' }, value_tags: ['产品能力'] });
const run = () => ({ skill: 'acme-build', version: '1.0.0', member_id: agentId, project: 'Acme', started_at: '2026-11-13T01:00:00Z', duration_ms: 1000, tokens: '123', status: 'succeeded', result: '产品构建完成', artifacts: [{ title: '发布记录', kind: 'deploy', url: 'https://example.com/release/1' }] });
const machine = async (path: string, body?: unknown, bearer = key, idempotency: string = randomUUID(), method = 'POST') => {
  const response = await fetch(base + path, { method, headers: { authorization: 'Bearer ' + bearer, 'content-type': 'application/json', 'idempotency-key': idempotency }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: response.status, body: await response.json() as Awaited<ReturnType<Browser['request']>>['body'] };
};

beforeAll(async () => {
  db = await startTestDatabase(); const auth = new AuthService(db.auth); const members = new MemberService(db.runtime, auth);
  org = (await db.owner.query("INSERT INTO boss.orgs (name) VALUES ('Acme') RETURNING id")).rows[0].id;
  const otherOrg = (await db.owner.query("INSERT INTO boss.orgs (name) VALUES ('Other') RETURNING id")).rows[0].id;
  outsider = (await db.owner.query("INSERT INTO boss.members (org_id,kind,name) VALUES ($1,'human','Other') RETURNING id", [otherOrg])).rows[0].id;
  for (const name of ['admin', 'staff','config']) {
    const id = (await db.owner.query("INSERT INTO boss.members (org_id,kind,name,email) VALUES ($1,'human',$2,$3) RETURNING id", [org, name, name + '@example.com'])).rows[0].id;
    if (name !== 'staff') { if(name==='admin')adminId = id; await db.owner.query("INSERT INTO boss.grants (org_id,member_id,role_code,scope_kind) VALUES ($1,$2,'system_admin','org')", [org, id]);if(name==='admin') await db.owner.query("INSERT INTO boss.grants (org_id,member_id,role_code,scope_kind) VALUES ($1,$2,'boss','org')",[org,id]); } else staffId = id;
    await auth.setPassword({ orgId: org, memberId: id, email: name + '@example.com' }, 'example password 1');
  }
  agentId = (await db.owner.query("INSERT INTO boss.members (org_id,kind,name,owner_member_id) VALUES ($1,'agent','Build agent',$2) RETURNING id", [org, staffId])).rows[0].id;
  const sources = new SourceService(db.runtime, new ApiKeyCredentials(db.auth), now);
  const reports = new ReportService(db.runtime, now);
  const access = new PersonalAccessService(db.runtime, new PersonalTokenCredentials(db.auth, now), now);
  pipeline = new DigestPipeline(db.runtime, null, { now });
  app = await createApplication({ probes: { database: async () => 'ok', redis: async () => 'ok', worker: async () => 'ok' }, auth, members, cookieSecure: false, sources, reports, personalAccess: access, skills: new SkillsService(db.runtime, reports, now), digests: new DigestService(db.runtime, pipeline, now) });
  await app.listen(0, '127.0.0.1'); base = `http://127.0.0.1:${(app.getHttpServer().address() as { port: number }).port}`;
  expect((await admin.login('admin@example.com', 'example password 1')).status).toBe(200); expect((await staff.login('staff@example.com', 'example password 1')).status).toBe(200);
  expect((await configOnly.login('config@example.com','example password 1')).status).toBe(200);
  sourceId = (await admin.request('POST', '/api/sources', { kind: 'system', name: 'Acme automation' })).body.id;
  key = (await admin.request('POST', `/api/sources/${sourceId}/keys`, { scopes: ['skills:register', 'skills:run', 'tasks:report'], allowedMemberIds: [staffId, agentId] })).body.token;
});
afterAll(async () => { await app?.close(); await db?.close(); });

describe('Skill, Agent and proactive reporting', () => {
  it('registers a manifest through a scoped key and serves a real, empty registry beforehand', async () => {
    expect((await staff.request('GET', '/api/skills')).body.items).toEqual([]);
    expect((await machine('/v1/skills/acme-build', manifest(), key, undefined, 'PUT')).status).toBe(200);
    const result = await admin.request('GET', '/api/skills'); expect(result.body.items[0]).toMatchObject({ name: 'acme-build', version: '1.0.0', todayRuns: 0 });
    expect((await machine('/v1/skills/another', manifest(), key, undefined, 'PUT')).status).toBe(422);
    expect((await machine('/v1/skills/acme-build', { ...manifest(), owner: outsider }, key, undefined, 'PUT')).status).toBe(404);
  });
  it('rejects registration without scope or permission, malformed input and untrusted owners', async () => {
    const limited = (await admin.request('POST', `/api/sources/${sourceId}/keys`, { scopes: ['events:write'], allowedMemberIds: [staffId] })).body.token;
    expect((await machine('/v1/skills/acme-build', manifest(), limited, undefined, 'PUT')).status).toBe(403);
    expect((await machine('/v1/skills/acme-build', manifest(), 'invalid', undefined, 'PUT')).status).toBe(401);
    expect((await staff.request('POST', '/api/skills', { sourceId, manifest: manifest() })).status).toBe(403);
    expect((await admin.request('POST', '/api/skills', { sourceId, manifest: manifest() }, { csrf: false })).status).toBe(403);
  });
  it('records concurrent run retries once, preserves bigint tokens and puts an Agent task into its digest', async () => {
    const results = await Promise.all(Array.from({ length: 4 }, () => machine('/v1/skill-runs', run(), key, 'run-one')));
    expect(results.map(result => result.status)).toEqual([200, 200, 200, 200]); expect(results.filter(result => result.body.status === 'accepted')).toHaveLength(1);
    expect((await machine('/v1/skill-runs', { ...run(), tokens: '124' }, key, 'run-one')).status).toBe(409);
    const skill = (await admin.request('GET', '/api/skills')).body.items[0]; expect(skill.todayRuns).toBe(1);
    const runs = await admin.request('GET', `/api/skills/${skill.id}/runs`); expect(runs.body.items[0]).toMatchObject({ tokens: '123', member: { id: agentId } });
    await refreshDigests(db.runtime, pipeline, now());
    const own = await staff.request('POST', '/api/personal-tokens', { name: 'Agent', memberId: agentId }); expect(own.status).toBe(201);
    const digest = await machine('/v1/me/digest?date=2026-11-13', undefined, own.body.token, undefined, 'GET');
    expect(digest.status).toBe(200); expect(digest.body.tasks[0]).toMatchObject({ title: '产品构建完成', tokens: 123, project: 'Acme' });
    expect(digest.body.tasks[0].outputs[0].url).toBe('https://example.com/release/1');
  });
  it('filters run details by member scope and rejects cross-member session references', async () => {
    const skill = (await admin.request('GET', '/api/skills')).body.items[0];
    expect((await staff.request('GET', `/api/skills/${skill.id}/runs`)).body.items).toEqual([]);
    expect((await configOnly.request('GET', `/api/skills/${skill.id}/runs`)).body.items).toEqual([]);
    expect((await configOnly.request('GET','/api/skills')).body.items[0].todayRuns).toBe(0);
    expect((await machine('/v1/skill-runs', { ...run(), member_id: outsider })).status).toBe(404);
    expect((await machine('/v1/skill-runs', { ...run(), session_id: randomUUID() })).status).toBe(404);
    expect((await machine('/v1/skill-runs', { ...run(), version: '0.1.0' })).status).toBe(409);
    expect((await machine('/v1/skill-runs', run(), key, '')).status).toBe(422);
    expect((await machine('/v1/skill-runs',{...run(),artifacts:[{kind:'file',title:'Bad',url:'not-a-url'}]})).status).toBe(422);
  });
  it('issues only self or owned-Agent personal tokens and exposes secrets only once', async () => {
    expect((await staff.request('POST', '/api/personal-tokens', { name: 'No CSRF' }, { csrf: false })).status).toBe(403);
    expect((await staff.request('POST', '/api/personal-tokens', { name: 'Other', memberId: adminId })).status).toBe(404);
    expect((await staff.request('POST', '/api/personal-tokens', { name: 'Other org', memberId: outsider })).status).toBe(404);
    const issued = await staff.request('POST', '/api/personal-tokens', { name: 'Codex' }); expect(issued.status).toBe(201); token = issued.body.token;
    const list = await staff.request('GET', '/api/personal-tokens'); expect(JSON.stringify(list.body)).not.toContain(token); expect(list.body.items.every((item: {token?:string;id:string}) => item.token === undefined)).toBe(true);
    const stored = (await db.owner.query('SELECT octet_length(digest) AS bytes FROM boss_auth.personal_tokens WHERE id=$1', [issued.body.id])).rows[0]; expect(stored.bytes).toBe(32);
    const subjects = await staff.request('GET', '/api/personal-tokens/subjects'); expect(subjects.body.items.map((item: {token?:string;id:string}) => item.id).sort()).toEqual([staffId, agentId].sort());
  });
  it('reports tasks idempotently, generates a draft without usage and keeps reports through inference', async () => {
    const body = { external_id: 'delivery-1', title: '主动汇报产品交付', project: 'Acme', status: 'done', next: ['明日回访'], artifacts: [{ title: '报告', kind: 'report', url: 'https://example.com/report' }] };
    expect((await machine('/v1/tasks/report', body, token, 'report-one')).body.status).toBe('accepted');
    expect((await machine('/v1/tasks/report', body, token, 'report-one')).body.status).toBe('duplicate');
    expect((await machine('/v1/tasks/report', { ...body, title: 'Changed' }, token, 'report-one')).status).toBe(409);
    await refreshDigests(db.runtime, pipeline, now());
    const digest = await machine('/v1/me/digest?date=2026-11-13', undefined, token, undefined, 'GET'); expect(digest.status).toBe(200);
    expect(digest.body.tasks).toHaveLength(1); expect(digest.body.tasks[0].title).toBe(body.title); expect(digest.body.digest.todo.next.map((item: {text:string})=>item.text)).toContain('明日回访');
    expect((await machine('/v1/tasks/report', { ...body, member_id: agentId }, token)).status).toBe(404);
    expect((await machine('/v1/me/digest?date=2026-11-13&memberId=' + agentId, undefined, token, undefined, 'GET')).status).toBe(422);
  });
  it('allows whitelisted API-key reports while denying personal-token Skill registration', async () => {
    expect((await machine('/v1/tasks/report', { external_id: 'key-report', title: 'Agent 工作', project: 'Acme', status: 'doing', member_id: agentId })).status).toBe(200);
    expect((await machine('/v1/tasks/report', { external_id: 'key-report', title: 'spoof', project: 'Acme', status: 'doing', member_id: adminId })).status).toBe(404);
    expect((await machine('/v1/skills/acme-build', manifest(), token, undefined, 'PUT')).status).toBe(401);
  });
  it('feeds output title/type evidence into both scoring paths while preserving reported titles',async()=>{
    const report=await machine('/v1/tasks/report',{external_id:'score-report',title:'真实主动任务标题',project:'Scoring',status:'done',artifacts:[{title:'可核实报告',kind:'report',url:'https://example.com/report?access_token=private'}]},token,'score-report');expect(report.status).toBe(200);
    const inputs:DigestInput[]=[];const scoring=new DigestPipeline(db.runtime,{name:'fixture',promptVersion:'fixture-v1',async complete(input){inputs.push(input);return {output:{summary:'已完成',next:[],tasks:input.candidates.map(candidate=>({index:candidate.index,title:'模型推断标题',status:'doing' as const,type:'产品能力' as const,business:70,completion:80,reuse:60,strategy:70,reason:'根据实际产出评估'}))}};}},{now});
    await scoring.run(org,staffId,'2026-11-13');
    const candidate=inputs[0]!.candidates.find(item=>item.project==='Scoring')!;expect(candidate.evidence).toEqual([{title:'可核实报告',kind:'report'}]);expect(JSON.stringify(inputs)).not.toMatch(/access_token|https:/);
    expect((await db.owner.query('SELECT title,status FROM boss.tasks WHERE id=$1',[report.body.id])).rows[0]).toEqual({title:'真实主动任务标题',status:'done'});
    await scoring.reassess(org,{memberId:staffId,date:'2026-11-13',taskIds:[report.body.id]},DEFAULT_VALUE_MODEL,async()=>{});
    expect(inputs.at(-1)!.candidates[0]!.evidence).toEqual([{title:'可核实报告',kind:'report'}]);
  });
  it('keeps a stable report identity when replacing an inferred session task and retains manual edits', async () => {
    const session=(await db.owner.query(`INSERT INTO boss.ai_sessions (org_id,member_id,tool,external_id,project,started_at,ended_at) VALUES ($1,$2,'codex','reported-session','Linked','2026-11-13T01:00:00Z','2026-11-13T02:00:00Z') RETURNING id`,[org,staffId])).rows[0].id;
    await db.owner.query(`INSERT INTO boss.usage_records (org_id,member_id,session_id,tool,model,bucket_start,input,output,cache_read,cache_write) VALUES ($1,$2,$3,'codex','test','2026-11-13T01:00:00Z',100,20,0,0)`,[org,staffId,session]);
    await pipeline.run(org,staffId,'2026-11-13');
    const inferred=(await db.owner.query("SELECT id FROM boss.tasks WHERE member_id=$1 AND project='Linked'",[staffId])).rows[0].id;
    const body={external_id:'linked-report',title:'主动任务标题',project:'Linked',status:'done',session_id:session};
    expect((await machine('/v1/tasks/report',body,token,'linked-1')).body.id).toBe(inferred);
    const {session_id: _session,...update}=body;void _session;
    expect((await machine('/v1/tasks/report',{...update,title:'更新后的主动标题'},token,'linked-2')).body.id).toBe(inferred);
    await pipeline.run(org,staffId,'2026-11-13');
    expect((await db.owner.query("SELECT title,tokens::text FROM boss.tasks WHERE member_id=$1 AND project='Linked'",[staffId])).rows).toEqual([{title:'更新后的主动标题',tokens:'120'}]);
    expect((await machine('/v1/skill-runs',{...run(),member_id:staffId,project:'Linked',session_id:session,result:'Skill 运行摘要'},key,'linked-skill')).status).toBe(200);
    expect((await db.owner.query('SELECT title FROM boss.tasks WHERE id=$1',[inferred])).rows[0].title).toBe('更新后的主动标题');
    expect((await staff.request('PATCH','/api/tasks/'+inferred,{title:'员工手工标题'})).status).toBe(204);
    expect((await machine('/v1/skill-runs',{...run(),member_id:staffId,project:'Linked',session_id:session},key,'edited-skill')).status).toBe(200);
    expect((await machine('/v1/tasks/report',body,token,'edited-report')).status).toBe(409);
  });
  it('revokes tokens and denies tokens of disabled members or transferred Agents on the next request', async () => {
    const issued = (await staff.request('POST', '/api/personal-tokens', { name: 'Revocable' })).body;
    expect((await admin.request('DELETE', '/api/personal-tokens/' + issued.id)).status).toBe(404);
    expect((await staff.request('DELETE', '/api/personal-tokens/' + issued.id)).status).toBe(204);
    expect((await machine('/v1/me/digest', undefined, issued.token, undefined, 'GET')).status).toBe(401);
    const agent = (await staff.request('POST', '/api/personal-tokens', { name: 'Transfer', memberId: agentId })).body;
    await db.owner.query('UPDATE boss.members SET owner_member_id=$2 WHERE id=$1', [agentId, adminId]);
    expect((await machine('/v1/me/digest', undefined, agent.token, undefined, 'GET')).status).toBe(401);
    await db.owner.query('UPDATE boss.members SET owner_member_id=$2 WHERE id=$1', [agentId, staffId]);
    await db.owner.query("UPDATE boss.members SET status='disabled' WHERE id=$1", [staffId]);
    expect((await machine('/v1/me/digest', undefined, token, undefined, 'GET')).status).toBe(401);
    await db.owner.query("UPDATE boss.members SET status='active' WHERE id=$1", [staffId]);
  });
  it('preserves the largest supported bigint through a complete scheduled task refresh',async()=>{
    const body={...run(),project:'Large run',started_at:'2026-11-12T01:00:00Z',tokens:'9223372036854775807'};
    expect((await machine('/v1/skill-runs',body,key,'large-run')).status).toBe(200);
    await pipeline.run(org,agentId,'2026-11-12');
    expect((await db.owner.query("SELECT tokens::text FROM boss.tasks WHERE member_id=$1 AND project='Large run'",[agentId])).rows[0].tokens).toBe(body.tokens);
  });
  it('keeps independently reported and edited sessions apart during heuristic merging',async()=>{
    for(const edited of [false,true]){
      const project=edited?'Edited boundaries':'Reported boundaries';const [first,second]=[randomUUID(),randomUUID()].sort();
      const seed=async(external:string,time:string)=>{
        const session=(await db.owner.query(`INSERT INTO boss.ai_sessions (org_id,member_id,tool,external_id,project,prompt_summary,started_at,ended_at) VALUES ($1,$2,'codex',$3,$4,'实现相同功能',$5,$5) RETURNING id`,[org,agentId,external,project,time])).rows[0].id;
        await db.owner.query(`INSERT INTO boss.usage_records (org_id,member_id,session_id,tool,model,bucket_start,input,output,cache_read,cache_write) VALUES ($1,$2,$3,'codex','test','2026-11-13T01:00:00Z',100,20,0,0)`,[org,agentId,session]);return session;
      };
      const initial=await seed('boundary-first-'+edited,'2026-11-13T01:00:00Z');
      await db.owner.query(`INSERT INTO boss.tasks (id,org_id,member_id,local_date,group_key,title,project,status,origin,started_at,ended_at) VALUES ($1,$2,$3,'2026-11-13',$4,'首个汇报',$5,'done','reported',now(),now())`,[first,org,agentId,'reported:boundary-first-'+edited,project]);
      expect((await machine('/v1/tasks/report',{member_id:agentId,external_id:'boundary-first-'+edited,title:'首个汇报',project,status:'done',session_id:initial},key,'boundary-first-'+edited)).status).toBe(200);
      await pipeline.run(org,agentId,'2026-11-13');
      if(edited)await db.owner.query("UPDATE boss.tasks SET origin='edited',title='员工编辑任务' WHERE id=$1",[first]);
      const later=await seed('boundary-second-'+edited,'2026-11-13T01:10:00Z');
      await db.owner.query(`INSERT INTO boss.tasks (id,org_id,member_id,local_date,group_key,title,project,status,origin,started_at,ended_at) VALUES ($1,$2,$3,'2026-11-13',$4,'第二个汇报',$5,'done','reported',now(),now())`,[second,org,agentId,'reported:boundary-second-'+edited,project]);
      expect((await machine('/v1/tasks/report',{member_id:agentId,external_id:'boundary-second-'+edited,title:'第二个汇报',project,status:'done',session_id:later},key,'boundary-second-'+edited)).status).toBe(200);
      await pipeline.run(org,agentId,'2026-11-13');
      expect((await db.owner.query('SELECT tokens::text FROM boss.tasks WHERE member_id=$1 AND project=$2 ORDER BY id',[agentId,project])).rows).toEqual([{tokens:'120'},{tokens:'120'}]);
    }
  });
  it('rejects conflicting session ownership and external IDs without duplicating counts',async()=>{
    const session=(await db.owner.query(`INSERT INTO boss.ai_sessions (org_id,member_id,tool,external_id,project,started_at,ended_at) VALUES ($1,$2,'codex','conflict-session','Conflict','2026-11-13T01:00:00Z','2026-11-13T02:00:00Z') RETURNING id`,[org,staffId])).rows[0].id;
    await db.owner.query(`INSERT INTO boss.usage_records (org_id,member_id,session_id,tool,model,bucket_start,input,output,cache_read,cache_write) VALUES ($1,$2,$3,'codex','test','2026-11-13T01:00:00Z',100,20,0,0)`,[org,staffId,session]);
    await pipeline.run(org,staffId,'2026-11-13');
    const body={external_id:'first-identity',title:'第一个主动任务',project:'Conflict',status:'done',session_id:session};
    expect((await machine('/v1/tasks/report',body,token,'first-identity')).status).toBe(200);
    const changed=await machine('/v1/tasks/report',{...body,external_id:'other-identity'},token,'other-identity');expect(changed.status).toBe(409);expect(changed.body.error).toBe('REPORT_CONFLICT');
    expect((await machine('/v1/tasks/report',{external_id:'independent',title:'独立任务',project:'Isolated',status:'done'},token,'independent')).status).toBe(200);
    const linked=await machine('/v1/tasks/report',{...body,external_id:'independent'},token,'independent-link');expect(linked.status).toBe(409);expect(linked.body.error).toBe('REPORT_CONFLICT');
    const {session_id:_session,...update}=body;void _session;
    expect((await machine('/v1/tasks/report',{...update,title:'稳定身份更新'},token,'stable-update')).status).toBe(200);
    await pipeline.run(org,staffId,'2026-11-13');
    expect((await db.owner.query("SELECT count(*)::int AS n,sum(tokens)::text AS tokens FROM boss.tasks WHERE member_id=$1 AND project='Conflict'",[staffId])).rows[0]).toEqual({n:1,tokens:'120'});
  });
  it('supports the actual stdio CLI against the real API without exposing a team-read tool',async()=>{
    const child=spawn(process.execPath,['--import','tsx','apps/report/src/cli.ts','mcp'],{env:{...process.env,BOSS_REPORT_API_URL:base,BOSS_REPORT_TOKEN:token},stdio:['pipe','pipe','pipe']});
    const lines=createInterface({input:child.stdout});const pending=new Map<number,(value:Awaited<ReturnType<Browser['request']>>['body'])=>void>();let seq=0;
    lines.on('line',line=>{const message=JSON.parse(line);const done=pending.get(message.id);if(done){pending.delete(message.id);done(message);}});
    const rpc=(method:string,params:unknown={})=>new Promise<Awaited<ReturnType<Browser['request']>>['body']>((resolve,reject)=>{const id=++seq;const timer=setTimeout(()=>{pending.delete(id);reject(new Error('MCP_STDIO_TIMEOUT'));},8000);pending.set(id,value=>{clearTimeout(timer);resolve(value.result);});child.stdin.write(JSON.stringify({jsonrpc:'2.0',id,method,params})+'\n');});
    try{
      await rpc('initialize',{protocolVersion:'2025-11-25',capabilities:{},clientInfo:{name:'boss-e2e',version:'1.0.0'}});child.stdin.write(JSON.stringify({jsonrpc:'2.0',method:'notifications/initialized'})+'\n');
      expect((await rpc('tools/list')).tools.map((tool:{name:string})=>tool.name).sort()).toEqual(['get_my_digest','report_task']);
      const report=await rpc('tools/call',{name:'report_task',arguments:{external_id:'mcp-work',idempotency_key:'mcp-work-1',title:'MCP 主动汇报',project:'MCP',status:'done'}});
      expect(report.structuredContent.status).toBe('accepted');
      const digest=await rpc('tools/call',{name:'get_my_digest',arguments:{date:'2026-11-13'}});expect(digest.structuredContent.tasks.map((task:{title:string})=>task.title)).toContain('MCP 主动汇报');
    }finally{lines.close();child.kill();await new Promise<void>(resolve=>{if(child.exitCode!==null)resolve();else child.once('exit',()=>resolve());});}
  });
  it('freezes confirmed digests, enforces RLS and keeps credentials inaccessible to the business role', async () => {
    expect((await staff.request('POST', '/api/digests/confirm', { date: '2026-11-13' })).status).toBe(204);
    const body = { external_id: 'late', title: '确认后汇报', project: 'Acme', status: 'done' };
    expect((await machine('/v1/tasks/report', body, token)).status).toBe(409);
    const before=(await db.owner.query('SELECT title FROM boss.tasks WHERE member_id=$1 ORDER BY id',[staffId])).rows;
    expect((await machine('/v1/skill-runs',{...run(),member_id:staffId},key,'late-run')).status).toBe(200);
    expect((await db.owner.query('SELECT title FROM boss.tasks WHERE member_id=$1 ORDER BY id',[staffId])).rows).toEqual(before);
    const linked=(await db.owner.query("SELECT t.id,s.session_id FROM boss.tasks t JOIN boss.task_sessions s ON s.task_id=t.id WHERE t.member_id=$1 AND t.project='Linked' LIMIT 1",[staffId])).rows[0];
    await db.owner.query('UPDATE boss.tasks SET private=true WHERE id=$1',[linked.id]);
    expect((await machine('/v1/skill-runs',{...run(),member_id:staffId,project:'Linked',session_id:linked.session_id,result:'Private late result'},key,'late-private-run')).status).toBe(200);
    const skill=(await admin.request('GET','/api/skills')).body.items[0];const history=(await admin.request('GET',`/api/skills/${skill.id}/runs`)).body.items;
    expect(history.map((item:{result:string})=>item.result)).not.toContain('Private late result');
    expect((await db.runtime.query('SELECT * FROM boss.skills')).rows).toEqual([]);
    await expect(db.runtime.query('SELECT * FROM boss_auth.personal_tokens')).rejects.toThrow(/permission denied/);
    const flags = (await db.owner.query("SELECT relname, relforcerowsecurity FROM pg_class WHERE oid IN ('boss.skills'::regclass,'boss.skill_runs'::regclass,'boss.reported_tasks'::regclass,'boss.task_report_receipts'::regclass)")).rows;
    expect(flags).toHaveLength(4); expect(flags.every(row => row.relforcerowsecurity)).toBe(true);
  });

  it('serves downloadable employee Skill packages (.zip/.tgz) and restricts boss-admin package to super-admin', async () => {
    const collectorZip = await fetch(`${base}/api/skills/packages/boss-collector.zip`);
    expect(collectorZip.status).toBe(200);
    expect(collectorZip.headers.get('content-type')).toContain('application/zip');
    expect(collectorZip.headers.get('content-disposition')).toContain('boss-collector.zip');
    const zipBytes = Buffer.from(await collectorZip.arrayBuffer());
    expect(zipBytes.readUInt32LE(0)).toBe(0x04034b50);

    const reportTgz = await fetch(`${base}/api/skills/packages/boss-report.tgz`);
    expect(reportTgz.status).toBe(200);
    expect(reportTgz.headers.get('content-type')).toContain('application/gzip');

    // Unauthenticated & regular employee cannot download boss-admin package
    expect((await fetch(`${base}/api/skills/packages/boss-admin.zip`)).status).toBe(401);
    const staffCookies = [...staff.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
    expect((await fetch(`${base}/api/skills/packages/boss-admin.zip`, { headers: { Cookie: staffCookies } })).status).toBe(403);

    // Super-admin downloads boss-admin package
    const adminCookies = [...admin.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
    const adminZip = await fetch(`${base}/api/skills/packages/boss-admin.zip`, { headers: { Cookie: adminCookies } });
    expect(adminZip.status).toBe(200);
    expect(Buffer.from(await adminZip.arrayBuffer()).readUInt32LE(0)).toBe(0x04034b50);

    // Unknown package returns 404
    expect((await fetch(`${base}/api/skills/packages/unknown.zip`)).status).toBe(404);
  });
});
