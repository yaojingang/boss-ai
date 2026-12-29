import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AuthService } from '../../authn/src/auth-service.js';
import { DeviceCredentials } from '../../authn/src/devices.js';
import { startTestDatabase, type TestDatabase } from '../../database/tests/postgres.js';
import { DomainError } from '../../iam/src/errors.js';
import { MemberService } from '../../iam/src/members.js';
import { DeviceService } from '../../ingest/src/devices.js';
import { IngestService } from '../../ingest/src/ingest.js';
import { OkrService } from '../../okr/src/service.js';
import { readOkrWork } from '../../work/src/okr-work.js';
import { DashboardService } from '../src/dashboard.js';

let database: TestDatabase;
let members: MemberService;
let dashboard: DashboardService;
let okr: OkrService;
let orgId: string;
let ids: Record<'boss' | 'lead' | 'staff' | 'sales' | 'agent' | 'rd' | 'salesDept', string>;
const clock = () => new Date('2026-11-15T08:00:00Z'); // 2026 Q4 中段 (10-01 至 12-31, 已过 ~50%)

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
  okr = new OkrService(database.runtime, {
    directory: async client => ({
      members: (await client.query('SELECT id, name, kind, department_id AS "departmentId", owner_member_id AS "ownerMemberId", status FROM boss.members ORDER BY created_at, id')).rows,
      departments: (await client.query('SELECT id, name FROM boss.departments ORDER BY created_at, id')).rows,
    }),
    work: readOkrWork,
  }, clock);

  orgId = (await database.owner.query<{ id: string }>("INSERT INTO boss.orgs (name) VALUES ('OKR 看板测试公司') RETURNING id")).rows[0]!.id;
  const [rd, salesDept] = (await database.owner.query<{ id: string }>(
    "INSERT INTO boss.departments (org_id, name) VALUES ($1, '研发部'), ($1, '销售部') RETURNING id",
    [orgId],
  )).rows.map(row => row.id) as [string, string];
  const add = async (name: string, kind: 'human' | 'agent', department: string | null, owner: string | null = null) =>
    (await database.owner.query<{ id: string }>(
      'INSERT INTO boss.members (org_id, kind, name, department_id, owner_member_id) VALUES ($1, $2, $3, $4, $5) RETURNING id',
      [orgId, kind, name, department, owner],
    )).rows[0]!.id;
  const boss = await add('老板', 'human', null);
  const lead = await add('研发负责人', 'human', rd);
  const staff = await add('研发员工', 'human', rd);
  const sales = await add('销售员工', 'human', salesDept);
  const agent = await add('数据 Agent', 'agent', rd, lead);
  ids = { boss, lead, staff, sales, agent, rd, salesDept };

  await database.owner.query("INSERT INTO boss.grants (org_id, member_id, role_code, scope_kind) VALUES ($1, $2, 'boss', 'org')", [orgId, boss]);
  await database.owner.query("INSERT INTO boss.grants (org_id, member_id, role_code, scope_kind, department_id) VALUES ($1, $2, 'department_lead', 'department', $3)", [orgId, lead, rd]);

  // 上报真实 Token 用量（2026-11-14 与 2026-11-15）
  const upload = async (memberId: string, sessions: { id: string; rows: [string, number, number][] }[]) => {
    const pairing = await devices.createPairingCode(await actor(memberId));
    const device = (await devices.authenticate((await devices.pair({ code: pairing.code, name: 'mac', platform: 'darwin' })).token))!;
    await ingest.recordSessions(device, sessions.map(s => ({ tool: 'codex', externalId: s.id, project: 'boss-ai', turns: 1, startedAt: s.rows[0]![0], endedAt: s.rows.at(-1)![0] })));
    await ingest.recordUsage(device, sessions.flatMap(s => s.rows.map(([at, input, cacheRead]) => ({
      tool: 'codex', sessionExternalId: s.id, model: 'gpt-6.1', bucketStart: at, input, output: 100, cacheRead, cacheWrite: 0,
    }))));
  };
  await upload(staff, [{ id: 's-staff', rows: [['2026-11-14T02:00:00Z', 1000, 500_000], ['2026-11-15T02:00:00Z', 1000, 500_000]] }]);
  await upload(lead, [{ id: 's-lead', rows: [['2026-11-15T03:00:00Z', 500, 300_000]] }]);
  await upload(sales, [{ id: 's-sales', rows: [['2026-11-15T04:00:00Z', 200, 100_000]] }]);

  // 写入日报状态（staff 确认了 1 天、草稿 1 天；lead 未生成）
  await database.owner.query(
    `INSERT INTO boss.daily_digests (org_id, member_id, local_date, status, summary, todo, source, pipeline_version, generated_at)
     VALUES ($1, $2, '2026-11-14', 'confirmed', '已确认', '[]'::jsonb, 'rules', 'v1', now()),
            ($1, $2, '2026-11-15', 'draft', '草稿', '[]'::jsonb, 'rules', 'v1', now())`,
    [orgId, staff],
  );

  // 建立公司 O -> KR1 (高消耗但达成低), KR2 (零投入滞后)
  const bossActor = await actor(boss);
  const compO = await okr.createObjective(bossActor, {
    requestId: randomUUID(), title: '提升 GEO 规模化交付能力', level: 'company', departmentId: null, ownerId: boss, period: '2026 Q4', alignedKrId: null,
    firstKeyResult: { title: '季度交付 20 份客户诊断报告', ownerId: lead, mode: 'up', unit: '份', baseline: 0, target: 20 },
  });
  let snap = await okr.read(bossActor, { period: '2026 Q4' });
  const compKr1 = snap.keyResults.find(k => k.objectiveId === compO.id)!;
  await okr.checkIn(bossActor, compKr1.id, { version: compKr1.version, current: 4, localDate: '2026-11-10', note: '交付 4 份', health: 'risk' }); // 20% 达成
  const compKr2Res = await okr.createKeyResult(bossActor, compO.id, {
    requestId: randomUUID(), title: '新产品上线验收', ownerId: boss, mode: 'delivery', unit: '', baseline: 0, target: 1,
  });
  await okr.updateObjective(bossActor, compO.id, { version: compO.version, status: 'active' });

  // 建立研发部团队 O（对齐公司 KR1）
  const leadActor = await actor(lead);
  const teamO = await okr.createObjective(leadActor, {
    requestId: randomUUID(), title: '研发自动化诊断流水线', level: 'team', departmentId: rd, ownerId: lead, period: '2026 Q4', alignedKrId: compKr1.id,
    firstKeyResult: { title: '自动化覆盖率达到 80%', ownerId: lead, mode: 'up', unit: '%', baseline: 0, target: 80 },
  });
  snap = await okr.read(bossActor, { period: '2026 Q4' });
  const teamKr1 = snap.keyResults.find(k => k.objectiveId === teamO.id)!;
  await okr.checkIn(leadActor, teamKr1.id, { version: teamKr1.version, current: 40, localDate: '2026-11-14', note: '达成一半', health: 'normal' }); // 50%
  await okr.updateObjective(leadActor, teamO.id, { version: teamO.version, status: 'active' });

  // 在团队 KR1 下建关键项目与任务（一个进行中、一个已逾期受阻）
  const rdProj = await okr.createProject(leadActor, {
    requestId: randomUUID(), title: '诊断引擎自动化项目', krId: teamKr1.id, departmentId: rd, ownerId: lead,
    startDate: '2026-10-10', endDate: '2026-12-20', description: '', health: 'normal', memberIds: [lead, staff, agent],
  });
  const kt1 = await okr.createTask(leadActor, {
    requestId: randomUUID(), projectId: rdProj.id, title: '完成数据采样器', assigneeId: staff, kind: 'task',
    startDate: '2026-10-15', endDate: '2026-11-10', deliverable: '采样脚本', dependencyIds: [],
  });
  await okr.updateTask(leadActor, kt1.id, { version: kt1.version, progress: 50, status: 'blocked', note: '等待上游字段' });

  // 建立研发员工个人 O（对齐团队 KR1）
  const staffActor = await actor(staff);
  const personalO = await okr.createObjective(staffActor, {
    requestId: randomUUID(), title: '提升个人 AI 工程交付效率', level: 'personal', departmentId: rd, ownerId: staff, period: '2026 Q4', alignedKrId: teamKr1.id,
    firstKeyResult: { title: '沉淀 10 套可复用模板', ownerId: staff, mode: 'up', unit: '套', baseline: 0, target: 10 },
  });
  snap = await okr.read(staffActor, { period: '2026 Q4' });
  const personalKr = snap.keyResults.find(k => k.objectiveId === personalO.id)!;
  await okr.checkIn(staffActor, personalKr.id, { version: personalKr.version, current: 7, localDate: '2026-11-14', note: '已完成 7 套', health: 'normal' }); // 70%
  await okr.updateObjective(staffActor, personalO.id, { version: personalO.version, status: 'active' });
  const personalProj = await okr.createProject(staffActor, {
    requestId: randomUUID(), title: '模板库建设', krId: personalKr.id, departmentId: rd, ownerId: staff,
    startDate: '2026-10-15', endDate: '2026-12-15', description: '', health: 'normal', memberIds: [staff],
  });
  const personalKt = await okr.createTask(staffActor, {
    requestId: randomUUID(), projectId: personalProj.id, title: '整理诊断模板', assigneeId: staff, kind: 'task',
    startDate: '2026-10-15', endDate: '2026-12-10', deliverable: '', dependencyIds: [],
  });

  // 写入日常任务与价值评估：
  // 1) staff 公开任务 w1 (600_000 tokens, 1200 分, 90 分 A 级) -> 关联到 kt1 (团队 KR1 -> 公司 KR1)
  // 2) staff 公开任务 w2 (200_000 tokens, 400 分, 84 分 A 级) -> 关联到 personalKt (个人 O -> 团队 KR1 -> 公司 KR1)
  // 3) staff 公开任务 w3 (200_000 tokens, 300 分, 60 分 C 级) -> 未关联 OKR
  // 4) staff 私人任务 w4 (100_000 tokens, 100 分, 未评) -> 私人，不对外展示
  // 5) sales 公开任务 w5 (100_000 tokens, 200 分, 72 分 B 级) -> 未关联 OKR
  const addWork = async (member: string, date: string, title: string, tokens: number, cost: number, isPrivate: boolean, score: number | null, grade: string | null) => {
    const id = (await database.owner.query<{ id: string }>(
      `INSERT INTO boss.tasks (org_id, member_id, local_date, group_key, title, project, type, status, tokens, cost_minor, private, started_at, ended_at)
       VALUES ($1, $2, $3, $4, $4, 'boss-ai', '产品能力', 'done', $5, $6, $7, now(), now()) RETURNING id`,
      [orgId, member, date, title, tokens, cost, isPrivate],
    )).rows[0]!.id;
    if (score !== null && grade !== null) {
      await database.owner.query(
        `INSERT INTO boss.value_assessments (org_id, task_id, model_version, dimensions, score, grade, reason)
         VALUES ($1, $2, 'v1', '{}', $3, $4, '测试')`,
        [orgId, id, score, grade],
      );
    }
    return id;
  };
  const w1 = await addWork(staff, '2026-11-14', '实现采样器主逻辑', 600_000, 1200, false, 90, 'A');
  const w2 = await addWork(staff, '2026-11-15', '整理核心模板库', 200_000, 400, false, 84, 'A');
  await addWork(staff, '2026-11-15', '临时排查杂项', 200_000, 300, false, 60, 'C');
  await addWork(staff, '2026-11-15', '个人备忘', 100_000, 100, true, null, null);
  await addWork(sales, '2026-11-15', '客户临时答疑', 100_000, 200, false, 72, 'B');

  snap = await okr.read(bossActor, { period: '2026 Q4' });
  await okr.linkWork(staffActor, kt1.id, { version: snap.tasks.find(t => t.id === kt1.id)!.version, workTaskId: w1 });
  snap = await okr.read(staffActor, { period: '2026 Q4' });
  await okr.linkWork(staffActor, personalKt.id, { version: snap.tasks.find(t => t.id === personalKt.id)!.version, workTaskId: w2 });
  expect(compKr2Res.id).toBeTruthy();
});

