import type { PoolClient } from 'pg';
import { reachFor, type Actor } from '../../authz/src/index.js';
import { emptyUsageToolCounts } from '../../contracts/src/collector.js';
import { safeCostNumber, SAMPLE_PRICE, splitCost, type CostParts, type PricePresentation, type TokenCounts } from '../../contracts/src/pricing.js';
import { pricePresentation } from '../../pricing/src/context.js';
import { gradeOf, type Grade, type GradeBands } from '../../contracts/src/tasks.js';
import { withOrgTransaction, type ConnectionPool } from '../../database/src/transactions.js';
import { fail } from '../../iam/src/errors.js';
import { dayRange, isUuid, monthRange } from '../../ingest/src/scope.js';
import { taskStatistics } from '../../work/src/task-statistics.js';
import type { DashboardTaskStatistics } from '../../contracts/src/dashboard-tasks.js';
import type { DashboardOkrSummary } from '../../contracts/src/dashboard-okr.js';
import { computeDashboardOkr } from './dashboard-okr.js';

export type Range = 7 | 14 | 30;

export interface DashboardQuery {
  readonly days?: Range | undefined;
  readonly month?: string | undefined;
  /** 不传时为可见范围内的全部在职成员。 */
  readonly memberIds?: readonly string[] | undefined;
}

export interface DashboardOkrQuery extends DashboardQuery {
  readonly period?: string | undefined;
}

export interface TokenRow extends TokenCounts {
  readonly total: number;
  readonly cost: number;
}

export interface DayRow extends TokenRow {
  readonly costParts: CostParts;
  readonly date: string;
  readonly codex: number;
  readonly claudeCode: number; readonly api: number;
  readonly tools: Readonly<Record<string, number>>;
  readonly sessions: number;
}

export interface MemberSummary {
  readonly id: string;
  readonly name: string;
  readonly kind: 'human' | 'agent';
  readonly departmentId: string | null;
  readonly department: string | null;
  readonly totals: TokenRow;
  /** 与 range.dates 对齐的每日 Token。 */
  readonly daily: readonly number[];
  readonly tools: Readonly<Record<string, number>>;
  readonly topModel: string | null;
  readonly today: TokenRow & { readonly sessions: number; readonly codex: number; readonly claudeCode: number; readonly api: number; readonly tools: Readonly<Record<string, number>> };
  /** 区间最后一天（今天）的日报状态。 */
  readonly digest: 'draft' | 'confirmed' | null;
}

export interface DashboardSummary {
  readonly range: {
    readonly from: string;
    readonly to: string;
    readonly dates: readonly string[];
    readonly effectiveDays: number;
    readonly month?: string | undefined;
    readonly isCurrentMonth?: boolean | undefined;
  };
  readonly timezone: string;
  readonly price: PricePresentation;
  readonly todayPrice: PricePresentation;
  readonly totals: TokenRow & { readonly sessions: number };
  readonly daily: readonly DayRow[];
  readonly models: readonly { readonly model: string; readonly total: number }[];
  readonly members: readonly MemberSummary[];
  /** 所选成员最近一次上报用量的时间，页面显示“截至”。 */
  readonly asOf: string | null;
}

export interface DashboardTask {
  readonly id: string;
  readonly memberId: string;
  readonly date: string;
  readonly title: string;
  readonly project: string;
  readonly type: string | null;
  readonly status: 'done' | 'doing';
  readonly private: boolean;
  readonly tokens: number;
  readonly cost: number;
  readonly score: number | null;
  readonly grade: Grade | null;
}

export interface HourRow extends TokenCounts {
  readonly date: string;
  readonly hour: number;
  readonly total: number;
  readonly codex: number;
  readonly claudeCode: number; readonly api: number;
  readonly tools: Readonly<Record<string, number>>;
  readonly sessions: number;
}

interface Scoped {
  readonly members: readonly { id: string; name: string; kind: 'human' | 'agent'; department_id: string | null }[];
  readonly timezone: string;
}

