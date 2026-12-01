import type { PriceBooksView } from '../../../packages/contracts/src/price-books.js';
import { cleanup,fireEvent,render,screen,waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach,expect,it,vi } from 'vitest';
import { PriceBooksPanel } from '../src/price-books.js';
import { fakeApi } from './fake-api.js';
const empty={today:'2026-11-13',current:null,latestVersion:0,versions:[],canManage:true};
const book={version:1,effectiveFrom:'2026-11-10',createdAt:'2026-11-13T00:00:00Z',items:[{modelPattern:'*',input:1000,output:2000,cacheRead:100,cacheWrite:500}]};
afterEach(()=>{cleanup();vi.unstubAllGlobals();});
async function start(){render(<PriceBooksPanel/>);await userEvent.click(await screen.findByRole('button',{name:'新建价目版本'}));}
async function fill(){await userEvent.type(screen.getByLabelText('模型规则 1'),'*');for(const label of ['输入价格 1','输出价格 1','缓存读取价格 1','缓存写入价格 1'])await userEvent.type(screen.getByLabelText(label),'0');}
it('requires explicit complete integer rates and posts a version with its captured base',async()=>{
 const api=fakeApi({'GET /api/price-books':()=>({status:200,body:empty}),'POST /api/price-books':()=>({status:201,body:{...book,effectiveFrom:empty.today,items:[{modelPattern:'*',input:0,output:0,cacheRead:0,cacheWrite:0}]}})});
 await start();expect(screen.getByRole('button',{name:'保存并重算'})).toBeDisabled();await fill();expect(screen.getByRole('button',{name:'保存并重算'})).toBeEnabled();
 await userEvent.click(screen.getByRole('button',{name:'保存并重算'}));expect(await screen.findByText('价目已保存，成本已重算')).toBeInTheDocument();
 expect(api.calls.find(call=>call.method==='POST')?.body).toEqual({baseVersion:0,effectiveFrom:empty.today,items:[{modelPattern:'*',input:0,output:0,cacheRead:0,cacheWrite:0}]});
});
it('displays configured history without offering writes to ordinary members',async()=>{
 fakeApi({'GET /api/price-books':()=>({status:200,body:{...empty,canManage:false,current:book,latestVersion:1,versions:[book]}})});render(<PriceBooksPanel/>);
 expect(await screen.findByLabelText('价目版本选择')).toHaveValue('1');expect(screen.queryByRole('button',{name:'新建价目版本'})).not.toBeInTheDocument();expect(screen.getByText('1000',{exact:true})).toBeInTheDocument();
});
it('preserves a stale draft and requires reloading the new base before publishing again',async()=>{
 let view:PriceBooksView=empty;fakeApi({'GET /api/price-books':()=>({status:200,body:view}),'POST /api/price-books':()=>({status:409,body:{error:'PRICE_BOOK_CHANGED'}})});
 await start();await fill();await userEvent.click(screen.getByRole('button',{name:'保存并重算'}));expect(await screen.findByText('价目已变更，请刷新后重新新建版本')).toBeInTheDocument();
 view={...empty,latestVersion:1,versions:[book]};await userEvent.click(screen.getByRole('button',{name:'刷新价目'}));await waitFor(()=>expect(screen.getByRole('button',{name:'保存并重算'})).toBeDisabled());expect(screen.getByLabelText('模型规则 1')).toHaveValue('*');
});
it('prevents duplicate submissions while costs are being recalculated',async()=>{
 let finish!:()=>void;const pending=new Promise<void>(resolve=>{finish=resolve;});let posts=0;
 vi.stubGlobal('fetch',vi.fn(async(_input:unknown,init?:RequestInit)=>{if(init?.method==='POST'){posts+=1;await pending;return new Response(JSON.stringify(book),{status:201});}return new Response(JSON.stringify(empty),{status:200});}));
 await start();await fill();const form=screen.getByRole('button',{name:'保存并重算'}).closest('form')!;fireEvent.submit(form);fireEvent.submit(form);
 await waitFor(()=>expect(posts).toBe(1));expect(screen.getByRole('button',{name:'保存并重算'})).toBeDisabled();finish();await screen.findByText('价目已保存，成本已重算');
});
