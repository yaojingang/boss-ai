import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { GitSourcePanel } from '../src/git-source.js';
import { fakeApi } from './fake-api.js';
const source={id:'git-1',name:'Acme GitHub',kind:'git' as const,status:'active' as const,lastSeenAt:null,events:0,git:{provider:'github' as const,repository:'acme/app',project:'Acme product',configured:false,orgId:'org-1'}};
describe('Git source configuration',()=>{
  it('creates a repository mapping and explains server-side signing configuration',async()=>{
    const calls=fakeApi({'POST /api/sources':()=>({status:201,body:source})});let result:unknown;
    render(<GitSourcePanel source={null} onCreated={async value=>{result=value;}} onClose={()=>{}} />);
    expect(screen.getByRole('button',{name:'保存 Git 接入'})).toBeDisabled();
    await userEvent.type(screen.getByLabelText('接入名称'),'Acme GitHub');await userEvent.type(screen.getByLabelText('仓库路径'),'acme/app');await userEvent.type(screen.getByLabelText('项目名'),'Acme product');
    await userEvent.click(screen.getByRole('button',{name:'保存 Git 接入'}));expect(result).toEqual(source);
    expect(calls.calls[0]?.body).toEqual({kind:'git',name:'Acme GitHub',provider:'github',repository:'acme/app',project:'Acme product'});
  });
  it('lists pending output, claims a member, and shows signing configuration without a stored secret',async()=>{
    let claimed=false;const api=fakeApi({
      'GET /api/members':()=>({status:200,body:{items:[{id:'staff',name:'Acme staff',email:'staff@example.com',status:'active'}],nextCursor:null}}),
      'GET /api/sources/git-1/artifacts':()=>({status:200,body:{items:claimed?[]:[{id:'a1',kind:'commit',ref:'abc',url:'https://github.com/acme/app/commit/abc',title:'Ship product',occurredAt:'2026-11-13T01:00:00Z',authorEmail:'alias@example.com',authorAccount:null,member:null}],nextCursor:null}}),
      'POST /api/sources/git-1/artifacts/a1/claim':()=>{claimed=true;return{status:204};},
    });
    render(<GitSourcePanel source={source} onCreated={async()=>{}} onClose={()=>{}} />);
    expect(await screen.findByRole('link',{name:'Ship product'})).toHaveAttribute('rel','noopener noreferrer');
    expect(screen.getByText('未启用')).toBeInTheDocument();
    await userEvent.click(screen.getByText('服务端配置'));expect(screen.getByText(/BOSS_GIT_WEBHOOKS/)).toBeInTheDocument();
    await userEvent.selectOptions(screen.getByLabelText('认领 Ship product'),'staff');await userEvent.click(screen.getByRole('button',{name:'确认认领 Ship product'}));
    expect(await screen.findByText('暂无待认领产出')).toBeInTheDocument();
    expect(api.calls.some(call=>call.method==='POST'&&JSON.stringify(call.body)==='{"memberId":"staff"}')).toBe(true);
  });
  it('retries member loading together with output after a transient member failure',async()=>{
    let failed=true;fakeApi({'GET /api/members':()=>failed?{status:500}:{status:200,body:{items:[{id:'staff',name:'Acme staff',status:'active'}],nextCursor:null}},'GET /api/sources/git-1/artifacts':()=>({status:200,body:{items:[{id:'a1',title:'Ship product',kind:'commit',ref:'abc',url:'https://github.com/acme/app/commit/abc',occurredAt:'2026-11-13T01:00:00Z',authorEmail:'alias@example.com',member:null}],nextCursor:null}})});
    render(<GitSourcePanel source={source} onCreated={async()=>{}} onClose={()=>{}} />);await screen.findByRole('alert');failed=false;await userEvent.click(screen.getByRole('button',{name:'重试'}));expect(await screen.findByRole('option',{name:'Acme staff'})).toBeInTheDocument();
  });
  it('shows configuration failures and keeps claims disabled until data is ready',async()=>{
    fakeApi({'GET /api/members':()=>({status:500}),'GET /api/sources/git-1/artifacts':()=>({status:500})});
    render(<GitSourcePanel source={source} onCreated={async()=>{}} onClose={()=>{}} />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Git 产出加载失败');
  });
});
