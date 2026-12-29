import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AuthService } from '../../authn/src/auth-service.js';
import { DeviceCredentials } from '../../authn/src/devices.js';
import { startTestDatabase, type TestDatabase } from '../../database/tests/postgres.js';
import { DomainError } from '../../iam/src/errors.js';
import { MemberService } from '../../iam/src/members.js';
import { DeviceService } from '../../ingest/src/devices.js';
import { IngestService } from '../../ingest/src/ingest.js';
import { emptyUsageToolCounts } from '../../contracts/src/collector.js';
import { DashboardService } from '../src/dashboard.js';

let database: TestDatabase;
let members: MemberService;
let dashboard: DashboardService;
let orgId: string;
let ids: Record<'yao' | 'lead' | 'staff' | 'sales' | 'agent', string>;
const clock = () => new Date('2026-11-09T08:00:00Z');

const code = async (work: Promise<unknown>) => {
  try {
    await work;
    return 'OK';
  } catch (error) {
    if (error instanceof DomainError) return error.code;
    throw error;
  }
};
const actor = async (memberId: string) => (await members.loadActor(orgId, memberId))!;

beforeAll(async () => {
  database = await startTestDatabase();
  members = new MemberService(database.runtime, new AuthService(database.auth));
  const devices = new DeviceService(database.runtime, new DeviceCredentials(database.auth, clock), clock);
  const ingest = new IngestService(database.runtime, clock);
  dashboard = new DashboardService(database.runtime, clock);
  orgId = (await database.owner.query<{ id: string }>("INSERT INTO boss.orgs (name) VALUES ('Acme 团队') RETURNING id")).rows[0]!.id;
  const [rd, sales] = (await database.owner.query<{ id: string }>("INSERT INTO boss.departments (org_id, name) VALUES ($1, '研发部'), ($1, '销售部') RETURNING id", [orgId])).rows.map(row => row.id) as [string, string];
  const add = async (name: string, kind: 'human' | 'agent', department: string | null, owner: string | null = null) =>
    (await database.owner.query<{ id: string }>('INSERT INTO boss.members (org_id, kind, name, department_id, owner_member_id) VALUES ($1, $2, $3, $4, $5) RETURNING id', [orgId, kind, name, department, owner])).rows[0]!.id;
  const yao = await add('Acme 管理员', 'human', null);
  const lead = await add('研发负责人', 'human', rd);
  const staff = await add('研发员工', 'human', rd);
  const salesId = await add('销售员工', 'human', sales);
  const agent = await add('采集巡检 Agent', 'agent', rd, lead);
  ids = { yao, lead, staff, sales: salesId, agent };
  await database.owner.query("INSERT INTO boss.grants (org_id, member_id, role_code, scope_kind) VALUES ($1, $2, 'boss', 'org')", [orgId, yao]);
  await database.owner.query("INSERT INTO boss.grants (org_id, member_id, role_code, scope_kind, department_id) VALUES ($1, $2, 'department_lead', 'department', $3)", [orgId, lead, rd]);

  // 每个成员一台设备：Acme 管理员 两个工具、两天；研发员工 一天；销售员工 一天
  const upload = async (memberId: string, sessions: { tool: string; id: string; rows: [string, string, number, number][] }[]) => {
    const pairing = await devices.createPairingCode((await actor(memberId)));
    const device = (await devices.authenticate((await devices.pair({ code: pairing.code, name: 'mac', platform: 'darwin' })).token))!;
    await ingest.recordSessions(device, sessions.map(s => ({ tool: s.tool, externalId: s.id, project: 'boss-ai', turns: 1, startedAt: s.rows[0]![0], endedAt: s.rows.at(-1)![0] })));
    await ingest.recordUsage(device, sessions.flatMap(s => s.rows.map(([at, model, input, cacheRead]) => ({
      tool: s.tool, sessionExternalId: s.id, model, bucketStart: at, input, output: 100, cacheRead, cacheWrite: 0,
    }))));
  };
  await upload(yao, [
    { tool: 'codex', id: 'y1', rows: [['2026-11-08T02:00:00Z', 'gpt-6.1', 1000, 1_000_000], ['2026-11-09T01:00:00Z', 'gpt-6.1', 2000, 3_000_000]] },
    { tool: 'claude_code', id: 'y2', rows: [['2026-11-09T01:00:00Z', 'claude-opus', 500, 500_000]] },
  ]);
  await upload(staff, [{ tool: 'codex', id: 's1', rows: [['2026-11-09T03:00:00Z', 'gpt-6.1', 300, 200_000]] }]);
  await upload(salesId, [{ tool: 'codex', id: 'x1', rows: [['2026-11-09T05:00:00Z', 'gpt-6.1', 50, 10_000]] }]);
});

afterAll(async () => {
  await database?.close();
});

