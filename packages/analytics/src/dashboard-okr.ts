import type { PoolClient } from 'pg';
import { reachFor, type Actor } from '../../authz/src/index.js';
import type {
  DashboardOkrGuidance,
  DashboardOkrKeyTaskItem,
  DashboardOkrKrItem,
  DashboardOkrMemberItem,
  DashboardOkrObjectiveItem,
  DashboardOkrScope,
  DashboardOkrSummary,
  DashboardOkrWorkMetrics,
} from '../../contracts/src/dashboard-okr.js';
import { okrPeriodSchema } from '../../contracts/src/okr.js';
import { formatPoints10 } from '../../contracts/src/tasks.js';
import { safeCostNumber } from '../../contracts/src/pricing.js';
import { fail } from '../../iam/src/errors.js';
import { dayRange, monthRange } from '../../ingest/src/scope.js';
import { average, metricProgress, periodDates, quarter, taskProgress, type KrRow, type ObjectiveRow, type OkrPorts } from '../../okr/src/model.js';
import { seesObjective } from '../../okr/src/policy.js';
import { loadGraph } from '../../okr/src/query.js';
import { TASK_GRADE_SQL } from '../../work/src/task-query.js';

export interface ScopedOkrInput {
  readonly members: readonly { readonly id: string; readonly name: string; readonly kind: 'human' | 'agent'; readonly department_id: string | null }[];
  readonly timezone: string;
}

interface WorkAcc {
  linkedTasks: number;
  tokens: number;
  cost: number;
  scoredTasks: number;
  scoreSum: number;
  workDoneScoreSum: number;
  aCount: number;
}

const emptyAcc = (): WorkAcc => ({ linkedTasks: 0, tokens: 0, cost: 0, scoredTasks: 0, scoreSum: 0, workDoneScoreSum: 0, aCount: 0 });
const addWork = (target: WorkAcc, row: { tokens: number; cost: number; score: number | null; grade: string; status: string; type: string | null }) => {
  target.linkedTasks += 1;
  target.tokens += row.tokens;
  target.cost = safeCostNumber(target.cost + row.cost);
  if (row.score !== null) {
    target.scoredTasks += 1;
    target.scoreSum += row.score;
    if (row.status === 'done' && (row.type ?? '') !== '个人与行政') {
      target.workDoneScoreSum += row.score;
    }
    if (row.grade === 'A') target.aCount += 1;
  }
};
const toMetrics = (acc: WorkAcc | undefined): DashboardOkrWorkMetrics => {
  if (!acc) return { linkedTasks: 0, tokens: 0, cost: 0, scoredTasks: 0, avgScore: null, scoreSum: 0, aCount: 0 };
  return {
    linkedTasks: acc.linkedTasks,
    tokens: acc.tokens,
    cost: safeCostNumber(acc.cost),
    scoredTasks: acc.scoredTasks,
    avgScore: acc.scoredTasks ? acc.scoreSum / acc.scoredTasks : null,
    scoreSum: acc.workDoneScoreSum,
    aCount: acc.aCount,
  };
};

const dayDiff = (from: string, to: string) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);

function periodElapsedPct(start: string, end: string, today: string): number {
  if (today < start) return 0;
  if (today > end) return 100;
  const totalDays = Math.max(1, dayDiff(start, end) + 1);
  const passedDays = Math.max(1, dayDiff(start, today) + 1);
  return Math.max(0, Math.min(100, Math.round((passedDays / totalDays) * 100)));
}

function formatTokensCompact(value: number): string {
  if (value >= 1e8) return `${(value / 1e8).toFixed(2)}亿`;
  if (value >= 1e4) return `${(value / 1e4).toFixed(1)}万`;
  return Math.round(value).toLocaleString('zh-CN');
}

const readOnlyOkrPorts: OkrPorts = {
  directory: async client => ({
    members: (await client.query('SELECT id, name, kind, department_id AS "departmentId", owner_member_id AS "ownerMemberId", status FROM boss.members ORDER BY created_at, id')).rows,
    departments: (await client.query('SELECT id, name FROM boss.departments ORDER BY created_at, id')).rows,
  }),
  work: async () => [],
};

