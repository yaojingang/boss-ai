import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Actor } from '../../authz/src/index.js';
import { AuthService } from '../../authn/src/auth-service.js';
import { startTestDatabase, type TestDatabase } from '../../database/tests/postgres.js';
import { withOrgTransaction } from '../../database/src/transactions.js';
import { MemberService } from '../../iam/src/members.js';
import { readOkrDirectory } from '../../iam/src/okr-directory.js';
import { readOkrWork } from '../../work/src/okr-work.js';
import { OkrService } from '../src/service.js';
let db: TestDatabase, service: OkrService, iam: MemberService;
let org: string, otherOrg: string, department: string, otherDepartment: string;
let boss: Actor, lead: Actor, staff: Actor, outsider: Actor, admin: Actor, foreign: Actor;
let agent: string, disabled: string;
const now = () => new Date('2026-11-14T04:00:00Z');
const read = (actor = boss) => service.read(actor, { period: '2026 Q4' });
const human = async (organization: string, name: string, dept: string | null) => (await db.owner.query<{
    id: string;
}>("INSERT INTO boss.members (org_id,kind,name,department_id) VALUES ($1,'human',$2,$3) RETURNING id", [organization, name, dept])).rows[0]!.id;
beforeAll(async () => {
    db = await startTestDatabase();
    iam = new MemberService(db.runtime, new AuthService(db.auth));
    [org, otherOrg] = (await db.owner.query<{
        id: string;
    }>("INSERT INTO boss.orgs (name) VALUES ('目标甲组织'),('目标乙组织') RETURNING id")).rows.map(row => row.id) as [
        string,
        string
    ];
    [department, otherDepartment] = (await db.owner.query<{
        id: string;
    }>("INSERT INTO boss.departments (org_id,name) VALUES ($1,'运营部'),($1,'研发部') RETURNING id", [org])).rows.map(row => row.id) as [
        string,
        string
    ];
    const ids = await Promise.all(['老板', '负责人', '员工', '其他部门员工', '系统管理员'].map((name, index) => human(org, name, index === 3 ? otherDepartment : index === 4 ? null : department)));
    for (const [index, role] of [[0, 'boss'], [1, 'department_lead'], [4, 'system_admin']] as const)
        await db.owner.query('INSERT INTO boss.grants (org_id,member_id,role_code,scope_kind,department_id) VALUES ($1,$2,$3,$4,$5)', [org, ids[index], role, role === 'department_lead' ? 'department' : 'org', role === 'department_lead' ? department : null]);
    [boss, lead, staff, outsider, admin] = await Promise.all(ids.map(async (id) => (await iam.loadActor(org, id))!)) as [
        Actor,
        Actor,
        Actor,
        Actor,
        Actor
    ];
    const fid = await human(otherOrg, '外组织老板', null);
    foreign = { orgId: otherOrg, memberId: fid, departmentId: null, grants: [{ role: 'boss', scope: { kind: 'org' } }] };
    agent = (await db.owner.query<{
        id: string;
    }>("INSERT INTO boss.members (org_id,kind,name,department_id,owner_member_id) VALUES ($1,'agent','执行 Agent',$2,$3) RETURNING id", [org, department, staff.memberId])).rows[0]!.id;
    disabled = await human(org, '停用成员', department);
    await db.owner.query("UPDATE boss.members SET status='disabled' WHERE id=$1", [disabled]);
    service = new OkrService(db.runtime, { directory: readOkrDirectory, work: readOkrWork }, now);
});
afterAll(async () => { await db?.close(); });
async function hierarchy() {
    const objective = await service.createObjective(boss, { requestId: randomUUID(), title: '提升交付能力', level: 'company', departmentId: null, ownerId: boss.memberId, period: '2026 Q4', firstKeyResult: { title: '交付 20 份报告', ownerId: lead.memberId, mode: 'up', unit: '份', baseline: 0, target: 20 } });
    const keyResult = (await read()).keyResults.find(k => k.objectiveId === objective.id)!;
    const project = await service.createProject(boss, { requestId: randomUUID(), title: '标准化交付', krId: keyResult.id, departmentId: department, ownerId: lead.memberId, memberIds: [staff.memberId, agent], startDate: '2026-11-02', endDate: '2026-11-27' });
    const task = await service.createTask(lead, { requestId: randomUUID(), projectId: project.id, title: '诊断数据校验', assigneeId: agent, kind: 'task', startDate: '2026-11-09', endDate: '2026-11-18' });
    return { objective, keyResult, project, task };
}
describe('OKR persistence, progress and roles', () => {
    it('forces org RLS and append-only history for the restricted runtime role', async () => {
        expect((await db.runtime.query('SELECT * FROM boss.okr_objectives')).rows).toEqual([]);
        const names = ['okr_periods', 'okr_objectives', 'okr_key_results', 'okr_projects', 'okr_project_members', 'okr_tasks', 'okr_task_dependencies', 'okr_work_links', 'okr_updates'];
        for (const name of names) {
            const flags = (await db.owner.query('SELECT relrowsecurity,relforcerowsecurity FROM pg_class WHERE oid=$1::regclass', [`boss.${name}`])).rows[0];
            expect(flags).toEqual({ relrowsecurity: true, relforcerowsecurity: true });
        }
        await expect(withOrgTransaction(db.runtime, { orgId: org }, ({ client }) => client.query("UPDATE boss.okr_updates SET summary='改写'"))).rejects.toThrow(/permission denied/);
        await expect(withOrgTransaction(db.runtime, { orgId: org }, ({ client }) => client.query('DELETE FROM boss.okr_updates'))).rejects.toThrow(/permission denied/);
        await expect(withOrgTransaction(db.runtime, { orgId: org }, ({ client }) => client.query("INSERT INTO boss.okr_periods(org_id,name,start_date,end_date) VALUES($1,'2026 Q4','2026-10-01','2026-12-31')", [otherOrg]))).rejects.toThrow(/row-level security/);
    });
    it('starts with real empty data and org-local quarter rather than demo records', async () => {
        const state = await service.read(foreign, {});
        expect(state.objectives).toEqual([]);
        expect(state.context).toMatchObject({ today: '2026-11-14', currentPeriod: '2026 Q4', canManageAll: true });
        await expect(service.read(foreign, { period: '2026-Q4', orgId: org })).rejects.toMatchObject({ code: 'VALIDATION' });
    });
    it('keeps KR results independent of project execution, with append-only history', async () => {
        const h = await hierarchy();
        await service.checkIn(boss, h.keyResult.id, { version: 1, current: 8, localDate: '2026-11-14', note: '已交付八份' });
        await service.updateTask(staff, h.task.id, { version: 1, progress: 75, status: 'doing', note: '校验进行中' });
        const state = await read();
        expect(state.keyResults.find(k => k.id === h.keyResult.id)).toMatchObject({ current: 8, progress: 40, version: 2 });
        expect(state.objectives.find(o => o.id === h.objective.id)?.progress).toBe(40);
        expect(state.projects.find(p => p.id === h.project.id)?.progress).toBe(75);
        expect(state.tasks.find(t => t.id === h.task.id)).toMatchObject({ progress: 75, assigneeId: agent, canManage: true });
        expect(state.updates.filter(u => u.targetId === h.task.id)).toHaveLength(2);
        await expect(service.updateTask(outsider, h.task.id, { version: 2, progress: 90 })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    });
    it('allows assigned staff to update their task and denies editing peer or project metadata', async () => {
        const h = await hierarchy();
        await expect(service.updateProject(staff, h.project.id, { version: 1, title: '越权' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
        await expect(service.updateTask(staff, h.task.id, { version: 1, title: '越权' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
        const peer = await service.createTask(lead, { requestId: randomUUID(), projectId: h.project.id, title: '负责人任务', assigneeId: lead.memberId, kind: 'task', startDate: '2026-11-02', endDate: '2026-11-05' });
        await expect(service.updateTask(staff, peer.id, { version: 1, progress: 100 })).rejects.toMatchObject({ code: 'FORBIDDEN' });
        await expect(service.checkIn(staff, h.keyResult.id, { version: 1, current: 10, localDate: '2026-11-14' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    });
    it('exposes only required parent summaries to project participants and no business access to pure admins', async () => {
        const h = await hierarchy();
        await service.createKeyResult(boss, h.objective.id, { requestId: randomUUID(), title: '不相关结果', ownerId: boss.memberId, mode: 'up', unit: '项', baseline: 0, target: 10 });
        const state = await read(staff);
        expect(state.projects.some(p => p.id === h.project.id)).toBe(true);
        expect(state.objectives.find(o => o.id === h.objective.id)).toMatchObject({ summaryOnly: true, progress: null, canManage: false });
        expect(state.keyResults.filter(k => k.objectiveId === h.objective.id).map(k => k.id)).toEqual([h.keyResult.id]);
        expect((await read(admin)).projects).toEqual([]);
        expect((await read(admin)).context).toMatchObject({ canCreateCompany: false, canCreateTeam: false, canCreatePersonal: true });
    });
    it('supports personal goals and freezes cross-scope creation and assignments', async () => {
        await expect(service.createObjective(staff, { requestId: randomUUID(), title: '越权公司目标', level: 'company', departmentId: null, ownerId: staff.memberId, period: '2026 Q4' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
        await expect(service.createObjective(lead, { requestId: randomUUID(), title: '越权部门目标', level: 'team', departmentId: otherDepartment, ownerId: outsider.memberId, period: '2026 Q4' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
        const own = await service.createObjective(staff, { requestId: randomUUID(), title: '个人交付方法', level: 'personal', departmentId: department, ownerId: staff.memberId, period: '2026 Q4', firstKeyResult: { title: '沉淀模板', ownerId: staff.memberId, mode: 'up', unit: '份', baseline: 0, target: 3 } });
        const key = (await read(staff)).keyResults.find(k => k.objectiveId === own.id)!;
        const p = await service.createProject(staff, { requestId: randomUUID(), title: '个人项目', krId: key.id, departmentId: department, ownerId: staff.memberId, memberIds: [agent], startDate: '2026-11-02', endDate: '2026-11-27' });
        expect((await read(staff)).projects.find(row => row.id === p.id)?.canManage).toBe(true);
        await expect(service.updateMembers(staff, p.id, { version: 1, memberIds: [staff.memberId, outsider.memberId] })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    });
    it('hides foreign IDs and rejects untrusted org fields and malformed identifiers', async () => {
        const h = await hierarchy();
        await expect(service.updateProject(foreign, h.project.id, { version: 1, title: '跨组织' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
        await expect(service.updateTask(boss, 'bad', { version: 1, progress: 1 })).rejects.toMatchObject({ code: 'NOT_FOUND' });
        await expect(service.updateTask(boss, h.task.id, { version: 1, progress: 1, orgId: otherOrg })).rejects.toMatchObject({ code: 'VALIDATION' });
    });
    it('returns uniform 404 for hidden member IDs before validating status or kind', async () => {
        const h = await hierarchy(), hiddenDisabled = await human(org, '隐藏停用员工', otherDepartment);
        await db.owner.query("UPDATE boss.members SET status='disabled' WHERE id=$1", [hiddenDisabled]);
        const hiddenAgent = (await db.owner.query<{
            id: string;
        }>("INSERT INTO boss.members(org_id,kind,name,department_id,owner_member_id) VALUES($1,'agent','隐藏 Agent',$2,$3) RETURNING id", [org, otherDepartment, outsider.memberId])).rows[0]!.id;
        for (const id of [outsider.memberId, hiddenDisabled, hiddenAgent, randomUUID()]) {
            await expect(service.createObjective(staff, { requestId: randomUUID(), title: '个人目标', level: 'personal', departmentId: department, ownerId: id, period: '2026 Q4' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
            await expect(service.updateProject(lead, h.project.id, { version: 1, ownerId: id })).rejects.toMatchObject({ code: 'NOT_FOUND' });
            await expect(service.updateMembers(lead, h.project.id, { version: 1, memberIds: [lead.memberId, staff.memberId, agent, id] })).rejects.toMatchObject({ code: 'NOT_FOUND' });
        }
    });
    it('serializes idempotent creation and rejects request reuse with another payload', async () => {
        const input = { requestId: randomUUID(), title: '幂等目标', level: 'company', departmentId: null, ownerId: boss.memberId, period: '2026 Q4' };
        const results = await Promise.all([service.createObjective(boss, input), service.createObjective(boss, input)]);
        expect(results[0]!.id).toBe(results[1]!.id);
        await expect(service.createObjective(boss, { ...input, title: '不同载荷' })).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
        expect((await read()).objectives.filter(o => o.id === results[0]!.id)).toHaveLength(1);
    });
    it('rejects concurrent stale updates and commits audit with business changes atomically', async () => {
        const h = await hierarchy();
        const results = await Promise.allSettled([service.updateTask(lead, h.task.id, { version: 1, progress: 30 }), service.updateTask(lead, h.task.id, { version: 1, progress: 60 })]);
        expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
        expect(results.find(r => r.status === 'rejected')).toMatchObject({ reason: { code: 'OKR_CHANGED' } });
        const before = (await read()).tasks.find(t => t.id === h.task.id)!;
        await db.owner.query(`CREATE FUNCTION boss.reject_okr_update() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'test history write rejected'; END $$; CREATE TRIGGER reject_okr_update BEFORE INSERT ON boss.okr_updates FOR EACH ROW EXECUTE FUNCTION boss.reject_okr_update()`);
        try {
            await expect(service.updateTask(lead, h.task.id, { version: before.version, progress: 80 })).rejects.toThrow('history write rejected');
        }
        finally {
            await db.owner.query('DROP TRIGGER reject_okr_update ON boss.okr_updates; DROP FUNCTION boss.reject_okr_update()');
        }
        expect((await read()).tasks.find(t => t.id === h.task.id)).toMatchObject({ version: before.version, progress: before.progress });
    });
    it('requires active human accountability and preserves existing access boundaries after reassignment', async () => {
        const h = await hierarchy();
        await expect(service.updateProject(boss, h.project.id, { version: 1, ownerId: disabled })).rejects.toMatchObject({ code: 'VALIDATION' });
        await expect(service.updateProject(boss, h.project.id, { version: 1, ownerId: agent })).rejects.toMatchObject({ code: 'VALIDATION' });
        await expect(service.updateMembers(lead, h.project.id, { version: 1, memberIds: [staff.memberId, outsider.memberId] })).rejects.toMatchObject({ code: 'NOT_FOUND' });
        await expect(service.updateMembers(boss, h.project.id, { version: 1, memberIds: [lead.memberId] })).rejects.toMatchObject({ code: 'VALIDATION' });
        await db.owner.query('UPDATE boss.members SET owner_member_id=$2 WHERE id=$1', [agent, outsider.memberId]);
        try {
            await expect(service.updateTask(staff, h.task.id, { version: 1, progress: 15 })).rejects.toMatchObject({ code: 'FORBIDDEN' });
            expect((await read(outsider)).projects.some(p => p.id === h.project.id)).toBe(true);
        }
        finally {
            await db.owner.query('UPDATE boss.members SET owner_member_id=$2 WHERE id=$1', [agent, staff.memberId]);
        }
    });
});
describe('planning lifecycle, dependency and privacy boundaries', () => {
    it('accepts a deep dependency chain and rejects a cycle without exhausting the call stack', async () => {
        const h = await hierarchy(), ids = Array.from({ length: 6000 }, () => randomUUID());
        await db.owner.query(`INSERT INTO boss.okr_tasks(id,org_id,project_id,title,assignee_id,kind,start_date,end_date,request_id,request_hash,created_by)
            SELECT id,$1,$2,'依赖节点 '||n,$3,'task','2026-11-09','2026-11-18',gen_random_uuid(),repeat('0',64),$3 FROM unnest($4::uuid[]) WITH ORDINALITY AS chain(id,n)`, [org, h.project.id, lead.memberId, ids]);
        await db.owner.query(`INSERT INTO boss.okr_task_dependencies(org_id,project_id,task_id,predecessor_id)
            SELECT $1,$2,($3::uuid[])[n],($3::uuid[])[n+1] FROM generate_series(1,cardinality($3::uuid[])-1) AS n`, [org, h.project.id, ids]);
        await service.updateTask(lead, h.task.id, { version: 1, dependencyIds: [ids[0]!] });
        expect((await read()).tasks.find(t => t.id === h.task.id)).toMatchObject({ dependencyIds: [ids[0]], version: 2 });
        await expect(service.updateTask(lead, ids.at(-1)!, { version: 1, dependencyIds: [h.task.id] })).rejects.toMatchObject({ code: 'VALIDATION' });
    });
    it('replays an existing key result creation after its objective is closed or archived', async () => {
        const h = await hierarchy();
        const input = { requestId: randomUUID(), title: '可重放结果', ownerId: lead.memberId, mode: 'up', unit: '份', baseline: 0, target: 3 };
        const key = await service.createKeyResult(boss, h.objective.id, input);
        const count = (await read()).updates.filter(u => u.targetId === key.id).length;
        await service.updateObjective(boss, h.objective.id, { version: 1, status: 'closed' });
        expect(await service.createKeyResult(boss, h.objective.id, input)).toEqual(key);
        await expect(service.createKeyResult(boss, h.objective.id, { ...input, requestId: randomUUID() })).rejects.toMatchObject({ code: 'VALIDATION' });
        await service.updateObjective(boss, h.objective.id, { version: 2, status: 'archived' });
        expect(await service.createKeyResult(boss, h.objective.id, input)).toEqual(key);
        const s = await read();
        expect(s.keyResults.filter(k => k.id === key.id)).toHaveLength(1);
        expect(s.updates.filter(u => u.targetId === key.id)).toHaveLength(count);
    });
    it('keeps a required project department when editing company or team execution plans', async () => {
        const h = await hierarchy();
        await expect(service.updateProject(boss, h.project.id, { version: 1, departmentId: null })).rejects.toMatchObject({ code: 'VALIDATION' });
        expect((await read(lead)).projects.find(p => p.id === h.project.id)).toMatchObject({ departmentId: department, version: 1 });
    });
    it('requires a department when moving a personal project to a company key result', async () => {
        const h = await hierarchy();
        const personal = await service.createObjective(boss, { requestId: randomUUID(), title: '独立个人目标', level: 'personal', departmentId: null, ownerId: boss.memberId, period: '2026 Q4', firstKeyResult: { title: '个人交付', ownerId: boss.memberId, mode: 'up', unit: '份', baseline: 0, target: 3 } });
        const kr = (await read()).keyResults.find(k => k.objectiveId === personal.id)!;
        const project = await service.createProject(boss, { requestId: randomUUID(), title: '独立个人项目', krId: kr.id, departmentId: null, ownerId: boss.memberId, startDate: '2026-11-02', endDate: '2026-11-27' });
        await expect(service.updateProject(boss, project.id, { version: 1, krId: h.keyResult.id })).rejects.toMatchObject({ code: 'VALIDATION' });
        expect((await read()).projects.find(p => p.id === project.id)).toMatchObject({ krId: kr.id, departmentId: null, version: 1 });
        await service.updateProject(boss, project.id, { version: 1, krId: h.keyResult.id, departmentId: department });
        expect((await read()).projects.find(p => p.id === project.id)).toMatchObject({ krId: h.keyResult.id, departmentId: department, version: 2 });
    });
    it('requires an active project participant when reopening a cancelled task', async () => {
        const h = await hierarchy();
        await service.updateTask(lead, h.task.id, { version: 1, status: 'cancelled' });
        await service.updateMembers(lead, h.project.id, { version: 1, memberIds: [lead.memberId] });
        expect((await read(staff)).projects.some(p => p.id === h.project.id)).toBe(false);
        await expect(service.updateTask(lead, h.task.id, { version: 2, status: 'doing', progress: 25 })).rejects.toMatchObject({ code: 'VALIDATION' });
        expect((await read()).tasks.find(t => t.id === h.task.id)).toMatchObject({ status: 'cancelled', version: 2 });
        await service.updateTask(lead, h.task.id, { version: 2, status: 'doing', progress: 25, assigneeId: lead.memberId });
        expect((await read()).tasks.find(t => t.id === h.task.id)).toMatchObject({ status: 'doing', assigneeId: lead.memberId, version: 3 });
    });
    it('serializes unlinking with deletion of a regenerated daily work record without a deadlock', async () => {
        const h = await hierarchy();
        const work = (await db.owner.query<{ id: string }>(`INSERT INTO boss.tasks(org_id,member_id,local_date,group_key,title,project,status,origin,started_at,ended_at) VALUES($1,$2,'2026-11-14',$3,'重生成工作','交付','doing','inferred',now(),now()) RETURNING id`, [org, staff.memberId, randomUUID()])).rows[0]!.id;
        await service.linkWork(staff, h.task.id, { version: 1, workTaskId: work });
        let started: (pid: number) => void = () => {};
        const sourceRead = new Promise<number>(resolve => { started = resolve; });
        const concurrent = new OkrService(db.runtime, {
            directory: readOkrDirectory,
            async work(client, actor, query) {
                const pid = (await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
                started(pid);
                return readOkrWork(client, actor, query);
            },
        }, now);
        const deleting = await db.owner.connect();
        try {
            await deleting.query('BEGIN');
            await deleting.query('SELECT id FROM boss.tasks WHERE id=$1 FOR UPDATE', [work]);
            const unlink = concurrent.unlinkWork(staff, h.task.id, work, { version: 2 });
            void unlink.catch(() => {});
            const pid = await sourceRead;
            let blocked = false;
            for (let attempt = 0; attempt < 100; attempt++) {
                const activity = (await db.owner.query<{ wait_event_type: string | null }>('SELECT wait_event_type FROM pg_stat_activity WHERE pid=$1', [pid])).rows[0];
                if (activity?.wait_event_type === 'Lock') { blocked = true; break; }
                await new Promise(resolve => setTimeout(resolve, 20));
            }
            expect(blocked).toBe(true);
            const remove = (async () => { await deleting.query('DELETE FROM boss.tasks WHERE id=$1', [work]); await deleting.query('COMMIT'); })();
            const outcomes = await Promise.allSettled([remove, unlink]);
            expect(outcomes[0]).toMatchObject({ status: 'fulfilled' });
            expect(outcomes[1]).toMatchObject({ status: 'rejected', reason: { code: 'NOT_FOUND' } });
            expect((await read(staff)).workLinks.some(link => link.work.id === work)).toBe(false);
        } finally {
            await deleting.query('ROLLBACK');
            deleting.release();
        }
    });
    it('retains only the two necessary ancestor paths after a personal goal loses direct parent access', async () => {
        const company = await service.createObjective(boss, { requestId: randomUUID(), title: '路径公司目标', level: 'company', departmentId: null, ownerId: boss.memberId, period: '2026 Q4', firstKeyResult: { title: '公司路径结果', ownerId: boss.memberId, mode: 'up', unit: '项', baseline: 0, target: 10 } });
        const companyKr = (await read()).keyResults.find(k => k.objectiveId === company.id)!;
        const team = await service.createObjective(boss, { requestId: randomUUID(), title: '路径部门目标', level: 'team', departmentId: department, ownerId: lead.memberId, period: '2026 Q4', alignedKrId: companyKr.id, firstKeyResult: { title: '部门路径结果', ownerId: staff.memberId, mode: 'up', unit: '项', baseline: 0, target: 5 } });
        const teamKr = (await read()).keyResults.find(k => k.objectiveId === team.id)!;
        const own = await service.createObjective(staff, { requestId: randomUUID(), title: '路径个人目标', level: 'personal', departmentId: department, ownerId: staff.memberId, period: '2026 Q4', alignedKrId: teamKr.id });
        await service.updateKeyResult(boss, teamKr.id, { version: 1, ownerId: lead.memberId });
        const s = await read(staff);
        expect(s.objectives.find(o => o.id === own.id)?.summaryOnly).toBe(false);
        expect(s.objectives.find(o => o.id === team.id)).toMatchObject({ summaryOnly: true, progress: null });
        expect(s.objectives.find(o => o.id === company.id)).toMatchObject({ summaryOnly: true, progress: null });
        expect(s.keyResults.map(k => k.id)).toEqual(expect.arrayContaining([teamKr.id, companyKr.id]));
        expect(s.projects.some(p => p.krId === companyKr.id || p.krId === teamKr.id)).toBe(false);
    });
    it('deduplicates child creation and rejects cross-parent request replay or invalid structural edits', async () => {
        const h = await hierarchy();
        const keyInput = { requestId: randomUUID(), title: '幂等结果', ownerId: boss.memberId, mode: 'up', unit: '项', baseline: 0, target: 4 };
        const key = await service.createKeyResult(boss, h.objective.id, keyInput);
        expect(await service.createKeyResult(boss, h.objective.id, keyInput)).toEqual(key);
        const other = await service.createObjective(boss, { requestId: randomUUID(), title: '其他目标', level: 'company', departmentId: null, ownerId: boss.memberId, period: '2026 Q4' });
        await expect(service.createKeyResult(boss, other.id, keyInput)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
        const projectInput = { requestId: randomUUID(), title: '幂等子项目', krId: key.id, departmentId: department, ownerId: lead.memberId, startDate: '2026-11-02', endDate: '2026-11-27' };
        const p = await service.createProject(boss, projectInput);
        expect(await service.createProject(boss, projectInput)).toEqual(p);
        const taskInput = { requestId: randomUUID(), projectId: p.id, title: '幂等子任务', assigneeId: lead.memberId, kind: 'task', startDate: '2026-11-03', endDate: '2026-11-05' };
        const t = await service.createTask(lead, taskInput);
        expect(await service.createTask(lead, taskInput)).toEqual(t);
        await expect(service.createTask(lead, { ...taskInput, requestId: randomUUID(), dependencyIds: [h.task.id] })).rejects.toMatchObject({ code: 'VALIDATION' });
        await expect(service.createTask(lead, { ...taskInput, requestId: randomUUID(), kind: 'milestone' })).rejects.toMatchObject({ code: 'VALIDATION' });
        await expect(service.createTask(lead, { ...taskInput, requestId: randomUUID(), assigneeId: disabled })).rejects.toMatchObject({ code: 'VALIDATION' });
        await expect(service.updateKeyResult(boss, key.id, { version: 1 })).rejects.toMatchObject({ code: 'VALIDATION' });
        await expect(service.updateProject(lead, p.id, { version: 1, endDate: '2026-10-01' })).rejects.toMatchObject({ code: 'VALIDATION' });
        await expect(service.updateProject(staff, p.id, { version: 1, title: '不可见' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
        await expect(service.updateObjective(staff, h.objective.id, { version: 1, title: '参与人无管理权' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    });
    it('preserves an explicit cancellation of a completed task and removes it from progress aggregation', async () => {
        const h = await hierarchy();
        await service.updateTask(lead, h.task.id, { version: 1, status: 'done' });
        await service.updateTask(lead, h.task.id, { version: 2, status: 'cancelled', progress: 100 });
        const s = await read();
        expect(s.tasks.find(t => t.id === h.task.id)).toMatchObject({ status: 'cancelled', progress: 100 });
        expect(s.projects.find(p => p.id === h.project.id)?.progress).toBeNull();
    });
    it('edits KR metadata, computes decreasing and delivery metrics, and validates input', async () => {
        const h = await hierarchy();
        await expect(service.createKeyResult(staff, h.objective.id, { requestId: randomUUID(), title: '越权', ownerId: staff.memberId, mode: 'up', unit: '项', baseline: 0, target: 1 })).rejects.toMatchObject({ code: 'FORBIDDEN' });
        await expect(service.createKeyResult(boss, h.objective.id, { requestId: randomUUID(), title: '分母为零', ownerId: lead.memberId, mode: 'up', unit: '项', baseline: 1, target: 1 })).rejects.toMatchObject({ code: 'VALIDATION' });
        await expect(service.createKeyResult(boss, h.objective.id, { requestId: randomUUID(), title: '超精度', ownerId: lead.memberId, mode: 'up', unit: '项', baseline: 0, target: 1e-8 })).rejects.toMatchObject({ code: 'VALIDATION' });
        await service.updateKeyResult(boss, h.keyResult.id, { version: 1, title: '缩短周期', mode: 'down', baseline: 10, target: 5, unit: '天', ownerId: lead.memberId });
        await service.checkIn(lead, h.keyResult.id, { version: 2, current: 6, localDate: '2026-11-14', health: 'risk', note: '周期改善' });
        await expect(service.checkIn(lead, h.keyResult.id, { version: 3, current: 7, localDate: '2026-11-15' })).rejects.toMatchObject({ code: 'VALIDATION' });
        expect((await read()).keyResults.find(k => k.id === h.keyResult.id)).toMatchObject({ progress: 80, health: 'risk', updatedDate: '2026-11-14' });
        await expect(service.updateKeyResult(staff, h.keyResult.id, { version: 3, title: '越权' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
        const delivery = await service.createKeyResult(boss, h.objective.id, { requestId: randomUUID(), title: '交付模板', ownerId: lead.memberId, mode: 'delivery', unit: '', baseline: 0, target: 1 });
        await expect(service.checkIn(lead, delivery.id, { version: 1, current: 0.5, localDate: '2026-11-14' })).rejects.toMatchObject({ code: 'VALIDATION' });
        await service.checkIn(lead, delivery.id, { version: 1, current: 1, localDate: '2026-11-14' });
        expect((await read()).objectives.find(o => o.id === h.objective.id)?.progress).toBe(90);
        const boundary = new OkrService(db.runtime, { directory: readOkrDirectory, work: readOkrWork }, () => new Date('2026-11-14T16:01:00Z'));
        await boundary.checkIn(lead, delivery.id, { version: 2, current: 1, localDate: '2026-11-15' });
        await expect(boundary.checkIn(lead, delivery.id, { version: 3, current: 1, localDate: '2026-11-16' })).rejects.toMatchObject({ code: 'VALIDATION' });
    });
    it('aligns company, department and personal objectives and prevents wrong-period or reverse alignment', async () => {
        const h = await hierarchy();
        const team = await service.createObjective(lead, { requestId: randomUUID(), title: '部门交付', level: 'team', departmentId: department, ownerId: lead.memberId, period: '2026 Q4', alignedKrId: h.keyResult.id, firstKeyResult: { title: '部门结果', ownerId: staff.memberId, mode: 'up', unit: '份', baseline: 0, target: 5 } });
        const key = (await read(lead)).keyResults.find(k => k.objectiveId === team.id)!;
        const own = await service.createObjective(staff, { requestId: randomUUID(), title: '我的交付', level: 'personal', departmentId: department, ownerId: staff.memberId, period: '2026 Q4', alignedKrId: key.id });
        expect((await read(staff)).objectives.find(o => o.id === team.id)?.summaryOnly).toBe(true);
        const base = { requestId: randomUUID(), title: '目标', level: 'team', departmentId: department, ownerId: lead.memberId, period: '2027 Q1', alignedKrId: h.keyResult.id };
        await expect(service.createObjective(lead, base)).rejects.toMatchObject({ code: 'VALIDATION' });
        await expect(service.updateObjective(lead, team.id, { version: 1, alignedKrId: key.id })).rejects.toMatchObject({ code: 'VALIDATION' });
        await service.updateObjective(staff, own.id, { version: 1, title: '调整我的交付', health: 'risk', alignedKrId: null });
        await expect(service.updateObjective(staff, own.id, { version: 2, ownerId: lead.memberId })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    });
    it('freezes closed goals while existing project execution continues, and enforces lifecycle transitions', async () => {
        const h = await hierarchy();
        const empty = await service.createObjective(boss, { requestId: randomUUID(), title: '草稿', level: 'company', departmentId: null, ownerId: boss.memberId, period: '2027 Q1' });
        await expect(service.updateObjective(boss, empty.id, { version: 1, status: 'active' })).rejects.toMatchObject({ code: 'VALIDATION' });
        await expect(service.updateObjective(boss, h.objective.id, { version: 1, status: 'archived' })).rejects.toMatchObject({ code: 'VALIDATION' });
        await service.updateObjective(boss, h.objective.id, { version: 1, status: 'closed' });
        await expect(service.updateObjective(boss, h.objective.id, { version: 2, title: '冻结后改正文' })).rejects.toMatchObject({ code: 'VALIDATION' });
        await expect(service.createKeyResult(boss, h.objective.id, { requestId: randomUUID(), title: '冻结后新增', ownerId: lead.memberId, mode: 'up', unit: '项', baseline: 0, target: 1 })).rejects.toMatchObject({ code: 'VALIDATION' });
        await expect(service.updateTask(lead, h.task.id, { version: 1, title: '冻结后改期' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
        await service.updateTask(staff, h.task.id, { version: 1, progress: 50, status: 'doing' });
        await expect(service.checkIn(lead, h.keyResult.id, { version: 1, current: 1, localDate: '2026-11-14' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
        await service.updateObjective(boss, h.objective.id, { version: 2, status: 'archived' });
        await expect(service.updateObjective(boss, h.objective.id, { version: 3, status: 'active' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    });
    it('updates projects and members and checks date and completion constraints', async () => {
        const h = await hierarchy();
        await expect(service.updateProject(lead, h.project.id, { version: 1, startDate: '2026-11-15' })).rejects.toMatchObject({ code: 'VALIDATION' });
        await expect(service.updateProject(lead, h.project.id, { version: 1, status: 'completed' })).rejects.toMatchObject({ code: 'VALIDATION' });
        await service.updateProject(lead, h.project.id, { version: 1, title: '调整项目', description: '交付说明', health: 'risk', status: 'active', startDate: '2026-11-01', endDate: '2026-11-30' });
        await service.updateMembers(boss, h.project.id, { version: 2, memberIds: [staff.memberId, agent, outsider.memberId] });
        expect((await read(outsider)).projects.find(p => p.id === h.project.id)?.canManage).toBe(false);
        await service.updateTask(lead, h.task.id, { version: 1, progress: 100 });
        for (const status of ['doing', 'blocked', 'todo'])
            await expect(service.updateTask(lead, h.task.id, { version: 2, status })).rejects.toMatchObject({ code: 'VALIDATION' });
        await service.updateProject(lead, h.project.id, { version: 3, status: 'completed' });
        await expect(service.createTask(lead, { requestId: randomUUID(), title: '完成后新增', projectId: h.project.id, assigneeId: staff.memberId, kind: 'task', startDate: '2026-11-15', endDate: '2026-11-16' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
        await service.updateProject(lead, h.project.id, { version: 4, status: 'active' });
        await service.updateTask(lead, h.task.id, { version: 2, progress: 25 });
        expect((await read()).tasks.find(t => t.id === h.task.id)).toMatchObject({ status: 'doing', progress: 25 });
        await service.updateProject(boss, h.project.id, { version: 5, departmentId: otherDepartment, ownerId: outsider.memberId });
        await service.updateProject(boss, h.project.id, { version: 6, status: 'cancelled' });
        await expect(service.updateTask(boss, h.task.id, { version: 3, progress: 100 })).rejects.toMatchObject({ code: 'FORBIDDEN' });
        await expect(service.updateProject(boss, h.project.id, { version: 7, status: 'active' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    });
    it('validates milestones, scope and dependency cycles under concurrent edits', async () => {
        const h = await hierarchy();
        const input = { requestId: randomUUID(), projectId: h.project.id, title: '验收', assigneeId: lead.memberId, kind: 'milestone', startDate: '2026-11-27', endDate: '2026-11-27' };
        const milestone = await service.createTask(lead, input);
        await expect(service.createTask(lead, { ...input, requestId: randomUUID(), endDate: '2026-11-26' })).rejects.toMatchObject({ code: 'VALIDATION' });
        await expect(service.updateTask(lead, milestone.id, { version: 1, progress: 50 })).rejects.toMatchObject({ code: 'VALIDATION' });
        await expect(service.updateTask(lead, milestone.id, { version: 1, dependencyIds: [milestone.id] })).rejects.toMatchObject({ code: 'VALIDATION' });
        const results = await Promise.allSettled([service.updateTask(lead, milestone.id, { version: 1, dependencyIds: [h.task.id] }), service.updateTask(lead, h.task.id, { version: 1, dependencyIds: [milestone.id] })]);
        expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
        expect(results.find(r => r.status === 'rejected')).toMatchObject({ reason: { code: 'VALIDATION' } });
        const state = await read(), a = state.tasks.find(t => t.id === milestone.id)!, b = state.tasks.find(t => t.id === h.task.id)!, predecessor = a.dependencyIds.length ? b : a;
        await expect(service.updateTask(lead, predecessor.id, { version: predecessor.version, status: 'cancelled' })).rejects.toMatchObject({ code: 'VALIDATION' });
        await service.updateTask(lead, a.id, { version: a.version, dependencyIds: [] });
        const latest = (await read()).tasks.find(t => t.id === b.id)!;
        await service.updateTask(lead, b.id, { version: latest.version, dependencyIds: [], status: 'blocked', note: '待协调' });
        await expect(service.updateTask(lead, b.id, { version: latest.version + 1, startDate: '2026-10-01' })).rejects.toMatchObject({ code: 'VALIDATION' });
        await expect(service.updateTask(lead, b.id, { version: latest.version + 1, assigneeId: outsider.memberId })).rejects.toMatchObject({ code: 'VALIDATION' });
    });
    it('guards public work links and immediately hides private titles, identifiers, evidence and history', async () => {
        const h = await hierarchy();
        const work = (await db.owner.query<{
            id: string;
        }>(`INSERT INTO boss.tasks(org_id,member_id,local_date,group_key,title,project,status,origin,started_at,ended_at) VALUES($1,$2,'2026-11-14',$3,'独立公开工作证据','交付','doing','edited','2026-11-14T01:00:00Z','2026-11-14T02:00:00Z') RETURNING id`, [org, staff.memberId, randomUUID()])).rows[0]!.id;
        expect((await service.candidates(staff, h.task.id)).some(w => w.id === work)).toBe(true);
        await service.linkWork(staff, h.task.id, { version: 1, workTaskId: work });
        expect((await read(staff)).workLinks.some(l => l.taskId === h.task.id && l.work.id === work)).toBe(true);
        expect(await service.linkWork(staff, h.task.id, { version: 2, workTaskId: work })).toEqual({ id: h.task.id, version: 2 });
        await expect(service.linkWork(outsider, h.task.id, { version: 2, workTaskId: work })).rejects.toMatchObject({ code: 'NOT_FOUND' });
        await db.owner.query('UPDATE boss.tasks SET private=true WHERE id=$1', [work]);
        expect((await service.candidates(staff, h.task.id, { q: '独立公开' })).some(w => w.id === work)).toBe(false);
        const hidden = await read(boss);
        expect(hidden.workLinks.some(l => l.work.id === work)).toBe(false);
        expect(hidden.updates.some(u => u.targetId === h.task.id && u.summary.includes('关联工作'))).toBe(false);
        expect(JSON.stringify(hidden)).not.toContain('独立公开工作证据');
        expect(JSON.stringify(hidden)).not.toContain(work);
        await expect(service.linkWork(boss, h.task.id, { version: 2, workTaskId: work })).rejects.toMatchObject({ code: 'NOT_FOUND' });
        await db.owner.query('UPDATE boss.tasks SET private=false WHERE id=$1', [work]);
        await service.unlinkWork(staff, h.task.id, work, { version: 2 });
        expect((await read(staff)).workLinks.some(l => l.work.id === work)).toBe(false);
        await expect(service.unlinkWork(staff, h.task.id, work, { version: 3 })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    });
});
