import type { PoolClient } from 'pg';
import type { Actor } from '../../authz/src/index.js';
import { reachFor } from '../../authz/src/index.js';
import type { OkrSnapshot, OkrUpdate, OkrWorkLink } from '../../contracts/src/okr.js';
import { average, metricProgress, quarter, taskProgress, type Graph, type ObjectiveRow, type KrRow, type ProjectRow, type TaskRow, type OkrPorts } from './model.js';
import { assignable, departmentManager, editsProject, managesKr, managesObjective, managesProject, openObjective, organizationManager, seesObjective, updatesTask } from './policy.js';
const O = `id,title,level,department_id AS "departmentId",owner_id AS "ownerId",period,aligned_kr_id AS "alignedKrId",status,health,version`;
const K = `id,objective_id AS "objectiveId",title,owner_id AS "ownerId",mode,unit,baseline::float8 AS baseline,target::float8 AS target,current::float8 AS current,health,updated_date::text AS "updatedDate",version`;
const P = `p.id,p.title,p.kr_id AS "krId",p.department_id AS "departmentId",p.owner_id AS "ownerId",p.start_date::text AS "startDate",p.end_date::text AS "endDate",p.description,p.status,p.health,p.version,
  ARRAY(SELECT pm.member_id FROM boss.okr_project_members pm WHERE pm.org_id=p.org_id AND pm.project_id=p.id ORDER BY pm.member_id) AS "memberIds"`;
const T = `t.id,t.project_id AS "projectId",t.title,t.assignee_id AS "assigneeId",t.kind,t.start_date::text AS "startDate",t.end_date::text AS "endDate",t.deliverable,t.progress,t.status,t.note,t.version,
  ARRAY(SELECT d.predecessor_id FROM boss.okr_task_dependencies d WHERE d.org_id=t.org_id AND d.task_id=t.id ORDER BY d.predecessor_id) AS "dependencyIds"`;
