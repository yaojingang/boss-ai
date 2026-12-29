import { lockOwnDigest, updateOwnDigestTodo, confirmOwnDigest } from './digest-actions.js';
import type { TaskEvidence } from '../../contracts/src/evidence.js';
import type { OutputLink } from '../../contracts/src/skills.js';
import type { PoolClient } from 'pg';
import { readPushSchedule, type PushSchedule, type PushSchedulePort } from '../../push/src/rules.js';
import type { z } from 'zod';
import { canSeeMember, reachFor, type Actor } from '../../authz/src/index.js';
import { emptyUsageToolCounts } from '../../contracts/src/collector.js';
import { safeCostNumber, type CostBasis } from '../../contracts/src/pricing.js';
import {
  businessDateSchema, businessMonthSchema, gradeOf, reviewSchema, sumPoints10, taskEditSchema, todoSchema, toPoints10,
  type Dimensions, type GradeBands, type Grade, type TaskStatus, type TaskType, type Todo,
} from '../../contracts/src/tasks.js';
import { withOrgTransaction, type ConnectionPool } from '../../database/src/transactions.js';
import { fail } from '../../iam/src/errors.js';
import { dayRange, isUuid, monthRange, monthRangeOfDate, resolveTarget } from '../../ingest/src/scope.js';
import type { DigestPipeline } from './pipeline.js';
import { reviewHistoryQuerySchema, type ReviewHistoryView } from '../../contracts/src/reassessment.js';
import { TASK_GRADE_SQL } from './task-query.js';
import { taskStatistics } from './task-statistics.js';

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
  readonly startedAt: string;
  readonly endedAt: string;
  /** 复核分优先（底层 0–100 精确十分位整数）；未评估为 null（页面显示“待评估”）。 */
  readonly score: number | null;
  /** 10 分制单任务分值（score / 10，满分 10.0）。 */
  readonly score10: number | null;
  readonly grade: Grade | null;
  readonly dimensions: Dimensions | null;
  readonly modelVersion?: string | null;
  readonly reason: string | null;
  readonly reviewed: boolean;
  readonly private: boolean;
  readonly edited: boolean;
  readonly evidence: TaskEvidence;
  readonly outputs: readonly OutputLink[];
}

export interface TaskSessionDetail {
  readonly id: string;
  readonly tool: string;
  readonly externalId: string;
  readonly parentExternalId: string | null;
  readonly project: string;
  readonly turns: number;
  readonly startedAt: string;
  readonly endedAt: string;
  readonly tokens: number;
  readonly cost: number;
  readonly taskSummary: string | null;
  readonly promptSummary: string | null;
  readonly taskStatus: TaskStatus | null;
  readonly nextSteps: readonly string[];
}

export interface TaskSessionsView {
  readonly taskId: string;
  readonly promptVisible: boolean;
  readonly items: readonly TaskSessionDetail[];
}

export interface MonthWorkSummary {
  readonly month: string;
  readonly from: string;
  readonly to: string;
  readonly effectiveDays: number;
  readonly activeDays: number;
  readonly count: number;
  readonly doneCount: number;
  readonly doingCount: number;
  readonly doneScored: number;
  readonly doneScoreSum: number;
  readonly doneScoreSum10: number;
  readonly avgScore10: number | null;
  readonly doneA: number;
  readonly privateCount: number;
  readonly excludedAdminCount: number;
  readonly byProject: readonly {
    readonly project: string;
    readonly count: number;
    readonly doneCount: number;
    readonly doneScoreSum: number;
    readonly doneScoreSum10: number;
    readonly tokens: number;
  }[];
  readonly byType: readonly {
    readonly type: string | null;
    readonly count: number;
    readonly doneCount: number;
    readonly doneScoreSum: number;
    readonly doneScoreSum10: number;
    readonly tokens: number;
  }[];
}

