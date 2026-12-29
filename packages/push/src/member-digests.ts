import { randomUUID } from 'node:crypto';
import type { DigestCardSnapshot } from '../../contracts/src/digest-cards.js';
import type { PoolClient } from 'pg';
import { reachFor, type Actor } from '../../authz/src/index.js';
import { todoSchema } from '../../contracts/src/tasks.js';
import { withOrgTransaction, type ConnectionPool } from '../../database/src/transactions.js';
import { fail } from '../../iam/src/errors.js';
import { collectorOfflineCard, memberDigestCard } from './cards.js';
import { FeishuAppError } from './feishu-app.js';
import { localClock, type PushChannel } from './service.js';

export interface PrivateChannel extends PushChannel {
  readonly appId: string;
  lookupEmails(emails: readonly string[]): Promise<ReadonlyMap<string, string>>;
}
export interface MemberBindings {
  readonly total: number;
  readonly bound: number;
  readonly members: readonly { readonly id: string; readonly name: string; readonly state: 'bound' | 'missing_email' | 'not_found' | 'not_synced' }[];
}

interface DigestMember { readonly name: string; readonly todo: unknown; readonly todo_edited: boolean }
interface DigestTask { readonly title: string; readonly status: string; readonly type?: string | null; readonly score?: number | null; readonly private: boolean }
export interface DigestCardStats { readonly doneCount: number; readonly doneScoreSum: number; readonly monthDoneCount: number; readonly monthDoneScoreSum: number }

/** 读取单个成员当日及本月截至当日的工作完成任务数与总分（排除私人与「个人与行政」），供私聊卡片发送与交互回调共用。 */
export async function readMemberCardStats(client: PoolClient, memberId: string, date: string): Promise<DigestCardStats> {
  const monthStart = `${date.slice(0, 7)}-01`;
  const row = (await client.query<{
    done_count: number; done_score_sum: string; month_done_count: number; month_done_score_sum: string;
  }>(
    `SELECT count(*) FILTER (WHERE t.local_date = $3::date)::int AS done_count,
            coalesce(sum(coalesce(a.reviewed_score, a.score)) FILTER (WHERE t.local_date = $3::date), 0)::text AS done_score_sum,
            count(*)::int AS month_done_count,
            coalesce(sum(coalesce(a.reviewed_score, a.score)), 0)::text AS month_done_score_sum
       FROM boss.tasks t LEFT JOIN boss.value_assessments a ON a.task_id = t.id
      WHERE t.member_id = $1 AND t.local_date BETWEEN $2::date AND $3::date
        AND NOT t.private AND t.status = 'done' AND coalesce(t.type, '') <> '个人与行政'`,
    [memberId, monthStart, date])).rows[0];
  return {
    doneCount: row?.done_count ?? 0,
    doneScoreSum: Number(row?.done_score_sum ?? 0),
    monthDoneCount: row?.month_done_count ?? 0,
    monthDoneScoreSum: Number(row?.month_done_score_sum ?? 0),
  };
}

function computeDayStats(tasks: readonly DigestTask[]) {
  const workDone = tasks.filter(task => !task.private && task.status === 'done' && task.type !== '个人与行政');
  return {
    doneCount: workDone.length,
    doneScoreSum: workDone.reduce((sum, task) => sum + (task.score ?? 0), 0),
  };
}

function currentCard(member: DigestMember, tasks: readonly DigestTask[], date: string, appUrl: string | null, stats?: DigestCardStats) {
  const pick = (status: string) => tasks.filter(task => !task.private && task.status === status).slice(0, 5).map(task => task.title);
  const todo = todoSchema.safeParse(member.todo);
  const hasPrivate = tasks.some(task => task.private);
  const edited = member.todo_edited && !hasPrivate && todo.success;
  return memberDigestCard({ name: member.name, date,
    done: edited && todo.success ? todo.data.done.map(item => item.text) : pick('done'),
    doing: edited && todo.success ? todo.data.doing.map(item => item.text) : pick('doing'),
    next: hasPrivate ? [] : todo.success ? todo.data.next.map(item => item.text) : [],
    ...(stats ? { stats } : {}) }, appUrl ? `${appUrl}/digest` : null);
}