it('aggregates more than 2000 tasks while keeping drawing samples bounded', async () => {
  const org = (await database.owner.query("INSERT INTO boss.orgs(name) VALUES('Large dashboard') RETURNING id")).rows[0].id;
  const member = (await database.owner.query("INSERT INTO boss.members(org_id,kind,name) VALUES($1,'human','Large member') RETURNING id", [org])).rows[0].id;
  const viewer = { orgId:org,memberId:member,departmentId:null,grants:[] };
  await database.owner.query(`INSERT INTO boss.tasks(org_id,member_id,local_date,group_key,title,project,type,status,tokens,cost_minor,started_at,ended_at)
    SELECT $1,$2,'2026-11-08','bulk-'||n,'Bulk '||n,'Acme','产品能力','done',10,2,now(),now() FROM generate_series(1,2100) n`, [org,member]);
  const last = (await database.owner.query(`INSERT INTO boss.tasks(org_id,member_id,local_date,group_key,title,project,type,status,tokens,cost_minor,started_at,ended_at)
    VALUES($1,$2,'2026-11-09','latest','Latest','Acme','客户交付','done',20,4,now(),now()) RETURNING id`, [org,member])).rows[0].id;
  await database.owner.query("INSERT INTO boss.value_assessments(org_id,task_id,model_version,dimensions,score,grade,grade_bands,reason) VALUES($1,$2,'v1','{}',85,'A','{\"A\":90,\"B\":80,\"C\":50}','Snapshot')", [org,last]);
  const result = await dashboard.tasks(viewer, { days:7 });
  expect(result.statistics.total).toMatchObject({ count:2101,tokens:21020,cost:4204,scored:1,scoreSum:85,a:0,medianTokens:20 });
  expect(result.statistics.grades).toEqual(expect.arrayContaining([{grade:'B',count:1,tokens:20},{grade:'pending',count:2100,tokens:21000}]));
  expect(result.statistics.days.find(row=>row.date==='2026-11-09')).toMatchObject({count:1,scored:1,min:85,max:85});
  expect(result.statistics.memberDays.find(row=>row.date==='2026-11-09')).toMatchObject({memberId:member,count:1});
  expect(result.items.length).toBeLessThanOrEqual(200);
  expect(result.items.length).toBeGreaterThan(0);
  expect(result.items.some(row=>row.id===last)).toBe(true);
});

describe('scope', () => {
  it('shows the boss every active member, including agents', async () => {
    const summary = await dashboard.summary(await actor(ids.yao), { days: 7 });
    expect(summary.members.map(member => member.name)).toEqual(['Acme 管理员', '研发负责人', '研发员工', '销售员工', '采集巡检 Agent']);
    expect(summary.members.find(member => member.name === '采集巡检 Agent')?.kind).toBe('agent');
  });

  it('limits a department lead to the department and an employee to themselves', async () => {
    expect((await dashboard.summary(await actor(ids.lead), { days: 7 })).members.map(member => member.name)).toEqual(['研发负责人', '研发员工', '采集巡检 Agent']);
    expect((await dashboard.summary(await actor(ids.staff), { days: 7 })).members.map(member => member.name)).toEqual(['研发员工']);
  });

  it('answers 404 when asking for a member outside the scope', async () => {
    expect(await code(dashboard.summary(await actor(ids.lead), { days: 7, memberIds: [ids.sales] }))).toBe('NOT_FOUND');
    expect(await code(dashboard.hourly(await actor(ids.staff), { days: 7, memberIds: [ids.yao] }))).toBe('NOT_FOUND');
    expect(await code(dashboard.summary(await actor(ids.yao), { days: 7, memberIds: ['not-a-uuid'] }))).toBe('NOT_FOUND');
  });
});