interface TokenAccumulator { input:number;output:number;cacheRead:number;cacheWrite:number;total:number }
interface Aggregate extends TokenAccumulator { cost:number;parts:CostParts }
const zero = (): Aggregate => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, cost:0, parts:{input:0,output:0,cacheRead:0,cacheWrite:0} });
const withCost = (counts: Aggregate): TokenRow => ({ input:counts.input,output:counts.output,cacheRead:counts.cacheRead,cacheWrite:counts.cacheWrite,total:counts.total,cost:safeCostNumber(counts.cost) });
function addTokens(target:TokenAccumulator,row:{input:string;output:string;cache_read:string;cache_write:string}){
  const input=Number(row.input),output=Number(row.output),cacheRead=Number(row.cache_read),cacheWrite=Number(row.cache_write);
  target.input+=input;target.output+=output;target.cacheRead+=cacheRead;target.cacheWrite+=cacheWrite;target.total+=input+output+cacheRead+cacheWrite;
  return input+output+cacheRead+cacheWrite;
}
function addTo(target: Aggregate, row: { input: string; output: string; cache_read: string; cache_write: string;cost:string;cost_parts:(string|null)[]|null }) {
  const sum=addTokens(target,row);
  const cost=safeCostNumber(row.cost);target.cost=safeCostNumber(target.cost+cost);
  const parts=row.cost_parts?.every(part=>part!==null)?{input:safeCostNumber(row.cost_parts[0]!),output:safeCostNumber(row.cost_parts[1]!),cacheRead:safeCostNumber(row.cost_parts[2]!),cacheWrite:safeCostNumber(row.cost_parts[3]!)}:splitCost({input:BigInt(row.input),output:BigInt(row.output),cacheRead:BigInt(row.cache_read),cacheWrite:BigInt(row.cache_write)},SAMPLE_PRICE,cost);
  for(const key of ['input','output','cacheRead','cacheWrite'] as const)target.parts[key]=safeCostNumber(target.parts[key]+parts[key]);
  return sum;
}

/** 数据看板与团队总览：先按可见范围确定成员，再在 SQL 中只汇总这些成员。 */
export class DashboardService {
  constructor(private readonly pool: ConnectionPool, private readonly now: () => Date = () => new Date()) {}

  private resolveRange(timezone: string, query: Pick<DashboardQuery, 'days' | 'month'>) {
    if (query.month) {
      const m = monthRange(this.now(), timezone, query.month);
      return { from: m.from, to: m.to, dates: m.dates, effectiveDays: m.effectiveDays, month: m.month, isCurrentMonth: m.isCurrentMonth };
    }
    const days = query.days ?? 7;
    const d = dayRange(this.now(), timezone, days);
    return { from: d.from, to: d.to, dates: d.dates, effectiveDays: d.dates.length };
  }

