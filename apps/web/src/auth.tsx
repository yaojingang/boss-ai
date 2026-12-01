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

export const ROLE_LABEL: Record<string, string> = { employee: '员工', department_lead: '部门负责人', boss: '老板', system_admin: '系统管理员' };

/** 侧栏副标题：组织 · 主要角色（老板 > 系统管理员 > 部门负责人 > 员工），与原型一致只显示一个。 */
export function roleSummary(me: MeView): string {
  const primary = ['boss', 'system_admin', 'department_lead'].find(role => me.roles.includes(role)) ?? 'employee';
  return `${me.org.name} · ${ROLE_LABEL[primary]}`;
}
