import type { PoolClient } from 'pg';
import type { z } from 'zod';
import type { AuthService } from '../../authn/src/auth-service.js';
import { GRANTED_ROLES, permissionsOf, reachFor, ROLES, type Actor, type ActorGrant, type GrantedRole } from '../../authz/src/index.js';
import {
  createDepartmentSchema, createGrantSchema, createMemberSchema, setPasswordSchema, updateMemberSchema,
  type DepartmentView, type GrantView, type ListMembersQuery, type MemberView, type MeView, type Page,
} from '../../contracts/src/members.js';
import { withOrgTransaction, type ConnectionPool } from '../../database/src/transactions.js';
import { fail } from './errors.js';

type AccountPort = Pick<AuthService, 'emailTaken' | 'setPassword' | 'setAccountStatus' | 'accountsFor'> & Partial<Pick<AuthService, 'deleteUnusedAccount'>>;
type CliTokenPort = { revokeAllForMember(memberId: string, exceptId?: string): Promise<void> };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ACTIVE_GRANT = 'g.revoked_at IS NULL AND (g.valid_until IS NULL OR g.valid_until > now())';

/** 全部指向 boss.members 的业务表外键检查（删 boss_auth.accounts 前必须逐一确认零记录）。 */
export const MEMBER_HISTORY_TABLES = [
  'members', 'grants', 'audit_events', 'devices', 'ai_sessions', 'usage_records', 'usage_daily',
  'tasks', 'value_assessments', 'daily_digests', 'push_outbox', 'budget_policies', 'member_channels',
  'activity_events', 'value_models', 'member_identities', 'artifacts', 'evidence_refreshes',
  'assessment_reviews', 'reassessment_runs', 'skills', 'task_report_receipts', 'skill_runs',
  'price_books', 'liekan_calls', 'system_usage', 'okr_objectives', 'okr_key_results', 'okr_projects',
  'okr_project_members', 'okr_tasks', 'okr_work_links', 'okr_updates', 'site_settings', 'web_releases',
  'ai_workbenches', 'llm_settings',
] as const;

const MEMBER_HISTORY_CHECKS = [
  'SELECT 1 FROM boss.members WHERE owner_member_id = $1 LIMIT 1',
  'SELECT 1 FROM boss.grants WHERE member_id = $1 OR created_by = $1 LIMIT 1',
  'SELECT 1 FROM boss.audit_events WHERE actor_member_id = $1 LIMIT 1',
  'SELECT 1 FROM boss.devices WHERE member_id = $1 LIMIT 1',
  'SELECT 1 FROM boss.ai_sessions WHERE member_id = $1 LIMIT 1',
  'SELECT 1 FROM boss.usage_records WHERE member_id = $1 LIMIT 1',
  'SELECT 1 FROM boss.usage_daily WHERE member_id = $1 LIMIT 1',
  'SELECT 1 FROM boss.tasks WHERE member_id = $1 LIMIT 1',
  'SELECT 1 FROM boss.value_assessments WHERE reviewed_by = $1 LIMIT 1',
  'SELECT 1 FROM boss.daily_digests WHERE member_id = $1 LIMIT 1',
  'SELECT 1 FROM boss.push_outbox WHERE created_by = $1 OR recipient_member_id = $1 LIMIT 1',
  'SELECT 1 FROM boss.budget_policies WHERE updated_by = $1 LIMIT 1',
  'SELECT 1 FROM boss.member_channels WHERE member_id = $1 LIMIT 1',
  'SELECT 1 FROM boss.activity_events WHERE member_id = $1 LIMIT 1',
  'SELECT 1 FROM boss.value_models WHERE created_by = $1 LIMIT 1',
  'SELECT 1 FROM boss.member_identities WHERE member_id = $1 LIMIT 1',
  'SELECT 1 FROM boss.artifacts WHERE member_id = $1 LIMIT 1',
  'SELECT 1 FROM boss.evidence_refreshes WHERE member_id = $1 LIMIT 1',
  'SELECT 1 FROM boss.assessment_reviews WHERE reviewer_id = $1 LIMIT 1',
  'SELECT 1 FROM boss.reassessment_runs WHERE requester_id = $1 LIMIT 1',
  'SELECT 1 FROM boss.skills WHERE owner_member_id = $1 LIMIT 1',
  'SELECT 1 FROM boss.task_report_receipts WHERE member_id = $1 LIMIT 1',
  'SELECT 1 FROM boss.skill_runs WHERE member_id = $1 LIMIT 1',
  'SELECT 1 FROM boss.price_books WHERE created_by = $1 LIMIT 1',
  'SELECT 1 FROM boss.liekan_calls WHERE member_id = $1 LIMIT 1',
  'SELECT 1 FROM boss.system_usage WHERE member_id = $1 LIMIT 1',
  'SELECT 1 FROM boss.okr_objectives WHERE owner_id = $1 OR created_by = $1 LIMIT 1',
  'SELECT 1 FROM boss.okr_key_results WHERE owner_id = $1 OR created_by = $1 LIMIT 1',
  'SELECT 1 FROM boss.okr_projects WHERE owner_id = $1 OR created_by = $1 LIMIT 1',
  'SELECT 1 FROM boss.okr_project_members WHERE member_id = $1 LIMIT 1',
  'SELECT 1 FROM boss.okr_tasks WHERE assignee_id = $1 OR created_by = $1 LIMIT 1',
  'SELECT 1 FROM boss.okr_work_links WHERE created_by = $1 LIMIT 1',
  'SELECT 1 FROM boss.okr_updates WHERE actor_id = $1 LIMIT 1',
  'SELECT 1 FROM boss.site_settings WHERE updated_by = $1 LIMIT 1',
  'SELECT 1 FROM boss.web_releases WHERE published_by = $1 OR promoted_by = $1 LIMIT 1',
  'SELECT 1 FROM boss.ai_workbenches WHERE created_by = $1 LIMIT 1',
  'SELECT 1 FROM boss.llm_settings WHERE updated_by = $1 LIMIT 1',
] as const;

