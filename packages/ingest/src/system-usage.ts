import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import type { ApiKeyIdentity } from '../../authn/src/api-keys.js';
import { systemUsageBatchSchema, systemUsageItemSchema, type SystemUsageItem, type SystemUsageResult } from '../../contracts/src/system-usage.js';
import { withOrgTransaction, type ConnectionPool } from '../../database/src/transactions.js';
import { fail } from '../../iam/src/errors.js';
import { lockPrices } from '../../pricing/src/context.js';
import { assertUsageCostRange, lockUsageDays, rollupUsage } from './costs.js';

export interface UsageWorkPort { lock(client:PoolClient,memberId:string,date:string):Promise<void>; request(client: PoolClient, orgId: string, memberId: string, date: string): Promise<void> }
const hash = (input: unknown) => createHash('sha256').update(JSON.stringify(input)).digest('hex');

/** 来源由密钥绑定；每次调用生成独立 API 会话，与本机采集按各自来源入账。 */
export class SystemUsageService {
  constructor(private readonly pool: ConnectionPool, private readonly work: UsageWorkPort, private readonly now: () => Date = () => new Date()) {}

  async record(identity: ApiKeyIdentity, items: readonly unknown[]): Promise<SystemUsageResult[]> {
    if (!identity.scopes.includes('usage:write')) throw fail('FORBIDDEN');
    if (!systemUsageBatchSchema.safeParse({ usage: items }).success) throw fail('VALIDATION');
    const results: SystemUsageResult[] = [];
    const valid: { index: number; item: SystemUsageItem }[] = [];
    items.forEach((raw, index) => {
      const parsed = systemUsageItemSchema.safeParse(raw);
      if (parsed.success) valid.push({ index, item: parsed.data });
      else results.push({ index, status: 'rejected', reason: 'VALIDATION' });
    });
    try {
      await withOrgTransaction(this.pool, identity, async tx => {
        const { client, orgId } = tx;
        if (!(await client.query("SELECT id FROM boss.sources WHERE id=$1 AND kind='system' AND status='active'", [identity.sourceId])).rowCount) throw fail('NOT_FOUND');
        await lockPrices(client, orgId);
        const timezone = (await client.query<{ timezone: string }>('SELECT timezone FROM boss.orgs WHERE id=$1', [orgId])).rows[0]!.timezone;
        const members = new Map((await client.query<{ id: string; email: string }>("SELECT id,lower(email) AS email FROM boss.members WHERE status='active' AND lower(email)=ANY($1::text[])", [valid.map(row => row.item.member.toLowerCase())])).rows.map(row => [row.email, row.id]));
        const dates = (await client.query<{ day: string|null }>("SELECT CASE WHEN extract(year FROM t AT TIME ZONE $2) BETWEEN 1 AND 9999 THEN to_char(t AT TIME ZONE $2,'YYYY-MM-DD') END AS day FROM unnest($1::timestamptz[]) WITH ORDINALITY x(t,n) ORDER BY n", [valid.map(row => row.item.occurredAt), timezone])).rows;
        const allowed: { index: number; item: SystemUsageItem; memberId: string; day: string }[] = [];
        valid.forEach((row, i) => {
          const memberId = members.get(row.item.member.toLowerCase());
          const day = dates[i]!.day;
          if (!memberId || !identity.allowedMemberIds.includes(memberId)) results.push({ index: row.index, status: 'rejected', reason: 'NOT_FOUND' });
          else if(!day) results.push({index:row.index,status:'rejected',reason:'VALIDATION'});
          else allowed.push({ ...row, memberId, day });
        });
        const days = new Map<string, { memberId: string; day: string }>();
        for (const row of allowed) days.set(row.memberId + ':' + row.day, row);
        const orderedDays=[...days].sort(([a],[b])=>a.localeCompare(b));
        for(const [,row] of orderedDays) await this.work.lock(client,row.memberId,row.day);
        for (const [, row] of orderedDays) await lockUsageDays(client, row.memberId, [row.day]);
        for (const externalId of [...new Set(allowed.map(row => row.item.externalId))].sort()) await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`system-usage:${orgId}:${identity.sourceId}:${externalId}`]);
        const previousById = new Map((await client.query<{external_id:string;request_hash:string}>('SELECT external_id,request_hash FROM boss.system_usage WHERE source_id=$1 AND external_id=ANY($2::text[])', [identity.sourceId, allowed.map(row=>row.item.externalId)])).rows.map(row=>[row.external_id,row.request_hash]));
        const changed = new Map<string, { memberId: string; days: Set<string> }>();
        for (const { index, item, memberId, day } of allowed) {
          const occurredAt = item.occurredAt;
          const requestHash = hash([memberId, item.project, item.model, occurredAt, item.input, item.output, item.cacheRead, item.cacheWrite]);
          const previous = previousById.get(item.externalId);
          if (previous) {
            results.push(previous === requestHash ? { index, status: 'duplicate' } : { index, status: 'rejected', reason: 'IDEMPOTENCY_CONFLICT' });
            continue;
          }
          const sessionId = (await client.query<{ id: string }>(`INSERT INTO boss.ai_sessions(org_id,member_id,tool,external_id,project,turns,started_at,ended_at,updated_at)
            VALUES($1,$2,'api',$3,$4,1,$5,$5,$6) RETURNING id`, [orgId, memberId, identity.sourceId + ':' + hash(item.externalId), item.project, occurredAt, this.now()])).rows[0]!.id;
          await client.query(`INSERT INTO boss.usage_records(org_id,member_id,session_id,tool,model,bucket_start,input,output,cache_read,cache_write,received_at)
            VALUES($1,$2,$3,'api',$4,$5,$6,$7,$8,$9,$10)`, [orgId, memberId, sessionId, item.model, occurredAt, item.input, item.output, item.cacheRead, item.cacheWrite, this.now()]);
          await client.query('INSERT INTO boss.system_usage(org_id,source_id,external_id,member_id,session_id,request_hash,received_at) VALUES($1,$2,$3,$4,$5,$6,$7)', [orgId, identity.sourceId, item.externalId, memberId, sessionId, requestHash, this.now()]);
          previousById.set(item.externalId, requestHash);
          const group = changed.get(memberId) ?? { memberId, days: new Set<string>() }; group.days.add(day); changed.set(memberId, group);
          results.push({ index, status: 'accepted' });
        }
        for (const row of changed.values()) await rollupUsage(client, orgId, row.memberId, [...row.days], timezone);
        await assertUsageCostRange(tx, [...changed.values()].flatMap(row => [...row.days]));
        for (const row of changed.values()) for (const day of row.days) await this.work.request(client, orgId, row.memberId, day);
        if (changed.size) await client.query('UPDATE boss.sources SET last_seen_at=GREATEST(last_seen_at,$2) WHERE id=$1', [identity.sourceId, this.now()]);
      });
    } catch (error) {
      if ((error as { code?: string }).code === '22003' || (error as { constraint?: string }).constraint === 'usage_daily_cost_safe' || error instanceof RangeError) throw fail('VALIDATION', [{ path: 'usage', message: '成本超出支持的整数金额范围' }]);
      throw error;
    }
    return results.sort((a, b) => a.index - b.index);
  }
}