describe('summary', () => {
  it('aggregates days, tools, models and members for the selection', async () => {
    const summary = await dashboard.summary(await actor(ids.yao), { days: 7, memberIds: [ids.yao, ids.staff] });
    expect(summary.range).toMatchObject({ from: '2026-11-03', to: '2026-11-09' });
    expect(summary.daily).toHaveLength(7);
    const today = summary.daily.at(-1)!;
    expect(today).toMatchObject({ date: '2026-11-09', input: 2800, output: 300, cacheRead: 3_700_000, codex: 3_202_500, claudeCode: 500_600, sessions: 3 });
    expect(summary.daily.at(-2)).toMatchObject({ date: '2026-11-08', input: 1000, sessions: 1 });
    expect(summary.totals).toMatchObject({ input: 3800, sessions: 3 });
    expect(summary.models.map(model => model.model)).toEqual(['gpt-6.1', 'claude-opus']);
    const yao = summary.members.find(member => member.id === ids.yao)!;
    expect(yao.daily.slice(-2)).toEqual([1_001_100, 3_502_700]);
    expect(yao.tools).toEqual({ ...emptyUsageToolCounts(), codex: 4_003_200, claude_code: 500_600, api: 0 });
    expect(yao.topModel).toBe('gpt-6.1');
    expect(yao.today).toMatchObject({ total: 3_502_700, sessions: 2 });
    expect(summary.members.map(member => member.name)).toEqual(['Acme 管理员', '研发员工']);
    expect(summary.members.map(member => member.department)).toEqual([null, '研发部']);
    expect(summary.asOf).toEqual(expect.any(String));
  });

  it('keeps cost in fen from the sample price list', async () => {
    const summary = await dashboard.summary(await actor(ids.staff), { days: 7 });
    // 300 × 15 + 100 × 60 + 200000 × 1.5 元/百万 = 0.3105 元 → 31 分
    expect(summary.totals.cost).toBe(31);
    expect(summary.price.sample).toBe(true);
  });

  it('supports 14 and 30 day ranges and natural month ranges', async () => {
    expect((await dashboard.summary(await actor(ids.yao), { days: 14 })).daily).toHaveLength(14);
    expect((await dashboard.summary(await actor(ids.yao), { days: 30 })).range.from).toBe('2026-10-11');
    const monthly = await dashboard.summary(await actor(ids.yao), { month: '2026-11' });
    expect(monthly.range).toMatchObject({ month: '2026-11', from: '2026-11-01', to: '2026-11-09', effectiveDays: 9, isCurrentMonth: true });
    expect(monthly.daily).toHaveLength(9);
    const pastMonth = await dashboard.summary(await actor(ids.yao), { month: '2026-10' });
    expect(pastMonth.range).toMatchObject({ month: '2026-10', from: '2026-10-01', to: '2026-10-31', effectiveDays: 31, isCurrentMonth: false });
    expect(await code(dashboard.summary(await actor(ids.yao), { month: '2026-12' }))).toBe('VALIDATION');
  });
});

describe('tasks', () => {
  it('lists visible tasks with scores and hides other members’ private tasks', async () => {
    const insert = (member: string, title: string, isPrivate: boolean, score: number | null) => database.owner.query(
      `WITH t AS (INSERT INTO boss.tasks (org_id, member_id, local_date, group_key, title, project, type, status, tokens, cost_minor, private, started_at, ended_at)
         VALUES ($1, $2, '2026-11-09', $3, $3, 'boss-ai', '产品能力', 'done', 1000, 50, $4, now(), now()) RETURNING id)
       INSERT INTO boss.value_assessments (task_id, org_id, model_version, dimensions, score, grade, reason)
       SELECT id, $1, 'v1', '{}', $5::smallint, 'B', '依据' FROM t WHERE $5::smallint IS NOT NULL`, [orgId, member, title, isPrivate, score]);
    await insert(ids.staff, '研发任务', false, 85);
    await insert(ids.staff, '研发私事', true, null);
    await insert(ids.yao, '老板任务', false, null);
    const lead = await dashboard.tasks(await actor(ids.lead), { days: 7 });
    expect(lead.items.map(task => [task.title, task.score, task.grade])).toEqual([['研发任务', 85, 'A']]);
    expect(lead.statistics.total).toMatchObject({ count: 1, scored: 1, a: 1, doneCount: 1, doneScoreSum: 85 });
    const staffSelf = await dashboard.tasks(await actor(ids.staff), { days: 7 });
    expect(staffSelf.statistics.total.count).toBe(2);
    // 本人与负责人看到的工作完成数与工作总分严格一致（均排除私人事务）
    expect(staffSelf.statistics.total).toMatchObject({ doneCount: 1, doneScoreSum: 85, privateCount: 1 });
    expect(staffSelf.items.map(task => task.title).sort()).toEqual(['研发任务', '研发私事']);
    expect((await dashboard.tasks(await actor(ids.yao), { days: 7 })).items.map(task => task.title).sort()).toEqual(['研发任务', '老板任务']);
    const monthlyTasks = await dashboard.tasks(await actor(ids.lead), { month: '2026-11' });
    expect(monthlyTasks.statistics.projects).toEqual(expect.arrayContaining([expect.objectContaining({ project: 'boss-ai', doneCount: 1, doneScoreSum: 85 })]));
  });
});

describe('hourly', () => {
  it('groups usage by org-local day and hour for the selection', async () => {
    const hourly = await dashboard.hourly(await actor(ids.yao), { days: 7, memberIds: [ids.yao] });
    expect(hourly.dates).toHaveLength(7);
    expect(hourly.hours).toEqual([
      expect.objectContaining({ date: '2026-11-08', hour: 10, total: 1_001_100, codex: 1_001_100, sessions: 1 }),
      expect.objectContaining({ date: '2026-11-09', hour: 9, total: 3_502_700, codex: 3_002_100, claudeCode: 500_600, sessions: 2 }),
    ]);
  });
});
