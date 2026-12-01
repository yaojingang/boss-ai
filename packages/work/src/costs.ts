import { lockCostTotals } from '../../pricing/src/context.js';
import type { RepriceScope } from '../../contracts/src/price-books.js';
import type { OrgTransaction } from '../../database/src/transactions.js';
/** 成本跟随对应会话的业务日用量，已确认任务保留原成本与评估。 */
export async function repriceTaskCosts(tx:OrgTransaction,scope:RepriceScope):Promise<void>{
 const {client,orgId}=tx;
 const timezone=(await client.query<{timezone:string}>('SELECT timezone FROM boss.orgs WHERE id=$1',[orgId])).rows[0]!.timezone;
 const days=(await client.query<{member_id:string;day:string}>(`SELECT DISTINCT member_id,to_char(local_date,'YYYY-MM-DD') AS day FROM boss.tasks
  WHERE org_id=$1 AND local_date >= $2::date AND ($3::date IS NULL OR local_date<$3::date) ORDER BY member_id,day`,[orgId,scope.from,scope.until])).rows;
 for(const row of days){
  await client.query('SELECT pg_advisory_xact_lock(hashtext($1))',['digest:'+row.member_id+':'+row.day]);
  await client.query(`WITH amounts AS (
   SELECT t.id,sum(r.cost_minor)::bigint AS cost FROM boss.tasks t JOIN boss.task_sessions ts ON ts.org_id=t.org_id AND ts.task_id=t.id
   JOIN boss.usage_records r ON r.org_id=ts.org_id AND r.session_id=ts.session_id AND (r.bucket_start AT TIME ZONE $3)::date=t.local_date
   WHERE t.member_id=$1 AND t.local_date=$2::date GROUP BY t.id
  ) UPDATE boss.tasks t SET cost_minor=a.cost FROM amounts a WHERE t.id=a.id AND NOT EXISTS(SELECT 1 FROM boss.daily_digests d WHERE d.member_id=t.member_id AND d.local_date=t.local_date AND d.status='confirmed')`,[row.member_id,row.day,timezone]);
 }
 await assertTaskCostRange(tx,days.map(row=>row.day));
}

export async function assertTaskCostRange(tx:Pick<OrgTransaction,'client'|'orgId'>,days:readonly string[]):Promise<void>{
 if(!days.length)return;
 await lockCostTotals(tx.client,tx.orgId);
 const safe=(await tx.client.query<{safe:boolean}>('SELECT boss.task_costs_safe($1,$2::date[]) AS safe',[tx.orgId,days])).rows[0]!.safe;
 if(!safe)throw new RangeError('Task cost total exceeds safe integer range');
}