  async summary(actor: Actor, query: DashboardQuery): Promise<DashboardSummary> {
    return this.read(actor, query.memberIds, async (client, scoped) => {
      const range = this.resolveRange(scoped.timezone, query);
      const ids = scoped.members.map(member => member.id);
      const rows = (await client.query<{ member_id: string; day: string; tool: string; model: string; input: string; output: string; cache_read: string; cache_write: string;cost:string;cost_parts:(string|null)[]|null;price_sample:boolean;price_item_id:string|null }>(
        `SELECT member_id, to_char(local_date, 'YYYY-MM-DD') AS day, tool, model,
                sum(input)::text AS input, sum(output)::text AS output, sum(cache_read)::text AS cache_read, sum(cache_write)::text AS cache_write,sum(cost_minor)::text AS cost,bool_or(price_sample) AS price_sample,max(price_item_id::text)::uuid AS price_item_id,
                CASE WHEN bool_and(cost_parts IS NOT NULL) THEN ARRAY[sum(cost_parts[1]),sum(cost_parts[2]),sum(cost_parts[3]),sum(cost_parts[4])]::bigint[] END AS cost_parts
           FROM boss.usage_daily
          WHERE member_id = ANY($1::uuid[]) AND local_date BETWEEN $2::date AND $3::date
          GROUP BY member_id, local_date, tool, model`, [ids, range.from, range.to])).rows;
      const window = [range.from, range.to, scoped.timezone];
      const sessionsByDay = (await client.query<{ day: string; member_id: string | null; sessions: number }>(
        `SELECT to_char((bucket_start AT TIME ZONE $4)::date, 'YYYY-MM-DD') AS day, member_id, count(DISTINCT session_id)::int AS sessions
           FROM boss.usage_records
          WHERE member_id = ANY($1::uuid[])
            AND bucket_start >= ($2::date::timestamp AT TIME ZONE $4) AND bucket_start < (($3::date + 1)::timestamp AT TIME ZONE $4)
          GROUP BY GROUPING SETS ((1), (1, 2))`, [ids, ...window])).rows;
      const totalSessions = (await client.query<{ sessions: number }>(
        `SELECT count(DISTINCT session_id)::int AS sessions FROM boss.usage_records
          WHERE member_id = ANY($1::uuid[])
            AND bucket_start >= ($2::date::timestamp AT TIME ZONE $4) AND bucket_start < (($3::date + 1)::timestamp AT TIME ZONE $4)`, [ids, ...window])).rows[0]!.sessions;

      const dayIndex = new Map(range.dates.map((date, index) => [date, index]));
      const days = range.dates.map(() => ({ ...zero(), codex: 0, claudeCode: 0, api: 0, tools: emptyUsageToolCounts() }));
      const totals = zero();
      const models = new Map<string, number>();
      const perMember = new Map(ids.map(id => [id, {
        totals: zero(), daily: range.dates.map(() => 0), tools: emptyUsageToolCounts(), models: new Map<string, number>(),
        today: { ...zero(), codex: 0, claudeCode: 0, api: 0, tools: emptyUsageToolCounts() },
      }]));
      for (const row of rows) {
        const index = dayIndex.get(row.day);
        const member = perMember.get(row.member_id);
        if (index === undefined || !member) continue;
        const sum = addTo(days[index]!, row);
        addTo(totals, row);
        addTo(member.totals, row);
        member.daily[index]! += sum;
        member.tools[row.tool] = (member.tools[row.tool] ?? 0) + sum;
        days[index]!.tools[row.tool] = (days[index]!.tools[row.tool] ?? 0) + sum;
        if (row.tool === 'codex') days[index]!.codex += sum;
        else if (row.tool === 'claude_code') days[index]!.claudeCode += sum;
        else if (row.tool === 'api') days[index]!.api += sum;
        models.set(row.model, (models.get(row.model) ?? 0) + sum);
        member.models.set(row.model, (member.models.get(row.model) ?? 0) + sum);
        if (row.day === range.to) {
          addTo(member.today, row);
          member.today.tools[row.tool] = (member.today.tools[row.tool] ?? 0) + sum;
          if (row.tool === 'codex') member.today.codex += sum;
          else if (row.tool === 'claude_code') member.today.claudeCode += sum;
          else if (row.tool === 'api') member.today.api += sum;
        }
      }
      const asOf = (await client.query<{ at: Date | null }>('SELECT max(received_at) AS at FROM boss.usage_records WHERE member_id = ANY($1::uuid[])', [ids])).rows[0]!.at;
      const departments = new Map((await client.query<{ id: string; name: string }>('SELECT id, name FROM boss.departments')).rows.map(row => [row.id, row.name]));
      const digests = new Map((await client.query<{ member_id: string; status: 'draft' | 'confirmed' }>(
        'SELECT member_id, status FROM boss.daily_digests WHERE member_id = ANY($1::uuid[]) AND local_date = $2::date', [ids, range.to])).rows.map(row => [row.member_id, row.status]));
      const sessionsOf = (day: string, memberId: string | null) =>
        sessionsByDay.find(row => row.day === day && row.member_id === memberId)?.sessions ?? 0;
      const top = (map: Map<string, number>) => [...map.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
      return {
        range,
        timezone: scoped.timezone,
        price: await pricePresentation(client,rows),
        todayPrice: await pricePresentation(client,rows.filter(row=>row.day===range.to)),
        totals: { ...withCost(totals), sessions: totalSessions },
        daily: range.dates.map((date, index) => ({ date, ...withCost(days[index]!), costParts: days[index]!.parts, codex: days[index]!.codex, claudeCode: days[index]!.claudeCode, api: days[index]!.api, tools: days[index]!.tools, sessions: sessionsOf(date, null) })),
        models: top(models).slice(0, 20).map(([model, total]) => ({ model, total })),
        asOf: asOf?.toISOString() ?? null,
        members: scoped.members.map(member => {
          const data = perMember.get(member.id)!;
          return {
            id: member.id, name: member.name, kind: member.kind, departmentId: member.department_id,
            department: member.department_id ? departments.get(member.department_id) ?? null : null,
            totals: withCost(data.totals), daily: data.daily, tools: data.tools, topModel: top(data.models)[0]?.[0] ?? null,
            today: { ...withCost(data.today), codex: data.today.codex, claudeCode: data.today.claudeCode, api:data.today.api, tools: data.today.tools, sessions: sessionsOf(range.to, member.id) },
            digest: digests.get(member.id) ?? null,
          };
        }),
      };
    });
  }

  /** 任务明细：供看板的价值趋势、等级分布、树状图、类型统计与散点图；他人的私人任务不返回。 */
  async tasks(actor: Actor, query: DashboardQuery): Promise<{ items: DashboardTask[]; statistics: DashboardTaskStatistics }> {
    return this.read(actor, query.memberIds, async (client, scoped) => {
      const range = this.resolveRange(scoped.timezone, query);
      const { rows } = await client.query<{ id: string; member_id: string; date: string; title: string; project: string; type: string | null; status: 'done' | 'doing'; private: boolean; tokens: string; cost_minor: string; score: number | null; grade_bands: GradeBands | null }>(
        `SELECT * FROM (SELECT t.id, t.member_id, to_char(t.local_date, 'YYYY-MM-DD') AS date, t.title, t.project, t.type, t.status, t.private, t.tokens::text, t.cost_minor::text,
                coalesce(a.reviewed_score, a.score) AS score, a.grade_bands,
                row_number() OVER(PARTITION BY t.type ORDER BY coalesce(a.reviewed_score,a.score,-1) DESC,t.tokens DESC,t.id) AS rank
           FROM boss.tasks t LEFT JOIN boss.value_assessments a ON a.task_id = t.id
          WHERE t.member_id = ANY($1::uuid[]) AND t.local_date BETWEEN $2::date AND $3::date AND (NOT t.private OR t.member_id = $4)
          ) sample WHERE rank<=20 ORDER BY date,tokens::bigint DESC,id LIMIT 200`, [scoped.members.map(member => member.id), range.from, range.to, actor.memberId]);
      return { statistics: await taskStatistics(client,scoped.members.map(member=>member.id),range.from,range.to,actor.memberId), items: rows.map(row => ({
        id: row.id, memberId: row.member_id, date: row.date, title: row.title, project: row.project, type: row.type, status: row.status, private: row.private,
        tokens: Number(row.tokens), cost: safeCostNumber(row.cost_minor), score: row.score, grade: row.score === null ? null : gradeOf(row.score, row.grade_bands ?? undefined),
      })) };
    });
  }

  /** 分时数据：只在 7 天内提供，供“按小时”趋势与时段热力。 */
  async hourly(actor: Actor, query: { readonly days: 7; readonly memberIds?: readonly string[] | undefined }): Promise<{ dates: string[]; hours: HourRow[] }> {
    return this.read(actor, query.memberIds, async (client, scoped) => {
      const range = dayRange(this.now(), scoped.timezone, query.days);
      const { rows } = await client.query<{ day: string; hour: number; tool: string; sessions: number; input: string; output: string; cache_read: string; cache_write: string }>(
        `SELECT to_char(bucket_start AT TIME ZONE $4, 'YYYY-MM-DD') AS day, extract(hour FROM bucket_start AT TIME ZONE $4)::int AS hour,
                GROUPING(tool) AS all_tools, tool, count(DISTINCT session_id)::int AS sessions,
                sum(input)::text AS input, sum(output)::text AS output, sum(cache_read)::text AS cache_read, sum(cache_write)::text AS cache_write
           FROM boss.usage_records
          WHERE member_id = ANY($1::uuid[])
            AND bucket_start >= ($2::date::timestamp AT TIME ZONE $4) AND bucket_start < (($3::date + 1)::timestamp AT TIME ZONE $4)
          GROUP BY GROUPING SETS ((1, 2), (1, 2, tool))
          ORDER BY 1, 2`, [scoped.members.map(member => member.id), range.from, range.to, scoped.timezone]);
      const hours = new Map<string, HourRow & { input: number; output: number; cacheRead: number; cacheWrite: number; total: number; codex: number; claudeCode: number; api:number; tools: Record<string, number>; sessions: number }>();
      for (const row of rows as (typeof rows[number] & { all_tools: number })[]) {
        const key = `${row.day}|${row.hour}`;
        const entry = hours.get(key) ?? { date: row.day, hour: row.hour, input:0,output:0,cacheRead:0,cacheWrite:0,total:0, codex: 0, claudeCode: 0, api: 0, tools: emptyUsageToolCounts(), sessions: 0 };
        if (row.all_tools === 1) {
          addTokens(entry, row);
          entry.sessions = row.sessions;
        } else {
          const sum = Number(row.input) + Number(row.output) + Number(row.cache_read) + Number(row.cache_write);
          entry.tools[row.tool] = (entry.tools[row.tool] ?? 0) + sum;
          if (row.tool === 'codex') entry.codex += sum;
          else if (row.tool === 'claude_code') entry.claudeCode += sum;
          else if (row.tool === 'api') entry.api += sum;
        }
        hours.set(key, entry);
      }
      return { dates: [...range.dates], hours: [...hours.values()] };
    });
  }

  /** OKR 与 Token、任务、日报联动分析：自动区分公司/团队/个人视角并严格执行可见与隐私规则。 */
  async okr(actor: Actor, query: DashboardOkrQuery): Promise<DashboardOkrSummary> {
    return this.read(actor, query.memberIds, async (client, scoped) =>
      computeDashboardOkr(client, actor, scoped, this.now(), query.days ?? 30, query.period, query.month));
  }

  private async read<T>(actor: Actor, memberIds: readonly string[] | undefined, work: (client: PoolClient, scoped: Scoped) => Promise<T>): Promise<T> {
    return withOrgTransaction(this.pool, actor, async ({ client }) => {
      const timezone = (await client.query<{ timezone: string }>('SELECT timezone FROM boss.orgs WHERE id = $1', [actor.orgId])).rows[0]!.timezone;
      const visible = await visibleMembers(client, actor);
      let members = visible;
      if (memberIds?.length) {
        if (memberIds.some(id => !isUuid(id) || !visible.some(member => member.id === id))) throw fail('NOT_FOUND');
        members = visible.filter(member => memberIds.includes(member.id));
      }
      return work(client, { members, timezone });
    }, { isolationLevel: 'repeatable read', readOnly: true });
  }
}

/** 可见范围：老板看全组织；部门负责人看本部门（含 Agent）与自己；其他人只看自己。只列在职成员。 */
export async function visibleMembers(client: PoolClient, actor: Actor) {
  const reach = reachFor(actor, 'boss.team.view');
  const select = "SELECT id, name, kind, department_id FROM boss.members WHERE status = 'active'";
  type Row = { id: string; name: string; kind: 'human' | 'agent'; department_id: string | null };
  if (reach.kind === 'org') return (await client.query<Row>(`${select} ORDER BY created_at, id`)).rows;
  if (reach.kind === 'departments') {
    return (await client.query<Row>(`${select} AND (id = $1 OR department_id = ANY($2::uuid[])) ORDER BY created_at, id`, [actor.memberId, reach.ids])).rows;
  }
  return (await client.query<Row>(`${select} AND id = $1`, [actor.memberId])).rows;
}
