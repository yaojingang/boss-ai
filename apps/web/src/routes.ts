export type IconName = 'overview' | 'chart' | 'digest' | 'token' | 'tasks' | 'system' | 'skill' | 'collector' | 'push' | 'model' | 'people' | 'target' | 'project';

export interface NavItem {
  readonly path: string;
  readonly title: string;
  readonly icon: IconName;
}

export interface NavGroup {
  readonly title: string;
  readonly items: readonly NavItem[];
}

/** 与原型 prototype/assets/app.js 的 NAV 一一对应。 */
export const NAV: readonly NavGroup[] = [
  { title: '工作中心', items: [
    { path: '/overview', title: '团队总览', icon: 'overview' },
    { path: '/dashboard', title: '数据看板', icon: 'chart' },
    { path: '/digest', title: '员工日报', icon: 'digest' },
    { path: '/usage', title: 'Token 用量', icon: 'token' },
    { path: '/tasks', title: '任务与价值', icon: 'tasks' },
  ] },
  { title: '目标管理', items: [
    { path: '/okr', title: 'OKR 管理', icon: 'target' },
    { path: '/projects', title: '关键项目', icon: 'project' },
    { path: '/key-tasks', title: '关键任务', icon: 'tasks' },
  ] },
  { title: '接入管理', items: [
    { path: '/systems', title: '系统接入', icon: 'system' },
    { path: '/skills', title: 'Skill 接入', icon: 'skill' },
    { path: '/collectors', title: 'AI 工作台采集', icon: 'collector' },
  ] },
  { title: '运营设置', items: [
    { path: '/push', title: '推送与总结', icon: 'push' },
    { path: '/model', title: '价值模型', icon: 'model' },
    { path: '/members', title: '成员与权限', icon: 'people' },
  ] },
];

export const ROUTES: readonly NavItem[] = NAV.flatMap(group => group.items);
