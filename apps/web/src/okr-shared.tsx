import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';
import type { OkrSnapshot, OkrHealth, OkrUpdate, OkrKeyResult, OkrTask } from '../../../packages/contracts/src/okr.js';
export type Module = 'okr' | 'projects' | 'key-tasks';
export const HEALTH = { normal: '正常', risk: '有风险', blocked: '受阻' };
export const TASK_STATUS = { todo: '待开始', doing: '进行中', blocked: '受阻', done: '已完成', cancelled: '已取消' };
export const PROJECT_STATUS = { planned: '计划中', active: '进行中', completed: '已完成', cancelled: '已取消' };
export const OBJECTIVE_STATUS = { draft: '草稿', active: '进行中', closed: '已关闭', archived: '已归档' };
export const LEVEL = { company: '公司目标', team: '部门目标', personal: '个人目标' };
export const percent = (value: number | null) => value === null ? '待设置' : `${Math.round(value)}%`;
export const mean = (values: readonly (number | null)[]) => { const available = values.filter((v): v is number => v !== null); return available.length ? available.reduce((n, v) => n + v, 0) / available.length : null; };
export const shortDate = (value: string) => value.slice(5).replace('-', '/');
export const memberName = (s: OkrSnapshot, id: string) => s.members.find(m => m.id === id)?.name ?? '成员';
export const departmentName = (s: OkrSnapshot, id: string | null) => s.departments.find(d => d.id === id)?.name ?? '全公司';
export const overdue = (row: {
    endDate: string;
    status: string;
}, today: string) => row.endDate < today && !['done', 'completed', 'cancelled'].includes(row.status);
export function Owner({ s, id }: {
    s: OkrSnapshot;
    id: string;
}) { const m = s.members.find(m => m.id === id); return <span className="okr-owner"><span className={`okr-avatar${m?.kind === 'agent' ? ' agent' : ''}`} style={{ background: m?.kind === 'agent' ? 'var(--teal)' : 'var(--blue)' }} title={m?.ownerMemberId ? `人类负责人 ${memberName(s, m.ownerMemberId)}` : undefined}>{m?.kind === 'agent' ? 'AI' : memberName(s, id).slice(0, 1)}</span><span>{memberName(s, id)}</span>{m?.status === 'disabled' && <span className="okr-member-state">已停用</span>}</span>; }
export function Progress({ value, label = '达成度' }: {
    value: number | null;
    label?: string;
}) { return <div className="okr-progress-cell"><div className="prog" role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={value ?? 0}><i style={{ width: `${Math.max(0, Math.min(100, value ?? 0))}%` }}/></div><span>{percent(value)}</span></div>; }
export function Health({ value }: {
    value: OkrHealth;
}) { return <span className={`bd ${value === 'normal' ? 'blue' : value === 'risk' ? 'amber' : 'red'}`}>{HEALTH[value]}</span>; }
export function Status({ status, late = false }: {
    status: string;
    late?: boolean;
}) { const labels: Record<string, string> = { ...TASK_STATUS, ...PROJECT_STATUS, ...OBJECTIVE_STATUS }; return <span className={`bd ${late || status === 'blocked' ? 'red' : ['completed', 'done', 'closed'].includes(status) ? 'green' : ['todo', 'planned', 'draft', 'cancelled', 'archived'].includes(status) ? 'gray' : 'blue'}`}>{late ? '已逾期' : labels[status]}</span>; }
export function Action({ children, onClick, allowed = true, busy = false, reason = '当前成员没有操作权限', primary = false }: {
    children: ReactNode;
    onClick: () => void;
    allowed?: boolean;
    busy?: boolean;
    reason?: string;
    primary?: boolean;
}) { return <button type="button" className={`btn${primary ? ' solid' : ''}`} disabled={!allowed || busy} title={!allowed ? reason : undefined} onClick={onClick}>{children}</button>; }
export function Empty({ children }: {
    children: ReactNode;
}) { return <div className="okr-empty"><p>{children}</p></div>; }
export function Metrics({ items }: {
    items: readonly [
        string,
        ReactNode,
        string
    ][];
}) { return <div className="metrics m4">{items.map(([label, value, note]) => <div className="metric" key={label}><span>{label}</span><strong>{value}</strong><small>{note}</small></div>)}</div>; }
export function Tabs({ items, value, onChange, label }: {
    items: readonly [
        string,
        string
    ][];
    value: string;
    onChange: (value: string) => void;
    label: string;
}) { return <nav className="okr-tabs" aria-label={label}>{items.map(([id, title]) => <button key={id} type="button" className={value === id ? 'on' : ''} aria-current={value === id ? 'page' : undefined} onClick={() => onChange(id)}>{title}</button>)}</nav>; }
export function History({ s, items }: {
    s: OkrSnapshot;
    items: readonly OkrUpdate[];
}) { return <div className="panel-body">{items.length ? <div className="okr-timeline">{items.map(u => <div className="okr-timeline-item" key={u.id}><i className="okr-timeline-dot"/><div>{u.summary}</div><small>{memberName(s, u.actorId)} · {new Intl.DateTimeFormat('zh-CN', { timeZone: s.context.timezone, dateStyle: 'medium', timeStyle: 'short' }).format(new Date(u.occurredAt))}</small></div>)}</div> : <Empty>暂无更新记录</Empty>}</div>; }
export function Breadcrumb({ module, title, period }: {
    module: Module;
    title: string;
    period: string;
}) { const names = { okr: 'OKR 管理', projects: '关键项目', 'key-tasks': '关键任务' }; return <nav className="okr-breadcrumb" aria-label="当前位置"><Link to={`/${module}?period=${encodeURIComponent(period)}`}>{names[module]}</Link><span>/</span><span>{title}</span></nav>; }
export const canCreateProjectFor = (s: OkrSnapshot, k: OkrKeyResult) => (k.canManage || k.canUpdate && s.context.canCreateTeam) && s.objectives.some(o => o.id === k.objectiveId && ['draft', 'active'].includes(o.status));
export const projectOpen = (s: OkrSnapshot, id: string) => s.projects.some(p => p.id === id && !['completed', 'cancelled'].includes(p.status));
export const canChangeTask = (s: OkrSnapshot, t: OkrTask) => t.canUpdate && (t.status !== 'cancelled' || t.canManage) && projectOpen(s, t.projectId);

export function DependencyHint({ s, dependencyIds, startDate }: { s: OkrSnapshot; dependencyIds: readonly string[]; startDate: string }) {
    const ids = new Set(dependencyIds), predecessors = s.tasks.filter(t => ids.has(t.id) && t.status !== 'cancelled');
    const conflicts = predecessors.filter(t => t.endDate >= startDate), unfinished = predecessors.filter(t => t.status !== 'done');
    const warnings = [
        ...(conflicts.length ? [`前置任务「${conflicts.map(t => t.title).join('、')}」在当前任务开始日或之后结束，请核对计划日期。`] : []),
        ...(unfinished.length ? [`前置任务「${unfinished.map(t => t.title).join('、')}」尚未完成，可按实际情况更新进度。`] : []),
    ];
    return warnings.length ? <p className="okr-form-note okr-dependency-warning" role="status">{warnings.join(' ')}</p> : null;
}
