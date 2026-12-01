import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import type { Actor } from '../../authz/src/index.js';
import type { DigestInput, DigestModel } from '../src/model.js';
import { startTestDatabase, type TestDatabase } from '../../database/tests/postgres.js';
import { withOrgTransaction } from '../../database/src/transactions.js';
import { DigestPipeline } from '../src/pipeline.js';
import { ReassessmentService } from '../src/reassessments.js';
import { ValueModelService } from '../src/value-models.js';
let db: TestDatabase; let org: string; let staff: string; let admin: Actor; let model: FakeModel; let service: ReassessmentService;
const ids: Record<string, string> = {}; const date = '2026-11-10';
class FakeModel implements DigestModel {
  readonly name = 'fixture-model'; readonly promptVersion = 'fixture-v1'; inputs: DigestInput[] = []; fail = false; wait: Promise<void> | null = null;
  async complete(input: DigestInput) {
    this.inputs.push(input); await this.wait;
    if (this.fail) throw new Error('Fixture model failure');
    return { output: { summary: 'Unused by reassessment', next: [], tasks: input.candidates.map(c => ({ index: c.index, title: 'Model title', status: 'done' as const, type: '产品能力' as const, business: 70, completion: 70, reuse: 70, strategy: input.valueModel.focusProjects.includes(c.project) ? 90 : 30, reason: 'Project evidence' })) } };
  }
}
const input = () => ({ from: date, to: '2026-11-11', baseVersion: 'v2' });
const run = async () => { await service.processNext(); return (await service.view(admin)).runs[0]!; };
beforeAll(async () => {
  db = await startTestDatabase();
  org = (await db.owner.query<{ id: string }>("INSERT INTO boss.orgs (name) VALUES ('Acme') RETURNING id")).rows[0]!.id;
  const adminId = (await db.owner.query<{ id: string }>("INSERT INTO boss.members (org_id, kind, name) VALUES ($1, 'human', 'Admin') RETURNING id", [org])).rows[0]!.id;
  staff = (await db.owner.query<{ id: string }>("INSERT INTO boss.members (org_id, kind, name) VALUES ($1, 'human', 'Staff') RETURNING id", [org])).rows[0]!.id;
  await db.owner.query("INSERT INTO boss.grants (org_id, member_id, role_code, scope_kind) VALUES ($1, $2, 'system_admin', 'org'), ($1, $2, 'boss', 'org')", [org, adminId]);
  admin = { orgId: org, memberId: adminId, departmentId: null, grants: [{ role: 'system_admin', scope: { kind: 'org' } }, { role: 'boss', scope: { kind: 'org' } }] };
  for (const title of ['Public', 'Private', 'Reviewed', 'Confirmed']) {
    const day = title === 'Confirmed' ? '2026-11-11' : date;
    ids[title] = (await db.owner.query<{ id: string }>("INSERT INTO boss.tasks (org_id, member_id, local_date, group_key, title, project, type, status, tokens, cost_minor, sessions, private, started_at, ended_at) VALUES ($1, $2, $3, $4, $4, 'Acme', '产品能力', 'done', 1000, 5, 1, $5, now(), now()) RETURNING id", [org, staff, day, title, title === 'Private'])).rows[0]!.id;
    await db.owner.query("INSERT INTO boss.value_assessments (org_id, task_id, model_version, dimensions, score, grade, reason) VALUES ($1, $2, 'v1', '{}', 70, 'B', 'Old evidence')", [org, ids[title]]);
  }
  await db.owner.query("INSERT INTO boss.daily_digests (org_id, member_id, local_date, status, summary, todo, source, pipeline_version, generated_at) VALUES ($1,$2,$3,'draft','Employee summary','{\"done\":[],\"doing\":[],\"next\":[]}','rules','fixture',now()),($1,$2,'2026-11-11','confirmed','Confirmed summary','{\"done\":[],\"doing\":[],\"next\":[]}','rules','fixture',now())", [org, staff, date]);
});
beforeEach(async () => {
  await db.owner.query('DELETE FROM boss.evidence_refreshes'); await db.owner.query('DELETE FROM boss.artifacts'); await db.owner.query('DELETE FROM boss.reassessment_runs'); await db.owner.query('DELETE FROM boss.llm_calls'); await db.owner.query('DELETE FROM boss.llm_call_reservations'); await db.owner.query('DELETE FROM boss.value_models');
  await db.owner.query('UPDATE boss.grants SET revoked_at = NULL');
  await db.owner.query("UPDATE boss.members SET status = 'active'");
  await db.owner.query("UPDATE boss.tasks SET private = (title = 'Private')");
  await db.owner.query("UPDATE boss.daily_digests SET status = CASE WHEN local_date = '2026-11-11' THEN 'confirmed' ELSE 'draft' END");
  await db.owner.query("UPDATE boss.value_assessments SET reviewed_score = CASE WHEN task_id = $1 THEN 85 ELSE NULL END, score=70, model_version='v1'", [ids.Reviewed]);
  await new ValueModelService(db.runtime).create(admin, { baseVersion: 'v1', weights: { business: 0, completion: 0, reuse: 0, strategy: 100, efficiency: 0 }, gradeBands: { A: 80, B: 60, C: 40 }, focusProjects: ['Acme'] });
  model = new FakeModel(); service = new ReassessmentService(db.runtime, new DigestPipeline(db.runtime, model));
});
afterAll(async () => { await db?.close(); });
it('runs a captured policy without changing private, reviewed or confirmed work or employee text', async () => {
  const before = (await db.owner.query('SELECT summary, todo FROM boss.daily_digests ORDER BY local_date')).rows;
  await service.create(admin, input());
  await new ValueModelService(db.runtime).activate(admin, 'v1', 'v2');
  for (let n = 0; n < 3; n++) await run();
  const rows = (await db.owner.query('SELECT t.title, a.score, a.model_version, a.reviewed_score FROM boss.tasks t JOIN boss.value_assessments a ON a.task_id=t.id ORDER BY t.title')).rows;
  expect(rows.find(row => row.title === 'Public')).toMatchObject({ score: 90, model_version: 'v2' });
  expect(rows.filter(row => row.title !== 'Public').map(row => row.model_version)).toEqual(['v1','v1','v1']);
  expect(model.inputs).toHaveLength(1);
  expect(model.inputs[0]!.candidates.map(task => task.prompts)).toEqual([['Public']]);
  expect((await db.owner.query('SELECT summary, todo FROM boss.daily_digests ORDER BY local_date')).rows).toEqual(before);
  expect((await service.view(admin)).runs[0]).toMatchObject({ status: 'completed', updatedTasks: 1, skipped: 1 });
});
it('stops at the shared daily allowance and never invents successful scores', async () => {
  service = new ReassessmentService(db.runtime, new DigestPipeline(db.runtime, model, { dailyCallLimit: 0 }));
  await service.create(admin, input());
  expect(await run()).toMatchObject({ status: 'limited', updatedTasks: 0 });
  expect(model.inputs).toHaveLength(0);
});
it('deduplicates active requests, resumes a running cursor, and bounds crashed attempts', async () => {
  await service.create(admin, input());
  await expect(service.create(admin, input())).rejects.toMatchObject({ code: 'REASSESSMENT_BUSY' });
  await db.owner.query("UPDATE boss.reassessment_runs SET status='running', attempts=5");
  for (let n = 0; n < 3; n++) await run();
  expect((await service.view(admin)).runs[0]).toMatchObject({ status: 'completed', failed: 1 });
});
it('checks current requester permission and redacts team totals from configuration-only administrators', async () => {
  await service.create(admin, input());
  const configOnly: Actor = { ...admin, grants: [{ role: 'system_admin', scope: { kind: 'org' } }] };
  expect((await service.view(configOnly)).runs[0]).toMatchObject({ updatedTasks: null, skipped: null, failed: null });
  await db.owner.query("UPDATE boss.grants SET revoked_at=now() WHERE role_code='system_admin'");
  expect(await run()).toMatchObject({ status: 'failed', error: 'PERMISSION_REVOKED' });
  expect(model.inputs).toHaveLength(0);
});
it('rechecks confirmation and private flags after an in-flight model call', async () => {
  let finish!: () => void; model.wait = new Promise<void>(resolve => { finish=resolve; });
  await service.create(admin, input()); const processing = service.processNext();
  try {
    await expect.poll(() => model.inputs.length).toBe(1);
    expect(await service.processNext()).toBe(0);
    await db.owner.query("UPDATE boss.daily_digests SET status='confirmed' WHERE local_date=$1", [date]);
    finish(); await processing;
    expect((await db.owner.query('SELECT score FROM boss.value_assessments WHERE task_id=$1',[ids.Public])).rows[0]!.score).toBe(70);
  } finally { finish(); await processing; }
});
it('rejects invalid dates and roles, preserves RLS and immutable request snapshots, and reports model failures', async () => {
  await expect(service.create({ ...admin, grants: [] }, input())).rejects.toMatchObject({ code: 'FORBIDDEN' });
  await expect(service.view({ ...admin, grants: [] })).rejects.toMatchObject({ code: 'FORBIDDEN' });
  await expect(service.create(admin, { ...input(), to: '2099-01-01' })).rejects.toMatchObject({ code: 'VALIDATION' });
  await expect(service.create(admin, { ...input(), from: '2099-01-01', to: '2099-01-02' })).rejects.toMatchObject({ code: 'VALIDATION' });
  await expect(service.create(admin, { ...input(), baseVersion: 'v1' })).rejects.toMatchObject({ code: 'VALUE_MODEL_CHANGED' });
  await expect(new ReassessmentService(db.runtime, new DigestPipeline(db.runtime,null)).create(admin,input())).rejects.toMatchObject({ code: 'MODEL_NOT_CONFIGURED' });
  model.fail=true; await service.create(admin,input()); for(let n=0;n<3;n++) await run();
  expect((await service.view(admin)).runs[0]).toMatchObject({ status:'completed', failed:1 });
  expect((await db.runtime.query('SELECT * FROM boss.reassessment_runs')).rows).toEqual([]);
  await expect(withOrgTransaction(db.runtime,{orgId:org},({client})=>client.query("UPDATE boss.reassessment_runs SET model_snapshot='{}'"))).rejects.toThrow(/permission denied/);
});
it('completes an empty range and fails a queued run when the model is removed', async () => {
  await service.create(admin, { from: '2026-10-01', to: '2026-10-01', baseVersion: 'v2' });
  expect(await run()).toMatchObject({ status: 'completed', updatedTasks: 0 });
  await service.create(admin, input());
  service = new ReassessmentService(db.runtime, new DigestPipeline(db.runtime, null));
  expect(await run()).toMatchObject({ status: 'failed', error: 'MODEL_NOT_CONFIGURED' });
});
it('splits a large day into bounded model batches and rejects oversized scopes', async () => {
  const seed = async (count: number) => db.owner.query(
    `INSERT INTO boss.tasks (org_id,member_id,local_date,group_key,title,project,type,status,started_at,ended_at)
     SELECT $1,$2,$3,'bulk-'||i,'Bulk task '||i,'Acme','产品能力','done',now(),now() FROM generate_series(1,$4::int) i`, [org,staff,date,count]);
  try {
    await seed(62); await service.create(admin,input());
    for(let n=0;n<4;n++) await run();
    expect((await service.view(admin)).runs[0]).toMatchObject({ status: 'completed', updatedTasks: 63 });
    expect(model.inputs).toHaveLength(2); expect(model.inputs.every(input=>input.candidates.length<=60)).toBe(true);
    await db.owner.query('DELETE FROM boss.reassessment_runs');
    await db.owner.query("DELETE FROM boss.tasks WHERE group_key LIKE 'bulk-%'");
    await seed(20001);
    await expect(service.create(admin,input())).rejects.toMatchObject({ code:'VALIDATION' });
  } finally { await db.owner.query("DELETE FROM boss.tasks WHERE group_key LIKE 'bulk-%'"); }
});
it('does not invent scores for incomplete model answers', async () => {
  model.complete = async () => ({ output: { summary:'Unused', next:[], tasks:[] } });
  await service.create(admin,input()); for(let n=0;n<3;n++) await run();
  expect((await service.view(admin)).runs[0]).toMatchObject({ failed:1 });
  expect((await db.owner.query('SELECT status,error FROM boss.llm_calls')).rows).toEqual([{status:'failed',error:'LLM_INVALID_OUTPUT'}]);
});
it('redacts employee-edited task titles before sending reassessment candidates', async () => {
  await db.owner.query('UPDATE boss.tasks SET title=$2 WHERE id=$1', [ids.Public, 'Acme contact@example.test 13800138000 sk-FAKE123456789012']);
  await service.create(admin, input()); await run();
  expect(model.inputs[0]!.candidates[0]!.prompts).toEqual(['Acme [已脱敏] [已脱敏] [已脱敏]']);
});

