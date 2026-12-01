import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { OkrForm, okrError, type OkrFormSpec } from '../src/okr-forms.js';
import { ApiError } from '../src/api.js';
import { fakeApi } from './fake-api.js';
import { okrFixture } from './okr-fixture.js';
const cases: readonly [
    OkrFormSpec,
    string,
    string,
    string
][] = [
    [{ kind: 'objective' }, '目标标题', '创建目标', '/api/okr/objectives'],
    [{ kind: 'objective-edit', id: 'o1' }, '目标标题', '保存目标', '/api/okr/objectives/o1'],
    [{ kind: 'kr', id: 'o1' }, '关键结果标题', '添加关键结果', '/api/okr/objectives/o1/key-results'],
    [{ kind: 'kr-edit', id: 'kr1' }, '关键结果标题', '保存关键结果', '/api/okr/key-results/kr1'],
    [{ kind: 'project' }, '项目名称', '创建项目', '/api/okr/projects'],
    [{ kind: 'project-edit', id: 'p1' }, '项目名称', '保存项目', '/api/okr/projects/p1'],
    [{ kind: 'task', projectId: 'p1' }, '任务标题', '创建任务', '/api/okr/tasks'],
    [{ kind: 'task-edit', id: 't1' }, '任务标题', '保存任务', '/api/okr/tasks/t1'],
];
describe('OKR inline forms', () => {
    it.each(cases)('saves %j with only API contract fields', async (spec, label, button, path) => {
        const save = vi.fn(async () => true);
        render(<OkrForm s={okrFixture()} spec={spec} onSave={save} onCancel={() => { }} busy={false} error=""/>);
        fireEvent.change(screen.getByLabelText(label), { target: { value: '交付新增能力' } });
        if (spec.kind === 'objective')
            fireEvent.change(screen.getByLabelText('首个关键结果'), { target: { value: '验收客户达到目标' } });
        await userEvent.click(screen.getByRole('button', { name: button }));
        await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
        const [url, method, body] = save.mock.calls[0] as unknown as [
            string,
            string,
            Record<string, unknown>
        ];
        expect(url).toBe(path);
        expect(body.title).toBe('交付新增能力');
        expect(method).toBe(spec.kind.endsWith('-edit') ? 'PATCH' : 'POST');
        if (spec.kind.endsWith('-edit'))
            expect(body.version).toBe(1);
        else
            expect(body.requestId).toMatch(/^[a-f0-9-]{36}$/);
        if (spec.kind === 'objective')
            expect(body.firstKeyResult).toMatchObject({ title: '验收客户达到目标', mode: 'up', target: 1 });
    });
    it('validates required values, metric directions, precision and team choice inline', async () => {
        const save = vi.fn(async () => true);
        render(<OkrForm s={okrFixture()} spec={{ kind: 'objective' }} onSave={save} onCancel={() => { }} busy={false} error=""/>);
        await userEvent.click(screen.getByRole('button', { name: '创建目标' }));
        expect(screen.getAllByText('请填写此项')).toHaveLength(2);
        fireEvent.change(screen.getByLabelText('目标标题'), { target: { value: '目标' } });
        fireEvent.change(screen.getByLabelText('首个关键结果'), { target: { value: '结果' } });
        await userEvent.selectOptions(screen.getByLabelText('目标层级'), 'team');
        await userEvent.selectOptions(screen.getByLabelText('归属团队'), '');
        fireEvent.change(screen.getByLabelText('目标值'), { target: { value: '0' } });
        await userEvent.click(screen.getByRole('button', { name: '创建目标' }));
        expect(screen.getByText('递增型目标值须大于起始值')).toBeInTheDocument();
        expect(screen.getByText('请选择归属团队')).toBeInTheDocument();
        await userEvent.selectOptions(screen.getByLabelText('衡量方式'), 'down');
        fireEvent.change(screen.getByLabelText('目标值'), { target: { value: '2' } });
        await userEvent.click(screen.getByRole('button', { name: '创建目标' }));
        expect(screen.getByText('递减型目标值须小于起始值')).toBeInTheDocument();
        fireEvent.change(screen.getByLabelText('目标值'), { target: { value: '-0.12345' } });
        await userEvent.click(screen.getByRole('button', { name: '创建目标' }));
        expect(screen.getByText('最多保留四位小数')).toBeInTheDocument();
        await userEvent.selectOptions(screen.getByLabelText('衡量方式'), 'delivery');
        expect(screen.getByLabelText('目标值')).toHaveValue(1);
        await userEvent.selectOptions(screen.getByLabelText('归属团队'), 'd1');
        await userEvent.click(screen.getByRole('button', { name: '创建目标' }));
        expect(save).toHaveBeenCalledTimes(1);
    });
    it('validates project dates, task range, milestone date, and cycle dependencies', async () => {
        const save = vi.fn(async () => true);
        const props = { s: okrFixture(), onSave: save, onCancel: () => { }, busy: false, error: '' };
        const { rerender } = render(<OkrForm {...props} spec={{ kind: 'project' }}/>);
        fireEvent.change(screen.getByLabelText('项目名称'), { target: { value: '项目' } });
        fireEvent.change(screen.getByLabelText('计划开始日'), { target: { value: '2026-12-01' } });
        fireEvent.change(screen.getByLabelText('计划结束日'), { target: { value: '2026-11-01' } });
        await userEvent.click(screen.getByRole('button', { name: '创建项目' }));
        expect(screen.getByText('结束日须不早于开始日')).toBeInTheDocument();
        rerender(<OkrForm key="task" {...props} spec={{ kind: 'task-edit', id: 't1' }}/>);
        fireEvent.change(screen.getByLabelText('计划结束日'), { target: { value: '2027-01-01' } });
        await userEvent.click(screen.getByRole('button', { name: '保存任务' }));
        expect(screen.getByText('任务日期须在项目计划范围内')).toBeInTheDocument();
        fireEvent.change(screen.getByLabelText('计划结束日'), { target: { value: '2026-11-20' } });
        await userEvent.selectOptions(screen.getByLabelText('任务类型'), 'milestone');
        await userEvent.click(screen.getByRole('button', { name: '保存任务' }));
        expect(screen.getByText('里程碑须使用同一天')).toBeInTheDocument();
        rerender(<OkrForm key="dependencies" {...props} spec={{ kind: 'dependencies', id: 't1' }}/>);
        await userEvent.click(screen.getByLabelText('客户模块验收'));
        await userEvent.click(screen.getByRole('button', { name: '保存前置任务' }));
        expect(screen.getByText('前置任务不能形成循环依赖')).toBeInTheDocument();
        expect(save).not.toHaveBeenCalled();
    });
    it('uses valid milestone progress and enforces 0–100 whole-number progress', async () => {
        const save = vi.fn(async () => true), cancel = vi.fn();
        const props = { s: okrFixture(), onSave: save, onCancel: cancel, busy: false, error: '' };
        const { rerender } = render(<OkrForm {...props} spec={{ kind: 'progress', id: 't1' }}/>);
        fireEvent.change(screen.getByLabelText('任务达成度'), { target: { value: '101' } });
        await userEvent.click(screen.getByRole('button', { name: '保存进度' }));
        expect(screen.getByText('请输入 0 至 100 的整数')).toBeInTheDocument();
        fireEvent.change(screen.getByLabelText('任务达成度'), { target: { value: '100' } });
        expect(screen.getByLabelText('任务状态')).toHaveValue('done');
        fireEvent.change(screen.getByLabelText('任务达成度'), { target: { value: '82' } });
        expect(screen.getByLabelText('任务状态')).toHaveValue('doing');
        await userEvent.selectOptions(screen.getByLabelText('任务状态'), 'done');
        expect(screen.getByLabelText('任务达成度')).toHaveValue(100);
        await userEvent.click(screen.getByRole('button', { name: '保存进度' }));
        expect(save).toHaveBeenCalledWith('/api/okr/tasks/t1', 'PATCH', expect.objectContaining({ progress: 100, status: 'done', version: 1 }));
        rerender(<OkrForm key="milestone" {...props} spec={{ kind: 'progress', id: 't2' }}/>);
        await userEvent.selectOptions(screen.getByLabelText('任务达成度'), '100');
        await userEvent.click(screen.getByRole('button', { name: '保存进度' }));
        expect(save).toHaveBeenLastCalledWith('/api/okr/tasks/t2', 'PATCH', expect.objectContaining({ progress: 100 }));
        await userEvent.click(screen.getByRole('button', { name: '取消' }));
        expect(cancel).toHaveBeenCalled();
    });
    it('saves member selections and dependency changes through versioned PUTs', async () => {
        const save = vi.fn(async () => true);
        const props = { s: okrFixture(), onSave: save, onCancel: () => { }, busy: false, error: '' };
        const { rerender } = render(<OkrForm {...props} spec={{ kind: 'members', id: 'p1' }}/>);
        await userEvent.click(screen.getByLabelText('林青'));
        await userEvent.click(screen.getByRole('button', { name: '保存成员' }));
        expect(save).toHaveBeenCalledWith('/api/okr/projects/p1/members', 'PUT', { version: 1, memberIds: ['m-admin', 'agent'] });
        rerender(<OkrForm key="dep" {...props} spec={{ kind: 'dependencies', id: 't2' }}/>);
        await userEvent.click(screen.getByLabelText('实现客户列表'));
        await userEvent.click(screen.getByRole('button', { name: '保存前置任务' }));
        expect(save).toHaveBeenLastCalledWith('/api/okr/tasks/t2/dependencies', 'PUT', { version: 1, dependencyIds: [] });
    });
    it('restricts objective transitions, owner candidates and unavailable transfer', async () => {
        const base = okrFixture(), s = { ...base, members: [...base.members, { ...base.members[1]!, id: 'disabled', name: '已停用成员', status: 'disabled' as const }] };
        const props = { s, onSave: vi.fn(async () => true), onCancel: () => { }, busy: false, error: '' };
        const { rerender } = render(<OkrForm {...props} spec={{ kind: 'objective-edit', id: 'o1' }}/>);
        expect(screen.queryByRole('option', { name: '已归档' })).not.toBeInTheDocument();
        expect(screen.queryByRole('option', { name: '已停用成员' })).not.toBeInTheDocument();
        expect(screen.queryByRole('option', { name: '研发 Agent' })).not.toBeInTheDocument();
        rerender(<OkrForm key="project" {...props} s={{ ...s, projects: [{ ...s.projects[0]!, canTransfer: false }] }} spec={{ kind: 'project-edit', id: 'p1' }}/>);
        expect(screen.getByLabelText('主关键结果')).toBeDisabled();
    });
    it('blocks future check-ins and submits delivery updates', async () => {
        const base = okrFixture(), s = { ...base, keyResults: [{ ...base.keyResults[0]!, mode: 'delivery' as const, baseline: 0, current: 0, target: 1 }] };
        const save = vi.fn(async () => true);
        render(<OkrForm s={s} spec={{ kind: 'check-in', id: 'kr1' }} onSave={save} onCancel={() => { }} busy={false} error=""/>);
        fireEvent.change(screen.getByLabelText('更新日期'), { target: { value: '2026-11-15' } });
        await userEvent.click(screen.getByRole('button', { name: '保存更新' }));
        expect(screen.getByText('更新日期不可晚于今天')).toBeInTheDocument();
        fireEvent.change(screen.getByLabelText('更新日期'), { target: { value: '2026-11-14' } });
        await userEvent.selectOptions(screen.getByLabelText('当前值'), '1');
        await userEvent.selectOptions(screen.getByLabelText('健康度'), 'risk');
        fireEvent.change(screen.getByLabelText('进展说明'), { target: { value: '已验收' } });
        await userEvent.click(screen.getByRole('button', { name: '保存更新' }));
        expect(save).toHaveBeenCalledWith('/api/okr/key-results/kr1/check-ins', 'POST', { version: 1, current: 1, localDate: '2026-11-14', note: '已验收', health: 'risk' });
    });
    it('loads only server-authorized daily work and handles empty, failure and retry', async () => {
        let state = 'fail';
        const { calls } = fakeApi({ 'GET /api/okr/tasks/t1/work-candidates': () => ({ status: state === 'fail' ? 500 : 200, body: state === 'fail' ? { error: 'FAILED' } : state === 'empty' ? [] : [{ id: 'w1', title: '客户列表联调', memberId: 'm-admin', localDate: '2026-11-14', artifacts: [] }] }) });
        const save = vi.fn(async () => true);
        const props = { s: okrFixture(), spec: { kind: 'work' as const, id: 't1' }, onSave: save, onCancel: () => { }, busy: false, error: '' };
        const { rerender } = render(<OkrForm {...props}/>);
        expect(await screen.findByRole('alert')).toHaveTextContent('工作记录加载失败');
        expect(screen.getByRole('button', { name: '关联工作' })).toBeDisabled();
        state = 'empty';
        await userEvent.click(screen.getByRole('button', { name: '重试' }));
        expect(await screen.findByText('暂无可关联的工作记录')).toBeInTheDocument();
        state = 'ready';
        rerender(<OkrForm key="reload" {...props}/>);
        expect(await screen.findByRole('option', { name: /客户列表联调/ })).toBeInTheDocument();
        await userEvent.click(screen.getByRole('button', { name: '关联工作' }));
        expect(save).toHaveBeenCalledWith('/api/okr/tasks/t1/work-links', 'POST', { version: 1, workTaskId: 'w1' });
        expect(calls).toHaveLength(3);
    });
    it('disables all draft controls while saving and formats API errors', () => {
        render(<OkrForm s={okrFixture()} spec={{ kind: 'progress', id: 't1' }} onSave={vi.fn()} onCancel={() => { }} busy error="版本已变化"/>);
        expect(screen.getByRole('button', { name: '保存中…' })).toBeDisabled();
        expect(screen.getByLabelText('任务达成度')).toBeDisabled();
        expect(screen.getByRole('alert')).toHaveTextContent('版本已变化');
        expect(okrError(new ApiError(403, 'DENIED'))).toContain('没有操作权限');
        expect(okrError(new ApiError(404, 'NOT_FOUND'))).toContain('可见范围');
        expect(okrError(new ApiError(422, 'INVALID', [{ path: 'title', message: '标题无效' }]))).toBe('标题无效');
        expect(okrError(new ApiError(500, 'ERROR'))).toContain('保存失败');
        expect(okrError(new Error())).toContain('保存失败');
    });
    it('does not retain a late candidates result after unmount', async () => {
        let done!: () => void;
        const gate = new Promise<void>(resolve => { done = resolve; });
        const { fetchMock } = fakeApi({ 'GET /api/okr/tasks/t1/work-candidates': () => ({ status: 200, body: [] }) });
        const original = fetchMock.getMockImplementation()!;
        fetchMock.mockImplementation(async (...args) => { await gate; return original(...args); });
        const { unmount } = render(<OkrForm s={okrFixture()} spec={{ kind: 'work', id: 't1' }} onSave={vi.fn()} onCancel={() => { }} busy={false} error=""/>);
        unmount();
        await act(async () => done());
    });
    it('omits unchanged project transfer fields from PATCH and retains readonly selected disabled owners', async () => {
        const b = okrFixture(), s = { ...b, projects: [{ ...b.projects[0]!, canTransfer: false }], members: b.members.map(m => m.id === 'm-admin' ? { ...m, status: 'disabled' as const } : m) };
        const save = vi.fn(async () => true);
        render(<OkrForm s={s} spec={{ kind: 'project-edit', id: 'p1' }} onSave={save} onCancel={() => { }} busy={false} error=""/>);
        expect(screen.getByLabelText('项目负责人')).toHaveValue('m-admin');
        expect(screen.getByLabelText('项目负责人')).toBeDisabled();
        expect(screen.getByLabelText('归属团队')).toBeDisabled();
        fireEvent.change(screen.getByLabelText('项目名称'), { target: { value: '新版项目名' } });
        await userEvent.click(screen.getByRole('button', { name: '保存项目' }));
        expect(save).toHaveBeenCalledWith('/api/okr/projects/p1', 'PATCH', { version: 1, title: '新版项目名' });
    });
    it('allows execution health changes after an objective closes while freezing project structure', async () => {
        const b = okrFixture(), s = { ...b, objectives: [{ ...b.objectives[0]!, status: 'closed' as const }], projects: [{ ...b.projects[0]!, canManage: false, canUpdate: true, canTransfer: false }] };
        const save = vi.fn(async () => true);
        render(<OkrForm s={s} spec={{ kind: 'project-edit', id: 'p1' }} onSave={save} onCancel={() => { }} busy={false} error=""/>);
        expect(screen.getByLabelText('项目名称')).toBeDisabled();
        expect(screen.getByLabelText('计划开始日')).toBeDisabled();
        expect(screen.getByLabelText('项目说明')).toBeDisabled();
        await userEvent.selectOptions(screen.getByLabelText('健康度'), 'risk');
        await userEvent.click(screen.getByRole('button', { name: '保存项目' }));
        expect(save).toHaveBeenCalledWith('/api/okr/projects/p1', 'PATCH', { version: 1, health: 'risk' });
    });
    it('archives a closed objective with only a status change and protects frozen content', async () => {
        const b = okrFixture(), s = { ...b, objectives: [{ ...b.objectives[0]!, status: 'closed' as const }] };
        const save = vi.fn(async () => true);
        render(<OkrForm s={s} spec={{ kind: 'objective-edit', id: 'o1' }} onSave={save} onCancel={() => { }} busy={false} error=""/>);
        expect(screen.getByLabelText('目标标题')).toBeDisabled();
        expect(screen.getByLabelText('健康度')).toBeDisabled();
        await userEvent.selectOptions(screen.getByLabelText('目标状态'), 'archived');
        await userEvent.click(screen.getByRole('button', { name: '保存目标' }));
        expect(save).toHaveBeenCalledWith('/api/okr/objectives/o1', 'PATCH', { version: 1, status: 'archived' });
    });
    it('searches authorized work candidates by title and submits the searched record', async () => {
        const { calls } = fakeApi({ 'GET /api/okr/tasks/t1/work-candidates': call => ({ status: 200, body: call.path.includes('q=') ? [{ id: 'old-work', title: '历史客户验收工作', memberId: 'm-admin', localDate: '2026-09-30', artifacts: [] }] : [] }) });
        const save = vi.fn(async () => true);
        render(<OkrForm s={okrFixture()} spec={{ kind: 'work', id: 't1' }} onSave={save} onCancel={() => { }} busy={false} error=""/>);
        await screen.findByText('暂无可关联的工作记录');
        fireEvent.change(screen.getByLabelText('搜索可见工作'), { target: { value: '历史客户' } });
        await userEvent.click(screen.getByRole('button', { name: '搜索工作' }));
        expect(await screen.findByRole('option', { name: /历史客户验收工作/ })).toBeInTheDocument();
        expect(calls[1]?.path).toBe('/api/okr/tasks/t1/work-candidates?q=%E5%8E%86%E5%8F%B2%E5%AE%A2%E6%88%B7');
        await userEvent.click(screen.getByRole('button', { name: '关联工作' }));
        expect(save).toHaveBeenCalledWith('/api/okr/tasks/t1/work-links', 'POST', { version: 1, workTaskId: 'old-work' });
    });
    it.each(['doing','blocked'])('asks for a lower progress before reopening a done task as %s',async(status)=>{
        const b=okrFixture(),s={...b,tasks:b.tasks.map(t=>t.id==='t1'?{...t,status:'done' as const,progress:100}:t)};const save=vi.fn(async()=>true);render(<OkrForm s={s} spec={{kind:'progress',id:'t1'}} onSave={save} onCancel={()=>{}} busy={false} error=""/>);await userEvent.selectOptions(screen.getByLabelText('任务状态'),status);expect(screen.getByLabelText('任务达成度')).toHaveValue(100);await userEvent.click(screen.getByRole('button',{name:'保存进度'}));expect(screen.getByRole('alert')).toHaveTextContent('请将达成度调整为 100% 以下');expect(save).not.toHaveBeenCalled();fireEvent.change(screen.getByLabelText('任务达成度'),{target:{value:'86'}});await userEvent.click(screen.getByRole('button',{name:'保存进度'}));expect(save).toHaveBeenCalledWith('/api/okr/tasks/t1','PATCH',expect.objectContaining({progress:86,status}));
    });
    it('promotes a fresh todo task to doing when recording its first nonzero progress', async()=>{
        const b=okrFixture(),s={...b,tasks:b.tasks.map(t=>t.id==='t1'?{...t,status:'todo' as const,progress:0}:t)};const save=vi.fn(async()=>true);render(<OkrForm s={s} spec={{kind:'progress',id:'t1'}} onSave={save} onCancel={()=>{}} busy={false} error=""/>);fireEvent.change(screen.getByLabelText('任务达成度'),{target:{value:'75'}});await userEvent.click(screen.getByRole('button',{name:'保存进度'}));expect(save).toHaveBeenCalledWith('/api/okr/tasks/t1','PATCH',expect.objectContaining({progress:75,status:'doing'}));
    });
    it('shows an existing stopped project member and permits removing them',async()=>{
        const b=okrFixture(),s={...b,members:b.members.map(m=>m.id==='m-staff'?{...m,status:'disabled' as const}:m)};const save=vi.fn(async()=>true);render(<OkrForm s={s} spec={{kind:'members',id:'p1'}} onSave={save} onCancel={()=>{}} busy={false} error=""/>);const stopped=screen.getByLabelText('林青（已停用）');expect(stopped).toBeChecked();await userEvent.click(stopped);await userEvent.click(screen.getByRole('button',{name:'保存成员'}));expect(save).toHaveBeenCalledWith('/api/okr/projects/p1/members','PUT',{version:1,memberIds:['m-admin','agent']});
    });
    it('retains a stopped task assignee visibly until a replacement is selected',async()=>{
        const b=okrFixture(),s={...b,members:b.members.map(m=>m.id==='m-staff'?{...m,status:'disabled' as const}:m),tasks:b.tasks.map(t=>t.id==='t1'?{...t,assigneeId:'m-staff'}:t)};const save=vi.fn(async()=>true);render(<OkrForm s={s} spec={{kind:'task-edit',id:'t1'}} onSave={save} onCancel={()=>{}} busy={false} error=""/>);expect(screen.getByLabelText('执行人')).toHaveValue('m-staff');expect(screen.getByRole('option',{name:'林青（已停用）'})).toBeInTheDocument();await userEvent.selectOptions(screen.getByLabelText('执行人'),'m-admin');await userEvent.click(screen.getByRole('button',{name:'保存任务'}));expect(save).toHaveBeenCalledWith('/api/okr/tasks/t1','PATCH',{version:1,assigneeId:'m-admin'});
    });
    it('warns about overlapping dependency dates without changing or blocking the schedule',async()=>{
        const b=okrFixture(),s={...b,tasks:b.tasks.map(t=>t.id==='t1'?{...t,endDate:'2026-11-23'}:t)};const save=vi.fn(async()=>true);render(<OkrForm s={s} spec={{kind:'task-edit',id:'t2'}} onSave={save} onCancel={()=>{}} busy={false} error=""/>);expect(screen.getByRole('status')).toHaveTextContent('前置任务「实现客户列表」在当前任务开始日或之后结束');expect(screen.getByLabelText('计划开始日')).toHaveValue('2026-11-23');expect(screen.getByLabelText('计划结束日')).toHaveValue('2026-11-23');fireEvent.change(screen.getByLabelText('交付要求'),{target:{value:'保持原排期验收'}});await userEvent.click(screen.getByRole('button',{name:'保存任务'}));expect(save).toHaveBeenCalledWith('/api/okr/tasks/t2','PATCH',{version:1,deliverable:'保持原排期验收'});
    });
    it.each(['0.00000001','0.00010001','99.99999999'])('rejects metric precision beyond four decimal places for %s',async(value)=>{
        const save=vi.fn(async()=>true);render(<OkrForm s={okrFixture()} spec={{kind:'kr',id:'o1'}} onSave={save} onCancel={()=>{}} busy={false} error=""/>);fireEvent.change(screen.getByLabelText('关键结果标题'),{target:{value:'精确数值结果'}});fireEvent.change(screen.getByLabelText('目标值'),{target:{value}});await userEvent.click(screen.getByRole('button',{name:'添加关键结果'}));expect(screen.getByRole('alert')).toHaveTextContent('最多保留四位小数');expect(save).not.toHaveBeenCalled();
    });
    it('accepts a large exactly representable four-decimal metric',async()=>{
        const save=vi.fn(async()=>true);render(<OkrForm s={okrFixture()} spec={{kind:'kr',id:'o1'}} onSave={save} onCancel={()=>{}} busy={false} error=""/>);fireEvent.change(screen.getByLabelText('关键结果标题'),{target:{value:'精确数值结果'}});fireEvent.change(screen.getByLabelText('目标值'),{target:{value:'999999999.9999'}});await userEvent.click(screen.getByRole('button',{name:'添加关键结果'}));expect(save).toHaveBeenCalledWith('/api/okr/objectives/o1/key-results','POST',expect.objectContaining({target:999999999.9999}));
    });
    it('rebases task-edit dependencies per checkbox and honors a later toggle after refresh', async () => {
        const b=okrFixture(),third={...b.tasks[0]!,id:'t3',title:'发布确认',dependencyIds:[]};const initial={...b,tasks:[...b.tasks,third]};const save=vi.fn(async()=>false);const props={spec:{kind:'task-edit' as const,id:'t2'},onSave:save,onCancel:()=>{},busy:false,error:''};
        const {rerender}=render(<OkrForm {...props} s={initial}/>);await userEvent.click(screen.getByLabelText('实现客户列表'));
        const latest={...initial,tasks:initial.tasks.map(t=>t.id==='t2'?{...t,dependencyIds:['t1','t3'],version:2}:t)};rerender(<OkrForm {...props} s={latest}/>);expect(screen.getByLabelText('发布确认')).toBeChecked();expect(screen.getByLabelText('实现客户列表')).not.toBeChecked();
        await userEvent.click(screen.getByLabelText('实现客户列表'));await userEvent.click(screen.getByRole('button',{name:'保存任务'}));expect(save).toHaveBeenLastCalledWith('/api/okr/tasks/t2','PATCH',{version:2,dependencyIds:['t3','t1']});
    });
    it.each(['doing','todo'] as const)('rebases derived progress status from %s to concurrent blocked while preserving entered progress', async status => {
        const b=okrFixture(),s={...b,tasks:b.tasks.map(t=>t.id==='t1'?{...t,status,progress:status==='todo'?0:70}:t)};const save=vi.fn(async()=>false),props={spec:{kind:'progress' as const,id:'t1'},onSave:save,onCancel:()=>{},busy:false,error:''};const {rerender}=render(<OkrForm {...props} s={s}/>);
        fireEvent.change(screen.getByLabelText('任务达成度'),{target:{value:'80'}});rerender(<OkrForm {...props} s={{...s,tasks:s.tasks.map(t=>t.id==='t1'?{...t,status:'blocked',note:'等待外部接口',version:2}:t)}}/>);
        expect(screen.getByLabelText('任务达成度')).toHaveValue(80);expect(screen.getByLabelText('任务状态')).toHaveValue('blocked');expect(screen.getByLabelText('进展说明')).toHaveValue('等待外部接口');await userEvent.click(screen.getByRole('button',{name:'保存进度'}));expect(save).toHaveBeenLastCalledWith('/api/okr/tasks/t1','PATCH',{version:2,progress:80});
    });
    it('preserves explicit status and completion intent while rebasing untouched progress fields', async () => {
        const b=okrFixture(),save=vi.fn(async()=>false),props={spec:{kind:'progress' as const,id:'t1'},onSave:save,onCancel:()=>{},busy:false,error:''};const {rerender}=render(<OkrForm {...props} s={b}/>);
        await userEvent.selectOptions(screen.getByLabelText('任务状态'),'blocked');rerender(<OkrForm {...props} s={{...b,tasks:b.tasks.map(t=>t.id==='t1'?{...t,progress:60,note:'最新说明',version:2}:t)}}/>);expect(screen.getByLabelText('任务达成度')).toHaveValue(60);await userEvent.click(screen.getByRole('button',{name:'保存进度'}));expect(save).toHaveBeenLastCalledWith('/api/okr/tasks/t1','PATCH',{version:2,status:'blocked'});
        fireEvent.change(screen.getByLabelText('任务达成度'),{target:{value:'100'}});rerender(<OkrForm {...props} s={{...b,tasks:b.tasks.map(t=>t.id==='t1'?{...t,status:'blocked',progress:60,note:'更新说明',version:3}:t)}}/>);expect(screen.getByLabelText('任务状态')).toHaveValue('done');await userEvent.click(screen.getByRole('button',{name:'保存进度'}));expect(save).toHaveBeenLastCalledWith('/api/okr/tasks/t1','PATCH',{version:3,progress:100,status:'done'});
    });
    it('rebases untouched KR check-in values while retaining a drafted note', async () => {
        const b=okrFixture(),save=vi.fn(async()=>false),props={spec:{kind:'check-in' as const,id:'kr1'},onSave:save,onCancel:()=>{},busy:false,error:''};const {rerender}=render(<OkrForm {...props} s={b}/>);fireEvent.change(screen.getByLabelText('进展说明'),{target:{value:'补充本次说明'}});rerender(<OkrForm {...props} s={{...b,keyResults:b.keyResults.map(k=>({...k,current:6,health:'blocked',version:2}))}}/>);expect(screen.getByLabelText('当前值')).toHaveValue(6);expect(screen.getByLabelText('健康度')).toHaveValue('blocked');await userEvent.click(screen.getByRole('button',{name:'保存更新'}));expect(save).toHaveBeenLastCalledWith('/api/okr/key-results/kr1/check-ins','POST',{version:2,current:6,health:'blocked',localDate:'2026-11-14',note:'补充本次说明'});
    });
    it('warns about unfinished predecessors during progress reporting and permits actual progress', async () => {
        const b=okrFixture(),save=vi.fn(async()=>true);render(<OkrForm s={b} spec={{kind:'progress',id:'t2'}} onSave={save} onCancel={()=>{}} busy={false} error=""/>);expect(screen.getByRole('status')).toHaveTextContent('尚未完成');await userEvent.selectOptions(screen.getByLabelText('任务达成度'),'100');await userEvent.click(screen.getByRole('button',{name:'保存进度'}));expect(save).toHaveBeenCalledWith('/api/okr/tasks/t2','PATCH',{version:1,progress:100,status:'done'});
    });
    it('validates a 6000-task dependency chain without exhausting the call stack', () => {
        const b=okrFixture(),chain=Array.from({length:6000},(_,i)=>({...b.tasks[0]!,id:`chain-${i}`,title:`前置 ${i}`,dependencyIds:i<5999?[`chain-${i+1}`]:[]})),target={...b.tasks[0]!,id:'target',title:'最终交付',dependencyIds:['chain-0']},save=vi.fn(async()=>true);const props={spec:{kind:'dependencies' as const,id:'target'},onSave:save,onCancel:()=>{},busy:false,error:''};const {rerender}=render(<OkrForm {...props} s={{...b,tasks:[target,...chain]}}/>);fireEvent.submit(screen.getByRole('form',{name:'设置前置任务'}));expect(save).toHaveBeenCalledWith('/api/okr/tasks/target/dependencies','PUT',{version:1,dependencyIds:['chain-0']});
        save.mockClear();rerender(<OkrForm {...props} s={{...b,tasks:[target,...chain.map((t,i)=>i===5999?{...t,dependencyIds:['target']}:t)]}}/>);fireEvent.submit(screen.getByRole('form',{name:'设置前置任务'}));expect(screen.getByRole('alert')).toHaveTextContent('前置任务不能形成循环依赖');expect(save).not.toHaveBeenCalled();
    },30000);

    it('requires explicitly replacing a project KR that loses creation eligibility after refresh', async () => {
        const b=okrFixture(),s={...b,keyResults:[...b.keyResults,{...b.keyResults[0]!,id:'kr2',title:'另一可创建项目的结果'}]},save=vi.fn(async()=>true),props={spec:{kind:'project' as const,objectiveId:'o1'},onSave:save,onCancel:()=>{},busy:false,error:''};const {rerender}=render(<OkrForm {...props} s={s}/>);fireEvent.change(screen.getByLabelText('项目名称'),{target:{value:'季度交付项目'}});fireEvent.change(screen.getByLabelText('主关键结果'),{target:{value:'kr1'}});rerender(<OkrForm {...props} s={{...s,keyResults:s.keyResults.map(k=>k.id==='kr1'?{...k,canManage:false,canUpdate:false,version:2}:k)}}/>);await userEvent.click(screen.getByRole('button',{name:'创建项目'}));expect(screen.getByRole('alert')).toHaveTextContent('请选择可创建项目的关键结果');expect(save).not.toHaveBeenCalled();expect(screen.getByLabelText('主关键结果')).toHaveValue('kr1');await userEvent.selectOptions(screen.getByLabelText('主关键结果'),'kr2');await userEvent.click(screen.getByRole('button',{name:'创建项目'}));expect(save).toHaveBeenCalledWith('/api/okr/projects','POST',expect.objectContaining({krId:'kr2'}));
    });

});
