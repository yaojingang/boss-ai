import { reachFor,type Actor } from '../../authz/src/index.js';
import { priceBookCreateSchema,type PriceBookVersion,type PriceBooksView,type RepriceScope } from '../../contracts/src/price-books.js';
import { withOrgTransaction,type ConnectionPool,type OrgTransaction } from '../../database/src/transactions.js';
import { fail } from '../../iam/src/errors.js';
import { lockPrices,priceVersion } from './context.js';
interface BookRow { version:number;effective_from:string;created_at:Date;items:PriceBookVersion['items'] }
const SELECT=`SELECT b.version,to_char(b.effective_from,'YYYY-MM-DD') AS effective_from,b.created_at,
 (SELECT jsonb_agg(jsonb_build_object('modelPattern',model_pattern,'input',input,'output',output,'cacheRead',cache_read,'cacheWrite',cache_write) ORDER BY model_pattern) FROM boss.price_items i WHERE i.price_book_id=b.id) AS items FROM boss.price_books b`;
const view=(row:BookRow):PriceBookVersion=>({version:row.version,effectiveFrom:row.effective_from,createdAt:row.created_at.toISOString(),items:row.items});
const canManage=(actor:Actor)=>reachFor(actor,'boss.model.manage').kind==='org';
export interface PriceRecalculationPort { reprice(tx:OrgTransaction,scope:RepriceScope):Promise<void> }
/** 发布、成本重算与审计共用组织事务，失败时整体回滚，旧版本正文保持只读。 */
export class PriceBookService {
 constructor(private readonly pool:ConnectionPool,private readonly costs:PriceRecalculationPort){}
 async view(actor:Actor):Promise<PriceBooksView>{
  return withOrgTransaction(this.pool,actor,async({client})=>{
   const today=(await client.query<{day:string}>("SELECT to_char(now() AT TIME ZONE timezone,'YYYY-MM-DD') AS day FROM boss.orgs WHERE id=$1",[actor.orgId])).rows[0]!.day;
   const current=(await client.query<BookRow>(SELECT+' WHERE effective_from<=$1::date ORDER BY effective_from DESC,version DESC LIMIT 1',[today])).rows[0];
   const versions=(await client.query<BookRow>(SELECT+' ORDER BY version DESC LIMIT 50')).rows.map(view);
   if(current&&!versions.some(item=>item.version===current.version))versions.push(view(current));
   return{today,current:current?view(current):null,latestVersion:await priceVersion(client),versions,canManage:canManage(actor)};
  },{isolationLevel:'repeatable read',readOnly:true});
 }
 async create(actor:Actor,body:unknown):Promise<PriceBookVersion>{
  if(!canManage(actor))throw fail('FORBIDDEN');
  const parsed=priceBookCreateSchema.safeParse(body);
  if(!parsed.success)throw fail('VALIDATION',parsed.error.issues.map(issue=>({path:issue.path.join('.'),message:issue.message})));
  const input=parsed.data;
  try{return await withOrgTransaction(this.pool,actor,async tx=>{
   const {client}=tx;await lockPrices(client,actor.orgId,true);
   const previous=await priceVersion(client);if(previous!==input.baseVersion)throw fail('PRICE_BOOK_CHANGED');
   const version=previous+1;
   const id=(await client.query<{id:string}>('INSERT INTO boss.price_books(org_id,version,effective_from,created_by) VALUES($1,$2,$3,$4) RETURNING id',[actor.orgId,version,input.effectiveFrom,actor.memberId])).rows[0]!.id;
   await client.query(`INSERT INTO boss.price_items(org_id,price_book_id,model_pattern,input,output,cache_read,cache_write)
    SELECT $1,$2,x."modelPattern",x.input,x.output,x."cacheRead",x."cacheWrite" FROM jsonb_to_recordset($3::jsonb) x("modelPattern" text,input integer,output integer,"cacheRead" integer,"cacheWrite" integer)`,[actor.orgId,id,JSON.stringify(input.items)]);
   const until=(await client.query<{day:string|null}>("SELECT to_char(min(effective_from),'YYYY-MM-DD') AS day FROM boss.price_books WHERE effective_from>$1::date",[input.effectiveFrom])).rows[0]!.day;
   await this.costs.reprice(tx,{from:input.effectiveFrom,until});
   await client.query("INSERT INTO boss.audit_events(org_id,actor_member_id,action,target_kind,target_id,detail) VALUES($1,$2,'price_book.created','price_book',$3,$4)",[actor.orgId,actor.memberId,id,JSON.stringify({version,previousVersion:previous,effectiveFrom:input.effectiveFrom,items:input.items.length})]);
   return view((await client.query<BookRow>(SELECT+' WHERE b.id=$1',[id])).rows[0]!);
  });}catch(error){
   if((error as {code?:string}).code==='22003'||(error as {constraint?:string}).constraint==='usage_daily_cost_safe'||error instanceof RangeError)throw fail('VALIDATION',[{path:'items',message:'价格与用量组合超出支持的整数金额范围'}]);
   throw error;
  }
 }
}
