import type { GatewayAttentionPort } from '../../contracts/src/gateway-attention.js';
import { safeCostNumber } from '../../contracts/src/pricing.js';
import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { visibleMembers } from '../../analytics/src/dashboard.js';
import { buildAdminUrl } from '../../contracts/src/site.js';
import { computeAttention } from '../../analytics/src/overview.js';
import { reachFor, type Actor } from '../../authz/src/index.js';
import { localTime } from '../../contracts/src/attention.js';
import { gradeOf, type GradeBands, type ModelQuota } from '../../contracts/src/tasks.js';
import { assertUuid, withConnectionTransaction, withOrgTransaction, type ConnectionPool } from '../../database/src/transactions.js';
import { fail } from '../../iam/src/errors.js';
import { budgetAlertCard, teamDigestCard, testCard, type FeishuCard, type TeamSummary } from './cards.js';
import type { SendResult } from './feishu.js';
import { subtractWorkdays, type MemberBindings, type MemberDigestService } from './member-digests.js';
import type { WeeklyReviewService } from './weekly-review.js';
import { readPushSchedule, type PushSchedule } from './rules.js';

export interface PushChannel {
  send(card: unknown, context?: { readonly id: string; readonly recipient: string }): Promise<SendResult>;
}

export type RuleKind = 'member_digest' | 'team_digest' | 'weekly_review' | 'budget_alert' | 'collector_offline';
type OutboxKind = RuleKind | 'test';

export interface RuleView {
  readonly kind: RuleKind;
  readonly recipients: string;
  readonly cadence: 'daily' | 'next_day' | 'weekly' | 'realtime';
  readonly time: string | null;
  readonly weekday: number | null;
  readonly channel: 'feishu_dm' | 'feishu_group' | 'email';
  readonly enabled: boolean;
  /** on：到时发送；off：已停用；not_connected：渠道未接通；needs_limit：预算告警未设阈值。 */
  readonly state: 'on' | 'off' | 'not_connected' | 'needs_limit';
}

export interface OutboxView {
  readonly id: string;
  readonly kind: OutboxKind;
  readonly channel: 'feishu_group' | 'feishu_dm' | 'email';
  readonly title: string;
  readonly status: 'pending' | 'sent' | 'failed' | 'unknown';
  readonly attempts: number;
  readonly lastError: string | null;
  readonly createdAt: string;
  readonly sentAt: string | null;
}

export interface PushView {
  readonly timezone: string;
  readonly channels: { readonly feishuBot: boolean; readonly feishuApp: boolean; readonly cardCallbacks: boolean; readonly email: boolean };
  readonly rules: readonly RuleView[];
  readonly budget: { readonly limit: number | null };
  readonly llm?: ModelQuota;
  readonly outbox: readonly OutboxView[];
  readonly memberBindings?: MemberBindings;
  /** 下一次团队汇总将发送的内容（前一天）。 */
  readonly preview: TeamSummary;
}

export const MAX_ATTEMPTS = 5;
const RULE_ORDER: readonly RuleKind[] = ['member_digest', 'team_digest', 'weekly_review', 'budget_alert', 'collector_offline'];
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

const canManage = (actor: Actor) => reachFor(actor, 'boss.push.manage').kind === 'org';

