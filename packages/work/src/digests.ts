import { lockOwnDigest, updateOwnDigestTodo, confirmOwnDigest } from './digest-actions.js';
import type { TaskEvidence } from '../../contracts/src/evidence.js';
import type { OutputLink } from '../../contracts/src/skills.js';
import type { PoolClient } from 'pg';
import { readPushSchedule, type PushSchedule, type PushSchedulePort } from '../../push/src/rules.js';
import type { z } from 'zod';
import { canSeeMember, reachFor, type Actor } from '../../authz/src/index.js';
import { safeCostNumber, type CostBasis } from '../../contracts/src/pricing.js';
import { businessDateSchema, gradeOf, reviewSchema, taskEditSchema, todoSchema, type GradeBands, type Grade, type TaskStatus, type TaskType, type Todo } from '../../contracts/src/tasks.js';
import { withOrgTransaction, type ConnectionPool } from '../../database/src/transactions.js';
import { fail } from '../../iam/src/errors.js';
import { dayRange, isUuid, resolveTarget } from '../../ingest/src/scope.js';
import type { DigestPipeline } from './pipeline.js';
import { reviewHistoryQuerySchema, type ReviewHistoryView } from '../../contracts/src/reassessment.js';
import { TASK_GRADE_SQL } from './task-query.js';

export interface TaskView {
  readonly id: string;
  readonly date: string;
  readonly member: { readonly id: string; readonly name: string };
  readonly title: string;
  readonly project: string;
  readonly type: TaskType | null;
  readonly status: TaskStatus;
  readonly tokens: number;
  readonly cost: number;
  readonly sessions: number;
  /** 复核分优先；未评估为 null（页面显示“待评估”）。 */
  readonly score: number | null;
  readonly grade: Grade | null;
  readonly modelVersion?: string | null;
  readonly reason: string | null;
  readonly reviewed: boolean;
  readonly private: boolean;
  readonly edited: boolean;
  readonly evidence: TaskEvidence;
  readonly outputs: readonly OutputLink[];
}

export interface DigestView {
  readonly member: { readonly id: string; readonly name: string; readonly department: string | null };
  readonly date: string;
  readonly dates: readonly string[];
  /** 近 7 天中已生成日报的日期。 */
  readonly digestDates: readonly string[];
  /** 员工日报草稿与团队汇总的推送时间；渠道接入前只显示时间。 */
  readonly push: PushSchedule;
  /** 该成员最近一次上报用量的时间。 */
  readonly asOf: string | null;
  readonly digest: { status: 'draft' | 'confirmed'; summary: string; todo: Todo; source: 'llm' | 'rules'; generatedAt: string; confirmedAt: string | null; edited: boolean } | null;
  readonly tasks: readonly TaskView[];
  readonly hiddenPrivate: number;
  readonly usage: {
    price: CostBasis;
    input: number; output: number; cacheRead: number; cacheWrite: number; total: number; cost: number;
    codex: number; claudeCode: number; api: number; sessions: number; humanSessions: number; subAgentSessions: number;
    projects: { project: string; total: number }[]; hours: number[];
  };
  readonly canEdit: boolean;
  readonly canReview: boolean;
}

const validDate = (value: string) => businessDateSchema.safeParse(value).success;