/** 在已设置组织上下文的只读事务内计算 OKR × Token × 任务 × 日报 联动指标与行动指导。 */
export async function computeDashboardOkr(
  client: PoolClient,
  actor: Actor,
  scoped: ScopedOkrInput,
  now: Date,
  days: 7 | 14 | 30,
  requestedPeriod?: string,
  requestedMonth?: string,
): Promise<DashboardOkrSummary> {
  const mRange = requestedMonth ? monthRange(now, scoped.timezone, requestedMonth) : null;
  const range = mRange ? { from: mRange.from, to: mRange.to, dates: mRange.dates } : dayRange(now, scoped.timezone, days);
  const today = dayRange(now, scoped.timezone, 1).to;
  const effectiveDays = range.dates.length;
  const currentPeriod = quarter(today);
  let period = currentPeriod;
  if (requestedPeriod !== undefined) {
    const parsed = okrPeriodSchema.safeParse(requestedPeriod);
    if (!parsed.success) throw fail('VALIDATION', [{ path: 'period', message: '目标季度格式无效' }]);
    period = parsed.data;
  }
  const pDates = periodDates(period);
  const elapsedPct = periodElapsedPct(pDates.start, pDates.end, today);
  const memberIds = scoped.members.map(m => m.id);
  const reach = reachFor(actor, 'boss.team.view');

  const graph = await loadGraph(client, readOnlyOkrPorts, actor, period);
  const memberNameById = new Map(graph.members.map(m => [m.id, m.name]));
  const deptNameById = new Map(graph.departments.map(d => [d.id, d.name]));
  const objById = new Map(graph.objectives.map(o => [o.id, o]));
  const krById = new Map(graph.keyResults.map(k => [k.id, k]));
  const activeProjects = graph.projects.filter(p => p.status !== 'cancelled');
  const projectById = new Map(activeProjects.map(p => [p.id, p]));
  const activeTasks = graph.tasks.filter(t => t.status !== 'cancelled' && projectById.has(t.projectId));
  const taskById = new Map(activeTasks.map(t => [t.id, t]));

  const krsByObjId = new Map<string, KrRow[]>();
  for (const k of graph.keyResults) {
    const list = krsByObjId.get(k.objectiveId) ?? [];
    list.push(k);
    krsByObjId.set(k.objectiveId, list);
  }
  const projectsByKrId = new Map<string, typeof activeProjects>();
  for (const p of activeProjects) {
    const list = projectsByKrId.get(p.krId) ?? [];
    list.push(p);
    projectsByKrId.set(p.krId, list);
  }
  const tasksByProjectId = new Map<string, typeof activeTasks>();
  for (const t of activeTasks) {
    const list = tasksByProjectId.get(t.projectId) ?? [];
    list.push(t);
    tasksByProjectId.set(t.projectId, list);
  }

  // 全量读取区间内可见日常任务、价值快照及授权可见的 OKR 关联（私人任务绝不进入共享 OKR 关联；跨季度关联同样校验项目可见性）
  const isOrgReach = reach.kind === 'org';
  const managedDeptIds = reach.kind === 'departments' ? reach.ids : [];
  const dailyRows = (await client.query<{
    id: string;
    member_id: string;
    tokens: string;
    cost_minor: string;
    status: string;
    type: string | null;
    private: boolean;
    score: number | null;
    grade: 'A' | 'B' | 'C' | 'D' | 'pending';
    okr_task_id: string | null;
    okr_period: string | null;
  }>(
    `SELECT t.id, t.member_id, t.tokens::text, t.cost_minor::text, t.status, t.type, t.private,
            coalesce(a.reviewed_score, a.score) AS score, ${TASK_GRADE_SQL} AS grade,
            CASE WHEN NOT t.private AND op.id IS NOT NULL THEN ot.id ELSE NULL END AS okr_task_id,
            CASE WHEN NOT t.private AND op.id IS NOT NULL AND (
              $5::boolean OR op.department_id = ANY($6::uuid[]) OR op.owner_id = $4 OR EXISTS (
                SELECT 1 FROM boss.okr_project_members pm JOIN boss.members pm_m ON pm_m.org_id = pm.org_id AND pm_m.id = pm.member_id
                 WHERE pm.org_id = op.org_id AND pm.project_id = op.id AND pm_m.status = 'active'
                   AND (pm_m.id = $4 OR (pm_m.kind = 'agent' AND pm_m.owner_member_id = $4))
              )
            ) THEN o.period ELSE NULL END AS okr_period
       FROM boss.tasks t
       LEFT JOIN boss.value_assessments a ON a.org_id = t.org_id AND a.task_id = t.id
       LEFT JOIN boss.okr_work_links l ON l.org_id = t.org_id AND l.work_task_id = t.id
       LEFT JOIN boss.okr_tasks ot ON ot.org_id = l.org_id AND ot.id = l.task_id AND ot.status <> 'cancelled'
       LEFT JOIN boss.okr_projects op ON op.org_id = ot.org_id AND op.id = ot.project_id AND op.status <> 'cancelled'
       LEFT JOIN boss.okr_key_results okr ON okr.org_id = op.org_id AND okr.id = op.kr_id
       LEFT JOIN boss.okr_objectives o ON o.org_id = okr.org_id AND o.id = okr.objective_id
      WHERE t.member_id = ANY($1::uuid[])
        AND t.local_date BETWEEN $2::date AND $3::date
        AND (NOT t.private OR t.member_id = $4)`,
    [memberIds, range.from, range.to, actor.memberId, isOrgReach, managedDeptIds],
  )).rows;

  // 日报日志沉淀统计
  const digestRows = (await client.query<{ member_id: string; total_days: number; confirmed_days: number }>(
    `SELECT member_id, count(*)::int AS total_days,
            count(*) FILTER (WHERE status = 'confirmed')::int AS confirmed_days
       FROM boss.daily_digests
      WHERE member_id = ANY($1::uuid[]) AND local_date BETWEEN $2::date AND $3::date
      GROUP BY member_id`,
    [memberIds, range.from, range.to],
  )).rows;

  // 活跃用量天数与区间总 Token（来自 usage_daily）
  const usageRows = (await client.query<{ member_id: string; active_days: number; total_tokens: string }>(
    `SELECT member_id, count(DISTINCT local_date)::int AS active_days,
            coalesce(sum(input + output + cache_read + cache_write), 0)::text AS total_tokens
       FROM boss.usage_daily
      WHERE member_id = ANY($1::uuid[]) AND local_date BETWEEN $2::date AND $3::date
      GROUP BY member_id`,
    [memberIds, range.from, range.to],
  )).rows;

  const taskWork = new Map<string, WorkAcc>();
  const krWork = new Map<string, WorkAcc>();
  const objWork = new Map<string, WorkAcc>();
  const memberWork = new Map<string, {
    linkedDailyTasks: number; totalDailyTasks: number;
    alignedTokens: number; totalTaskTokens: number; alignedCost: number;
  }>();
  for (const id of memberIds) {
    memberWork.set(id, { linkedDailyTasks: 0, totalDailyTasks: 0, alignedTokens: 0, totalTaskTokens: 0, alignedCost: 0 });
  }

  const alignedTotal = emptyAcc();
  const unlinkedTotal = emptyAcc();
  const otherPeriodTotal = emptyAcc();

  for (const row of dailyRows) {
    const tokens = Number(row.tokens);
    const cost = safeCostNumber(row.cost_minor);
    const item = { tokens, cost, score: row.score, grade: row.grade, status: row.status, type: row.type };
    const mStat = memberWork.get(row.member_id)!;
    mStat.totalDailyTasks += 1;
    mStat.totalTaskTokens += tokens;

    const linkedTask = row.okr_task_id ? taskById.get(row.okr_task_id) : undefined;
    if (linkedTask) {
      addWork(alignedTotal, item);
      mStat.linkedDailyTasks += 1;
      mStat.alignedTokens += tokens;
      mStat.alignedCost = safeCostNumber(mStat.alignedCost + cost);

      const tAcc = taskWork.get(linkedTask.id) ?? emptyAcc();
      addWork(tAcc, item);
      taskWork.set(linkedTask.id, tAcc);

      // 沿 KR -> O -> alignedKrId 向上汇总，使用 visited 集合确保每条日常任务在同层绝不重复计数
      const proj = projectById.get(linkedTask.projectId);
      let kr: KrRow | undefined = proj ? krById.get(proj.krId) : undefined;
      const visitedKrs = new Set<string>();
      const visitedObjs = new Set<string>();
      while (kr && !visitedKrs.has(kr.id)) {
        visitedKrs.add(kr.id);
        const kAcc = krWork.get(kr.id) ?? emptyAcc();
        addWork(kAcc, item);
        krWork.set(kr.id, kAcc);

        if (!visitedObjs.has(kr.objectiveId)) {
          visitedObjs.add(kr.objectiveId);
          const oAcc = objWork.get(kr.objectiveId) ?? emptyAcc();
          addWork(oAcc, item);
          objWork.set(kr.objectiveId, oAcc);
        }
        const parentKrId = objById.get(kr.objectiveId)?.alignedKrId ?? null;
        kr = parentKrId ? krById.get(parentKrId) : undefined;
      }
    } else if (row.okr_task_id && row.okr_period && row.okr_period !== period) {
      // 已关联到其他季度且查看者有权限看到的跨季度项目，单独汇总，不误归为无目标未关联
      addWork(otherPeriodTotal, item);
    } else {
      addWork(unlinkedTotal, item);
    }
  }

  // 构建目标与 KR 详情
  const isOverdue = (endDate: string, status: string) => endDate < today && !['done', 'completed', 'cancelled'].includes(status);
  const visibleFullObjectives = graph.objectives.filter(o => o.period === period && seesObjective(actor, o) && o.status !== 'archived');

  const buildObjectiveItem = (o: ObjectiveRow): DashboardOkrObjectiveItem => {
    const krs = krsByObjId.get(o.id) ?? [];
    const krItems: DashboardOkrKrItem[] = krs.map(k => {
      const kProjects = projectsByKrId.get(k.id) ?? [];
      const kTasks = kProjects.flatMap(p => tasksByProjectId.get(p.id) ?? []);
      const pProgressList = kProjects.map(p => taskProgress(tasksByProjectId.get(p.id) ?? [])).filter((v): v is number => v !== null);
      const attentionProjects = kProjects.filter(p => p.health !== 'normal' || isOverdue(p.endDate, p.status)).length;
      const attentionTasks = kTasks.filter(t => t.status === 'blocked' || isOverdue(t.endDate, t.status)).length;
      return {
        id: k.id,
        objectiveId: k.objectiveId,
        title: k.title,
        ownerId: k.ownerId,
        ownerName: memberNameById.get(k.ownerId) ?? '成员',
        mode: k.mode,
        unit: k.unit,
        baseline: k.baseline,
        target: k.target,
        current: k.current,
        progress: metricProgress(k.mode, k.baseline, k.target, k.current),
        health: k.health,
        updatedDate: k.updatedDate,
        projectCount: kProjects.length,
        executionProgress: average(pProgressList),
        activeTaskCount: kTasks.length,
        doneTaskCount: kTasks.filter(t => t.status === 'done').length,
        attentionCount: (k.health !== 'normal' ? 1 : 0) + attentionProjects + attentionTasks,
        work: toMetrics(krWork.get(k.id)),
      };
    });

    const parentKr = o.alignedKrId ? krById.get(o.alignedKrId) : undefined;
    const parentObj = parentKr ? objById.get(parentKr.objectiveId) : undefined;
    const alignedChildCount = visibleFullObjectives.filter(child => krs.some(k => k.id === child.alignedKrId)).length;
    const oProjects = krs.flatMap(k => projectsByKrId.get(k.id) ?? []);
    const execValues = oProjects.map(p => taskProgress(tasksByProjectId.get(p.id) ?? [])).filter((v): v is number => v !== null);
    const attentionCount = (o.health !== 'normal' ? 1 : 0) + krItems.reduce((sum, kr) => sum + kr.attentionCount, 0);

    return {
      id: o.id,
      title: o.title,
      level: o.level,
      departmentId: o.departmentId,
      departmentName: o.departmentId ? deptNameById.get(o.departmentId) ?? null : null,
      ownerId: o.ownerId,
      ownerName: memberNameById.get(o.ownerId) ?? '成员',
      status: o.status,
      health: o.health,
      progress: average(krItems.map(k => k.progress)),
      alignedParent: parentKr && parentObj
        ? { objectiveId: parentObj.id, objectiveTitle: parentObj.title, krId: parentKr.id, krTitle: parentKr.title }
        : null,
      alignedChildCount,
      projectCount: oProjects.length,
      executionProgress: average(execValues),
      attentionCount,
      work: toMetrics(objWork.get(o.id)),
      keyResults: krItems,
    };
  };

  // 解析当前视角：单人 -> personal；全组织 -> company；授权部门 -> team
  let scope: DashboardOkrScope;
  let scopeLabel: string;
  let targetMember: DashboardOkrSummary['targetMember'] = null;
  let primaryRows: ObjectiveRow[];
  let supportingRows: ObjectiveRow[];
  let scopedKeyTasksRaw = activeTasks;

  if (scoped.members.length === 1) {
    const target = scoped.members[0]!;
    scope = 'personal';
    targetMember = { id: target.id, name: target.name, kind: target.kind };
    scopeLabel = target.kind === 'agent'
      ? `Agent 执行视角 · ${target.name}`
      : target.id === actor.memberId
        ? '个人 OKR 视角 · 我的目标'
        : `个人 OKR 视角 · ${target.name}`;
    primaryRows = target.kind === 'agent'
      ? []
      : visibleFullObjectives.filter(o => o.level === 'personal' && o.ownerId === target.id);
    const involvedObjectiveIds = new Set<string>();
    for (const o of visibleFullObjectives) {
      if (o.level === 'personal') continue;
      if (o.ownerId === target.id) involvedObjectiveIds.add(o.id);
      const oKrs = krsByObjId.get(o.id) ?? [];
      if (oKrs.some(k => k.ownerId === target.id)) involvedObjectiveIds.add(o.id);
      const oProjs = oKrs.flatMap(k => projectsByKrId.get(k.id) ?? []);
      if (oProjs.some(p => p.ownerId === target.id || p.memberIds.includes(target.id))) involvedObjectiveIds.add(o.id);
      if (oProjs.some(p => (tasksByProjectId.get(p.id) ?? []).some(t => t.assigneeId === target.id))) involvedObjectiveIds.add(o.id);
    }
    supportingRows = visibleFullObjectives.filter(o => involvedObjectiveIds.has(o.id));
    scopedKeyTasksRaw = activeTasks.filter(t => t.assigneeId === target.id);
  } else if (reach.kind === 'org') {
    scope = 'company';
    scopeLabel = '公司整体 OKR 视角';
    primaryRows = visibleFullObjectives.filter(o => o.level === 'company');
    supportingRows = visibleFullObjectives.filter(o => o.level === 'team');
  } else {
    scope = 'team';
    scopeLabel = '团队 OKR 视角';
    const managed = reach.kind === 'departments' ? reach.ids : [];
    primaryRows = visibleFullObjectives.filter(o => o.level === 'team' && o.departmentId !== null && managed.includes(o.departmentId));
    supportingRows = visibleFullObjectives.filter(o => o.level === 'personal' && o.ownerId === actor.memberId);
    const memberSet = new Set(memberIds);
    scopedKeyTasksRaw = activeTasks.filter(t => memberSet.has(t.assigneeId) || primaryRows.some(o => graph.keyResults.some(k => k.objectiveId === o.id && activeProjects.some(p => p.krId === k.id && p.id === t.projectId))));
  }

  const objectives = primaryRows.map(buildObjectiveItem);
  const supportingObjectives = supportingRows.map(buildObjectiveItem);

  const keyTasks: DashboardOkrKeyTaskItem[] = scopedKeyTasksRaw
    .map(t => {
      const p = projectById.get(t.projectId)!;
      const kr = krById.get(p.krId);
      const obj = kr ? objById.get(kr.objectiveId) : undefined;
      const late = isOverdue(t.endDate, t.status);
      return {
        id: t.id,
        projectId: p.id,
        projectTitle: p.title,
        objectiveId: obj?.id ?? '',
        objectiveTitle: obj?.title ?? '',
        krTitle: kr?.title ?? '',
        title: t.title,
        assigneeId: t.assigneeId,
        assigneeName: memberNameById.get(t.assigneeId) ?? '成员',
        kind: t.kind,
        startDate: t.startDate,
        endDate: t.endDate,
        progress: t.progress,
        status: t.status,
        overdue: late,
        overdueDays: late ? dayDiff(t.endDate, today) : 0,
        work: toMetrics(taskWork.get(t.id)),
      };
    })
    .sort((a, b) => {
      const rank = (x: DashboardOkrKeyTaskItem) => (x.status === 'blocked' ? 0 : x.overdue ? 1 : x.status === 'doing' ? 2 : x.status === 'todo' ? 3 : 4);
      return rank(a) - rank(b) || b.overdueDays - a.overdueDays || b.work.tokens - a.work.tokens || a.endDate.localeCompare(b.endDate);
    });

  // 主视角 KPI 汇总（全量可见对象，不受前端收起或列表截断影响）
  const kpiProgress = average(objectives.map(o => o.progress).filter((v): v is number => v !== null));
  const progressGap = kpiProgress === null ? null : Math.round(kpiProgress - elapsedPct);
  const primaryKrIds = new Set(objectives.flatMap(o => o.keyResults.map(k => k.id)));
  const primaryProjectIds = new Set(
    scope === 'personal'
      ? [...new Set(scopedKeyTasksRaw.map(t => t.projectId))]
      : activeProjects.filter(p => primaryKrIds.has(p.krId)).map(p => p.id),
  );
  const scopeTasksForKpi = scope === 'personal' ? keyTasks : keyTasks.filter(t => primaryProjectIds.has(t.projectId) || scope === 'company');
  const attentionProjects = activeProjects.filter(p => (scope === 'company' || primaryProjectIds.has(p.id)) && (p.health !== 'normal' || isOverdue(p.endDate, p.status))).length;
  const attentionTasks = scopeTasksForKpi.filter(t => t.status === 'blocked' || t.overdue).length;
  const attentionObjectives = objectives.filter(o => o.health !== 'normal').length;
  const attentionKrs = objectives.flatMap(o => o.keyResults).filter(k => k.health !== 'normal').length;

  const digestByMember = new Map(digestRows.map(r => [r.member_id, r]));
  const usageByMember = new Map(usageRows.map(r => [r.member_id, { activeDays: r.active_days, totalTokens: Number(r.total_tokens) }]));
  const activeMemberDays = usageRows.reduce((sum, r) => sum + r.active_days, 0);
  const digestMemberDays = digestRows.reduce((sum, r) => sum + r.total_days, 0);
  const confirmedDigestMemberDays = digestRows.reduce((sum, r) => sum + r.confirmed_days, 0);
  const totalUsageTokens = usageRows.reduce((sum, r) => sum + Number(r.total_tokens), 0);

  // 按成员拆解（尊重 OKR 可见范围：个人 OKR 达成度只对有权查看该个人目标的查看者返回）
  const members: DashboardOkrMemberItem[] = scoped.members.map(m => {
    const personalObjs = visibleFullObjectives.filter(o => o.level === 'personal' && o.ownerId === m.id);
    const personalProgress = average(
      personalObjs
        .map(o => average(graph.keyResults.filter(k => k.objectiveId === o.id).map(k => metricProgress(k.mode, k.baseline, k.target, k.current))))
        .filter((v): v is number => v !== null),
    );
    const assigned = activeTasks.filter(t => t.assigneeId === m.id);
    const w = memberWork.get(m.id)!;
    const d = digestByMember.get(m.id);
    const u = usageByMember.get(m.id);
    return {
      memberId: m.id,
      personalObjectiveCount: personalObjs.length,
      personalProgress,
      assignedTasks: assigned.length,
      doneTasks: assigned.filter(t => t.status === 'done').length,
      attentionTasks: assigned.filter(t => t.status === 'blocked' || isOverdue(t.endDate, t.status)).length,
      linkedDailyTasks: w.linkedDailyTasks,
      totalDailyTasks: w.totalDailyTasks,
      alignedTokens: w.alignedTokens,
      totalTaskTokens: w.totalTaskTokens,
      alignedCost: w.alignedCost,
      confirmedDigestDays: d?.confirmed_days ?? 0,
      activeUsageDays: u?.activeDays ?? 0,
    };
  });

  const kpis: DashboardOkrSummary['kpis'] = {
    objectiveCount: objectives.length,
    krCount: objectives.reduce((sum, o) => sum + o.keyResults.length, 0),
    avgProgress: kpiProgress,
    progressGap,
    projectCount: scope === 'company' ? activeProjects.length : primaryProjectIds.size,
    activeKeyTasks: scopeTasksForKpi.length,
    doneKeyTasks: scopeTasksForKpi.filter(t => t.status === 'done').length,
    attentionCount: attentionObjectives + attentionKrs + attentionProjects + attentionTasks,
    totalDailyTasks: dailyRows.length,
    alignedDailyTasks: alignedTotal.linkedTasks,
    unlinkedDailyTasks: unlinkedTotal.linkedTasks,
    otherPeriodAlignedTasks: otherPeriodTotal.linkedTasks,
    otherPeriodAlignedTokens: otherPeriodTotal.tokens,
    otherPeriodAlignedCost: otherPeriodTotal.cost,
    totalTaskTokens: dailyRows.reduce((sum, r) => sum + Number(r.tokens), 0),
    alignedTokens: alignedTotal.tokens,
    unlinkedTokens: unlinkedTotal.tokens,
    alignedCost: alignedTotal.cost,
    unlinkedCost: unlinkedTotal.cost,
    totalUsageTokens,
    alignedAvgScore: alignedTotal.scoredTasks ? alignedTotal.scoreSum / alignedTotal.scoredTasks : null,
    unlinkedAvgScore: unlinkedTotal.scoredTasks ? unlinkedTotal.scoreSum / unlinkedTotal.scoredTasks : null,
    alignedAShare: alignedTotal.scoredTasks ? (alignedTotal.aCount / alignedTotal.scoredTasks) * 100 : null,
    activeMemberDays,
    digestMemberDays,
    confirmedDigestMemberDays,
  };

  const guidance = buildGuidance({
    scope,
    targetMember,
    period,
    days: effectiveDays,
    month: mRange?.month,
    elapsedPct,
    kpis,
    objectives,
    supportingObjectives,
    keyTasks,
    actorId: actor.memberId,
  });

  return {
    scope,
    scopeLabel,
    targetMember,
    period,
    currentPeriod,
    today,
    periodRange: { start: pDates.start, end: pDates.end, elapsedPct },
    range: { from: range.from, to: range.to, days: effectiveDays, ...(mRange ? { month: mRange.month } : {}) },
    kpis,
    objectives,
    supportingObjectives,
    keyTasks: keyTasks.slice(0, 12),
    members,
    guidance,
  };
}

