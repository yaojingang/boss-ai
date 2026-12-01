import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { startTestDatabase, type TestDatabase } from './postgres.js';
import { withOrgTransaction } from '../src/transactions.js';
import { IngestService } from '../../ingest/src/ingest.js';
let db: TestDatabase; let org: string; let other: string; let member: string; let device: string;
beforeAll(async () => {
  db = await startTestDatabase();
  org = (await db.owner.query<{id:string}>("INSERT INTO boss.orgs(name) VALUES('Acme pricing') RETURNING id")).rows[0]!.id;
  other = (await db.owner.query<{id:string}>("INSERT INTO boss.orgs(name) VALUES('Other pricing') RETURNING id")).rows[0]!.id;
  member = (await db.owner.query<{id:string}>("INSERT INTO boss.members(org_id,kind,name) VALUES($1,'human','Staff') RETURNING id",[org])).rows[0]!.id;
  device = (await db.owner.query<{id:string}>("INSERT INTO boss.devices(org_id,member_id,name,platform) VALUES($1,$2,'Fixture','darwin') RETURNING id",[org,member])).rows[0]!.id;
  await new IngestService(db.runtime).recordSessions({orgId:org,memberId:member,deviceId:device},[{tool:'codex',externalId:'session',project:'Acme',turns:1,startedAt:'2026-11-10T00:00:00Z',endedAt:'2026-11-12T00:00:00Z'}]);
});
beforeEach(async()=>{await db.owner.query('DELETE FROM boss.usage_daily');await db.owner.query('DELETE FROM boss.usage_records');await db.owner.query('DELETE FROM boss.price_items');await db.owner.query('DELETE FROM boss.price_books');});
afterAll(async()=>{await db?.close();});
const book=async(version:number,day:string,items:readonly [string,number][])=>{
 const id=(await db.owner.query<{id:string}>('INSERT INTO boss.price_books(org_id,version,effective_from,created_by) VALUES($1,$2,$3,$4) RETURNING id',[org,version,day,member])).rows[0]!.id;
 for(const [pattern,rate] of items)await db.owner.query('INSERT INTO boss.price_items(org_id,price_book_id,model_pattern,input,output,cache_read,cache_write) VALUES($1,$2,$3,$4,0,0,0)',[org,id,pattern,rate]);
 return id;
};
const upload=async(model:string,bucket:string,input=1_000_000)=>new IngestService(db.runtime).recordUsage({orgId:org,memberId:member,deviceId:device},[{tool:'codex',sessionExternalId:'session',model,bucketStart:bucket,input,output:0,cacheRead:0,cacheWrite:0}]);
it('keeps price books and items isolated and immutable to the runtime role',async()=>{
 await book(1,'2026-11-10',[['*',1000]]);
 expect((await db.runtime.query('SELECT * FROM boss.price_books')).rows).toEqual([]);
 expect(await withOrgTransaction(db.runtime,{orgId:other},async({client})=>(await client.query('SELECT * FROM boss.price_items')).rows)).toEqual([]);
 for(const table of ['price_books','price_items']){
  const row=(await db.owner.query("SELECT has_table_privilege('boss_api',$1,'UPDATE') AS update,has_table_privilege('boss_api',$1,'DELETE') AS delete",['boss.'+table])).rows[0];expect(row).toEqual({update:false,delete:false});
 }
 await expect(withOrgTransaction(db.runtime,{orgId:other},({client})=>client.query('INSERT INTO boss.price_books(org_id,version,effective_from) VALUES($1,2,$2)',[org,'2026-11-11']))).rejects.toThrow(/row-level security/);
});
it('uses the organization business date and keeps earlier usage at its original price',async()=>{
 await book(1,'2026-11-10',[['*',1000]]);await book(2,'2026-11-11',[['*',3000]]);
 await upload('gpt-5','2026-11-09T15:00:00Z');await upload('gpt-5','2026-11-10T15:00:00Z');await upload('gpt-5','2026-11-10T16:00:00Z');
 expect((await db.owner.query('SELECT cost_minor::text AS cost,price_sample FROM boss.usage_records ORDER BY bucket_start')).rows).toEqual([{cost:'1500',price_sample:true},{cost:'1000',price_sample:false},{cost:'3000',price_sample:false}]);
});
it('matches exact models before the longest literal prefix and the default item',async()=>{
 await book(1,'2026-11-10',[['*',900],['gpt*',800],['gpt-5*',700],['gpt-5-mini',600],['gpt_%*',500]]);
 for(const model of ['gpt-5-mini','gpt-5-large','gpt4','other','gpt_%custom'])await upload(model,'2026-11-10T08:00:00Z');
 expect((await db.owner.query('SELECT model,cost_minor::text AS cost FROM boss.usage_records ORDER BY cost_minor')).rows).toEqual([{model:'gpt_%custom',cost:'500'},{model:'gpt-5-mini',cost:'600'},{model:'gpt-5-large',cost:'700'},{model:'gpt4',cost:'800'},{model:'other',cost:'900'}]);
});
it('uses the latest revision for an effective date and marks unmatched models as sample',async()=>{
 await book(1,'2026-11-10',[['gpt-5',1000]]);await book(2,'2026-11-10',[['gpt-5',2000]]);await book(3,'2026-12-01',[['*',5000]]);
 await upload('gpt-5','2026-11-10T08:00:00Z');await upload('unknown','2026-11-10T08:00:00Z');
 expect((await db.owner.query('SELECT cost_minor::text AS cost,price_sample FROM boss.usage_records ORDER BY model')).rows).toEqual([{cost:'2000',price_sample:false},{cost:'1500',price_sample:true}]);
});
it('rounds each hourly record once and preserves additive cost parts in daily rollups',async()=>{
 await book(1,'2026-11-10',[['*',1000]]);
 await upload('gpt-5','2026-11-10T08:00:00Z',500);await upload('gpt-5','2026-11-10T09:00:00Z',500);
 const rows=(await db.owner.query('SELECT cost_minor::text AS cost,cost_parts,price_sample FROM boss.usage_daily')).rows;
 expect(rows).toEqual([{cost:'2',cost_parts:['2','0','0','0'],price_sample:false}]);
 await upload('gpt-5','2026-11-10T08:00:00Z',1500);
 expect((await db.owner.query('SELECT cost_minor::text AS cost,cost_parts FROM boss.usage_daily')).rows).toEqual([{cost:'3',cost_parts:['3','0','0','0']}]);
});
it('calculates large token counts without intermediate bigint overflow or floating point rounding',async()=>{
 await book(1,'2026-11-10',[['*',1]]);
 const session=(await db.owner.query<{id:string}>('SELECT id FROM boss.ai_sessions WHERE org_id=$1',[org])).rows[0]!.id;
 await db.owner.query("INSERT INTO boss.usage_records(org_id,member_id,session_id,tool,model,bucket_start,input,output,cache_read,cache_write) VALUES($1,$2,$3,'codex','gpt-5','2026-11-10T08:00:00Z',9007199254740991,0,0,0)",[org,member,session]);
 expect((await db.owner.query('SELECT cost_minor::text AS cost,cost_parts FROM boss.usage_records')).rows).toEqual([{cost:'9007199255',cost_parts:['9007199255','0','0','0']}]);
});
