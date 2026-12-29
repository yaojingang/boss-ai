import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AuthService } from '../../authn/src/auth-service.js';
import { startTestDatabase, type TestDatabase } from '../../database/tests/postgres.js';
import { DomainError } from '../src/errors.js';
import { MemberService } from '../src/members.js';

let database: TestDatabase;
let service: MemberService;
let auth: AuthService;
let orgId: string;
let otherOrgId: string;
let otherOrgMember: string;
let adminId: string;
let leadId: string;
let staffId: string;
let outsiderId: string;
let research: string;
let sales: string;

async function sql<T extends Record<string, unknown>>(text: string, values: unknown[] = []): Promise<T[]> {
  return (await database.owner.query<T>(text, values)).rows;
}

const actor = async (memberId: string) => {
  const loaded = await service.loadActor(orgId, memberId);
  if (!loaded) throw new Error('actor not loaded');
  return loaded;
};

const code = async (work: Promise<unknown>) => {
  try {
    await work;
    return 'OK';
  } catch (error) {
    if (error instanceof DomainError) return error.code;
    throw error;
  }
};

beforeAll(async () => {
  database = await startTestDatabase();
  auth = new AuthService(database.auth);
  service = new MemberService(database.runtime, auth);
  const ids = async (text: string, values: unknown[] = []) => (await sql<{ id: string }>(text, values)).map(row => row.id) as [string, string];
  [orgId, otherOrgId] = await ids("INSERT INTO boss.orgs (name) VALUES ('甲组织'), ('乙组织') RETURNING id");
  [research, sales] = await ids("INSERT INTO boss.departments (org_id, name) VALUES ($1, '研发部'), ($1, '销售部') RETURNING id", [orgId]);
  // 逐条插入，保证创建时间有先后，名单顺序稳定。
  const insert = async (name: string, email: string, department: string | null) =>
    (await sql<{ id: string }>("INSERT INTO boss.members (org_id, kind, name, email, department_id) VALUES ($1, 'human', $2, $3, $4) RETURNING id", [orgId, name, email, department]))[0]!.id;
  adminId = await insert('管理员', 'admin@example.com', null);
  leadId = await insert('研发负责人', 'lead@example.com', research);
  staffId = await insert('研发员工', 'staff@example.com', research);
  outsiderId = await insert('销售员工', 'sales@example.com', sales);
  [otherOrgMember] = await ids("INSERT INTO boss.members (org_id, kind, name) VALUES ($1, 'human', '外部成员') RETURNING id", [otherOrgId]);
  await sql("INSERT INTO boss.grants (org_id, member_id, role_code, scope_kind) VALUES ($1, $2, 'system_admin', 'org')", [orgId, adminId]);
  await sql("INSERT INTO boss.grants (org_id, member_id, role_code, scope_kind, department_id) VALUES ($1, $2, 'department_lead', 'department', $3)", [orgId, leadId, research]);
  await sql("INSERT INTO boss.grants (org_id, member_id, role_code, scope_kind, valid_until) VALUES ($1, $2, 'boss', 'org', now() - interval '1 day')", [orgId, staffId]);
});

afterAll(async () => {
  await database?.close();
});

describe('loadActor', () => {
  it('loads active grants and ignores expired ones', async () => {
    expect((await actor(adminId)).grants).toEqual([{ role: 'system_admin', scope: { kind: 'org' } }]);
    expect((await actor(leadId)).grants).toEqual([{ role: 'department_lead', scope: { kind: 'department', departmentId: research } }]);
    expect((await actor(staffId)).grants).toEqual([]);
  });

  it('returns null for members of another organization', async () => {
    expect(await service.loadActor(orgId, otherOrgMember)).toBeNull();
  });
});

describe('listMembers', () => {
  it('shows everyone to the system administrator, with account status', async () => {
    const page = await service.listMembers(await actor(adminId), { limit: 50 });
    expect(page.items.map(member => member.name)).toEqual(['管理员', '研发负责人', '研发员工', '销售员工']);
    expect(page.items[0]!.account).toBe('none');
    expect(page.items[0]!.roles).toEqual(['system_admin']);
  });

  it('limits a department lead to the department plus themselves, without account details', async () => {
    const page = await service.listMembers(await actor(leadId), { limit: 50 });
    expect(page.items.map(member => member.name)).toEqual(['研发负责人', '研发员工']);
    expect(page.items[0]!.account).toBeNull();
  });

  it('limits an employee to themselves', async () => {
    expect((await service.listMembers(await actor(outsiderId), { limit: 50 })).items.map(member => member.name)).toEqual(['销售员工']);
  });

  it('filters by name or email and pages with a cursor', async () => {
    const admin = await actor(adminId);
    expect((await service.listMembers(admin, { q: '研发', limit: 50 })).items).toHaveLength(2);
    expect((await service.listMembers(admin, { q: 'SALES@', limit: 50 })).items.map(member => member.name)).toEqual(['销售员工']);
    expect((await service.listMembers(admin, { q: '100%_', limit: 50 })).items).toEqual([]);
    const first = await service.listMembers(admin, { limit: 3 });
    expect(first.items).toHaveLength(3);
    const second = await service.listMembers(admin, { limit: 3, cursor: first.nextCursor! });
    expect(second.items.map(member => member.name)).toEqual(['销售员工']);
    expect(second.nextCursor).toBeNull();
    expect(await code(service.listMembers(admin, { limit: 3, cursor: 'garbage' }))).toBe('VALIDATION');
  });
});