function buildGuidance(input: {
  scope: DashboardOkrScope;
  targetMember: DashboardOkrSummary['targetMember'];
  period: string;
  days: number;
  month?: string | undefined;
  elapsedPct: number;
  kpis: DashboardOkrSummary['kpis'];
  objectives: readonly DashboardOkrObjectiveItem[];
  supportingObjectives: readonly DashboardOkrObjectiveItem[];
  keyTasks: readonly DashboardOkrKeyTaskItem[];
  actorId: string;
}): DashboardOkrGuidance[] {
  const { scope, targetMember, period, days, month, elapsedPct, kpis, objectives, supportingObjectives, keyTasks, actorId } = input;
  const rangeText = month ? `${month.slice(0, 4)} 年 ${Number(month.slice(5, 7))} 月` : `近 ${days} 天`;
  const q = `?period=${encodeURIComponent(period)}`;
  const items: DashboardOkrGuidance[] = [];
  const allVisibleObjectives = objectives.length ? objectives : supportingObjectives;

  // 1. 空目标引导（Agent 成员不单独设立个人 OKR，跳过个人建目标提示）
  if (objectives.length === 0 && targetMember?.kind !== 'agent') {
    if (scope === 'personal') {
      items.push({
        id: 'empty-personal-okr',
        severity: 'medium',
        tag: '建立目标',
        title: keyTasks.length ? `${targetMember?.name ?? '当前成员'}暂未设立个人 OKR（当前承接 ${keyTasks.length} 项关键任务）` : `${targetMember?.name ?? '当前成员'}在 ${period} 尚未设立个人 OKR`,
        detail: '建议在「OKR 管理」创建本季度个人目标并对齐上级 KR，让每日 Token 消耗与任务产出形成可追踪的目标闭环。',
        actionLabel: '前往设定个人 OKR',
        actionTo: `/okr${q}`,
      });
    } else {
      items.push({
        id: 'empty-org-okr',
        severity: 'medium',
        tag: '建立目标',
        title: `${period} 尚未设立${scope === 'company' ? '公司' : '团队'} OKR`,
        detail: '先设定季度目标与可量化 KR，再拆解关键项目与任务，即可在数据看板实时追踪 Token 投入与目标达成效率。',
        actionLabel: '前往创建 OKR',
        actionTo: `/okr${q}`,
      });
    }
  }

  // 1b. 公司视角下提示尚未对齐公司 KR 的团队目标
  if (scope === 'company' && objectives.length > 0) {
    const unalignedTeam = supportingObjectives.find(o => o.level === 'team' && o.alignedParent === null);
    if (unalignedTeam) {
      items.push({
        id: `unaligned-team-${unalignedTeam.id}`,
        severity: 'medium',
        tag: '目标对齐',
        title: `团队目标「${unalignedTeam.title}」尚未对齐任何公司 KR`,
        detail: `${unalignedTeam.departmentName ?? '该团队'}的季度目标目前未挂接上级公司关键结果，其 Token 投入不会自动汇总到公司目标，建议在目标详情中补齐对齐关系。`,
        actionLabel: '补齐对齐关系',
        actionTo: `/okr/objectives/${unalignedTeam.id}${q}`,
      });
    }
  }

  // 2. 高投入低达成预警（投入产出失衡）
  const allKrs = allVisibleObjectives.flatMap(o => o.keyResults);
  const highSpendLagging = allKrs
    .filter(kr => kr.work.tokens > 0 && kpis.alignedTokens > 0 && kr.work.tokens / kpis.alignedTokens >= 0.2 && (elapsedPct - kr.progress >= 15 || kr.health !== 'normal'))
    .sort((a, b) => b.work.tokens - a.work.tokens)[0];
  if (highSpendLagging) {
    const share = Math.round((highSpendLagging.work.tokens / kpis.alignedTokens) * 100);
    items.push({
      id: `lagging-spend-${highSpendLagging.id}`,
      severity: 'high',
      tag: '投入产出预警',
      title: `「${highSpendLagging.title}」消耗 ${share}% 对齐 Token，但达成度仅 ${Math.round(highSpendLagging.progress)}%`,
      detail: `${rangeText}已投入 ${formatTokensCompact(highSpendLagging.work.tokens)}（${highSpendLagging.work.linkedTasks} 项日常任务），当前季度时间已过 ${elapsedPct}%，建议立即复盘执行路径或核查是否存在低效返工。`,
      actionLabel: '查看目标详情',
      actionTo: `/okr/objectives/${highSpendLagging.objectiveId}${q}`,
    });
  }

  // 3. 逾期或受阻的关键任务
  const urgentTask = keyTasks.find(t => t.status === 'blocked' || t.overdue);
  if (urgentTask) {
    const blockedCount = keyTasks.filter(t => t.status === 'blocked').length;
    const overdueCount = keyTasks.filter(t => t.overdue).length;
    const reason = urgentTask.status === 'blocked' && urgentTask.overdue
      ? `已受阻且逾期 ${urgentTask.overdueDays} 天`
      : urgentTask.status === 'blocked'
        ? '当前处于受阻状态'
        : `已逾期 ${urgentTask.overdueDays} 天`;
    items.push({
      id: `urgent-task-${urgentTask.id}`,
      severity: 'high',
      tag: '卡点排雷',
      title: `关键任务「${urgentTask.title}」${reason}`,
      detail: `执行人 ${urgentTask.assigneeName}，当前进度 ${urgentTask.progress}%。当前范围内共有 ${blockedCount} 项受阻、${overdueCount} 项逾期关键任务，建议优先疏通阻塞依赖。`,
      actionLabel: '处理关键任务',
      actionTo: `/key-tasks/${urgentTask.id}${q}`,
    });
  }

  // 4. 执行与结果背离（项目在跑但 KR 没动）
  const divergedKr = allKrs
    .filter(kr => kr.executionProgress !== null && kr.executionProgress - kr.progress >= 25)
    .sort((a, b) => (b.executionProgress! - b.progress) - (a.executionProgress! - a.progress))[0];
  if (divergedKr && divergedKr.id !== highSpendLagging?.id) {
    items.push({
      id: `exec-kr-gap-${divergedKr.id}`,
      severity: 'medium',
      tag: '结果校准',
      title: `「${divergedKr.title}」执行进度 ${Math.round(divergedKr.executionProgress!)}%，但 KR 达成仅 ${Math.round(divergedKr.progress)}%`,
      detail: `负责人 ${divergedKr.ownerName}${divergedKr.updatedDate ? `，上次更新 ${divergedKr.updatedDate}` : '，尚未更新结果'}。请确认是否漏打卡更新，或审视已完成工作是否真正拉动了业务指标。`,
      actionLabel: '去更新 KR',
      actionTo: `/okr/objectives/${divergedKr.objectiveId}${q}`,
    });
  }

  // 5. 零投入滞后目标（目标被冷落）
  const neglectedKr = allKrs
    .filter(kr => kr.work.linkedTasks === 0 && kr.progress < Math.max(elapsedPct - 10, 50))
    .sort((a, b) => a.progress - b.progress)[0];
  if (neglectedKr) {
    items.push({
      id: `neglected-kr-${neglectedKr.id}`,
      severity: 'medium',
      tag: '资源盲区',
      title: `「${neglectedKr.title}」${rangeText}零关联投入，达成度 ${Math.round(neglectedKr.progress)}%`,
      detail: `该关键结果在${rangeText}没有关联任何日常工作或 Token 投入，且落后季度进度，建议尽快拆解关键任务并明确排期。`,
      actionLabel: '安排项目与任务',
      actionTo: `/okr/objectives/${neglectedKr.objectiveId}${q}`,
    });
  }

  // 6. 目标漂移 / 未关联 OKR 的日常工作占比过高
  if (kpis.totalDailyTasks > 0 && kpis.unlinkedDailyTasks > 0) {
    const unlinkedTaskPct = Math.round((kpis.unlinkedDailyTasks / kpis.totalDailyTasks) * 100);
    const unlinkedTokenPct = kpis.totalTaskTokens > 0 ? Math.round((kpis.unlinkedTokens / kpis.totalTaskTokens) * 100) : 0;
    if (unlinkedTaskPct >= 40 || unlinkedTokenPct >= 40) {
      const linkTarget = keyTasks.length > 0 ? `/key-tasks${q}` : `/okr${q}`;
      items.push({
        id: 'unlinked-drift',
        severity: 'medium',
        tag: '目标聚焦',
        title: `${rangeText} ${unlinkedTaskPct}% 日常任务（${formatTokensCompact(kpis.unlinkedTokens)} Token）未关联 OKR`,
        detail: `共有 ${kpis.unlinkedDailyTasks} / ${kpis.totalDailyTasks} 项可见任务未绑定关键任务${kpis.alignedAvgScore !== null && kpis.unlinkedAvgScore !== null ? `；已对齐任务均分 ${formatPoints10(kpis.alignedAvgScore)} 分 vs 未对齐 ${formatPoints10(kpis.unlinkedAvgScore)} 分` : ''}。建议在「关键任务」详情中关联对应日常工作，识别并压缩计划外空转。`,
        actionLabel: keyTasks.length > 0 ? '前往关键任务关联' : '先创建目标与任务',
        actionTo: linkTarget,
      });
    }
  }

  // 7. 日报日志沉淀提醒
  if (kpis.activeMemberDays > 0) {
    const confirmPct = Math.round((kpis.confirmedDigestMemberDays / kpis.activeMemberDays) * 100);
    if (confirmPct < 60) {
      const digestLink = targetMember && targetMember.id !== actorId ? `/digest?member=${encodeURIComponent(targetMember.id)}` : '/digest';
      items.push({
        id: 'digest-confirmation',
        severity: 'medium',
        tag: '日志沉淀',
        title: `${rangeText}日报确认率 ${confirmPct}%（${kpis.confirmedDigestMemberDays} / ${kpis.activeMemberDays} 活跃人天）`,
        detail: `共有 ${kpis.activeMemberDays} 个有 Token 消耗的活跃人天，已生成日报 ${kpis.digestMemberDays} 人天、已确认 ${kpis.confirmedDigestMemberDays} 人天。及时确认日报并关联关键任务可让 OKR 投入核算更准确。`,
        actionLabel: '查看员工日报',
        actionTo: digestLink,
      });
    }
  }

  // 8. 正向健康反馈
  if (objectives.length > 0 && kpis.avgProgress !== null && kpis.progressGap !== null && kpis.progressGap >= 0 && !items.some(i => i.severity === 'high')) {
    const focusPct = kpis.totalTaskTokens > 0 ? Math.round((kpis.alignedTokens / kpis.totalTaskTokens) * 100) : null;
    items.push({
      id: 'healthy-pace',
      severity: 'positive',
      tag: '推进健康',
      title: `OKR 平均达成 ${Math.round(kpis.avgProgress)}%，领先季度时间进度 +${kpis.progressGap}pp`,
      detail: `${focusPct !== null ? `Token 目标聚焦度 ${focusPct}%，` : ''}当前范围内无受阻或逾期的高危卡点，建议继续巩固高价值任务产出节奏。`,
      actionLabel: '查看 OKR 全貌',
      actionTo: `/okr${q}`,
    });
  }

  const order = { high: 0, medium: 1, positive: 2 } as const;
  return items.sort((a, b) => order[a.severity] - order[b.severity]).slice(0, 6);
}
