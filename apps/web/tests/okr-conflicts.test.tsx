import {act,fireEvent,render,screen,waitFor} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {MemoryRouter,Route,Routes} from 'react-router-dom';
import {describe,it,expect,vi} from 'vitest';
import {AuthContext} from '../src/auth.js';
import {OkrWorkspace} from '../src/okr.js';
import {OkrForm} from '../src/okr-forms.js';
import {DependencyHint} from '../src/okr-shared.js';
import {OkrGantt} from '../src/okr-gantt.js';
import {okrFixture} from './okr-fixture.js';
import {ADMIN_ME,fakeApi} from './fake-api.js';
function page(path='/okr',module:'okr'|'projects'|'key-tasks'='okr'){return <AuthContext.Provider value={{me:ADMIN_ME,signOut:async()=>{},refresh:async()=>{}}}><MemoryRouter initialEntries={[path]}><Routes><Route path={`/${module}`} element={<OkrWorkspace module={module}/>}/><Route path={`/${module}/:id`} element={<OkrWorkspace module={module}/>}/><Route path='/okr/objectives/:id' element={<OkrWorkspace module='okr'/>}/></Routes></MemoryRouter></AuthContext.Provider>;}
describe('OKR conflict and navigation regressions',()=>{
 it('keeps a concurrently added member on409 retry when only removing another member',async()=>{
  const b=okrFixture();let s={...b,projects:[{...b.projects[0]!,memberIds:['m-admin','m-staff']}],tasks:[b.tasks[0]!]};let attempt=0;const {calls}=fakeApi({'GET /api/okr/state':()=>({status:200,body:s}),'PUT /api/okr/projects/p1/members':()=>{attempt++;if(attempt===1){s={...s,projects:[{...s.projects[0]!,memberIds:['m-admin','m-staff','agent'],version:2}]};return{status:409,body:{error:'OKR_CHANGED'}};}return{status:200,body:{id:'p1',version:3}};}});
  render(page('/projects/p1','projects'));await userEvent.click(await screen.findByRole('button',{name:'项目成员'}));await userEvent.click(screen.getByLabelText('林青'));await userEvent.click(screen.getByRole('button',{name:'保存成员'}));await screen.findByText(/数据已更新/);await userEvent.click(screen.getByRole('button',{name:'保存成员'}));await waitFor(()=>expect(calls.filter(c=>c.method==='PUT')).toHaveLength(2));expect(calls.filter(c=>c.method==='PUT')[1]?.body).toEqual({version:2,memberIds:['m-admin','agent']});
 });
 it('keeps a concurrently added dependency on409 retry',async()=>{
  const b=okrFixture(),third={...b.tasks[0]!,id:'t3',title:'最终验收',startDate:'2026-12-01',endDate:'2026-12-02',dependencyIds:['t1']};let s={...b,tasks:[...b.tasks,third]};let attempt=0;const {calls}=fakeApi({'GET /api/okr/state':()=>({status:200,body:s}),'PUT /api/okr/tasks/t3/dependencies':()=>{attempt++;if(attempt===1){s={...s,tasks:s.tasks.map(t=>t.id==='t3'?{...t,dependencyIds:['t1','t2'],version:2}:t)};return{status:409,body:{error:'OKR_CHANGED'}};}return{status:200,body:{id:'t3',version:3}};}});
  render(page('/key-tasks/t3','key-tasks'));await userEvent.click(await screen.findByRole('button',{name:'设置前置任务'}));await userEvent.click(screen.getByLabelText('实现客户列表'));await userEvent.click(screen.getByRole('button',{name:'保存前置任务'}));await screen.findByText(/数据已更新/);await userEvent.click(screen.getByRole('button',{name:'保存前置任务'}));await waitFor(()=>expect(calls.filter(c=>c.method==='PUT')).toHaveLength(2));expect(calls.filter(c=>c.method==='PUT')[1]?.body).toEqual({version:2,dependencyIds:['t2']});
 });
 it('disables creation during a quarter fetch and creates in the requested quarter once ready',async()=>{
  const b=okrFixture();let release!:()=>void;const gate=new Promise<void>(r=>{release=r;});const {calls,fetchMock}=fakeApi({'GET /api/okr/state':call=>({status:200,body:call.path.includes('2027')?{...b,context:{...b.context,selectedPeriod:'2027 Q1'},objectives:b.objectives.map(o=>({...o,period:'2027 Q1'}))}:b}),'POST /api/okr/objectives':()=>({status:200,body:{id:'new',version:1}})});const fallback=fetchMock.getMockImplementation()!;let gateOnce=true;fetchMock.mockImplementation(async(input,init)=>{if(String(input).includes('2027')&&gateOnce){gateOnce=false;await gate;}return fallback(input,init);});
  render(page());await screen.findByRole('button',{name:'创建目标'});await userEvent.selectOptions(screen.getByLabelText('目标季度'),'2027 Q1');
  expect(screen.getByRole('button',{name:'创建目标'})).toBeDisabled();await userEvent.click(screen.getByRole('button',{name:'创建目标'}));expect(screen.queryByRole('form')).not.toBeInTheDocument();
  await act(async()=>release());await waitFor(()=>expect(screen.getByRole('button',{name:'创建目标'})).toBeEnabled());await userEvent.click(screen.getByRole('button',{name:'创建目标'}));expect(screen.getByLabelText('所属季度')).toHaveValue('2027 Q1');fireEvent.change(screen.getByLabelText('目标标题'),{target:{value:'下一季度目标'}});fireEvent.change(screen.getByLabelText('首个关键结果'),{target:{value:'下一季度关键结果'}});await userEvent.click(screen.getAllByRole('button',{name:'创建目标'}).at(-1)!);await waitFor(()=>expect(calls.some(c=>c.method==='POST')).toBe(true));expect(calls.find(c=>c.method==='POST')?.body).toMatchObject({period:'2027 Q1'});
 });
 it('submits the eligible KR actually shown by the project select',async()=>{
  const b=okrFixture(),s={...b,context:{...b.context,canManageAll:false,canCreateCompany:false},objectives:[{...b.objectives[0]!,summaryOnly:true,canManage:false,progress:null}],keyResults:[{...b.keyResults[0]!,id:'read-only-kr',canManage:false,canUpdate:false},{...b.keyResults[0]!,id:'eligible-kr',title:'本人负责的结果',canManage:false,canUpdate:true}]};const save=vi.fn(async()=>true);render(<OkrForm s={s} spec={{kind:'project',objectiveId:'o1'}} onSave={save} onCancel={()=>{}} busy={false} error=""/>);expect(screen.getByLabelText('主关键结果')).toHaveValue('eligible-kr');fireEvent.change(screen.getByLabelText('项目名称'),{target:{value:'结果执行项目'}});await userEvent.click(screen.getByRole('button',{name:'创建项目'}));expect(save).toHaveBeenCalledWith('/api/okr/projects','POST',expect.objectContaining({krId:'eligible-kr'}));
 });
 it('warns about an incomplete predecessor without a date overlap',()=>{
  const b=okrFixture(),s={...b,tasks:[{...b.tasks[0]!,status:'todo' as const,progress:0,endDate:'2026-11-10'}]};render(<DependencyHint s={s} dependencyIds={['t1']} startDate='2026-11-12'/>);expect(screen.getByRole('status')).toHaveTextContent(/依赖|未完成|未满足/);
 });
 it('reanchors a wide Gantt to the quarter after quarter selection changes',async()=>{
  const b=okrFixture(),projects=[{...b.projects[0]!,startDate:'2020-01-01',endDate:'2030-12-31'}],s={...b,projects};const {rerender}=render(<MemoryRouter><OkrGantt s={s} projects={projects}/></MemoryRouter>);await userEvent.click(screen.getByRole('button',{name:'下一时段'}));rerender(<MemoryRouter><OkrGantt s={{...s,context:{...s.context,selectedPeriod:'2029 Q1'}}} projects={projects}/></MemoryRouter>);expect(screen.getByLabelText('当前排期时段')).toHaveTextContent('2029-01-01');
 });
 it('keeps concurrent note and blocked status when retrying only a progress edit after409',async()=>{
  const b=okrFixture();let s=b,attempt=0;const {calls}=fakeApi({'GET /api/okr/state':()=>({status:200,body:s}),'PATCH /api/okr/tasks/t1':()=>{attempt++;if(attempt===1){s={...s,tasks:s.tasks.map(t=>t.id==='t1'?{...t,status:'blocked',note:'并发更新的阻塞原因',version:2}:t)};return{status:409,body:{error:'OKR_CHANGED'}};}return{status:200,body:{id:'t1',version:3}};}});
  render(page('/key-tasks/t1','key-tasks'));await userEvent.click(await screen.findByRole('button',{name:'更新进度'}));fireEvent.change(screen.getByRole('spinbutton',{name:'任务达成度'}),{target:{value:'80'}});await userEvent.click(screen.getByRole('button',{name:'保存进度'}));await screen.findByText(/数据已更新/);await userEvent.click(screen.getByRole('button',{name:'保存进度'}));await waitFor(()=>expect(calls.filter(c=>c.method==='PATCH')).toHaveLength(2));expect(calls.filter(c=>c.method==='PATCH')[1]?.body).toEqual({version:2,progress:80});
 });
 it.each(['done','cancelled'] as const)('clears the unfinished dependency hint when a nonoverlapping predecessor is %s',status=>{
  const b=okrFixture(),s={...b,tasks:[{...b.tasks[0]!,status,progress:status==='done'?100:70,endDate:'2026-11-10'}]};render(<DependencyHint s={s} dependencyIds={['t1']} startDate='2026-11-12'/>);expect(screen.queryByRole('status')).not.toBeInTheDocument();
 });
 it('limits a project created from objective detail to that objective eligible key results',()=>{
  const b=okrFixture(),s={...b,objectives:[{...b.objectives[0]!,id:'other-objective'},...b.objectives],keyResults:[{...b.keyResults[0]!,id:'other-kr',objectiveId:'other-objective',title:'其他目标结果'},...b.keyResults]};render(<OkrForm s={s} spec={{kind:'project',objectiveId:'o1'}} onSave={vi.fn()} onCancel={()=>{}} busy={false} error=""/>);expect(screen.getByLabelText('主关键结果')).toHaveValue('kr1');expect(screen.queryByRole('option',{name:'其他目标结果'})).not.toBeInTheDocument();
 });

});