const taskSelect = (viewer: '$3' | '$4') => `
  SELECT t.id, to_char(t.local_date, 'YYYY-MM-DD') AS date, t.member_id, m.name AS member_name, t.title, t.project, t.type, t.status,
         t.tokens::text, t.cost_minor::text, t.sessions, t.private, t.origin,
         coalesce(a.reviewed_score, a.score) AS score, coalesce(a.reviewed_reason, a.reason) AS reason, a.reviewed_score IS NOT NULL AS reviewed, a.grade_bands, a.model_version,
         jsonb_build_object('commits',ev.commits,'pullRequests',ev.prs,'items',ev.items) AS evidence,
         coalesce(reported.outputs,'[]'::jsonb) AS outputs
    FROM boss.tasks t JOIN boss.members m ON m.org_id = t.org_id AND m.id = t.member_id
    LEFT JOIN boss.value_assessments a ON a.task_id = t.id
    LEFT JOIN boss.reported_tasks reported ON reported.org_id=t.org_id AND reported.task_id=t.id
    LEFT JOIN LATERAL (
      SELECT count(*) FILTER (WHERE e.kind='commit')::int AS commits,count(*) FILTER (WHERE e.kind='pr')::int AS prs,
        coalesce(jsonb_agg(jsonb_build_object('id',e.id,'kind',e.kind,'ref',e.ref,'url',e.url,'title',e.title) ORDER BY e.rank) FILTER (WHERE e.rank<=20),'[]'::jsonb) AS items
      FROM (SELECT r.id,r.kind,r.ref,r.url,r.title,row_number() OVER (ORDER BY r.occurred_at DESC,r.id) AS rank
        FROM boss.task_artifacts ta JOIN boss.artifacts r ON r.org_id=ta.org_id AND r.id=ta.artifact_id WHERE ta.org_id=t.org_id AND ta.task_id=t.id AND (r.member_id=${viewer}::uuid OR NOT EXISTS (SELECT 1 FROM boss.task_artifacts pta JOIN boss.tasks pt ON pt.org_id=pta.org_id AND pt.id=pta.task_id WHERE pta.org_id=r.org_id AND pta.artifact_id=r.id AND pt.private))) e
    ) ev ON true`;

interface TaskRow {
  id: string; date: string; member_id: string; member_name: string; title: string; project: string; type: TaskType | null; status: TaskStatus;
  tokens: string; cost_minor: string; sessions: number; private: boolean; origin: string; score: number | null; reason: string | null; reviewed: boolean; grade_bands: GradeBands | null; model_version: string | null; evidence: TaskEvidence; outputs: OutputLink[];
}

const taskView = (row: TaskRow): TaskView => ({
  id: row.id, date: row.date, member: { id: row.member_id, name: row.member_name }, title: row.title, project: row.project, type: row.type, status: row.status,
  tokens: Number(row.tokens), cost: safeCostNumber(row.cost_minor), sessions: row.sessions, score: row.score, grade: row.score === null ? null : gradeOf(row.score, row.grade_bands ?? undefined),
  modelVersion: row.model_version, reason: row.reason, reviewed: row.reviewed, private: row.private, edited: row.origin === 'edited', evidence: row.evidence, outputs: row.outputs,
});

function parse<T extends z.ZodType>(schema: T, input: unknown): z.infer<T> {
  const result = schema.safeParse(input);
  if (!result.success) throw fail('VALIDATION', result.error.issues.map(issue => ({ path: issue.path.join('.'), message: issue.message })));
  return result.data;
}

async function audit(client: PoolClient, actor: Actor, action: string, kind: string, id: string, detail: Record<string, unknown> = {}) {
  await client.query('INSERT INTO boss.audit_events (org_id, actor_member_id, action, target_kind, target_id, detail) VALUES ($1, $2, $3, $4, $5, $6)',
    [actor.orgId, actor.memberId, action, kind, id, JSON.stringify(detail)]);
}

/** 员工日报与任务台账：查看他人需要团队可见范围；修改日报、任务只限本人；复核需要复核权限。 */
export class DigestService {
  constructor(private readonly pool: ConnectionPool, private readonly pipeline: DigestPipeline, private readonly now: () => Date = () => new Date(), private readonly schedule?: PushSchedulePort) {}

