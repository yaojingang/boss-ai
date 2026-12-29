import { expect,test } from '@playwright/test';
import { installFakeApi } from './fixtures/api.mjs';
const json=(route,body)=>route.fulfill({status:200,contentType:'application/json',body:JSON.stringify(body)});
test('shows an unavailable model before allowing any paid reassessment',async({page})=>{
  await installFakeApi(page,{signedIn:true});
  const active={version:'v1',weights:{business:30,completion:25,reuse:20,strategy:15,efficiency:10},gradeBands:{A:80,B:60,C:40},focusProjects:[],status:'active',createdBy:null,createdAt:null};
  await page.route('**/api/value-models',route=>json(route,{active,versions:[active],canManage:true}));
  await page.route('**/api/value-models/reassessments',route=>json(route,{today:'2026-11-13',modelAvailable:false,runs:[]}));
  await page.goto('/model');await page.getByRole('button',{name:'按日期重评'}).click();
  await expect(page.getByText('评估模型未启用',{exact:true})).toBeVisible();
  await expect(page.getByRole('button',{name:'提交重评'})).toBeDisabled();
});
test('opens review history and retains a bounded table on mobile',async({page})=>{
  await page.setViewportSize({width:375,height:1000});await installFakeApi(page,{signedIn:true});
  await page.route('**/api/tasks**',route=>{
    if(new URL(route.request().url()).pathname.endsWith('/reviews'))return json(route,{items:[{revision:1,reviewer:null,fromScore:null,toScore:85,reason:null,createdAt:null,modelVersion:'v1',fromGrade:null,toGrade:'A',legacy:true}],nextBefore:null});
    return json(route,{range:{from:'2026-11-07',to:'2026-11-13'},byGrade:{A:1,B:0,C:0,D:0,pending:0},tokensByGrade:{A:1000,B:0,C:0,D:0,pending:0},items:[{id:'task',date:'2026-11-13',member:{id:'staff',name:'Staff'},title:'Acme delivery',project:'Acme',type:'产品能力',status:'done',tokens:1000,cost:1,sessions:1,score:85,grade:'A',reason:'Evidence',reviewed:true,private:false,edited:false}]});
  });
  await page.goto('/tasks');await page.getByRole('button',{name:'复核记录：Acme delivery'}).click();
  await expect(page.getByText('原分数未记录 → 8.5 分')).toBeVisible();
  await expect(page.getByText('历史复核，部分信息未留存')).toBeVisible();
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
});
