import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it } from 'vitest';
import { ReassessmentsPanel } from '../src/reassessments.js';
import { fakeApi } from './fake-api.js';
const run = { id:'job',from:'2026-11-10',to:'2026-11-13',modelVersion:'v2',status:'queued',updatedTasks:0,skipped:0,failed:0,error:null,createdAt:'2026-11-13T00:00:00Z',finishedAt:null };
const view = (runs:unknown[]=[],available=true) => ({ today:'2026-11-13',modelAvailable:available,runs });
it('validates the range, submits once, and reads the accepted job from the server', async()=>{
  let runs:unknown[]=[];
  const api=fakeApi({'GET /api/value-models/reassessments':()=>({status:200,body:view(runs)}),'POST /api/value-models/reassessments':()=>{runs=[run];return{status:201,body:run};}});
  render(<ReassessmentsPanel version="v2"/>);
  const from=await screen.findByLabelText('重评开始日期');const to=screen.getByLabelText('重评结束日期');
  await userEvent.clear(from);await userEvent.type(from,'2026-10-01');
  expect(screen.getByRole('button',{name:'提交重评'})).toBeDisabled();
  await userEvent.clear(from);await userEvent.type(from,'2026-11-10');
  await userEvent.clear(to);await userEvent.type(to,'2026-11-13');
  await userEvent.click(screen.getByRole('button',{name:'提交重评'}));
  expect(await screen.findByText('等待处理')).toBeInTheDocument();
  expect(screen.getByRole('button',{name:'提交重评'})).toBeDisabled();
  expect(api.calls.find(call=>call.method==='POST')?.body).toEqual({from:'2026-11-10',to:'2026-11-13',baseVersion:'v2'});
});
it('disables unavailable models and keeps operational counts hidden when the server redacts them',async()=>{
  fakeApi({'GET /api/value-models/reassessments':()=>({status:200,body:view([{...run,status:'completed',updatedTasks:null,skipped:null,failed:null}],false)})});
  render(<ReassessmentsPanel version="v2"/>);
  expect(await screen.findByText('评估模型未启用')).toBeInTheDocument();
  expect(screen.getByRole('button',{name:'提交重评'})).toBeDisabled();
  expect(screen.queryByText(/项评分/)).not.toBeInTheDocument();
});
it('shows limits and partial failures as results and can retry a failed status read',async()=>{
  let fail=true;fakeApi({'GET /api/value-models/reassessments':()=>fail?{status:503}:{status:200,body:view([{...run,status:'limited',updatedTasks:2,error:'DAILY_LIMIT'}])}});
  render(<ReassessmentsPanel version="v2"/>);
  expect(await screen.findByRole('alert')).toHaveTextContent('状态加载失败');
  fail=false;await userEvent.click(screen.getByRole('button',{name:'刷新状态'}));
  expect(await screen.findByText('达到今日模型调用上限')).toBeInTheDocument();
  expect(screen.getByText(/已更新 2 项评分/)).toBeInTheDocument();
});
it('keeps an unknown submission outcome distinct from a completed run',async()=>{
  fakeApi({'GET /api/value-models/reassessments':()=>({status:200,body:view()}),'POST /api/value-models/reassessments':()=>({status:503})});
  render(<ReassessmentsPanel version="v2"/>);await screen.findByLabelText('重评开始日期');
  await userEvent.click(screen.getByRole('button',{name:'提交重评'}));
  expect(await screen.findByRole('alert')).toHaveTextContent('提交结果待确认');
  expect(screen.queryByText('重评完成')).not.toBeInTheDocument();
});