afterAll(async () => {
  await database?.close();
});

describe('dashboard okr analytics', () => {
  it('rolls up direct and aligned child work to company OKRs without double counting for boss', async () => {
    const result = await dashboard.okr(await actor(ids.boss), { days: 7 });
    expect(result.scope).toBe('company');
    expect(result.period).toBe('2026 Q4');
    expect(result.targetMember).toBeNull();
    expect(result.objectives).toHaveLength(1);
    const compO = result.objectives[0]!;
    expect(compO.level).toBe('company');
    // KR1 20%, KR2 0% -> O avg = 10%
    expect(compO.progress).toBeCloseTo(10, 1);
    // w1 (600k, team KR1 -> comp KR1) + w2 (200k, personal O -> team KR1 -> comp KR1) = 800k，绝不重复计数
    expect(compO.work).toMatchObject({ linkedTasks: 2, tokens: 800_000, cost: 1600, scoredTasks: 2, aCount: 2 });
    expect(compO.work.avgScore).toBeCloseTo(87, 1);
    expect(compO.keyResults[0]!.work.tokens).toBe(800_000);
    expect(compO.keyResults[1]!.work.tokens).toBe(0);

    // 团队 O 作为补充目标展示
    expect(result.supportingObjectives.map(o => o.title)).toContain('研发自动化诊断流水线');

    // 全局可见日常任务（不含 staff 私人任务 w4）：w1 + w2 + w3 + w5 = 4 项，总 Token 1_100_000
    expect(result.kpis).toMatchObject({
      objectiveCount: 1,
      krCount: 2,
      totalDailyTasks: 4,
      alignedDailyTasks: 2,
      unlinkedDailyTasks: 2,
      totalTaskTokens: 1_100_000,
      alignedTokens: 800_000,
      unlinkedTokens: 300_000,
      alignedCost: 1600,
      unlinkedCost: 500,
    });
    expect(result.kpis.alignedAvgScore).toBeCloseTo(87, 1);
    expect(result.kpis.unlinkedAvgScore).toBeCloseTo(66, 1);
    // 活跃人天：staff 2天 + lead 1天 + sales 1天 = 4 人天；日报确认 1 人天，生成 2 人天
    expect(result.kpis.activeMemberDays).toBe(4);
    expect(result.kpis.digestMemberDays).toBe(2);
    expect(result.kpis.confirmedDigestMemberDays).toBe(1);

    // 成员拆解：老板可以看到 staff 的个人 OKR 达成度 (70%) 及聚焦度
    const staffRow = result.members.find(m => m.memberId === ids.staff)!;
    expect(staffRow.personalProgress).toBeCloseTo(70, 1);
    expect(staffRow.linkedDailyTasks).toBe(2);
    expect(staffRow.totalDailyTasks).toBe(3); // 不含私人任务
    expect(staffRow.alignedTokens).toBe(800_000);
    expect(staffRow.confirmedDigestDays).toBe(1);

    // 智能指导应包含：高投入低达成 / 逾期受阻任务 / 零投入目标 / 日报确认偏低；未关联引导必须指向 /key-tasks 而非 /tasks
    expect(result.guidance.some(g => g.severity === 'high')).toBe(true);
    expect(result.guidance.some(g => g.actionTo.startsWith('/okr') || g.actionTo.startsWith('/key-tasks'))).toBe(true);
    expect(result.guidance.every(g => g.actionTo !== '/tasks')).toBe(true);
    // attentionCount 必须计入处于 risk 状态的 KR1
    expect(result.kpis.attentionCount).toBeGreaterThanOrEqual(2);
  });

  it('switches to team OKR scope for department lead and hides unauthorized objectives and members', async () => {
    const result = await dashboard.okr(await actor(ids.lead), { days: 7 });
    expect(result.scope).toBe('team');
    expect(result.objectives).toHaveLength(1);
    expect(result.objectives[0]!.title).toBe('研发自动化诊断流水线');
    expect(result.objectives[0]!.alignedParent).toMatchObject({
      objectiveTitle: '提升 GEO 规模化交付能力',
      krTitle: '季度交付 20 份客户诊断报告',
    });
    // 部门负责人看不到销售员工的数据
    expect(result.members.some(m => m.memberId === ids.sales)).toBe(false);
    // 部门负责人不能越权查看下属的个人 OKR 达成度
    const staffRow = result.members.find(m => m.memberId === ids.staff)!;
    expect(staffRow.personalProgress).toBeNull();
    // 越范围请求成员返回 404
    expect(await code(dashboard.okr(await actor(ids.lead), { days: 7, memberIds: [ids.sales] }))).toBe('NOT_FOUND');
  });

  it('switches to personal OKR scope for employee self and when boss selects one member', async () => {
    const selfView = await dashboard.okr(await actor(ids.staff), { days: 7 });
    expect(selfView.scope).toBe('personal');
    expect(selfView.targetMember?.id).toBe(ids.staff);
    expect(selfView.objectives.map(o => o.title)).toEqual(['提升个人 AI 工程交付效率']);
    expect(selfView.objectives[0]!.progress).toBeCloseTo(70, 1);
    expect(selfView.objectives[0]!.alignedParent?.krTitle).toBe('自动化覆盖率达到 80%');
    // 员工本人看到自己的私人任务 w4 计入 totalDailyTasks (4 项)，但不计入 alignedDailyTasks (2 项)
    expect(selfView.kpis.totalDailyTasks).toBe(4);
    expect(selfView.kpis.alignedDailyTasks).toBe(2);
    expect(selfView.keyTasks.map(t => t.title)).toEqual(expect.arrayContaining(['完成数据采样器', '整理诊断模板']));
    expect(selfView.keyTasks.find(t => t.title === '完成数据采样器')?.overdue).toBe(true);

    // 老板点击单个成员（研发员工）时切换为该成员的个人 OKR 视角，且不暴露其私人日常任务
    const bossOnStaff = await dashboard.okr(await actor(ids.boss), { days: 7, memberIds: [ids.staff] });
    expect(bossOnStaff.scope).toBe('personal');
    expect(bossOnStaff.targetMember?.id).toBe(ids.staff);
    expect(bossOnStaff.objectives.map(o => o.title)).toEqual(['提升个人 AI 工程交付效率']);
    expect(bossOnStaff.kpis.totalDailyTasks).toBe(3);
    expect(bossOnStaff.kpis.alignedDailyTasks).toBe(2);
  });

  it('handles empty OKR periods gracefully with onboarding guidance and enforces visibility on cross-period links', async () => {
    const empty = await dashboard.okr(await actor(ids.boss), { days: 7, period: '2027 Q1' });
    expect(empty.period).toBe('2027 Q1');
    expect(empty.objectives).toHaveLength(0);
    expect(empty.kpis.avgProgress).toBeNull();
    expect(empty.kpis.otherPeriodAlignedTasks).toBe(2);
    expect(empty.kpis.otherPeriodAlignedTokens).toBe(800_000);
    expect(empty.kpis.otherPeriodAlignedCost).toBe(1600);
    expect(empty.guidance.some(g => g.actionTo.includes('/okr'))).toBe(true);
    expect(await code(dashboard.okr(await actor(ids.boss), { days: 7, period: 'bad-period' }))).toBe('VALIDATION');

    // 销售员工查看 2027 Q1（无权查看研发项目与个人项目）：otherPeriodAlignedTasks 必须为 0
    const salesEmpty = await dashboard.okr(await actor(ids.sales), { days: 7, period: '2027 Q1' });
    expect(salesEmpty.kpis.otherPeriodAlignedTasks).toBe(0);
    expect(salesEmpty.kpis.otherPeriodAlignedTokens).toBe(0);

    // 研发负责人查看 2027 Q1 时，虽然同属研发部，但对研发员工的个人项目（department_id=rd）可见，若切换为其他部门/跨部门不可见项目则不得泄漏
    // 验证选择 Agent 成员时：进入 Agent 执行视角，不误导要求 Agent 创建个人 OKR
    const agentView = await dashboard.okr(await actor(ids.boss), { days: 7, memberIds: [ids.agent] });
    expect(agentView.scope).toBe('personal');
    expect(agentView.scopeLabel).toBe('Agent 执行视角 · 数据 Agent');
    expect(agentView.objectives).toHaveLength(0);
    expect(agentView.guidance.some(g => g.id === 'empty-personal-okr')).toBe(false);
  });

  it('hides linked work immediately when a daily task becomes private and surfaces healthy guidance when ahead', async () => {
    // 1) 把 w1 临时改为 private，再还原，验证立即从 OKR 统计中隐藏
    await database.owner.query("UPDATE boss.tasks SET private = true WHERE org_id = $1 AND title = '实现采样器主逻辑'", [orgId]);
    try {
      const hidden = await dashboard.okr(await actor(ids.boss), { days: 7 });
      expect(hidden.kpis.alignedDailyTasks).toBe(1);
      expect(hidden.kpis.alignedTokens).toBe(200_000);
      expect(hidden.objectives[0]!.work.linkedTasks).toBe(1);
    } finally {
      await database.owner.query("UPDATE boss.tasks SET private = false WHERE org_id = $1 AND title = '实现采样器主逻辑'", [orgId]);
    }

    // 2) 员工本人无高危受阻项且目标进度领先时（把 kt1 临时标记完成再还原），应输出正向推进健康指导
    await database.owner.query("UPDATE boss.okr_tasks SET status = 'done', progress = 100 WHERE org_id = $1 AND title = '完成数据采样器'", [orgId]);
    try {
      const healthy = await dashboard.okr(await actor(ids.staff), { days: 7 });
      expect(healthy.kpis.progressGap).toBeGreaterThanOrEqual(0);
      expect(healthy.guidance.some(g => g.severity === 'positive')).toBe(true);
    } finally {
      await database.owner.query("UPDATE boss.okr_tasks SET status = 'blocked', progress = 50 WHERE org_id = $1 AND title = '完成数据采样器'", [orgId]);
    }
  });
});