const MEMBER_SELECT = `
  SELECT m.id, m.kind, m.name, m.email, m.status,
         to_char(m.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_at,
         d.id AS department_id, d.name AS department_name,
         o.id AS owner_id, o.name AS owner_name,
         coalesce((SELECT array_agg(DISTINCT g.role_code) FROM boss.grants g
                    WHERE g.org_id = m.org_id AND g.member_id = m.id AND ${ACTIVE_GRANT}), '{}') AS roles
    FROM boss.members m
    LEFT JOIN boss.departments d ON d.org_id = m.org_id AND d.id = m.department_id
    LEFT JOIN boss.members o ON o.org_id = m.org_id AND o.id = m.owner_member_id`;

interface MemberRow {
  id: string;
  kind: 'human' | 'agent';
  name: string;
  email: string | null;
  status: 'active' | 'disabled';
  cursor_at: string;
  department_id: string | null;
  department_name: string | null;
  owner_id: string | null;
  owner_name: string | null;
  roles: GrantedRole[];
}

function parse<T extends z.ZodType>(schema: T, input: unknown): z.infer<T> {
  const result = schema.safeParse(input);
  if (!result.success) throw fail('VALIDATION', result.error.issues.map(issue => ({ path: issue.path.join('.'), message: issue.message })));
  return result.data;
}

const canManage = (actor: Actor) => reachFor(actor, 'boss.members.manage').kind === 'org';

/** 成员名单的可见范围：系统管理员与老板看全组织；部门负责人看本部门；所有人都能看到自己。 */
function visibility(actor: Actor, params: unknown[]): string {
  const team = reachFor(actor, 'boss.team.view');
  if (canManage(actor) || team.kind === 'org') return 'TRUE';
  params.push(actor.memberId);
  const self = `m.id = $${params.length}`;
  if (team.kind !== 'departments') return self;
  params.push(team.ids);
  return `(${self} OR m.department_id = ANY($${params.length}::uuid[]))`;
}

const sortRoles = (roles: readonly GrantedRole[]) => GRANTED_ROLES.filter(role => roles.includes(role));

function encodeCursor(row: MemberRow): string {
  return Buffer.from(JSON.stringify([row.cursor_at, row.id])).toString('base64url');
}

function decodeCursor(cursor: string): [string, string] {
  try {
    const value: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (Array.isArray(value) && value.length === 2 && typeof value[0] === 'string' && !Number.isNaN(Date.parse(value[0])) && typeof value[1] === 'string' && UUID.test(value[1])) {
      return [value[0], value[1]];
    }
  } catch {
    // 落到下方统一报错
  }
  throw fail('VALIDATION', [{ path: 'cursor', message: 'INVALID_CURSOR' }]);
}