/** 组织时区的当天日期与 HH:mm。 */
export function localClock(now: Date, timezone: string): { date: string; time: string; yesterday: string } {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(now);
  const part = (type: string) => parts.find(item => item.type === type)?.value ?? '';
  const date = `${part('year')}-${part('month')}-${part('day')}`;
  return { date, time: `${part('hour')}:${part('minute')}`, yesterday: new Date(Date.parse(`${date}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10) };
}

/** 在组织上下文内汇总某一天：全组织在职成员，私人任务不计入。 */
export async function teamSummary(client: PoolClient, date: string, timezone: string, now: Date, actor?: Actor,gateway?:GatewayAttentionPort): Promise<TeamSummary> {
  const members = actor ? await visibleMembers(client, actor) : (await client.query<{ id: string; name: string }>("SELECT id, name FROM boss.members WHERE status = 'active' ORDER BY created_at, id")).rows;
  const ids = members.map(member => member.id);
  const usage = new Map((await client.query<{ member_id: string; tokens: string; cost: string;sample:boolean;configured:boolean }>(
    `SELECT member_id, sum(input + output + cache_read + cache_write)::text AS tokens, sum(cost_minor)::text AS cost,bool_or(price_sample) AS sample,bool_or(NOT price_sample) AS configured
       FROM boss.usage_daily WHERE local_date = $1::date AND member_id = ANY($2::uuid[]) GROUP BY member_id`, [date, ids])).rows.map(row => [row.member_id, row]));
  const tasks = (await client.query<{ member_id: string; status: string; type: string | null; score: number | null; grade_bands: GradeBands | null }>(
    `SELECT t.member_id, t.status, t.type, coalesce(a.reviewed_score, a.score) AS score, a.grade_bands
       FROM boss.tasks t JOIN boss.members m ON m.org_id = t.org_id AND m.id = t.member_id AND m.status = 'active'
       LEFT JOIN boss.value_assessments a ON a.task_id = t.id
      WHERE t.local_date = $1::date AND NOT t.private AND t.member_id = ANY($2::uuid[])`, [date, ids])).rows;
  const grades = { A: 0, B: 0, C: 0, D: 0, pending: 0 };
  for (const task of tasks) {
    if (task.score === null) grades.pending += 1;
    else grades[gradeOf(task.score, task.grade_bands ?? undefined)] += 1;
  }
  const average = (scores: number[]) => (scores.length ? Math.round(scores.reduce((sum, value) => sum + value, 0) / scores.length) : null);
  const isWorkDone = (task: { status: string; type: string | null }) => task.status === 'done' && task.type !== '个人与行政';
  const rows = members.map(member => {
    const own = tasks.filter(task => task.member_id === member.id);
    const workDone = own.filter(isWorkDone);
    const scoreSum = workDone.reduce((sum, task) => sum + (task.score ?? 0), 0);
    return {
      name: member.name, tokens: Number(usage.get(member.id)?.tokens ?? 0), cost: safeCostNumber(usage.get(member.id)?.cost ?? 0),
      tasks: own.length, doneTasks: workDone.length, scoreSum,
      average: average(workDone.flatMap(task => (task.score === null ? [] : [task.score]))),
    };
  }).filter(row => row.tokens > 0 || row.tasks > 0)
    .sort((a, b) => b.scoreSum - a.scoreSum || (b.average ?? -1) - (a.average ?? -1) || b.cost - a.cost || a.name.localeCompare(b.name));
  const { attention } = await computeAttention(client, { members, date, timezone, now, viewerId: null,gateway });
  const sample=!usage.size||[...usage.values()].some(row=>row.sample);const configured=[...usage.values()].some(row=>row.configured);
  const allWorkDone = tasks.filter(isWorkDone);
  return {
    pricing:{sample,...(sample&&configured?{mixed:true}:{})},
    date, timezone, attention, grades, members: rows,
    totals: {
      tokens: rows.reduce((sum, row) => sum + row.tokens, 0), cost: safeCostNumber(rows.reduce((sum, row) => sum + row.cost, 0)),
      tasks: tasks.length, doneTasks: allWorkDone.length, scoreSum: allWorkDone.reduce((sum, task) => sum + (task.score ?? 0), 0),
      average: average(allWorkDone.flatMap(task => (task.score === null ? [] : [task.score]))),
    },
  };
}

async function timezoneOf(client: PoolClient, orgId: string): Promise<string> {
  return (await client.query<{ timezone: string }>('SELECT timezone FROM boss.orgs WHERE id = $1', [orgId])).rows[0]?.timezone ?? 'Asia/Shanghai';
}

async function enqueue(client: PoolClient, orgId: string, now: Date, item: { kind: OutboxKind; key: string; title: string; card: FeishuCard; createdBy?: string }): Promise<string | null> {
  const { rows } = await client.query<{ id: string }>(
    `INSERT INTO boss.push_outbox (org_id, kind, dedupe_key, channel, title, payload, created_by, created_at, next_attempt_at)
     VALUES ($1, $2, $3, 'feishu_group', $4, $5, $6, $7, $7) ON CONFLICT (org_id, dedupe_key) DO NOTHING RETURNING id`,
    [orgId, item.kind, item.key, item.title.slice(0, 200), JSON.stringify(item.card), item.createdBy ?? null, now]);
  return rows[0]?.id ?? null;
}

/**
 * 发送到期消息。先把待发消息标记为“未知”并提交，再发送，最后写结果：
 * 进程在发送途中退出时消息停在“未知”，不会被自动重发。
 */
export async function deliverDue(pool: ConnectionPool, orgId: string, channel: PushChannel, now: Date, only?: string, privateChannel?: {
  readonly appId: string;
  readonly refresh: (client: PoolClient, id: string, now: Date) => Promise<{ readonly card: unknown; readonly title: string }>;
}, weeklyReview?: WeeklyReviewService): Promise<number> {
  assertUuid(orgId, 'orgId');
  const connection = await pool.connect();
  let destroy = true;
  let locked = false;
  // 同一连接持有会话锁，并在每次认领/回写时独立提交事务，避免连接池内嵌套申请。
  const pinned = new Proxy(connection, { get(target, key) {
    if (key === 'release') return (failed?: boolean | Error) => { if (failed) destroy = true; };
    const value: unknown = Reflect.get(target, key, target);
    return typeof value === 'function' ? value.bind(target) : value;
  } });
  const scopedPool: ConnectionPool = { connect: async () => pinned };
  try {
    locked = (await connection.query<{ acquired: boolean }>(
      "SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS acquired", [`push.delivery:${orgId}`])).rows[0]!.acquired;
    destroy = false;
    if (!locked) return 0;
    let delivered = 0;
    for (; delivered < 10; delivered += 1) {
      // 显式物化候选行，防止带锁的 LIMIT 子查询被执行计划重复扫描而认领多条。
      const claimed = await withOrgTransaction(scopedPool, { orgId }, async ({ client }) => {
        const orgTimezone = privateChannel ? await timezoneOf(client, orgId) : 'Asia/Shanghai';
        const offlineCutoff = subtractWorkdays(now, 2, orgTimezone);
        const rows = (await client.query<{ id: string; payload: unknown; attempts: number; recipient: string | null }>(
    `WITH candidate AS MATERIALIZED (
        SELECT o.id FROM boss.push_outbox o
         WHERE o.status = 'pending' AND o.next_attempt_at <= $1 AND o.channel = $3 AND ($2::uuid IS NULL OR o.id = $2)
           AND (o.kind = 'test' OR EXISTS (
             SELECT 1 FROM boss.push_rules r WHERE r.kind = o.kind AND r.channel = o.channel AND r.enabled
           ))
           AND ($3 = 'feishu_group' OR ($3 = 'feishu_dm' AND o.recipient_app_id = $4 AND (
             (o.kind = 'member_digest' AND EXISTS (
               SELECT 1 FROM boss.members m
                 JOIN boss.member_channels c ON c.org_id = m.org_id AND c.member_id = m.id AND c.channel = 'feishu_dm'
                 JOIN boss.daily_digests d ON d.org_id = m.org_id AND d.member_id = m.id AND d.status = 'draft'
                 JOIN boss.orgs g ON g.id = m.org_id
                WHERE m.id = o.recipient_member_id AND m.status = 'active' AND m.kind = 'human'
                  AND c.app_id = $4 AND c.external_user_id = o.recipient AND c.verified_at IS NOT NULL AND lower(c.email) = lower(m.email)
                  AND d.local_date = ($1::timestamptz AT TIME ZONE g.timezone)::date
                  AND o.dedupe_key = 'member_digest:' || d.local_date::text || ':' || m.id::text
             ))
             OR (o.kind = 'collector_offline' AND EXISTS (
               SELECT 1 FROM boss.members m
                 JOIN boss.member_channels c ON c.org_id = m.org_id AND c.member_id = m.id AND c.channel = 'feishu_dm'
                 JOIN boss.devices d ON d.org_id = m.org_id AND d.member_id = m.id AND d.revoked_at IS NULL
                WHERE m.id = o.recipient_member_id AND m.status = 'active' AND m.kind = 'human'
                  AND c.app_id = $4 AND c.external_user_id = o.recipient AND c.verified_at IS NOT NULL AND lower(c.email) = lower(m.email)
                GROUP BY m.id
               HAVING max(coalesce(d.heartbeat_at, d.last_seen_at, d.last_sync_at, d.created_at)) < $5
             ))
           )) OR ($3 = 'email' AND o.kind = 'weekly_review' AND EXISTS (
             SELECT 1 FROM boss.members m
              WHERE m.id = o.recipient_member_id AND m.status = 'active' AND m.kind = 'human'
                AND lower(m.email) = o.recipient
                AND EXISTS (SELECT 1 FROM boss.grants a WHERE a.org_id = m.org_id AND a.member_id = m.id
                  AND a.role_code = 'boss' AND a.scope_kind = 'org' AND a.revoked_at IS NULL AND (a.valid_until IS NULL OR a.valid_until > $1))
           )))
           AND (o.kind <> 'budget_alert' OR EXISTS (
             SELECT 1 FROM boss.usage_daily u
               JOIN boss.members m ON m.id = u.member_id AND m.org_id = u.org_id
               JOIN boss.budget_policies p ON p.org_id = u.org_id
               JOIN boss.orgs g ON g.id = u.org_id
              WHERE m.status = 'active' AND p.member_daily_cost_limit_minor IS NOT NULL
                AND u.local_date = ($1::timestamptz AT TIME ZONE g.timezone)::date
                AND o.dedupe_key = 'budget_alert:' || u.local_date::text || ':' || m.id::text
              GROUP BY m.id, p.member_daily_cost_limit_minor
             HAVING sum(u.cost_minor) > p.member_daily_cost_limit_minor
           ))
         ORDER BY o.next_attempt_at, o.id LIMIT 1 FOR UPDATE OF o SKIP LOCKED
      )
      UPDATE boss.push_outbox AS target SET status = 'unknown', attempts = target.attempts + 1, last_error = '发送中'
        FROM candidate WHERE target.id = candidate.id
      RETURNING target.id, target.payload, target.attempts, target.recipient`, [now, only ?? null, weeklyReview ? 'email' : privateChannel ? 'feishu_dm' : 'feishu_group', privateChannel?.appId ?? null, offlineCutoff])).rows;
        if (rows[0] && (privateChannel || weeklyReview)) {
          const fresh = privateChannel ? await privateChannel.refresh(client, rows[0].id, now) : await weeklyReview!.refresh(client, rows[0].id);
          rows[0].payload = fresh.card;
          await client.query('UPDATE boss.push_outbox SET payload = $2, title = $3 WHERE id = $1', [rows[0].id, JSON.stringify(fresh.card), fresh.title.slice(0, 200)]);
        }
        return rows;
      });
      const row = claimed[0];
      if (!row) break;
      let result: SendResult;
      try {
        result = await channel.send(row.payload, { id: row.id, recipient: row.recipient ?? '' });
      } catch {
        result = { status: 'unknown', error: '发送异常，需确认消息是否已送达' };
      }
      await withOrgTransaction(scopedPool, { orgId }, async ({ client }) => {
        if (result.status === 'sent') {
          await client.query("UPDATE boss.push_outbox SET status = 'sent', sent_at = $2, last_error = NULL, external_message_id = $3 WHERE id = $1", [row.id, now, result.externalMessageId ?? null]);
        } else if (result.status === 'retry' && row.attempts < MAX_ATTEMPTS) {
          // 指数退避：2、4、8、16 分钟
          await client.query("UPDATE boss.push_outbox SET status = 'pending', next_attempt_at = $2, last_error = $3 WHERE id = $1",
            [row.id, new Date(now.getTime() + 2 ** row.attempts * 60_000), result.error.slice(0, 300)]);
        } else {
          await client.query('UPDATE boss.push_outbox SET status = $2, last_error = $3 WHERE id = $1',
            [row.id, result.status === 'unknown' ? 'unknown' : 'failed', result.error.slice(0, 300)]);
        }
      });
    }
    return delivered;
  } finally {
    if (locked) {
      try {
        const result = await connection.query<{ released: boolean }>(
          "SELECT pg_advisory_unlock(hashtextextended($1, 0)) AS released", [`push.delivery:${orgId}`]);
        if (!result.rows[0]?.released) destroy = true;
      } catch { destroy = true; }
    }
    connection.release(destroy);
  }
}

/** 与人工重发共用同一把组织锁，避免把正在发送的 unknown 消息再次入队。 */
async function takeDeliveryLock(client: PoolClient, orgId: string): Promise<boolean> {
  return (await client.query<{ acquired: boolean }>(
    "SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS acquired", [`push.delivery:${orgId}`])).rows[0]!.acquired;
}

/**
 * 每分钟一轮：到点的团队汇总（前一天）与超阈值的预算告警写入发件箱，再发送到期消息。
 * 渠道未接通时不写入发件箱，避免接通后补发积压的旧消息。
 */
export async function runPushCycle(pool: ConnectionPool, channel: PushChannel | null, appUrl: string | null, now: Date = new Date(), memberDigests?: MemberDigestService | null, weeklyReview?: WeeklyReviewService | null, gateway?: GatewayAttentionPort, adminPath?: () => Promise<string>): Promise<{ queued: number; delivered: number }> {
  if (!channel && !memberDigests && !weeklyReview) return { queued: 0, delivered: 0 };
  const siteUrl = appUrl ? buildAdminUrl(appUrl, adminPath ? await adminPath() : '/', '') : null;
  const orgs = await withConnectionTransaction(pool, async client =>
    (await client.query<{ id: string; timezone: string }>('SELECT id, timezone FROM boss_meta.org_schedules()')).rows);
  let queued = 0;
  let delivered = 0;
  for (const org of orgs) {
    if (channel) queued += await withOrgTransaction(pool, { orgId: org.id }, async ({ client }) => {
      let count = 0;
      const clock = localClock(now, org.timezone);
      const rules = new Map((await client.query<{ kind: RuleKind; enabled: boolean; time: string | null }>(
        "SELECT kind, enabled, to_char(local_time, 'HH24:MI') AS time FROM boss.push_rules")).rows.map(row => [row.kind, row]));
      const team = rules.get('team_digest');
      if (team?.enabled && team.time && clock.time >= team.time) {
        const key = `team_digest:${clock.yesterday}`;
        const exists = (await client.query('SELECT 1 FROM boss.push_outbox WHERE dedupe_key = $1', [key])).rowCount;
        if (!exists) {
          const summary = await teamSummary(client, clock.yesterday, org.timezone, now,undefined,gateway);
          if (summary.members.length) {
            const card = teamDigestCard(summary, siteUrl ? `${siteUrl}/overview` : null);
            if (await enqueue(client, org.id, now, { kind: 'team_digest', key, title: card.header.title.content, card })) count += 1;
          }
        }
      }
      const budget = rules.get('budget_alert');
      const limit = (await client.query<{ limit: string | null }>('SELECT member_daily_cost_limit_minor::text AS limit FROM boss.budget_policies')).rows[0]?.limit;
      if (budget?.enabled && limit) {
        const over = (await client.query<{ id: string; name: string; cost: string;sample:boolean;configured:boolean }>(
          `SELECT m.id, m.name, sum(u.cost_minor)::text AS cost,bool_or(u.price_sample) AS sample,bool_or(NOT u.price_sample) AS configured FROM boss.usage_daily u JOIN boss.members m ON m.id = u.member_id
            WHERE u.local_date = $1::date AND m.status = 'active' GROUP BY m.id, m.name HAVING sum(u.cost_minor) > $2`, [clock.date, limit])).rows;
        for (const member of over) {
          const card = budgetAlertCard({ name: member.name, date: clock.date, cost: safeCostNumber(member.cost), limit: safeCostNumber(limit),pricing:{sample:member.sample,...(member.sample&&member.configured?{mixed:true}:{})} }, siteUrl ? `${siteUrl}/dashboard` : null);
          if (await enqueue(client, org.id, now, { kind: 'budget_alert', key: `budget_alert:${clock.date}:${member.id}`, title: card.header.title.content, card })) count += 1;
        }
      }
      return count;
    });
    if (memberDigests) queued += await withOrgTransaction(pool, { orgId: org.id }, async ({ client }) => (
      await memberDigests.enqueue(client, org.id, now, siteUrl) + await memberDigests.enqueueCollectorOffline(client, org.id, now, siteUrl)
    ));
    if (weeklyReview) queued += await withOrgTransaction(pool, { orgId: org.id }, ({ client }) => weeklyReview.enqueue(client, org.id, now));
    if (channel) delivered += await deliverDue(pool, org.id, channel, now);
    if (memberDigests) delivered += await deliverDue(pool, org.id, memberDigests.app, now, undefined, {
      appId: memberDigests.app.appId, refresh: (client, id, at) => memberDigests.refresh(client, id, at, siteUrl),
    });
    if (weeklyReview) delivered += await deliverDue(pool, org.id, weeklyReview.mail, now, undefined, undefined, weeklyReview);
  }
  return { queued, delivered };
}

/** “推送与总结”页：查看与修改规则、预算阈值、发送测试、重发失败消息。只有系统管理员可用。 */
export class PushService {
  constructor(
    private readonly pool: ConnectionPool,
    private readonly channel: PushChannel | null,
    private readonly appUrl: string | null = null,
    private readonly now: () => Date = () => new Date(),
    private readonly memberDigests: MemberDigestService | null = null,
    private readonly weeklyReview: WeeklyReviewService | null = null,
    private readonly gateway?:GatewayAttentionPort,
    private readonly modelQuota?: (client: PoolClient, orgId: string) => Promise<ModelQuota>,
    private readonly adminPath?: () => Promise<string>,
  ) {}

  async schedule(client: PoolClient, memberId: string): Promise<PushSchedule> {
    return { ...await readPushSchedule(client),
      delivery: !this.memberDigests ? 'not_connected' : await this.memberDigests.isBound(client, memberId) ? 'connected' : 'not_bound',
      teamDelivery: this.channel ? 'connected' : 'not_connected',
    };
  }

  async view(actor: Actor): Promise<PushView> {
    if (!canManage(actor)) throw fail('FORBIDDEN');
    return withOrgTransaction(this.pool, actor, async ({ client }) => {
      const timezone = await timezoneOf(client, actor.orgId);
      const limit = (await client.query<{ limit: string | null }>('SELECT member_daily_cost_limit_minor::text AS limit FROM boss.budget_policies')).rows[0]?.limit ?? null;
      const rules = (await client.query<Omit<RuleView, 'state'>>(
        "SELECT kind, recipients, cadence, to_char(local_time, 'HH24:MI') AS time, weekday, channel, enabled FROM boss.push_rules")).rows
        .sort((a, b) => RULE_ORDER.indexOf(a.kind) - RULE_ORDER.indexOf(b.kind))
        .map(rule => ({
          ...rule,
          state: !(rule.channel === 'feishu_group' ? this.channel : rule.channel === 'feishu_dm' ? this.memberDigests : this.weeklyReview) ? 'not_connected' as const
            : !rule.enabled ? 'off' as const : rule.kind === 'budget_alert' && !limit ? 'needs_limit' as const : 'on' as const,
        }));
      const outbox = (await client.query<{ id: string; kind: OutboxKind; channel: OutboxView['channel']; title: string; status: OutboxView['status']; attempts: number; last_error: string | null; created_at: Date; sent_at: Date | null }>(
        'SELECT id, kind, channel, title, status, attempts, last_error, created_at, sent_at FROM boss.push_outbox ORDER BY created_at DESC LIMIT 20')).rows;
      return {
        timezone,
        channels: { feishuBot: Boolean(this.channel), feishuApp: Boolean(this.memberDigests), cardCallbacks: this.memberDigests?.callbacksEnabled(actor.orgId) ?? false, email: Boolean(this.weeklyReview) },
        rules,
        budget: { limit: limit === null ? null : Number(limit) },
        ...(this.modelQuota ? { llm: await this.modelQuota(client, actor.orgId) } : {}),
        outbox: outbox.map(row => ({
          id: row.id, kind: row.kind, channel: row.channel, title: row.title, status: row.status, attempts: row.attempts, lastError: row.last_error,
          createdAt: row.created_at.toISOString(), sentAt: row.sent_at?.toISOString() ?? null,
        })),
        ...(this.memberDigests ? { memberBindings: await this.memberDigests.bindings(client) } : {}),
        preview: await teamSummary(client, localClock(this.now(), timezone).yesterday, timezone, this.now(), actor,this.gateway),
      };
    }, { isolationLevel: 'repeatable read' });
  }

  async updateRule(actor: Actor, kind: string, input: { enabled?: boolean | undefined; time?: string | undefined }): Promise<void> {
    if (!canManage(actor)) throw fail('FORBIDDEN');
    if (!RULE_ORDER.includes(kind as RuleKind)) throw fail('NOT_FOUND');
    if (input.time !== undefined && !TIME.test(input.time)) throw fail('VALIDATION', [{ path: 'time', message: 'INVALID_TIME' }]);
    await withOrgTransaction(this.pool, actor, async ({ client }) => {
      const rule = (await client.query<{ cadence: string }>('SELECT cadence FROM boss.push_rules WHERE kind = $1', [kind])).rows[0];
      if (!rule) throw fail('NOT_FOUND');
      if (input.time !== undefined && rule.cadence === 'realtime') throw fail('VALIDATION', [{ path: 'time', message: 'REALTIME_RULE' }]);
      await client.query('UPDATE boss.push_rules SET enabled = coalesce($2, enabled), local_time = coalesce($3::time, local_time), updated_at = now() WHERE kind = $1',
        [kind, input.enabled ?? null, input.time ?? null]);
      await audit(client, actor, 'push.rule.updated', { kind, ...input });
    });
  }

  async setBudget(actor: Actor, limit: number | null): Promise<void> {
    if (!canManage(actor)) throw fail('FORBIDDEN');
    if (limit !== null && (!Number.isInteger(limit) || limit <= 0)) throw fail('VALIDATION', [{ path: 'limit', message: 'INVALID_LIMIT' }]);
    await withOrgTransaction(this.pool, actor, async ({ client }) => {
      await client.query(
        `INSERT INTO boss.budget_policies (org_id, member_daily_cost_limit_minor, updated_by) VALUES ($1, $2, $3)
         ON CONFLICT (org_id) DO UPDATE SET member_daily_cost_limit_minor = EXCLUDED.member_daily_cost_limit_minor, updated_by = EXCLUDED.updated_by, updated_at = now()`,
        [actor.orgId, limit, actor.memberId]);
      await audit(client, actor, 'push.budget.updated', { limit });
    });
  }

  /** 立即向群机器人发送一条测试消息，返回发送结果。 */
  async sendTest(actor: Actor): Promise<OutboxView> {
    if (!canManage(actor)) throw fail('FORBIDDEN');
    if (!this.channel) throw fail('CHANNEL_NOT_CONFIGURED');
    const siteUrl = this.appUrl ? buildAdminUrl(this.appUrl, this.adminPath ? await this.adminPath() : '/', '') : null;
    const id = await withOrgTransaction(this.pool, actor, async ({ client }) => {
      const timezone = await timezoneOf(client, actor.orgId);
      const name = (await client.query<{ name: string }>('SELECT name FROM boss.members WHERE id = $1', [actor.memberId])).rows[0]!.name;
      const card = testCard(name, localTime(this.now().toISOString(), timezone), siteUrl);
      await audit(client, actor, 'push.test.sent', {});
      return (await enqueue(client, actor.orgId, this.now(), { kind: 'test', key: `test:${randomUUID()}`, title: card.header.title.content, card, createdBy: actor.memberId }))!;
    });
    await deliverDue(this.pool, actor.orgId, this.channel, this.now(), id);
    return this.outboxItem(actor, id);
  }

  /** 人工重发：只用于失败或结果未知的消息，确认对方没有收到后再操作。 */
  async retry(actor: Actor, id: string): Promise<OutboxView> {
    if (!canManage(actor)) throw fail('FORBIDDEN');
    const target = await withOrgTransaction(this.pool, actor, async ({ client }) => {
      const row = (await client.query<{ status: string; channel: string; recipient_app_id: string | null }>(
        'SELECT status, channel, recipient_app_id FROM boss.push_outbox WHERE id = $1 FOR UPDATE', [id])).rows[0];
      if (!row) throw fail('NOT_FOUND');
      if (!await takeDeliveryLock(client, actor.orgId)) throw fail('PUSH_NOT_RETRYABLE');
      if (row.status !== 'failed' && row.status !== 'unknown') throw fail('PUSH_NOT_RETRYABLE');
      const privateTarget = row.channel === 'feishu_dm' ? this.memberDigests : null;
      const emailTarget = row.channel === 'email' ? this.weeklyReview : null;
      if (row.channel === 'feishu_group' ? !this.channel : row.channel === 'email' ? !emailTarget : !privateTarget || row.recipient_app_id !== privateTarget.app.appId) throw fail('CHANNEL_NOT_CONFIGURED');
      await client.query("UPDATE boss.push_outbox SET status = 'pending', attempts = 0, next_attempt_at = $2 WHERE id = $1", [id, this.now()]);
      await audit(client, actor, 'push.outbox.retried', { id });
      return { privateTarget, emailTarget };
    });
    const siteUrl = this.appUrl ? buildAdminUrl(this.appUrl, this.adminPath ? await this.adminPath() : '/', '') : null;
    await deliverDue(this.pool, actor.orgId, target.privateTarget?.app ?? target.emailTarget?.mail ?? this.channel!, this.now(), id, target.privateTarget ? {
      appId: target.privateTarget.app.appId, refresh: (client, outboxId, at) => target.privateTarget!.refresh(client, outboxId, at, siteUrl),
    } : undefined, target.emailTarget ?? undefined);
    return this.outboxItem(actor, id);
  }

  async syncMembers(actor: Actor): Promise<MemberBindings> {
    if (!canManage(actor)) throw fail('FORBIDDEN');
    if (!this.memberDigests) throw fail('CHANNEL_NOT_CONFIGURED');
    return this.memberDigests.sync(actor);
  }

  private async outboxItem(actor: Actor, id: string): Promise<OutboxView> {
    return withOrgTransaction(this.pool, actor, async ({ client }) => {
      const row = (await client.query<{ kind: OutboxKind; channel: OutboxView['channel']; title: string; status: OutboxView['status']; attempts: number; last_error: string | null; created_at: Date; sent_at: Date | null }>(
        'SELECT kind, channel, title, status, attempts, last_error, created_at, sent_at FROM boss.push_outbox WHERE id = $1', [id])).rows[0]!;
      return { id, kind: row.kind, channel: row.channel, title: row.title, status: row.status, attempts: row.attempts, lastError: row.last_error, createdAt: row.created_at.toISOString(), sentAt: row.sent_at?.toISOString() ?? null };
    });
  }
}

async function audit(client: PoolClient, actor: Actor, action: string, detail: Record<string, unknown>) {
  await client.query("INSERT INTO boss.audit_events (org_id, actor_member_id, action, target_kind, detail) VALUES ($1, $2, $3, 'push', $4)",
    [actor.orgId, actor.memberId, action, JSON.stringify(detail)]);
}