/** 写入时读取本组织关系以验证跨对象约束；用户查询先在 SQL 中选择授权项目和目标。 */
export async function loadGraph(client: PoolClient, ports: OkrPorts, actor?: Actor, period?: string): Promise<Graph> {
    const directory = await ports.directory(client);
    if (!actor) {
        return { ...directory, objectives: (await client.query<ObjectiveRow>(`SELECT ${O} FROM boss.okr_objectives ORDER BY created_at,id`)).rows, keyResults: (await client.query<KrRow>(`SELECT ${K} FROM boss.okr_key_results ORDER BY created_at,id`)).rows, projects: (await client.query<ProjectRow>(`SELECT ${P} FROM boss.okr_projects p ORDER BY p.created_at,p.id`)).rows, tasks: (await client.query<TaskRow>(`SELECT ${T} FROM boss.okr_tasks t ORDER BY t.created_at,t.id`)).rows };
    }
    const reach = reachFor(actor, 'boss.team.view'), all = reach.kind === 'org', departments = reach.kind === 'departments' ? reach.ids : [];
    const params = [actor.memberId, all, departments, period];
    const projects = (await client.query<ProjectRow>(`SELECT ${P} FROM boss.okr_projects p JOIN boss.okr_key_results pk ON pk.org_id=p.org_id AND pk.id=p.kr_id JOIN boss.okr_objectives po ON po.org_id=pk.org_id AND po.id=pk.objective_id
    WHERE po.period=$4 AND ($2 OR p.department_id=ANY($3::uuid[]) OR p.owner_id=$1 OR EXISTS (
      SELECT 1 FROM boss.okr_project_members pm JOIN boss.members m ON m.org_id=pm.org_id AND m.id=pm.member_id
      WHERE pm.org_id=p.org_id AND pm.project_id=p.id AND m.status='active' AND (m.id=$1 OR (m.kind='agent' AND m.owner_member_id=$1)))) ORDER BY p.created_at,p.id`, params)).rows;
    const fullObjectives = (await client.query<ObjectiveRow>(`SELECT ${O} FROM boss.okr_objectives WHERE period=$4 AND ($2 OR owner_id=$1 OR (level='team' AND department_id=ANY($3::uuid[]))) ORDER BY created_at,id`, params)).rows;
    const keyResults = (await client.query<KrRow>(`SELECT ${K} FROM boss.okr_key_results WHERE objective_id=ANY($1::uuid[]) OR id=ANY($2::uuid[]) OR (owner_id=$3 AND objective_id IN(SELECT id FROM boss.okr_objectives WHERE period=$4)) ORDER BY created_at,id`, [fullObjectives.map(o => o.id), projects.map(p => p.krId), actor.memberId, period])).rows;
    const objectives = (await client.query<ObjectiveRow>(`SELECT ${O} FROM boss.okr_objectives WHERE id=ANY($1::uuid[]) ORDER BY created_at,id`, [[...new Set([...fullObjectives.map(o => o.id), ...keyResults.map(k => k.objectiveId)])]])).rows;
    // 对齐只允许公司→部门→个人，最多补两级必要路径；对象自身权限不随路径扩展。
    for (let depth = 0; depth < 2; depth++) {
        const missing = [...new Set(objectives.map(o => o.alignedKrId).filter((id): id is string => id !== null && !keyResults.some(k => k.id === id)))];
        if (!missing.length)
            break;
        const parents = (await client.query<KrRow>(`SELECT ${K} FROM boss.okr_key_results WHERE id=ANY($1::uuid[])`, [missing])).rows;
        keyResults.push(...parents);
        const parentIds = parents.map(k => k.objectiveId).filter(id => !objectives.some(o => o.id === id));
        if (parentIds.length)
            objectives.push(...(await client.query<ObjectiveRow>(`SELECT ${O} FROM boss.okr_objectives WHERE id=ANY($1::uuid[])`, [parentIds])).rows);
    }
    const tasks = (await client.query<TaskRow>(`SELECT ${T} FROM boss.okr_tasks t WHERE project_id=ANY($1::uuid[]) ORDER BY t.created_at,t.id`, [projects.map(p => p.id)])).rows;
    return { ...directory, objectives, keyResults, projects, tasks };
}
export async function snapshot(client: PoolClient, actor: Actor, ports: OkrPorts, now: Date, selected?: string): Promise<OkrSnapshot> {
    const timezone = (await client.query<{
        timezone: string;
    }>('SELECT timezone FROM boss.orgs WHERE id=$1', [actor.orgId])).rows[0]!.timezone;
    const today = new Intl.DateTimeFormat('sv-SE', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now), period = selected ?? quarter(today);
    const g = await loadGraph(client, ports, actor, period), reach = reachFor(actor, 'boss.team.view');
    const links = (await client.query<{
        taskId: string;
        workId: string;
    }>('SELECT task_id AS "taskId",work_task_id AS "workId" FROM boss.okr_work_links WHERE task_id=ANY($1::uuid[])', [g.tasks.map(t => t.id)])).rows;
    const rawUpdates = (await client.query<OkrUpdate & {
        workId: string | null;
        action: string;
    }>(`SELECT id,target_type AS "targetType",target_id AS "targetId",project_id AS "projectId",summary,actor_id AS "actorId",occurred_at AS "occurredAt",work_task_id AS "workId",action
    FROM boss.okr_updates WHERE (target_type='objective' AND target_id=ANY($1::uuid[])) OR (target_type='kr' AND target_id=ANY($2::uuid[])) OR (target_type='project' AND target_id=ANY($3::uuid[])) OR (target_type='task' AND target_id=ANY($4::uuid[])) ORDER BY occurred_at DESC,id DESC`, [g.objectives.filter(o => seesObjective(actor, o)).map(o => o.id), g.keyResults.map(k => k.id), g.projects.map(p => p.id), g.tasks.map(t => t.id)])).rows;
    const workIds = [...new Set([...links.map(l => l.workId), ...rawUpdates.map(u => u.workId).filter((id): id is string => id !== null)])];
    const works = await ports.work(client, actor, { ids: workIds }), workMap = new Map(works.map(w => [w.id, w]));
    const workLinks: OkrWorkLink[] = links.flatMap(l => { const work = workMap.get(l.workId); return work ? [{ taskId: l.taskId, work }] : []; });
    const updates: OkrUpdate[] = rawUpdates.filter(u => !u.action.startsWith('work_') || (u.workId !== null && workMap.has(u.workId))).map(u => ({ id: u.id, targetType: u.targetType, targetId: u.targetId, projectId: u.projectId, summary: u.summary, actorId: u.actorId, occurredAt: new Date(u.occurredAt).toISOString() }));
    const referenced = new Set([actor.memberId, ...g.objectives.map(o => o.ownerId), ...g.keyResults.map(k => k.ownerId), ...g.projects.flatMap(p => [p.ownerId, ...p.memberIds]), ...g.tasks.map(t => t.assigneeId), ...updates.map(u => u.actorId)]);
    for (const m of g.members)
        if (referenced.has(m.id) && m.ownerMemberId)
            referenced.add(m.ownerMemberId);
    const members = g.members.filter(m => referenced.has(m.id) || assignable(actor, g, m.id));
    const departmentIds = new Set([...members.map(m => m.departmentId), ...g.objectives.map(o => o.departmentId), ...g.projects.map(p => p.departmentId)]);
    return { context: { actorId: actor.memberId, today, currentPeriod: quarter(today), selectedPeriod: period, timezone, canManageAll: organizationManager(actor), managedDepartmentIds: reach.kind === 'departments' ? reach.ids : [], canCreateCompany: organizationManager(actor), canCreateTeam: reach.kind === 'org' || reach.kind === 'departments', canCreatePersonal: true }, members, departments: g.departments.filter(d => organizationManager(actor) || departmentIds.has(d.id)),
        objectives: g.objectives.map(o => ({ ...o, summaryOnly: !seesObjective(actor, o), progress: seesObjective(actor, o) ? average(g.keyResults.filter(k => k.objectiveId === o.id).map(k => metricProgress(k.mode, k.baseline, k.target, k.current))) : null, canManage: managesObjective(actor, o) && o.status !== 'archived' })),
        keyResults: g.keyResults.map(k => ({ ...k, progress: metricProgress(k.mode, k.baseline, k.target, k.current), canManage: managesKr(actor, g, k), canUpdate: openObjective(g.objectives.find(o => o.id === k.objectiveId)!) && (managesKr(actor, g, k) || k.ownerId === actor.memberId) })),
        projects: g.projects.map(p => ({ ...p, progress: taskProgress(g.tasks.filter(t => t.projectId === p.id)), canManage: editsProject(actor, g, p), canUpdate: managesProject(actor, p) && p.status !== 'cancelled', canTransfer: editsProject(actor, g, p) && departmentManager(actor, p.departmentId) })),
        tasks: g.tasks.map(t => ({ ...t, canManage: editsProject(actor, g, g.projects.find(p => p.id === t.projectId)!) && g.projects.find(p => p.id === t.projectId)!.status !== 'completed', canUpdate: updatesTask(actor, g, t), canLink: updatesTask(actor, g, t) })), workLinks, updates };
}