it('passes existing Git output evidence to range reassessment candidates', async () => {
  const source=(await db.owner.query<{id:string}>("INSERT INTO boss.sources(org_id,kind,name) VALUES($1,'git','Range evidence') RETURNING id",[org])).rows[0]!.id;
  await db.owner.query("INSERT INTO boss.git_sources(org_id,source_id,provider,repository,project) VALUES($1,$2,'github','acme/range','Acme')",[org,source]);
  await db.owner.query("INSERT INTO boss.artifacts(org_id,source_id,member_id,kind,ref,url,title,project,occurred_at) VALUES($1,$2,$3,'commit','range-commit','https://github.com/acme/range/commit/abc','Delivered feature','Acme','2026-11-10T08:00:00Z')",[org,source,staff]);
  await service.create(admin,input()); await run();
  expect(model.inputs[0]!.candidates[0]!.evidence).toEqual([{kind:'commit',title:'Delivered feature'}]);
});
it('skips an old range result after a newer Git evidence revision arrives', async () => {
  await db.owner.query('INSERT INTO boss.evidence_refreshes(org_id,member_id,local_date) VALUES($1,$2,$3)',[org,staff,date]);
  let finish!:()=>void;model.wait=new Promise<void>(resolve=>{finish=resolve;});
  await service.create(admin,input());const processing=service.processNext();
  try {
    await expect.poll(()=>model.inputs.length).toBe(1);
    await db.owner.query('UPDATE boss.evidence_refreshes SET revision=revision+1 WHERE member_id=$1 AND local_date=$2',[staff,date]);
    finish();await processing;
    expect((await db.owner.query('SELECT score FROM boss.value_assessments WHERE task_id=$1',[ids.Public])).rows[0]!.score).toBe(70);
    expect((await service.view(admin)).runs[0]).toMatchObject({updatedTasks:0,skipped:1});
    expect((await db.owner.query('SELECT processed_revision::text FROM boss.evidence_refreshes WHERE member_id=$1',[staff])).rows[0]!.processed_revision).toBe('0');
  } finally {finish();await processing;}
});
