import type { PoolClient } from 'pg';
import type { DashboardTaskStatistics, TaskStatistics } from '../../contracts/src/dashboard-tasks.js';
import type { TaskStatus, TaskType } from '../../contracts/src/tasks.js';
import { safeCostNumber } from '../../contracts/src/pricing.js';
import { TASK_GRADE_SQL } from './task-query.js';

export interface TaskStatisticsFilters {
  readonly status?: TaskStatus | undefined;
  readonly type?: TaskType | undefined;
  readonly project?: string | undefined;
}

/** 全量聚合与绘图样本分离；调用方已验证成员范围并处于组织事务内。工作完成数与工作总分对本人和管理者统一排除私人与「个人与行政」。 */
export async function taskStatistics(
  client: PoolClient,
  memberIds: readonly string[],
  from: string,
  to: string,
  viewerId: string,
  filters?: TaskStatisticsFilters,
): Promise<DashboardTaskStatistics> {
  interface Row {
    all_days: number; all_types: number; all_projects: number; all_members: number; all_grades: number;
    date: string | null; type: string | null; project: string | null; member_id: string | null; grade: 'A' | 'B' | 'C' | 'D' | 'pending' | null;
    count: number; scored: number; score_sum: string; a: number; tokens: string; cost: string; min: number | null; max: number | null; median_tokens: string | null;
    done_count: number; doing_count: number; done_scored: number; done_score_sum: string; done_cost: string; done_a: number;
    private_count: number; excluded_admin_count: number;
  }
  const rows = (await client.query<Row>(`WITH visible AS (
    SELECT t.local_date::text AS date, t.type, t.project, t.member_id, t.status, t.private, t.tokens, t.cost_minor,
           coalesce(a.reviewed_score, a.score) AS score, ${TASK_GRADE_SQL} AS grade,
           (NOT t.private AND coalesce(t.type, '') <> '个人与行政') AS is_work
    FROM boss.tasks t LEFT JOIN boss.value_assessments a ON a.task_id = t.id
    WHERE t.member_id = ANY($1::uuid[]) AND t.local_date BETWEEN $2::date AND $3::date AND (NOT t.private OR t.member_id = $4)
      AND ($5::text IS NULL OR t.status = $5)
      AND ($6::text IS NULL OR t.type = $6)
      AND ($7::text IS NULL OR t.project = $7)
  ) SELECT GROUPING(date) AS all_days, GROUPING(type) AS all_types, GROUPING(project) AS all_projects,
    GROUPING(member_id) AS all_members, GROUPING(grade) AS all_grades,
    date, type, project, member_id, grade,
    count(*)::int AS count,
    count(score)::int AS scored,
    coalesce(sum(score), 0)::text AS score_sum,
    count(*) FILTER (WHERE grade = 'A')::int AS a,
    coalesce(sum(tokens), 0)::text AS tokens,
    coalesce(sum(cost_minor), 0)::text AS cost,
    min(score) AS min,
    max(score) AS max,
    (percentile_disc(0.5) WITHIN GROUP (ORDER BY tokens) FILTER (WHERE score IS NOT NULL))::text AS median_tokens,
    count(*) FILTER (WHERE is_work AND status = 'done')::int AS done_count,
    count(*) FILTER (WHERE is_work AND status = 'doing')::int AS doing_count,
    count(score) FILTER (WHERE is_work AND status = 'done')::int AS done_scored,
    coalesce(sum(score) FILTER (WHERE is_work AND status = 'done'), 0)::text AS done_score_sum,
    coalesce(sum(cost_minor) FILTER (WHERE is_work AND status = 'done'), 0)::text AS done_cost,
    count(*) FILTER (WHERE is_work AND status = 'done' AND grade = 'A')::int AS done_a,
    count(*) FILTER (WHERE private)::int AS private_count,
    count(*) FILTER (WHERE NOT private AND type = '个人与行政')::int AS excluded_admin_count
    FROM visible
    GROUP BY GROUPING SETS((), (date), (type), (project), (member_id), (member_id, date), (member_id, project), (date, type), (grade))`,
  [memberIds, from, to, viewerId, filters?.status ?? null, filters?.type ?? null, filters?.project ?? null])).rows;

  const stats = (row: Row): TaskStatistics => ({
    count: row.count,
    scored: row.scored,
    scoreSum: Number(row.score_sum),
    a: row.a,
    tokens: Number(row.tokens),
    cost: safeCostNumber(row.cost),
    min: row.min,
    max: row.max,
    medianTokens: row.median_tokens === null ? null : Number(row.median_tokens),
    doneCount: row.done_count,
    doingCount: row.doing_count,
    doneScored: row.done_scored,
    doneScoreSum: Number(row.done_score_sum),
    doneCost: safeCostNumber(row.done_cost),
    doneA: row.done_a,
    privateCount: row.private_count,
    excludedAdminCount: row.excluded_admin_count,
  });

  return {
    total: stats(rows.find(row => row.all_days && row.all_types && row.all_projects && row.all_members && row.all_grades)!),
    days: rows.filter(row => !row.all_days && row.all_types && row.all_projects && row.all_members && row.all_grades).map(row => ({ ...stats(row), date: row.date! })),
    types: rows.filter(row => row.all_days && !row.all_types && row.all_projects && row.all_members && row.all_grades).map(row => ({ ...stats(row), type: row.type })),
    projects: rows.filter(row => row.all_days && row.all_types && !row.all_projects && row.all_members && row.all_grades).map(row => ({ ...stats(row), project: row.project! })),
    members: rows.filter(row => row.all_days && row.all_types && row.all_projects && !row.all_members && row.all_grades).map(row => ({ ...stats(row), memberId: row.member_id! })),
    memberDays: rows.filter(row => !row.all_days && row.all_types && row.all_projects && !row.all_members && row.all_grades).map(row => ({ ...stats(row), memberId: row.member_id!, date: row.date! })),
    memberProjects: rows.filter(row => row.all_days && row.all_types && !row.all_projects && !row.all_members && row.all_grades).map(row => ({ ...stats(row), memberId: row.member_id!, project: row.project! })),
    dayTypes: rows.filter(row => !row.all_days && !row.all_types && row.all_projects && row.all_members && row.all_grades).map(row => ({
      date: row.date!, type: row.type, count: row.count, doneCount: row.done_count, doneScoreSum: Number(row.done_score_sum),
    })),
    grades: rows.filter(row => row.all_days && row.all_types && row.all_projects && row.all_members && !row.all_grades).map(row => ({
      grade: row.grade!, count: row.count, tokens: Number(row.tokens),
    })),
  };
}
