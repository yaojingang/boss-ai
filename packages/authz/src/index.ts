/** 权限编码由代码登记，默认拒绝。角色与可见范围对应原型“成员与权限”页，部门负责人可看本部门指令摘要（2026-11-09 确认）。 */
export const PERMISSIONS = [
  'boss.self.view',
  'boss.self.edit_digest',
  'boss.team.view',
  'boss.team.view_prompts',
  'boss.assessment.review',
  'boss.sources.manage',
  'boss.skills.manage',
  'boss.push.manage',
  'boss.model.manage',
  'boss.members.manage',
  'boss.cli.admin',
  'boss.web.deploy',
] as const;
export type Permission = (typeof PERMISSIONS)[number];

export type RoleCode = 'employee' | 'department_lead' | 'boss' | 'system_admin';
export type GrantedRole = Exclude<RoleCode, 'employee'>;

export interface RoleDefinition {
  readonly label: string;
  readonly scope: 'self' | 'department' | 'org';
  readonly permissions: readonly Permission[];
}

export const ROLES: Readonly<Record<RoleCode, RoleDefinition>> = {
  employee: { label: '员工', scope: 'self', permissions: ['boss.self.view', 'boss.self.edit_digest'] },
  department_lead: { label: '部门负责人', scope: 'department', permissions: ['boss.team.view', 'boss.team.view_prompts', 'boss.assessment.review'] },
  boss: { label: '老板', scope: 'org', permissions: ['boss.team.view', 'boss.team.view_prompts', 'boss.assessment.review'] },
  system_admin: { label: '系统管理员', scope: 'org', permissions: ['boss.sources.manage', 'boss.skills.manage', 'boss.push.manage', 'boss.model.manage', 'boss.members.manage', 'boss.cli.admin', 'boss.web.deploy'] },
};

export const GRANTED_ROLES: readonly GrantedRole[] = ['department_lead', 'boss', 'system_admin'];

/** 查看他人指令摘要需要记审计。 */
export const AUDITED_PERMISSIONS: ReadonlySet<Permission> = new Set(['boss.team.view_prompts']);

export type GrantScope = { readonly kind: 'org' } | { readonly kind: 'department'; readonly departmentId: string };

export interface ActorGrant {
  readonly role: GrantedRole;
  readonly scope: GrantScope;
}

/** 由服务端每次请求重新加载：成员停用、授权撤回或到期在下一次请求生效。 */
export interface Actor {
  readonly orgId: string;
  readonly memberId: string;
  readonly departmentId: string | null;
  readonly grants: readonly ActorGrant[];
}

export type Reach =
  | { readonly kind: 'none' }
  | { readonly kind: 'self' }
  | { readonly kind: 'org' }
  | { readonly kind: 'departments'; readonly ids: readonly string[] };

export function permissionsOf(actor: Actor): Set<Permission> {
  const result = new Set<Permission>(ROLES.employee.permissions);
  for (const grant of actor.grants) for (const permission of ROLES[grant.role].permissions) result.add(permission);
  return result;
}

export function reachFor(actor: Actor, permission: Permission): Reach {
  const grants = actor.grants.filter(grant => ROLES[grant.role].permissions.includes(permission));
  if (grants.some(grant => grant.scope.kind === 'org')) return { kind: 'org' };
  const ids = [...new Set(grants.flatMap(grant => (grant.scope.kind === 'department' ? [grant.scope.departmentId] : [])))];
  if (ids.length) return { kind: 'departments', ids };
  return ROLES.employee.permissions.includes(permission) ? { kind: 'self' } : { kind: 'none' };
}

/** 超级管理员唯一判定：必须持有组织级 system_admin（具备 boss.cli.admin 与 boss.web.deploy）。 */
export function isSuperAdmin(actor: Actor): boolean {
  return reachFor(actor, 'boss.cli.admin').kind === 'org' && reachFor(actor, 'boss.web.deploy').kind === 'org';
}

export function canSeeMember(actor: Actor, permission: Permission, member: { readonly id: string; readonly departmentId: string | null }): boolean {
  const reach = reachFor(actor, permission);
  switch (reach.kind) {
    case 'org':
      return true;
    case 'departments':
      return member.departmentId !== null && reach.ids.includes(member.departmentId);
    case 'self':
      return member.id === actor.memberId;
    default:
      return false;
  }
}

export type Visibility = 'yes' | 'no' | 'department' | 'org' | 'department_audited' | 'org_audited';

export interface VisibilityRow {
  readonly role: RoleCode;
  readonly label: string;
  readonly self: Visibility;
  readonly team: Visibility;
  readonly prompts: Visibility;
  readonly configure: Visibility;
}

function scoped(role: RoleCode, permission: Permission, audited = false): Visibility {
  const definition = ROLES[role];
  if (!definition.permissions.includes(permission)) return 'no';
  if (definition.scope === 'self') return 'yes';
  if (!audited) return definition.scope;
  return definition.scope === 'department' ? 'department_audited' : 'org_audited';
}

/** “成员与权限”页的可见范围表，直接由角色定义生成。 */
export const VISIBILITY: readonly VisibilityRow[] = (Object.keys(ROLES) as RoleCode[]).map(role => ({
  role,
  label: ROLES[role].label,
  self: 'yes',
  team: scoped(role, 'boss.team.view'),
  prompts: scoped(role, 'boss.team.view_prompts', true),
  configure: ROLES[role].permissions.includes('boss.sources.manage') ? 'yes' : 'no',
}));
