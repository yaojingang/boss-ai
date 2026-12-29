import { assertTaskCostRange } from './costs.js';
import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import { redactSummary } from '../../contracts/src/collector.js';
import { safeCostNumber } from '../../contracts/src/pricing.js';
import { lockPrices, priceVersion } from '../../pricing/src/context.js';
import { efficiencyScore, gradeOf, totalScore, type DigestOutput, type Todo, type ModelQuota } from '../../contracts/src/tasks.js';
import type { ReassessmentResult, ReassessmentTarget } from '../../contracts/src/reassessment.js';
import type { ValueModel } from '../../contracts/src/value-models.js';
import type { OutputLink } from '../../contracts/src/skills.js';
import { withOrgTransaction, type ConnectionPool } from '../../database/src/transactions.js';
import { attachTaskEvidence, candidateEvidence, candidateEvents } from './evidence.js';
import type { ResolvedOrgLlm } from './llm-settings.js';
import type { CandidateInput, DigestModel } from './model.js';
import { OpenAiDigestModel } from './openai.js';
import { readActiveValueModel } from './value-models.js';

export const PIPELINE_VERSION = 'digest-pipeline-6';
const MERGE_GAP_MS = 30 * 60_000;
const DOING_WITHIN_MS = 2 * 3600_000;
export const MAX_CANDIDATES = 200;
export const BATCH_SIZE = 40;

interface SessionRow {
  id: string;
  tool: string;
  external_id: string;
  parent_external_id: string | null;
  project: string;
  prompt_summary: string | null;
  task_summary: string | null;
  task_status: 'done' | 'doing' | null;
  next_steps: string[] | null;
  turns: number;
  first_at: Date;
  last_at: Date;
  input: string;
  output: string;
  cache_read: string;
  cache_write: string;
  cost: string;
}

interface Group {
  key: string;
  project: string;
  prompts: string[];
  summaries: string[];
  statuses: ('done' | 'doing')[];
  nextSteps: string[];
  sessionIds: string[];
  subAgents: number;
  turns: number;
  tokens: number;
  /** 独立运行的 bigint 原值用于入库，模型与展示使用数值近似。 */
  persistedTokens?: string;
  outputs?: OutputLink[];
  cost: number;
  startedAt: Date;
  endedAt: Date;
}

export interface PipelineOptions {
  readonly now?: () => Date;
  /** 每个组织每天最多调用模型的次数，超出后按规则生成。 */
  readonly dailyCallLimit?: number;
  /** 组织级动态模型配置解析器（优先于构造时静态模型与默认额度）。 */
  readonly llmResolver?: (orgId: string) => Promise<ResolvedOrgLlm>;
}

export interface PipelineRunOptions {
  /** 仅评估当前尚未在生效版本下完成评估（或缺失类型）的候选任务，跳过已评估未变更任务。 */
  readonly onlyPending?: boolean | undefined;
}

export interface PipelineResult {
  readonly tasks: number;
  readonly source: 'llm' | 'rules';
  readonly skipped?: 'confirmed' | 'superseded' | 'stale';
}

const dayBounds = (date: string, timezone: string) => [`${date}T00:00:00`, timezone] as const;

