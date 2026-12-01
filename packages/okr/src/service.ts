import { createHash, randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import type { Actor } from '../../authz/src/index.js';
import type { OkrChange, OkrSnapshot, OkrWork } from '../../contracts/src/okr.js';
import { okrStateQuerySchema, okrObjectiveCreateSchema, okrObjectiveUpdateSchema, okrKrCreateSchema, okrKrUpdateSchema, okrCheckInSchema, okrProjectCreateSchema, okrProjectUpdateSchema, okrMembersUpdateSchema, okrTaskCreateSchema, okrTaskUpdateSchema, okrWorkLinkSchema, okrVersionSchema } from '../../contracts/src/okr.js';
import { withOrgTransaction, type ConnectionPool } from '../../database/src/transactions.js';
import { fail } from '../../iam/src/errors.js';
import { loadGraph, snapshot } from './query.js';
import { periodDates, type Graph, type ObjectiveRow, type KrRow, type ProjectRow, type TaskRow, type OkrPorts } from './model.js';
import { activeMember, assignable, departmentManager, editsProject, managesKr, managesObjective, managesProject, openObjective, organizationManager, seesObjective, seesProject, updatesTask } from './policy.js';
type Table = 'objectives' | 'key_results' | 'projects' | 'tasks';
const parse = <S extends z.ZodType>(schema: S, input: unknown): z.infer<S> => { const value = schema.safeParse(input); if (!value.success)
    throw fail('VALIDATION', value.error.issues.map(i => ({ path: i.path.join('.'), message: i.message }))); return value.data; };
const invalid = (message: string, path = '') => fail('VALIDATION', [{ path, message }]);
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const assertId = (id: string) => { if (!z.uuid().safeParse(id).success)
    throw fail('NOT_FOUND'); };
const assertVersion = (current: {
    version: number;
}, version: number) => { if (current.version !== version)
    throw fail('OKR_CHANGED'); };
const requireOpen = (o: ObjectiveRow) => { if (!openObjective(o))
    throw invalid('目标已结束或归档，计划结构已冻结'); };
const objectiveOf = (g: Graph, p: ProjectRow) => g.objectives.find(o => o.id === g.keyResults.find(k => k.id === p.krId)!.objectiveId)!;
const mergeDefined = <T extends object>(base: T, patch: object): T => Object.assign({}, base, Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined)));
function visibleIds(actor: Actor, g: Graph) {
    const projects = new Set(g.projects.filter(p => seesProject(actor, g, p)).map(p => p.id));
    const objectives = new Set(g.objectives.filter(o => seesObjective(actor, o)).map(o => o.id));
    const keyResults = new Set(g.keyResults.filter(k => objectives.has(k.objectiveId) || k.ownerId === actor.memberId || g.projects.some(p => p.krId === k.id && projects.has(p.id))).map(k => k.id));
    for (let depth = 0; depth < 3; depth++) {
        for (const k of g.keyResults)
            if (keyResults.has(k.id))
                objectives.add(k.objectiveId);
        for (const o of g.objectives)
            if (objectives.has(o.id) && o.alignedKrId)
                keyResults.add(o.alignedKrId);
    }
    return { projects, objectives, keyResults, tasks: new Set(g.tasks.filter(t => projects.has(t.projectId)).map(t => t.id)) };
}
function entity<K extends 'objectives' | 'keyResults' | 'projects' | 'tasks'>(g: Graph, actor: Actor, key: K, id: string): Graph[K][number] {
    assertId(id);
    const found = g[key].find(item => item.id === id);
    if (!found || !visibleIds(actor, g)[key].has(id))
        throw fail('NOT_FOUND');
    return found;
}
function scopedMember(g: Graph, actor: Actor, id: string, previous: readonly string[] = []) {
    const member = g.members.find(m => m.id === id);
    if (!member || !(previous.includes(id) || member.id === actor.memberId || departmentManager(actor, member.departmentId) || (member.kind === 'agent' && member.ownerMemberId === actor.memberId)))
        throw fail('NOT_FOUND');
    return member;
}
function human(g: Graph, actor: Actor, id: string) {
    const member = scopedMember(g, actor, id);
    if (member.status !== 'active' || member.kind !== 'human')
        throw invalid('负责人须为在职员工', 'ownerId');
    return member;
}
function department(g: Graph, id: string | null) { if (id !== null && !g.departments.some(d => d.id === id))
    throw fail('NOT_FOUND'); }
