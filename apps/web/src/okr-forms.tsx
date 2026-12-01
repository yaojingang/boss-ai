import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import type { OkrSnapshot, OkrWork } from '../../../packages/contracts/src/okr.js';
import { api, ApiError } from './api.js';
import { HEALTH, LEVEL, OBJECTIVE_STATUS, PROJECT_STATUS, TASK_STATUS, memberName, canCreateProjectFor, canChangeTask, projectOpen, DependencyHint } from './okr-shared.js';
export type FormKind = 'objective' | 'objective-edit' | 'kr' | 'kr-edit' | 'check-in' | 'project' | 'project-edit' | 'members' | 'task' | 'task-edit' | 'progress' | 'dependencies' | 'work';
export interface OkrFormSpec {
    kind: FormKind;
    id?: string;
    projectId?: string;
    objectiveId?: string;
}
export const formTitles: Record<FormKind, string> = { objective: '创建目标', 'objective-edit': '编辑目标', kr: '添加关键结果', 'kr-edit': '编辑关键结果', 'check-in': '更新关键结果', project: '创建项目', 'project-edit': '编辑项目', members: '项目成员', task: '创建任务', 'task-edit': '编辑任务', progress: '更新任务进度', dependencies: '设置前置任务', work: '关联每日工作' };
type Values = Record<string, string>;
type Option = readonly [
    string,
    string
];
type Field = {
    name: string;
    label: string;
    type?: string;
    options?: readonly Option[];
    required?: boolean;
    wide?: boolean;
    max?: number;
    min?: number;
    step?: string;
    disabled?: boolean;
};
const options = (values: Record<string, string>): Option[] => Object.entries(values);
function progressStatus(progress: string, status: string): string {
    return Number(progress) === 100 ? 'done' : Number(progress) > 0 && ['todo', 'done'].includes(status) ? 'doing' : Number(progress) === 0 && status === 'done' ? 'todo' : status;
}
export function OkrForm({ s, spec, onCancel, onSave, busy, error }: {
    s: OkrSnapshot;
    spec: OkrFormSpec;
    onCancel: () => void;
    onSave: (path: string, method: string, body: unknown) => Promise<boolean>;
    busy: boolean;
    error: string;
}) {
    const uid = useId(), { kind, id } = spec;
    const o = s.objectives.find(o => o.id === (spec.objectiveId ?? id)), kr = s.keyResults.find(k => k.id === id), p = s.projects.find(p => p.id === (spec.projectId ?? (kind === 'task-edit' ? s.tasks.find(t => t.id === id)?.projectId : id))), t = s.tasks.find(t => t.id === id);
    const initialProject = p ?? s.projects.find(p => p.canManage && projectOpen(s, p.id));
    const availableKrs = s.keyResults.filter(k => canCreateProjectFor(s, k) && (kind !== 'project' || !spec.objectiveId || k.objectiveId === spec.objectiveId));
    const dirty = useRef(new Set<string>());
    const selectionIntent = useRef(new Map<string, boolean>());
    const [requestId] = useState(() => crypto.randomUUID());
    const [values, setValues] = useState<Values>(() => ({ title: kind === 'objective-edit' ? o?.title ?? '' : kind === 'kr-edit' ? kr?.title ?? '' : kind === 'project-edit' ? p?.title ?? '' : kind === 'task-edit' ? t?.title ?? '' : '', ownerId: kind === 'objective-edit' ? o?.ownerId ?? '' : kind === 'kr-edit' || kind === 'check-in' ? kr?.ownerId ?? '' : kind === 'project-edit' ? p?.ownerId ?? '' : kind === 'kr' ? o?.ownerId ?? s.context.actorId : s.context.actorId, level: s.context.canCreateCompany ? 'company' : s.context.canCreateTeam ? 'team' : 'personal', departmentId: p?.departmentId ?? s.members.find(m => m.id === s.context.actorId)?.departmentId ?? '', period: s.context.selectedPeriod, alignedKrId: o?.alignedKrId ?? '', krTitle: '', mode: kr?.mode ?? 'up', unit: kr?.unit ?? '项', baseline: String(kr?.baseline ?? 0), target: String(kr?.target ?? 1), current: String(kr?.current ?? 0), localDate: s.context.today, health: kr?.health ?? p?.health ?? o?.health ?? 'normal', status: kind === 'progress' ? t?.status ?? 'todo' : kind === 'objective-edit' ? o?.status ?? 'draft' : p?.status ?? 'planned', startDate: t?.startDate ?? (kind === 'task' ? initialProject?.startDate : p?.startDate) ?? s.context.today, endDate: t?.endDate ?? (kind === 'task' ? initialProject?.endDate : p?.endDate) ?? s.context.today, description: p?.description ?? '', krId: p?.krId ?? availableKrs[0]?.id ?? '', projectId: t?.projectId ?? initialProject?.id ?? '', assigneeId: t?.assigneeId ?? initialProject?.ownerId ?? s.context.actorId, kind: t?.kind ?? 'task', deliverable: t?.deliverable ?? '', progress: String(t?.progress ?? 0), note: kind === 'progress' ? t?.note ?? '' : '', workTaskId: '' }));
    const [selected, setSelected] = useState<readonly string[]>(() => kind === 'members' ? p?.memberIds ?? [] : t?.dependencyIds ?? []);
    const editEntity = kind === 'objective-edit' ? o : ['kr-edit', 'check-in'].includes(kind) ? kr : kind === 'project-edit' ? p : ['task-edit', 'progress'].includes(kind) ? t : undefined;
    const editVersion = editEntity?.version;
    useEffect(() => {
        if (!editEntity) return;
        const current = editEntity as unknown as Record<string, unknown>;
        setValues(previous => {
            const next = { ...previous };
            for (const [name, value] of Object.entries(current))
                if (name in previous && !dirty.current.has(name) && !Array.isArray(value) && (value === null || typeof value !== 'object'))
                    next[name] = value === null ? '' : String(value);
            if (kind === 'progress' && dirty.current.has('progress') && !dirty.current.has('status'))
                next.status = progressStatus(next.progress ?? '0', next.status ?? 'todo');
            return next;
        });
    }, [editVersion, kind, id]);
    const selectionVersion = kind === 'members' ? p?.version : t?.version;
    useEffect(() => {
        if (!['members', 'dependencies', 'task-edit'].includes(kind)) return;
        const next = new Set(kind === 'members' ? p?.memberIds ?? [] : t?.dependencyIds ?? []);
        for (const [itemId, checked] of selectionIntent.current) {
            if (checked) next.add(itemId);
            else next.delete(itemId);
        }
        if (kind === 'members' && p) next.add(p.ownerId);
        setSelected([...next]);
    }, [selectionVersion, kind, id]);
    const [issues, setIssues] = useState<Values>({});
    const [works, setWorks] = useState<readonly OkrWork[]>([]), [workState, setWorkState] = useState<'loading' | 'ready' | 'error'>('loading');
    const [workRefresh, setWorkRefresh] = useState(0), [workSearch, setWorkSearch] = useState(''), [workQuery, setWorkQuery] = useState('');
    useEffect(() => { if (kind !== 'work')
        return; let alive = true; setWorkState('loading'); void api<readonly OkrWork[]>(`/api/okr/tasks/${id}/work-candidates${workQuery ? `?q=${encodeURIComponent(workQuery)}` : ''}`).then(items => { if (alive) {
        setWorks(items);
        setValues(v => ({ ...v, workTaskId: items[0]?.id ?? '' }));
        setWorkState('ready');
    } }, () => { if (alive)
        setWorkState('error'); }); return () => { alive = false; }; }, [kind, id, workRefresh, workQuery]);
    const humans: Option[] = s.members.filter(m => m.kind === 'human' && (m.status === 'active' || m.id === values.ownerId)).map(m => [m.id, m.status === 'disabled' ? `${m.name}（已停用）` : m.name]);
    const activeMembers = s.members.filter(m => m.status === 'active' || m.id === values.assigneeId);
    const currentProject = s.projects.find(p => p.id === values.projectId) ?? p;
    const ownerField = (label: string): Field => ({ name: 'ownerId', label, options: humans, required: true });
    const titleField = (label: string): Field => ({ name: 'title', label, required: true, wide: true, max: 200 });
    const metricFields: Field[] = [{ name: 'mode', label: '衡量方式', options: options({ up: '递增型', down: '递减型', delivery: '交付型' }) }, { name: 'baseline', label: '起始值', type: 'number', required: true, step: '0.0001' }, { name: 'target', label: '目标值', type: 'number', required: true, step: '0.0001' }, { name: 'unit', label: '单位', max: 16 }];
    const dates: Field[] = [{ name: 'startDate', label: '计划开始日', type: 'date', required: true }, { name: 'endDate', label: '计划结束日', type: 'date', required: true }];
    const alignOptions: Option[] = [['', '不对齐'], ...s.keyResults.filter(k => k.objectiveId !== o?.id && s.objectives.some(parent => parent.id === k.objectiveId && parent.status === 'active')).map(k => [k.id, k.title] as Option)];
    let fields: Field[] = [];
    let submit = '保存';
    if (kind === 'objective') {
        submit = '创建目标';
        fields = [titleField('目标标题'), { name: 'level', label: '目标层级', options: options(LEVEL).filter(([level]) => level === 'company' ? s.context.canCreateCompany : level === 'team' ? s.context.canCreateTeam : s.context.canCreatePersonal) }, ownerField('目标负责人'), { name: 'period', label: '所属季度', required: true }, { name: 'departmentId', label: '归属团队', options: [['', '全公司'], ...s.departments.map(d => [d.id, d.name] as Option)] }, { name: 'alignedKrId', label: '对齐关键结果', options: alignOptions }, { name: 'krTitle', label: '首个关键结果', required: true, wide: true, max: 200 }, ...metricFields];
    }
    if (kind === 'objective-edit') {
        submit = '保存目标';
        const allowed: Record<string, readonly string[]> = { draft: ['draft', 'active', 'archived'], active: ['active', 'closed'], closed: ['closed', 'archived'], archived: ['archived'] };
        fields = [titleField('目标标题'), ownerField('目标负责人'), { name: 'alignedKrId', label: '对齐关键结果', options: alignOptions }, { name: 'health', label: '健康度', options: options(HEALTH) }, { name: 'status', label: '目标状态', options: options(OBJECTIVE_STATUS).filter(([value]) => allowed[o?.status ?? 'draft']?.includes(value)) }];
    }
    if (kind === 'kr' || kind === 'kr-edit') {
        submit = kind === 'kr' ? '添加关键结果' : '保存关键结果';
        fields = [titleField('关键结果标题'), ownerField('结果负责人'), ...metricFields];
    }
    if (kind === 'check-in') {
        submit = '保存更新';
        fields = [values.mode === 'delivery' ? { name: 'current', label: '当前值', options: [['0', '未交付'], ['1', '已交付']] } : { name: 'current', label: '当前值', type: 'number', required: true, step: '0.0001' }, { name: 'localDate', label: '更新日期', type: 'date', required: true }, { name: 'health', label: '健康度', options: options(HEALTH) }, { name: 'note', label: '进展说明', type: 'textarea', wide: true, max: 2000 }];
    }
    if (kind === 'project' || kind === 'project-edit') {
        submit = kind === 'project' ? '创建项目' : '保存项目';
        const krOptions: Option[] = (kind === 'project-edit' ? s.keyResults.filter(k => k.id === p?.krId || availableKrs.some(row => row.id === k.id)) : availableKrs).map(k => [k.id, k.title]);
        if (kind === 'project' && values.krId && !availableKrs.some(k => k.id === values.krId))
            krOptions.unshift([values.krId, '原关键结果已不可用，请重新选择']);
        fields = [titleField('项目名称'), { name: 'krId', label: '主关键结果', options: krOptions, wide: true, required: true, disabled: kind === 'project-edit' && !p?.canTransfer }, { name: 'departmentId', label: '归属团队', options: [['', '全公司'], ...s.departments.map(d => [d.id, d.name] as Option)], disabled: kind === 'project-edit' && !p?.canTransfer }, { ...ownerField('项目负责人'), disabled: kind === 'project-edit' && !p?.canTransfer }, { name: 'health', label: '健康度', options: options(HEALTH) }, ...dates, { name: 'description', label: '项目说明', type: 'textarea', wide: true, max: 2000 }, ...(kind === 'project-edit' ? [{ name: 'status', label: '项目状态', options: options(PROJECT_STATUS).filter(([v]) => ({ planned: ['planned', 'active', 'completed', 'cancelled'], active: ['active', 'completed', 'cancelled'], completed: ['completed', 'active'], cancelled: ['cancelled'] }[p?.status ?? 'planned']).includes(v)) }] : [])];
    }
    if (kind === 'task' || kind === 'task-edit') {
        submit = kind === 'task' ? '创建任务' : '保存任务';
        fields = [titleField('任务标题'), { name: 'projectId', label: '所属项目', options: s.projects.filter(p => p.canManage && projectOpen(s, p.id)).map(p => [p.id, p.title]), required: true, disabled: kind === 'task-edit' }, { name: 'assigneeId', label: '执行人', required: true, options: activeMembers.filter(m => currentProject?.memberIds.includes(m.id)).map(m => [m.id, m.status === 'disabled' ? `${m.name}（已停用）` : m.kind === 'agent' ? `${m.name} · 负责人 ${memberName(s, m.ownerMemberId ?? '')}` : m.name]) }, { name: 'kind', label: '任务类型', options: [['task', '关键任务'], ['milestone', '里程碑']] }, ...dates, { name: 'deliverable', label: '交付要求', type: 'textarea', wide: true, max: 2000 }];
    }
    if (kind === 'progress') {
        submit = '保存进度';
        fields = [t?.kind === 'milestone' ? { name: 'progress', label: '任务达成度', options: [['0', '0% · 未完成'], ['100', '100% · 已完成']] } : { name: 'progress', label: '任务达成度', type: 'number', required: true, min: 0, max: 100, step: '1' }, { name: 'status', label: '任务状态', options: options(TASK_STATUS).filter(([v]) => v !== 'cancelled' || t?.canManage || t?.status === 'cancelled') }, { name: 'note', label: '进展说明', type: 'textarea', wide: true, max: 2000 }];
    }
    if (kind === 'members')
        submit = '保存成员';
    if (kind === 'dependencies')
        submit = '保存前置任务';
    if (kind === 'work') {
        submit = '关联工作';
        fields = [{ name: 'workTaskId', label: '工作记录', required: true, wide: true, options: works.map(w => [w.id, `${w.localDate} · ${memberName(s, w.memberId)} · ${w.title}`]) }];
    }
    if (kind === 'objective-edit' && o && !['draft', 'active'].includes(o.status))
        fields = fields.map(f => f.name === 'status' ? f : { ...f, disabled: true });
    if (kind === 'project-edit' && !p?.canManage)
        fields = fields.map(f => ['health', 'status'].includes(f.name) ? f : { ...f, disabled: true });
    function update(name: string, value: string) {
        dirty.current.add(name);
        if (name === 'mode' && value === 'delivery') {
            dirty.current.add('baseline');
            dirty.current.add('target');
        }
        if (name === 'projectId') {
            selectionIntent.current.clear();
            setSelected([]);
        }
        if (name === 'status' && kind === 'progress' && ['done', 'todo'].includes(value))
            dirty.current.add('progress');
        setValues(previous => {
            const next = { ...previous, [name]: value };
            if (name === 'projectId') {
                const project = s.projects.find(p => p.id === value);
                next.assigneeId = project?.ownerId ?? '';
                next.startDate = project?.startDate ?? '';
                next.endDate = project?.endDate ?? '';
            }
            if (name === 'mode' && value === 'delivery') {
                next.baseline = '0';
                next.target = '1';
            }
            if (name === 'progress') next.status = progressStatus(value, next.status ?? 'todo');
            if (name === 'status' && kind === 'progress' && value === 'done') next.progress = '100';
            if (name === 'status' && kind === 'progress' && value === 'todo') next.progress = '0';
            return next;
        });
        setIssues(previous => ({ ...previous, [name]: '' }));
    }
    function toggleSelection(itemId: string, checked: boolean) {
        dirty.current.add(kind === 'members' ? 'memberIds' : 'dependencyIds');
        selectionIntent.current.set(itemId, checked);
        setSelected(previous => checked ? [...previous, itemId] : previous.filter(id => id !== itemId));
    }
    function validate() {
        const errors: Values = {};
        for (const f of fields) {
            const value = values[f.name] ?? '';
            if (f.required && !value.trim())
                errors[f.name] = '请填写此项';
            if (f.type === 'number' && (!Number.isFinite(Number(value)) || Math.abs(Number(value)) > 1e9))
                errors[f.name] = '请输入有效数值';
            if (f.max && f.type !== 'number' && value.length > f.max)
                errors[f.name] = `最多 ${f.max} 字`;
        }
        if (['objective', 'kr', 'kr-edit'].includes(kind)) {
            const a = Number(values.baseline), b = Number(values.target);
            if (values.mode === 'up' && b <= a)
                errors.target = '递增型目标值须大于起始值';
            if (values.mode === 'down' && b >= a)
                errors.target = '递减型目标值须小于起始值';
            if (values.mode === 'delivery' && (a !== 0 || b !== 1))
                errors.target = '交付型起始值为 0，目标值为 1';
        }
        for (const name of ['baseline', 'target', 'current'])
            if (fields.some(f => f.name === name) && Number(Number(values[name]).toFixed(4)) !== Number(values[name]))
                errors[name] = '最多保留四位小数';
        if (fields.some(f => f.name === 'endDate')) {
            if (values.endDate! < values.startDate!)
                errors.endDate = '结束日须不早于开始日';
            if (kind.startsWith('task') && currentProject) {
                if (values.startDate! < currentProject.startDate || values.endDate! > currentProject.endDate)
                    errors.endDate = '任务日期须在项目计划范围内';
                if (values.kind === 'milestone' && values.startDate !== values.endDate)
                    errors.endDate = '里程碑须使用同一天';
            }
        }
        if (kind === 'progress' && (!Number.isInteger(Number(values.progress)) || Number(values.progress) < 0 || Number(values.progress) > 100))
            errors.progress = '请输入 0 至 100 的整数';
        if (kind === 'progress' && !errors.progress && values.status === 'todo' && Number(values.progress) !== 0) errors.progress = '待开始任务的达成度须为 0%';
        if (kind === 'progress' && !errors.progress && ['doing','blocked'].includes(values.status ?? '') && Number(values.progress) >= 100) errors.progress = '请将达成度调整为 100% 以下，或选择已完成';
        if (kind === 'check-in' && values.localDate! > s.context.today)
            errors.localDate = '更新日期不可晚于今天';
        if (kind === 'objective-edit' && values.status === 'active' && !s.keyResults.some(k => k.objectiveId === id))
            errors.status = '请先添加至少一个关键结果';
        if (kind === 'objective' && values.level === 'team' && !values.departmentId)
            errors.departmentId = '请选择归属团队';
        if (kind === 'project' && !availableKrs.some(k => k.id === values.krId))
            errors.krId = '请选择可创建项目的关键结果';
        if (['task', 'task-edit', 'dependencies'].includes(kind)) {
            const target = t?.id, byId = new Map(s.tasks.map(row => [row.id, row]));
            const pending = [...selected], seen = new Set<string>();
            let cycle = false;
            while (pending.length) {
                const taskId = pending.pop()!;
                if (taskId === target) { cycle = true; break; }
                if (seen.has(taskId)) continue;
                seen.add(taskId);
                for (const dependencyId of byId.get(taskId)?.dependencyIds ?? []) pending.push(dependencyId);
            }
            if (target && cycle)
                errors.dependencies = '前置任务不能形成循环依赖';
        }
        setIssues(errors);
        return !Object.keys(errors).length;
    }
    const permissionAllowed = kind === 'objective' ? s.context.canCreateCompany || s.context.canCreateTeam || s.context.canCreatePersonal : kind === 'objective-edit' || kind === 'kr' ? Boolean(o?.canManage) : kind === 'kr-edit' ? Boolean(kr?.canManage) : kind === 'check-in' ? Boolean(kr?.canUpdate) : kind === 'project' ? availableKrs.length > 0 : kind === 'project-edit' ? Boolean(p?.canManage || p?.canUpdate) : kind === 'members' ? Boolean(p?.canManage && projectOpen(s, p.id)) : kind === 'task' ? Boolean(currentProject?.canManage && projectOpen(s, currentProject.id)) : kind === 'progress' ? Boolean(t && canChangeTask(s, t)) : kind === 'work' ? Boolean(t?.canLink) : Boolean(t?.canManage && projectOpen(s, t.projectId));
    async function handleSubmit(event: FormEvent) {
        event.preventDefault();
        if (busy || !permissionAllowed || !validate())
            return;
        let path = '', method = 'POST', body: Record<string, unknown> = {};
        const metric = { mode: values.mode, unit: values.unit, baseline: Number(values.baseline), target: Number(values.target) };
        if (kind === 'objective') {
            path = '/api/okr/objectives';
            body = { requestId, title: values.title?.trim(), level: values.level, departmentId: values.level === 'company' ? null : values.departmentId || null, ownerId: values.ownerId, period: values.period, alignedKrId: values.alignedKrId || null, firstKeyResult: { title: values.krTitle?.trim(), ownerId: values.ownerId, ...metric } };
        }
        if (kind === 'objective-edit') {
            path = `/api/okr/objectives/${id}`;
            method = 'PATCH';
            body = { version: o?.version, title: values.title?.trim(), ownerId: values.ownerId, alignedKrId: values.alignedKrId || null, health: values.health, status: values.status };
        }
        if (kind === 'kr' || kind === 'kr-edit') {
            path = kind === 'kr' ? `/api/okr/objectives/${id}/key-results` : `/api/okr/key-results/${id}`;
            method = kind === 'kr' ? 'POST' : 'PATCH';
            body = { ...(kind === 'kr' ? { requestId } : { version: kr?.version }), title: values.title?.trim(), ownerId: values.ownerId, ...metric };
        }
        if (kind === 'check-in') {
            path = `/api/okr/key-results/${id}/check-ins`;
            body = { version: kr?.version, current: Number(values.current), localDate: values.localDate, note: values.note?.trim(), health: values.health };
        }
        if (kind === 'project' || kind === 'project-edit') {
            path = kind === 'project' ? '/api/okr/projects' : `/api/okr/projects/${id}`;
            method = kind === 'project' ? 'POST' : 'PATCH';
            body = { ...(kind === 'project' ? { requestId, memberIds: [values.ownerId] } : { version: p?.version, status: values.status }), title: values.title?.trim(), krId: values.krId, departmentId: values.departmentId || null, ownerId: values.ownerId, startDate: values.startDate, endDate: values.endDate, description: values.description?.trim(), health: values.health };
        }
        if (kind === 'members') {
            path = `/api/okr/projects/${id}/members`;
            method = 'PUT';
            body = { version: p?.version, memberIds: selected };
        }
        if (kind === 'task' || kind === 'task-edit') {
            path = kind === 'task' ? '/api/okr/tasks' : `/api/okr/tasks/${id}`;
            method = kind === 'task' ? 'POST' : 'PATCH';
            body = { ...(kind === 'task' ? { requestId, projectId: values.projectId } : { version: t?.version }), title: values.title?.trim(), assigneeId: values.assigneeId, kind: values.kind, startDate: values.startDate, endDate: values.endDate, deliverable: values.deliverable?.trim(), dependencyIds: selected };
        }
        if (kind === 'progress') {
            path = `/api/okr/tasks/${id}`;
            method = 'PATCH';
            body = { version: t?.version };
            if (dirty.current.has('progress') && Number(values.progress) !== t?.progress) body.progress = Number(values.progress);
            if (values.status !== t?.status) body.status = values.status;
            if (dirty.current.has('note') && values.note?.trim() !== t?.note) body.note = values.note?.trim();
        }
        if (kind === 'dependencies') {
            path = `/api/okr/tasks/${id}/dependencies`;
            method = 'PUT';
            body = { version: t?.version, dependencyIds: selected };
        }
        if (kind === 'work') {
            path = `/api/okr/tasks/${id}/work-links`;
            body = { version: t?.version, workTaskId: values.workTaskId };
        }
        if (method === 'PATCH' && kind.endsWith('-edit')) {
            const original = (kind === 'objective-edit' ? o : kind === 'kr-edit' ? kr : kind === 'project-edit' ? p : t) as unknown as Record<string, unknown>;
            body = Object.fromEntries(Object.entries(body).filter(([name, value]) => name === 'version' || dirty.current.has(name)&&JSON.stringify(value) !== JSON.stringify(original[name])));
        }
        if (kind === 'objective-edit' && o && !['draft', 'active'].includes(o.status))
            body = Object.fromEntries(Object.entries(body).filter(([name]) => ['version', 'status'].includes(name)));
        if (kind === 'project-edit' && !p?.canManage)
            body = Object.fromEntries(Object.entries(body).filter(([name]) => ['version', 'health', 'status'].includes(name)));
        await onSave(path, method, body);
    }
    const checkboxRows = kind === 'members' ? s.members.filter(m => m.status === 'active' || p?.memberIds.includes(m.id)).map(m => ({ id: m.id, title: m.status === 'disabled' ? `${m.name}（已停用）` : m.kind === 'agent' ? `${m.name} · 负责人 ${memberName(s, m.ownerMemberId ?? '')}` : m.name })) : s.tasks.filter(row => row.projectId === (t?.projectId ?? values.projectId) && row.id !== id && row.status !== 'cancelled');
    return <section className="panel okr-form-panel"><div className="panel-head"><h3>{formTitles[kind]}</h3></div><form className="okr-form" onSubmit={event => void handleSubmit(event)} noValidate aria-label={formTitles[kind]}><fieldset disabled={busy}>{kind === 'work' && <div className="okr-controls okr-work-search"><input className="okr-input" type="search" aria-label="搜索可见工作" placeholder="按工作标题搜索" value={workSearch} maxLength={100} onChange={event => setWorkSearch(event.target.value)} onKeyDown={event => { if (event.key === 'Enter') {
        event.preventDefault();
        setWorkQuery(workSearch.trim());
    } }}/><button className="btn" type="button" onClick={() => setWorkQuery(workSearch.trim())}>搜索工作</button></div>}<div className="okr-form-grid">{fields.map(f => <div className={`okr-field${f.wide ? ' wide' : ''}`} key={f.name}><label htmlFor={`${uid}-${f.name}`}>{f.label}</label>{f.options ? <select className="okr-select" id={`${uid}-${f.name}`} value={values[f.name] ?? ''} onChange={event => update(f.name, event.target.value)} disabled={f.disabled || !permissionAllowed} aria-invalid={Boolean(issues[f.name])}>{f.options.map(([value, label]) => <option key={value} value={value} disabled={f.name === 'assigneeId' && s.members.some(m => m.id === value && m.status === 'disabled') || f.name === 'krId' && kind === 'project' && !availableKrs.some(k => k.id === value)}>{label}</option>)}</select> : f.type === 'textarea' ? <textarea className="okr-input" disabled={f.disabled || !permissionAllowed} id={`${uid}-${f.name}`} rows={2} value={values[f.name] ?? ''} onChange={event => update(f.name, event.target.value)} maxLength={f.max}/> : <input className="okr-input" disabled={f.disabled || !permissionAllowed} id={`${uid}-${f.name}`} type={f.type ?? 'text'} value={values[f.name] ?? ''} onChange={event => update(f.name, event.target.value)} aria-invalid={Boolean(issues[f.name])} required={f.required} min={f.min} max={f.type === 'number' ? f.max : undefined} maxLength={f.type === 'number' ? undefined : f.max} step={f.step}/>} {issues[f.name] && <span className="okr-field-error" role="alert">{issues[f.name]}</span>}</div>)}{['members', 'task', 'task-edit', 'dependencies'].includes(kind) && <div className="okr-field wide"><span>{kind === 'members' ? '项目成员' : '前置任务'}</span><div className="okr-checklist">{checkboxRows.map(row => <label key={row.id}><input type="checkbox" checked={selected.includes(row.id)} disabled={!permissionAllowed || kind === 'members' && row.id === p?.ownerId} title={kind === 'members' && row.id === p?.ownerId ? '项目负责人须保留为成员' : undefined} onChange={event => toggleSelection(row.id, event.target.checked)}/>{row.title}</label>)}{!checkboxRows.length && <span>暂无可选项</span>}</div>{issues.dependencies && <span className="okr-field-error" role="alert">{issues.dependencies}</span>}{kind!=='members'&&<DependencyHint s={s} dependencyIds={selected} startDate={values.startDate??''}/>}</div>}</div>{kind === 'progress' && t && <DependencyHint s={s} dependencyIds={t.dependencyIds} startDate={t.startDate}/>} {kind === 'check-in' && <p className="okr-form-note">起始值 {kr?.baseline}，目标 {kr?.target}{kr?.unit}。结果更新后重新计算目标达成度。</p>}{kind === 'work' && workState === 'loading' && <p role="status">加载工作记录中</p>}{kind === 'work' && workState === 'error' && <p role="alert">工作记录加载失败 <button type="button" className="link" onClick={() => setWorkRefresh(v => v + 1)}>重试</button></p>}{kind === 'work' && workState === 'ready' && !works.length && <p className="okr-form-note">暂无可关联的工作记录</p>}{!permissionAllowed && <p className="okr-error" role="alert">权限或状态已变化，请关闭表单后刷新</p>}{error && <p className="okr-error" role="alert">{error}</p>}<div className="okr-form-actions"><button className="btn" type="button" onClick={onCancel}>取消</button><button className="btn solid" type="submit" disabled={busy || !permissionAllowed || (kind === 'work' && (workState !== 'ready' || !works.length))}>{busy ? '保存中…' : submit}</button></div></fieldset></form></section>;
}
export function okrError(failure: unknown) { if (failure instanceof ApiError) {
    if (failure.status === 409)
        return '数据已更新，已刷新最新版本。请核对保留的输入后重新保存。';
    if (failure.details.length)
        return failure.details.map(d => d.message).join('；');
    if (failure.status === 403)
        return '当前成员没有操作权限，请刷新后重试';
    if (failure.status === 404)
        return '记录不存在或已超出可见范围';
    return '保存失败，请稍后重试';
} return '保存失败，请稍后重试'; }
