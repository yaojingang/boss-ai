import { test,expect } from '@playwright/test';
import { ADMIN_ME } from './fixtures/api.mjs';

async function install(page){
  let registered=false;let issued=false;let revoked=false;
  const member=ADMIN_ME.member.id;const skill={id:'skill-1',name:'product-build',version:'1.0.0',description:'产品构建与报告',source:{id:'source-1',name:'构建系统'},owner:{id:member,name:'负责人'},manifest:{},status:'active',todayRuns:1};
  await page.context().addCookies([{name:'boss_csrf',value:'skill-csrf',url:'http://127.0.0.1:5199'}]);
  await page.route('**/api/**',async route=>{
    const request=route.request();const path=new URL(request.url()).pathname;const method=request.method();const reply=(status,body)=>route.fulfill({status,contentType:'application/json',body:body===undefined?'':JSON.stringify(body)});
    if(method!=='GET'&&request.headers()['x-csrf-token']!=='skill-csrf')return reply(403,{error:'CSRF_INVALID'});
    if(path==='/api/me')return reply(200,{...ADMIN_ME,permissions:[...ADMIN_ME.permissions,'boss.skills.manage']});
    if(path==='/api/skills'&&method==='GET')return reply(200,{items:registered?[skill]:[],nextCursor:null});
    if(path==='/api/skills'&&method==='POST'){registered=true;expect(request.postDataJSON().manifest.name).toBe('product-build');return reply(200,skill);}
    if(path==='/api/sources')return reply(200,{items:[{id:'source-1',kind:'system',name:'构建系统',status:'active'}],nextCursor:null});
    if(path==='/api/skills/skill-1/runs')return reply(200,{items:[{id:'run-1',member:{id:member,name:'构建 Agent'},startedAt:'2026-11-13T01:00:00Z',durationMs:1234,tokens:'123',status:'succeeded',result:'产品构建完成',artifacts:[{kind:'report',title:'构建报告',url:'https://example.com/report'}]}],nextCursor:null});
    if(path==='/api/personal-tokens/subjects')return reply(200,{items:[{id:member,name:ADMIN_ME.member.name,kind:'human'}],nextCursor:null});
    const metadata={id:'token-1',memberId:member,name:'Codex',prefix:'boss_example',expiresAt:'2027-02-11T00:00:00Z',createdAt:'2026-11-13T00:00:00Z',revokedAt:revoked?'2026-11-13T01:00:00Z':null};
    if(path==='/api/personal-tokens'&&method==='GET')return reply(200,{items:issued?[metadata]:[],nextCursor:null});
    if(path==='/api/personal-tokens'&&method==='POST'){issued=true;return reply(201,{...metadata,token:'boss_'+'x'.repeat(43)});}
    if(path==='/api/personal-tokens/token-1'&&method==='DELETE'){revoked=true;return reply(204);}
    return reply(404,{error:'NOT_FOUND'});
  });
}
test('registers a Skill, inspects its run and issues a self-only token once',async({page})=>{
  await install(page);await page.goto('/skills');await expect(page.getByText('尚未注册 Skill')).toBeVisible();await page.getByRole('button',{name:'注册 Skill'}).click();
  await page.getByLabel('接入源').selectOption('source-1');await page.getByLabel('Skill 清单').fill(JSON.stringify({name:'product-build',version:'1.0.0',owner:'staff@example.com',description:'产品构建与报告',inputs:{},outputs:{},value_tags:['产品能力']}));await page.getByRole('button',{name:'保存清单'}).click();
  await page.getByRole('button',{name:'查看 product-build 运行'}).click();await expect(page.getByRole('link',{name:'构建报告'})).toHaveAttribute('rel','noopener noreferrer');
  await page.getByLabel('令牌名称').fill('Codex');await page.getByRole('button',{name:'创建个人令牌'}).click();await expect(page.getByLabel('新个人令牌')).toHaveValue('boss_'+'x'.repeat(43));
  await page.getByRole('button',{name:'我已保存令牌'}).click();await expect(page.getByLabel('新个人令牌')).toHaveCount(0);await page.getByRole('button',{name:'吊销 Codex'}).click();await page.getByRole('button',{name:'确认吊销'}).click();await expect(page.getByText('已吊销',{exact:true})).toBeVisible();
  await page.screenshot({path:'.local/skills-agent/desktop.png',fullPage:true});
});
test('keeps Skill setup and personal token controls inside 375px',async({page})=>{
  await install(page);await page.setViewportSize({width:375,height:812});await page.goto('/skills');await page.getByRole('button',{name:'注册 Skill'}).click();await expect(page.getByLabel('Skill 清单')).toBeVisible();expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);await page.screenshot({path:'.local/skills-agent/mobile.png',fullPage:true});
});
