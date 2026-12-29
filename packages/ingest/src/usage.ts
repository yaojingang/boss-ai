import type { PoolClient } from 'pg';
import type { Actor } from '../../authz/src/index.js';
import { isUsageTool, USAGE_TOOLS as TOOLS, type AnyUsageTool as Tool } from '../../contracts/src/collector.js';
import { safeCostNumber, type PricePresentation } from '../../contracts/src/pricing.js';
import { pricePresentation } from '../../pricing/src/context.js';
import { withOrgTransaction, type ConnectionPool } from '../../database/src/transactions.js';
import { fail } from '../../iam/src/errors.js';
import { dayRange, isUuid, resolveTarget, type TargetMember } from './scope.js';

export interface UsageQuery {
  readonly memberId?: string | undefined;
  readonly days: 7 | 30;
  readonly tool?: Tool | undefined;
}

export interface TokenRow {
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
  readonly total: number;
  readonly cost: number;
}

export interface UsageOverview {
  readonly member: { readonly id: string; readonly name: string };
  readonly range: { readonly from: string; readonly to: string };
  readonly timezone: string;
  readonly price: PricePresentation;
  readonly totals: TokenRow & { readonly sessions: number };
  readonly daily: readonly (TokenRow & { readonly date: string })[];
  readonly models: readonly { readonly model: string; readonly total: number }[];
  readonly projects: readonly { readonly project: string; readonly total: number }[];
}

export interface SessionRow {
  readonly id: string;
  readonly tool: Tool;
  readonly externalId: string;
  readonly parentExternalId: string | null;
  readonly project: string;
  /** 本人可见；他人需 boss.team.view_prompts 并记审计，否则为 null。 */
  readonly promptSummary: string | null;
  readonly turns: number;
  readonly startedAt: string;
  readonly tokens: number;
  readonly cost: number;
}

const tokenRow = (row: { input: string; output: string; cache_read: string; cache_write: string; cost: string }): TokenRow => {
  const counts = { input: Number(row.input), output: Number(row.output), cacheRead: Number(row.cache_read), cacheWrite: Number(row.cache_write) };
  return { ...counts, total: counts.input + counts.output + counts.cacheRead + counts.cacheWrite, cost: safeCostNumber(row.cost) };
};

const SUMS = 'coalesce(sum(input), 0)::text AS input, coalesce(sum(output), 0)::text AS output, coalesce(sum(cache_read), 0)::text AS cache_read, coalesce(sum(cache_write), 0)::text AS cache_write, coalesce(sum(cost_minor),0)::text AS cost';
const TOTAL = 'sum(input + output + cache_read + cache_write)';

export class UsageService {
  constructor(private readonly pool: ConnectionPool, private readonly now: () => Date = () => new Date()) {}

  async overview(actor: Actor, query: UsageQuery): Promise<UsageOverview> {
    return this.read(actor, query.memberId, async (client, target, timezone) => {
      await this.assertKnownTool(client, query.tool);
      const { from, to, dates } = dayRange(this.now(), timezone, query.days);
      const params = [target.id, from, to, query.tool ?? null];
      const where = 'member_id = $1 AND local_date BETWEEN $2::date AND $3::date AND ($4::text IS NULL OR tool = $4)';
      const daily = await client.query<{ day: string; input: string; output: string; cache_read: string; cache_write: string; cost: string }>(
        `SELECT to_char(local_date, 'YYYY-MM-DD') AS day, ${SUMS} FROM boss.usage_daily WHERE ${where} GROUP BY local_date`, params);
      const totals = await client.query<{ input: string; output: string; cache_read: string; cache_write: string; cost: string }>(`SELECT ${SUMS} FROM boss.usage_daily WHERE ${where}`, params);
      const models = await client.query<{ model: string; total: string }>(
        `SELECT model, ${TOTAL}::text AS total FROM boss.usage_daily WHERE ${where} GROUP BY model ORDER BY ${TOTAL} DESC, model LIMIT 20`, params);
      const projects = await client.query<{ project: string; total: string }>(
        `SELECT project, ${TOTAL}::text AS total FROM boss.usage_daily WHERE ${where} GROUP BY project ORDER BY ${TOTAL} DESC, project LIMIT 8`, params);
      const sessions = await client.query<{ count: number }>(
        `SELECT count(DISTINCT session_id)::int AS count FROM boss.usage_records
          WHERE member_id = $1 AND ($4::text IS NULL OR tool = $4)
            AND bucket_start >= ($2::date::timestamp AT TIME ZONE $5) AND bucket_start < (($3::date + 1)::timestamp AT TIME ZONE $5)`,
        [...params, timezone]);
      const byDay = new Map(daily.rows.map(row => [row.day, tokenRow(row)]));
      const empty = tokenRow({ input: '0', output: '0', cache_read: '0', cache_write: '0', cost: '0' });
      return {
        member: { id: target.id, name: target.name },
        range: { from, to },
        timezone,
        price: await pricePresentation(client,(await client.query<{price_sample:boolean;price_item_id:string|null}>(`SELECT DISTINCT price_sample,price_item_id FROM boss.usage_daily WHERE ${where}`,params)).rows),
        totals: { ...tokenRow(totals.rows[0]!), sessions: sessions.rows[0]!.count },
        daily: dates.map(date => ({ date, ...(byDay.get(date) ?? empty) })),
        models: models.rows.map(row => ({ model: row.model, total: Number(row.total) })),
        projects: projects.rows.map(row => ({ project: row.project, total: Number(row.total) })),
      };
    });
  }