async function audit(client: PoolClient, actor: Actor, action: string, targetKind: string, targetId: string, detail: Record<string, unknown> = {}) {
  await client.query(
    'INSERT INTO boss.audit_events (org_id, actor_member_id, action, target_kind, target_id, detail) VALUES ($1, $2, $3, $4, $5, $6)',
    [actor.orgId, actor.memberId, action, targetKind, targetId, JSON.stringify(detail)],
  );
}

export class MemberService {
  constructor(private readonly pool: ConnectionPool, private readonly accounts: AccountPort, private readonly cliTokens?: CliTokenPort) {}

  /** 每次请求重新加载已验证组织内的有效身份与授权。 */
  async loadActor(orgId: string, memberId: string): Promise<Actor | null> {
    return loadActiveActor(this.pool, orgId, memberId);
  }

  async recordLogin(actor: Actor): Promise<void> {
    await withOrgTransaction(this.pool, actor, ({ client }) => audit(client, actor, 'auth.login', 'member', actor.memberId));
  }

  async recordPasswordChange(actor: Actor, exceptCliTokenId?: string): Promise<void> {
    await this.cliTokens?.revokeAllForMember(actor.memberId, exceptCliTokenId);
    await withOrgTransaction(this.pool, actor, ({ client }) => audit(client, actor, 'auth.password_changed', 'member', actor.memberId));
  }

  async profile(actor: Actor): Promise<MeView> {
    return withOrgTransaction(this.pool, actor, async ({ client }) => {
      const org = (await client.query<{ id: string; name: string; timezone: string }>('SELECT id, name, timezone FROM boss.orgs WHERE id = $1', [actor.orgId])).rows[0];
      const member = (await client.query<MemberRow>(`${MEMBER_SELECT} WHERE m.id = $1`, [actor.memberId])).rows[0];
      if (!org || !member) throw fail('NOT_FOUND');
      const managedIds = [...new Set(actor.grants.flatMap(grant => (grant.role === 'department_lead' && grant.scope.kind === 'department' ? [grant.scope.departmentId] : [])))];
      const managedDepartments = managedIds.length
        ? (await client.query<{ id: string; name: string }>(
          'SELECT id, name FROM boss.departments WHERE id = ANY($1::uuid[]) ORDER BY name COLLATE "C", id',
          [managedIds],
        )).rows
        : [];
      return {
        member: { id: member.id, name: member.name, email: member.email, kind: member.kind },
        department: member.department_id ? { id: member.department_id, name: member.department_name! } : null,
        managedDepartments,
        org,
        roles: ['employee', ...sortRoles(actor.grants.map(grant => grant.role))],
        permissions: [...permissionsOf(actor)].sort(),
      };
    }, { isolationLevel: 'read committed', readOnly: true });
  }

  async listMembers(actor: Actor, query: ListMembersQuery): Promise<Page<MemberView>> {
    const params: unknown[] = [];
    const where = [visibility(actor, params)];
    if (query.q) {
      params.push(`%${query.q.replace(/[\\%_]/g, char => `\\${char}`)}%`);
      where.push(`(m.name ILIKE $${params.length} OR m.email ILIKE $${params.length})`);
    }
    if (query.cursor) {
      const [at, id] = decodeCursor(query.cursor);
      params.push(at, id);
      where.push(`(m.created_at, m.id) > ($${params.length - 1}::timestamptz, $${params.length}::uuid)`);
    }
    params.push(query.limit + 1);
    const rows = await withOrgTransaction(this.pool, actor, async ({ client }) =>
      (await client.query<MemberRow>(`${MEMBER_SELECT} WHERE ${where.join(' AND ')} ORDER BY m.created_at, m.id LIMIT $${params.length}`, params)).rows,
    { isolationLevel: 'read committed', readOnly: true });
    const page = rows.slice(0, query.limit);
    const views = await this.views(actor, page);
    return { items: views, nextCursor: rows.length > query.limit ? encodeCursor(page.at(-1)!) : null };
  }

