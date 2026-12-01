import { lockCostTotals } from '../../pricing/src/context.js';
import type { PoolClient } from 'pg';
import type { RepriceScope } from '../../contracts/src/price-books.js';
import type { OrgTransaction } from '../../database/src/transactions.js';

export async function lockUsageDays(client:PoolClient,memberId:string,days:readonly string[]):Promise<void>{
 for(const day of [...new Set(days)].sort())await client.query('SELECT pg_advisory_xact_lock(hashtext($1))',['usage:'+memberId+':'+day]);
}
export async function rollupUsage(client:PoolClient,orgId:string,memberId:string,days:readonly string[],timezone:string):Promise<void>{
 if(!days.length)return;
 await lockUsageDays(client,memberId,days);
 await client.query('DELETE FROM boss.usage_daily WHERE member_id=$1 AND local_date=ANY($2::date[])',[memberId,days]);
 await client.query(`INSERT INTO boss.usage_daily(org_id,member_id,local_date,tool,model,project,input,output,cache_read,cache_write,cost_minor,sessions,cost_parts,price_item_id,price_sample)
  SELECT r.org_id,r.member_id,(r.bucket_start AT TIME ZONE $3)::date,r.tool,r.model,s.project,sum(r.input),sum(r.output),sum(r.cache_read),sum(r.cache_write),sum(r.cost_minor),count(DISTINCT r.session_id),
   ARRAY[sum(r.cost_parts[1]),sum(r.cost_parts[2]),sum(r.cost_parts[3]),sum(r.cost_parts[4])]::bigint[],max(r.price_item_id::text)::uuid,bool_or(r.price_sample)
  FROM boss.usage_records r JOIN boss.ai_sessions s ON s.org_id=r.org_id AND s.id=r.session_id
  WHERE r.org_id=$4 AND r.member_id=$1 AND (r.bucket_start AT TIME ZONE $3)::date=ANY($2::date[])
   AND r.bucket_start>=(SELECT min(d) FROM unnest($2::date[]) d)-interval '1 day' AND r.bucket_start<(SELECT max(d) FROM unnest($2::date[]) d)+interval '2 days'
  GROUP BY 1,2,3,4,5,6`,[memberId,days,timezone,orgId]);
}
/** 由价目模块在其独占组织锁和事务内调用，触发原始记录统一计价，再重建受影响的日汇总。 */
export async function repriceUsage(tx:OrgTransaction,scope:RepriceScope):Promise<void>{
 const {client,orgId}=tx;
 const timezone=(await client.query<{timezone:string}>('SELECT timezone FROM boss.orgs WHERE id=$1',[orgId])).rows[0]!.timezone;
 const days=(await client.query<{member_id:string;day:string}>(`WITH changed AS (
  UPDATE boss.usage_records SET cost_minor=cost_minor WHERE org_id=$1 AND (bucket_start AT TIME ZONE $4)::date >= $2::date AND ($3::date IS NULL OR (bucket_start AT TIME ZONE $4)::date<$3::date)
  RETURNING member_id,bucket_start) SELECT DISTINCT member_id,to_char(bucket_start AT TIME ZONE $4,'YYYY-MM-DD') AS day FROM changed ORDER BY member_id,day`,[orgId,scope.from,scope.until,timezone])).rows;
 const groups=new Map<string,string[]>();for(const row of days){const list=groups.get(row.member_id)??[];list.push(row.day);groups.set(row.member_id,list);}
 for(const [memberId,dates] of groups)await rollupUsage(client,orgId,memberId,dates,timezone);
 await assertUsageCostRange(tx,days.map(row=>row.day));
}

export async function assertUsageCostRange(tx:Pick<OrgTransaction,'client'|'orgId'>,days:readonly string[]):Promise<void>{
 if(!days.length)return;
 await lockCostTotals(tx.client,tx.orgId);
 const safe=(await tx.client.query<{safe:boolean}>('SELECT boss.usage_costs_safe($1,$2::date[]) AS safe',[tx.orgId,days])).rows[0]!.safe;
 if(!safe)throw new RangeError('Cost total exceeds safe integer range');
}
