import type { PoolClient } from 'pg';
import { formatPoints10 } from '../../contracts/src/tasks.js';
import { fail } from '../../iam/src/errors.js';
import { validEmail } from './email.js';
import { localClock, type PushChannel } from './service.js';

const shift = (date: string, days: number) => new Date(Date.parse(date + 'T00:00:00Z') + days * 86_400_000).toISOString().slice(0, 10);
export function weeklyPeriod(now: Date, timezone: string) {
  const clock = localClock(now, timezone);
  const weekday = new Date(clock.date + 'T00:00:00Z').getUTCDay() || 7;
  const end = shift(clock.date, 1 - weekday);
  return { ...clock, weekday, start: shift(end, -7), end, previousStart: shift(end, -14), lastDate: shift(end, -1) };
}
type Period = Pick<ReturnType<typeof weeklyPeriod>, 'start' | 'end' | 'previousStart' | 'lastDate'>;

/** 老板周报：每位有效收件人一条发件箱记录，发送时重新计算公开任务。 */
export class WeeklyReviewService {
  constructor(readonly mail: PushChannel) {}

  async enqueue(client: PoolClient, orgId: string, now: Date): Promise<number> {
    const timezone = (await client.query<{ timezone: string }>('SELECT timezone FROM boss.orgs WHERE id = $1', [orgId])).rows[0]!.timezone;
    const period = weeklyPeriod(now, timezone);
    const rule = (await client.query<{ enabled: boolean; time: string; weekday: number }>(
      "SELECT enabled, to_char(local_time, 'HH24:MI') AS time, weekday FROM boss.push_rules WHERE kind = 'weekly_review' AND channel = 'email'")).rows[0];
    if (!rule?.enabled || rule.weekday !== period.weekday || period.time < rule.time) return 0;
    const recipients = (await client.query<{ id: string; email: string }>(
      `SELECT m.id, lower(m.email) AS email FROM boss.members m
        WHERE m.kind = 'human' AND m.status = 'active' AND m.email IS NOT NULL
          AND EXISTS (SELECT 1 FROM boss.grants g WHERE g.org_id = m.org_id AND g.member_id = m.id
            AND g.role_code = 'boss' AND g.scope_kind = 'org' AND g.revoked_at IS NULL AND (g.valid_until IS NULL OR g.valid_until > $1))
          AND NOT EXISTS (SELECT 1 FROM boss.push_outbox o WHERE o.dedupe_key = 'weekly_review:' || $2 || ':' || m.id::text)`, [now, period.start])).rows.filter(row => validEmail(row.email));
    if (!recipients.length) return 0;
    const payload = await this.summary(client, period);
    let count = 0;
    for (const recipient of recipients) {
      const result = await client.query(
        `INSERT INTO boss.push_outbox (org_id, kind, dedupe_key, channel, title, payload, recipient_member_id, recipient, created_at, next_attempt_at)
         VALUES ($1, 'weekly_review', $2, 'email', $3, $4, $5, $6, $7, $7) ON CONFLICT (org_id, dedupe_key) DO NOTHING`,
        [orgId, `weekly_review:${period.start}:${recipient.id}`, payload.subject, JSON.stringify(payload), recipient.id, recipient.email, now]);
      count += result.rowCount ?? 0;
    }
    return count;
  }

  async refresh(client: PoolClient, id: string) {
    const row = (await client.query<{ dedupe_key: string; recipient_member_id: string }>(
      "SELECT dedupe_key, recipient_member_id FROM boss.push_outbox WHERE id = $1 AND kind = 'weekly_review' AND channel = 'email'", [id])).rows[0];
    const match = /^weekly_review:(\d{4}-\d{2}-\d{2}):([a-f0-9-]{36})$/.exec(row?.dedupe_key ?? '');
    const start = match?.[1]; const date = start ? new Date(start + 'T00:00:00Z') : null;
    if (!start || !date || !Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== start || date.getUTCDay() !== 1 || match?.[2] !== row?.recipient_member_id) throw fail('PUSH_NOT_RETRYABLE');
    // 原周次随去重键固定；跨周重发仍重新检查该周任务的最新私人标记。
    const payload = await this.summary(client, { start, end: shift(start, 7), previousStart: shift(start, -7), lastDate: shift(start, 6) });
    return { card: payload, title: payload.subject };
  }

