import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AuthService } from '../../authn/src/auth-service.js';
import { DeviceCredentials } from '../../authn/src/devices.js';
import type { DigestOutput } from '../../contracts/src/tasks.js';
import { startTestDatabase, type TestDatabase } from '../../database/tests/postgres.js';
import { DomainError } from '../../iam/src/errors.js';
import { MemberService } from '../../iam/src/members.js';
import { DeviceService } from '../../ingest/src/devices.js';
import { IngestService } from '../../ingest/src/ingest.js';
import { DigestService } from '../src/digests.js';
import type { DigestInput, DigestModel } from '../src/model.js';
import { DigestPipeline } from '../src/pipeline.js';

let database: TestDatabase;
let members: MemberService;
let digests: DigestService;
let orgId: string;
let ids: Record<'boss' | 'lead' | 'staff' | 'outsider', string>;
const clock = () => new Date('2026-11-09T14:00:00Z');
const DATE = '2026-11-09';

const model: DigestModel = {
  name: 'fake', promptVersion: 'digest-v1',
  async complete(input: DigestInput) {
    const output: DigestOutput = {
      summary: `${input.member} 的摘要`, next: ['明天继续'],
      tasks: input.candidates.map(c => ({ index: c.index, title: `任务 ${c.prompts[0] ?? c.project}`, status: 'done', type: '产品能力', business: 70, completion: 80, reuse: 60, strategy: 50, reason: '依据' })),
    };
    return { output };
  },
};

const code = async (work: Promise<unknown>) => {
  try {
    await work;
    return 'OK';
  } catch (error) {
    if (error instanceof DomainError) return error.code;
    throw error;
  }
};
const actor = async (id: string) => (await members.loadActor(orgId, id))!;

beforeAll(async () => {
  database = await startTestDatabase();
  members = new MemberService(database.runtime, new AuthService(database.auth));
  const devices = new DeviceService(database.runtime, new DeviceCredentials(database.auth, clock), clock);
  const ingest = new IngestService(database.runtime, clock);
  digests = new DigestService(database.runtime, new DigestPipeline(database.runtime, model, { now: clock }), clock);
  orgId = (await database.owner.query<{ id: string }>("INSERT INTO boss.orgs (name) VALUES ('Acme 团队') RETURNING id")).rows[0]!.id;
  const [rd, sales] = (await database.owner.query<{ id: string }>("INSERT INTO boss.departments (org_id, name) VALUES ($1, '研发部'), ($1, '销售部') RETURNING id", [orgId])).rows.map(r => r.id) as [string, string];
  const add = async (name: string, dept: string | null) => (await database.owner.query<{ id: string }>("INSERT INTO boss.members (org_id, kind, name, department_id) VALUES ($1, 'human', $2, $3) RETURNING id", [orgId, name, dept])).rows[0]!.id;
  ids = { boss: await add('Acme 管理员', null), lead: await add('研发负责人', rd), staff: await add('研发员工', rd), outsider: await add('销售员工', sales) };
  await database.owner.query("INSERT INTO boss.grants (org_id, member_id, role_code, scope_kind) VALUES ($1, $2, 'boss', 'org')", [orgId, ids.boss]);
  await database.owner.query("INSERT INTO boss.grants (org_id, member_id, role_code, scope_kind, department_id) VALUES ($1, $2, 'department_lead', 'department', $3)", [orgId, ids.lead, rd]);
  const device = (await devices.authenticate((await devices.pair({ code: (await devices.createPairingCode(await actor(ids.staff))).code, name: 'mac', platform: 'darwin' })).token))!;
  await ingest.recordSessions(device, [
    { tool: 'codex', externalId: 'a', project: 'boss-ai', promptSummary: '写方案', turns: 2, startedAt: '2026-11-09T02:00:00Z', endedAt: '2026-11-09T03:00:00Z' },
    { tool: 'claude_code', externalId: 'b', project: 'personal', promptSummary: '订机票', turns: 1, startedAt: '2026-11-09T05:00:00Z', endedAt: '2026-11-09T05:10:00Z' },
  ]);
  await ingest.recordUsage(device, [
    { tool: 'codex', sessionExternalId: 'a', model: 'gpt', bucketStart: '2026-11-09T02:00:00Z', input: 1000, output: 100, cacheRead: 500_000, cacheWrite: 0 },
    { tool: 'claude_code', sessionExternalId: 'b', model: 'claude', bucketStart: '2026-11-09T05:00:00Z', input: 10, output: 5, cacheRead: 100, cacheWrite: 0 },
  ]);
});

afterAll(async () => {
  await database?.close();
});

