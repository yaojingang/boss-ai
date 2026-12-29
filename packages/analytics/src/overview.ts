import type { PoolClient } from 'pg';
import type { Actor } from '../../authz/src/index.js';
import type { AttentionItem } from '../../contracts/src/attention.js';
import type { GatewayAttentionPort } from '../../contracts/src/gateway-attention.js';
import { withOrgTransaction, type ConnectionPool } from '../../database/src/transactions.js';
import { dayRange, monthRangeOfDate } from '../../ingest/src/scope.js';
import { readPushSchedule, type PushSchedule, type PushSchedulePort } from '../../push/src/rules.js';
import { taskStatistics } from '../../work/src/task-statistics.js';
import { visibleMembers } from './dashboard.js';

/** 采集器超过该时长未同步即提示，当天用量与日报可能不完整。 */
export const STALE_COLLECTOR_HOURS = 24;
/** 某项目占成员当天 Token 不低于该比例，且其中子 Agent 线程占比不低于 SUBAGENT_SHARE 时提示。 */
export const PROJECT_SHARE = 0.2;
export const SUBAGENT_SHARE = 0.5;
/** 缓存读取占当天总 Token 不低于该比例时提示：总 Token 会高估实际消耗。 */
export const CACHE_SHARE = 0.9;

export interface Overview {
  readonly date: string;
  readonly push: PushSchedule;
  readonly members: readonly { readonly id: string; readonly connected: boolean; readonly lastSyncAt: string | null }[];
  readonly monthSummary: {
    readonly month: string;
    readonly doneCount: number;
    readonly doneScoreSum: number;
    readonly members: readonly { readonly id: string; readonly doneCount: number; readonly doneScoreSum: number }[];
  };
  /** 按 采集风险 → 成本 → 口径 → 待评估 排序。 */
  readonly attention: readonly AttentionItem[];
}

/** 团队总览补充数据：推送时间、采集接入状态与“需要关注”事项；成员范围与数据看板一致。 */
export class OverviewService {
  constructor(private readonly pool: ConnectionPool, private readonly now: () => Date = () => new Date(),private readonly gateway?:GatewayAttentionPort, private readonly schedule?: PushSchedulePort) {}

  async overview(actor: Actor): Promise<Overview> {
    return withOrgTransaction(this.pool, actor, async ({ client }) => {
      const now = this.now();
      const timezone = (await client.query<{ timezone: string }>('SELECT timezone FROM boss.orgs WHERE id = $1', [actor.orgId])).rows[0]!.timezone;
      const date = dayRange(now, timezone, 1).to;
      const visible = await visibleMembers(client, actor);
      const { attention, syncOf } = await computeAttention(client, { members: visible, date, timezone, now, viewerId: actor.memberId,gateway:this.gateway });
      const mRange = monthRangeOfDate(now, timezone, date);
      const mStats = await taskStatistics(client, visible.map(m => m.id), mRange.from, mRange.to, actor.memberId);
      const mByMember = new Map(mStats.members.map(row => [row.memberId, row]));
      return {
        date,
        push: await (this.schedule ? this.schedule(client, actor.memberId) : readPushSchedule(client)),
        members: visible.map(member => ({
          id: member.id,
          connected: syncOf.has(member.id),
          lastSyncAt: syncOf.get(member.id)?.toISOString() ?? null,
        })),
        monthSummary: {
          month: mRange.month,
          doneCount: mStats.total.doneCount,
          doneScoreSum: mStats.total.doneScoreSum,
          members: visible.map(member => ({
            id: member.id,
            doneCount: mByMember.get(member.id)?.doneCount ?? 0,
            doneScoreSum: mByMember.get(member.id)?.doneScoreSum ?? 0,
          })),
        },
        attention,
      };
    }, { isolationLevel: 'repeatable read', readOnly: true });
  }
}

/**
 * 在已设置组织上下文的事务内计算“需要关注”事项。
 * viewerId 为查看人：其本人私人任务计入待评估数；为空时（团队汇总推送）所有私人任务都不计入。
 */
