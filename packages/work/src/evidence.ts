import type { PoolClient } from 'pg';
import { reachFor, type Actor } from '../../authz/src/index.js';
import type { ArtifactView, GitArtifactInput, ExternalArtifactInput, ArtifactKind } from '../../contracts/src/evidence.js';
import type { Page } from '../../contracts/src/members.js';
import { withOrgTransaction, type ConnectionPool, type OrgTransaction } from '../../database/src/transactions.js';
import { fail } from '../../iam/src/errors.js';
import { claimGitIdentity, resolveGitAuthors } from '../../iam/src/identities.js';
import { readGitSource } from '../../ingest/src/sources.js';
import { isUuid } from '../../ingest/src/scope.js';
import { redactSummary } from '../../contracts/src/collector.js';

/** 活动只作为待判断的数据输入，按成员、项目和业务日限定，不推断产出类型。 */
export async function candidateEvents(client: PoolClient, memberId: string, date: string, timezone: string): Promise<Map<string, { action: string; title: string }[]>> {
  const rows = (await client.query<{ project: string; action: string; title: string }>(`SELECT project,action,title FROM (
    SELECT project,action,title,row_number() OVER(PARTITION BY project ORDER BY occurred_at DESC,id) AS rank FROM boss.activity_events
    WHERE member_id=$1 AND occurred_at>=($2::timestamp AT TIME ZONE $3) AND occurred_at<(($2::timestamp+interval '1 day') AT TIME ZONE $3)
    ) e WHERE rank<=20 ORDER BY project,rank`, [memberId, date, timezone])).rows;
  const result = new Map<string, { action: string; title: string }[]>();
  for (const row of rows) {
    const items = result.get(row.project) ?? [];
    items.push({ action: row.action, title: redactSummary(row.title) ?? '活动事件' });
    result.set(row.project, items);
  }
  return result;
}
const manage = (actor: Actor) => { if(reachFor(actor,'boss.sources.manage').kind!=='org') throw fail('FORBIDDEN'); };
/** 同一成员、同一业务日、同项目的证据关联任务；已确认的日报保持冻结。 */
export async function attachTaskEvidence(client:PoolClient,orgId:string,memberId:string,date:string,timezone:string):Promise<void>{
  await client.query(`INSERT INTO boss.task_artifacts (org_id,task_id,artifact_id)
    SELECT t.org_id,t.id,a.id FROM boss.tasks t JOIN boss.artifacts a ON a.org_id=t.org_id AND a.member_id=t.member_id AND a.project=t.project
    WHERE t.org_id=$4 AND t.member_id=$1 AND t.local_date=$2::date AND a.occurred_at>=($2::timestamp AT TIME ZONE $3) AND a.occurred_at<(($2::timestamp+interval '1 day') AT TIME ZONE $3)
    AND NOT EXISTS (SELECT 1 FROM boss.daily_digests d WHERE d.org_id=t.org_id AND d.member_id=t.member_id AND d.local_date=t.local_date AND d.status='confirmed')
    ON CONFLICT DO NOTHING`,[memberId,date,timezone,orgId]);
}
export async function candidateEvidence(client:PoolClient,memberId:string,date:string,timezone:string):Promise<Map<string,{title:string;kind:ArtifactKind}[]>>{
  const rows=(await client.query<{project:string;title:string;kind:ArtifactKind}>(`SELECT project,title,kind FROM (
    SELECT project,title,kind,row_number() OVER (PARTITION BY project ORDER BY occurred_at DESC,id) AS rank FROM boss.artifacts
    WHERE member_id=$1 AND occurred_at>=($2::timestamp AT TIME ZONE $3) AND occurred_at<(($2::timestamp+interval '1 day') AT TIME ZONE $3)
    ) a WHERE rank<=20 ORDER BY project,rank`,[memberId,date,timezone])).rows;
  const result=new Map<string,{title:string;kind:ArtifactKind}[]>();
  for(const row of rows) { const items=result.get(row.project)??[];items.push({title:row.title,kind:row.kind});result.set(row.project,items); }
  return result;
}
async function requestEvidenceRefresh(client:PoolClient,orgId:string,memberId:string,date:string):Promise<void>{
  await client.query(`INSERT INTO boss.evidence_refreshes (org_id,member_id,local_date)
    SELECT $1,$2,$3 WHERE NOT EXISTS (SELECT 1 FROM boss.daily_digests WHERE member_id=$2 AND local_date=$3::date AND status='confirmed')
    ON CONFLICT (org_id,member_id,local_date) DO UPDATE SET revision=boss.evidence_refreshes.revision+1`,[orgId,memberId,date]);
}
export class EvidenceService {
  constructor(private readonly pool:ConnectionPool){}
  /** 与接入方共用组织事务，保证投递去重记录与产出一起提交。 */
  async record(tx:OrgTransaction,sourceId:string,project:string,records:readonly GitArtifactInput[]):Promise<number>{
    if(!records.length) return 0;
    const members=await resolveGitAuthors(tx.client,records);
    return this.persist(tx,sourceId,project,records,members);
  }
  /** 业务 Webhook 的邮箱已由签名绑定；只匹配本组织当前在职成员主邮箱。 */
  async recordExternal(tx:OrgTransaction,sourceId:string,project:string,records:readonly ExternalArtifactInput[]):Promise<number>{
    const rows=(await tx.client.query<{id:string;email:string}>("SELECT id,lower(email) AS email FROM boss.members WHERE status='active' AND lower(email)=ANY($1::text[])",[records.map(r=>r.authorEmail)])).rows;
    return this.persist(tx,sourceId,project,records,records.map(r=>rows.find(m=>m.email===r.authorEmail)?.id??null));
  }
  private async persist(tx:OrgTransaction,sourceId:string,project:string,records:readonly ExternalArtifactInput[],members:readonly(string|null)[]):Promise<number>{
    const input=records.map((record,index)=>({...record,memberId:members[index]}));
    const inserted=await tx.client.query<{member_id:string|null;date:string}>(`INSERT INTO boss.artifacts (org_id,source_id,member_id,kind,ref,url,title,project,author_email,author_account,occurred_at)
      SELECT $1,$2,x."memberId",x.kind,x.ref,x.url,x.title,$3,x."authorEmail",x."authorAccount",x."occurredAt" FROM jsonb_to_recordset($4::jsonb)
      AS x("memberId" uuid,kind text,ref text,url text,title text,"authorEmail" text,"authorAccount" text,"occurredAt" timestamptz)
      ON CONFLICT (org_id,source_id,kind,ref) DO NOTHING RETURNING member_id,to_char(occurred_at AT TIME ZONE (SELECT timezone FROM boss.orgs WHERE id=$1),'YYYY-MM-DD') AS date`,[tx.orgId,sourceId,project,JSON.stringify(input)]);
    const timezone=(await tx.client.query<{timezone:string}>('SELECT timezone FROM boss.orgs WHERE id=$1',[tx.orgId])).rows[0]!.timezone;
    const days=new Map(inserted.rows.filter(row=>row.member_id).map(row=>[row.member_id+':'+row.date,row]));
    for(const row of [...days.values()].sort((a,b)=>(a.member_id!+a.date).localeCompare(b.member_id!+b.date))) {
      await tx.client.query('SELECT pg_advisory_xact_lock(hashtext($1))',[`digest:${row.member_id}:${row.date}`]);
      await attachTaskEvidence(tx.client,tx.orgId,row.member_id!,row.date,timezone);
      await requestEvidenceRefresh(tx.client,tx.orgId,row.member_id!,row.date);
    }
    return inserted.rowCount??0;
  }
  async list(actor:Actor,sourceId:string,query:{limit:number;cursor?:string|undefined;pending:boolean}):Promise<Page<ArtifactView>>{
    manage(actor);
    return withOrgTransaction(this.pool,actor,async({client})=>{
      await readGitSource(client,sourceId);
      const reach=reachFor(actor,'boss.team.view');
      const rows=(await client.query<{id:string;kind:'commit'|'pr';ref:string;url:string;title:string;occurred_at:Date;author_email:string|null;author_account:string|null;member_id:string|null;member_name:string|null}>(
        `SELECT a.*,m.name AS member_name FROM boss.artifacts a LEFT JOIN boss.members m ON m.org_id=a.org_id AND m.id=a.member_id
         WHERE a.source_id=$1 AND (NOT $2::boolean OR a.member_id IS NULL) AND ($3::uuid IS NULL OR a.id>$3)
         AND (a.member_id IS NULL OR a.member_id=$5::uuid OR (($6::boolean OR m.department_id=ANY($7::uuid[]))
           AND NOT EXISTS (SELECT 1 FROM boss.task_artifacts ta JOIN boss.tasks t ON t.org_id=ta.org_id AND t.id=ta.task_id WHERE ta.org_id=a.org_id AND ta.artifact_id=a.id AND t.private)))
         ORDER BY a.id LIMIT $4`,[sourceId,query.pending,query.cursor??null,query.limit+1,actor.memberId,reach.kind==='org',reach.kind==='departments'?reach.ids:[]])).rows;
      return {items:rows.slice(0,query.limit).map(row=>({id:row.id,kind:row.kind,ref:row.ref,url:row.url,title:row.title,occurredAt:row.occurred_at.toISOString(),authorEmail:row.author_email,authorAccount:row.author_account,member:row.member_id?{id:row.member_id,name:row.member_name!}:null})),nextCursor:rows.length>query.limit?rows[query.limit-1]!.id:null};
    });
  }
  async claim(actor:Actor,sourceId:string,id:string,memberId:string):Promise<void>{
    manage(actor);if(!isUuid(id)) throw fail('NOT_FOUND');
    await withOrgTransaction(this.pool,actor,async tx=>{
      const {client}=tx;await readGitSource(client,sourceId);
      const artifact=(await client.query<{author_email:string|null;author_account:string|null;member_id:string|null}>('SELECT author_email,author_account,member_id FROM boss.artifacts WHERE id=$1 AND source_id=$2',[id,sourceId])).rows[0];
      if(!artifact) throw fail('NOT_FOUND');
      if(artifact.member_id && artifact.member_id!==memberId) throw fail('IDENTITY_CONFLICT');
      await claimGitIdentity(client,actor.orgId,memberId,{authorEmail:artifact.author_email,authorAccount:artifact.author_account});
      // 身份映射生效后，批量匹配本组织尚未认领的历史产出。
      const pending=(await client.query<{id:string;author_email:string|null;author_account:string|null}>('SELECT id,author_email,author_account FROM boss.artifacts WHERE member_id IS NULL AND (author_email=$1 OR author_account=$2 OR id=$3)',[artifact.author_email,artifact.author_account,id])).rows;
      const resolved=await resolveGitAuthors(client,pending.map(row=>({authorEmail:row.author_email,authorAccount:row.author_account})));
      const ids=pending.filter((row,index)=>resolved[index]===memberId || row.id===id).map(row=>row.id);
      const changed=(await client.query<{date:string}>(`UPDATE boss.artifacts SET member_id=$1 WHERE id=ANY($2::uuid[]) AND member_id IS NULL RETURNING to_char(occurred_at AT TIME ZONE (SELECT timezone FROM boss.orgs WHERE id=$3),'YYYY-MM-DD') AS date`,[memberId,ids,actor.orgId])).rows;
      const assigned=(await client.query<{member_id:string}>('SELECT member_id FROM boss.artifacts WHERE id=$1',[id])).rows[0];
      if(assigned?.member_id!==memberId) throw fail('IDENTITY_CONFLICT');
      const timezone=(await client.query<{timezone:string}>('SELECT timezone FROM boss.orgs WHERE id=$1',[actor.orgId])).rows[0]!.timezone;
      for(const date of [...new Set(changed.map(row=>row.date))].sort()){
        await client.query('SELECT pg_advisory_xact_lock(hashtext($1))',[`digest:${memberId}:${date}`]);await attachTaskEvidence(client,actor.orgId,memberId,date,timezone);await requestEvidenceRefresh(client,actor.orgId,memberId,date);
      }
      await client.query("INSERT INTO boss.audit_events (org_id,actor_member_id,action,target_kind,target_id,detail) VALUES ($1,$2,'source.artifact.claimed','source',$3,$4)",[actor.orgId,actor.memberId,sourceId,JSON.stringify({artifactId:id,memberId,matched:ids.length})]);
    });
  }
}