  async sessions(actor: Actor, query: UsageQuery & { readonly q?: string | undefined; readonly cursor?: string | undefined; readonly limit: number }): Promise<{ items: SessionRow[]; nextCursor: string | null }> {
    return this.read(actor, query.memberId, async (client, target, timezone) => {
      await this.assertKnownTool(client, query.tool);
      const { from, to } = dayRange(this.now(), timezone, query.days);
      const showPrompts = target.prompts !== 'hidden';
      const params: unknown[] = [target.id, from, to, timezone, query.tool ?? null];
      const where = [
        's.member_id = $1',
        '($5::text IS NULL OR s.tool = $5)',
        "r.bucket_start >= ($2::date::timestamp AT TIME ZONE $4) AND r.bucket_start < (($3::date + 1)::timestamp AT TIME ZONE $4)",
      ];
      if (target.id !== actor.memberId) where.push(`NOT EXISTS (
        SELECT 1 FROM boss.task_sessions ts JOIN boss.tasks t ON t.org_id=ts.org_id AND t.id=ts.task_id
        WHERE ts.org_id=s.org_id AND ts.session_id=s.id AND t.private)`);
      if (query.q) {
        params.push(`%${query.q.replace(/[\\%_]/g, char => `\\${char}`)}%`);
        where.push(showPrompts ? `(s.project ILIKE $${params.length} OR s.task_summary ILIKE $${params.length} OR s.prompt_summary ILIKE $${params.length})` : `s.project ILIKE $${params.length}`);
      }
      if (query.cursor) {
        const [at, id] = decodeCursor(query.cursor);
        params.push(at, id);
        where.push(`(s.started_at, s.id) < ($${params.length - 1}::timestamptz, $${params.length}::uuid)`);
      }
      params.push(query.limit + 1);
      const { rows } = await client.query<{
        id: string; tool: Tool; external_id: string; parent_external_id: string | null; project: string; prompt_summary: string | null;
        turns: number; started_at: Date; cursor_at: string; input: string; output: string; cache_read: string; cache_write: string; cost: string;
      }>(
        `SELECT s.id, s.tool, s.external_id, s.parent_external_id, s.project, coalesce(s.task_summary, s.prompt_summary) AS prompt_summary, s.turns, s.started_at,
                to_char(s.started_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_at,
                sum(r.input)::text AS input, sum(r.output)::text AS output, sum(r.cache_read)::text AS cache_read, sum(r.cache_write)::text AS cache_write, sum(r.cost_minor)::text AS cost
           FROM boss.ai_sessions s JOIN boss.usage_records r ON r.org_id = s.org_id AND r.session_id = s.id
          WHERE ${where.join(' AND ')}
          GROUP BY s.id
          ORDER BY s.started_at DESC, s.id DESC
          LIMIT $${params.length}`, params);
      const page = rows.slice(0, query.limit);
      if (target.prompts === 'audited' && page.some(row => row.prompt_summary)) {
        await client.query(
          "INSERT INTO boss.audit_events (org_id, actor_member_id, action, target_kind, target_id, detail) VALUES ($1, $2, 'prompts.viewed', 'member', $3, $4)",
          [actor.orgId, actor.memberId, target.id, JSON.stringify({ memberId: target.id, sessions: page.length, from, to })]);
      }
      const last = page.at(-1);
      return {
        items: page.map(row => {
          const tokens = tokenRow(row);
          return {
            id: row.id, tool: row.tool, externalId: row.external_id, parentExternalId: row.parent_external_id, project: row.project,
            promptSummary: showPrompts ? row.prompt_summary : null, turns: row.turns, startedAt: row.started_at.toISOString(),
            tokens: tokens.total, cost: tokens.cost,
          };
        }),
        nextCursor: rows.length > query.limit && last ? Buffer.from(JSON.stringify([last.cursor_at, last.id])).toString('base64url') : null,
      };
    }, false);
  }

  private async assertKnownTool(client: PoolClient, tool: Tool | undefined): Promise<void> {
    if (!tool || isUsageTool(tool)) return;
    const custom = await client.query('SELECT 1 FROM boss.ai_workbenches WHERE tool_key = $1 LIMIT 1', [tool]);
    if (!custom.rowCount) throw fail('VALIDATION', [{ path: 'tool', message: 'UNKNOWN_TOOL' }]);
  }

  private async read<T>(actor: Actor, memberId: string | undefined, work: (client: PoolClient, target: TargetMember, timezone: string) => Promise<T>, readOnly = true): Promise<T> {
    return withOrgTransaction(this.pool, actor, async ({ client }) => {
      const target = await resolveTarget(client, actor, memberId);
      const timezone = (await client.query<{ timezone: string }>('SELECT timezone FROM boss.orgs WHERE id = $1', [actor.orgId])).rows[0]!.timezone;
      return work(client, target, timezone);
    }, { isolationLevel: 'repeatable read', readOnly });
  }
}

function decodeCursor(cursor: string): [string, string] {
  try {
    const value: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (Array.isArray(value) && typeof value[0] === 'string' && !Number.isNaN(Date.parse(value[0])) && isUuid(value[1])) return [value[0], value[1]];
  } catch {
    // 统一报错
  }
  throw fail('VALIDATION', [{ path: 'cursor', message: 'INVALID_CURSOR' }]);
}

export { TOOLS };
