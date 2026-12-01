import type { PoolClient } from 'pg';
import type { ApiKeyIdentity } from '../../authn/src/api-keys.js';
import { reachFor, type Actor } from '../../authz/src/index.js';
import { redactSummary } from '../../contracts/src/collector.js';
import type { Page } from '../../contracts/src/members.js';
import type { SkillManifest, SkillRunInput, SkillRunView, SkillsPage, SkillView } from '../../contracts/src/skills.js';
import type { SourcePageQuery } from '../../contracts/src/sources.js';
import { withOrgTransaction, type ConnectionPool, type OrgTransaction } from '../../database/src/transactions.js';
import { fail } from '../../iam/src/errors.js';
import { isUuid } from '../../ingest/src/scope.js';
import { requestHash, type ReportService } from '../../work/src/reports.js';

interface SkillRow { id:string;name:string;version:string;source_id:string;source_name:string;owner_member_id:string;owner_name:string;manifest:SkillManifest;status:'active'|'disabled';today_runs:number }
const skillView=(row:SkillRow):SkillView=>({id:row.id,name:row.name,version:row.version,description:row.manifest.description,source:{id:row.source_id,name:row.source_name},owner:{id:row.owner_member_id,name:row.owner_name},manifest:row.manifest,status:row.status,todayRuns:Number(row.today_runs)});
const manage=(actor:Actor)=>{if(reachFor(actor,'boss.skills.manage').kind!=='org') throw fail('FORBIDDEN');};
const safe=(text:string)=>redactSummary(text)??'说明';
const sanitizeManifest=(input:SkillManifest):SkillManifest=>({...input,description:safe(input.description),inputs:Object.fromEntries(Object.entries(input.inputs).map(([key,value])=>[key,safe(value)])),outputs:Object.fromEntries(Object.entries(input.outputs).map(([key,value])=>[key,safe(value)])),value_tags:input.value_tags.map(safe)});

export class SkillsService {
  constructor(private readonly pool:ConnectionPool,private readonly work:Pick<ReportService,'skillRun'>,private readonly now:()=>Date=()=>new Date()){}

