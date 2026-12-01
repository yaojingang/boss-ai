import type { PoolClient } from 'pg';
import type { Actor } from '../../authz/src/index.js';
import { reachFor } from '../../authz/src/index.js';
import type { OkrWork } from '../../contracts/src/okr.js';
export interface OkrWorkQuery {
    readonly ids?: readonly string[];
    readonly memberIds?: readonly string[];
    readonly q?: string;
    readonly lock?: boolean;
}
/** 项目成员资格不扩展工作台账权限；私人记录及其证据始终排除。 */
export async function readOkrWork(client: PoolClient, actor: Actor, query: OkrWorkQuery): Promise<OkrWork[]> {
    if (query.ids?.length === 0)
        return [];
    const reach = reachFor(actor, 'boss.team.view');
    return (await client.query<OkrWork>(`SELECT t.id,t.title,t.member_id AS "memberId",t.local_date::text AS "localDate",
    coalesce((SELECT jsonb_agg(jsonb_build_object('id',a.id,'title',a.title,'kind',a.kind,'url',a.url) ORDER BY a.occurred_at DESC,a.id)
      FROM boss.task_artifacts ta JOIN boss.artifacts a ON a.org_id=ta.org_id AND a.id=ta.artifact_id
      WHERE ta.org_id=t.org_id AND ta.task_id=t.id AND (a.member_id=$1 OR NOT EXISTS (
        SELECT 1 FROM boss.task_artifacts hidden JOIN boss.tasks ht ON ht.org_id=hidden.org_id AND ht.id=hidden.task_id
        WHERE hidden.org_id=a.org_id AND hidden.artifact_id=a.id AND ht.private))),'[]'::jsonb) AS artifacts
    FROM boss.tasks t JOIN boss.members m ON m.org_id=t.org_id AND m.id=t.member_id
    WHERE NOT t.private AND (t.member_id=$1 OR $2 OR m.department_id=ANY($3::uuid[]))
      AND ($4::uuid[] IS NULL OR t.id=ANY($4)) AND ($5::uuid[] IS NULL OR t.member_id=ANY($5))
      AND ($6::text IS NULL OR strpos(lower(t.title),lower($6))>0)
    ORDER BY t.local_date DESC,t.id LIMIT CASE WHEN $4::uuid[] IS NULL THEN 200 ELSE cardinality($4) END ${query.lock ? 'FOR SHARE OF t' : ''}`, [actor.memberId, reach.kind === 'org', reach.kind === 'departments' ? reach.ids : [], query.ids ?? null, query.memberIds ?? null, query.q ?? null])).rows;
}