  /** 不传日期时为组织时区的今天。 */
  async view(actor: Actor, { memberId, date: requested }: { memberId?: string | undefined; date?: string | undefined }): Promise<DigestView> {
    if (requested !== undefined && !validDate(requested)) throw fail('VALIDATION', [{ path: 'date', message: 'INVALID_DATE' }]);
    return withOrgTransaction(this.pool, actor, async ({ client }) => {
      const target = await resolveTarget(client, actor, memberId);
      const timezone = (await client.query<{ timezone: string }>('SELECT timezone FROM boss.orgs WHERE id = $1', [actor.orgId])).rows[0]!.timezone;
      const date = requested ?? dayRange(this.now(), timezone, 1).to;
      const self = target.id === actor.memberId;
      const digest = (await client.query<{ status: 'draft' | 'confirmed'; summary: string; todo: Todo; source: 'llm' | 'rules'; generated_at: Date; confirmed_at: Date | null; todo_edited: boolean }>(
        "SELECT status, summary, todo, source, generated_at, confirmed_at, todo_edited FROM boss.daily_digests WHERE member_id = $1 AND local_date = $2", [target.id, date])).rows[0];
      const rows = (await client.query<TaskRow>(`${taskSelect('$3')} WHERE t.member_id = $1 AND t.local_date = $2 ORDER BY coalesce(a.reviewed_score, a.score, -1) DESC, t.tokens DESC`, [target.id, date, actor.memberId])).rows;
      const visible = rows.filter(row => self || !row.private);
      // 历史摘要与自由编辑的待办无法按任务拆分；他人视图由当前公开任务重建。
      const hiddenPrivate = rows.length - visible.length;
      const shared = hiddenPrivate ? {
        summary: visible.length ? `公开任务 ${visible.length} 项，已完成 ${visible.filter(row => row.status === 'done').length} 项。` : '暂无公开任务。',
        todo: {
          done: visible.filter(row => row.status === 'done').slice(0, 5).map(row => ({ text: row.title, tag: row.project })),
          doing: visible.filter(row => row.status === 'doing').slice(0, 5).map(row => ({ text: row.title, tag: row.project })),
          next: [],
        },
      } : null;
      const usage = await this.dayUsage(client, target.id, date, timezone);
      const dates = dayRange(this.now(), timezone, 7).dates;
      const digestDates = (await client.query<{ day: string }>(
        "SELECT to_char(local_date, 'YYYY-MM-DD') AS day FROM boss.daily_digests WHERE member_id = $1 AND local_date BETWEEN $2::date AND $3::date ORDER BY local_date",
        [target.id, dates[0], dates.at(-1)])).rows.map(row => row.day);
      const department = target.departmentId
        ? (await client.query<{ name: string }>('SELECT name FROM boss.departments WHERE id = $1', [target.departmentId])).rows[0]?.name ?? null : null;
      const asOf = (await client.query<{ at: Date | null }>('SELECT max(received_at) AS at FROM boss.usage_records WHERE member_id = $1', [target.id])).rows[0]!.at;
      return {
        member: { id: target.id, name: target.name, department },
        date,
        dates,
        digestDates,
        push: await (this.schedule ? this.schedule(client, target.id) : readPushSchedule(client)),
        asOf: asOf?.toISOString() ?? null,
        digest: digest ? {
          status: digest.status, summary: shared?.summary ?? digest.summary, todo: shared?.todo ?? digest.todo, source: digest.source, generatedAt: digest.generated_at.toISOString(),
          confirmedAt: digest.confirmed_at?.toISOString() ?? null, edited: digest.todo_edited,
        } : null,
        tasks: visible.map(taskView),
        hiddenPrivate,
        usage,
        canEdit: self,
        canReview: canSeeMember(actor, 'boss.assessment.review', target),
      };
    }, { isolationLevel: 'repeatable read', readOnly: true });
  }

  /** 立即生成或刷新：本人，或能看到该成员的负责人、老板。 */
  async generate(actor: Actor, target: { memberId?: string | undefined; date: string }): Promise<DigestView> {
    if (!validDate(target.date)) throw fail('VALIDATION', [{ path: 'date', message: 'INVALID_DATE' }]);
    const member = await withOrgTransaction(this.pool, actor, ({ client }) => resolveTarget(client, actor, target.memberId));
    await this.pipeline.run(actor.orgId, member.id, target.date);
    return this.view(actor, { memberId: member.id, date: target.date });
  }

  async updateTodo(actor: Actor, target: { memberId?: string | undefined; date: string }, input: unknown): Promise<void> {
    const todo = parse(todoSchema, input);
    await this.ownDigest(actor, target, async (client, id) => {
      await updateOwnDigestTodo(client, actor, id, todo);
    });
  }

  async confirm(actor: Actor, target: { memberId?: string | undefined; date: string }): Promise<void> {
    await this.ownDigest(actor, target, async (client, id) => {
      await confirmOwnDigest(client, actor, id, this.now());
    });
  }

  async editTask(actor: Actor, taskId: string, input: unknown): Promise<void> {
    const edit = parse(taskEditSchema, input);
    await this.withTask(actor, taskId, async (client, task) => {
      if (task.member_id !== actor.memberId) throw fail('FORBIDDEN');
      const labels = edit.title !== undefined || edit.type !== undefined || edit.status !== undefined;
      await client.query(
        `UPDATE boss.tasks SET title = coalesce($2, title), type = coalesce($3, type), status = coalesce($4, status), private = coalesce($5, private),
           origin = CASE WHEN $6 THEN 'edited' ELSE origin END, updated_at = now() WHERE id = $1`,
        [taskId, edit.title ?? null, edit.type ?? null, edit.status ?? null, edit.private ?? null, labels]);
      await audit(client, actor, 'task.updated', 'task', taskId, { fields: Object.keys(edit) });
    });
  }