  private async summary(client: PoolClient, period: Period): Promise<{ subject: string; text: string }> {
    const totals = (await client.query<{ tasks: number; done_tasks: number; done_score_sum: string; tokens: string; previous_tasks: number; previous_tokens: string; a_tasks: number }>(
      `SELECT count(*) FILTER (WHERE t.local_date >= $1::date)::int AS tasks,
              count(*) FILTER (WHERE t.local_date >= $1::date AND t.status = 'done' AND coalesce(t.type, '') <> '个人与行政')::int AS done_tasks,
              coalesce(sum(coalesce(a.reviewed_score, a.score)) FILTER (WHERE t.local_date >= $1::date AND t.status = 'done' AND coalesce(t.type, '') <> '个人与行政'), 0)::text AS done_score_sum,
              coalesce(sum(t.tokens) FILTER (WHERE t.local_date >= $1::date), 0)::text AS tokens,
              count(*) FILTER (WHERE t.local_date < $1::date)::int AS previous_tasks,
              coalesce(sum(t.tokens) FILTER (WHERE t.local_date < $1::date), 0)::text AS previous_tokens,
              count(*) FILTER (WHERE t.local_date >= $1::date AND coalesce(a.reviewed_score, a.score) >= (a.grade_bands->>'A')::int)::int AS a_tasks
         FROM boss.tasks t JOIN boss.members m ON m.org_id = t.org_id AND m.id = t.member_id
         LEFT JOIN boss.value_assessments a ON a.org_id = t.org_id AND a.task_id = t.id
        WHERE t.local_date >= $2::date AND t.local_date < $3::date AND NOT t.private AND m.status = 'active' AND m.kind = 'human'`,
      [period.start, period.previousStart, period.end])).rows[0]!;
    const tasks = (await client.query<{ title: string; project: string; name: string; score: number }>(
      `SELECT t.title, t.project, m.name, coalesce(a.reviewed_score, a.score) AS score
         FROM boss.tasks t JOIN boss.members m ON m.org_id = t.org_id AND m.id = t.member_id
         JOIN boss.value_assessments a ON a.org_id = t.org_id AND a.task_id = t.id
        WHERE t.local_date >= $1::date AND t.local_date < $2::date AND NOT t.private
          AND m.status = 'active' AND m.kind = 'human' AND coalesce(a.reviewed_score, a.score) >= (a.grade_bands->>'A')::int
        ORDER BY coalesce(a.reviewed_score, a.score) DESC, t.id LIMIT 20`, [period.start, period.end])).rows;
    const average = totals.tasks ? BigInt(totals.tokens) / BigInt(totals.tasks) : null;
    const previous = totals.previous_tasks ? BigInt(totals.previous_tokens) / BigInt(totals.previous_tasks) : null;
    const delta = average !== null && previous !== null && previous > 0n ? Number((average - previous) * 1000n / previous) / 10 : null;
    const efficiency = delta === null ? '暂无可比数据' : delta === 0 ? '与前周持平' : `较前周${delta < 0 ? '下降' : '上升'} ${Math.abs(delta)}%`;
    const clean = (value: string) => value.replace(/[\r\n\t]/g, ' ').slice(0, 200);
    const totalScoreText = formatPoints10(Number(totals.done_score_sum));
    return {
      subject: `周度价值复盘 · ${period.start} 至 ${period.lastDate}`,
      text: [
        `周度价值复盘 · ${period.start} 至 ${period.lastDate}`,
        `公开任务 ${totals.tasks} 项（已完成工作 ${totals.done_tasks} 项）；本周价值总分 ${totalScoreText} 分（满分 10 分/项求和）；A 级任务 ${totals.a_tasks} 项`,
        `单任务 Token：${average ?? '暂无'}；${efficiency}。按公开任务 Token 总量 / 公开任务数计算，下降表示消耗减少。`,
        '', 'A 级任务（按有效评分排序，最多 20 项）',
        ...tasks.map(task => `• ${clean(task.title)} · ${clean(task.name)} · ${clean(task.project)} · ${formatPoints10(task.score)} / 10 分`),
        ...(tasks.length ? [] : ['本周暂无 A 级任务']),
        '', '私人任务已排除。', '猎看科技 · BOSS AI',
      ].join('\n'),
    };
  }
}