  async createMember(actor: Actor, input: unknown): Promise<MemberView> {
    if (!canManage(actor)) throw fail('FORBIDDEN');
    const value = parse(createMemberSchema, input);
    if (value.password && value.email && await this.accounts.emailTaken(value.email)) throw fail('EMAIL_TAKEN');
    const id = await withOrgTransaction(this.pool, actor, async ({ client }) => {
      await this.requireDepartment(client, value.departmentId ?? null);
      await this.requireOwner(client, value.ownerMemberId ?? null, null);
      try {
        const inserted = await client.query<{ id: string }>(
          'INSERT INTO boss.members (org_id, kind, name, email, department_id, owner_member_id) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id',
          [actor.orgId, value.kind, value.name, value.email ?? null, value.departmentId ?? null, value.ownerMemberId ?? null],
        );
        const memberId = inserted.rows[0]!.id;
        await audit(client, actor, 'member.created', 'member', memberId, { kind: value.kind, login: Boolean(value.password) });
        return memberId;
      } catch (error) {
        if ((error as { constraint?: string }).constraint === 'members_org_email_unique') throw fail('EMAIL_TAKEN');
        throw error;
      }
    });
    if (value.password && value.email) await this.applyPassword(actor.orgId, id, value.email, value.password);
    return this.view(actor, id);
  }

  async updateMember(actor: Actor, memberId: string, input: unknown): Promise<MemberView> {
    const target = await this.visibleMember(actor, memberId);
    if (!canManage(actor)) throw fail('FORBIDDEN');
    const value = parse(updateMemberSchema, input);
    if (value.status === 'disabled' && memberId === actor.memberId) throw fail('CANNOT_DISABLE_SELF');
    await withOrgTransaction(this.pool, actor, async ({ client }) => {
      if (value.status === 'disabled') await this.lockAdministrators(client, actor.orgId);
      if (value.departmentId !== undefined) await this.requireDepartment(client, value.departmentId);
      if (value.ownerMemberId !== undefined) await this.requireOwner(client, value.ownerMemberId, memberId);
      if (value.status === 'disabled') await this.requireOtherAdmin(client, { memberId });
      const sets: string[] = [];
      const params: unknown[] = [memberId];
      const set = (column: string, field: unknown) => {
        params.push(field);
        sets.push(`${column} = $${params.length}`);
      };
      if (value.name !== undefined) set('name', value.name);
      if (value.departmentId !== undefined) set('department_id', value.departmentId);
      if (value.ownerMemberId !== undefined) set('owner_member_id', value.ownerMemberId);
      if (value.status !== undefined) set('status', value.status);
      try {
        await client.query(`UPDATE boss.members SET ${sets.join(', ')} WHERE id = $1`, params);
      } catch (error) {
        if ((error as { constraint?: string }).constraint === 'members_agent_has_owner') throw fail('VALIDATION', [{ path: 'ownerMemberId', message: 'AGENT_OWNER_REQUIRED' }]);
        throw error;
      }
      await audit(client, actor, 'member.updated', 'member', memberId, { fields: Object.keys(value) });
    });
    if (value.status && value.status !== target.status) {
      await this.accounts.setAccountStatus(memberId, value.status);
      if (value.status === 'disabled') await this.cliTokens?.revokeAllForMember(memberId);
    }
    return this.view(actor, memberId);
  }

  /** 受控删除空成员：先锁定目标行并穷举校验全部业务外键表，确认零历史后再清理凭据并物理删除，防止跨池误删登录账号。 */
  async deleteMember(actor: Actor, memberId: string): Promise<void> {
    await this.visibleMember(actor, memberId);
    if (!canManage(actor)) throw fail('FORBIDDEN');
    if (memberId === actor.memberId) throw fail('CANNOT_DISABLE_SELF');
    await withOrgTransaction(this.pool, actor, async ({ client }) => {
      await this.lockAdministrators(client, actor.orgId);
      const locked = (await client.query('SELECT 1 FROM boss.members WHERE id = $1 FOR UPDATE', [memberId])).rowCount;
      if (!locked) throw fail('NOT_FOUND');
      await this.requireOtherAdmin(client, { memberId });
      for (const sql of MEMBER_HISTORY_CHECKS) {
        if ((await client.query(sql, [memberId])).rowCount) throw fail('MEMBER_HAS_HISTORY');
      }
      if (this.accounts.deleteUnusedAccount && !(await this.accounts.deleteUnusedAccount(memberId))) {
        throw fail('MEMBER_HAS_HISTORY');
      }
      try {
        await client.query('DELETE FROM boss.members WHERE id = $1', [memberId]);
      } catch (error) {
        if ((error as { code?: string }).code === '23503') throw fail('MEMBER_HAS_HISTORY');
        throw error;
      }
      await audit(client, actor, 'member.deleted', 'member', memberId);
    });
  }

