import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it } from 'vitest';
import { TaskTable, type TaskView } from '../src/task-table.js';
const task: TaskView = { id:'task-1',date:'2026-11-13',member:{id:'staff',name:'Acme staff'},title:'Deliver product',project:'Acme',type:'产品能力',status:'done',tokens:100,cost:1,sessions:2,score:80,grade:'A',reason:'已交付',reviewed:false,private:false,edited:false };
describe('task evidence display',()=>{
  it('shows commit and PR links from the API with safe new-window attributes',()=>{
    render(<MemoryRouter><TaskTable title="任务台账" tasks={[{...task,evidence:{commits:2,pullRequests:1,items:[{id:'a1',kind:'commit',ref:'a'.repeat(40),title:'Ship product',url:'https://github.com/acme/app/commit/'+'a'.repeat(40)},{id:'a2',kind:'pr',ref:'4:merged',title:'合并 PR #4 Product',url:'https://github.com/acme/app/pull/4'}]}}]} onChanged={()=>{}} /></MemoryRouter>);
    expect(screen.getByText('2 次提交 · 1 条 PR')).toBeInTheDocument();
    expect(screen.getByRole('link',{name:'Ship product'})).toHaveAttribute('href','https://github.com/acme/app/commit/'+'a'.repeat(40));
    expect(screen.getByRole('link',{name:'合并 PR #4 Product'})).toHaveAttribute('rel','noopener noreferrer');
  });
  it('keeps session evidence readable when no Git output exists',()=>{
    render(<MemoryRouter><TaskTable title="任务台账" tasks={[task]} onChanged={()=>{}} /></MemoryRouter>);
    expect(screen.getByRole('button',{name:'对话详情：Deliver product'})).toHaveTextContent('2 个会话');
  });
});