describe('member management', () => {
  it('lets the system administrator create a member with a login and records an audit event', async () => {
    const admin = await actor(adminId);
    const created = await service.createMember(admin, { kind: 'human', name: '新同事', email: 'new@example.com', departmentId: research, password: 'first password 1' });
    expect(created).toMatchObject({ name: '新同事', department: { id: research, name: '研发部' }, account: { status: 'active' } });
    expect((await auth.login('new@example.com', 'first password 1')).ok).toBe(true);
    const audit = await sql<{ action: string; actor_member_id: string }>('SELECT action, actor_member_id FROM boss.audit_events WHERE target_id = $1', [created.id]);
    expect(audit).toEqual([{ action: 'member.created', actor_member_id: adminId }]);
  });

  it('creates agent members under an owner', async () => {
    const agent = await service.createMember(await actor(adminId), { kind: 'agent', name: '巡检 Agent', ownerMemberId: leadId, departmentId: research });
    expect(agent).toMatchObject({ kind: 'agent', owner: { id: leadId, name: '研发负责人' }, account: 'none' });
  });

  it('rejects members without the management permission', async () => {
    expect(await code(service.createMember(await actor(leadId), { kind: 'human', name: '越权' }))).toBe('FORBIDDEN');
    expect(await code(service.updateMember(await actor(leadId), staffId, { name: '改名' }))).toBe('FORBIDDEN');
  });

  it('hides members outside the reach as not found', async () => {
    expect(await code(service.updateMember(await actor(adminId), otherOrgMember, { name: '改名' }))).toBe('NOT_FOUND');
    expect(await code(service.updateMember(await actor(leadId), outsiderId, { name: '改名' }))).toBe('NOT_FOUND');
    expect(await code(service.createMember(await actor(adminId), { kind: 'human', name: '错部门', departmentId: '00000000-0000-4000-8000-000000000000' }))).toBe('NOT_FOUND');
  });

  it('rejects an email already used by another login', async () => {
    expect(await code(service.createMember(await actor(adminId), { kind: 'human', name: '重复', email: 'NEW@example.com', password: 'another password' }))).toBe('EMAIL_TAKEN');
  });

  it('disables a member, revokes their sessions and blocks disabling yourself', async () => {
    const admin = await actor(adminId);
    await auth.setPassword({ orgId, memberId: staffId, email: 'staff@example.com' }, 'staff password 1');
    const login = await auth.login('staff@example.com', 'staff password 1');
    if (!login.ok) throw new Error('login failed');
    const updated = await service.updateMember(admin, staffId, { status: 'disabled' });
    expect(updated).toMatchObject({ status: 'disabled', account: { status: 'disabled' } });
    expect(await auth.authenticate(login.sessionToken)).toBeNull();
    expect(await service.loadActor(orgId, staffId)).toBeNull();
    expect(await code(service.updateMember(admin, adminId, { status: 'disabled' }))).toBe('CANNOT_DISABLE_SELF');
    await service.updateMember(admin, staffId, { status: 'active' });
  });

  it('resets a password for a member with an email', async () => {
    const admin = await actor(adminId);
    await service.setPassword(admin, outsiderId, 'sales password 1');
    expect((await auth.login('sales@example.com', 'sales password 1')).ok).toBe(true);
    const agent = (await service.listMembers(admin, { q: '巡检', limit: 5 })).items[0]!;
    expect(await code(service.setPassword(admin, agent.id, 'agent password 1'))).toBe('EMAIL_REQUIRED_FOR_LOGIN');
  });
});