function isWorkday(date: string): boolean {
  const day = new Date(`${date}T00:00:00Z`).getUTCDay();
  return day >= 1 && day <= 5;
}

/** 从给定 UTC 时刻按工作日往回倒推 N 个工作日（跳过周六周日）。 */
export function subtractWorkdays(now: Date, workdays: number, timezone: string): Date {
  let cursor = new Date(now.getTime());
  let remaining = workdays;
  while (remaining > 0) {
    cursor = new Date(cursor.getTime() - 86_400_000);
    const localDate = localClock(cursor, timezone).date;
    if (isWorkday(localDate)) remaining -= 1;
  }
  return cursor;
}

export interface DigestCardReader {
  readonly orgId: string;
  read(client: PoolClient, actor: Actor, date: string): Promise<DigestCardSnapshot>;
}

/** 组织内员工绑定与私聊入队；成员邮箱变更或应用切换后，旧绑定不再生效。 */
export class MemberDigestService {
  constructor(private readonly pool: ConnectionPool, readonly app: PrivateChannel, private readonly cards?: DigestCardReader) {}

  callbacksEnabled(orgId: string): boolean { return this.cards?.orgId === orgId; }

  private async card(client: PoolClient, orgId: string, memberId: string, date: string, id: string, member: DigestMember, tasks: readonly DigestTask[], appUrl: string | null, monthMap?: ReadonlyMap<string, { doneCount: number; doneScoreSum: number }>) {
    const day = computeDayStats(tasks);
    const month = monthMap ? (monthMap.get(memberId) ?? { doneCount: 0, doneScoreSum: 0 }) : undefined;
    const stats: DigestCardStats | undefined = month ? { ...day, monthDoneCount: month.doneCount, monthDoneScoreSum: month.doneScoreSum } : undefined;
    if (!this.cards || !this.callbacksEnabled(orgId)) return currentCard(member, tasks, date, appUrl, stats);
    const snapshot = await this.cards.read(client, { orgId, memberId, departmentId: null, grants: [] }, date);
    return memberDigestCard({ name: member.name, date, done: snapshot.todo.done.map(item => item.text), doing: snapshot.todo.doing.map(item => item.text), next: snapshot.todo.next.map(item => item.text), ...(stats ? { stats } : {}) }, appUrl ? `${appUrl}/digest` : null, { outboxId: id, snapshot });
  }

  private async monthTotalsMap(client: PoolClient, memberIds: readonly string[], date: string): Promise<Map<string, { doneCount: number; doneScoreSum: number }>> {
    if (!memberIds.length) return new Map();
    const monthStart = `${date.slice(0, 7)}-01`;
    const rows = (await client.query<{ member_id: string; done_count: number; done_score_sum: string }>(
      `SELECT t.member_id, count(*)::int AS done_count, coalesce(sum(coalesce(a.reviewed_score, a.score)), 0)::text AS done_score_sum
         FROM boss.tasks t LEFT JOIN boss.value_assessments a ON a.task_id = t.id
        WHERE t.member_id = ANY($1::uuid[]) AND t.local_date BETWEEN $2::date AND $3::date
          AND NOT t.private AND t.status = 'done' AND coalesce(t.type, '') <> '个人与行政'
        GROUP BY t.member_id`,
      [memberIds, monthStart, date])).rows;
    return new Map(rows.map(row => [row.member_id, { doneCount: row.done_count, doneScoreSum: Number(row.done_score_sum) }]));
  }