export interface LedgerMemberTotal {
  readonly memberId: string;
  readonly name: string;
  readonly kind: 'human' | 'agent';
  readonly department: string | null;
  readonly count: number;
  readonly doneCount: number;
  readonly doingCount: number;
  readonly doneScored: number;
  readonly doneScoreSum: number;
  readonly doneScoreSum10: number;
  readonly avgScore10: number | null;
  readonly doneA: number;
  readonly tokens: number;
  readonly cost: number;
  readonly topProjects: readonly { readonly project: string; readonly doneCount: number; readonly doneScoreSum10: number }[];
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
  readonly monthSummary: MonthWorkSummary;
  readonly usage: {
    price: CostBasis;
    input: number; output: number; cacheRead: number; cacheWrite: number; total: number; cost: number;
    codex: number; claudeCode: number; api: number; tools: Record<string, number>;
    sessions: number; humanSessions: number; subAgentSessions: number;
    projects: { project: string; total: number }[]; hours: number[];
  };
  readonly canEdit: boolean;
  readonly canReview: boolean;
}

const validDate = (value: string) => businessDateSchema.safeParse(value).success;

const taskSelect = (viewer: '$3' | '$4') => `
  SELECT t.id, to_char(t.local_date, 'YYYY-MM-DD') AS date, t.member_id, m.name AS member_name, t.title, t.project, t.type, t.status,
         t.tokens::text, t.cost_minor::text, t.sessions, t.started_at, t.ended_at, t.private, t.origin,
         coalesce(a.reviewed_score, a.score) AS score, coalesce(a.reviewed_reason, a.reason) AS reason, a.reviewed_score IS NOT NULL AS reviewed, a.grade_bands, a.model_version, a.dimensions,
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
  tokens: string; cost_minor: string; sessions: number; started_at: Date; ended_at: Date; private: boolean; origin: string; score: number | null; reason: string | null; reviewed: boolean; grade_bands: GradeBands | null; model_version: string | null; dimensions: Dimensions | null; evidence: TaskEvidence; outputs: OutputLink[];
}

function parseDimensions(raw: unknown): Dimensions | null {
  if (!raw || typeof raw !== 'object') return null;
  const candidate = raw as Record<string, unknown>;
  const keys = ['business', 'completion', 'reuse', 'strategy', 'efficiency'] as const;
  for (const key of keys) {
    if (typeof candidate[key] !== 'number' || !Number.isFinite(candidate[key])) return null;
  }
  return {
    business: candidate.business as number,
    completion: candidate.completion as number,
    reuse: candidate.reuse as number,
    strategy: candidate.strategy as number,
    efficiency: candidate.efficiency as number,
  };
}

const taskView = (row: TaskRow): TaskView => ({
  id: row.id, date: row.date, member: { id: row.member_id, name: row.member_name }, title: row.title, project: row.project, type: row.type, status: row.status,
  tokens: Number(row.tokens), cost: safeCostNumber(row.cost_minor), sessions: row.sessions,
  startedAt: row.started_at.toISOString(), endedAt: row.ended_at.toISOString(),
  score: row.score, score10: row.score === null ? null : toPoints10(row.score),
  grade: row.score === null ? null : gradeOf(row.score, row.grade_bands ?? undefined),
  dimensions: parseDimensions(row.dimensions),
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
      const now = this.now();
      const target = await resolveTarget(client, actor, memberId);
      const timezone = (await client.query<{ timezone: string }>('SELECT timezone FROM boss.orgs WHERE id = $1', [actor.orgId])).rows[0]!.timezone;
      const date = requested ?? dayRange(now, timezone, 1).to;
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
      const dates = dayRange(now, timezone, 7).dates;
      const digestDates = (await client.query<{ day: string }>(
        "SELECT to_char(local_date, 'YYYY-MM-DD') AS day FROM boss.daily_digests WHERE member_id = $1 AND local_date BETWEEN $2::date AND $3::date ORDER BY local_date",
        [target.id, dates[0], dates.at(-1)])).rows.map(row => row.day);
      const department = target.departmentId
        ? (await client.query<{ name: string }>('SELECT name FROM boss.departments WHERE id = $1', [target.departmentId])).rows[0]?.name ?? null : null;
      const asOf = (await client.query<{ at: Date | null }>('SELECT max(received_at) AS at FROM boss.usage_records WHERE member_id = $1', [target.id])).rows[0]!.at;
      const today = dates.at(-1)!;
      const requestedMonth = date.slice(0, 7);
      const mRange = requestedMonth <= today.slice(0, 7)
        ? monthRangeOfDate(now, timezone, date)
        : (() => {
            const y = Number(requestedMonth.slice(0, 4)), m = Number(requestedMonth.slice(5, 7));
            const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
            return { month: requestedMonth, from: `${requestedMonth}-01`, to: `${requestedMonth}-${String(last).padStart(2, '0')}`, dates: [] as string[], isCurrentMonth: false, effectiveDays: last };
          })();
      const monthStats = await taskStatistics(client, [target.id], mRange.from, mRange.to, actor.memberId);
      const mt = monthStats.total;
      const monthSummary: MonthWorkSummary = {
        month: mRange.month,
        from: mRange.from,
        to: mRange.to,
        effectiveDays: mRange.effectiveDays,
        activeDays: monthStats.days.filter(day => day.doneCount > 0 || day.doingCount > 0).length,
        count: mt.count,
        doneCount: mt.doneCount,
        doingCount: mt.doingCount,
        doneScored: mt.doneScored,
        doneScoreSum: mt.doneScoreSum,
        doneScoreSum10: sumPoints10(mt.doneScoreSum),
        avgScore10: mt.doneScored > 0 ? toPoints10(mt.doneScoreSum / mt.doneScored) : null,
        doneA: mt.doneA,
        privateCount: mt.privateCount,
        excludedAdminCount: mt.excludedAdminCount,
        byProject: [...monthStats.projects]
          .sort((a, b) => b.doneScoreSum - a.doneScoreSum || b.doneCount - a.doneCount || b.tokens - a.tokens)
          .map(row => ({ project: row.project, count: row.count, doneCount: row.doneCount, doneScoreSum: row.doneScoreSum, doneScoreSum10: sumPoints10(row.doneScoreSum), tokens: row.tokens })),
        byType: [...monthStats.types]
          .sort((a, b) => b.doneScoreSum - a.doneScoreSum || b.doneCount - a.doneCount || b.tokens - a.tokens)
          .map(row => ({ type: row.type, count: row.count, doneCount: row.doneCount, doneScoreSum: row.doneScoreSum, doneScoreSum10: sumPoints10(row.doneScoreSum), tokens: row.tokens })),
      };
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
        monthSummary,
        usage,
        canEdit: self,
        canReview: canSeeMember(actor, 'boss.assessment.review', target),
      };
    }, { isolationLevel: 'repeatable read', readOnly: true });
  }

  /** 立即生成或刷新：本人，或能看到该成员的负责人、老板。支持 onlyPending 仅补评待评估任务。 */
  async generate(actor: Actor, target: { memberId?: string | undefined; date: string; onlyPending?: boolean | undefined }): Promise<DigestView> {
    if (!validDate(target.date)) throw fail('VALIDATION', [{ path: 'date', message: 'INVALID_DATE' }]);
    const member = await withOrgTransaction(this.pool, actor, ({ client }) => resolveTarget(client, actor, target.memberId));
    await this.pipeline.run(actor.orgId, member.id, target.date, { onlyPending: target.onlyPending });
    return this.view(actor, { memberId: member.id, date: target.date });
  }

  /** 批量重生成近 N 天内有活跃用量且尚未确认的日报草稿（已确认的日报严格跳过）。 */
  async regenerateRecent(actor: Actor, days = 7): Promise<{ processed: number; updated: number; skipped: number; failed: number }> {
    if (!Number.isInteger(days) || days < 1 || days > 14) {
      throw fail('VALIDATION', [{ path: 'days', message: 'INVALID_DAYS' }]);
    }
    const targets = await withOrgTransaction(this.pool, actor, async ({ client }) => {
      const timezone = (await client.query<{ timezone: string }>('SELECT timezone FROM boss.orgs WHERE id = $1', [actor.orgId])).rows[0]!.timezone;
      const { from, to } = dayRange(this.now(), timezone, days);
      const canManageModel = reachFor(actor, 'boss.model.manage').kind === 'org';
      const memberIds = canManageModel
        ? (await client.query<{ id: string }>("SELECT id FROM boss.members WHERE status = 'active'")).rows.map(row => row.id)
        : await visibleMemberIds(client, actor);
      if (!memberIds.length) return [];
      const { rows } = await client.query<{ member_id: string; date: string }>(
        `SELECT DISTINCT u.member_id, to_char(u.local_date, 'YYYY-MM-DD') AS date
           FROM boss.usage_daily u
           JOIN boss.members m ON m.org_id = u.org_id AND m.id = u.member_id AND m.status = 'active'
           LEFT JOIN boss.daily_digests d ON d.org_id = u.org_id AND d.member_id = u.member_id AND d.local_date = u.local_date
          WHERE u.member_id = ANY($1::uuid[])
            AND u.local_date BETWEEN $2::date AND $3::date
            AND (d.id IS NULL OR d.status <> 'confirmed')
          ORDER BY date DESC, u.member_id
          LIMIT 30`,
        [memberIds, from, to],
      );
      return rows;
    }, { isolationLevel: 'repeatable read', readOnly: true });

    let updated = 0;
    let skipped = 0;
    let failed = 0;
    for (const target of targets) {
      try {
        const result = await this.pipeline.run(actor.orgId, target.member_id, target.date);
        if (result.skipped) skipped += 1;
        else updated += 1;
      } catch {
        failed += 1;
      }
    }
    return { processed: targets.length, updated, skipped, failed };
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
    if (!isUuid(taskId)) throw fail('NOT_FOUND');
    const edit = parse(taskEditSchema, input);
    const labels = edit.title !== undefined || edit.type !== undefined || edit.status !== undefined;
    await withOrgTransaction(this.pool, actor, async ({ client }) => {
      // 若修改标题/类型/状态，按与 pipeline / confirm 相同的锁顺序先取当日日报咨询锁，防止并发确认绕过锁定。
      if (labels) {
        const meta = (await client.query<{ member_id: string; local_date: string }>(
          "SELECT member_id, to_char(local_date, 'YYYY-MM-DD') AS local_date FROM boss.tasks WHERE id = $1", [taskId])).rows[0];
        if (!meta) throw fail('NOT_FOUND');
        await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`digest:${meta.member_id}:${meta.local_date}`]);
      }
      const task = (await client.query<{ member_id: string; department_id: string | null; private: boolean; local_date: string }>(
        `SELECT t.member_id, m.department_id, t.private, to_char(t.local_date, 'YYYY-MM-DD') AS local_date
           FROM boss.tasks t JOIN boss.members m ON m.org_id = t.org_id AND m.id = t.member_id WHERE t.id = $1 FOR UPDATE OF t`, [taskId])).rows[0];
      if (!task || (task.private && task.member_id !== actor.memberId)) throw fail('NOT_FOUND');
      await resolveTarget(client, actor, task.member_id);
      if (task.member_id !== actor.memberId) throw fail('FORBIDDEN');
      if (labels) {
        const digestRow = (await client.query<{ status: string }>(
          'SELECT status FROM boss.daily_digests WHERE member_id = $1 AND local_date = $2 FOR SHARE',
          [task.member_id, task.local_date])).rows[0];
        if (digestRow?.status === 'confirmed') throw fail('DIGEST_CONFIRMED');
      }
      await client.query(
        `UPDATE boss.tasks SET title = coalesce($2, title), type = coalesce($3, type), status = coalesce($4, status), private = coalesce($5, private),
           origin = CASE WHEN $6 THEN 'edited' ELSE origin END, updated_at = now() WHERE id = $1`,
        [taskId, edit.title ?? null, edit.type ?? null, edit.status ?? null, edit.private ?? null, labels]);
      await audit(client, actor, 'task.updated', 'task', taskId, { fields: Object.keys(edit) });
    });
  }

  /** 查看任务关联的 AI 对话会话明细：严格执行组织、可见范围、跨天私人会话隔离及三档指令摘要权限（老板查看留审计）。 */
  async taskSessions(actor: Actor, taskId: string): Promise<TaskSessionsView> {
    if (!isUuid(taskId)) throw fail('NOT_FOUND');
    return withOrgTransaction(this.pool, actor, async ({ client }) => {
      const task = (await client.query<{ member_id: string; private: boolean; date: string }>(
        "SELECT member_id, private, to_char(local_date, 'YYYY-MM-DD') AS date FROM boss.tasks WHERE id = $1", [taskId])).rows[0];
      if (!task || (task.private && task.member_id !== actor.memberId)) throw fail('NOT_FOUND');
      const target = await resolveTarget(client, actor, task.member_id);
      const timezone = (await client.query<{ timezone: string }>('SELECT timezone FROM boss.orgs WHERE id = $1', [actor.orgId])).rows[0]!.timezone;
      const self = task.member_id === actor.memberId;
      const rows = (await client.query<{
        id: string; tool: string; external_id: string; parent_external_id: string | null; project: string;
        turns: number; started_at: Date; ended_at: Date; prompt_summary: string | null;
        task_summary: string | null; task_status: TaskStatus | null; next_steps: string[] | null;
        tokens: string; cost: string;
      }>(
        `SELECT s.id, s.tool, s.external_id, s.parent_external_id, s.project, s.turns, s.started_at, s.ended_at,
                s.prompt_summary, s.task_summary, s.task_status, s.next_steps,
                coalesce(u.tokens, 0)::text AS tokens, coalesce(u.cost, 0)::text AS cost
           FROM boss.task_sessions ts
           JOIN boss.ai_sessions s ON s.org_id = ts.org_id AND s.id = ts.session_id
           LEFT JOIN LATERAL (
             SELECT sum(r.input + r.output + r.cache_read + r.cache_write) AS tokens, sum(r.cost_minor) AS cost
               FROM boss.usage_records r
              WHERE r.org_id = s.org_id AND r.session_id = s.id
                AND r.bucket_start >= ($2::date::timestamp AT TIME ZONE $3)
                AND r.bucket_start < (($2::date + 1)::timestamp AT TIME ZONE $3)
           ) u ON true
          WHERE ts.task_id = $1
            AND ($4::boolean OR NOT EXISTS (
              SELECT 1 FROM boss.task_sessions pts
              JOIN boss.tasks pt ON pt.org_id = pts.org_id AND pt.id = pts.task_id
              WHERE pts.org_id = s.org_id AND pts.session_id = s.id AND pt.private
            ))
          ORDER BY s.started_at ASC, s.id ASC`,
        [taskId, task.date, timezone, self])).rows;
      if (target.prompts === 'audited') {
        await audit(client, actor, 'task.sessions_viewed', 'task', taskId, { memberId: target.id, date: task.date, count: rows.length });
      }
      const hidden = target.prompts === 'hidden';
      return {
        taskId,
        promptVisible: !hidden,
        items: rows.map(row => ({
          id: row.id,
          tool: row.tool,
          externalId: row.external_id,
          parentExternalId: row.parent_external_id,
          project: row.project,
          turns: row.turns,
          startedAt: row.started_at.toISOString(),
          endedAt: row.ended_at.toISOString(),
          tokens: Number(row.tokens),
          cost: safeCostNumber(row.cost),
          taskSummary: hidden ? null : row.task_summary,
          promptSummary: hidden ? null : row.prompt_summary,
          taskStatus: row.task_status,
          nextSteps: hidden ? [] : (Array.isArray(row.next_steps) ? row.next_steps : []),
        })),
      };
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

  /** 任务台账：默认可见范围内的全部成员；支持滚动天数或自然月、多维筛选，以及按成员月度/区间总分汇总。他人的私人任务不列出。 */
  async ledger(actor: Actor, query: {
    memberId?: string | undefined;
    days?: 7 | 30 | undefined;
    month?: string | undefined;
    grade?: Grade | undefined;
    status?: TaskStatus | undefined;
    type?: TaskType | undefined;
    project?: string | undefined;
    memberKind?: 'human' | 'agent' | undefined;
    limit?: number | undefined;
    cursor?: string | undefined;
  }) {
    const limit = query.limit ?? 50;
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw fail('VALIDATION');
    if (query.month !== undefined && !businessMonthSchema.safeParse(query.month).success) {
      throw fail('VALIDATION', [{ path: 'month', message: 'INVALID_MONTH' }]);
    }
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
      const now = this.now();
      const timezone = (await client.query<{ timezone: string }>('SELECT timezone FROM boss.orgs WHERE id = $1', [actor.orgId])).rows[0]!.timezone;
      const range = query.month ? monthRange(now, timezone, query.month) : dayRange(now, timezone, query.days ?? 7);
      const { from, to } = range;
      const baseMemberIds = query.memberId ? [(await resolveTarget(client, actor, query.memberId)).id] : await visibleMemberIds(client, actor);
      const memberRows = (await client.query<{ id: string; name: string; kind: 'human' | 'agent'; department: string | null }>(
        `SELECT m.id, m.name, m.kind, d.name AS department
           FROM boss.members m LEFT JOIN boss.departments d ON d.org_id = m.org_id AND d.id = m.department_id
          WHERE m.id = ANY($1::uuid[]) AND ($2::text IS NULL OR m.kind = $2)
          ORDER BY m.created_at, m.id`,
        [baseMemberIds, query.memberKind ?? null])).rows;
      const memberIds = memberRows.map(row => row.id);
      const scope = `t.member_id=ANY($1::uuid[]) AND t.local_date BETWEEN $2::date AND $3::date AND (NOT t.private OR t.member_id=$4)
        AND ($5::text IS NULL OR t.status=$5) AND ($6::text IS NULL OR t.type=$6) AND ($7::text IS NULL OR t.project=$7)`;
      const filterParams = [memberIds, from, to, actor.memberId, query.status ?? null, query.type ?? null, query.project ?? null];
      const stats = (await client.query<{ grade: Grade | 'pending'; count: number; tokens: string }>(
        `SELECT ${TASK_GRADE_SQL} AS grade, count(*)::int AS count, sum(t.tokens)::text AS tokens
           FROM boss.tasks t LEFT JOIN boss.value_assessments a ON a.task_id = t.id WHERE ${scope} GROUP BY 1`,
        filterParams)).rows;
      const rows = (await client.query<TaskRow>(
        `${taskSelect('$4')} WHERE ${scope} AND ($8::text IS NULL OR ${TASK_GRADE_SQL}=$8)
          AND ($9::date IS NULL OR (t.local_date,coalesce(a.reviewed_score,a.score,-1),t.tokens,t.id)<($9::date,$10::int,$11::bigint,$12::uuid))
          ORDER BY t.local_date DESC,coalesce(a.reviewed_score,a.score,-1) DESC,t.tokens DESC,t.id DESC LIMIT $13`,
        [...filterParams, query.grade ?? null, cursor?.[0] ?? null, cursor?.[1] ?? null, cursor?.[2] ?? null, cursor?.[3] ?? null, limit + 1])).rows;
      const byGrade = { A: 0, B: 0, C: 0, D: 0, pending: 0 };
      const tokensByGrade = { A: 0, B: 0, C: 0, D: 0, pending: 0 };
      for (const row of stats) {
        byGrade[row.grade] = row.count;
        tokensByGrade[row.grade] = Number(row.tokens);
      }
      const hasSubFilters = Boolean(query.status || query.type || query.project);
      const fullStats = memberIds.length
        ? await taskStatistics(client, memberIds, from, to, actor.memberId, {
          status: query.status,
          type: query.type,
          project: query.project,
        })
        : null;
      const projectOptions = hasSubFilters && memberIds.length
        ? (await client.query<{ project: string; count: number; done_count: number; done_score_sum: string }>(
          `SELECT t.project,
                  count(*)::int AS count,
                  count(*) FILTER (WHERE NOT t.private AND coalesce(t.type, '') <> '个人与行政' AND t.status = 'done')::int AS done_count,
                  coalesce(sum(coalesce(a.reviewed_score, a.score)) FILTER (WHERE NOT t.private AND coalesce(t.type, '') <> '个人与行政' AND t.status = 'done'), 0)::text AS done_score_sum
             FROM boss.tasks t LEFT JOIN boss.value_assessments a ON a.task_id = t.id
            WHERE t.member_id = ANY($1::uuid[]) AND t.local_date BETWEEN $2::date AND $3::date AND (NOT t.private OR t.member_id = $4)
            GROUP BY t.project`,
          [memberIds, from, to, actor.memberId])).rows
          .map(row => ({ project: row.project, count: row.count, doneCount: row.done_count, doneScoreSum: Number(row.done_score_sum) }))
        : (fullStats?.projects ?? []).map(row => ({ project: row.project, count: row.count, doneCount: row.doneCount, doneScoreSum: row.doneScoreSum }));
      const tot = fullStats?.total;
      const memberStatsById = new Map((fullStats?.members ?? []).map(row => [row.memberId, row]));
      const memberProjectsById = new Map<string, { project: string; doneCount: number; doneScoreSum10: number }[]>();
      for (const row of fullStats?.memberProjects ?? []) {
        if (row.doneCount <= 0 && row.doneScoreSum <= 0) continue;
        const list = memberProjectsById.get(row.memberId) ?? [];
        list.push({ project: row.project, doneCount: row.doneCount, doneScoreSum10: sumPoints10(row.doneScoreSum) });
        memberProjectsById.set(row.memberId, list);
      }
      const memberTotals: LedgerMemberTotal[] = memberRows
        .map(member => {
          const st = memberStatsById.get(member.id);
          const projects = (memberProjectsById.get(member.id) ?? [])
            .sort((a, b) => b.doneScoreSum10 - a.doneScoreSum10 || b.doneCount - a.doneCount)
            .slice(0, 4);
          return {
            memberId: member.id,
            name: member.name,
            kind: member.kind,
            department: member.department,
            count: st?.count ?? 0,
            doneCount: st?.doneCount ?? 0,
            doingCount: st?.doingCount ?? 0,
            doneScored: st?.doneScored ?? 0,
            doneScoreSum: st?.doneScoreSum ?? 0,
            doneScoreSum10: sumPoints10(st?.doneScoreSum ?? 0),
            avgScore10: st && st.doneScored > 0 ? toPoints10(st.doneScoreSum / st.doneScored) : null,
            doneA: st?.doneA ?? 0,
            tokens: st?.tokens ?? 0,
            cost: st?.cost ?? 0,
            topProjects: projects,
          };
        })
        .sort((a, b) => b.doneScoreSum - a.doneScoreSum || b.doneCount - a.doneCount || b.tokens - a.tokens || a.name.localeCompare(b.name));
      const projects = [...projectOptions]
        .filter(row => row.project.trim().length > 0)
        .sort((a, b) => b.doneScoreSum - a.doneScoreSum || b.count - a.count)
        .map(row => ({ project: row.project, count: row.count, doneCount: row.doneCount, doneScoreSum10: sumPoints10(row.doneScoreSum) }));
      const last = rows[limit - 1];
      return {
        range: { from, to, ...(query.month ? { month: query.month } : {}) },
        byGrade,
        tokensByGrade,
        summary: {
          count: tot?.count ?? 0,
          doneCount: tot?.doneCount ?? 0,
          doingCount: tot?.doingCount ?? 0,
          doneScored: tot?.doneScored ?? 0,
          doneScoreSum: tot?.doneScoreSum ?? 0,
          doneScoreSum10: sumPoints10(tot?.doneScoreSum ?? 0),
          avgScore10: tot && tot.doneScored > 0 ? toPoints10(tot.doneScoreSum / tot.doneScored) : null,
          doneA: tot?.doneA ?? 0,
          privateCount: tot?.privateCount ?? 0,
          excludedAdminCount: tot?.excludedAdminCount ?? 0,
        },
        memberTotals,
        projects,
        items: rows.slice(0, limit).map(taskView),
        nextCursor: rows.length > limit && last ? Buffer.from(JSON.stringify([last.date, last.score ?? -1, last.tokens, last.id])).toString('base64url') : null,
      };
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
    const usage = {
      input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, cost: 0,
      codex: 0, claudeCode: 0, api: 0, tools: emptyUsageToolCounts(),
      hours: Array.from({ length: 24 }, () => 0),
    };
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
      usage.tools[row.tool] = (usage.tools[row.tool] ?? 0) + sum;
      if (row.tool === 'codex') usage.codex += sum;
      else if (row.tool === 'claude_code') usage.claudeCode += sum;
      else if (row.tool === 'api') usage.api += sum;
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

  private async withTask(actor: Actor, taskId: string, work: (client: PoolClient, task: { member_id: string; department_id: string | null; local_date: string }) => Promise<void>) {
    if (!isUuid(taskId)) throw fail('NOT_FOUND');
    await withOrgTransaction(this.pool, actor, async ({ client }) => {
      const task = (await client.query<{ member_id: string; department_id: string | null; private: boolean; local_date: string }>(
        "SELECT t.member_id, m.department_id, t.private, to_char(t.local_date, 'YYYY-MM-DD') AS local_date FROM boss.tasks t JOIN boss.members m ON m.org_id = t.org_id AND m.id = t.member_id WHERE t.id = $1 FOR UPDATE OF t", [taskId])).rows[0];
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
