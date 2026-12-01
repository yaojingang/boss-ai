import type { OkrObjective, OkrKeyResult, OkrProject, OkrTask, OkrMember, OkrDepartment, OkrWork } from '../../contracts/src/okr.js';
import type { PoolClient } from 'pg';
import type { Actor } from '../../authz/src/index.js';
import type { OkrWorkQuery } from '../../work/src/okr-work.js';
export type ObjectiveRow = Omit<OkrObjective, 'progress' | 'summaryOnly' | 'canManage'>;
export type KrRow = Omit<OkrKeyResult, 'progress' | 'canManage' | 'canUpdate'>;
export type ProjectRow = Omit<OkrProject, 'progress' | 'canManage' | 'canUpdate' | 'canTransfer'>;
export type TaskRow = Omit<OkrTask, 'canManage' | 'canUpdate' | 'canLink'>;
export interface Graph {
    objectives: ObjectiveRow[];
    keyResults: KrRow[];
    projects: ProjectRow[];
    tasks: TaskRow[];
    members: OkrMember[];
    departments: OkrDepartment[];
}
export interface OkrPorts {
    directory(client: PoolClient): Promise<{
        members: OkrMember[];
        departments: OkrDepartment[];
    }>;
    work(client: PoolClient, actor: Actor, query: OkrWorkQuery): Promise<OkrWork[]>;
}
export function metricProgress(mode: KrRow['mode'], baseline: number, target: number, current: number): number {
    if (mode === 'delivery')
        return current === 1 ? 100 : 0;
    const start = BigInt(Math.round(baseline * 10000)), end = BigInt(Math.round(target * 10000)), value = BigInt(Math.round(current * 10000));
    if (end === start)
        throw new RangeError('目标值须与起始值不同');
    const ratio = Number((value - start) * 100n) / Number(end - start);
    return Math.max(0, Math.min(100, ratio));
}
export const average = (values: readonly number[]): number | null => values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;
export const taskProgress = (tasks: readonly TaskRow[]): number | null => average(tasks.filter(t => t.status !== 'cancelled').map(t => t.progress));
export function quarter(date: string): string { return `${date.slice(0, 4)} Q${Math.ceil(Number(date.slice(5, 7)) / 3)}`; }
export function periodDates(period: string): {
    start: string;
    end: string;
} {
    const year = Number(period.slice(0, 4)), index = Number(period.at(-1)) - 1;
    return { start: `${year}-${String(index * 3 + 1).padStart(2, '0')}-01`, end: new Date(Date.UTC(year, index * 3 + 3, 0)).toISOString().slice(0, 10) };
}