  async isBound(client: PoolClient, memberId: string): Promise<boolean> {
    return Boolean((await client.query(`SELECT 1 FROM boss.members m JOIN boss.member_channels c ON c.org_id=m.org_id AND c.member_id=m.id
      WHERE m.id=$1 AND m.status='active' AND c.channel='feishu_dm' AND c.app_id=$2 AND c.external_user_id IS NOT NULL AND c.verified_at IS NOT NULL AND lower(c.email)=lower(m.email)`, [memberId, this.app.appId])).rowCount);
  }

  /** 每次发送与重试都重新读取草稿或设备离线状态，旧卡片快照不作为发送依据。 */
  async refresh(client: PoolClient, id: string, now: Date, appUrl: string | null) {
    const outbox = (await client.query<{ kind: string; recipient_member_id: string | null; recipient: string | null; recipient_app_id: string | null }>(
      "SELECT kind, recipient_member_id, recipient, recipient_app_id FROM boss.push_outbox WHERE id = $1 AND channel = 'feishu_dm'", [id])).rows[0];
    if (!outbox) throw fail('PUSH_NOT_RETRYABLE');
    if (outbox.kind === 'collector_offline') {
      const target = (await client.query<{ id: string; name: string; timezone: string }>(
        `SELECT m.id, m.name, g.timezone
           FROM boss.members m
           JOIN boss.orgs g ON g.id = m.org_id
           JOIN boss.member_channels c ON c.org_id = m.org_id AND c.member_id = m.id AND c.channel = 'feishu_dm'
          WHERE m.id = $1 AND m.status = 'active' AND c.app_id = $2 AND c.external_user_id = $3
            AND c.verified_at IS NOT NULL AND lower(c.email) = lower(m.email)`,
        [outbox.recipient_member_id, outbox.recipient_app_id, outbox.recipient])).rows[0];
      if (!target) throw fail('PUSH_NOT_RETRYABLE');
      const cutoff = subtractWorkdays(now, 2, target.timezone);
      const devices = (await client.query<{ name: string; latest: Date }>(
        'SELECT name, coalesce(heartbeat_at, last_seen_at, last_sync_at, created_at) AS latest FROM boss.devices WHERE member_id = $1 AND revoked_at IS NULL ORDER BY created_at',
        [target.id])).rows;
      if (!devices.length || devices.some(device => device.latest >= cutoff)) throw fail('PUSH_NOT_RETRYABLE');
      const clock = localClock(now, target.timezone);
      const card = collectorOfflineCard({ name: target.name, date: clock.date, devices: devices.map(device => device.name) }, appUrl ? `${appUrl}/collector` : null);
      return { card, title: `${target.name} · ${card.header.title.content}` };
    }
    const member = (await client.query<DigestMember & { id: string; org_id: string; date: string }>(
      `SELECT m.id, m.org_id, m.name, d.todo, d.todo_edited, d.local_date::text AS date
         FROM boss.push_outbox o
         JOIN boss.members m ON m.org_id = o.org_id AND m.id = o.recipient_member_id
         JOIN boss.orgs g ON g.id = m.org_id
         JOIN boss.daily_digests d ON d.org_id = m.org_id AND d.member_id = m.id AND d.status = 'draft'
         JOIN boss.member_channels c ON c.org_id = m.org_id AND c.member_id = m.id AND c.channel = 'feishu_dm'
        WHERE o.id = $1 AND o.kind = 'member_digest' AND o.channel = 'feishu_dm'
          AND m.status = 'active' AND c.app_id = o.recipient_app_id AND c.external_user_id = o.recipient
          AND c.verified_at IS NOT NULL AND lower(c.email) = lower(m.email)
          AND d.local_date = ($2::timestamptz AT TIME ZONE g.timezone)::date
          AND o.dedupe_key = 'member_digest:' || d.local_date::text || ':' || m.id::text`, [id, now])).rows[0];
    if (!member) throw fail('PUSH_NOT_RETRYABLE');
    const tasks = (await client.query<DigestTask>(
      `SELECT t.title, t.status, t.type, t.private, coalesce(a.reviewed_score, a.score) AS score
         FROM boss.tasks t LEFT JOIN boss.value_assessments a ON a.task_id = t.id
        WHERE t.member_id = $1 AND t.local_date = $2::date ORDER BY t.started_at, t.id`, [member.id, member.date])).rows;
    const monthMap = await this.monthTotalsMap(client, [member.id], member.date);
    const card = await this.card(client, member.org_id, member.id, member.date, id, member, tasks, appUrl, monthMap);
    return { card, title: `${member.name} · ${card.header.title.content}` };
  }

