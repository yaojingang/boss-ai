import type { PoolClient } from 'pg';
import { reachFor, type Actor } from '../../authz/src/index.js';
import { reassessmentSchema, type ReassessmentResult, type ReassessmentRun, type ReassessmentTarget, type ReassessmentsView } from '../../contracts/src/reassessment.js';
import type { ValueModel } from '../../contracts/src/value-models.js';
import { withConnectionTransaction, withOrgTransaction, type ConnectionPool } from '../../database/src/transactions.js';
import { fail } from '../../iam/src/errors.js';
import { loadActiveActor } from '../../iam/src/members.js';
import type { DigestPipeline } from './pipeline.js';
import { readActiveValueModel } from './value-models.js';

const canManage = (actor: Actor) => reachFor(actor, 'boss.model.manage').kind === 'org';
interface RunRow {
  id: string; requester_id: string; date_from: string; date_to: string; model_snapshot: ValueModel; targets: ReassessmentTarget[];
  cursor: number; attempts: number; status: ReassessmentRun['status']; updated_tasks: number; skipped: number; failed: number;
  last_error: string | null; created_at: Date; finished_at: Date | null;
}
const SELECT = "SELECT *, to_char(date_from,'YYYY-MM-DD') AS date_from, to_char(date_to,'YYYY-MM-DD') AS date_to FROM boss.reassessment_runs";
function view(row: RunRow, actor: Actor): ReassessmentRun {
  const totals = reachFor(actor, 'boss.team.view').kind === 'org';
  return { id: row.id, from: row.date_from, to: row.date_to, modelVersion: row.model_snapshot.version, status: row.status,
    updatedTasks: totals ? row.updated_tasks : null, skipped: totals ? row.skipped : null, failed: totals ? row.failed : null,
    error: row.last_error, createdAt: row.created_at.toISOString(), finishedAt: row.finished_at?.toISOString() ?? null };
}

/** 数据库保留请求与游标；队列唤醒后逐批处理，组织同时只执行一个范围请求。 */
export class ReassessmentService {
  constructor(private readonly pool: ConnectionPool, private readonly pipeline: DigestPipeline) {}

  async view(actor: Actor): Promise<ReassessmentsView> {
    if (!canManage(actor)) throw fail('FORBIDDEN');
    return withOrgTransaction(this.pool, actor, async ({ client }) => ({
      today: (await client.query<{ today: string }>("SELECT to_char(now() AT TIME ZONE timezone,'YYYY-MM-DD') AS today FROM boss.orgs WHERE id=$1", [actor.orgId])).rows[0]!.today,
      modelAvailable: this.pipeline.modelAvailable,
      runs: (await client.query<RunRow>(SELECT + ' ORDER BY created_at DESC, id DESC LIMIT 10')).rows.map(row => view(row, actor)),
    }), { isolationLevel: 'repeatable read', readOnly: true });
  }

