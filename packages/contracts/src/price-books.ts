import { z } from 'zod';
import type { PriceList } from './pricing.js';
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(value => {
 const parsed=new Date(value+'T00:00:00Z');return Number(value.slice(0,4))>0&&Number.isFinite(parsed.getTime())&&parsed.toISOString().slice(0,10)===value;
},{message:'日期无效'});
const rate=z.number().int().min(0).max(2_147_483_647);
export const priceItemSchema=z.object({modelPattern:z.string().trim().min(1).max(100).refine(value=>(value==='*'||/^[^*]+\*?$/.test(value))&&!/\p{Cc}/u.test(value),{message:'支持精确模型名或末尾 * 前缀'}),input:rate,output:rate,cacheRead:rate,cacheWrite:rate}).strict();
export const priceBookCreateSchema=z.object({baseVersion:z.number().int().min(0).max(2_147_483_646),effectiveFrom:date,items:z.array(priceItemSchema).min(1).max(200)}).strict().refine(value=>new Set(value.items.map(item=>item.modelPattern)).size===value.items.length,{message:'模型匹配规则不可重复',path:['items']});
export interface PriceItem extends PriceList { readonly modelPattern:string }
export interface PriceBookVersion { readonly version:number; readonly effectiveFrom:string; readonly createdAt:string; readonly items:readonly PriceItem[] }
export interface PriceBooksView { readonly today:string; readonly current:PriceBookVersion|null; readonly latestVersion:number; readonly versions:readonly PriceBookVersion[]; readonly canManage:boolean }
export interface RepriceScope { readonly from:string; readonly until:string|null }
