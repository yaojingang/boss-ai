import type { PoolClient } from 'pg';
import { SAMPLE_PRICE, type PricePresentation } from '../../contracts/src/pricing.js';

/** 计价写入先锁组织，再锁成员业务日；读取配置的事务可用共享锁。 */
export async function lockPrices(client:PoolClient,orgId:string,exclusive=false):Promise<void>{
 await client.query(exclusive?'SELECT pg_advisory_xact_lock(hashtext($1))':'SELECT pg_advisory_xact_lock_shared(hashtext($1))',['prices:'+orgId]);
}
export async function priceVersion(client:PoolClient):Promise<number>{
 return (await client.query<{version:number}>('SELECT coalesce(max(version),0) AS version FROM boss.price_books')).rows[0]!.version;
}
export interface PriceBasisRow { readonly price_sample:boolean; readonly price_item_id:string|null }
/** 单价只在所有可见用量使用同一条价目时展示；混合区间保留示例成本标记。 */
export async function pricePresentation(client:PoolClient,rows:readonly PriceBasisRow[]):Promise<PricePresentation>{
 const sample=!rows.length||rows.some(row=>row.price_sample);const configured=rows.some(row=>!row.price_sample);
 const ids=[...new Set(rows.map(row=>row.price_item_id))];
 if(!configured)return{...SAMPLE_PRICE,sample:true};
 if(!sample&&ids.length===1){
  const rate=(await client.query<{input:number;output:number;cache_read:number;cache_write:number}>('SELECT input,output,cache_read,cache_write FROM boss.price_items WHERE id=$1',[ids[0]])).rows[0]!;
  return{input:rate.input,output:rate.output,cacheRead:rate.cache_read,cacheWrite:rate.cache_write,sample:false};
 }
 return{input:null,output:null,cacheRead:null,cacheWrite:null,sample,...(sample&&configured?{mixed:true}:{})};
}

/** 写入完成后取得组织金额锁，随后单独读取新快照校验，防止并发事务分别通过旧合计。 */
export async function lockCostTotals(client:PoolClient,orgId:string):Promise<void>{
 await client.query('SELECT pg_advisory_xact_lock(hashtext($1))',['cost-totals:'+orgId]);
}
