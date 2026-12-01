import { test,expect } from '@playwright/test';
import { ADMIN_ME } from './fixtures/api.mjs';
test('opens gateway reconciliation and pulls the previous business day',async({page})=>{
  let pulled=false;
  await page.context().addCookies([{name:'boss_csrf',value:'liekan-csrf',url:'http://127.0.0.1:5199'}]);
  await page.route('**/api/**',async route=>{
    const request=route.request(),url=new URL(request.url());const reply=(status,body)=>route.fulfill({status,contentType:'application/json',body:JSON.stringify(body)});
    if(url.pathname==='/api/me')return reply(200,ADMIN_ME);
    if(url.pathname==='/api/sources')return reply(200,{items:[],nextCursor:null});
    if(url.pathname==='/api/integrations/liekan')return reply(200,{enabled:true,gateway:true,oidc:true,portalUrl:'https://geo.example.com',outputs:[],lastPull:{date:'2026-11-13',status:'complete',calls:2}});
    if(url.pathname.endsWith('/reconciliation')){expect(url.searchParams.get('date')).toBe('2026-11-13');return reply(200,{date:'2026-11-13',unmatchedCalls:0,nextCursor:null,items:[{memberId:'m1',memberName:'Staff',model:'model',gatewayTokens:'500',localTokens:'400',difference:'100',costCents:'17'}]});}
    if(url.pathname.endsWith('/pull')){expect(request.method()).toBe('POST');expect(request.headers()['x-csrf-token']).toBe('liekan-csrf');pulled=true;return reply(200,{status:'complete',calls:2});}
    return reply(404,{});
  });
  await page.goto('/systems');await page.getByRole('button',{name:'拉取与对账'}).click();await expect(page.getByText('Staff',{exact:true})).toBeVisible();
  await page.getByRole('button',{name:'立即拉取'}).click();await expect(page.getByRole('status')).toHaveText('拉取完成 · 2 条调用');expect(pulled).toBe(true);
});
test('offers configured OIDC entry on the login page',async({page})=>{
  await page.route('**/api/**',async route=>{const path=new URL(route.request().url()).pathname;await route.fulfill({status:path==='/api/auth/login-options'?200:401,contentType:'application/json',body:JSON.stringify(path==='/api/auth/login-options'?{liekan:true}:{error:'UNAUTHENTICATED'})});});
  await page.goto('/overview');await expect(page.getByRole('link',{name:'使用猎看账号登录'})).toHaveAttribute('href','/api/auth/oidc/start');
});