  async bindings(client: PoolClient): Promise<MemberBindings> {
    const valid = "c.app_id = $1 AND c.external_user_id IS NOT NULL AND c.verified_at IS NOT NULL AND lower(c.email) = lower(m.email)";
    const rows = (await client.query<{ id: string; name: string; email: string | null; valid: boolean | null; last_error: string | null; total: number; bound: number }>(
      `SELECT m.id, m.name, m.email, (${valid}) AS valid, c.last_error,
              count(*) OVER()::int AS total, count(*) FILTER (WHERE ${valid}) OVER()::int AS bound
         FROM boss.members m LEFT JOIN boss.member_channels c ON c.org_id = m.org_id AND c.member_id = m.id AND c.channel = 'feishu_dm'
        WHERE m.status = 'active' AND m.kind = 'human' ORDER BY m.name, m.id LIMIT 200`, [this.app.appId])).rows;
    return { total: rows[0]?.total ?? 0, bound: rows[0]?.bound ?? 0, members: rows.map(row => ({
      id: row.id, name: row.name,
      state: !row.email ? 'missing_email' : row.valid ? 'bound' : row.last_error === 'not_found' ? 'not_found' : 'not_synced',
    })) };
  }

  async sync(actor: Actor): Promise<MemberBindings> {
    if (reachFor(actor, 'boss.push.manage').kind !== 'org') throw fail('FORBIDDEN');
    const members = await withOrgTransaction(this.pool, actor, async ({ client }) => (await client.query<{ id: string; email: string | null }>(
      "SELECT id, lower(email) AS email FROM boss.members WHERE status = 'active' AND kind = 'human' ORDER BY id")).rows);
    let identities: ReadonlyMap<string, string>;
    try { identities = await this.app.lookupEmails(members.flatMap(member => member.email ? [member.email] : [])); }
    catch (error) { throw fail('CHANNEL_UNAVAILABLE', [{ path: 'feishu', message: error instanceof FeishuAppError ? error.message : '飞书成员同步失败' }]); }
    const updates = members.map(member => ({ id: member.id, email: member.email, external_id: member.email ? identities.get(member.email) ?? null : null,
      error: !member.email ? 'missing_email' : identities.has(member.email) ? null : 'not_found' }));
    return withOrgTransaction(this.pool, actor, async ({ client }) => {
      // 网络调用后在写入事务重新校验身份，过期响应不会覆盖已变更邮箱的成员。
      await client.query(
        `INSERT INTO boss.member_channels (org_id, member_id, channel, app_id, email, external_user_id, verified_at, checked_at, last_error)
         SELECT m.org_id, m.id, 'feishu_dm', $2, x.email, x.external_id, CASE WHEN x.external_id IS NOT NULL THEN now() END, now(), x.error
           FROM jsonb_to_recordset($1::jsonb) AS x(id uuid, email text, external_id text, error text)
           JOIN boss.members m ON m.id = x.id AND lower(m.email) IS NOT DISTINCT FROM x.email AND m.status = 'active' AND m.kind = 'human'
         ON CONFLICT (org_id, member_id, channel) DO UPDATE SET app_id = EXCLUDED.app_id, email = EXCLUDED.email,
           external_user_id = EXCLUDED.external_user_id, verified_at = EXCLUDED.verified_at, checked_at = EXCLUDED.checked_at, last_error = EXCLUDED.last_error`,
        [JSON.stringify(updates), this.app.appId]);
      await client.query(
        "INSERT INTO boss.audit_events (org_id, actor_member_id, action, target_kind, detail) VALUES ($1, $2, 'push.members.synced', 'push', $3)",
        [actor.orgId, actor.memberId, JSON.stringify({ checked: updates.length, matched: identities.size })]);
      return this.bindings(client);
    });
  }