export async function computeAttention(
  client: PoolClient,
  { members, date, timezone, now, viewerId,gateway }: { members: readonly { id: string; name: string }[]; date: string; timezone: string; now: Date; viewerId: string | null;gateway?:GatewayAttentionPort|undefined },
): Promise<{ attention: AttentionItem[]; syncOf: Map<string, Date | null> }> {
  const ids = members.map(member => member.id);
  const nameOf = new Map(members.map(member => [member.id, member.name]));

  const devices = (await client.query<{ member_id: string; last_sync_at: Date | null }>(
    `SELECT member_id, max(last_sync_at) AS last_sync_at FROM boss.devices
      WHERE member_id = ANY($1::uuid[]) AND revoked_at IS NULL GROUP BY member_id`, [ids])).rows;
  const syncOf = new Map(devices.map(row => [row.member_id, row.last_sync_at]));

  const usage = (await client.query<{ member_id: string; project: string; sub: boolean; total: string; cache_read: string }>(
    `SELECT r.member_id, s.project, s.parent_external_id IS NOT NULL AS sub,
            sum(r.input + r.output + r.cache_read + r.cache_write)::text AS total, sum(r.cache_read)::text AS cache_read
       FROM boss.usage_records r JOIN boss.ai_sessions s ON s.id = r.session_id
      WHERE r.member_id = ANY($1::uuid[])
        AND r.bucket_start >= ($2::date::timestamp AT TIME ZONE $3) AND r.bucket_start < (($2::date + 1)::timestamp AT TIME ZONE $3)
      GROUP BY 1, 2, 3`, [ids, date, timezone])).rows;

  const pending = (await client.query<{ count: number }>(
    `SELECT count(*)::int AS count FROM boss.tasks t LEFT JOIN boss.value_assessments a ON a.task_id = t.id
      WHERE t.member_id = ANY($1::uuid[]) AND t.local_date = $2::date AND a.task_id IS NULL AND (NOT t.private OR t.member_id = $3)`,
    [ids, date, viewerId])).rows[0]!.count;

  const attention: AttentionItem[] = [];
  if(gateway)attention.push(...await gateway.attention(client,ids,date,timezone));
  const nowMs = now.getTime();
  for (const member of members) {
    if (!syncOf.has(member.id)) continue;
    const last = syncOf.get(member.id) ?? null;
    const hours = last ? Math.floor((nowMs - last.getTime()) / 3_600_000) : null;
    if (hours === null || hours >= STALE_COLLECTOR_HOURS) {
      attention.push({ kind: 'collector', memberId: member.id, name: member.name, hours, lastSyncAt: last?.toISOString() ?? null });
    }
  }

  // 每位成员最多一条：取子 Agent Token 最多、且满足阈值的项目
  const perMember = new Map<string, { total: number; projects: Map<string, { total: number; sub: number }> }>();
  let teamTotal = 0;
  let teamCache = 0;
  for (const row of usage) {
    const total = Number(row.total);
    teamTotal += total;
    teamCache += Number(row.cache_read);
    const entry = perMember.get(row.member_id) ?? { total: 0, projects: new Map() };
    entry.total += total;
    const project = entry.projects.get(row.project) ?? { total: 0, sub: 0 };
    project.total += total;
    if (row.sub) project.sub += total;
    entry.projects.set(row.project, project);
    perMember.set(row.member_id, entry);
  }
  const costItems: { item: AttentionItem; tokens: number }[] = [];
  for (const [memberId, entry] of perMember) {
    const best = [...entry.projects.entries()]
      .filter(([, project]) => project.total / entry.total >= PROJECT_SHARE && project.sub / project.total >= SUBAGENT_SHARE)
      .sort((a, b) => b[1].sub - a[1].sub)[0];
    if (best) {
      costItems.push({
        tokens: best[1].sub,
        item: { kind: 'subagent', memberId, name: nameOf.get(memberId)!, project: best[0], share: best[1].total / entry.total, subShare: best[1].sub / best[1].total },
      });
    }
  }
  costItems.sort((a, b) => b.tokens - a.tokens);
  attention.push(...costItems.map(entry => entry.item));
  if (teamTotal > 0 && teamCache / teamTotal >= CACHE_SHARE) attention.push({ kind: 'cache', share: teamCache / teamTotal });
  if (pending > 0) attention.push({ kind: 'pending', count: pending });

  return { attention, syncOf };
}