  async register(actor:Actor,sourceId:string,manifest:SkillManifest):Promise<SkillView>{
    manage(actor);return withOrgTransaction(this.pool,actor,tx=>this.put(tx,sourceId,manifest,actor.memberId));
  }
  async registerForKey(identity:ApiKeyIdentity,name:string,manifest:SkillManifest):Promise<SkillView>{
    if(!identity.scopes.includes('skills:register')) throw fail('FORBIDDEN');
    if(name!==manifest.name) throw fail('VALIDATION',[{path:'name',message:'路径与清单名称必须一致'}]);
    return withOrgTransaction(this.pool,identity,tx=>this.put(tx,identity.sourceId,manifest,null,identity.allowedMemberIds));
  }
  private async put(tx:OrgTransaction,sourceId:string,input:SkillManifest,actorId:string|null,allowed?:readonly string[]):Promise<SkillView>{
    const {client,orgId}=tx;
    await this.source(client,sourceId);
    const owner=(await client.query<{id:string}>("SELECT id FROM boss.members WHERE status='active' AND (id::text=$1 OR lower(email)=lower($1))",[input.owner])).rows[0];
    if(!owner || (allowed&&!allowed.includes(owner.id))) throw fail('NOT_FOUND');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))',[`skill:${orgId}:${input.name}`]);
    const previous=(await client.query<{source_id:string}>('SELECT source_id FROM boss.skills WHERE name=$1',[input.name])).rows[0];
    if(previous&&previous.source_id!==sourceId) throw fail('NOT_FOUND');
    const manifest=sanitizeManifest(input);
    const id=(await client.query<{id:string}>(`INSERT INTO boss.skills (org_id,source_id,name,version,owner_member_id,manifest,value_tags,status)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (org_id,name) DO UPDATE SET version=EXCLUDED.version,owner_member_id=EXCLUDED.owner_member_id,manifest=EXCLUDED.manifest,value_tags=EXCLUDED.value_tags,status=EXCLUDED.status,updated_at=now() RETURNING id`,
      [orgId,sourceId,input.name,input.version,owner.id,JSON.stringify(manifest),JSON.stringify(manifest.value_tags),input.status??'active'])).rows[0]!.id;
    await client.query("INSERT INTO boss.audit_events (org_id,actor_member_id,action,target_kind,target_id,detail) VALUES ($1,$2,'skill.registered','skill',$3,$4)",[orgId,actorId,id,JSON.stringify({sourceId,version:input.version})]);
    return skillView((await client.query<SkillRow>(`SELECT s.*,src.name AS source_name,m.name AS owner_name,0 AS today_runs FROM boss.skills s JOIN boss.sources src ON src.id=s.source_id JOIN boss.members m ON m.id=s.owner_member_id WHERE s.id=$1`,[id])).rows[0]!);
  }
  private visibility(actor:Actor,offset:number):{sql:string;values:unknown[]}{
    const reach=reachFor(actor,'boss.team.view');
    return {sql:`(r.member_id=$${offset}::uuid OR (($${offset+1}::boolean OR m.department_id=ANY($${offset+2}::uuid[])) AND NOT coalesce(t.private,false)))`,values:[actor.memberId,reach.kind==='org',reach.kind==='departments'?reach.ids:[]]};
  }
  async list(actor:Actor,query:SourcePageQuery):Promise<SkillsPage>{
    return withOrgTransaction(this.pool,actor,async({client})=>{
      const scope=this.visibility(actor,4);
      const rows=(await client.query<SkillRow>(`SELECT s.*,src.name AS source_name,owner.name AS owner_name,
        (SELECT count(*)::int FROM boss.skill_runs r JOIN boss.members m ON m.org_id=r.org_id AND m.id=r.member_id LEFT JOIN boss.tasks t ON t.org_id=r.org_id AND t.id=r.task_id
          WHERE r.skill_id=s.id AND ${scope.sql} AND (r.started_at AT TIME ZONE o.timezone)::date=($3::timestamptz AT TIME ZONE o.timezone)::date) AS today_runs
        FROM boss.skills s JOIN boss.sources src ON src.org_id=s.org_id AND src.id=s.source_id JOIN boss.members owner ON owner.org_id=s.org_id AND owner.id=s.owner_member_id JOIN boss.orgs o ON o.id=s.org_id
        WHERE ($1::uuid IS NULL OR s.id>$1) ORDER BY s.id LIMIT $2`,[query.cursor??null,query.limit+1,this.now(),...scope.values])).rows;
      return {items:rows.slice(0,query.limit).map(skillView),nextCursor:rows.length>query.limit?rows[query.limit-1]!.id:null};
    });
  }
  async runs(actor:Actor,skillId:string,query:SourcePageQuery):Promise<Page<SkillRunView>>{
    if(!isUuid(skillId)) throw fail('NOT_FOUND');
    return withOrgTransaction(this.pool,actor,async({client})=>{
      if(!(await client.query('SELECT id FROM boss.skills WHERE id=$1',[skillId])).rowCount) throw fail('NOT_FOUND');
      const scope=this.visibility(actor,4);
      const rows=(await client.query<{id:string;member_id:string;member_name:string;started_at:Date;duration_ms:string;tokens:string;status:'succeeded'|'failed';result:string;artifact_refs:SkillRunView['artifacts']}>(`SELECT r.*,m.name AS member_name FROM boss.skill_runs r JOIN boss.members m ON m.org_id=r.org_id AND m.id=r.member_id LEFT JOIN boss.tasks t ON t.org_id=r.org_id AND t.id=r.task_id
        WHERE r.skill_id=$1 AND ($2::uuid IS NULL OR r.id>$2) AND ${scope.sql} ORDER BY r.id LIMIT $3`,[skillId,query.cursor??null,query.limit+1,...scope.values])).rows;
      return {items:rows.slice(0,query.limit).map(row=>({id:row.id,member:{id:row.member_id,name:row.member_name},startedAt:row.started_at.toISOString(),durationMs:Number(row.duration_ms),tokens:row.tokens,status:row.status,result:row.result,artifacts:row.artifact_refs})),nextCursor:rows.length>query.limit?rows[query.limit-1]!.id:null};
    });
  }
  async record(identity:ApiKeyIdentity,input:SkillRunInput,key:string){
    if(!identity.scopes.includes('skills:run')) throw fail('FORBIDDEN');
    if(!identity.allowedMemberIds.includes(input.member_id)) throw fail('NOT_FOUND');
    return withOrgTransaction(this.pool,identity,async tx=>{
      const {client}=tx;await this.source(client,identity.sourceId);
      const skill=(await client.query<{id:string;version:string;status:string}>('SELECT id,version,status FROM boss.skills WHERE name=$1 AND source_id=$2',[input.skill,identity.sourceId])).rows[0];
      if(!skill||skill.status!=='active') throw fail('NOT_FOUND');
      if(skill.version!==input.version) throw fail('SKILL_VERSION_CHANGED');
      if(!(await client.query("SELECT id FROM boss.members WHERE id=$1 AND status='active'",[input.member_id])).rowCount) throw fail('NOT_FOUND');
      if(input.session_id&&!(await client.query('SELECT id FROM boss.ai_sessions WHERE id=$1 AND member_id=$2 AND project=$3',[input.session_id,input.member_id,input.project])).rowCount) throw fail('NOT_FOUND');
      const hash=requestHash(input);
      const result=await client.query<{id:string}>(`INSERT INTO boss.skill_runs (org_id,source_id,skill_id,version,member_id,session_id,project,started_at,duration_ms,tokens,status,result,artifact_refs,idempotency_key,request_hash)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) ON CONFLICT (org_id,source_id,idempotency_key) DO NOTHING RETURNING id`,
        [identity.orgId,identity.sourceId,skill.id,input.version,input.member_id,input.session_id??null,input.project,input.started_at,input.duration_ms,input.tokens,input.status,safe(input.result),JSON.stringify(input.artifacts.map(artifact=>({...artifact,title:safe(artifact.title),url:(()=>{const url=new URL(artifact.url);url.search='';url.hash='';return url.toString();})()}))),key,hash]);
      if(!result.rowCount){const previous=(await client.query<{id:string;request_hash:string}>('SELECT id,request_hash FROM boss.skill_runs WHERE source_id=$1 AND idempotency_key=$2',[identity.sourceId,key])).rows[0]!;if(previous.request_hash!==hash) throw fail('IDEMPOTENCY_CONFLICT');return {id:previous.id,status:'duplicate' as const};}
      const id=result.rows[0]!.id;
      const taskId=await this.work.skillRun(tx,id,input);
      await client.query('UPDATE boss.skill_runs SET task_id=$2 WHERE id=$1',[id,taskId]);
      return {id,status:'accepted' as const};
    });
  }
  private async source(client:PoolClient,id:string){if(!isUuid(id)||!(await client.query("SELECT id FROM boss.sources WHERE id=$1 AND kind='system' AND status='active'",[id])).rowCount) throw fail('NOT_FOUND');}
}