describe('departments and grants', () => {
  it('filters department counts to the same member visibility as the member list', async () => {
    expect((await service.listDepartments(await actor(outsiderId))).map(row => [row.name, row.memberCount])).toEqual([['销售部', 1]]);
    expect((await service.listDepartments(await actor(staffId))).map(row => [row.name, row.memberCount])).toEqual([['研发部', 1]]);
    expect((await service.listDepartments(await actor(leadId))).map(row => [row.name, row.memberCount])).toEqual([['研发部', 4]]);
  });

  it('serializes concurrent administrator removal and keeps an active administrator', async () => {
    for (const mixed of [false, true]) {
      const org = (await sql<{ id: string }>("INSERT INTO boss.orgs(name) VALUES('Admin race') RETURNING id"))[0]!.id;
      const ids = (await sql<{ id: string }>("INSERT INTO boss.members(org_id,kind,name) VALUES($1,'human','A'),($1,'human','B') RETURNING id", [org])).map(row => row.id);
      const grants = await sql<{ id: string; member_id: string }>("INSERT INTO boss.grants(org_id,member_id,role_code,scope_kind) SELECT $1,id,'system_admin','org' FROM boss.members WHERE org_id=$1 RETURNING id,member_id", [org]);
      const racing = new MemberService({ async connect() {
        const client = await database.runtime.connect();
        return new Proxy(client, { get(target, key) {
          if (key === 'query') return async (text: string, params?: unknown[]) => {
            const result = await target.query(text, params);
            // 旧实现分别锁各自的授权，在更新前让两个校验快照都完成。
            if (text.includes("WHERE g.role_code = 'system_admin'")) await new Promise(resolve => setTimeout(resolve, 150));
            return result;
          };
          const value = Reflect.get(target, key);
          return typeof value === 'function' ? value.bind(target) : value;
        } });
      } }, auth);
      const a = (await racing.loadActor(org, ids[0]!))!;
      const b = (await racing.loadActor(org, ids[1]!))!;
      const results = await Promise.all([
        code(racing.updateMember(a, b.memberId, { status: 'disabled' })),
        code(mixed ? racing.revokeGrant(b, grants.find(row => row.member_id === a.memberId)!.id) : racing.updateMember(b, a.memberId, { status: 'disabled' })),
      ]);
      expect(results.sort()).toEqual(['LAST_ADMIN', 'OK']);
      const active = await sql<{ count: number }>("SELECT count(*)::int AS count FROM boss.grants g JOIN boss.members m ON m.org_id=g.org_id AND m.id=g.member_id WHERE g.org_id=$1 AND g.role_code='system_admin' AND g.revoked_at IS NULL AND m.status='active'", [org]);
      expect(active[0]!.count).toBe(1);
      await sql('DELETE FROM boss.audit_events WHERE org_id=$1', [org]);
    }
  });

  it('creates departments and counts members', async () => {
    const admin = await actor(adminId);
    await service.createDepartment(admin, { name: '交付部' });
    const departments = await service.listDepartments(admin);
    expect(departments.map(department => [department.name, department.memberCount])).toEqual([['交付部', 0], ['研发部', 4], ['销售部', 1]]);
    expect(await code(service.createDepartment(await actor(leadId), { name: '越权部' }))).toBe('FORBIDDEN');
  });

  it('grants and revokes roles with audit events', async () => {
    const admin = await actor(adminId);
    const grant = await service.createGrant(admin, outsiderId, { role: 'department_lead', departmentId: sales });
    expect(grant).toMatchObject({ role: 'department_lead', department: { id: sales, name: '销售部' } });
    expect((await actor(outsiderId)).grants).toEqual([{ role: 'department_lead', scope: { kind: 'department', departmentId: sales } }]);
    await service.revokeGrant(admin, grant.id);
    expect((await actor(outsiderId)).grants).toEqual([]);
    const actions = await sql<{ action: string }>("SELECT action FROM boss.audit_events WHERE target_kind = 'grant' ORDER BY occurred_at");
    expect(actions.map(row => row.action)).toEqual(['grant.created', 'grant.revoked']);
  });

  it('keeps at least one system administrator', async () => {
    const admin = await actor(adminId);
    const [only] = await service.listGrants(admin, adminId);
    expect(await code(service.revokeGrant(admin, only!.id))).toBe('LAST_ADMIN');
    expect(await code(service.createGrant(await actor(leadId), leadId, { role: 'boss' }))).toBe('FORBIDDEN');
  });
});

describe('profile', () => {
  it('describes the signed-in member including managed departments', async () => {
    const profile = await service.profile(await actor(leadId));
    expect(profile).toMatchObject({
      member: { id: leadId, name: '研发负责人' },
      department: { id: research, name: '研发部' },
      managedDepartments: [{ id: research, name: '研发部' }],
      org: { id: orgId, name: '甲组织', timezone: 'Asia/Shanghai' },
      roles: ['employee', 'department_lead'],
    });
    expect(profile.permissions).toContain('boss.team.view');
    expect(profile.permissions).not.toContain('boss.members.manage');

    const staffProfile = await service.profile(await actor(staffId));
    expect(staffProfile).toMatchObject({
      member: { id: staffId, name: '研发员工' },
      department: { id: research, name: '研发部' },
      managedDepartments: [],
      roles: ['employee'],
    });
  });
});