  /** 受控删除空部门：仅当无成员、子部门、授权或 OKR 引用时允许物理删除。 */
  async deleteDepartment(actor: Actor, departmentId: string): Promise<void> {
    if (!UUID.test(departmentId)) throw fail('NOT_FOUND');
    if (!canManage(actor)) throw fail('FORBIDDEN');
    await withOrgTransaction(this.pool, actor, async ({ client }) => {
      const exists = (await client.query<{ name: string }>('SELECT name FROM boss.departments WHERE id = $1 FOR UPDATE', [departmentId])).rows[0];
      if (!exists) throw fail('NOT_FOUND');
      const refs = [
        'SELECT 1 FROM boss.members WHERE department_id = $1 LIMIT 1',
        'SELECT 1 FROM boss.departments WHERE parent_id = $1 LIMIT 1',
        'SELECT 1 FROM boss.grants WHERE department_id = $1 LIMIT 1',
        'SELECT 1 FROM boss.okr_objectives WHERE department_id = $1 LIMIT 1',
        'SELECT 1 FROM boss.okr_projects WHERE department_id = $1 LIMIT 1',
      ];
      for (const sql of refs) {
        if ((await client.query(sql, [departmentId])).rowCount) throw fail('DEPARTMENT_IN_USE');
      }
      try {
        await client.query('DELETE FROM boss.departments WHERE id = $1', [departmentId]);
      } catch (error) {
        if ((error as { code?: string }).code === '23503') throw fail('DEPARTMENT_IN_USE');
        throw error;
      }
      await audit(client, actor, 'department.deleted', 'department', departmentId, { name: exists.name });
    });
  }

  async setPassword(actor: Actor, memberId: string, input: unknown): Promise<void>;
  async setPassword(actor: Actor, memberId: string, password: string): Promise<void>;
  async setPassword(actor: Actor, memberId: string, input: unknown): Promise<void> {
    const target = await this.visibleMember(actor, memberId);
    if (!canManage(actor)) throw fail('FORBIDDEN');
    if (memberId === actor.memberId) throw fail('USE_SELF_PASSWORD_CHANGE');
    const { password } = parse(setPasswordSchema, typeof input === 'string' ? { password: input } : input);
    if (target.kind !== 'human' || !target.email) throw fail('EMAIL_REQUIRED_FOR_LOGIN');
    await this.applyPassword(actor.orgId, memberId, target.email, password);
    await this.cliTokens?.revokeAllForMember(memberId);
    await withOrgTransaction(this.pool, actor, ({ client }) => audit(client, actor, 'member.password_set', 'member', memberId));
  }

  async listDepartments(actor: Actor): Promise<DepartmentView[]> {
    const params: unknown[] = [];
    const scope = visibility(actor, params);
    const all = canManage(actor) || reachFor(actor, 'boss.team.view').kind === 'org';
    return withOrgTransaction(this.pool, actor, async ({ client }) => (await client.query<{ id: string; name: string; parent_id: string | null; member_count: number }>(
      `SELECT d.id, d.name, CASE WHEN ${all ? 'TRUE' : 'FALSE'} THEN d.parent_id ELSE NULL END AS parent_id, count(m.id)::int AS member_count
         FROM boss.departments d LEFT JOIN boss.members m ON m.org_id=d.org_id AND m.department_id=d.id AND m.status='active' AND ${scope}
         GROUP BY d.id HAVING ${all ? 'TRUE' : 'count(m.id)>0'} ORDER BY d.name COLLATE "C", d.id`, params,
    )).rows.map(row => ({ id: row.id, name: row.name, parentId: row.parent_id, memberCount: row.member_count })),
    { isolationLevel: 'read committed', readOnly: true });
  }

