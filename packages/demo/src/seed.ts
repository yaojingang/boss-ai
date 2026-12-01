import { withConnectionTransaction,withOrgTransaction,type ConnectionPool } from '../../database/src/transactions.js';
import { dayRange } from '../../ingest/src/scope.js';
import { rollupUsage } from '../../ingest/src/costs.js';
/** 独立演示实例的初始化工具：仅库所有者、显式开关和空组织可写入虚构数据。 */
export async function seedDemoData(pool:ConnectionPool,orgId:string,enabled:boolean,now=new Date()):Promise<{seeded:boolean}>{
  if(!enabled)throw new Error('DEMO_NOT_ENABLED');
  const owner=await withConnectionTransaction(pool,async client=>(await client.query<{owner:boolean}>("SELECT current_user=(SELECT tableowner FROM pg_tables WHERE schemaname='boss' AND tablename='orgs') AS owner")).rows[0]!.owner);
  if(!owner)throw new Error('DEMO_OWNER_REQUIRED');
  return withOrgTransaction(pool,{orgId},async({client})=>{
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))',['demo:'+orgId]);
    if((await client.query("SELECT 1 FROM boss.audit_events WHERE org_id=$1 AND action='demo.seeded' LIMIT 1",[orgId])).rowCount)return{seeded:false};
    const members=(await client.query<{id:string}>('SELECT id FROM boss.members WHERE org_id=$1 ORDER BY created_at',[orgId])).rows;
    const existing=(await client.query('SELECT 1 FROM boss.ai_sessions WHERE org_id=$1 UNION ALL SELECT 1 FROM boss.tasks WHERE org_id=$1 UNION ALL SELECT 1 FROM boss.sources WHERE org_id=$1 LIMIT 1',[orgId])).rowCount;
    if(members.length!==1||existing)throw new Error('DEMO_REQUIRES_EMPTY_ORGANIZATION');
    const timezone=(await client.query<{timezone:string}>('SELECT timezone FROM boss.orgs WHERE id=$1',[orgId])).rows[0]!.timezone;
    const dates=dayRange(now,timezone,3).dates;
    const ids=[members[0]!.id];
    for(const name of ['Acme 研发','Acme 设计'])ids.push((await client.query<{id:string}>("INSERT INTO boss.members(org_id,kind,name) VALUES($1,'human',$2) RETURNING id",[orgId,name])).rows[0]!.id);
    for(const [index,memberId]of ids.entries())for(const date of dates){
      const session=(await client.query<{id:string}>(`INSERT INTO boss.ai_sessions(org_id,member_id,tool,external_id,project,prompt_summary,turns,started_at,ended_at)
        VALUES($1,$2,'codex',$3,'Acme 产品','[演示] 完成示例产品功能',4,($4::timestamp AT TIME ZONE $5),($4::timestamp AT TIME ZONE $5)+interval '15 minutes') RETURNING id`,[orgId,memberId,'demo-'+date+'-'+index,date,timezone])).rows[0]!.id;
      await client.query(`INSERT INTO boss.usage_records(org_id,member_id,session_id,tool,model,bucket_start,input,output,cache_read,cache_write)
        VALUES($1,$2,$3,'codex','demo-model',date_trunc('hour',$4::timestamp AT TIME ZONE $5),$6,50000,10000,0)`,[orgId,memberId,session,date,timezone,100000*(index+1)]);
      await rollupUsage(client,orgId,memberId,[date],timezone);
      const cost=(await client.query<{cost_minor:string}>('SELECT cost_minor::text FROM boss.usage_records WHERE session_id=$1',[session])).rows[0]!.cost_minor;
      const task=(await client.query<{id:string}>(`INSERT INTO boss.tasks(org_id,member_id,local_date,group_key,title,project,type,status,started_at,ended_at,tokens,cost_minor,sessions,origin)
        SELECT $1,$2,$3,$4::text,'[演示] 完成示例功能','Acme 产品','产品能力','done',started_at,ended_at,$5,$6,1,'edited' FROM boss.ai_sessions WHERE id=$4::uuid RETURNING id`,[orgId,memberId,date,session,160000+100000*index,cost])).rows[0]!.id;
      await client.query('INSERT INTO boss.task_sessions(org_id,task_id,session_id) VALUES($1,$2,$3)',[orgId,task,session]);
      await client.query("INSERT INTO boss.value_assessments(org_id,task_id,model_version,dimensions,score,grade,reason) VALUES($1,$2,'v1','{}',$3,$4,'演示评分，用于了解页面，不代表真实产出')",[orgId,task,85-20*index,['A','B','C'][index]]);
    }
    await client.query("INSERT INTO boss.audit_events(org_id,action,target_kind,target_id) VALUES($1,'demo.seeded','org',$1)",[orgId]);
    return{seeded:true};
  });
}
