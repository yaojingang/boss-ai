/** 复核分优先，按评估保存的等级线计算，供分页与聚合共用。 */
export const TASK_GRADE_SQL = `CASE WHEN coalesce(a.reviewed_score,a.score) IS NULL THEN 'pending'
  WHEN coalesce(a.reviewed_score,a.score)>=coalesce((a.grade_bands->>'A')::int,80) THEN 'A'
  WHEN coalesce(a.reviewed_score,a.score)>=coalesce((a.grade_bands->>'B')::int,60) THEN 'B'
  WHEN coalesce(a.reviewed_score,a.score)>=coalesce((a.grade_bands->>'C')::int,40) THEN 'C' ELSE 'D' END`;
