import {expect,test} from '@playwright/test';
import {installFakeApi} from './fixtures/api.mjs';
const json=(route,status,body)=>route.fulfill({status,contentType:'application/json',body:JSON.stringify(body)});
for(const width of [1440,320])test(`publishes complete explicit prices and retains versions at ${width}px`,async({page})=>{
 await page.setViewportSize({width,height:900});await installFakeApi(page,{signedIn:true});
 await page.context().addCookies([{name:'boss_csrf',value:'csrf-test-token',url:'http://127.0.0.1:5199'}]);
 const active={version:'v2',weights:{business:30,completion:25,reuse:20,strategy:15,efficiency:10},gradeBands:{A:80,B:60,C:40},focusProjects:[],status:'active',createdAt:null,createdBy:null};
 await page.route('**/api/value-models',route=>json(route,200,{active,versions:[active,{...active,version:'v1',status:'inactive'}],canManage:true}));
 let current=null;const versions=[];
 await page.route('**/api/price-books',route=>{
  if(route.request().method()==='GET')return json(route,200,{today:'2026-11-13',current,latestVersion:versions.length,versions,canManage:true});
  expect(route.request().headers()['x-csrf-token']).toBe('csrf-test-token');const body=route.request().postDataJSON();
  expect(body).toEqual({baseVersion:0,effectiveFrom:'2026-11-13',items:[{modelPattern:'*',input:1000,output:2000,cacheRead:100,cacheWrite:500}]});
  current={version:1,effectiveFrom:body.effectiveFrom,items:body.items,createdAt:'2026-11-13T00:00:00Z'};versions.push(current);return json(route,201,current);
 });
 await page.goto('/model');await page.getByRole('button',{name:'价目版本',exact:true}).click();await page.getByRole('button',{name:'新建价目版本'}).click();
 await expect(page.getByRole('button',{name:'保存并重算'})).toBeDisabled();await page.getByLabel('模型规则 1').fill('*');
 for(const[label,value]of [['输入价格 1','1000'],['输出价格 1','2000'],['缓存读取价格 1','100'],['缓存写入价格 1','500']])await page.getByLabel(label).fill(value);
 expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);await page.getByRole('button',{name:'保存并重算'}).click();await expect(page.getByText('价目已保存，成本已重算',{exact:true})).toBeVisible();
 await expect(page.getByLabel('价目版本选择')).toHaveValue('1');expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
});
