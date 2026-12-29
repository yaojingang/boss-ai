import type { MeView } from '../../../packages/contracts/src/members.js';
import { can, hasRole, hasTeamAccess, isSystemAdmin } from './auth.js';

export type IconName = 'overview' | 'chart' | 'digest' | 'token' | 'tasks' | 'system' | 'skill' | 'collector' | 'push' | 'model' | 'people' | 'target' | 'project';
export type RouteAccess = 'all' | 'team' | 'admin_sources' | 'admin_push' | 'team_or_model_admin' | 'admin_sources_or_model' | 'team_or_member_admin';

export interface NavItem {
  readonly path: string;
  readonly title: string;
  readonly personalTitle?: string;
  readonly icon: IconName;
  readonly access: RouteAccess;
}

export interface NavGroup {
  readonly title: string;
  readonly personalTitle?: string;
  readonly items: readonly NavItem[];
}

/** 左侧主导航菜单（统一精简为约 4 字视觉宽度），并按角色控制菜单可见性。 */
export const NAV: readonly NavGroup[] = [
  { title: '工作中心', personalTitle: '个人中心', items: [
    { path: '/dashboard', title: '数据看板', icon: 'chart', access: 'all' },
    { path: '/digest', title: '员工日报', personalTitle: '我的日报', icon: 'digest', access: 'all' },
    { path: '/usage', title: '用量明细', icon: 'token', access: 'all' },
    { path: '/tasks', title: '任务价值', icon: 'tasks', access: 'all' },
  ] },
  { title: '目标管理', items: [
    { path: '/okr', title: 'OKR管理', icon: 'target', access: 'all' },
    { path: '/projects', title: '关键项目', icon: 'project', access: 'all' },
    { path: '/key-tasks', title: '关键任务', icon: 'tasks', access: 'all' },
  ] },
  { title: '接入管理', personalTitle: '个人接入', items: [
    { path: '/systems', title: '系统接入', icon: 'system', access: 'admin_sources' },
    { path: '/skills', title: 'Skill 接入', icon: 'skill', access: 'all' },
    { path: '/collectors', title: '本机采集', icon: 'collector', access: 'all' },
  ] },
  { title: '运营设置', items: [
    { path: '/workbenches', title: 'AI工作台', icon: 'collector', access: 'admin_sources_or_model' },
    { path: '/push', title: '消息推送', icon: 'push', access: 'admin_push' },
    { path: '/members', title: '成员权限', icon: 'people', access: 'team_or_member_admin' },
  ] },
];

export const ROUTES: readonly NavItem[] = NAV.flatMap(group => group.items);

export function canAccessRoute(me: MeView, access: RouteAccess): boolean {
  switch (access) {
    case 'all':
      return true;
    case 'team':
      return hasTeamAccess(me);
    case 'admin_sources':
      return hasRole(me, 'system_admin') || can(me, 'boss.sources.manage');
    case 'admin_push':
      return hasRole(me, 'system_admin') || can(me, 'boss.push.manage');
    case 'team_or_model_admin':
      return hasTeamAccess(me) || hasRole(me, 'system_admin') || can(me, 'boss.model.manage');
    case 'admin_sources_or_model':
      return canAccessRoute(me, 'admin_sources') || canAccessRoute(me, 'team_or_model_admin');
    case 'team_or_member_admin':
      return hasTeamAccess(me) || hasRole(me, 'system_admin') || can(me, 'boss.members.manage');
  }
}

export function isPersonalOnly(me: MeView): boolean {
  return !hasTeamAccess(me) && !isSystemAdmin(me);
}

export function visibleNav(me: MeView): readonly NavGroup[] {
  const personal = isPersonalOnly(me);
  return NAV.flatMap(group => {
    const items = group.items
      .filter(item => canAccessRoute(me, item.access))
      .map(item => (personal && item.personalTitle ? { ...item, title: item.personalTitle } : item));
    return items.length ? [{ title: personal && group.personalTitle ? group.personalTitle : group.title, items }] : [];
  });
}

export function routeTitle(me: MeView, pathname: string): string {
  if (pathname === '/cli-auth') return '管理员 CLI 授权';
  if (pathname === '/overview') return '数据看板';
  if (pathname === '/model') return 'AI工作台';
  const match = ROUTES.find(route => route.path === pathname || (['/okr', '/projects', '/key-tasks'].includes(route.path) && pathname.startsWith(`${route.path}/`)));
  if (!match) return '页面不存在';
  return isPersonalOnly(me) && match.personalTitle ? match.personalTitle : match.title;
}

export function canAccessPath(me: MeView, pathname: string): boolean {
  if (pathname === '/' || pathname === '') return true;
  if (pathname === '/cli-auth') return isSystemAdmin(me);
  if (pathname === '/overview') return hasTeamAccess(me);
  if (pathname === '/model') return canAccessRoute(me, 'team_or_model_admin');
  const match = ROUTES.find(route => route.path === pathname || (['/okr', '/projects', '/key-tasks'].includes(route.path) && pathname.startsWith(`${route.path}/`)));
  return match ? canAccessRoute(me, match.access) : true;
}
