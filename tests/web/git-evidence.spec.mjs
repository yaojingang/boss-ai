import { test, expect } from '@playwright/test';
import { ADMIN_ME } from './fixtures/api.mjs';
async function install(page){
  let source=null;let claimed=false;
  await page.context().addCookies([{name:'boss_csrf',value:'git-csrf',url:'http://127.0.0.1:5199'}]);
  await page.route('**/api/**',async route=>{
    const request=route.request();const path=new URL(request.url()).pathname;const method=request.method();
    const reply=(status,body)=>route.fulfill({status,contentType:'application/json',body:body===undefined?'':JSON.stringify(body)});
    if(method!=='GET'&&request.headers()['x-csrf-token']!=='git-csrf')return reply(403,{error:'CSRF_INVALID'});
    if(path==='/api/me')return reply(200,ADMIN_ME);
    if(path==='/api/sources'&&method==='GET')return reply(200,{items:source?[source]:[],nextCursor:null});
    if(path==='/api/sources'&&method==='POST'){
      const input=request.postDataJSON();expect(input).toEqual({kind:'git',name:'Acme GitHub',provider:'github',repository:'acme/app',project:'Acme product'});
      source={id:'git-1',kind:'git',name:input.name,status:'active',lastSeenAt:null,events:0,git:{provider:'github',repository:input.repository,project:input.project,configured:false,orgId:ADMIN_ME.org.id}};return reply(201,source);
    }
    if(path==='/api/members')return reply(200,{items:[{id:ADMIN_ME.member.id,name:'Acme staff',email:'staff@example.com',status:'active'}],nextCursor:null});
    if(path==='/api/sources/git-1/artifacts')return reply(200,{items:claimed?[]:[{id:'a1',kind:'commit',ref:'a'.repeat(40),url:'https://github.com/acme/app/commit/'+'a'.repeat(40),title:'Deliver product',occurredAt:'2026-11-13T01:00:00Z',authorEmail:'alias@example.com',member:null}],nextCursor:null});
    if(path==='/api/sources/git-1/artifacts/a1/claim'&&method==='POST'){expect(request.postDataJSON()).toEqual({memberId:ADMIN_ME.member.id});claimed=true;return reply(204);}
    if(path==='/api/tasks')return reply(200,{range:{from:'2026-11-07',to:'2026-11-13'},byGrade:{A:1,B:0,C:0,D:0,pending:0},tokensByGrade:{A:100,B:0,C:0,D:0,pending:0},items:[{id:'task-1',date:'2026-11-13',member:{id:ADMIN_ME.member.id,name:'Acme staff'},title:'Deliver Acme product',project:'Acme product',type:'产品能力',status:'done',tokens:100,cost:1,sessions:1,score:85,grade:'A',reason:'已匹配 Git 产出',reviewed:false,private:false,edited:false,evidence:{commits:1,pullRequests:1,items:[{id:'a1',kind:'commit',ref:'a'.repeat(40),title:'Deliver product',url:'https://github.com/acme/app/commit/'+'a'.repeat(40)},{id:'p1',kind:'pr',ref:'4:merged',title:'合并 PR #4 Product',url:'https://github.com/acme/app/pull/4'}]}}]});
    return reply(404,{error:'NOT_FOUND'});
  });
}
test('registers a Git repository, claims pending output and displays task evidence links',async({page})=>{
  await install(page);await page.goto('/systems');
  const card=page.getByRole('heading',{name:'Gitee / GitHub'}).locator('..').locator('..');
  await card.getByRole('button',{name:'配置',exact:true}).click();
  await page.getByLabel('接入名称').fill('Acme GitHub');await page.getByLabel('仓库路径').fill('acme/app');await page.getByLabel('项目名',{exact:true}).fill('Acme product');await page.getByRole('button',{name:'保存 Git 接入'}).click();
  await expect(page.getByLabel('Webhook 地址')).toHaveValue('http://127.0.0.1:5199/hooks/git/git-1');
  await page.getByLabel('认领 Deliver product',{exact:true}).selectOption(ADMIN_ME.member.id);await page.getByRole('button',{name:'确认认领 Deliver product'}).click();
  await expect(page.getByText('暂无待认领产出')).toBeVisible();
  await page.goto('/tasks');await expect(page.getByText('1 次提交 · 1 条 PR')).toBeVisible();
  await expect(page.getByRole('link',{name:'Deliver product',exact:true})).toHaveAttribute('href','https://github.com/acme/app/commit/'+'a'.repeat(40));
  await expect(page.getByRole('link',{name:'合并 PR #4 Product'})).toHaveAttribute('rel','noopener noreferrer');
});
test('keeps Git configuration inside an isolated 375px viewport',async({page})=>{
  await install(page);await page.setViewportSize({width:375,height:812});await page.goto('/systems');
  const card=page.getByRole('heading',{name:'Gitee / GitHub'}).locator('..').locator('..');await card.getByRole('button',{name:'配置',exact:true}).click();
  await expect(page.getByLabel('仓库路径')).toBeVisible();expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
  await page.screenshot({path:'.local/git-evidence/mobile.png',fullPage:true});
});
