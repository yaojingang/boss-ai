import { withConnectionTransaction, withOrgTransaction, type ConnectionPool } from '../../database/src/transactions.js';
import type { DigestPipeline } from './pipeline.js';

export interface RefreshResult {
  readonly runs: number;
  readonly failures: number;
}

const localDate = (now: Date, timezone: string, offsetDays = 0) =>
  new Intl.DateTimeFormat('sv-SE', { timeZone: timezone }).format(new Date(now.getTime() - offsetDays * 86_400_000));
const localHour = (now: Date, timezone: string) =>
  Number(new Intl.DateTimeFormat('en-GB', { timeZone: timezone, hour: '2-digit', hourCycle: 'h23' }).format(now));

/** 定时刷新：每个组织当天有用量的成员各跑一次流水线；凌晨 2 点前顺带补齐前一天，并处理历史证据的重评请求。单个成员失败不影响其他人。 */
export async function refreshDigests(pool: ConnectionPool, pipeline: DigestPipeline, now: Date = new Date(), log: (message: string) => void = () => {}): Promise<RefreshResult> {
  const orgs = await withConnectionTransaction(pool, async client =>
    (await client.query<{ id: string; timezone: string }>('SELECT id, timezone FROM boss_meta.org_schedules()')).rows);
  let runs = 0;
  let failures = 0;
  for (const org of orgs) {
    const regular = [localDate(now, org.timezone), ...(localHour(now, org.timezone) < 2 ? [localDate(now, org.timezone, 1)] : [])];
    const pending = await withOrgTransaction(pool,{orgId:org.id},async({client})=>(await client.query<{date:string}>(
      "SELECT DISTINCT to_char(e.local_date,'YYYY-MM-DD') AS date FROM boss.evidence_refreshes e JOIN boss.members m ON m.org_id=e.org_id AND m.id=e.member_id WHERE m.status='active' AND e.revision>e.processed_revision")).rows.map(row=>row.date));
    const dates = [...new Set([...regular,...pending])];
    for (const date of dates) {
      const members = await withOrgTransaction(pool, { orgId: org.id }, async ({ client }) => (await client.query<{ member_id: string }>(
        `SELECT DISTINCT r.member_id FROM boss.usage_records r JOIN boss.members m ON m.org_id = r.org_id AND m.id = r.member_id
          WHERE $3::boolean AND m.status = 'active' AND r.bucket_start >= ($1::timestamp AT TIME ZONE $2) AND r.bucket_start < (($1::timestamp + interval '1 day') AT TIME ZONE $2)
          UNION SELECT e.member_id FROM boss.evidence_refreshes e JOIN boss.members m ON m.org_id=e.org_id AND m.id=e.member_id WHERE m.status='active' AND e.local_date=$1::date AND e.revision>e.processed_revision`,
        [`${date}T00:00:00`, org.timezone, regular.includes(date)])).rows.map(row => row.member_id), { isolationLevel: 'read committed', readOnly: true });
      for (const memberId of members) {
        try {
          await pipeline.run(org.id, memberId, date);
          runs += 1;
        } catch (error) {
          failures += 1;
          log(`digest refresh failed for ${memberId} on ${date}: ${(error as Error).message}`);
        }
      }
    }
  }
  return { runs, failures };
}
