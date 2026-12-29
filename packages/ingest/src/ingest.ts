import { fail } from '../../iam/src/errors.js';
import type { PoolClient } from 'pg';
import { redactSummary, redactText, sessionItemSchema, usageItemSchema, type ItemResult, type SessionItem, type UsageItem } from '../../contracts/src/collector.js';
import { lockPrices } from '../../pricing/src/context.js';
import { assertUsageCostRange, lockUsageDays, rollupUsage } from './costs.js';
import { withOrgTransaction, type ConnectionPool } from '../../database/src/transactions.js';
import type { DeviceContext } from './devices.js';
import { readAllowedCollectorTools } from './workbenches.js';

function validate<T>(items: readonly unknown[], parse: (item: unknown) => { success: true; data: T } | { success: false; error: { issues: { path: PropertyKey[]; message: string }[] } }) {
  const valid: { index: number; item: T }[] = [];
  const results: ItemResult[] = [];
  items.forEach((raw, index) => {
    const parsed = parse(raw);
    if (parsed.success) valid.push({ index, item: parsed.data });
    else {
      const issue = parsed.error.issues[0];
      results.push({ index, status: 'rejected', reason: issue ? `${issue.path.join('.') || 'item'}:${issue.message}` : 'INVALID' });
    }
  });
  return { valid, results };
}

/** 同一批里重复的键只保留最后一条写库（一条 upsert 语句不能两次更新同一行），各条仍按“已接受”返回。 */
function lastPerKey<T>(rows: readonly T[], key: (row: T) => string): T[] {
  return [...new Map(rows.map(row => [key(row), row])).values()];
}

/** 采集器上报：逐条校验、批量写入；会话和用量按最新值覆盖，随后重建受影响的业务日汇总。 */
export class IngestService {
  constructor(private readonly pool: ConnectionPool, private readonly now: () => Date = () => new Date()) {}

  async recordSessions(device: DeviceContext, items: readonly unknown[]): Promise<ItemResult[]> {
    const { valid, results } = validate<SessionItem>(items, item => sessionItemSchema.safeParse(item));
    const accepted: number[] = [];
    await withOrgTransaction(this.pool, device, async ({ client }) => {
      const uploadPrompts = (await client.query<{ enabled: boolean }>('SELECT upload_prompt_summaries AS enabled FROM boss.orgs WHERE id=$1 FOR SHARE', [device.orgId])).rows[0]!.enabled;
      const allowedTools = await readAllowedCollectorTools(client);
      const allowed: { index: number; item: SessionItem }[] = [];
      for (const entry of valid) {
        if (!allowedTools.has(entry.item.tool)) {
          results.push({ index: entry.index, status: 'rejected', reason: 'tool:UNKNOWN_TOOL' });
        } else {
          allowed.push(entry);
          accepted.push(entry.index);
        }
      }
      const unique = lastPerKey(allowed, ({ item }) => `${item.tool}\u0000${item.externalId}`);
      if (unique.length) {
        const column = <K extends keyof SessionItem>(key: K) => unique.map(({ item }) => item[key] ?? null);
        await client.query(
          `INSERT INTO boss.ai_sessions (
             org_id, member_id, device_id, tool, external_id, parent_external_id, project,
             prompt_summary, task_summary, task_status, next_steps, summary_source,
             turns, started_at, ended_at, updated_at
           )
           SELECT $1, $2, $3, t.tool, t.external_id, t.parent_external_id, t.project,
                  t.prompt_summary, t.task_summary, t.task_status, t.next_steps, t.summary_source,
                  t.turns, t.started_at, t.ended_at, $16
             FROM unnest($4::text[], $5::text[], $6::text[], $7::text[], $8::text[], $9::text[], $10::text[], $11::jsonb[], $12::text[], $13::int[], $14::timestamptz[], $15::timestamptz[])
                  AS t(tool, external_id, parent_external_id, project, prompt_summary, task_summary, task_status, next_steps, summary_source, turns, started_at, ended_at)
           ON CONFLICT (org_id, member_id, tool, external_id) DO UPDATE SET
             device_id = EXCLUDED.device_id, parent_external_id = EXCLUDED.parent_external_id, project = EXCLUDED.project,
             prompt_summary = EXCLUDED.prompt_summary, task_summary = EXCLUDED.task_summary, task_status = EXCLUDED.task_status,
             next_steps = EXCLUDED.next_steps, summary_source = EXCLUDED.summary_source,
             turns = EXCLUDED.turns, started_at = EXCLUDED.started_at,
             ended_at = EXCLUDED.ended_at, updated_at = EXCLUDED.updated_at`,
          [
            device.orgId, device.memberId, device.deviceId,
            column('tool'), column('externalId'), column('parentExternalId'), column('project'),
            unique.map(({ item }) => uploadPrompts ? redactSummary(item.promptSummary) : null),
            unique.map(({ item }) => uploadPrompts ? redactText(item.taskSummary, 120) : null),
            unique.map(({ item }) => uploadPrompts ? (item.taskStatus ?? null) : null),
            unique.map(({ item }) => JSON.stringify(uploadPrompts
              ? (item.nextSteps ?? []).map(step => redactText(step, 60)).filter((step): step is string => Boolean(step)).slice(0, 3)
              : [])),
            unique.map(({ item }) => uploadPrompts && item.taskSummary ? (item.summarySource ?? null) : null),
            column('turns'), column('startedAt'), column('endedAt'), this.now(),
          ],
        );
      }
      await this.markSynced(client, device);
    });
    return this.merge(results, accepted);
  }

