import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import type { ApiKeyIdentity } from '../../authn/src/api-keys.js';
import type { Actor } from '../../authz/src/index.js';
import { redactSummary } from '../../contracts/src/collector.js';
import type { OutputLink, SkillRunInput, TaskReportInput } from '../../contracts/src/skills.js';
import { withOrgTransaction, type ConnectionPool, type OrgTransaction } from '../../database/src/transactions.js';
import { fail } from '../../iam/src/errors.js';

export const requestHash = (input: unknown) => createHash('sha256').update(JSON.stringify(input)).digest('hex');
const safeOutputs = (outputs: readonly OutputLink[]) => outputs.map(output => ({ ...output, title: redactSummary(output.title) ?? '产出', url: (() => { const url=new URL(output.url); url.search=''; url.hash=''; return url.toString(); })() }));

/** 跨模块用量写入在金额锁之前先串行化同一天的工作快照。 */
export async function lockWorkDate(client: PoolClient, memberId: string, date: string): Promise<void> {
  await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['digest:' + memberId + ':' + date]);
}

/** 在工作模块事务内登记重评；与 Git 证据共用单调版本。 */
export async function requestWorkRefresh(client: PoolClient, orgId: string, memberId: string, date: string): Promise<void> {
  await client.query(`INSERT INTO boss.evidence_refreshes (org_id,member_id,local_date) VALUES ($1,$2,$3)
    ON CONFLICT (org_id,member_id,local_date) DO UPDATE SET revision=boss.evidence_refreshes.revision+1`, [orgId,memberId,date]);
}

export class ReportService {
  constructor(private readonly pool: ConnectionPool, private readonly now: () => Date = () => new Date()) {}

  async report(actor: Actor, input: TaskReportInput, idempotencyKey: string) {
    if (input.member_id && input.member_id!==actor.memberId) throw fail('NOT_FOUND');
    return withOrgTransaction(this.pool,actor,tx=>this.record(tx,actor.memberId,input,idempotencyKey));
  }

  async reportForKey(identity: ApiKeyIdentity, input: TaskReportInput, idempotencyKey: string) {
    if (!identity.scopes.includes('tasks:report')) throw fail('FORBIDDEN');
    if (!input.member_id || !identity.allowedMemberIds.includes(input.member_id)) throw fail('NOT_FOUND');
    return withOrgTransaction(this.pool,identity,tx=>this.record(tx,input.member_id!,input,idempotencyKey));
  }