  async enqueue(client: PoolClient, orgId: string, now: Date, appUrl: string | null): Promise<number> {
    const timezone = (await client.query<{ timezone: string }>('SELECT timezone FROM boss.orgs WHERE id = $1', [orgId])).rows[0]!.timezone;
    const clock = localClock(now, timezone);
    const rule = (await client.query<{ enabled: boolean; time: string }>(
      "SELECT enabled, to_char(local_time, 'HH24:MI') AS time FROM boss.push_rules WHERE kind = 'member_digest' AND channel = 'feishu_dm'")).rows[0];
    if (!rule?.enabled || clock.time < rule.time) return 0;
    const members = (await client.query<{ id: string; name: string; recipient: string; todo: unknown; todo_edited: boolean }>(
      `SELECT m.id, m.name, c.external_user_id AS recipient, d.todo, d.todo_edited
         FROM boss.members m JOIN boss.member_channels c ON c.org_id = m.org_id AND c.member_id = m.id AND c.channel = 'feishu_dm'
         JOIN boss.daily_digests d ON d.org_id = m.org_id AND d.member_id = m.id AND d.local_date = $1::date AND d.status = 'draft'
        WHERE m.kind = 'human' AND m.status = 'active' AND c.app_id = $2 AND c.external_user_id IS NOT NULL
          AND c.verified_at IS NOT NULL AND lower(c.email) = lower(m.email)
          AND EXISTS (SELECT 1 FROM boss.usage_daily u WHERE u.org_id = m.org_id AND u.member_id = m.id AND u.local_date = d.local_date AND u.input + u.output + u.cache_read + u.cache_write > 0)
          AND NOT EXISTS (SELECT 1 FROM boss.push_outbox o WHERE o.dedupe_key = 'member_digest:' || d.local_date::text || ':' || m.id::text)
        ORDER BY m.id LIMIT 200`, [clock.date, this.app.appId])).rows;
    if (!members.length) return 0;
    const tasks = (await client.query<DigestTask & { member_id: string }>(
      `SELECT t.member_id, t.title, t.status, t.type, t.private, coalesce(a.reviewed_score, a.score) AS score
         FROM boss.tasks t LEFT JOIN boss.value_assessments a ON a.task_id = t.id
        WHERE t.member_id = ANY($1::uuid[]) AND t.local_date = $2::date ORDER BY t.started_at, t.id`, [members.map(member => member.id), clock.date])).rows;
    const monthMap = await this.monthTotalsMap(client, members.map(member => member.id), clock.date);
    const payloads = [];
    for (const member of members) {
      const own = tasks.filter(task => task.member_id === member.id);
      const id = randomUUID();
      const card = await this.card(client, orgId, member.id, clock.date, id, member, own, appUrl, monthMap);
      payloads.push({ id, member_id: member.id, recipient: member.recipient, key: `member_digest:${clock.date}:${member.id}`, title: `${member.name} · ${card.header.title.content}`, card });
    }
    const inserted = await client.query(
      `INSERT INTO boss.push_outbox (id, org_id, kind, dedupe_key, channel, title, payload, created_at, next_attempt_at, recipient_member_id, recipient, recipient_app_id)
       SELECT x.id, $1, 'member_digest', x.key, 'feishu_dm', x.title, x.card, $3, $3, x.member_id, x.recipient, $4
         FROM jsonb_to_recordset($2::jsonb) AS x(id uuid, member_id uuid, recipient text, key text, title text, card jsonb)
       ON CONFLICT (org_id, dedupe_key) DO NOTHING`, [orgId, JSON.stringify(payloads), now, this.app.appId]);
    return inserted.rowCount ?? 0;
  }