  async recordUsage(device: DeviceContext, items: readonly unknown[]): Promise<ItemResult[]> {
    const { valid, results } = validate<UsageItem>(items, item => usageItemSchema.safeParse(item));
    const accepted: number[] = [];
    try { await withOrgTransaction(this.pool, device, async ({ client }) => {
      await lockPrices(client, device.orgId);
      const timezone = (await client.query<{ timezone: string }>('SELECT timezone FROM boss.orgs WHERE id=$1', [device.orgId])).rows[0]!.timezone;
      const dates = (await client.query<{day:string}>("SELECT DISTINCT to_char(b AT TIME ZONE $2,'YYYY-MM-DD') AS day FROM unnest($1::timestamptz[]) b", [valid.map(row=>row.item.bucketStart),timezone])).rows.map(row=>row.day);
      await lockUsageDays(client,device.memberId,dates);
      const keys = [...new Set(valid.map(({ item }) => `${item.tool}\u0000${item.sessionExternalId}`))];
      const sessions = new Map<string, string>();
      if (keys.length) {
        const { rows } = await client.query<{ id: string; tool: string; external_id: string }>(
          `SELECT id, tool, external_id FROM boss.ai_sessions
            WHERE member_id = $1 AND (tool, external_id) IN (SELECT * FROM unnest($2::text[], $3::text[]))`,
          [device.memberId, keys.map(key => key.split('\u0000')[0]), keys.map(key => key.split('\u0000')[1])],
        );
        for (const row of rows) sessions.set(`${row.tool}\u0000${row.external_id}`, row.id);
      }
      const rows: { sessionId: string; item: UsageItem }[] = [];
      for (const { index, item } of valid) {
        const sessionId = sessions.get(`${item.tool}\u0000${item.sessionExternalId}`);
        if (!sessionId) results.push({ index, status: 'rejected', reason: 'UNKNOWN_SESSION' });
        else {
          rows.push({ sessionId, item });
          accepted.push(index);
        }
      }
      const writes = lastPerKey(rows, row => `${row.sessionId}\u0000${row.item.model}\u0000${Date.parse(row.item.bucketStart)}`);
      if (writes.length) {
        await client.query(
          `INSERT INTO boss.usage_records (org_id, member_id, session_id, tool, model, bucket_start, input, output, cache_read, cache_write, received_at)
           SELECT $1, $2, t.session_id, t.tool, t.model, t.bucket_start, t.input, t.output, t.cache_read, t.cache_write, $11
             FROM unnest($3::uuid[], $4::text[], $5::text[], $6::timestamptz[], $7::bigint[], $8::bigint[], $9::bigint[], $10::bigint[])
                  AS t(session_id, tool, model, bucket_start, input, output, cache_read, cache_write)
           ON CONFLICT (org_id, session_id, model, bucket_start) DO UPDATE SET
             input = EXCLUDED.input, output = EXCLUDED.output, cache_read = EXCLUDED.cache_read, cache_write = EXCLUDED.cache_write, received_at = EXCLUDED.received_at`,
          [device.orgId, device.memberId, writes.map(row => row.sessionId), writes.map(row => row.item.tool), writes.map(row => row.item.model),
            writes.map(row => row.item.bucketStart), writes.map(row => row.item.input), writes.map(row => row.item.output),
            writes.map(row => row.item.cacheRead), writes.map(row => row.item.cacheWrite), this.now()],
        );
        await rollupUsage(client,device.orgId,device.memberId,dates,timezone);
        await assertUsageCostRange({client,orgId:device.orgId},dates);
      }
      await this.markSynced(client, device);
    });
    } catch(error) {
      if((error as {code?:string}).code==='22003'||(error as {constraint?:string}).constraint==='usage_daily_cost_safe'||error instanceof RangeError)throw fail('VALIDATION',[{path:'usage',message:'成本超出支持的整数金额范围'}]);
      throw error;
    }
    return this.merge(results, accepted);
  }

  private async markSynced(client: PoolClient, device: DeviceContext) {
    await client.query('UPDATE boss.devices SET last_sync_at = $2 WHERE id = $1', [device.deviceId, this.now()]);
  }

  private merge(rejected: ItemResult[], accepted: readonly number[]): ItemResult[] {
    return [...rejected, ...accepted.map(index => ({ index, status: 'accepted' as const }))].sort((a, b) => a.index - b.index);
  }
}