  async createDepartment(actor: Actor, input: unknown): Promise<DepartmentView> {
    if (!canManage(actor)) throw fail('FORBIDDEN');
    const value = parse(createDepartmentSchema, input);
    return withOrgTransaction(this.pool, actor, async ({ client }) => {
      await this.requireDepartment(client, value.parentId ?? null);
      const { rows } = await client.query<{ id: string }>('INSERT INTO boss.departments (org_id, name, parent_id) VALUES ($1, $2, $3) RETURNING id', [actor.orgId, value.name, value.parentId ?? null]);
      await audit(client, actor, 'department.created', 'department', rows[0]!.id, { name: value.name });
      return { id: rows[0]!.id, name: value.name, parentId: value.parentId ?? null, memberCount: 0 };
    });
  }

  async listGrants(actor: Actor, memberId: string): Promise<GrantView[]> {
    await this.visibleMember(actor, memberId);
    if (!canManage(actor)) throw fail('FORBIDDEN');
    return withOrgTransaction(this.pool, actor, async ({ client }) => (await client.query<GrantRow>(
      `${GRANT_SELECT} WHERE g.member_id = $1 AND ${ACTIVE_GRANT} ORDER BY g.created_at, g.id`, [memberId])).rows.map(grantView),
    { isolationLevel: 'read committed', readOnly: true });
  }

  async createGrant(actor: Actor, memberId: string, input: unknown): Promise<GrantView> {
    await this.visibleMember(actor, memberId);
    if (!canManage(actor)) throw fail('FORBIDDEN');
    const value = parse(createGrantSchema, input);
    return withOrgTransaction(this.pool, actor, async ({ client }) => {
      await this.requireDepartment(client, value.departmentId ?? null);
      const { rows } = await client.query<{ id: string }>(
        'INSERT INTO boss.grants (org_id, member_id, role_code, scope_kind, department_id, valid_until, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id',
        [actor.orgId, memberId, value.role, ROLES[value.role].scope, value.departmentId ?? null, value.validUntil ?? null, actor.memberId],
      );
      const grantId = rows[0]!.id;
      await audit(client, actor, 'grant.created', 'grant', grantId, { memberId, role: value.role, departmentId: value.departmentId ?? null });
      return grantView((await client.query<GrantRow>(`${GRANT_SELECT} WHERE g.id = $1`, [grantId])).rows[0]!);
    });
  }

  async revokeGrant(actor: Actor, grantId: string): Promise<void> {
    if (!UUID.test(grantId)) throw fail('NOT_FOUND');
    await withOrgTransaction(this.pool, actor, async ({ client }) => {
      await this.lockAdministrators(client, actor.orgId);
      const grant = (await client.query<{ member_id: string; role_code: GrantedRole }>(
        `SELECT g.member_id, g.role_code FROM boss.grants g WHERE g.id = $1 AND g.revoked_at IS NULL FOR UPDATE`, [grantId])).rows[0];
      if (!grant) throw fail('NOT_FOUND');
      if (!canManage(actor)) throw fail('FORBIDDEN');
      if (grant.role_code === 'system_admin') await this.requireOtherAdmin(client, { grantId });
      await client.query('UPDATE boss.grants SET revoked_at = now() WHERE id = $1', [grantId]);
      await audit(client, actor, 'grant.revoked', 'grant', grantId, { memberId: grant.member_id, role: grant.role_code });
    });
  }

  // ---- 内部 ----

  private async applyPassword(orgId: string, memberId: string, email: string, password: string) {
    try {
      await this.accounts.setPassword({ orgId, memberId, email }, password);
    } catch (error) {
      if ((error as Error).message === 'EMAIL_TAKEN') throw fail('EMAIL_TAKEN');
      throw error;
    }
  }

  private async visibleMember(actor: Actor, memberId: string): Promise<MemberRow> {
    if (!UUID.test(memberId)) throw fail('NOT_FOUND');
    const params: unknown[] = [memberId];
    const scope = visibility(actor, params);
    const row = await withOrgTransaction(this.pool, actor, async ({ client }) =>
      (await client.query<MemberRow>(`${MEMBER_SELECT} WHERE m.id = $1 AND ${scope}`, params)).rows[0],
    { isolationLevel: 'read committed', readOnly: true });
    if (!row) throw fail('NOT_FOUND');
    return row;
  }

  private async view(actor: Actor, memberId: string): Promise<MemberView> {
    return (await this.views(actor, [await this.visibleMember(actor, memberId)]))[0]!;
  }