  /** 采集器失联提醒：仅在组织时区工作日到点后检查，连续 2 个工作日无心跳且 3 天内未提醒过才入队。 */
  async enqueueCollectorOffline(client: PoolClient, orgId: string, now: Date, appUrl: string | null): Promise<number> {
    const timezone = (await client.query<{ timezone: string }>('SELECT timezone FROM boss.orgs WHERE id = $1', [orgId])).rows[0]!.timezone;
    const clock = localClock(now, timezone);
    if (!isWorkday(clock.date)) return 0;
    const rule = (await client.query<{ enabled: boolean; time: string }>(
      "SELECT enabled, to_char(local_time, 'HH24:MI') AS time FROM boss.push_rules WHERE kind = 'collector_offline' AND channel = 'feishu_dm'")).rows[0];
    if (!rule?.enabled || clock.time < rule.time) return 0;
    const cutoff = subtractWorkdays(now, 2, timezone);
    const dedupeSince = new Date(now.getTime() - 3 * 86_400_000);
    const members = (await client.query<{ id: string; name: string; recipient: string; devices: string[] }>(
      `SELECT m.id, m.name, c.external_user_id AS recipient,
              array_agg(d.name ORDER BY d.created_at) AS devices
         FROM boss.members m
         JOIN boss.member_channels c ON c.org_id = m.org_id AND c.member_id = m.id AND c.channel = 'feishu_dm'
         JOIN boss.devices d ON d.org_id = m.org_id AND d.member_id = m.id AND d.revoked_at IS NULL
        WHERE m.kind = 'human' AND m.status = 'active' AND c.app_id = $1
          AND c.external_user_id IS NOT NULL AND c.verified_at IS NOT NULL AND lower(c.email) = lower(m.email)
          AND NOT EXISTS (
            SELECT 1 FROM boss.push_outbox o
             WHERE o.kind = 'collector_offline' AND o.recipient_member_id = m.id AND o.created_at >= $3
          )
        GROUP BY m.id, m.name, c.external_user_id
       HAVING max(coalesce(d.heartbeat_at, d.last_seen_at, d.last_sync_at, d.created_at)) < $2
        ORDER BY m.id LIMIT 200`,
      [this.app.appId, cutoff, dedupeSince])).rows;
    if (!members.length) return 0;
    const windowBucket = Math.floor(Date.parse(`${clock.date}T00:00:00Z`) / (3 * 86_400_000));
    const payloads = members.map(member => {
      const card = collectorOfflineCard({ name: member.name, date: clock.date, devices: member.devices }, appUrl ? `${appUrl}/collector` : null);
      return {
        id: randomUUID(), member_id: member.id, recipient: member.recipient,
        key: `collector_offline:${windowBucket}:${member.id}`,
        title: `${member.name} · ${card.header.title.content}`, card,
      };
    });
    const inserted = await client.query(
      `INSERT INTO boss.push_outbox (id, org_id, kind, dedupe_key, channel, title, payload, created_at, next_attempt_at, recipient_member_id, recipient, recipient_app_id)
       SELECT x.id, $1, 'collector_offline', x.key, 'feishu_dm', x.title, x.card, $3, $3, x.member_id, x.recipient, $4
         FROM jsonb_to_recordset($2::jsonb) AS x(id uuid, member_id uuid, recipient text, key text, title text, card jsonb)
       ON CONFLICT (org_id, dedupe_key) DO NOTHING`,
      [orgId, JSON.stringify(payloads), now, this.app.appId]);
    return inserted.rowCount ?? 0;
  }
}