function memberAssignment(g: Graph, actor: Actor, id: string, previous: readonly string[] = []) {
    const m = scopedMember(g, actor, id, previous);
    if (!activeMember(g, id) || (m.kind === 'agent' && (!m.ownerMemberId || activeMember(g, m.ownerMemberId)?.kind !== 'human')))
        throw invalid('成员或 Agent 负责人已停用', 'memberIds');
    if (!previous.includes(id) && !assignable(actor, g, id))
        throw fail('NOT_FOUND');
}
function requireProjectDepartment(o: ObjectiveRow, departmentId: string | null) {
    if (o.level !== 'personal' && departmentId === null)
        throw invalid('请选择项目归属团队', 'departmentId');
}
function taskAssignee(g: Graph, actor: Actor, p: ProjectRow, id: string) {
    if (!p.memberIds.includes(id))
        throw invalid('执行人须是项目参与人', 'assigneeId');
    memberAssignment(g, actor, id, p.memberIds);
}
function metric(k: Pick<KrRow, 'mode' | 'baseline' | 'target' | 'current' | 'unit'>) {
    if (k.mode === 'delivery') {
        if (k.baseline !== 0 || k.target !== 1 || ![0, 1].includes(k.current))
            throw invalid('交付型指标使用起始值 0、目标值 1，当前值为 0 或 1');
    }
    else if (!k.unit || !(k.mode === 'up' ? k.target > k.baseline : k.target < k.baseline))
        throw invalid('请检查指标方向、起始值、目标值和单位', 'target');
}
function dates(start: string, end: string, p?: ProjectRow, kind?: TaskRow['kind']) {
    if (start > end)
        throw invalid('结束日应晚于或等于开始日', 'endDate');
    if (p && (start < p.startDate || end > p.endDate))
        throw invalid('任务日期应位于项目计划范围内', 'startDate');
    if (kind === 'milestone' && start !== end)
        throw invalid('里程碑的起止日期须为同一天', 'endDate');
}
function dependencies(g: Graph, t: Pick<TaskRow, 'id' | 'projectId'>, ids: readonly string[]) {
    const tasks = new Map(g.tasks.map(task => [task.id, task]));
    for (const id of ids) {
        const predecessor = tasks.get(id);
        if (!predecessor || predecessor.projectId !== t.projectId || predecessor.status === 'cancelled')
            throw invalid('前置任务须为同项目的有效任务', 'dependencyIds');
    }
    const pending = [...ids], visited = new Set<string>();
    while (pending.length) {
        const id = pending.pop()!;
        if (id === t.id)
            throw invalid('任务依赖不能形成循环', 'dependencyIds');
        if (visited.has(id))
            continue;
        visited.add(id);
        pending.push(...(tasks.get(id)?.dependencyIds ?? []));
    }
}
export class OkrService {
    constructor(private readonly pool: ConnectionPool, private readonly ports: OkrPorts, private readonly now: () => Date = () => new Date()) { }
    async read(actor: Actor, input: unknown = {}): Promise<OkrSnapshot> {
        const query = parse(okrStateQuerySchema, input);
        return withOrgTransaction(this.pool, actor, ({ client }) => snapshot(client, actor, this.ports, this.now(), query.period), { isolationLevel: 'repeatable read', readOnly: true });
    }
    private change<T>(actor: Actor, operation: (client: PoolClient, g: Graph) => Promise<T>): Promise<T> {
        return withOrgTransaction(this.pool, actor, async ({ client }) => {
            // 同组织计划写入串行化，依赖检查、成员转派与项目日期校验共享同一提交边界。
            await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`okr:${actor.orgId}`]);
            const g = await loadGraph(client, this.ports);
            if (!activeMember(g, actor.memberId))
                throw fail('UNAUTHENTICATED');
            return operation(client, g);
        });
    }
    private async replay(client: PoolClient, actor: Actor, table: Table, input: {
        requestId: string;
    }, g: Graph): Promise<OkrChange | null> {
        const row = (await client.query<{
            id: string;
            version: number;
            request_hash: string;
        }>(`SELECT id,version,request_hash FROM boss.okr_${table} WHERE created_by=$1 AND request_id=$2`, [actor.memberId, input.requestId])).rows[0];
        if (!row)
            return null;
        entity(g, actor, table === 'key_results' ? 'keyResults' : table, row.id);
        if (row.request_hash !== hash(input))
            throw fail('IDEMPOTENCY_CONFLICT');
        return { id: row.id, version: row.version };
    }
    private async insert(client: PoolClient, actor: Actor, table: Table, input: {
        requestId: string;
    }, fields: Record<string, unknown>): Promise<OkrChange> {
        const values = { org_id: actor.orgId, created_by: actor.memberId, request_id: input.requestId, request_hash: hash(input), ...fields };
        return (await client.query<OkrChange>(`INSERT INTO boss.okr_${table} (${Object.keys(values).join(',')}) VALUES (${Object.keys(values).map((_, i) => `$${i + 1}`).join(',')}) RETURNING id,version`, Object.values(values))).rows[0]!;
    }
    private async update(client: PoolClient, table: Table, id: string, fields: Record<string, unknown>): Promise<OkrChange> {
        if (!Object.keys(fields).length)
            throw invalid('请填写需要修改的字段');
        return (await client.query<OkrChange>(`UPDATE boss.okr_${table} SET ${Object.keys(fields).map((key, i) => `${key}=$${i + 2}`).join(',')},version=version+1 WHERE id=$1 RETURNING id,version`, [id, ...Object.values(fields)])).rows[0]!;
    }
    private async record(client: PoolClient, actor: Actor, type: 'objective' | 'kr' | 'project' | 'task', id: string, action: string, summary: string, detail: unknown, projectId: string | null = null, workId: string | null = null) {
        await client.query(`INSERT INTO boss.okr_updates(org_id,target_type,target_id,project_id,action,summary,detail,actor_id,work_task_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`, [actor.orgId, type, id, projectId, action, summary, JSON.stringify(detail), actor.memberId, workId]);
        await client.query(`INSERT INTO boss.audit_events(org_id,actor_member_id,action,target_kind,target_id,detail) VALUES($1,$2,$3,$4,$5,$6)`, [actor.orgId, actor.memberId, `okr.${action}`, `okr_${type}`, id, JSON.stringify(detail)]);
    }
    private alignment(actor: Actor, g: Graph, o: Pick<ObjectiveRow, 'level' | 'period' | 'id'>, krId: string | null) {
        if (!krId)
            return;
        const k = entity(g, actor, 'keyResults', krId), parent = g.objectives.find(row => row.id === k.objectiveId)!;
        const rank = { company: 0, team: 1, personal: 2 };
        if (parent.period !== o.period || rank[parent.level] >= rank[o.level] || parent.id === o.id)
            throw invalid('目标须对齐同季度更高层级的 KR', 'alignedKrId');
    }
    async createObjective(actor: Actor, input: unknown): Promise<OkrChange> {
        const value = parse(okrObjectiveCreateSchema, input);
        return this.change(actor, async (client, g) => {
            const replay = await this.replay(client, actor, 'objectives', value, g);
            if (replay)
                return replay;
            if (value.level === 'company' && !organizationManager(actor))
                throw fail('FORBIDDEN');
            if (value.level === 'team' && (!value.departmentId || !departmentManager(actor, value.departmentId)))
                throw fail('NOT_FOUND');
            if (value.level === 'personal' && !organizationManager(actor) && value.ownerId !== actor.memberId)
                throw fail('NOT_FOUND');
            department(g, value.departmentId);
            human(g, actor, value.ownerId);
            if (value.level === 'company' && value.departmentId !== null)
                throw invalid('公司目标不设置归属部门', 'departmentId');
            if (value.level === 'personal' && !organizationManager(actor) && value.departmentId !== actor.departmentId)
                throw fail('NOT_FOUND');
            if (!organizationManager(actor) && !assignable(actor, g, value.ownerId))
                throw fail('NOT_FOUND');
            const id = randomUUID();
            this.alignment(actor, g, { id, level: value.level, period: value.period }, value.alignedKrId);
            if (value.firstKeyResult) {
                human(g, actor, value.firstKeyResult.ownerId);
                if (!assignable(actor, g, value.firstKeyResult.ownerId))
                    throw fail('NOT_FOUND');
                metric({ ...value.firstKeyResult, current: value.firstKeyResult.baseline });
            }
            const period = periodDates(value.period);
            await client.query('INSERT INTO boss.okr_periods(org_id,name,start_date,end_date) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING', [actor.orgId, value.period, period.start, period.end]);
            const result = await this.insert(client, actor, 'objectives', value, { id, title: value.title, level: value.level, department_id: value.departmentId, owner_id: value.ownerId, period: value.period, aligned_kr_id: value.alignedKrId, status: value.firstKeyResult ? 'active' : 'draft' });
            if (value.firstKeyResult) {
                const k = value.firstKeyResult;
                await this.insert(client, actor, 'key_results', { requestId: randomUUID() }, { objective_id: id, title: k.title, owner_id: k.ownerId, mode: k.mode, unit: k.unit, baseline: k.baseline, target: k.target, current: k.baseline });
            }
            await this.record(client, actor, 'objective', id, 'objective_created', '创建目标', value);
            return result;
        });
    }
    async updateObjective(actor: Actor, id: string, input: unknown): Promise<OkrChange> {
        const value = parse(okrObjectiveUpdateSchema, input);
        return this.change(actor, async (client, g) => {
            const o = entity(g, actor, 'objectives', id);
            if (!managesObjective(actor, o) || o.status === 'archived')
                throw fail('FORBIDDEN');
            assertVersion(o, value.version);
            if (!openObjective(o) && Object.keys(value).some(key => !['version', 'status'].includes(key)))
                throw invalid('目标已结束，正文与结果保持冻结');
            if (value.ownerId) {
                if (o.level === 'personal' && !organizationManager(actor) && value.ownerId !== actor.memberId)
                    throw fail('FORBIDDEN');
                human(g, actor, value.ownerId);
                if (!assignable(actor, g, value.ownerId))
                    throw fail('NOT_FOUND');
            }
            if (value.alignedKrId !== undefined)
                this.alignment(actor, g, o, value.alignedKrId);
            if (value.status && value.status !== o.status) {
                const allowed = { draft: ['active', 'archived'], active: ['closed'], closed: ['archived'], archived: [] };
                if (!allowed[o.status].includes(value.status))
                    throw invalid('目标状态转换无效', 'status');
                if (value.status === 'active' && !g.keyResults.some(k => k.objectiveId === id))
                    throw invalid('进入进行中前请添加关键结果', 'status');
            }
            const fields: Record<string, unknown> = {};
            for (const [key, column] of Object.entries({ title: 'title', ownerId: 'owner_id', alignedKrId: 'aligned_kr_id', health: 'health', status: 'status' }))
                if (key in value)
                    fields[column] = value[key as keyof typeof value];
            const result = await this.update(client, 'objectives', id, fields);
            await this.record(client, actor, 'objective', id, 'objective_updated', '更新目标', value);
            return result;
        });
    }
    async createKeyResult(actor: Actor, objectiveId: string, input: unknown): Promise<OkrChange> {
        const value = parse(okrKrCreateSchema, input);
        return this.change(actor, async (client, g) => {
            const o = entity(g, actor, 'objectives', objectiveId);
            if (!managesObjective(actor, o))
                throw fail('FORBIDDEN');
            const replay = await this.replay(client, actor, 'key_results', value, g);
            if (replay) {
                if (g.keyResults.find(k => k.id === replay.id)!.objectiveId !== objectiveId)
                    throw fail('IDEMPOTENCY_CONFLICT');
                return replay;
            }
            requireOpen(o);
            human(g, actor, value.ownerId);
            if (!assignable(actor, g, value.ownerId))
                throw fail('NOT_FOUND');
            metric({ ...value, current: value.baseline });
            const result = await this.insert(client, actor, 'key_results', value, { objective_id: objectiveId, title: value.title, owner_id: value.ownerId, mode: value.mode, unit: value.unit, baseline: value.baseline, target: value.target, current: value.baseline });
            await this.record(client, actor, 'kr', result.id, 'kr_created', '添加关键结果', value);
            return result;
        });
    }
    async updateKeyResult(actor: Actor, id: string, input: unknown): Promise<OkrChange> {
        const value = parse(okrKrUpdateSchema, input);
        return this.change(actor, async (client, g) => {
            const k = entity(g, actor, 'keyResults', id);
            if (!managesKr(actor, g, k))
                throw fail('FORBIDDEN');
            assertVersion(k, value.version);
            if (value.ownerId) {
                human(g, actor, value.ownerId);
                if (!assignable(actor, g, value.ownerId))
                    throw fail('NOT_FOUND');
            }
            metric(mergeDefined(k, value));
            const fields: Record<string, unknown> = {};
            for (const [key, column] of Object.entries({ title: 'title', ownerId: 'owner_id', mode: 'mode', unit: 'unit', baseline: 'baseline', target: 'target' }))
                if (key in value)
                    fields[column] = value[key as keyof typeof value];
            const result = await this.update(client, 'key_results', id, fields);
            await this.record(client, actor, 'kr', id, 'kr_updated', '调整关键结果口径', value);
            return result;
        });
    }
    async checkIn(actor: Actor, id: string, input: unknown): Promise<OkrChange> {
        const value = parse(okrCheckInSchema, input);
        return this.change(actor, async (client, g) => {
            const k = entity(g, actor, 'keyResults', id), o = g.objectives.find(row => row.id === k.objectiveId)!;
            if (!openObjective(o) || !(managesKr(actor, g, k) || k.ownerId === actor.memberId))
                throw fail('FORBIDDEN');
            assertVersion(k, value.version);
            metric({ ...k, current: value.current });
            const today = (await client.query<{
                today: string;
            }>("SELECT to_char($2::timestamptz AT TIME ZONE timezone,'YYYY-MM-DD') AS today FROM boss.orgs WHERE id=$1", [actor.orgId, this.now().toISOString()])).rows[0]!.today;
            if (value.localDate > today)
                throw invalid('更新日期不可晚于组织当地的今天', 'localDate');
            const result = await this.update(client, 'key_results', id, { current: value.current, health: value.health, updated_date: value.localDate });
            await this.record(client, actor, 'kr', id, 'kr_checked_in', `更新结果：${k.current} → ${value.current}${k.unit}${value.note ? `；${value.note}` : ''}`, { before: k.current, ...value });
            return result;
        });
    }
    async createProject(actor: Actor, input: unknown): Promise<OkrChange> {
        const value = parse(okrProjectCreateSchema, input);
        return this.change(actor, async (client, g) => {
            const replay = await this.replay(client, actor, 'projects', value, g);
            if (replay)
                return replay;
            const k = entity(g, actor, 'keyResults', value.krId), o = g.objectives.find(row => row.id === k.objectiveId)!;
            requireOpen(o);
            const personal = o.level === 'personal' && o.ownerId === actor.memberId;
            if (!organizationManager(actor) && !((managesObjective(actor, o) || k.ownerId === actor.memberId) && departmentManager(actor, value.departmentId)) && !personal)
                throw fail('FORBIDDEN');
            department(g, value.departmentId);
            human(g, actor, value.ownerId);
            requireProjectDepartment(o, value.departmentId);
            if (!organizationManager(actor) && !personal && !departmentManager(actor, value.departmentId))
                throw fail('NOT_FOUND');
            if (personal && !organizationManager(actor) && (value.ownerId !== actor.memberId || value.departmentId !== actor.departmentId))
                throw fail('FORBIDDEN');
            if (!assignable(actor, g, value.ownerId))
                throw fail('NOT_FOUND');
            const memberIds = [...new Set([value.ownerId, ...value.memberIds])];
            for (const id of memberIds)
                memberAssignment(g, actor, id);
            dates(value.startDate, value.endDate);
            const result = await this.insert(client, actor, 'projects', value, { title: value.title, kr_id: value.krId, department_id: value.departmentId, owner_id: value.ownerId, start_date: value.startDate, end_date: value.endDate, description: value.description, health: value.health });
            for (const id of memberIds)
                await client.query('INSERT INTO boss.okr_project_members(org_id,project_id,member_id) VALUES($1,$2,$3)', [actor.orgId, result.id, id]);
            await this.record(client, actor, 'project', result.id, 'project_created', '创建关键项目', value, result.id);
            return result;
        });
    }
    async updateProject(actor: Actor, id: string, input: unknown): Promise<OkrChange> {
        const value = parse(okrProjectUpdateSchema, input);
        return this.change(actor, async (client, g) => {
            const p = entity(g, actor, 'projects', id), o = objectiveOf(g, p);
            if (!managesProject(actor, p) || p.status === 'cancelled')
                throw fail('FORBIDDEN');
            assertVersion(p, value.version);
            const structural = Object.keys(value).some(key => !['version', 'health', 'status'].includes(key));
            if (structural)
                requireOpen(o);
            if ((value.ownerId && value.ownerId !== p.ownerId) || (value.departmentId !== undefined && value.departmentId !== p.departmentId) || (value.krId && value.krId !== p.krId)) {
                if (!departmentManager(actor, p.departmentId))
                    throw fail('FORBIDDEN');
            }
            const next = mergeDefined(p, value);
            department(g, next.departmentId);
            if (value.departmentId !== undefined && !departmentManager(actor, value.departmentId))
                throw fail('NOT_FOUND');
            if (value.ownerId) {
                human(g, actor, value.ownerId);
                if (!assignable(actor, g, value.ownerId))
                    throw fail('NOT_FOUND');
            }
            if (value.krId) {
                const k = entity(g, actor, 'keyResults', value.krId), target = g.objectives.find(row => row.id === k.objectiveId)!;
                requireOpen(target);
                if (target.period !== o.period)
                    throw invalid('项目改关联须在同季度内', 'krId');
                if (!managesObjective(actor, target) && k.ownerId !== actor.memberId && !organizationManager(actor))
                    throw fail('FORBIDDEN');
            }
            requireProjectDepartment(objectiveOf(g, next), next.departmentId);
            dates(next.startDate, next.endDate);
            const tasks = g.tasks.filter(t => t.projectId === id && t.status !== 'cancelled');
            if (tasks.some(t => t.startDate < next.startDate || t.endDate > next.endDate))
                throw invalid('项目日期须包含所有有效任务', 'startDate');
            if (value.status && value.status !== p.status) {
                const allowed = { planned: ['active', 'completed', 'cancelled'], active: ['completed', 'cancelled'], completed: ['active'], cancelled: [] };
                if (!allowed[p.status].includes(value.status))
                    throw invalid('项目状态转换无效', 'status');
                if (value.status === 'completed' && (!tasks.length || tasks.some(t => t.progress !== 100)))
                    throw invalid('请先完成全部有效关键任务', 'status');
            }
            const fields: Record<string, unknown> = {};
            for (const [key, column] of Object.entries({ title: 'title', krId: 'kr_id', departmentId: 'department_id', ownerId: 'owner_id', startDate: 'start_date', endDate: 'end_date', description: 'description', health: 'health', status: 'status' }))
                if (key in value)
                    fields[column] = value[key as keyof typeof value];
            const result = await this.update(client, 'projects', id, fields);
            if (value.ownerId)
                await client.query('INSERT INTO boss.okr_project_members(org_id,project_id,member_id) VALUES($1,$2,$3) ON CONFLICT DO NOTHING', [actor.orgId, id, value.ownerId]);
            await this.record(client, actor, 'project', id, 'project_updated', '更新项目计划', value, id);
            return result;
        });
    }
    async updateMembers(actor: Actor, id: string, input: unknown): Promise<OkrChange> {
        const value = parse(okrMembersUpdateSchema, input);
        return this.change(actor, async (client, g) => {
            const p = entity(g, actor, 'projects', id);
            if (!editsProject(actor, g, p) || p.status === 'completed')
                throw fail('FORBIDDEN');
            assertVersion(p, value.version);
            const ids = [...new Set([p.ownerId, ...value.memberIds])];
            for (const mid of ids)
                memberAssignment(g, actor, mid, p.memberIds);
            if (g.tasks.some(t => t.projectId === id && t.status !== 'cancelled' && !ids.includes(t.assigneeId)))
                throw invalid('请先转派现有任务，再移出成员', 'memberIds');
            await client.query('DELETE FROM boss.okr_project_members WHERE project_id=$1 AND NOT(member_id=ANY($2::uuid[]))', [id, ids]);
            for (const mid of ids)
                await client.query('INSERT INTO boss.okr_project_members(org_id,project_id,member_id) VALUES($1,$2,$3) ON CONFLICT DO NOTHING', [actor.orgId, id, mid]);
            const result = await this.update(client, 'projects', id, { owner_id: p.ownerId });
            await this.record(client, actor, 'project', id, 'members_updated', '更新项目参与成员', { before: p.memberIds, after: ids }, id);
            return result;
        });
    }
    async createTask(actor: Actor, input: unknown): Promise<OkrChange> {
        const value = parse(okrTaskCreateSchema, input);
        return this.change(actor, async (client, g) => {
            const replay = await this.replay(client, actor, 'tasks', value, g);
            if (replay)
                return replay;
            const p = entity(g, actor, 'projects', value.projectId);
            if (!editsProject(actor, g, p) || p.status === 'completed')
                throw fail('FORBIDDEN');
            taskAssignee(g, actor, p, value.assigneeId);
            dates(value.startDate, value.endDate, p, value.kind);
            const id = randomUUID();
            dependencies(g, { id, projectId: p.id }, value.dependencyIds);
            const result = await this.insert(client, actor, 'tasks', value, { id, project_id: p.id, title: value.title, assignee_id: value.assigneeId, kind: value.kind, start_date: value.startDate, end_date: value.endDate, deliverable: value.deliverable });
            for (const predecessor of new Set(value.dependencyIds))
                await client.query('INSERT INTO boss.okr_task_dependencies(org_id,project_id,task_id,predecessor_id) VALUES($1,$2,$3,$4)', [actor.orgId, p.id, id, predecessor]);
            await this.record(client, actor, 'task', id, 'task_created', '创建关键任务', value, p.id);
            return result;
        });
    }
    async updateTask(actor: Actor, id: string, input: unknown): Promise<OkrChange> {
        const value = parse(okrTaskUpdateSchema, input);
        return this.change(actor, async (client, g) => {
            const t = entity(g, actor, 'tasks', id), p = g.projects.find(row => row.id === t.projectId)!;
            if (!updatesTask(actor, g, t) || p.status === 'completed')
                throw fail('FORBIDDEN');
            assertVersion(t, value.version);
            const structural = Object.keys(value).some(key => !['version', 'progress', 'status', 'note'].includes(key));
            if (structural && !editsProject(actor, g, p))
                throw fail('FORBIDDEN');
            if ((value.status === 'cancelled' || t.status === 'cancelled') && !editsProject(actor, g, p))
                throw fail('FORBIDDEN');
            const next = { ...mergeDefined(t, value) };
            if (value.status === 'done')
                next.progress = 100;
            else if (value.status !== undefined && value.status !== 'cancelled' && next.progress === 100)
                throw invalid('重新打开任务时请将达成度设为低于 100%', 'progress');
            else if (value.progress === 100 && value.status !== 'cancelled')
                next.status = 'done';
            else if (value.progress !== undefined && value.progress < 100 && t.status === 'done' && value.status === undefined)
                next.status = value.progress === 0 ? 'todo' : 'doing';
            else if (next.progress > 0 && next.status === 'todo' && value.status === undefined)
                next.status = 'doing';
            if (value.assigneeId || (t.status === 'cancelled' && next.status !== 'cancelled'))
                taskAssignee(g, actor, p, next.assigneeId);
            if (next.status === 'todo' && next.progress !== 0)
                throw invalid('待开始任务的达成度须为 0%', 'progress');
            if (next.kind === 'milestone' && ![0, 100].includes(next.progress))
                throw invalid('里程碑达成度只能为 0% 或 100%', 'progress');
            dates(next.startDate, next.endDate, p, next.kind);
            dependencies(g, next, next.dependencyIds);
            if (next.status === 'cancelled' && g.tasks.some(row => row.projectId === p.id && row.status !== 'cancelled' && row.dependencyIds.includes(id)))
                throw invalid('请先调整后置任务的依赖', 'status');
            const fields: Record<string, unknown> = { progress: next.progress, status: next.status };
            for (const [key, column] of Object.entries({ title: 'title', assigneeId: 'assignee_id', kind: 'kind', startDate: 'start_date', endDate: 'end_date', deliverable: 'deliverable', note: 'note' }))
                if (key in value)
                    fields[column] = value[key as keyof typeof value];
            const result = await this.update(client, 'tasks', id, fields);
            if (value.dependencyIds) {
                await client.query('DELETE FROM boss.okr_task_dependencies WHERE task_id=$1', [id]);
                for (const predecessor of new Set(value.dependencyIds))
                    await client.query('INSERT INTO boss.okr_task_dependencies(org_id,project_id,task_id,predecessor_id) VALUES($1,$2,$3,$4)', [actor.orgId, p.id, id, predecessor]);
            }
            await this.record(client, actor, 'task', id, 'task_updated', `更新任务：达成度 ${next.progress}%${value.note ? `；${value.note}` : ''}`, { before: { progress: t.progress, status: t.status }, ...value }, p.id);
            return result;
        });
    }
    async candidates(actor: Actor, id: string, input: unknown = {}): Promise<OkrWork[]> {
        const query = parse(z.object({ q: z.string().trim().max(100).optional() }).strict(), input);
        assertId(id);
        return withOrgTransaction(this.pool, actor, async ({ client }) => {
            const g = await loadGraph(client, this.ports), t = entity(g, actor, 'tasks', id), p = g.projects.find(row => row.id === t.projectId)!;
            if (!updatesTask(actor, g, t))
                throw fail('FORBIDDEN');
            return this.ports.work(client, actor, { memberIds: p.memberIds, ...(query.q ? { q: query.q } : {}) });
        }, { isolationLevel: 'repeatable read', readOnly: true });
    }
    async linkWork(actor: Actor, id: string, input: unknown): Promise<OkrChange> {
        const value = parse(okrWorkLinkSchema, input);
        return this.change(actor, async (client, g) => {
            const t = entity(g, actor, 'tasks', id);
            if (!updatesTask(actor, g, t))
                throw fail('FORBIDDEN');
            assertVersion(t, value.version);
            const work = (await this.ports.work(client, actor, { ids: [value.workTaskId], lock: true }))[0];
            if (!work)
                throw fail('NOT_FOUND');
            const p = g.projects.find(row => row.id === t.projectId)!;
            if (!p.memberIds.includes(work.memberId))
                throw invalid('关联工作须来自项目参与人', 'workTaskId');
            const linked = (await client.query<{
                task_id: string;
            }>('SELECT task_id FROM boss.okr_work_links WHERE work_task_id=$1', [work.id])).rows[0];
            if (linked) {
                if (linked.task_id === id)
                    return { id, version: t.version };
                throw fail('IDEMPOTENCY_CONFLICT');
            }
            await client.query('INSERT INTO boss.okr_work_links(org_id,task_id,work_task_id,created_by) VALUES($1,$2,$3,$4)', [actor.orgId, id, work.id, actor.memberId]);
            const result = await this.update(client, 'tasks', id, { progress: t.progress });
            await this.record(client, actor, 'task', id, 'work_linked', '关联工作已更新', {}, t.projectId, work.id);
            return result;
        });
    }
    async unlinkWork(actor: Actor, id: string, workId: string, input: unknown): Promise<OkrChange> {
        const value = parse(okrVersionSchema, input);
        assertId(workId);
        return this.change(actor, async (client, g) => {
            const t = entity(g, actor, 'tasks', id);
            if (!updatesTask(actor, g, t))
                throw fail('FORBIDDEN');
            assertVersion(t, value.version);
            // 日报重生成会级联删除关联；先锁源工作，再修改关联和历史。
            if (!(await this.ports.work(client, actor, { ids: [workId], lock: true })).length)
                throw fail('NOT_FOUND');
            const removed = await client.query('DELETE FROM boss.okr_work_links WHERE task_id=$1 AND work_task_id=$2', [id, workId]);
            if (!removed.rowCount)
                throw fail('NOT_FOUND');
            const result = await this.update(client, 'tasks', id, { progress: t.progress });
            await this.record(client, actor, 'task', id, 'work_unlinked', '移除工作关联', {}, t.projectId, workId);
            return result;
        });
    }
}