  async review(actor: Actor, taskId: string, input: unknown): Promise<void> {
    const review = parse(reviewSchema, input);
    await this.withTask(actor, taskId, async (client, task) => {
      if (!canSeeMember(actor, 'boss.assessment.review', { id: task.member_id, departmentId: task.department_id })) throw fail('FORBIDDEN');
      const previous = (await client.query<{ score: number; model_version: string; grade_bands: GradeBands }>(
        'SELECT coalesce(reviewed_score, score) AS score, model_version, grade_bands FROM boss.value_assessments WHERE task_id = $1 FOR UPDATE', [taskId])).rows[0];
      if (!previous) throw fail('VALIDATION', [{ path: 'task', message: 'NOT_ASSESSED' }]);
      await client.query('UPDATE boss.value_assessments SET reviewed_by = $2, reviewed_score = $3, reviewed_reason = $4, reviewed_at = $5 WHERE task_id = $1',
        [taskId, actor.memberId, review.score, review.reason, this.now()]);
      const revision = (await client.query<{ revision: number }>(
        `INSERT INTO boss.assessment_reviews (org_id, task_id, revision, reviewer_id, from_score, to_score, reason, model_version, grade_bands, created_at)
         SELECT $1, $2, coalesce(max(revision), 0) + 1, $3, $4, $5, $6, $7, $8, $9 FROM boss.assessment_reviews WHERE task_id = $2 RETURNING revision`,
        [actor.orgId, taskId, actor.memberId, previous.score, review.score, review.reason, previous.model_version, JSON.stringify(previous.grade_bands), this.now()])).rows[0]!.revision;
      await audit(client, actor, 'task.reviewed', 'task', taskId, { score: review.score, fromScore: previous.score, revision });
    });
  }

  async reviews(actor: Actor, taskId: string, input: unknown = {}): Promise<ReviewHistoryView> {
    if (!isUuid(taskId)) throw fail('NOT_FOUND');
    const query = parse(reviewHistoryQuerySchema, input);
    return withOrgTransaction(this.pool, actor, async ({ client }) => {
      const task = (await client.query<{ member_id: string; private: boolean }>('SELECT member_id, private FROM boss.tasks WHERE id = $1', [taskId])).rows[0];
      if (!task || (task.private && task.member_id !== actor.memberId)) throw fail('NOT_FOUND');
      await resolveTarget(client, actor, task.member_id);
      const rows = (await client.query<{ revision: number; reviewer_id: string | null; reviewer_name: string | null; from_score: number | null; to_score: number; reason: string | null; created_at: Date | null; model_version: string; grade_bands: GradeBands; legacy: boolean }>(
        `SELECT r.*, m.name AS reviewer_name FROM boss.assessment_reviews r LEFT JOIN boss.members m ON m.org_id = r.org_id AND m.id = r.reviewer_id
         WHERE r.task_id = $1 AND ($2::integer IS NULL OR r.revision < $2) ORDER BY r.revision DESC LIMIT $3`,
        [taskId, query.before ?? null, query.limit + 1])).rows;
      return { items: rows.slice(0, query.limit).map(row => ({
        revision: row.revision, reviewer: row.reviewer_id ? { id: row.reviewer_id, name: row.reviewer_name! } : null,
        fromScore: row.from_score, toScore: row.to_score, reason: row.reason, createdAt: row.created_at?.toISOString() ?? null,
        modelVersion: row.model_version, fromGrade: row.from_score === null ? null : gradeOf(row.from_score, row.grade_bands),
        toGrade: gradeOf(row.to_score, row.grade_bands), legacy: row.legacy,
      })), nextBefore: rows.length > query.limit ? rows[query.limit - 1]!.revision : null };
    }, { isolationLevel: 'repeatable read', readOnly: true });
  }

