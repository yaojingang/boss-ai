import { PostgreSqlContainer } from '@testcontainers/postgresql';
import pg from 'pg';
import { expect,it } from 'vitest';
import { applyMigrations,loadMigrations,schemaIsCurrent } from '../src/migrations.js';
it('appends pricing after fifteen migrations, preserves raw data and frozen work, and backfills draft task costs',async()=>{
 const container=await new PostgreSqlContainer('postgres:18-alpine').start();const owner=new pg.Pool({connectionString:container.getConnectionUri()});
 try{
  const migrations=await loadMigrations();await applyMigrations(owner,migrations.slice(0,15));
  const org=(await owner.query<{id:string}>("INSERT INTO boss.orgs(name,timezone) VALUES('Upgrade pricing','America/New_York') RETURNING id")).rows[0]!.id;
  for(const title of ['Draft','Confirmed']){
   const member=(await owner.query<{id:string}>("INSERT INTO boss.members(org_id,kind,name) VALUES($1,'human',$2) RETURNING id",[org,title])).rows[0]!.id;
   const device=(await owner.query<{id:string}>("INSERT INTO boss.devices(org_id,member_id,name,platform) VALUES($1,$2,'Fixture','darwin') RETURNING id",[org,member])).rows[0]!.id;
   const session=(await owner.query<{id:string}>("INSERT INTO boss.ai_sessions(org_id,member_id,device_id,tool,external_id,project,turns,started_at,ended_at) VALUES($1,$2,$3,'codex','upgrade','Pricing',1,'2026-11-11T03:00:00Z','2026-11-11T05:00:00Z') RETURNING id",[org,member,device])).rows[0]!.id;
   for(const hour of ['03','04'])await owner.query("INSERT INTO boss.usage_records(org_id,member_id,session_id,tool,model,bucket_start,input,output,cache_read,cache_write) VALUES($1,$2,$3,'codex','gpt-5',$4,1000,0,0,0)",[org,member,session,'2026-11-11T'+hour+':00:00Z']);
   await owner.query("INSERT INTO boss.usage_daily(org_id,member_id,local_date,tool,model,project,input,output,cache_read,cache_write,cost_minor,sessions) VALUES($1,$2,'2026-11-10','codex','gpt-5','Pricing',2000,0,0,0,3,1)",[org,member]);
   const task=(await owner.query<{id:string}>("INSERT INTO boss.tasks(org_id,member_id,local_date,group_key,title,project,status,tokens,cost_minor,sessions,started_at,ended_at) VALUES($1,$2,'2026-11-10','upgrade',$3,'Pricing','done',2000,3,1,'2026-11-11T03:00:00Z','2026-11-11T05:00:00Z') RETURNING id",[org,member,title])).rows[0]!.id;
   await owner.query('INSERT INTO boss.task_sessions(org_id,task_id,session_id) VALUES($1,$2,$3)',[org,task,session]);
   await owner.query("INSERT INTO boss.value_assessments(org_id,task_id,model_version,dimensions,score,grade,reason,reviewed_score) VALUES($1,$2,'v1','{}',70,'B','Original evidence',$3)",[org,task,title==='Draft'?85:null]);
   await owner.query("INSERT INTO boss.daily_digests(org_id,member_id,local_date,status,summary,todo,source,pipeline_version,generated_at) VALUES($1,$2,'2026-11-10',$3,'Employee summary','{\"done\":[],\"doing\":[],\"next\":[]}','rules','fixture',now())",[org,member,title==='Confirmed'?'confirmed':'draft']);
  }
  const metadata=(await owner.query('SELECT id,checksum FROM boss_meta.schema_migrations ORDER BY id')).rows;
  const raw=(await owner.query('SELECT to_jsonb(r) AS row FROM boss.usage_records r ORDER BY bucket_start,member_id')).rows;
  const digests=(await owner.query('SELECT to_jsonb(d) AS row FROM boss.daily_digests d ORDER BY member_id')).rows;
  expect(await applyMigrations(owner,migrations)).toEqual(['0016_price_books','0017_liekan_integration','0018_system_usage','0019_collector_diagnostics','0020_llm_request_ids','0021_feishu_card_receipts','0022_okr_management','0023_site_settings','0024_admin_cli_tokens','0025_web_releases','0026_web_releases_v2','0027_collector_policy_heartbeat','0028_multi_tool_collectors','0029_ai_workbenches','0030_permanent_admin_cli_tokens','0031_admin_username','0032_session_summaries_and_llm_settings','0033_task_monthly_indexes']);
  expect((await owner.query('SELECT upload_prompt_summaries FROM boss.orgs WHERE id=$1',[org])).rows).toEqual([{upload_prompt_summaries:true}]);
  expect((await owner.query('SELECT pending_sessions,pending_usage_rows,parse_errors,last_error FROM boss.devices WHERE org_id=$1',[org])).rows).toEqual(Array.from({length:2},()=>({pending_sessions:0,pending_usage_rows:0,parse_errors:0,last_error:null})));
  expect((await owner.query('SELECT id,checksum FROM boss_meta.schema_migrations ORDER BY id LIMIT 15')).rows).toEqual(metadata);
  expect((await owner.query("SELECT to_jsonb(r)-'cost_minor'-'cost_parts'-'price_sample'-'price_book_id'-'price_item_id' AS row FROM boss.usage_records r ORDER BY bucket_start,member_id")).rows).toEqual(raw);
  expect((await owner.query('SELECT input::text AS input,cost_minor::text AS cost,cost_parts,price_sample FROM boss.usage_daily')).rows).toEqual(Array.from({length:2},()=>({input:'2000',cost:'4',cost_parts:['4','0','0','0'],price_sample:true})));
  expect((await owner.query('SELECT t.title,t.cost_minor::text AS cost,a.reviewed_score FROM boss.tasks t JOIN boss.value_assessments a ON a.task_id=t.id ORDER BY t.title')).rows).toEqual([{title:'Confirmed',cost:'3',reviewed_score:null},{title:'Draft',cost:'4',reviewed_score:85}]);
  expect((await owner.query('SELECT to_jsonb(d) AS row FROM boss.daily_digests d ORDER BY member_id')).rows).toEqual(digests);
  expect(await applyMigrations(owner,migrations)).toEqual([]);expect(await schemaIsCurrent(owner)).toBe(true);
 }finally{await owner.end();await container.stop();}
},60_000);
