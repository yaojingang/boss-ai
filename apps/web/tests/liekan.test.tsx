import { render,screen,within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { it,expect } from 'vitest';
import { LiekanIntegration } from '../src/liekan.js';
import { LoginPage } from '../src/login.js';
import { fakeApi } from './fake-api.js';
it('opens configured gateway reconciliation and runs an authenticated pull',async()=>{
  const api=fakeApi({
    'GET /api/integrations/liekan':()=>({status:200,body:{enabled:true,gateway:true,oidc:true,portalUrl:'https://geo.example.com',outputs:[{sourceId:'s1',project:'Acme'}],lastPull:{date:'2026-11-13',status:'complete',calls:2}}}),
    'GET /api/integrations/liekan/reconciliation':()=>({status:200,body:{date:'2026-11-13',unmatchedCalls:0,items:[{memberId:'m1',memberName:'Staff',model:'model',gatewayTokens:'500',localTokens:'400',difference:'100',costCents:'17'}]}}),
    'POST /api/integrations/liekan/pull':()=>({status:200,body:{status:'complete',calls:2}}),
  });
  render(<div className="cards"><LiekanIntegration/></div>);
  expect(await screen.findByRole('link',{name:'打开猎看 GEO'})).toHaveAttribute('href','https://geo.example.com');
  await userEvent.click(screen.getByRole('button',{name:'拉取与对账'}));
  expect(await screen.findByText('Staff')).toBeInTheDocument();expect(screen.getByText('100')).toBeInTheDocument();
  await userEvent.click(screen.getByRole('button',{name:'立即拉取'}));
  expect(await screen.findByText('拉取完成 · 2 条调用')).toBeInTheDocument();expect(api.calls.some(c=>c.method==='POST')).toBe(true);
});
it('keeps disabled integration actions unavailable and reports load failures',async()=>{
  fakeApi({'GET /api/integrations/liekan':()=>({status:200,body:{enabled:false,gateway:false,oidc:false,outputs:[]}})});
  const view=render(<LiekanIntegration/>);expect(await screen.findAllByText('未启用')).toHaveLength(2);expect(screen.getByRole('button',{name:'拉取与对账'})).toBeDisabled();view.unmount();
  fakeApi({'GET /api/integrations/liekan':()=>({status:503})});render(<LiekanIntegration/>);expect(await screen.findByRole('alert')).toHaveTextContent('猎看集成状态加载失败');
});
it('treats a 404 org-scoped integration response as disabled without showing an error alert',async()=>{
  fakeApi({'GET /api/integrations/liekan':()=>({status:404,body:{error:'NOT_FOUND'}})});
  render(<LiekanIntegration/>);
  expect(await screen.findAllByText('未启用')).toHaveLength(2);
  expect(screen.getByRole('button',{name:'拉取与对账'})).toBeDisabled();
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
});
it('queries the completed business day when the first pull creates its receipt',async()=>{
  let pulled=false;
  const api=fakeApi({
    'GET /api/integrations/liekan':()=>({status:200,body:{enabled:true,gateway:true,oidc:false,outputs:[],lastPull:pulled?{date:'2026-11-13',status:'complete',calls:1}:null}}),
    'GET /api/integrations/liekan/reconciliation':()=>({status:200,body:{date:'2026-11-13',items:[],nextCursor:null,unmatchedCalls:0}}),
    'POST /api/integrations/liekan/pull':()=>{pulled=true;return{status:200,body:{status:'complete',calls:1}};},
  });
  render(<LiekanIntegration/>);await userEvent.click(await screen.findByRole('button',{name:'拉取与对账'}));await userEvent.click(screen.getByRole('button',{name:'立即拉取'}));
  await screen.findByText('拉取完成 · 1 条调用');expect(api.calls.filter(c=>c.path.startsWith('/api/integrations/liekan/reconciliation')).at(-1)?.path).toBe('/api/integrations/liekan/reconciliation?date=2026-11-13');
});
it('loads remaining reconciliation rows and reports failed pulls with a retry',async()=>{
  const api=fakeApi({
    'GET /api/integrations/liekan':()=>({status:200,body:{enabled:true,gateway:true,oidc:false,outputs:[],lastPull:{date:'2026-11-13',status:'failed',calls:0}}}),
    'GET /api/integrations/liekan/reconciliation':call=>({status:200,body:{date:'2026-11-13',items:[],nextCursor:call.path.includes('cursor=')?null:'page2',unmatchedCalls:1}}),
    'POST /api/integrations/liekan/pull':()=>({status:503,body:{error:'INTEGRATION_UNAVAILABLE'}}),
  });
  render(<LiekanIntegration/>);await userEvent.click(await screen.findByRole('button',{name:'拉取与对账'}));
  await userEvent.click(await screen.findByRole('button',{name:'加载更多对账记录'}));expect(api.calls.at(-1)?.path).toContain('cursor=page2');
  expect(screen.getByText('1 条调用未匹配在职成员')).toBeInTheDocument();
  await userEvent.click(screen.getByRole('button',{name:'查询对账'}));await userEvent.click(screen.getByRole('button',{name:'立即拉取'}));
  expect(await screen.findByRole('alert')).toHaveTextContent('猎看接入请求失败');await userEvent.click(screen.getByRole('button',{name:'重试'}));
  await userEvent.click(screen.getByRole('button',{name:'关闭对账'}));expect(screen.queryByRole('region',{name:'猎看 Token 对账'})).not.toBeInTheDocument();
});
it('exposes the OIDC login link only when enabled',async()=>{
  fakeApi({'GET /api/auth/login-options':()=>({status:200,body:{liekan:true}})});const view=render(<LoginPage onSignedIn={()=>{}}/>);
  expect(await screen.findByRole('link',{name:'使用猎看账号登录'})).toHaveAttribute('href','/api/auth/oidc/start');view.unmount();
  fakeApi({'GET /api/auth/login-options':()=>({status:200,body:{liekan:false}})});render(<LoginPage onSignedIn={()=>{}}/>);
  expect(within(screen.getByRole('main')).queryByRole('link',{name:'使用猎看账号登录'})).not.toBeInTheDocument();
});
