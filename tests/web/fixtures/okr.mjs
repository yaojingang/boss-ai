import { expect } from '@playwright/test';
import { ADMIN_ME } from './api.mjs';
import { okrFixture } from '../../../apps/web/tests/okr-fixture.ts';
export async function installOkr(page) {
  const state=okrFixture(),calls=[];
  await page.context().addCookies([{name:'boss_csrf',value:'okr-csrf',url:'http://127.0.0.1:5199'}]);
  await page.route('**/api/**',async route=>{
    const r=route.request(),url=new URL(r.url()),path=url.pathname,method=r.method();const respond=(status,body)=>route.fulfill({status,contentType:'application/json',body:JSON.stringify(body)});
    if(method!=='GET')expect(r.headers()['x-csrf-token']).toBe('okr-csrf');
    const body=method!=='GET'?r.postDataJSON():null;calls.push({path,method,body});
    if(path==='/api/me')return respond(200,ADMIN_ME);
    if(path==='/api/okr/state'){const selectedPeriod=url.searchParams.get('period')??state.context.currentPeriod;return respond(200,{...state,context:{...state.context,selectedPeriod},objectives:state.objectives.map(o=>({...o,period:selectedPeriod}))});}
    if(path==='/api/okr/key-results/kr1/check-ins'){Object.assign(state.keyResults[0],{current:body.current,progress:body.current/12*100,version:2});state.objectives[0].progress=state.keyResults[0].progress;return respond(200,{id:'kr1',version:2});}
    if(path==='/api/okr/objectives'&&method==='POST'){state.objectives.push({...state.objectives[0],id:'created-o',title:body.title,progress:0});state.keyResults.push({...state.keyResults[0],id:'created-kr',objectiveId:'created-o',title:body.firstKeyResult.title,current:0,progress:0});return respond(201,{id:'created-o',version:1});}
    if(path==='/api/okr/projects/p1'&&method==='PATCH'){Object.assign(state.projects[0],body,{version:2});return respond(200,{id:'p1',version:2});}
    if(path==='/api/okr/projects/p1/members'){Object.assign(state.projects[0],{memberIds:body.memberIds,version:2});return respond(200,{id:'p1',version:2});}
    if(path==='/api/okr/tasks/t1'&&method==='PATCH'){Object.assign(state.tasks[0],body,{version:2});return respond(200,{id:'t1',version:2});}
    if(path==='/api/okr/tasks/t1/work-candidates')return respond(200,[{id:'w1',title:'客户检索联调记录',memberId:'m-admin',localDate:'2026-11-14',artifacts:[]}]);
    if(path==='/api/okr/tasks/t1/work-links'){state.workLinks.push({taskId:'t1',work:{id:'w1',title:'客户检索联调记录',memberId:'m-admin',localDate:'2026-11-14',artifacts:[]}});return respond(201,{id:'t1',version:3});}
    return respond(404,{error:'NOT_FOUND'});
  });
  return {calls,state};
}