  /** 任务台账：默认可见范围内的全部成员；他人的私人任务不列出。 */
  async ledger(actor: Actor, query: { memberId?: string | undefined; days: 7 | 30; grade?: Grade | undefined; limit?: number | undefined; cursor?: string | undefined }) {
    const limit = query.limit ?? 50;
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw fail('VALIDATION');
    let cursor: [string, number, string, string] | null = null;
    if (query.cursor) {
      try {
        const value: unknown = JSON.parse(Buffer.from(query.cursor, 'base64url').toString());
        if (!Array.isArray(value) || value.length !== 4 || typeof value[0] !== 'string' || !validDate(value[0])
          || !Number.isInteger(value[1]) || value[1] < -1 || value[1] > 100 || typeof value[2] !== 'string' || !/^\d{1,19}$/.test(value[2])
          || BigInt(value[2]) > 9223372036854775807n || typeof value[3] !== 'string' || !isUuid(value[3])) throw new Error();
        cursor = value as [string, number, string, string];
      } catch { throw fail('VALIDATION', [{ path: 'cursor', message: 'INVALID_CURSOR' }]); }
    }
    return withOrgTransaction(this.pool, actor, async ({ client }) => {
      const timezone = (await client.query<{ timezone: string }>('SELECT timezone FROM boss.orgs WHERE id = $1', [actor.orgId])).rows[0]!.timezone;
      const { from, to } = dayRange(this.now(), timezone, query.days);
      const memberIds = query.memberId ? [(await resolveTarget(client, actor, query.memberId)).id] : await visibleMemberIds(client, actor);
      const scope = 't.member_id=ANY($1::uuid[]) AND t.local_date BETWEEN $2::date AND $3::date AND (NOT t.private OR t.member_id=$4)';
      const parameters = [memberIds, from, to, actor.memberId];
      const stats = (await client.query<{ grade: Grade | 'pending'; count: number; tokens: string }>(`SELECT ${TASK_GRADE_SQL} AS grade,count(*)::int AS count,sum(t.tokens)::text AS tokens
        FROM boss.tasks t LEFT JOIN boss.value_assessments a ON a.task_id=t.id WHERE ${scope} GROUP BY 1`, parameters)).rows;
      const rows = (await client.query<TaskRow>(
        `${taskSelect('$4')} WHERE ${scope} AND ($5::text IS NULL OR ${TASK_GRADE_SQL}=$5)
          AND ($6::date IS NULL OR (t.local_date,coalesce(a.reviewed_score,a.score,-1),t.tokens,t.id)<($6::date,$7::int,$8::bigint,$9::uuid))
          ORDER BY t.local_date DESC,coalesce(a.reviewed_score,a.score,-1) DESC,t.tokens DESC,t.id DESC LIMIT $10`,
        [...parameters,query.grade ?? null,cursor?.[0] ?? null,cursor?.[1] ?? null,cursor?.[2] ?? null,cursor?.[3] ?? null,limit+1])).rows;
      const byGrade = { A: 0, B: 0, C: 0, D: 0, pending: 0 };
      const tokensByGrade = { A: 0, B: 0, C: 0, D: 0, pending: 0 };
      for (const row of stats) {
        byGrade[row.grade] = row.count;
        tokensByGrade[row.grade] = Number(row.tokens);
      }
      const last = rows[limit - 1];
      return { range: { from, to }, byGrade, tokensByGrade, items: rows.slice(0,limit).map(taskView),
        nextCursor: rows.length>limit && last ? Buffer.from(JSON.stringify([last.date,last.score ?? -1,last.tokens,last.id])).toString('base64url') : null };
    }, { isolationLevel: 'repeatable read', readOnly: true });
  }

