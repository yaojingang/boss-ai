import { render,screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { describe,expect,it } from 'vitest';
import { AuthContext } from '../src/auth.js';
import { SkillsPage } from '../src/skills.js';
import { fakeApi, ADMIN_ME as BASE_ME, STAFF_ME } from './fake-api.js';
const ADMIN_ME={...BASE_ME,member:{...BASE_ME.member,id:'00000000-0000-4000-8000-000000000001'},permissions:[...BASE_ME.permissions,'boss.skills.manage']};

const skill={id:'skill-1',name:'product-build',version:'1.0.0',description:'构建产品',source:{id:'source-1',name:'构建系统'},owner:{id:ADMIN_ME.member.id,name:'负责人'},manifest:{},status:'active',todayRuns:1};
function show(me=ADMIN_ME){render(<MemoryRouter><AuthContext.Provider value={{me,refresh:async()=>{},signOut:async()=>{}}}><SkillsPage/></AuthContext.Provider></MemoryRouter>);}
const base={
  'GET /api/skills':()=>({status:200,body:{items:[],nextCursor:null}}),
  'GET /api/personal-tokens':()=>({status:200,body:{items:[],nextCursor:null}}),
  'GET /api/personal-tokens/subjects':()=>({status:200,body:{items:[{id:ADMIN_ME.member.id,name:'本人',kind:'human'}],nextCursor:null}}),
};
describe('Skill integration page',()=>{
  it('shows real empty states and validates registration before sending the manifest',async()=>{
    const calls=fakeApi({...base,'GET /api/sources':()=>({status:200,body:{items:[{id:'source-1',name:'构建系统',kind:'system'}],nextCursor:null}}),'POST /api/skills':()=>({status:200,body:skill})});show();
    await screen.findByText('尚未注册 Skill');await userEvent.click(screen.getByRole('button',{name:'注册 Skill'}));
    expect(screen.getByRole('button',{name:'保存清单'})).toBeDisabled();
    await userEvent.selectOptions(screen.getByLabelText('接入源'),'source-1');
    await userEvent.clear(screen.getByLabelText('Skill 清单'));await userEvent.type(screen.getByLabelText('Skill 清单'),'invalid');
    expect(screen.getByRole('button',{name:'保存清单'})).toBeDisabled();
    const input={name:'product-build',version:'1.0.0',owner:ADMIN_ME.member.id,description:'构建产品',inputs:{},outputs:{},value_tags:[]};
    await userEvent.clear(screen.getByLabelText('Skill 清单'));await userEvent.paste(JSON.stringify(input));
    await userEvent.click(screen.getByRole('button',{name:'保存清单'}));expect(calls.calls.some(call=>call.method==='POST'&&JSON.stringify(call.body)===JSON.stringify({sourceId:'source-1',manifest:input}))).toBe(true);
  });
  it('shows a personal token once and clears it after acknowledgement, then revokes it',async()=>{
    let issued=false;const metadata={id:'token-1',name:'Codex',memberId:ADMIN_ME.member.id,prefix:'boss_example',expiresAt:'2027-02-11T00:00:00Z',revokedAt:null,createdAt:'2026-11-13T00:00:00Z'};
    fakeApi({...base,'GET /api/personal-tokens':()=>({status:200,body:{items:issued?[metadata]:[],nextCursor:null}}),'POST /api/personal-tokens':()=>{issued=true;return{status:201,body:{...metadata,token:'boss_'+'x'.repeat(43)}};},'DELETE /api/personal-tokens/token-1':()=>({status:204})});show();
    await screen.findByText('尚未创建个人令牌');expect(screen.getByRole('button',{name:'创建个人令牌'})).toBeDisabled();
    await userEvent.type(screen.getByLabelText('令牌名称'),'Codex');await userEvent.click(screen.getByRole('button',{name:'创建个人令牌'}));
    expect(await screen.findByLabelText('新个人令牌')).toHaveValue('boss_'+'x'.repeat(43));expect(screen.getByRole('button',{name:'创建个人令牌'})).toBeDisabled();
    await userEvent.click(screen.getByRole('button',{name:'我已保存令牌'}));expect(screen.queryByLabelText('新个人令牌')).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button',{name:'吊销 Codex'}));await userEvent.click(screen.getByRole('button',{name:'确认吊销'}));
  });
  it('loads run history, safe output links and registry pagination',async()=>{
    fakeApi({...base,'GET /api/skills':call=>({status:200,body:{items:[{...skill,id:new URL(call.path,'http://localhost').searchParams.has('cursor')?'skill-2':'skill-1'}],nextCursor:new URL(call.path,'http://localhost').searchParams.has('cursor')?null:'skill-1'}}),'GET /api/skills/skill-1/runs':()=>({status:200,body:{items:[{id:'run-1',member:{id:'agent',name:'构建 Agent'},startedAt:'2026-11-13T01:00:00Z',durationMs:1234,tokens:'123',status:'succeeded',result:'构建通过',artifacts:[{title:'构建报告',url:'https://example.com/report',kind:'report'}]}],nextCursor:null}})});show();
    await screen.findByText('product-build');await userEvent.click(screen.getByRole('button',{name:'查看 product-build 运行'}));
    expect(await screen.findByRole('link',{name:'构建报告'})).toHaveAttribute('rel','noopener noreferrer');
    await userEvent.click(screen.getByRole('button',{name:'加载更多 Skill'}));expect(screen.getAllByText('product-build')).toHaveLength(2);
  });
  it('offers a real retry when registry loading fails',async()=>{
    let failed=true;fakeApi({...base,'GET /api/skills':()=>failed?{status:500}:{status:200,body:{items:[],nextCursor:null}}});show();
    await screen.findByText('Skill 列表加载失败');failed=false;await userEvent.click(screen.getByRole('button',{name:'重试 Skill 列表'}));expect(await screen.findByText('尚未注册 Skill')).toBeInTheDocument();
  });
  it('recovers the registration source picker after a source-loading failure',async()=>{
    let failed=true;fakeApi({...base,'GET /api/sources':()=>failed?{status:500}:{status:200,body:{items:[{id:'source-1',name:'构建系统',kind:'system'}],nextCursor:null}}});show();
    await screen.findByText('尚未注册 Skill');await userEvent.click(screen.getByRole('button',{name:'注册 Skill'}));await screen.findByText('接入源加载失败');failed=false;
    await userEvent.click(screen.getByRole('button',{name:'重试接入源'}));expect(await screen.findByRole('option',{name:'构建系统'})).toBeInTheDocument();
  });
  it('recovers run history and preserves empty states when an upstream request fails',async()=>{
    let failed=true;fakeApi({...base,'GET /api/skills':()=>({status:200,body:{items:[skill],nextCursor:null}}),'GET /api/skills/skill-1/runs':()=>failed?{status:503}:{status:200,body:{items:[],nextCursor:null}}});show();
    await screen.findByText('product-build');await userEvent.click(screen.getByRole('button',{name:'查看 product-build 运行'}));await screen.findByText('运行记录加载失败');failed=false;await userEvent.click(screen.getByRole('button',{name:'重试运行记录'}));expect(await screen.findByText('暂无可见运行记录')).toBeInTheDocument();await userEvent.click(screen.getByRole('button',{name:'关闭运行记录'}));expect(screen.queryByText('暂无可见运行记录')).not.toBeInTheDocument();
  });
  it('retries token and subject loading together, and never shows a token from a failed issuance',async()=>{
    let failed=true;fakeApi({...base,'GET /api/personal-tokens/subjects':()=>failed?{status:503}:base['GET /api/personal-tokens/subjects'](),'POST /api/personal-tokens':()=>({status:403})});show();
    await screen.findByText('个人令牌加载失败');failed=false;await userEvent.click(screen.getByRole('button',{name:'重试个人令牌'}));await userEvent.type(screen.getByLabelText('令牌名称'),'Codex');await userEvent.click(screen.getByRole('button',{name:'创建个人令牌'}));expect(await screen.findByText('权限不足，请刷新页面')).toBeInTheDocument();expect(screen.queryByLabelText('新个人令牌')).not.toBeInTheDocument();
  });
  it('renders expired personal tokens with a gray badge and avoids mislabeling unloaded subject pages',async()=>{
    const expired={id:'token-exp',name:'旧令牌',memberId:'00000000-0000-4000-8000-000000000099',prefix:'boss_expired',expiresAt:'2020-01-01T00:00:00Z',revokedAt:null,createdAt:'2019-10-01T00:00:00Z'};
    fakeApi({
      ...base,
      'GET /api/personal-tokens':()=>({status:200,body:{items:[expired],nextCursor:null}}),
      'GET /api/personal-tokens/subjects':()=>({status:200,body:{items:[{id:ADMIN_ME.member.id,name:'本人',kind:'human'}],nextCursor:'more-subjects'}}),
    });
    show();
    const badge=await screen.findByText('已过期');
    expect(badge).toHaveClass('bd','gray');
    expect(badge).not.toHaveClass('green');
    expect(screen.queryByText('成员已不可用')).not.toBeInTheDocument();
  });
  it('offers employee Skill package downloads and step-by-step MCP setup, while exposing boss-admin download only to system_admin',async()=>{
    fakeApi(base);
    const {unmount}=render(<MemoryRouter><AuthContext.Provider value={{me:STAFF_ME,refresh:async()=>{},signOut:async()=>{}}}><SkillsPage/></AuthContext.Provider></MemoryRouter>);
    expect(await screen.findByRole('link',{name:'下载 boss-collector.zip'})).toHaveAttribute('href','/api/skills/packages/boss-collector.zip');
    expect(screen.getByRole('link',{name:'下载 boss-report.zip'})).toHaveAttribute('href','/api/skills/packages/boss-report.zip');
    expect(screen.queryByRole('link',{name:'下载 boss-admin.zip'})).not.toBeInTheDocument();
    expect(screen.getAllByText(/boss-report\.mjs/).length).toBeGreaterThan(0);
    expect(screen.getByRole('button',{name:'复制 MCP 配置'})).toBeEnabled();
    unmount();

    fakeApi(base);
    show(ADMIN_ME);
    expect(await screen.findByRole('link',{name:'下载 boss-admin.zip'})).toHaveAttribute('href','/api/skills/packages/boss-admin.zip');
  });
});
