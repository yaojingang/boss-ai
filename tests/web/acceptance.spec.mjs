import { expect, test } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { ADMIN_ME, installFakeApi } from './fixtures/api.mjs';

const json = (route,body,status=200) => route.fulfill({status,contentType:'application/json',body:status===204?'':JSON.stringify(body)});
const task = id => ({id,date:'2026-11-13',member:ADMIN_ME.member,title:`交付 ${id}`,project:'Acme',type:'产品能力',status:'done',tokens:10,cost:1,sessions:1,score:80,grade:'A',reason:'已验收',reviewed:false,private:false,edited:false});

for (const width of [1440,375]) {
  test(`manages organization privacy and displays collector diagnostics at ${width}px`,async({page})=>{
    await page.setViewportSize({width,height:1000});
    await installFakeApi(page,{signedIn:true});
    let uploadPrompts=true;
    await page.route('**/api/collector',route=>json(route,{member:ADMIN_ME.member,privacy:{uploadPrompts},canManagePrivacy:true,
      devices:[{id:'device',name:'Acme device',platform:'darwin',pairedAt:'2026-11-13T00:00:00Z',lastSeenAt:null,lastSyncAt:null,pendingSessions:2,parseErrors:1}],tools:[]}));
    await page.route('**/api/collector/privacy',route=>{expect(route.request().method()).toBe('PATCH');uploadPrompts=route.request().postDataJSON().uploadPrompts;return json(route,null,204);});
    await page.goto('/collectors');
    await expect(page.getByRole('status')).toContainText('待上传 2 个会话');
    await page.getByRole('button',{name:'关闭组织摘要上传'}).click();
    await expect(page.getByText('组织已关闭')).toBeVisible();
    expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
    mkdirSync('.local/dev/acceptance',{recursive:true});
    await page.screenshot({path:`.local/dev/acceptance/collector-${width}.png`,fullPage:true});
  });
}

test('pages the task ledger and resets the loaded page after grade changes',async({page})=>{
  await installFakeApi(page,{signedIn:true});
  await page.route('**/api/tasks?**',route=>{
    const url=new URL(route.request().url());
    const filtered=url.searchParams.has('grade'), second=url.searchParams.has('cursor');
    return json(route,{range:{from:'2026-11-07',to:'2026-11-13'},byGrade:{A:2,B:0,C:0,D:0,pending:0},tokensByGrade:{A:20,B:0,C:0,D:0,pending:0},items:[task(filtered?'筛选':second?'第二页':'第一页')],nextCursor:filtered||second?null:'next'});
  });
  await page.goto('/tasks');
  await page.getByRole('button',{name:'显示更多（还有 1 项）'}).click();
  await expect(page.getByText('交付 第二页')).toBeVisible();
  await expect(page.getByText('交付 第一页')).toBeVisible();
  await page.getByRole('button',{name:/A 级/}).click();
  await expect(page.getByText('交付 筛选')).toBeVisible();
  await expect(page.getByText('交付 第二页')).toHaveCount(0);
});
