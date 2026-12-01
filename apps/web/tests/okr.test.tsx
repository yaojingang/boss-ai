import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';
import { AuthContext } from '../src/auth.js';
import { OkrWorkspace } from '../src/okr.js';
import { ADMIN_ME, fakeApi } from './fake-api.js';
import { okrFixture } from './okr-fixture.js';
function page(path = '/okr', module: 'okr' | 'projects' | 'key-tasks' = 'okr', refresh:()=>Promise<void> = async()=>{}) {
    return <AuthContext.Provider value={{ me: ADMIN_ME, signOut: async () => { }, refresh }}><MemoryRouter initialEntries={[path]}><Routes><Route path={`/${module}`} element={<OkrWorkspace module={module}/>}/><Route path={`/${module}/:id`} element={<OkrWorkspace module={module}/>}/><Route path='/okr/objectives/:id' element={<OkrWorkspace module='okr'/>}/></Routes></MemoryRouter></AuthContext.Provider>;
}
describe('OKR production workspace', () => {
    it('loads server results and checks in a KR with its current version', async () => {
        const snapshot = okrFixture();
        const { calls } = fakeApi({ 'GET /api/okr/state': () => ({ status: 200, body: snapshot }), 'POST /api/okr/key-results/kr1/check-ins': () => ({ status: 200, body: { id: 'kr1', version: 2 } }) });
        render(page());
        await userEvent.click(await screen.findByRole('button', { name: '更新结果' }));
        await userEvent.clear(screen.getByLabelText('当前值'));
        await userEvent.type(screen.getByLabelText('当前值'), '6');
        await userEvent.click(screen.getByRole('button', { name: '保存更新' }));
        await waitFor(() => expect(calls.some(c => c.method === 'POST')).toBe(true));
        expect(calls.find(c => c.method === 'POST')?.body).toMatchObject({ version: 1, current: 6, localDate: '2026-11-14' });
        expect(screen.getAllByText('目标达成度').find(node => node.closest('.metric'))?.closest('.metric')).toHaveTextContent('25%');
    });
    it('preserves submitted inputs on conflict and refreshes authoritative state', async () => {
        const snapshot = okrFixture();
        const { calls } = fakeApi({ 'GET /api/okr/state': () => ({ status: 200, body: snapshot }), 'PATCH /api/okr/tasks/t1': () => ({ status: 409, body: { error: 'VERSION_CONFLICT' } }) });
        render(page('/key-tasks/t1', 'key-tasks'));
        await userEvent.click(await screen.findByRole('button', { name: '更新进度' }));
        await userEvent.clear(screen.getByRole('spinbutton', { name: '任务达成度' }));
        await userEvent.type(screen.getByRole('spinbutton', { name: '任务达成度' }), '83');
        await userEvent.click(screen.getByRole('button', { name: '保存进度' }));
        expect(await screen.findByRole('alert')).toHaveTextContent('数据已更新');
        expect(screen.getByRole('spinbutton', { name: '任务达成度' })).toHaveValue(83);
        await waitFor(() => expect(calls.filter(c => c.path === '/api/okr/state').length).toBe(2));
    });
    it('renders gantt milestones, dependency lines and scale controls', async () => {
        fakeApi({ 'GET /api/okr/state': () => ({ status: 200, body: okrFixture() }) });
        render(page('/projects', 'projects'));
        await userEvent.click(await screen.findByRole('button', { name: '甘特图' }));
        expect(screen.getByLabelText('任务依赖关系').querySelectorAll('path')).toHaveLength(1);
        expect(document.querySelector('.gt-milestone')).toBeInTheDocument();
        await userEvent.click(screen.getByRole('button', { name: '月' }));
        expect(screen.getByRole('button', { name: '月' })).toHaveAttribute('aria-pressed', 'true');
        await userEvent.click(screen.getByRole('button', { name: '收起客户管理一期' }));
        expect(screen.queryByLabelText(/客户模块验收 ·/)).not.toBeInTheDocument();
    });
    it('disables mutations without capability and excludes summary ancestors from personal totals', async () => {
        const base = okrFixture();
        const s = { ...base, context: { ...base.context, canManageAll: false, managedDepartmentIds: [], canCreateCompany: false, canCreateTeam: false, canCreatePersonal: false }, objectives: [{ ...base.objectives[0]!, summaryOnly: true, progress: null, canManage: false }], keyResults: [{ ...base.keyResults[0]!, canManage: false, canUpdate: false }] };
        fakeApi({ 'GET /api/okr/state': () => ({ status: 200, body: s }) });
        render(page());
        expect(await screen.findByRole('button', { name: '创建目标' })).toBeDisabled();
        expect(screen.getAllByText('目标达成度').find(node => node.closest('.metric'))?.closest('.metric')).toHaveTextContent('0 个目标');
        expect(screen.getByRole('button', { name: '更新结果' })).toBeDisabled();
        expect(screen.getByText('仅展示可见对齐路径')).toBeInTheDocument();
    });
    it('loads errors with a working retry', async () => {
        let fail = true;
        fakeApi({ 'GET /api/okr/state': () => ({ status: fail ? 500 : 200, body: fail ? { error: 'FAILED' } : okrFixture() }) });
        render(page());
        expect(await screen.findByRole('alert')).toHaveTextContent('加载失败');
        fail = false;
        await userEvent.click(screen.getByRole('button', { name: '重试' }));
        expect(await screen.findByText('交付客户管理能力')).toBeInTheDocument();
    });
    it('renders objective detail tabs, alignment, editable controls and full history', async () => {
        const b = okrFixture(), s = { ...b, objectives: [...b.objectives, { ...b.objectives[0]!, id: 'child', title: '研发交付目标', level: 'team' as const, departmentId: 'd1', alignedKrId: 'kr1' }], updates: [{ ...b.updates[0]!, targetType: 'kr' as const, targetId: 'kr1', summary: '确认业务结果' }] };
        fakeApi({ 'GET /api/okr/state': () => ({ status: 200, body: s }) });
        render(page('/okr/objectives/o1'));
        await userEvent.click(await screen.findByRole('button', { name: '编辑目标' }));
        expect(screen.getByRole('form', { name: '编辑目标' })).toBeInTheDocument();
        await userEvent.click(screen.getByRole('button', { name: '取消' }));
        await userEvent.click(screen.getByRole('button', { name: '添加关键结果' }));
        expect(screen.getByLabelText('关键结果标题')).toBeInTheDocument();
        await userEvent.click(screen.getByRole('button', { name: '取消' }));
        await userEvent.click(screen.getByRole('button', { name: '创建项目' }));
        expect(screen.getByLabelText('主关键结果')).toHaveValue('kr1');
        await userEvent.click(screen.getByRole('button', { name: '取消' }));
        await userEvent.click(screen.getByRole('button', { name: '关联项目' }));
        expect(screen.getByRole('link', { name: '客户管理一期' })).toBeInTheDocument();
        await userEvent.click(screen.getByRole('button', { name: '目标对齐' }));
        expect(screen.getByRole('link', { name: '研发交付目标 →' })).toHaveAttribute('href', '/okr/objectives/child?period=2026%20Q4');
        await userEvent.click(screen.getByRole('button', { name: '更新记录' }));
        expect(screen.getByText('确认业务结果')).toBeInTheDocument();
    });
    it('renders project detail tasks, members, metadata, gantt and activity', async () => {
        fakeApi({ 'GET /api/okr/state': () => ({ status: 200, body: okrFixture() }) });
        render(page('/projects/p1', 'projects'));
        await userEvent.click(await screen.findByRole('button', { name: '编辑项目' }));
        expect(screen.getByLabelText('项目名称')).toHaveValue('客户管理一期');
        await userEvent.click(screen.getByRole('button', { name: '取消' }));
        await userEvent.click(screen.getByRole('button', { name: '创建任务' }));
        expect(screen.getByLabelText('执行人')).toHaveValue('m-admin');
        await userEvent.click(screen.getByRole('button', { name: '取消' }));
        await userEvent.click(screen.getByRole('button', { name: '项目成员' }));
        expect(screen.getByRole('form', { name: '项目成员' })).toBeInTheDocument();
        expect(screen.getByLabelText('姚金刚')).toBeDisabled();
        await userEvent.click(screen.getByRole('button', { name: '取消' }));
        await userEvent.click(screen.getByRole('button', { name: '甘特图' }));
        expect(screen.getByLabelText('任务依赖关系')).toBeInTheDocument();
        await userEvent.click(screen.getByRole('button', { name: '动态' }));
        expect(screen.getByText('创建关键任务')).toBeInTheDocument();
        await userEvent.click(screen.getByRole('button', { name: '任务' }));
        expect(screen.getByRole('link', { name: '实现客户列表' })).toBeInTheDocument();
    });
    it('loads only permitted work evidence and removes a link through the current version', async () => {
        const b = okrFixture();
        let linked = true;
        const work = { id: 'w1', title: '客户列表联调', memberId: 'm-admin', localDate: '2026-11-14', artifacts: [{ id: 'a1', title: '代码评审', kind: 'pr', url: 'https://github.com/example/repo/pull/1' }, { id: 'a2', title: '文本证据', kind: 'note', url: 'javascript:alert(1)' }] };
        const { calls } = fakeApi({ 'GET /api/okr/state': () => ({ status: 200, body: { ...b, workLinks: linked ? [{ taskId: 't1', work }] : [] } }), 'DELETE /api/okr/tasks/t1/work-links/w1': () => { linked = false; return { status: 200, body: { id: 't1', version: 2 } }; } });
        render(page('/key-tasks/t1', 'key-tasks'));
        expect(await screen.findByRole('link', { name: '代码评审' })).toHaveAttribute('rel', 'noopener noreferrer');
        expect(screen.queryByRole('link', { name: '文本证据' })).not.toBeInTheDocument();
        await userEvent.click(screen.getByRole('button', { name: '编辑任务' }));
        expect(screen.getByLabelText('任务标题')).toHaveValue('实现客户列表');
        await userEvent.click(screen.getByRole('button', { name: '取消' }));
        await userEvent.click(screen.getByRole('button', { name: '设置前置任务' }));
        expect(screen.getByRole('form', { name: '设置前置任务' })).toBeInTheDocument();
        await userEvent.click(screen.getByRole('button', { name: '取消' }));
        await userEvent.click(screen.getByRole('button', { name: '解除关联' }));
        expect(await screen.findByText('暂无关联工作')).toBeInTheDocument();
        expect(calls.find(c => c.method === 'DELETE')?.body).toEqual({ version: 1 });
    });
    it('filters before rendering and requests an explicit quarter without local storage', async () => {
        const b = okrFixture();
        const { calls } = fakeApi({ 'GET /api/okr/state': call => ({ status: 200, body: { ...b, context: { ...b.context, selectedPeriod: call.path.includes('2027') ? '2027 Q1' : '2026 Q4' } } }) });
        render(page('/projects', 'projects'));
        await screen.findByRole('link', { name: '客户管理一期' });
        await userEvent.selectOptions(screen.getByLabelText('项目状态'), 'attention');
        expect(screen.getByText('没有符合筛选条件的项目')).toBeInTheDocument();
        await userEvent.selectOptions(screen.getByLabelText('项目状态'), 'all');
        await userEvent.selectOptions(screen.getByLabelText('归属团队'), 'd1');
        await userEvent.selectOptions(screen.getByLabelText('项目负责人'), 'm-staff');
        expect(screen.getByText('没有符合筛选条件的项目')).toBeInTheDocument();
        await userEvent.selectOptions(screen.getByLabelText('项目负责人'), 'all');
        fireEvent.change(screen.getByLabelText('搜索项目'), { target: { value: '无匹配' } });
        expect(screen.getByText('没有符合筛选条件的项目')).toBeInTheDocument();
        fireEvent.change(screen.getByLabelText('搜索项目'), { target: { value: '' } });
        expect(screen.getByRole('link', { name: '客户管理一期' })).toBeInTheDocument();
        await userEvent.selectOptions(screen.getByLabelText('目标季度'), '2027 Q1');
        await waitFor(() => expect(calls.some(c => c.path === '/api/okr/state?period=2027%20Q1')).toBe(true));
        expect(localStorage.length).toBe(0);
    });
    it('filters tasks and keeps scope counts before status and search filters', async () => {
        fakeApi({ 'GET /api/okr/state': () => ({ status: 200, body: okrFixture() }) });
        render(page('/key-tasks', 'key-tasks'));
        await screen.findByRole('link', { name: '客户模块验收' });
        await userEvent.click(screen.getByRole('button', { name: '我的任务' }));
        expect(screen.queryByRole('link', { name: '客户模块验收' })).not.toBeInTheDocument();
        expect(screen.getAllByText('关键任务').find(node => node.closest('.metric'))?.closest('.metric')).toHaveTextContent('1 项');
        await userEvent.click(screen.getByRole('button', { name: '范围内任务' }));
        await userEvent.selectOptions(screen.getByLabelText('所属项目'), 'p1');
        await userEvent.click(screen.getByRole('button', { name: /已完成\s*0/ }));
        expect(screen.getByText('当前筛选条件下暂无关键任务')).toBeInTheDocument();
        expect(screen.getAllByText('关键任务').find(node => node.closest('.metric'))?.closest('.metric')).toHaveTextContent('2 项');
        await userEvent.click(screen.getByRole('button', { name: /全部\s*2/ }));
        await userEvent.selectOptions(screen.getByLabelText('任务执行人'), 'agent');
        expect(screen.getByRole('link', { name: '客户模块验收' })).toBeInTheDocument();
        expect(screen.queryByRole('link', { name: '实现客户列表' })).not.toBeInTheDocument();
        await userEvent.click(screen.getByRole('button', { name: '创建任务' }));
        expect(screen.getAllByLabelText('所属项目', { selector: 'select' }).at(-1)).toHaveValue('p1');
    });
    it('uses team scope for leads and shows an unavailable detail without hidden metadata', async () => {
        const b = okrFixture(), s = { ...b, context: { ...b.context, canManageAll: false }, objectives: [{ ...b.objectives[0]!, level: 'team' as const, departmentId: 'd1' }] };
        fakeApi({ 'GET /api/okr/state': () => ({ status: 200, body: s }) });
        const { unmount } = render(page());
        expect(await screen.findByRole('button', { name: '团队', pressed: true })).toBeInTheDocument();
        await userEvent.selectOptions(screen.getByLabelText('归属团队'), 'd1');
        expect(screen.getByRole('link', { name: '交付客户管理能力' })).toBeInTheDocument();
        unmount();
        render(page('/key-tasks/hidden', 'key-tasks'));
        expect(await screen.findByText('记录不存在或已超出可见范围')).toBeInTheDocument();
        expect(screen.getByRole('link', { name: '返回列表' })).toHaveAttribute('href', '/key-tasks?period=2026%20Q4');
    });
    it('keeps submitted draft read-only if refreshed capabilities revoke access', async () => {
        const b = okrFixture();
        let revoke = false;
        fakeApi({ 'GET /api/okr/state': () => ({ status: 200, body: { ...b, tasks: b.tasks.map(t => ({ ...t, canUpdate: !revoke })) } }), 'PATCH /api/okr/tasks/t1': () => { revoke = true; return { status: 409, body: { error: 'OKR_CHANGED' } }; } });
        render(page('/key-tasks/t1', 'key-tasks'));
        await userEvent.click(await screen.findByRole('button', { name: '更新进度' }));
        fireEvent.change(screen.getByRole('spinbutton', { name: '任务达成度' }), { target: { value: '81' } });
        await userEvent.click(screen.getByRole('button', { name: '保存进度' }));
        await waitFor(() => expect(screen.getByRole('spinbutton', { name: '任务达成度' })).toBeDisabled());
        expect(screen.getByRole('spinbutton', { name: '任务达成度' })).toHaveValue(81);
        expect(screen.getByText('权限或状态已变化，请关闭表单后刷新')).toBeInTheDocument();
    });
    it('keeps an in-flight save busy and reports a refresh failure after a successful mutation', async () => {
        const b = okrFixture();
        let done!: () => void;
        const gate = new Promise<void>(resolve => { done = resolve; });
        let fail = false;
        const { fetchMock, calls } = fakeApi({ 'GET /api/okr/state': () => ({ status: fail ? 500 : 200, body: fail ? { error: 'FAILED' } : b }), 'POST /api/okr/key-results/kr1/check-ins': () => { fail = true; return { status: 200, body: { id: 'kr1', version: 2 } }; } });
        render(page());
        await userEvent.click(await screen.findByRole('button', { name: '更新结果' }));
        const fallback = fetchMock.getMockImplementation()!;
        fetchMock.mockImplementation(async (input, init) => { if (init?.method === 'POST')
            await gate; return fallback(input, init); });
        await userEvent.click(screen.getByRole('button', { name: '保存更新' }));
        expect(screen.getByRole('button', { name: '保存中…' })).toBeDisabled();
        await act(async () => done());
        expect(await screen.findByRole('status')).toHaveTextContent('已保存，数据刷新失败');
        expect(screen.getByRole('alert')).toHaveTextContent('加载失败');
        expect(calls.filter(c => c.method === 'POST')).toHaveLength(1);
    });
    it('lets a team lead create a project for an assigned visible company KR', async () => {
        const b = okrFixture(), s = { ...b, context: { ...b.context, canManageAll: false, canCreateCompany: false }, objectives: [{ ...b.objectives[0]!, summaryOnly: true, canManage: false, progress: null }], keyResults: [{ ...b.keyResults[0]!, canManage: false, canUpdate: true }] };
        fakeApi({ 'GET /api/okr/state': () => ({ status: 200, body: s }) });
        render(page('/projects', 'projects'));
        await userEvent.click(await screen.findByRole('button', { name: '创建项目' }));
        expect(screen.getByLabelText('主关键结果')).toHaveValue('kr1');
        expect(screen.getAllByRole('button', { name: '创建项目' }).at(-1)).toBeEnabled();
    });
    it('keeps completed projects editable while disabling member, scheduling and progress mutations', async () => {
        const b = okrFixture(), s = { ...b, projects: [{ ...b.projects[0]!, status: 'completed' as const, progress: 100 }] };
        fakeApi({ 'GET /api/okr/state': () => ({ status: 200, body: s }) });
        const { unmount } = render(page('/projects/p1', 'projects'));
        expect(await screen.findByRole('button', { name: '编辑项目' })).toBeEnabled();
        expect(screen.getByRole('button', { name: '项目成员' })).toBeDisabled();
        expect(screen.getByRole('button', { name: '创建任务' })).toBeDisabled();
        expect(screen.getAllByRole('button', { name: '更新进度' }).every(b => b.hasAttribute('disabled'))).toBe(true);
        await userEvent.click(screen.getByRole('button', { name: '编辑项目' }));
        expect(screen.getByLabelText('项目状态')).toHaveValue('completed');
        expect(screen.queryByRole('option', { name: '已取消' })).not.toBeInTheDocument();
        expect(screen.getByRole('option', { name: '进行中' })).toBeInTheDocument();
        unmount();
        render(page('/key-tasks/t1', 'key-tasks'));
        expect(await screen.findByRole('button', { name: '更新进度' })).toBeDisabled();
        expect(screen.getByRole('button', { name: '编辑任务' })).toBeDisabled();
    });
    it('keeps a new quarter selected when a prior-quarter save finishes later', async () => {
        const b=okrFixture();let release!:()=>void;const gate=new Promise<void>(resolve=>{release=resolve;});
        const {calls,fetchMock}=fakeApi({'GET /api/okr/state':call=>{const selectedPeriod=call.path.includes('2027')?'2027 Q1':'2026 Q4';return {status:200,body:{...b,context:{...b.context,selectedPeriod},objectives:b.objectives.map(o=>({...o,period:selectedPeriod}))}};},'POST /api/okr/key-results/kr1/check-ins':()=>({status:200,body:{id:'kr1',version:2}})});
        render(page());await userEvent.click(await screen.findByRole('button',{name:'更新结果'}));const fallback=fetchMock.getMockImplementation()!;fetchMock.mockImplementation(async(input,init)=>{if(init?.method==='POST')await gate;return fallback(input,init);});await userEvent.click(screen.getByRole('button',{name:'保存更新'}));
        await userEvent.selectOptions(screen.getByLabelText('目标季度'),'2027 Q1');await waitFor(()=>expect(screen.getByLabelText('目标季度')).toHaveValue('2027 Q1'));await act(async()=>release());
        await waitFor(()=>expect(document.querySelector('.okr-page')).toHaveAttribute('aria-busy','false'));expect(screen.getByLabelText('目标季度')).toHaveValue('2027 Q1');expect(calls.filter(c=>c.method==='GET').at(-1)?.path).toBe('/api/okr/state?period=2027%20Q1');
    });
    it('preserves the selected historical quarter in detail and back links', async () => {
        const b=okrFixture(),s={...b,context:{...b.context,selectedPeriod:'2027 Q1'},objectives:b.objectives.map(o=>({...o,period:'2027 Q1'}))};const {calls}=fakeApi({'GET /api/okr/state':()=>({status:200,body:s})});render(page('/okr?period=2027%20Q1'));const link=await screen.findByRole('link',{name:'交付客户管理能力'});expect(link).toHaveAttribute('href','/okr/objectives/o1?period=2027%20Q1');await userEvent.click(link);expect(screen.getByRole('button',{name:'编辑目标'})).toBeInTheDocument();expect(screen.getByRole('link',{name:'OKR 管理'})).toHaveAttribute('href','/okr?period=2027%20Q1');expect(calls.every(c=>c.path.includes('period=2027%20Q1'))).toBe(true);
    });
    it('creates an initial todo task then sends doing with its first progress update',async()=>{
        const base=okrFixture();let s=base;const {calls}=fakeApi({'GET /api/okr/state':()=>({status:200,body:s}),'POST /api/okr/tasks':call=>{s={...s,tasks:[...s.tasks,{...base.tasks[0]!,id:'new-task',title:String((call.body as {title:string}).title),progress:0,status:'todo',note:''}]};return {status:201,body:{id:'new-task',version:1}};},'PATCH /api/okr/tasks/new-task':()=>{s={...s,tasks:s.tasks.map(t=>t.id==='new-task'?{...t,progress:75,status:'doing',version:2}:t)};return {status:200,body:{id:'new-task',version:2}};}});
        render(page('/key-tasks','key-tasks'));await userEvent.click(await screen.findByRole('button',{name:'创建任务'}));fireEvent.change(screen.getByLabelText('任务标题'),{target:{value:'新建任务首次汇报'}});await userEvent.click(screen.getAllByRole('button',{name:'创建任务'}).at(-1)!);const row=await screen.findByRole('row',{name:/新建任务首次汇报/});await userEvent.click(within(row).getByRole('button',{name:'更新进度'}));fireEvent.change(screen.getByRole('spinbutton',{name:'任务达成度'}),{target:{value:'75'}});await userEvent.click(screen.getByRole('button',{name:'保存进度'}));await waitFor(()=>expect(screen.getByRole('row',{name:/新建任务首次汇报/})).toHaveTextContent('75%'));expect(calls.find(c=>c.method==='PATCH')?.body).toMatchObject({version:1,progress:75,status:'doing'});
    });
    it('marks a stopped assignee beside their retained task owner',async()=>{
        const b=okrFixture(),s={...b,members:b.members.map(m=>m.id==='m-admin'?{...m,status:'disabled' as const}:m)};fakeApi({'GET /api/okr/state':()=>({status:200,body:s})});render(page('/key-tasks','key-tasks'));const row=await screen.findByRole('row',{name:/实现客户列表/});expect(within(row).getByText('已停用')).toBeInTheDocument();
    });
    it('browses cancelled tasks separately from active queues and preserves cancellation counts',async()=>{
        const b=okrFixture(),cancelled={...b.tasks[0]!,id:'cancelled-task',title:'已取消的旧版客户导入',status:'cancelled' as const,progress:98},s={...b,tasks:[...b.tasks,cancelled]};fakeApi({'GET /api/okr/state':()=>({status:200,body:s})});const {unmount}=render(page('/key-tasks','key-tasks'));await screen.findByRole('row',{name:/实现客户列表/});expect(screen.queryByRole('link',{name:cancelled.title})).not.toBeInTheDocument();expect(screen.getAllByText('关键任务').find(node=>node.closest('.metric'))?.closest('.metric')).toHaveTextContent('2 项');await userEvent.click(screen.getByRole('button',{name:/已取消\s*1/}));expect(screen.getByRole('link',{name:cancelled.title})).toHaveAttribute('href','/key-tasks/cancelled-task?period=2026%20Q4');expect(screen.queryByRole('link',{name:'实现客户列表'})).not.toBeInTheDocument();unmount();render(page('/projects/p1','projects'));expect(await screen.findByText('已完成 / 有效任务 · 已取消 1 项')).toBeInTheDocument();expect(screen.getAllByText('关键任务').find(node=>node.closest('.metric'))?.closest('.metric')).toHaveTextContent('0 / 2');await userEvent.click(screen.getByRole('button',{name:/已取消.*1/}));expect(screen.getByRole('link',{name:cancelled.title})).toBeInTheDocument();
    });
    it('keeps a cancelled project out of active queues while retaining direct task history',async()=>{
        const b=okrFixture(),s={...b,projects:[{...b.projects[0]!,status:'cancelled' as const,canManage:false,canUpdate:false}],tasks:b.tasks.map(t=>({...t,canManage:false,canUpdate:false,canLink:false}))};fakeApi({'GET /api/okr/state':()=>({status:200,body:s})});const {unmount}=render(page('/key-tasks','key-tasks'));expect(await screen.findByText('当前筛选条件下暂无关键任务')).toBeInTheDocument();unmount();render(page('/key-tasks/t1','key-tasks'));expect(await screen.findByText('创建关键任务')).toBeInTheDocument();expect(screen.getByRole('heading',{name:'实现客户列表'})).toBeInTheDocument();
    });
    it('removes a task and its linked work when a mutation404 refresh no longer permits it',async()=>{
        const b=okrFixture();let denied=false;const work={id:'secret-work',title:'权限变化前的工作证据',memberId:'m-admin',localDate:'2026-11-14',artifacts:[]};fakeApi({'GET /api/okr/state':()=>({status:200,body:denied?{...b,tasks:[],workLinks:[]}:{...b,workLinks:[{taskId:'t1',work}]}}),'PATCH /api/okr/tasks/t1':()=>{denied=true;return{status:404,body:{error:'NOT_FOUND'}};}});render(page('/key-tasks/t1','key-tasks'));await userEvent.click(await screen.findByRole('button',{name:'更新进度'}));fireEvent.change(screen.getByRole('spinbutton',{name:'任务达成度'}),{target:{value:'82'}});await userEvent.click(screen.getByRole('button',{name:'保存进度'}));expect(await screen.findByText('记录不存在或已超出可见范围')).toBeInTheDocument();expect(screen.queryByRole('heading',{name:'实现客户列表'})).not.toBeInTheDocument();expect(screen.queryByText(work.title)).not.toBeInTheDocument();expect(screen.queryByRole('form')).not.toBeInTheDocument();
    });
    it('refreshes a mutation403 into a still-readable task with a disabled preserved editor',async()=>{
        const b=okrFixture();let denied=false;fakeApi({'GET /api/okr/state':()=>({status:200,body:{...b,tasks:b.tasks.map(t=>({...t,canUpdate:!denied}))}}),'PATCH /api/okr/tasks/t1':()=>{denied=true;return{status:403,body:{error:'FORBIDDEN'}};}});render(page('/key-tasks/t1','key-tasks'));await userEvent.click(await screen.findByRole('button',{name:'更新进度'}));fireEvent.change(screen.getByRole('spinbutton',{name:'任务达成度'}),{target:{value:'82'}});await userEvent.click(screen.getByRole('button',{name:'保存进度'}));await waitFor(()=>expect(screen.getByRole('spinbutton',{name:'任务达成度'})).toBeDisabled());expect(screen.getByRole('spinbutton',{name:'任务达成度'})).toHaveValue(82);
    });
    it('clears protected state and refreshes the session when authorization refresh returns401',async()=>{
        const b=okrFixture();let expired=false;const refresh=vi.fn(async()=>{});fakeApi({'GET /api/okr/state':()=>({status:expired?401:200,body:expired?{error:'UNAUTHENTICATED'}:b}),'PATCH /api/okr/tasks/t1':()=>{expired=true;return{status:403,body:{error:'FORBIDDEN'}};}});render(page('/key-tasks/t1','key-tasks',refresh));await userEvent.click(await screen.findByRole('button',{name:'更新进度'}));await userEvent.click(screen.getByRole('button',{name:'保存进度'}));expect(await screen.findByText('登录已过期，请重新登录')).toBeInTheDocument();expect(screen.queryByRole('heading',{name:'实现客户列表'})).not.toBeInTheDocument();expect(screen.queryByRole('form')).not.toBeInTheDocument();expect(screen.getByRole('link',{name:'重新登录'})).toHaveAttribute('href','/');expect(refresh).toHaveBeenCalledTimes(1);
    });
    it('shows an expired-session path without requiring an authentication provider',async()=>{
        fakeApi({'GET /api/okr/state':()=>({status:401,body:{error:'UNAUTHENTICATED'}})});render(<MemoryRouter><OkrWorkspace module="okr"/></MemoryRouter>);expect(await screen.findByRole('link',{name:'重新登录'})).toBeInTheDocument();
    });
    it('retries a project description edit without reverting a concurrent untouched title change',async()=>{
        const b=okrFixture();let state=b,attempt=0;const {calls}=fakeApi({'GET /api/okr/state':()=>({status:200,body:state}),'PATCH /api/okr/projects/p1':()=>{attempt++;state={...state,projects:[{...state.projects[0]!,title:'并发更新的项目名称',version:attempt+1}]};return{status:attempt===1?409:200,body:attempt===1?{error:'OKR_CHANGED'}:{id:'p1',version:3}};}});render(page('/projects/p1','projects'));await userEvent.click(await screen.findByRole('button',{name:'编辑项目'}));fireEvent.change(screen.getByLabelText('项目说明'),{target:{value:'本次只更新说明'}});await userEvent.click(screen.getByRole('button',{name:'保存项目'}));await screen.findByText(/数据已更新/);expect(screen.getByLabelText('项目名称')).toHaveValue('并发更新的项目名称');expect(screen.getByLabelText('项目说明')).toHaveValue('本次只更新说明');await userEvent.click(screen.getByRole('button',{name:'保存项目'}));await waitFor(()=>expect(calls.filter(c=>c.method==='PATCH')).toHaveLength(2));expect(calls.filter(c=>c.method==='PATCH')[1]?.body).toEqual({version:2,description:'本次只更新说明'});
    });
    it('browses cancelled projects and their preserved readonly task records',async()=>{
        const b=okrFixture(),s={...b,projects:[{...b.projects[0]!,status:'cancelled' as const,canManage:false,canUpdate:false}]};fakeApi({'GET /api/okr/state':()=>({status:200,body:s})});const {unmount}=render(page('/projects','projects'));expect(await screen.findByText('没有符合筛选条件的项目')).toBeInTheDocument();await userEvent.selectOptions(screen.getByLabelText('项目状态'),'cancelled');await userEvent.click(screen.getByRole('link',{name:'客户管理一期'}));expect(screen.getByRole('link',{name:'实现客户列表'})).toBeInTheDocument();expect(screen.getAllByRole('button',{name:'更新进度'}).every(button=>button.hasAttribute('disabled'))).toBe(true);await userEvent.click(screen.getByRole('button',{name:'动态'}));expect(screen.getByText('创建关键任务')).toBeInTheDocument();unmount();render(page('/key-tasks','key-tasks'));await userEvent.click(await screen.findByRole('button',{name:/已取消\s*2/}));expect(screen.getByRole('link',{name:'实现客户列表'})).toBeInTheDocument();expect(screen.getByRole('row',{name:/实现客户列表/})).toHaveTextContent('项目已取消');
    });
    it.each([false, true])('offers cancelled-task progress only with management capability %s', async canManage => {
        const b=okrFixture(),s={...b,tasks:[{...b.tasks[0]!,status:'cancelled' as const,canManage,canUpdate:true}]};fakeApi({'GET /api/okr/state':()=>({status:200,body:s})});render(page('/key-tasks/t1','key-tasks'));const button=await screen.findByRole('button',{name:'更新进度'});if(canManage){expect(button).toBeEnabled();await userEvent.click(button);expect(screen.getByRole('form',{name:'更新任务进度'})).toBeInTheDocument();}else{expect(button).toBeDisabled();await userEvent.click(button);expect(screen.queryByRole('form')).not.toBeInTheDocument();}
    });

});
