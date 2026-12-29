import { createContext, useContext } from 'react';
import type { MeView } from '../../../packages/contracts/src/members.js';

export interface AuthValue {
  readonly me: MeView;
  signOut(): Promise<void>;
  refresh(): Promise<void>;
}

export const AuthContext = createContext<AuthValue | null>(null);

export function useAuth(): AuthValue {
  const value = useContext(AuthContext);
  if (!value) throw new Error('useAuth must be used inside a signed-in shell');
  return value;
}

export const can = (me: MeView, permission: string): boolean => me.permissions.includes(permission);
export const hasRole = (me: MeView, role: string): boolean => me.roles.includes(role);
export const hasTeamAccess = (me: MeView): boolean => can(me, 'boss.team.view') || hasRole(me, 'boss') || hasRole(me, 'department_lead');
export const isSystemAdmin = (me: MeView): boolean => hasRole(me, 'system_admin')
  || can(me, 'boss.members.manage')
  || can(me, 'boss.sources.manage')
  || can(me, 'boss.push.manage')
  || can(me, 'boss.model.manage')
  || can(me, 'boss.skills.manage');

export const ROLE_LABEL: Record<string, string> = { employee: '员工', department_lead: '部门负责人', boss: '老板', system_admin: '系统管理员' };
const ROLE_ORDER = ['boss', 'system_admin', 'department_lead', 'employee'] as const;

export function primaryRole(me: MeView): string {
  return (['boss', 'system_admin', 'department_lead'] as const).find(role => me.roles.includes(role)) ?? 'employee';
}

/** 展示用角色列表：有高层授权时按优先级列出授权角色，否则显示“员工”。 */
export function displayRoles(me: MeView): readonly string[] {
  const granted = ROLE_ORDER.filter(role => role !== 'employee' && me.roles.includes(role));
  return granted.length ? granted : ['employee'];
}

/** 侧栏副标题：所属部门（未分配时为组织）· 主要角色。 */
export function roleSummary(me: MeView): string {
  const scope = me.department?.name ?? me.org.name;
  return `${scope} · ${ROLE_LABEL[primaryRole(me)] ?? '员工'}`;
}

/** 登录后默认首页：纯系统管理员进入成员权限；其余角色（老板、部门负责人、普通员工）默认进入数据看板。 */
export function defaultHomePath(me: MeView): string {
  if (!hasTeamAccess(me) && isSystemAdmin(me)) return '/members';
  return '/dashboard';
}
