import type { PoolClient } from 'pg';
import type { DashboardTaskStatistics, TaskStatistics } from '../../contracts/src/dashboard-tasks.js';
import { safeCostNumber } from '../../contracts/src/pricing.js';
import { TASK_GRADE_SQL } from './task-query.js';

/** 全量聚合与绘图样本分离；调用方已验证成员范围并处于组织事务内。 */
export async function taskStatistics(client: PoolClient, memberIds: readonly string[], from: string, to: string, viewerId: string): Promise<DashboardTaskStatistics> {
  interface Row {
    all_days: number; all_types: number; all_members: number; all_grades: number;
    date: string | null; type: string | null; member_id: string | null; grade: 'A' | 'B' | 'C' | 'D' | 'pending' | null;
    count: number; scored: number; score_sum: string; a: number; tokens: string; cost: string; min: number | null; max: number | null; median_tokens: string | null;
  }
  const rows = (await client.query<Row>(`WITH visible AS (
    SELECT t.local_date::text AS date,t.type,t.member_id,t.tokens,t.cost_minor,coalesce(a.reviewed_score,a.score) AS score,${TASK_GRADE_SQL} AS grade
    FROM boss.tasks t LEFT JOIN boss.value_assessments a ON a.task_id=t.id
    WHERE t.member_id=ANY($1::uuid[]) AND t.local_date BETWEEN $2::date AND $3::date AND (NOT t.private OR t.member_id=$4)
  ) SELECT GROUPING(date) AS all_days,GROUPING(type) AS all_types,GROUPING(member_id) AS all_members,GROUPING(grade) AS all_grades,
    date,type,member_id,grade,count(*)::int AS count,count(score)::int AS scored,coalesce(sum(score),0)::text AS score_sum,
    count(*) FILTER(WHERE grade='A')::int AS a,coalesce(sum(tokens),0)::text AS tokens,coalesce(sum(cost_minor),0)::text AS cost,
    min(score) AS min,max(score) AS max,(percentile_disc(0.5) WITHIN GROUP(ORDER BY tokens) FILTER(WHERE score IS NOT NULL))::text AS median_tokens
    FROM visible GROUP BY GROUPING SETS((),(date),(type),(member_id),(member_id,date),(date,type),(grade))`, [memberIds,from,to,viewerId])).rows;
  const stats = (row: Row): TaskStatistics => ({ count: row.count,scored: row.scored,scoreSum: Number(row.score_sum),a: row.a,tokens: Number(row.tokens),cost: safeCostNumber(row.cost),min: row.min,max: row.max,medianTokens: row.median_tokens===null?null:Number(row.median_tokens) });
  return {
    total: stats(rows.find(row=>row.all_days && row.all_types && row.all_members && row.all_grades)!),
    days: rows.filter(row=>!row.all_days && row.all_types && row.all_members).map(row=>({...stats(row),date:row.date!})),
    types: rows.filter(row=>row.all_days && !row.all_types).map(row=>({...stats(row),type:row.type})),
    members: rows.filter(row=>row.all_days && !row.all_members).map(row=>({...stats(row),memberId:row.member_id!})),
    memberDays: rows.filter(row=>!row.all_days && !row.all_members).map(row=>({...stats(row),memberId:row.member_id!,date:row.date!})),
    dayTypes: rows.filter(row=>!row.all_days && !row.all_types).map(row=>({date:row.date!,type:row.type,count:row.count})),
    grades: rows.filter(row=>!row.all_grades).map(row=>({grade:row.grade!,count:row.count,tokens:Number(row.tokens)})),
  };
}