  private async record(tx: OrgTransaction, memberId: string, input: TaskReportInput, key: string) {
    const { client,orgId }=tx;
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))',[`report:${memberId}:${key}`]);
    const hash=requestHash(input);
    const previous=(await client.query<{task_id:string;request_hash:string}>('SELECT task_id,request_hash FROM boss.task_report_receipts WHERE member_id=$1 AND idempotency_key=$2',[memberId,key])).rows[0];
    if(previous){if(previous.request_hash!==hash) throw fail('IDEMPOTENCY_CONFLICT'); return {id:previous.task_id,status:'duplicate' as const};}
    const id=await this.write(tx,memberId,'reported:'+input.external_id,input.title,input.project,input.status,input.occurred_at ?? this.now().toISOString(),input.session_id,0n,input.artifacts,input.next);
    await client.query('INSERT INTO boss.task_report_receipts (org_id,member_id,idempotency_key,request_hash,task_id) VALUES ($1,$2,$3,$4,$5)',[orgId,memberId,key,hash,id]);
    await client.query("INSERT INTO boss.audit_events (org_id,actor_member_id,action,target_kind,target_id) VALUES ($1,$2,'task.reported','task',$3)",[orgId,memberId,id]);
    return {id,status:'accepted' as const};
  }

  async skillRun(tx: OrgTransaction, id: string, input: SkillRunInput): Promise<string|null> {
    const date=(await tx.client.query<{date:string}>("SELECT to_char($1::timestamptz AT TIME ZONE timezone,'YYYY-MM-DD') AS date FROM boss.orgs WHERE id=$2",[input.started_at,tx.orgId])).rows[0]!.date;
    await tx.client.query('SELECT pg_advisory_xact_lock(hashtext($1))',[`digest:${input.member_id}:${date}`]);
    if((await tx.client.query("SELECT id FROM boss.daily_digests WHERE member_id=$1 AND local_date=$2 AND status='confirmed'",[input.member_id,date])).rowCount){
      return input.session_id?(await tx.client.query<{id:string}>(`SELECT t.id FROM boss.tasks t JOIN boss.task_sessions s ON s.org_id=t.org_id AND s.task_id=t.id WHERE t.member_id=$1 AND t.local_date=$2 AND s.session_id=$3 ORDER BY t.id LIMIT 1`,[input.member_id,date,input.session_id])).rows[0]?.id??null:null;
    }
    return this.write(tx,input.member_id,'skill:'+id,input.result,input.project,input.status==='succeeded'?'done':'doing',input.started_at,input.session_id,BigInt(input.tokens),input.artifacts,[]);
  }

  private async write(tx: OrgTransaction, memberId: string, groupKey: string, title: string, project: string, status: 'done'|'doing', occurredAt: string, sessionId: string|undefined, tokens: bigint, outputs: readonly OutputLink[], next: readonly string[]): Promise<string> {
    const {client,orgId}=tx;
    if(!(await client.query("SELECT id FROM boss.members WHERE id=$1 AND status='active'",[memberId])).rowCount) throw fail('NOT_FOUND');
    const date=(await client.query<{date:string}>("SELECT to_char($1::timestamptz AT TIME ZONE timezone,'YYYY-MM-DD') AS date FROM boss.orgs WHERE id=$2",[occurredAt,orgId])).rows[0]!.date;
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))',[`digest:${memberId}:${date}`]);
    if((await client.query("SELECT id FROM boss.daily_digests WHERE member_id=$1 AND local_date=$2 AND status='confirmed'",[memberId,date])).rowCount) throw fail('DIGEST_CONFIRMED');
    if(sessionId && !(await client.query(`SELECT id FROM boss.ai_sessions WHERE id=$1 AND member_id=$2 AND project=$3`,[sessionId,memberId,project])).rowCount) throw fail('NOT_FOUND');
    const associated=sessionId?(await client.query<{id:string;group_key:string;origin:string;report_key:string|null}>(`SELECT t.id,t.group_key,t.origin,r.report_key FROM boss.tasks t JOIN boss.task_sessions s ON s.org_id=t.org_id AND s.task_id=t.id LEFT JOIN boss.reported_tasks r ON r.org_id=t.org_id AND r.task_id=t.id
      WHERE s.session_id=$1 AND t.member_id=$2 AND t.local_date=$3 ORDER BY t.id FOR UPDATE OF t`,[sessionId,memberId,date])).rows:[];
    const fromSkill=groupKey.startsWith('skill:');
    if(!fromSkill&&associated.some(task=>task.origin==='edited')) throw fail('TASK_EDITED');
    const prior=(await client.query<{id:string;origin:string;private:boolean}>(`SELECT t.id,t.origin,t.private FROM boss.tasks t LEFT JOIN boss.reported_tasks r ON r.org_id=t.org_id AND r.task_id=t.id
      WHERE t.member_id=$1 AND t.local_date=$2 AND (t.group_key=$3 OR r.report_key=$3) FOR UPDATE OF t`,[memberId,date,groupKey])).rows[0];
    if(!fromSkill&&prior?.origin==='edited') throw fail('TASK_EDITED');
    if(!fromSkill&&(associated.length>1 || associated.some(task=>(prior&&task.id!==prior.id)||(task.report_key&&task.report_key!==groupKey)))) throw fail('REPORT_CONFLICT');
    const reused=prior?.id ?? associated[0]?.id;
    const safeTitle=redactSummary(title) ?? '主动汇报任务';
    let id:string;
    if(reused){
      if(!fromSkill||!['reported','edited'].includes((prior??associated[0])!.origin)) await client.query("UPDATE boss.tasks SET title=$2,project=$3,status=$4,origin='reported',updated_at=now() WHERE id=$1",[reused,safeTitle,project,status]); id=reused;
    }else{
      id=(await client.query<{id:string}>(`INSERT INTO boss.tasks (org_id,member_id,local_date,group_key,title,project,status,tokens,origin,started_at,ended_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'reported',$9,$9) RETURNING id`,[orgId,memberId,date,groupKey,safeTitle,project,status,sessionId?'0':tokens.toString(),occurredAt])).rows[0]!.id;
    }
    if(sessionId) await client.query('INSERT INTO boss.task_sessions (org_id,task_id,session_id) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING',[orgId,id,sessionId]);
    const existing=(await client.query<{report_key:string|null;summary:string;next:string[];outputs:OutputLink[]}>('SELECT report_key,summary,next,outputs FROM boss.reported_tasks WHERE task_id=$1',[id])).rows[0];
    const combined=[...new Map([...(fromSkill?existing?.outputs??[]:[]),...safeOutputs(outputs)].map(output=>[output.url,output])).values()].slice(-20);
    await client.query(`INSERT INTO boss.reported_tasks (org_id,task_id,report_key,summary,next,outputs) VALUES ($1,$2,$3,$4,$5,$6)
      ON CONFLICT (task_id) DO UPDATE SET report_key=EXCLUDED.report_key,summary=EXCLUDED.summary,next=EXCLUDED.next,outputs=EXCLUDED.outputs`,[orgId,id,fromSkill?existing?.report_key??null:groupKey,fromSkill&&existing?existing.summary:safeTitle,JSON.stringify(fromSkill?existing?.next??[]:next.map(text=>redactSummary(text)??'')),JSON.stringify(combined)]);
    await requestWorkRefresh(client,orgId,memberId,date);
    return id;
  }
}