/** 规则标题：去掉粘贴的链接（Markdown 链接保留非网址文字），剩余内容截断到 30 字；没有内容时按项目命名。 */
export function ruleTitle(prompt: string | null, project: string): string {
  const text = (prompt ?? '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, (_, label: string) => (/^https?:\/\//.test(label.trim()) ? '' : label))
    .replace(/https?:\/\/\S+/g, '')
    // 被 90 字截断的链接会留下孤立的括号；Markdown 强调符号与行首标记一并去掉
    .replace(/\[\s*\]|\[(?=\s|$)|\]\(?/g, '')
    .replace(/\*\*|__|`/g, '')
    .replace(/^[\s|#>*\-–—:：,，.。、]+/, '')
    .replace(/\s+/g, ' ')
    .trim();
  return text ? [...text].slice(0, 30).join('') : `${project} 会话`;
}

/** 规则标签：优先使用采集器按会话生成的一句话总结与状态；无总结时退回首条指令或项目名。 */
function ruleLabel(group: Group, date: string, today: string, now: Date) {
  const title = group.summaries.length
    ? [...group.summaries[0]!].slice(0, 60).join('')
    : group.prompts.length
      ? ruleTitle(group.prompts[0]!, group.project)
      : group.subAgents === group.sessionIds.length
        ? `${group.project} 子 Agent 任务`
        : `${group.project} 会话`;
  const recent = date === today && now.getTime() - group.endedAt.getTime() < DOING_WITHIN_MS;
  const status: 'done' | 'doing' = group.statuses.length
    ? (group.statuses.includes('doing') ? 'doing' : 'done')
    : (recent ? 'doing' : 'done');
  return { title, status };
}

export class DigestPipeline {
  private readonly now: () => Date;
  private readonly limit: number;
  private readonly llmResolver: ((orgId: string) => Promise<ResolvedOrgLlm>) | undefined;

  constructor(private readonly pool: ConnectionPool, private readonly model: DigestModel | null, options: PipelineOptions = {}) {
    this.now = options.now ?? (() => new Date());
    this.limit = options.dailyCallLimit ?? 300;
    this.llmResolver = options.llmResolver;
  }

  private async resolveModel(orgId: string): Promise<{ model: DigestModel | null; limit: number }> {
    if (!this.llmResolver) return { model: this.model, limit: this.limit };
    const resolved = await this.llmResolver(orgId);
    return {
      model: resolved.config ? new OpenAiDigestModel(resolved.config) : null,
      limit: resolved.dailyCallLimit,
    };
  }

  /** 生成或刷新某成员某业务日的任务、价值评估与日报草稿。已确认的日报不再改动。支持最多 200 条分批评估与增量补评。 */
  async run(orgId: string, memberId: string, date: string, options: PipelineRunOptions = {}): Promise<PipelineResult> {
    const context = await withOrgTransaction(this.pool, { orgId }, ({ client }) => this.load(client, orgId, memberId, date),
      { isolationLevel: 'repeatable read', readOnly: true });
    if (context.confirmed) {
      await withOrgTransaction(this.pool,{orgId},({client})=>client.query('UPDATE boss.evidence_refreshes SET processed_revision=revision WHERE member_id=$1 AND local_date=$2',[memberId,date]));
      return { tasks: 0, source: 'rules', skipped: 'confirmed' };
    }

    const allTargetIndices = context.groups
      .map((group, index) => ({ group, index }))
      .filter(({ group }) => {
        if (!options.onlyPending) return true;
        const existing = context.existingAssessed.get(group.key);
        if (!existing) return true;
        if (existing.reviewed) return false;
        return existing.type === null || existing.modelVersion !== context.valueModel.version;
      })
      .map(({ index }) => index);
    const targetIndices = allTargetIndices.slice(0, MAX_CANDIDATES);

    const chunks: number[][] = [];
    for (let offset = 0; offset < targetIndices.length; offset += BATCH_SIZE) {
      chunks.push(targetIndices.slice(offset, offset + BATCH_SIZE));
    }

    const mergedTasks: DigestOutput['tasks'] = [];
    const mergedNext: string[] = [];
    const batchSummaries: string[] = [];
    let succeededBatches = 0;
    let firstSingleOutput: DigestOutput | null = null;
    let modelUsed: DigestModel | null = null;

    for (const chunk of chunks) {
      const candidates = chunk.map((globalIndex, localIndex): CandidateInput => {
        const group = context.groups[globalIndex]!;
        return {
          index: localIndex, project: group.project, events: context.events.get(group.project) ?? [], prompts: group.prompts.slice(0, 3),
          ...(group.summaries.length ? { sessionSummaries: group.summaries.slice(0, 3) } : {}),
          ...(group.nextSteps.length ? { sessionNextSteps: group.nextSteps.slice(0, 3) } : {}),
          sessions: group.sessionIds.length, subAgentSessions: group.subAgents,
          turns: group.turns, tokens: group.tokens, startedAt: group.startedAt.toISOString(), endedAt: group.endedAt.toISOString(),
          evidence: [...(context.evidence.get(group.project) ?? []), ...(group.outputs ?? []).map(output => ({ title: output.title, kind: output.kind }))],
        };
      });
      const input = { date, member: context.memberName, candidates, valueModel: context.valueModel };
      const evaluation = await this.complete(orgId, input, 'digest');
      if (evaluation.output) {
        succeededBatches += 1;
        if (chunks.length === 1) firstSingleOutput = evaluation.output;
        if (evaluation.modelUsed) modelUsed = evaluation.modelUsed;
        if (evaluation.output.summary) batchSummaries.push(evaluation.output.summary);
        for (const step of evaluation.output.next) {
          if (step && !mergedNext.includes(step) && mergedNext.length < 5) mergedNext.push(step);
        }
        for (const task of evaluation.output.tasks) {
          const globalIndex = chunk[task.index];
          if (globalIndex !== undefined) mergedTasks.push({ ...task, index: globalIndex });
        }
      } else {
        // 停用、达日上限或上游异常时停止后续批次，但保留已成功批次的结果落库。
        break;
      }
    }

    const joinedSummary = batchSummaries.map(text => text.trim()).filter(Boolean).join('；');
    const summaryChars = [...joinedSummary];
    const mergedSummary = summaryChars.length > 150 ? `${summaryChars.slice(0, 149).join('')}…` : joinedSummary;
    const output: DigestOutput | null = succeededBatches === 0
      ? null
      : firstSingleOutput
        ? { ...firstSingleOutput, tasks: mergedTasks }
        : {
          summary: mergedSummary,
          next: mergedNext.slice(0, 5),
          tasks: mergedTasks,
        };
    const allBatchesSucceeded = chunks.length === 0 || succeededBatches === chunks.length;

    return withOrgTransaction(this.pool, { orgId }, async ({ client }) => {
      await lockPrices(client,orgId);
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`digest:${memberId}:${date}`]);
      const current = (await client.query<{ status: string; revision: string }>(
        'SELECT status, xmin::text AS revision FROM boss.daily_digests WHERE member_id = $1 AND local_date = $2 FOR UPDATE', [memberId, date])).rows[0];
      if (current?.status === 'confirmed') {
        await client.query('UPDATE boss.evidence_refreshes SET processed_revision=revision WHERE member_id=$1 AND local_date=$2',[memberId,date]);
        return { tasks: 0, source: 'rules', skipped: 'confirmed' } as const;
      }
      if (await priceVersion(client) !== context.priceRevision) return {tasks:0,source:output?'llm':'rules',skipped:'superseded'} as const;
      const currentEvidenceRevision = (await client.query<{revision:string}>('SELECT revision::text FROM boss.evidence_refreshes WHERE member_id=$1 AND local_date=$2',[memberId,date])).rows[0]?.revision ?? null;
      if (currentEvidenceRevision !== context.evidenceRevision) return { tasks: 0, source: 'rules', skipped: 'stale' } as const;
      // 同一快照的首个提交生效；慢请求保留调用记录，避免覆盖另一轮刷新或员工编辑。
      if ((current?.revision ?? null) !== context.revision || await this.assessmentRevision(client, memberId, date) !== context.assessmentRevision) return { tasks: 0, source: output ? 'llm' : 'rules', skipped: 'superseded' } as const;
      const labels = new Map((output?.tasks ?? []).filter(task => task.index < context.groups.length).map(task => [task.index, task]));
      const taskIds = await this.writeTasks(client, orgId, memberId, date, context, labels, modelUsed);
      const effectiveSource = await this.writeDigest(client, orgId, memberId, date, context, output, taskIds.length, Boolean(options.onlyPending));
      if (context.evidenceRevision && !options.onlyPending && ((output && allBatchesSucceeded) || context.groups.length === 0)) await client.query(
        'UPDATE boss.evidence_refreshes SET processed_revision=$3::bigint WHERE member_id=$1 AND local_date=$2 AND revision=$3::bigint',[memberId,date,context.evidenceRevision]);
      return { tasks: taskIds.length, source: effectiveSource } as const;
    });
  }

  get modelAvailable(): boolean { return this.model !== null; }

  /** 展示与预留额度共用计数口径，在途调用和已完成调用只计一次。 */
  async quota(client: PoolClient, orgId: string): Promise<ModelQuota> {
    const { model, limit } = await this.resolveModel(orgId);
    const { rows } = await client.query<{ calls: number }>(
      `SELECT (SELECT count(*)::int FROM boss.llm_calls c WHERE c.created_at >=
        (date_trunc('day', now() AT TIME ZONE o.timezone) AT TIME ZONE o.timezone)
        AND NOT EXISTS (SELECT 1 FROM boss.llm_call_reservations r WHERE r.id=c.id)) +
        (SELECT count(*)::int FROM boss.llm_call_reservations r WHERE r.created_at >=
        (date_trunc('day', now() AT TIME ZONE o.timezone) AT TIME ZONE o.timezone)) AS calls FROM boss.orgs o WHERE o.id=$1`, [orgId]);
    const used = rows[0]!.calls;
    return { enabled: model !== null, used, limit, remaining: Math.max(0, limit - used) };
  }

  /** 调用前预留组织额度，在途与未知结果均计入当日上限。 */
  private async complete(orgId: string, input: Parameters<DigestModel['complete']>[0], purpose: 'digest' | 'reassessment') {
    const { model } = await this.resolveModel(orgId);
    if (!model || !input.candidates.length) return { output: null, state: 'disabled', modelUsed: null as DigestModel | null } as const;
    const id = await withOrgTransaction(this.pool, { orgId }, async ({ client }) => {
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['llm-budget:' + orgId]);
      if (!(await this.quota(client, orgId)).remaining) return null;
      const result = await client.query<{ id: string }>(
        'INSERT INTO boss.llm_call_reservations (org_id) VALUES ($1) RETURNING id', [orgId]);
      return result.rows[0]!.id;
    });
    if (!id) return { output: null, state: 'limited', modelUsed: null as DigestModel | null } as const;
    const started = Date.now();
    let output: DigestOutput | null = null;
    let externalRequestId: string | null = null;
    let promptTokens: number | null = null; let completionTokens: number | null = null; let error: string | null = null;
    try {
      const result = await model.complete(input);
      externalRequestId = result.externalRequestId ?? null;
      if (purpose === 'reassessment' && (result.output.tasks.length !== input.candidates.length
        || new Set(result.output.tasks.map(task => task.index)).size !== input.candidates.length
        || result.output.tasks.some(task => task.index >= input.candidates.length))) throw new Error('LLM_INVALID_OUTPUT');
      output = result.output; promptTokens = result.promptTokens ?? null; completionTokens = result.completionTokens ?? null;
    } catch (problem) {
      const message = String((problem as Error).message);
      const requestId = (problem as { externalRequestId?: unknown }).externalRequestId;
      if (typeof requestId==='string' && /^[A-Za-z0-9_.:-]{1,200}$/.test(requestId)) externalRequestId=requestId;
      error = /^LLM_HTTP_\d{3}$|^LLM_INVALID_OUTPUT$/.test(message) ? message : 'LLM_REQUEST_FAILED';
    }
    await withOrgTransaction(this.pool, { orgId }, ({ client }) => client.query(
      `INSERT INTO boss.llm_calls (id,org_id,purpose,model,prompt_version,input_hash,status,latency_ms,prompt_tokens,completion_tokens,error,external_request_id,created_at)
       SELECT id,org_id,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,created_at FROM boss.llm_call_reservations WHERE id=$1`,
      [id,purpose,model.name,model.promptVersion,createHash('sha256').update(JSON.stringify(input)).digest('hex'),output ? 'succeeded' : 'failed',Date.now()-started,promptTokens,completionTokens,error,externalRequestId]));
    return { output, state: output ? 'succeeded' : 'failed', modelUsed: output ? model : null } as const;
  }

  /** 只更新现有公开任务的评估；评分与任务游标在同一事务提交。 */
  async reassess(orgId: string, target: ReassessmentTarget, model: ValueModel,
    checkpoint: (client: PoolClient, result: ReassessmentResult) => Promise<void>): Promise<ReassessmentResult> {
    const context = await withOrgTransaction(this.pool, { orgId }, async ({ client }) => {
      const digest = (await client.query<{ status: string }>('SELECT status FROM boss.daily_digests WHERE member_id = $1 AND local_date = $2', [target.memberId, target.date])).rows[0];
      const tasks = (await client.query<{ id: string; revision: string; title: string; project: string; type: DigestOutput['tasks'][number]['type'] | null; tokens: string; cost: string; sessions: number; started_at: Date; ended_at: Date; outputs:OutputLink[] }>(
        `SELECT t.id, t.xmin::text AS revision, t.title, t.project, t.type, t.tokens::text, t.cost_minor::text AS cost, t.sessions, t.started_at, t.ended_at,coalesce(reported.outputs,'[]'::jsonb) AS outputs
         FROM boss.tasks t LEFT JOIN boss.value_assessments a ON a.task_id = t.id LEFT JOIN boss.reported_tasks reported ON reported.org_id=t.org_id AND reported.task_id=t.id
         WHERE t.member_id = $1 AND t.local_date = $2 AND t.id = ANY($3::uuid[]) AND NOT t.private AND a.reviewed_score IS NULL ORDER BY t.id`,
        [target.memberId, target.date, target.taskIds])).rows;
      const member = (await client.query<{ name: string }>("SELECT name FROM boss.members WHERE id = $1 AND status = 'active'", [target.memberId])).rows[0];
      const org = (await client.query<{ timezone: string }>('SELECT timezone FROM boss.orgs WHERE id=$1', [orgId])).rows[0]!;
      const evidence = await candidateEvidence(client, target.memberId, target.date, org.timezone);
      const events = await candidateEvents(client, target.memberId, target.date, org.timezone);
      const evidenceRevision = (await client.query<{revision:string}>('SELECT revision::text FROM boss.evidence_refreshes WHERE member_id=$1 AND local_date=$2', [target.memberId,target.date])).rows[0]?.revision ?? null;
      return { confirmed: digest?.status === 'confirmed', tasks, member, evidence, events, evidenceRevision, priceRevision: await priceVersion(client) };
    }, { isolationLevel: 'repeatable read', readOnly: true });
    let result: ReassessmentResult = { state: 'skipped', updated: 0 };
    let output: DigestOutput | null = null;
    let modelUsed: DigestModel | null = null;
    if (!context.confirmed && context.member && context.tasks.length) {
      const candidates = context.tasks.map((task, index): CandidateInput => ({ index, project: task.project, events: context.events.get(task.project) ?? [], prompts: [redactSummary(task.title) ?? ''], sessions: task.sessions,
        subAgentSessions: 0, turns: 0, tokens: Number(task.tokens), startedAt: task.started_at.toISOString(), endedAt: task.ended_at.toISOString(), evidence: [...(context.evidence.get(task.project) ?? []),...task.outputs.map(output=>({title:output.title,kind:output.kind}))] }));
      const evaluation = await this.complete(orgId, { date: target.date, member: context.member.name, candidates, valueModel: model }, 'reassessment');
      output = evaluation.output;
      modelUsed = evaluation.modelUsed;
      result = { state: evaluation.state === 'limited' ? 'limited' : output ? 'updated' : 'failed', updated: 0 };
    }
    return withOrgTransaction(this.pool, { orgId }, async ({ client }) => {
      await lockPrices(client,orgId);
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['digest:' + target.memberId + ':' + target.date]);
      const digest = (await client.query<{ status: string }>('SELECT status FROM boss.daily_digests WHERE member_id = $1 AND local_date = $2 FOR UPDATE', [target.memberId, target.date])).rows[0];
      const evidenceRevision = (await client.query<{revision:string}>('SELECT revision::text FROM boss.evidence_refreshes WHERE member_id=$1 AND local_date=$2', [target.memberId,target.date])).rows[0]?.revision ?? null;
      if (digest?.status === 'confirmed' || (output && (evidenceRevision !== context.evidenceRevision || await priceVersion(client) !== context.priceRevision))) result = { state: 'skipped', updated: 0 };
      else if (output && result.state === 'updated') {
        const current = new Map((await client.query<{ id: string; revision: string; private: boolean; reviewed_score: number | null }>(
          `SELECT t.id, t.xmin::text AS revision, t.private, a.reviewed_score FROM boss.tasks t
           LEFT JOIN boss.value_assessments a ON a.task_id = t.id WHERE t.id = ANY($1::uuid[]) FOR UPDATE OF t`, [context.tasks.map(task => task.id)])).rows.map(task => [task.id, task]));
        for (const label of output.tasks) {
          const task = context.tasks[label.index]!; const latest = current.get(task.id);
          if (!latest || latest.private || latest.reviewed_score !== null || latest.revision !== task.revision) continue;
          if (!await this.assess(client, orgId, task.id, safeCostNumber(task.cost), { ...label, type: task.type ?? label.type }, model, modelUsed)) continue;
          result = { state: 'updated', updated: result.updated + 1 };
        }
      }
      if (result.state === 'updated' && result.updated === 0) result = { state: 'skipped', updated: 0 };
      await checkpoint(client, result);
      return result;
    });
  }

  private async assessmentRevision(client: PoolClient, memberId: string, date: string): Promise<string> {
    return (await client.query<{ revision: string }>(
      `SELECT coalesce(string_agg(a.task_id::text || ':' || a.xmin::text, ',' ORDER BY a.task_id), '') AS revision
       FROM boss.value_assessments a JOIN boss.tasks t ON t.org_id=a.org_id AND t.id=a.task_id WHERE t.member_id=$1 AND t.local_date=$2`, [memberId,date])).rows[0]!.revision;
  }

  private async load(client: PoolClient, orgId: string, memberId: string, date: string) {
    const org = (await client.query<{ timezone: string }>('SELECT timezone FROM boss.orgs WHERE id = $1', [orgId])).rows[0]!;
    const member = (await client.query<{ name: string }>('SELECT name FROM boss.members WHERE id = $1', [memberId])).rows[0];
    if (!member) throw new Error('MEMBER_NOT_FOUND');
    const today = new Intl.DateTimeFormat('sv-SE', { timeZone: org.timezone }).format(this.now());
    const [start, tz] = dayBounds(date, org.timezone);
    const sessions = (await client.query<SessionRow>(
      `SELECT s.id, s.tool, s.external_id, s.parent_external_id, s.project, s.prompt_summary, s.task_summary, s.task_status, s.next_steps, s.turns,
              min(r.bucket_start) AS first_at, max(r.bucket_start + CASE WHEN s.tool='api' THEN interval '0 minutes' ELSE interval '59 minutes' END) AS last_at,
              sum(r.input)::text AS input, sum(r.output)::text AS output, sum(r.cache_read)::text AS cache_read, sum(r.cache_write)::text AS cache_write, sum(r.cost_minor)::text AS cost
         FROM boss.ai_sessions s JOIN boss.usage_records r ON r.org_id = s.org_id AND r.session_id = s.id
        WHERE s.member_id = $1 AND r.bucket_start >= ($2::timestamp AT TIME ZONE $3) AND r.bucket_start < (($2::timestamp + interval '1 day') AT TIME ZONE $3)
        GROUP BY s.id ORDER BY min(r.bucket_start), s.id`, [memberId, start, tz])).rows;

    // 找到每个会话的根会话：父会话可能当天没有用量，向上最多追 5 层
    const known = new Map(sessions.map(session => [`${session.tool}:${session.external_id}`, {
      parent: session.parent_external_id, project: session.project, prompt: session.prompt_summary, summary: session.task_summary,
    }]));
    let missing = [...new Set(sessions.filter(s => s.parent_external_id && !known.has(`${s.tool}:${s.parent_external_id}`)).map(s => `${s.tool}:${s.parent_external_id}`))];
    for (let depth = 0; depth < 5 && missing.length; depth++) {
      const { rows } = await client.query<{ tool: string; external_id: string; parent_external_id: string | null; project: string; prompt_summary: string | null; task_summary: string | null }>(
        `SELECT tool, external_id, parent_external_id, project, prompt_summary, task_summary FROM boss.ai_sessions
          WHERE member_id = $1 AND (tool, external_id) IN (SELECT * FROM unnest($2::text[], $3::text[]))`,
        [memberId, missing.map(key => key.split(':')[0]), missing.map(key => key.slice(key.indexOf(':') + 1))]);
      for (const row of rows) known.set(`${row.tool}:${row.external_id}`, { parent: row.parent_external_id, project: row.project, prompt: row.prompt_summary, summary: row.task_summary });
      missing = [...new Set(rows.filter(row => row.parent_external_id && !known.has(`${row.tool}:${row.parent_external_id}`)).map(row => `${row.tool}:${row.parent_external_id}`))];
    }
    const rootOf = (tool: string, externalId: string) => {
      let current = externalId;
      for (let depth = 0; depth < 8; depth++) {
        const parent = known.get(`${tool}:${current}`)?.parent;
        if (!parent) break;
        current = parent;
      }
      return `${tool}:${current}`;
    };

    const ownership=(await client.query<{group_key:string;session_id:string}>(`SELECT t.group_key,s.session_id FROM boss.tasks t JOIN boss.task_sessions s ON s.org_id=t.org_id AND s.task_id=t.id
      WHERE t.member_id=$1 AND t.local_date=$2 AND t.origin IN ('reported','edited')`,[memberId,date])).rows;
    const claimedSessions=new Map(ownership.map(row=>[row.session_id,row.group_key]));
    const boundaries=new Set(ownership.map(row=>row.group_key));
    const roots=new Map<string,Set<string>>();
    for(const session of sessions){const owner=claimedSessions.get(session.id);if(owner){const root=rootOf(session.tool,session.external_id);const owners=roots.get(root)??new Set<string>();owners.add(owner);roots.set(root,owners);}}

    const byRoot = new Map<string, Group>();
    for (const session of sessions) {
      const root = rootOf(session.tool, session.external_id);
      const owners=roots.get(root);
      const key = claimedSessions.get(session.id)??(owners?.size===1?[...owners][0]!:root);
      const counts = { input: Number(session.input), output: Number(session.output), cacheRead: Number(session.cache_read), cacheWrite: Number(session.cache_write) };
      const group = byRoot.get(key) ?? {
        key, project: known.get(key)?.project ?? session.project, prompts: [], summaries: [], statuses: [], nextSteps: [], sessionIds: [], subAgents: 0, turns: 0, tokens: 0, cost: 0,
        startedAt: session.first_at, endedAt: session.last_at,
      };
      const rootPrompt = known.get(key)?.prompt;
      const rootSummary = known.get(key)?.summary;
      if (rootPrompt && !group.prompts.includes(rootPrompt)) group.prompts.unshift(rootPrompt);
      if (session.prompt_summary && !group.prompts.includes(session.prompt_summary)) group.prompts.push(session.prompt_summary);
      if (rootSummary && !group.summaries.includes(rootSummary)) group.summaries.unshift(rootSummary);
      if (session.task_summary && !group.summaries.includes(session.task_summary)) group.summaries.push(session.task_summary);
      if (session.task_status && !group.statuses.includes(session.task_status)) group.statuses.push(session.task_status);
      if (Array.isArray(session.next_steps)) {
        for (const step of session.next_steps) {
          if (typeof step === 'string' && step.trim() && !group.nextSteps.includes(step.trim())) group.nextSteps.push(step.trim());
        }
      }
      group.sessionIds.push(session.id);
      if (session.parent_external_id) group.subAgents += 1;
      group.turns += session.turns;
      group.tokens += counts.input + counts.output + counts.cacheRead + counts.cacheWrite;
      group.cost = safeCostNumber(group.cost+safeCostNumber(session.cost));
      if (session.first_at < group.startedAt) group.startedAt = session.first_at;
      if (session.last_at > group.endedAt) group.endedAt = session.last_at;
      byRoot.set(key, group);
    }

    // 同项目、30 分钟内的后续会话，没有新指令或指令相同的并入前一组
    const merged: Group[] = [];
    for (const group of [...byRoot.values()].sort((a, b) => a.startedAt.getTime() - b.startedAt.getTime())) {
      const target = [...merged].reverse().find(previous => !boundaries.has(previous.key)&&!boundaries.has(group.key)&&previous.project === group.project
        && group.startedAt.getTime() - previous.endedAt.getTime() <= MERGE_GAP_MS
        && (group.prompts.length === 0 || group.prompts[0] === previous.prompts[0]));
      if (!target) {
        merged.push(group);
        continue;
      }
      for (const prompt of group.prompts) if (!target.prompts.includes(prompt)) target.prompts.push(prompt);
      for (const summary of group.summaries) if (!target.summaries.includes(summary)) target.summaries.push(summary);
      for (const status of group.statuses) if (!target.statuses.includes(status)) target.statuses.push(status);
      for (const step of group.nextSteps) if (!target.nextSteps.includes(step)) target.nextSteps.push(step);
      target.sessionIds.push(...group.sessionIds);
      target.subAgents += group.subAgents;
      target.turns += group.turns;
      target.tokens += group.tokens;
      target.cost += group.cost;
      if (group.endedAt > target.endedAt) target.endedAt = group.endedAt;
    }
    // 主动汇报沿用关联会话的统计，标题和状态由汇报者保留；独立运行使用上报用量。
    const reported = (await client.query<{ group_key:string;title:string;project:string;summary:string;tokens:string;cost_minor:string;started_at:Date;ended_at:Date;session_ids:string[];next:string[];outputs:OutputLink[];private:boolean }>(
      `SELECT t.*,r.summary,r.next,r.outputs,coalesce((SELECT array_agg(s.session_id) FROM boss.task_sessions s WHERE s.org_id=t.org_id AND s.task_id=t.id),'{}') AS session_ids
       FROM boss.tasks t JOIN boss.reported_tasks r ON r.org_id=t.org_id AND r.task_id=t.id WHERE t.member_id=$1 AND t.local_date=$2 ORDER BY t.id`, [memberId,date])).rows;
    for (const report of reported) {
      const matching = merged.filter(group=>group.key===report.group_key || group.sessionIds.some(id=>report.session_ids.includes(id)));
      const sessionIds=[...new Set(matching.flatMap(group=>group.sessionIds).concat(report.session_ids))];
      for(const group of matching) merged.splice(merged.indexOf(group),1);
      merged.push({
        key: report.group_key, project: report.project,
        prompts: [...new Set([redactSummary(report.title) ?? '', report.summary])],
        summaries: [], statuses: [], nextSteps: [],
        sessionIds, subAgents: matching.reduce((sum, g) => sum + g.subAgents, 0), turns: matching.reduce((sum, g) => sum + g.turns, 0), outputs: report.outputs, ...(matching.length ? {} : { persistedTokens: report.tokens }),
        tokens: matching.length ? matching.reduce((sum, g) => sum + g.tokens, 0) : Number(report.tokens), cost: matching.length ? matching.reduce((sum, g) => sum + g.cost, 0) : Number(report.cost_minor),
        startedAt: matching.length ? new Date(Math.min(...matching.map(g => g.startedAt.getTime()))) : report.started_at, endedAt: matching.length ? new Date(Math.max(...matching.map(g => g.endedAt.getTime()))) : report.ended_at,
      });
    }
    merged.sort((a, b) => b.tokens - a.tokens);

    const digest = (await client.query<{ status: string; source: 'llm' | 'rules'; summary: string; todo: Todo; revision: string }>(
      'SELECT status, source, summary, todo, xmin::text AS revision FROM boss.daily_digests WHERE member_id = $1 AND local_date = $2', [memberId, date])).rows[0];
    const existingAssessed = new Map((await client.query<{ group_key: string; type: string | null; model_version: string | null; reviewed: boolean }>(
      `SELECT t.group_key, t.type, a.model_version, (a.reviewed_score IS NOT NULL) AS reviewed
         FROM boss.tasks t LEFT JOIN boss.value_assessments a ON a.task_id = t.id
        WHERE t.member_id = $1 AND t.local_date = $2`, [memberId, date])).rows.map(row => [row.group_key, { type: row.type, modelVersion: row.model_version, reviewed: row.reviewed }]));
    const active = await readActiveValueModel(client);
    const valueModel: ValueModel = { version: active.version, weights: active.weights, gradeBands: active.gradeBands, focusProjects: active.focusProjects };
    const request = (await client.query<{revision:string}>('SELECT revision::text FROM boss.evidence_refreshes WHERE member_id=$1 AND local_date=$2',[memberId,date])).rows[0];
    const evidence = await candidateEvidence(client, memberId, date, org.timezone);
    const events = await candidateEvents(client, memberId, date, org.timezone);
    return { groups: merged, existingAssessed, existingDigest: digest ? { source: digest.source, summary: digest.summary, todo: digest.todo } : null, reportedNext:reported.filter(task=>!task.private).flatMap(task=>task.next), memberName: member.name, today, timezone: org.timezone, evidence, events, evidenceRevision: request?.revision ?? null, confirmed: digest?.status === 'confirmed', revision: digest?.revision ?? null, assessmentRevision: await this.assessmentRevision(client, memberId, date), priceRevision: await priceVersion(client), valueModel };
  }

  private async writeTasks(
    client: PoolClient, orgId: string, memberId: string, date: string,
    context: Awaited<ReturnType<DigestPipeline['load']>>, labels: Map<number, DigestOutput['tasks'][number]>,
    modelUsed: DigestModel | null,
  ): Promise<string[]> {
    const existing = new Map((await client.query<{ id: string; group_key: string; origin: string; type: string | null }>(
      'SELECT id, group_key, origin, type FROM boss.tasks WHERE member_id = $1 AND local_date = $2 FOR UPDATE', [memberId, date])).rows.map(row => [row.group_key, row]));
    const now = this.now();
    const ids: string[] = [];
    for (const [index, group] of context.groups.entries()) {
      const label = labels.get(index);
      const rules = ruleLabel(group, date, context.today, now);
      const previous = existing.get(group.key);
      const counts = [group.persistedTokens??group.tokens, group.cost, group.sessionIds.length, group.startedAt, group.endedAt];
      let id: string;
      if (previous && (previous.origin === 'edited' || previous.origin === 'reported' || (!label && previous.type !== null))) {
        // 员工改过的任务，或此前已有模型标签而本次没有：只更新统计，保留标题、类型与状态
        await client.query('UPDATE boss.tasks SET tokens = $2, cost_minor = $3, sessions = $4, started_at = $5, ended_at = $6, updated_at = now() WHERE id = $1', [previous.id, ...counts]);
        id = previous.id;
        if (previous.origin==='reported' && label) await client.query('UPDATE boss.tasks SET type=coalesce(type,$2) WHERE id=$1',[id,label.type]);
      } else {
        const { rows } = await client.query<{ id: string }>(
          `INSERT INTO boss.tasks (org_id, member_id, local_date, group_key, title, project, type, status, tokens, cost_minor, sessions, started_at, ended_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
           ON CONFLICT (org_id, member_id, local_date, group_key) DO UPDATE SET title = EXCLUDED.title, project = EXCLUDED.project, type = EXCLUDED.type,
             status = EXCLUDED.status, tokens = EXCLUDED.tokens, cost_minor = EXCLUDED.cost_minor, sessions = EXCLUDED.sessions,
             started_at = EXCLUDED.started_at, ended_at = EXCLUDED.ended_at, updated_at = now()
           RETURNING id`,
          [orgId, memberId, date, group.key, label?.title ?? rules.title, group.project, label?.type ?? null, label?.status ?? rules.status, ...counts]);
        id = rows[0]!.id;
      }
      await client.query('DELETE FROM boss.task_sessions WHERE task_id = $1', [id]);
      await client.query('INSERT INTO boss.task_sessions (org_id, task_id, session_id) SELECT $1, $2, unnest($3::uuid[])', [orgId, id, group.sessionIds]);
      if (label) await this.assess(client, orgId, id, group.cost, label, context.valueModel, modelUsed);
      ids.push(id);
    }
    // 推断出的任务若不再对应任何会话组则删除；员工改过的保留
    await client.query("DELETE FROM boss.tasks WHERE member_id = $1 AND local_date = $2 AND origin = 'inferred' AND NOT (id = ANY($3::uuid[])) AND NOT EXISTS (SELECT 1 FROM boss.assessment_reviews r WHERE r.task_id = boss.tasks.id)", [memberId, date, ids]);
    await attachTaskEvidence(client, orgId, memberId, date, context.timezone);
    await assertTaskCostRange({client,orgId},[date]);
    return ids;
  }

  /** 四个维度来自模型；Token 效率与近 30 天同类任务的单任务成本中位数比较；复核分保留。 */
  private async assess(client: PoolClient, orgId: string, taskId: string, cost: number, label: DigestOutput['tasks'][number], model: ValueModel, modelUsed: DigestModel | null) {
    const peers = (await client.query<{ median: number | null; samples: number }>(
      `SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY cost_minor) AS median, count(*)::int AS samples
         FROM boss.tasks WHERE type = $1 AND local_date >= current_date - 30 AND id <> $2`, [label.type, taskId])).rows[0]!;
    const dimensions = { business: label.business, completion: label.completion, reuse: label.reuse, strategy: label.strategy, efficiency: efficiencyScore(cost, Number(peers.median ?? 0), peers.samples) };
    const score = totalScore(dimensions, model.weights);
    const activeModel = modelUsed ?? this.model;
    const assessed = await client.query(
      `INSERT INTO boss.value_assessments (task_id, org_id, model_version, dimensions, score, grade, reason, llm_model, prompt_version, grade_bands, assessed_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, now())
       ON CONFLICT (task_id) DO UPDATE SET model_version = EXCLUDED.model_version, dimensions = EXCLUDED.dimensions, score = EXCLUDED.score,
         grade = EXCLUDED.grade, reason = EXCLUDED.reason, llm_model = EXCLUDED.llm_model, prompt_version = EXCLUDED.prompt_version, grade_bands = EXCLUDED.grade_bands, assessed_at = now()
         WHERE boss.value_assessments.reviewed_score IS NULL`,
      [taskId, orgId, model.version, JSON.stringify(dimensions), score, gradeOf(score, model.gradeBands), label.reason, activeModel?.name ?? null, activeModel?.promptVersion ?? null, JSON.stringify(model.gradeBands)]);
    return Boolean(assessed.rowCount);
  }

  private async writeDigest(
    client: PoolClient, orgId: string, memberId: string, date: string,
    context: Awaited<ReturnType<DigestPipeline['load']>>, output: DigestOutput | null, taskCount: number,
    preserveExistingDigest = false,
  ): Promise<'llm' | 'rules'> {
    if (preserveExistingDigest && context.existingDigest && !output) {
      return context.existingDigest.source;
    }
    const tasks = (await client.query<{ title: string; project: string; status: string; tokens: string; score: number | null; group_key: string }>(
      `SELECT t.title, t.project, t.status, t.tokens::text, coalesce(a.reviewed_score, a.score) AS score, t.group_key
         FROM boss.tasks t LEFT JOIN boss.value_assessments a ON a.task_id = t.id
        WHERE t.member_id = $1 AND t.local_date = $2 AND NOT t.private
        ORDER BY coalesce(a.reviewed_score, a.score, -1) DESC, t.tokens DESC`, [memberId, date])).rows;
    const publicKeys = new Set(tasks.map(task => task.group_key));
    const sessionNext = context.groups
      .filter(group => publicKeys.has(group.key))
      .flatMap(group => group.nextSteps);
    const pick = (status: string) => tasks.filter(task => task.status === status).slice(0, 5).map(task => ({ text: [...task.title].slice(0, 60).join(''), tag: [...task.project].slice(0, 30).join('') }));
    const keepExistingLlm = preserveExistingDigest && context.existingDigest?.source === 'llm';
    const todo: Todo = {
      done: pick('done'),
      doing: pick('doing'),
      next: keepExistingLlm
        ? context.existingDigest!.todo.next
        : [...new Set([...context.reportedNext, ...(output?.next ?? []), ...sessionNext])].slice(0, 5).map(text => ({ text: [...text].slice(0, 60).join(''), tag: '' })),
    };
    const tokens = context.groups.reduce((sum, group) => sum + group.tokens, 0);
    const cost = context.groups.reduce((sum, group) => sum + group.cost, 0);
    const projects = [...new Map(context.groups.map(group => [group.project, 0])).keys()].slice(0, 3);
    const summary = keepExistingLlm
      ? context.existingDigest!.summary
      : (output?.summary ?? (taskCount
        ? `${date.slice(5).replace('-', '/')} 共 ${taskCount} 项任务，主要在 ${projects.join('、')}；Token ${formatTokens(tokens)}，等价成本 ¥${(cost / 100).toFixed(0)}。`
        : `${date.slice(5).replace('-', '/')} 没有采集到 AI 工作台用量。`));
    const source: 'llm' | 'rules' = keepExistingLlm || output ? 'llm' : 'rules';
    await client.query(
      `INSERT INTO boss.daily_digests (org_id, member_id, local_date, summary, todo, source, pipeline_version, generated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (org_id, member_id, local_date) DO UPDATE SET summary = EXCLUDED.summary, source = EXCLUDED.source,
         pipeline_version = EXCLUDED.pipeline_version, generated_at = EXCLUDED.generated_at,
         todo = CASE WHEN boss.daily_digests.todo_edited THEN boss.daily_digests.todo ELSE EXCLUDED.todo END`,
      [orgId, memberId, date, summary, JSON.stringify(todo), source, PIPELINE_VERSION, this.now()]);
    return source;
  }
}

function formatTokens(value: number): string {
  if (value >= 1e8) return `${(value / 1e8).toFixed(2)} 亿`;
  if (value >= 1e4) return `${(value / 1e4).toFixed(1)} 万`;
  return String(value);
}