describe('digest view and generation', () => {
  it('aggregates every visible task and filters before stable cursor pagination', async () => {
    const org = (await database.owner.query("INSERT INTO boss.orgs(name) VALUES('Large ledger') RETURNING id")).rows[0].id;
    const member = (await database.owner.query("INSERT INTO boss.members(org_id,kind,name) VALUES($1,'human','Viewer') RETURNING id", [org])).rows[0].id;
    const other = (await database.owner.query("INSERT INTO boss.members(org_id,kind,name) VALUES($1,'human','Other') RETURNING id", [org])).rows[0].id;
    const viewer = { orgId: org, memberId: member, departmentId: null, grants: [{ role: 'boss' as const, scope: { kind: 'org' as const } }] };
    await database.owner.query(`INSERT INTO boss.tasks(org_id,member_id,local_date,group_key,title,project,status,tokens,started_at,ended_at)
      SELECT $1,$2,'2026-11-09','bulk-'||n,'Bulk '||n,'Acme','done',1,now(),now() FROM generate_series(1,501) n`, [org, member]);
    const older = (await database.owner.query(`INSERT INTO boss.tasks(org_id,member_id,local_date,group_key,title,project,status,tokens,started_at,ended_at)
      VALUES($1,$2,'2026-11-08','old-a','Older A','Acme','done',20,now(),now()) RETURNING id`, [org, member])).rows[0].id;
    await database.owner.query("INSERT INTO boss.value_assessments(org_id,task_id,model_version,dimensions,score,grade,reason) VALUES($1,$2,'v1','{}',90,'A','Evidence')", [org, older]);
    await database.owner.query(`INSERT INTO boss.tasks(org_id,member_id,local_date,group_key,title,project,status,private,started_at,ended_at)
      VALUES($1,$2,'2026-11-09','hidden','PRIVATE','Acme','done',true,now(),now())`, [org, other]);
    const first = await digests.ledger(viewer, { days: 7, limit: 200 });
    expect(first.byGrade).toEqual({ A: 1, B: 0, C: 0, D: 0, pending: 501 });
    expect(first.tokensByGrade.A).toBe(20);
    expect(first.items).toHaveLength(200);
    expect(first.nextCursor).toEqual(expect.any(String));
    expect((await digests.ledger(viewer, { days: 7, grade: 'A' })).items.map(row => row.id)).toEqual([older]);
    const items = [...first.items];
    let cursor = first.nextCursor;
    while (cursor) {
      const page = await digests.ledger(viewer, { days: 7, limit: 200, cursor });
      expect(page.byGrade).toEqual(first.byGrade);
      items.push(...page.items);
      cursor = page.nextCursor;
    }
    expect(items).toHaveLength(502);
    expect(new Set(items.map(row => row.id)).size).toBe(502);
    expect(await code(digests.ledger(viewer, { days: 7, cursor: 'garbage' }))).toBe('VALIDATION');
    for (const date of ['2026-99-99','2026-02-30','0000-01-01']) {
      const invalid = Buffer.from(JSON.stringify([date,-1,'0',older])).toString('base64url');
      expect(await code(digests.ledger(viewer, { days:7,cursor:invalid }))).toBe('VALIDATION');
    }
    expect(await code(digests.ledger(viewer, { days: 7, limit: 201 }))).toBe('VALIDATION');
    const self = { ...viewer, grants: [] };
    expect((await digests.ledger(self, { days: 7 })).byGrade).toEqual(first.byGrade);
  });

  it('waits for an in-progress generation before confirming the digest', async () => {
    const memberId = (await database.owner.query<{ id: string }>("INSERT INTO boss.members (org_id, kind, name) VALUES ($1, 'human', '并发确认员工') RETURNING id", [orgId])).rows[0]!.id;
    const staff = await actor(memberId);
    const date = '2026-11-08';
    await digests.generate(staff, { date });
    const generation = await database.runtime.connect();
    let confirmation: Promise<void> | undefined;
    let settled = false;
    try {
      await generation.query('BEGIN');
      await generation.query("SELECT set_config('boss.org_id', $1, true)", [orgId]);
      await generation.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`digest:${memberId}:${date}`]);
      confirmation = digests.confirm(staff, { date }).finally(() => { settled = true; });
      let waiting = false;
      for (let i = 0; i < 100 && !settled; i++) {
        const result = await database.owner.query<{ waiting: boolean }>("SELECT EXISTS (SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND database = (SELECT oid FROM pg_database WHERE datname = current_database())) AS waiting");
        if (result.rows[0]!.waiting) { waiting = true; break; }
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      expect(waiting).toBe(true);
      await generation.query("UPDATE boss.daily_digests SET summary = '本轮生成完成' WHERE member_id = $1 AND local_date = $2", [memberId, date]);
      await generation.query('COMMIT');
      await confirmation;
      const confirmed = await digests.view(staff, { date });
      expect(confirmed.digest).toMatchObject({ status: 'confirmed', summary: '本轮生成完成' });
      await digests.generate(staff, { date });
      expect((await digests.view(staff, { date })).digest).toEqual(confirmed.digest);
    } finally {
      await generation.query('ROLLBACK');
      generation.release();
      await confirmation;
      await database.owner.query('DELETE FROM boss.audit_events WHERE actor_member_id = $1', [memberId]);
      await database.owner.query('DELETE FROM boss.daily_digests WHERE member_id = $1', [memberId]);
      await database.owner.query('DELETE FROM boss.members WHERE id = $1', [memberId]);
    }
  });

  it('shows usage before any digest exists and lets the member generate it', async () => {
    const before = await digests.view(await actor(ids.staff), { date: DATE });
    expect(before).toMatchObject({ digest: null, tasks: [], canEdit: true, member: { name: '研发员工' } });
    expect(before.usage).toMatchObject({ sessions: 2, humanSessions: 2, codex: 501_100, claudeCode: 115 });
    expect(before.usage.hours[10]).toBe(501_100);
    expect(before.dates.at(-1)).toBe(DATE);
    const after = await digests.generate(await actor(ids.staff), { date: DATE });
    expect(after.digest).toMatchObject({ summary: '研发员工 的摘要', status: 'draft', source: 'llm' });
    expect(after.member).toEqual({ id: ids.staff, name: '研发员工', department: '研发部' });
    expect(after.digestDates).toEqual([DATE]);
    expect(after.push).toEqual({ memberDigest: { time: '23:30', enabled: true }, teamDigest: { time: '09:00', enabled: true }, delivery: 'not_connected' });
    expect(after.asOf).toEqual(expect.any(String));
    expect(after.tasks.map(t => [t.title, t.grade])).toEqual([['任务 写方案', 'B'], ['任务 订机票', 'B']]);
  });

  it('lets a lead read the department’s digest but only the member edits it', async () => {
    const lead = await actor(ids.lead);
    const view = await digests.view(lead, { memberId: ids.staff, date: DATE });
    expect(view).toMatchObject({ canEdit: false, canReview: true });
    expect(await code(digests.updateTodo(lead, { memberId: ids.staff, date: DATE }, { done: [], doing: [], next: [] }))).toBe('FORBIDDEN');
    expect(await code(digests.view(await actor(ids.outsider), { memberId: ids.staff, date: DATE }))).toBe('NOT_FOUND');
    expect(await code(digests.generate(await actor(ids.outsider), { memberId: ids.staff, date: DATE }))).toBe('NOT_FOUND');
  });

  it('hides private tasks from others and keeps the count', async () => {
    const staff = await actor(ids.staff);
    const task = (await digests.view(staff, { date: DATE })).tasks.find(t => t.project === 'personal')!;
    await digests.editTask(staff, task.id, { private: true });
    const seen = await digests.view(await actor(ids.boss), { memberId: ids.staff, date: DATE });
    expect(seen.tasks.map(t => t.project)).toEqual(['boss-ai']);
    expect(seen.hiddenPrivate).toBe(1);
    expect((await digests.view(staff, { date: DATE })).tasks).toHaveLength(2);
    // 私人任务对他人不可见：负责人与外部门成员都得到 404；可见的任务他人改不了：403
    expect(await code(digests.editTask(await actor(ids.lead), task.id, { title: '越权' }))).toBe('NOT_FOUND');
    expect(await code(digests.editTask(await actor(ids.outsider), task.id, { title: '越权' }))).toBe('NOT_FOUND');
    const shared = seen.tasks[0]!;
    expect(await code(digests.editTask(await actor(ids.lead), shared.id, { title: '越权' }))).toBe('FORBIDDEN');
    expect(await code(digests.editTask(await actor(ids.outsider), shared.id, { title: '越权' }))).toBe('NOT_FOUND');
  });

  it('protects confirmed summaries and edited ToDos when a task becomes private', async () => {
    const date = '2026-11-07';
    const secret = '私人就医预约';
    const todo = { done: [{ text: secret, tag: '私人' }], doing: [], next: [{ text: '复诊安排', tag: '' }] };
    await database.owner.query(
      `INSERT INTO boss.daily_digests (org_id,member_id,local_date,status,summary,todo,todo_edited,source,pipeline_version,generated_at,confirmed_at)
       VALUES ($1,$2,$3,'confirmed',$4,$5,true,'llm','test',now(),now())`, [orgId, ids.staff, date, secret, JSON.stringify(todo)]);
    const tasks = (await database.owner.query<{ id: string }>(
      `INSERT INTO boss.tasks (org_id,member_id,local_date,group_key,title,project,status,started_at,ended_at)
       VALUES ($1,$2,$3,'private',$4,'personal','done',now(),now()),($1,$2,$3,'public','公开交付','Acme','done',now(),now()) RETURNING id`,
      [orgId, ids.staff, date, secret])).rows;
    const staff = await actor(ids.staff);
    expect((await digests.view(await actor(ids.lead), { memberId: ids.staff, date })).digest?.todo).toEqual(todo);
    await digests.editTask(staff, tasks[0]!.id, { private: true });
    for (const viewer of [ids.lead, ids.boss]) {
      const seen = await digests.view(await actor(viewer), { memberId: ids.staff, date });
      expect(seen.hiddenPrivate).toBe(1);
      expect(seen.digest?.status).toBe('confirmed');
      expect(seen.digest?.todo).toEqual({ done: [{ text: '公开交付', tag: 'Acme' }], doing: [], next: [] });
      expect(JSON.stringify(seen.digest)).not.toContain(secret);
      expect(JSON.stringify(seen.digest)).not.toContain('复诊安排');
    }
    expect((await digests.view(staff, { date })).digest).toMatchObject({ summary: secret, todo, edited: true });
    await digests.editTask(staff, tasks[0]!.id, { private: false });
    expect((await digests.view(await actor(ids.lead), { memberId: ids.staff, date })).digest?.todo).toEqual(todo);
    await database.owner.query('DELETE FROM boss.daily_digests WHERE member_id=$1 AND local_date=$2', [ids.staff, date]);
    await database.owner.query('DELETE FROM boss.tasks WHERE member_id=$1 AND local_date=$2', [ids.staff, date]);
  });

  it('marks edited tasks so the pipeline keeps them', async () => {
    const staff = await actor(ids.staff);
    const task = (await digests.view(staff, { date: DATE })).tasks.find(t => t.project === 'boss-ai')!;
    await digests.editTask(staff, task.id, { title: '后端开发方案', type: '客户交付' });
    await digests.generate(staff, { date: DATE });
    expect((await digests.view(staff, { date: DATE })).tasks.find(t => t.id === task.id)).toMatchObject({ title: '后端开发方案', type: '客户交付', edited: true });
  });

  it('saves an edited ToDo list, then freezes the digest on confirmation', async () => {
    const staff = await actor(ids.staff);
    await digests.updateTodo(staff, { date: DATE }, { done: [{ text: '交付方案', tag: 'boss-ai' }], doing: [], next: [{ text: '评审', tag: '' }] });
    await digests.generate(staff, { date: DATE });
    expect((await digests.view(staff, { date: DATE })).digest?.todo.done).toEqual([{ text: '交付方案', tag: 'boss-ai' }]);
    await digests.confirm(staff, { date: DATE });
    expect((await digests.view(staff, { date: DATE })).digest?.status).toBe('confirmed');
    expect(await code(digests.updateTodo(staff, { date: DATE }, { done: [], doing: [], next: [] }))).toBe('DIGEST_CONFIRMED');
    const audit = await database.owner.query<{ action: string }>("SELECT action FROM boss.audit_events WHERE action LIKE 'digest.%' ORDER BY occurred_at");
    expect(audit.rows.map(r => r.action)).toEqual(['digest.todo_updated', 'digest.confirmed']);
  });
});