  private async views(actor: Actor, rows: readonly MemberRow[]): Promise<MemberView[]> {
    const accounts = canManage(actor) ? await this.accounts.accountsFor(rows.map(row => row.id)) : null;
    return rows.map(row => ({
      id: row.id,
      kind: row.kind,
      name: row.name,
      email: row.email,
      status: row.status,
      department: row.department_id ? { id: row.department_id, name: row.department_name! } : null,
      owner: row.owner_id ? { id: row.owner_id, name: row.owner_name! } : null,
      roles: sortRoles(row.roles),
      account: accounts ? accounts.get(row.id) ?? 'none' : null,
    }));
  }

  private async requireDepartment(client: PoolClient, departmentId: string | null) {
    if (departmentId === null) return;
    if (!UUID.test(departmentId) || !(await client.query('SELECT 1 FROM boss.departments WHERE id = $1', [departmentId])).rowCount) throw fail('NOT_FOUND');
  }

  /** Agent 的负责人必须是本组织在职的人类成员，且不能是自己。 */
  private async requireOwner(client: PoolClient, ownerId: string | null, memberId: string | null) {
    if (ownerId === null) return;
    if (ownerId === memberId) throw fail('VALIDATION', [{ path: 'ownerMemberId', message: 'OWNER_IS_SELF' }]);
    const owner = await client.query("SELECT 1 FROM boss.members WHERE id = $1 AND kind = 'human' AND status = 'active'", [ownerId]);
    if (!owner.rowCount) throw fail('NOT_FOUND');
  }

  /** 组织内至少保留一个有效的系统管理员授权（首管理员保护）。 */
  private async lockAdministrators(client: PoolClient, orgId: string) {
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`administrators:${orgId}`]);
  }

  private async requireOtherAdmin(client: PoolClient, excluding: { grantId?: string; memberId?: string }) {
    const { rows } = await client.query<{ id: string }>(
      `SELECT g.id FROM boss.grants g JOIN boss.members m ON m.org_id = g.org_id AND m.id = g.member_id
        WHERE g.role_code = 'system_admin' AND ${ACTIVE_GRANT} AND m.status = 'active'
          AND ($1::uuid IS NULL OR g.id <> $1) AND ($2::uuid IS NULL OR g.member_id <> $2)
        FOR UPDATE OF g`,
      [excluding.grantId ?? null, excluding.memberId ?? null],
    );
    if (rows.length === 0) throw fail('LAST_ADMIN');
  }
}

const GRANT_SELECT = `
  SELECT g.id, g.role_code, g.valid_until, g.created_at, d.id AS department_id, d.name AS department_name
    FROM boss.grants g LEFT JOIN boss.departments d ON d.org_id = g.org_id AND d.id = g.department_id`;

interface GrantRow {
  id: string;
  role_code: GrantedRole;
  valid_until: Date | null;
  created_at: Date;
  department_id: string | null;
  department_name: string | null;
}

const grantView = (row: GrantRow): GrantView => ({
  id: row.id,
  role: row.role_code,
  department: row.department_id ? { id: row.department_id, name: row.department_name! } : null,
  validUntil: row.valid_until?.toISOString() ?? null,
  createdAt: row.created_at.toISOString(),
});

/** 后台任务在执行前重新加载发起人的权限，沿用请求身份的判定。 */
export async function loadActiveActor(pool: ConnectionPool, orgId: string, memberId: string): Promise<Actor | null> {
    if (!UUID.test(orgId) || !UUID.test(memberId)) return null;
    return withOrgTransaction(pool, { orgId }, async ({ client }) => {
      const member = await client.query<{ department_id: string | null }>("SELECT department_id FROM boss.members WHERE id = $1 AND status = 'active'", [memberId]);
      if (!member.rows[0]) return null;
      const grants = await client.query<{ role_code: GrantedRole; department_id: string | null }>(
        `SELECT g.role_code, g.department_id FROM boss.grants g WHERE g.member_id = $1 AND ${ACTIVE_GRANT} ORDER BY g.created_at, g.id`, [memberId]);
      return {
        orgId, memberId, departmentId: member.rows[0].department_id,
        grants: grants.rows.map((row): ActorGrant => ({
          role: row.role_code,
          scope: row.department_id ? { kind: 'department', departmentId: row.department_id } : { kind: 'org' },
        })),
      };
    }, { isolationLevel: 'read committed', readOnly: true });
}