  private async dayUsage(client: PoolClient, memberId: string, date: string, timezone: string): Promise<DigestView['usage']> {
    const window = 'r.member_id = $1 AND r.bucket_start >= ($2::timestamp AT TIME ZONE $3) AND r.bucket_start < (($2::timestamp + interval \'1 day\') AT TIME ZONE $3)';
    const rows = (await client.query<{ tool: string; project: string; hour: number; input: string; output: string; cache_read: string; cache_write: string;cost:string;price_sample:boolean;configured:boolean }>(
      `SELECT r.tool, s.project, extract(hour FROM r.bucket_start AT TIME ZONE $3)::int AS hour,
              sum(r.input)::text AS input, sum(r.output)::text AS output, sum(r.cache_read)::text AS cache_read, sum(r.cache_write)::text AS cache_write,sum(r.cost_minor)::text AS cost,bool_or(r.price_sample) AS price_sample,bool_or(NOT r.price_sample) AS configured
         FROM boss.usage_records r JOIN boss.ai_sessions s ON s.org_id = r.org_id AND s.id = r.session_id
        WHERE ${window} GROUP BY 1, 2, 3`, [memberId, `${date}T00:00:00`, timezone])).rows;
    const sessions = (await client.query<{ total: number; sub: number }>(
      `SELECT count(DISTINCT s.id)::int AS total, count(DISTINCT s.id) FILTER (WHERE s.parent_external_id IS NOT NULL)::int AS sub
         FROM boss.usage_records r JOIN boss.ai_sessions s ON s.org_id = r.org_id AND s.id = r.session_id WHERE ${window}`, [memberId, `${date}T00:00:00`, timezone])).rows[0]!;
    const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, cost: 0, codex: 0, claudeCode: 0, api: 0, hours: Array.from({ length: 24 }, () => 0) };
    const projects = new Map<string, number>();
    for (const row of rows) {
      const counts = { input: Number(row.input), output: Number(row.output), cacheRead: Number(row.cache_read), cacheWrite: Number(row.cache_write) };
      const sum = counts.input + counts.output + counts.cacheRead + counts.cacheWrite;
      usage.cost = safeCostNumber(usage.cost+safeCostNumber(row.cost));
      usage.input += counts.input;
      usage.output += counts.output;
      usage.cacheRead += counts.cacheRead;
      usage.cacheWrite += counts.cacheWrite;
      usage.total += sum;
      if (row.tool === 'codex') usage.codex += sum;
      else if(row.tool==='api') usage.api += sum;
      else usage.claudeCode += sum;
      usage.hours[row.hour]! += sum;
      projects.set(row.project, (projects.get(row.project) ?? 0) + sum);
    }
    const sample = !rows.length||rows.some(row=>row.price_sample);
    const configured = rows.some(row=>row.configured);
    return {
      ...usage,
      price:{sample,...(sample&&configured?{mixed:true}:{})},
      sessions: sessions.total, subAgentSessions: sessions.sub, humanSessions: sessions.total - sessions.sub,
      projects: [...projects.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([project, total]) => ({ project, total })),
    };
  }

  private async ownDigest(actor: Actor, target: { memberId?: string | undefined; date: string }, work: (client: PoolClient, id: string) => Promise<void>) {
    if (!validDate(target.date)) throw fail('VALIDATION', [{ path: 'date', message: 'INVALID_DATE' }]);
    await withOrgTransaction(this.pool, actor, async ({ client }) => {
      const digest = await lockOwnDigest(client, actor, target);
      if (digest.status === 'confirmed') throw fail('DIGEST_CONFIRMED');
      await work(client, digest.id);
    });
  }

  private async withTask(actor: Actor, taskId: string, work: (client: PoolClient, task: { member_id: string; department_id: string | null }) => Promise<void>) {
    if (!isUuid(taskId)) throw fail('NOT_FOUND');
    await withOrgTransaction(this.pool, actor, async ({ client }) => {
      const task = (await client.query<{ member_id: string; department_id: string | null; private: boolean }>(
        'SELECT t.member_id, m.department_id, t.private FROM boss.tasks t JOIN boss.members m ON m.org_id = t.org_id AND m.id = t.member_id WHERE t.id = $1 FOR UPDATE OF t', [taskId])).rows[0];
      if (!task || (task.private && task.member_id !== actor.memberId)) throw fail('NOT_FOUND');
      await resolveTarget(client, actor, task.member_id);
      await work(client, task);
    });
  }
}

async function visibleMemberIds(client: PoolClient, actor: Actor): Promise<string[]> {
  const reach = reachFor(actor, 'boss.team.view');
  if (reach.kind === 'org') return (await client.query<{ id: string }>('SELECT id FROM boss.members')).rows.map(row => row.id);
  if (reach.kind === 'departments') {
    return (await client.query<{ id: string }>('SELECT id FROM boss.members WHERE id = $1 OR department_id = ANY($2::uuid[])', [actor.memberId, reach.ids])).rows.map(row => row.id);
  }
  return [actor.memberId];
}