describe('review and ledger', () => {
  it('lets reviewers override the score with a reason, and records it', async () => {
    const task = (await digests.view(await actor(ids.staff), { date: DATE })).tasks[0]!;
    expect(await code(digests.review(await actor(ids.staff), task.id, { score: 95, reason: '自评' }))).toBe('FORBIDDEN');
    await digests.review(await actor(ids.lead), task.id, { score: 92, reason: '客户已签收' });
    const reviewed = (await digests.view(await actor(ids.staff), { date: DATE })).tasks.find(t => t.id === task.id)!;
    expect(reviewed).toMatchObject({ score: 92, grade: 'A', reviewed: true, reason: '客户已签收' });
    expect((await database.owner.query("SELECT 1 FROM boss.audit_events WHERE action = 'task.reviewed'")).rowCount).toBe(1);
  });

  it('lists tasks across days with grade filter, hiding private ones from others', async () => {
    const ledger = await digests.ledger(await actor(ids.boss), { days: 7 });
    expect(ledger.items.map(t => [t.member.name, t.title])).toEqual([['研发员工', '后端开发方案']]);
    expect(ledger.byGrade).toMatchObject({ A: 1 });
    expect((await digests.ledger(await actor(ids.boss), { days: 7, grade: 'D' })).items).toEqual([]);
    expect((await digests.ledger(await actor(ids.staff), { days: 7 })).items).toHaveLength(2);
    expect((await digests.ledger(await actor(ids.outsider), { days: 7 })).items).toEqual([]);
  });
});