  async create(actor: Actor, body: unknown): Promise<ReassessmentRun> {
    if (!canManage(actor)) throw fail('FORBIDDEN');
    if (!this.pipeline.modelAvailable) throw fail('MODEL_NOT_CONFIGURED');
    const parsed = reassessmentSchema.safeParse(body);
    if (!parsed.success) throw fail('VALIDATION', parsed.error.issues.map(issue => ({ path: issue.path.join('.'), message: issue.message })));
    const input = parsed.data;
    try {
      return await withOrgTransaction(this.pool, actor, async ({ client }) => {
        const today = (await client.query<{ today: string }>("SELECT to_char(now() AT TIME ZONE timezone,'YYYY-MM-DD') AS today FROM boss.orgs WHERE id=$1", [actor.orgId])).rows[0]!.today;
        if (input.to > today) throw fail('VALIDATION', [{ path: 'to', message: '不可选择未来日期' }]);
        const active = await readActiveValueModel(client);
        if (active.version !== input.baseVersion) throw fail('VALUE_MODEL_CHANGED');
        if ((await client.query("SELECT 1 FROM boss.reassessment_runs WHERE status IN ('queued','running')")).rowCount) throw fail('REASSESSMENT_BUSY');
        const rows = (await client.query<{ id: string; member_id: string; date: string }>(
          `SELECT t.id, t.member_id, to_char(t.local_date,'YYYY-MM-DD') AS date FROM boss.tasks t
           JOIN boss.members m ON m.org_id=t.org_id AND m.id=t.member_id AND m.status='active'
           WHERE t.local_date BETWEEN $1::date AND $2::date AND NOT t.private ORDER BY t.member_id,t.local_date,t.id LIMIT 20001`, [input.from, input.to])).rows;
        if (rows.length > 20000) throw fail('VALIDATION', [{ path: 'from', message: '任务过多，请缩小日期范围' }]);
        const groups = new Map<string, ReassessmentTarget[]>();
        for (const row of rows) {
          const key = row.member_id + ':' + row.date; const batches = groups.get(key) ?? [];
          if (!batches.length || batches.at(-1)!.taskIds.length === 60) batches.push({ memberId: row.member_id, date: row.date, taskIds: [] });
          (batches.at(-1)!.taskIds as string[]).push(row.id); groups.set(key, batches);
        }
        const model: ValueModel = { version: active.version, weights: active.weights, gradeBands: active.gradeBands, focusProjects: active.focusProjects };
        const id = (await client.query<{ id: string }>(
          `INSERT INTO boss.reassessment_runs (org_id,requester_id,date_from,date_to,model_snapshot,targets) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
          [actor.orgId,actor.memberId,input.from,input.to,JSON.stringify(model),JSON.stringify([...groups.values()].flat())])).rows[0]!.id;
        await client.query("INSERT INTO boss.audit_events (org_id,actor_member_id,action,target_kind,target_id,detail) VALUES ($1,$2,'assessment.reassessment_requested','reassessment',$3,$4)",
          [actor.orgId,actor.memberId,id,JSON.stringify({ from:input.from,to:input.to,version:model.version })]);
        return view((await client.query<RunRow>(SELECT + ' WHERE id=$1', [id])).rows[0]!, actor);
      });
    } catch (error) {
      if ((error as { constraint?: string }).constraint === 'reassessment_runs_active_unique') throw fail('REASSESSMENT_BUSY');
      throw error;
    }
  }

  async processNext(): Promise<number> {
    const orgs = await withConnectionTransaction(this.pool, async client => (await client.query<{ id: string }>('SELECT id FROM boss_meta.org_schedules()')).rows);
    let processed = 0;
    for (const { id: orgId } of orgs) {
      const lease = await this.pool.connect(); let locked = false; let destroy = true;
      try {
        locked = (await lease.query<{ locked: boolean }>('SELECT pg_try_advisory_lock(hashtext($1)) AS locked',['reassessment:'+orgId])).rows[0]!.locked;
        if (!locked) { destroy=false; continue; }
        const run = await withOrgTransaction(this.pool,{orgId},async ({client}) => (await client.query<RunRow>(SELECT + " WHERE status IN ('queued','running') ORDER BY created_at LIMIT 1")).rows[0]);
        if (!run) continue;
        const actor = await loadActiveActor(this.pool,orgId,run.requester_id);
        if (!actor || !canManage(actor) || !this.pipeline.modelAvailable) {
          await this.failRun(orgId,run.id,!actor || !canManage(actor) ? 'PERMISSION_REVOKED' : 'MODEL_NOT_CONFIGURED'); continue;
        }
        const target = run.targets[run.cursor];
        if (!target) { await this.finish(orgId,run.id); continue; }
        if (run.attempts >= 5) {
          await withOrgTransaction(this.pool,{orgId},({client}) => this.checkpoint(client,run,{state:'failed',updated:0},'RETRY_EXHAUSTED')); continue;
        }
        await withOrgTransaction(this.pool,{orgId},({client})=>client.query("UPDATE boss.reassessment_runs SET status='running',attempts=attempts+1 WHERE id=$1",[run.id]));
        await this.pipeline.reassess(orgId,target,run.model_snapshot,(client,result)=>this.checkpoint(client,run,result));
        processed+=1;
      } finally {
        if (locked) {
          try { destroy=!(await lease.query<{ unlocked:boolean }>('SELECT pg_advisory_unlock(hashtext($1)) AS unlocked',['reassessment:'+orgId])).rows[0]!.unlocked; }
          catch { destroy=true; }
        }
        lease.release(destroy);
      }
    }
    return processed;
  }

  private async checkpoint(client:PoolClient,run:RunRow,result:ReassessmentResult,error?:string) {
    const limited=result.state==='limited'; const next=run.cursor+(limited?0:1);
    const status=limited?'limited':next>=run.targets.length?'completed':'running';
    const resultRow=await client.query(
      `UPDATE boss.reassessment_runs SET cursor=$3,attempts=0,status=$4::varchar,updated_tasks=updated_tasks+$5,
       skipped=skipped+$6,failed=failed+$7,last_error=coalesce($8,last_error),finished_at=CASE WHEN $4::varchar IN ('completed','limited') THEN now() ELSE NULL END
       WHERE id=$1 AND cursor=$2 AND status IN ('queued','running') RETURNING id`,
      [run.id,run.cursor,next,status,result.updated,result.state==='skipped'?1:0,result.state==='failed'?1:0,error??(limited?'DAILY_LIMIT':result.state==='failed'?'MODEL_FAILED':null)]);
    if (!resultRow.rowCount) throw new Error('Reassessment checkpoint changed');
  }
  private async failRun(orgId:string,id:string,error:string) {
    await withOrgTransaction(this.pool,{orgId},({client})=>client.query("UPDATE boss.reassessment_runs SET status='failed',last_error=$2,finished_at=now() WHERE id=$1",[id,error]));
  }
  private async finish(orgId:string,id:string) {
    await withOrgTransaction(this.pool,{orgId},({client})=>client.query("UPDATE boss.reassessment_runs SET status='completed',finished_at=now() WHERE id=$1",[id]));
  }
}
