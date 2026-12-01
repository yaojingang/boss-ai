import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { startTestDatabase, type TestDatabase } from '../../database/tests/postgres.js';
import { withOrgTransaction } from '../../database/src/transactions.js';
import type { Actor } from '../../authz/src/index.js';
import { PushService, runPushCycle, type PushChannel } from '../src/service.js';
import { WeeklyReviewService } from '../src/weekly-review.js';
import type { SendResult } from '../src/feishu.js';

let db: TestDatabase; let org: string; let boss: string; let staff: string; let admin: Actor;
const now = new Date('2026-11-16T01:30:00Z');
const sent: { payload: unknown; recipient: string; id: string }[] = [];
let nextResult: SendResult | null = null;
const mail: PushChannel = { async send(payload, target) { sent.push({ payload, ...target! }); const result = nextResult; nextResult = null; return result ?? { status: 'sent', externalMessageId: '<weekly@example.test>' }; } };
const weekly = () => new WeeklyReviewService(mail);
const push = () => new PushService(db.runtime, null, null, () => now, null, weekly());
beforeAll(async () => {
  db = await startTestDatabase();
  org = (await db.owner.query<{ id: string }>("INSERT INTO boss.orgs (name) VALUES ('Acme') RETURNING id")).rows[0]!.id;
  for (const name of ['Boss', 'Staff']) {
    const id = (await db.owner.query<{ id: string }>("INSERT INTO boss.members (org_id, kind, name, email) VALUES ($1, 'human', $2, $3) RETURNING id", [org, name, name.toLowerCase() + '@example.com'])).rows[0]!.id;
    if (name === 'Boss') boss = id; else staff = id;
  }
  admin = { orgId: org, memberId: boss, departmentId: null, grants: [{ role: 'system_admin', scope: { kind: 'org' } }] };
  await db.owner.query("INSERT INTO boss.grants (org_id, member_id, role_code, scope_kind) VALUES ($1, $2, 'boss', 'org')", [org, boss]);
  for (const [title, date, tokens, privateTask, score] of [['Public A task', '2026-11-10', 1000, false, 85], ['Public B task', '2026-11-11', 1000, false, 60], ['PRIVATE TASK', '2026-11-10', 9000, true, 99], ['Previous task', '2026-11-03', 2000, false, 85]] as const) {
    const task = (await db.owner.query<{ id: string }>(
      "INSERT INTO boss.tasks (org_id, member_id, local_date, group_key, title, project, status, tokens, private, started_at, ended_at) VALUES ($1, $2, $3, $4, $4, 'Acme', 'done', $5, $6, $7, $7) RETURNING id",
      [org, staff, date, title, tokens, privateTask, now])).rows[0]!.id;
    await db.owner.query("INSERT INTO boss.value_assessments (org_id, task_id, model_version, dimensions, score, grade, reason) VALUES ($1, $2, 'v1', '{}', $3, 'A', 'RAW PRIVATE REASON')", [org, task, score]);
  }
});
afterAll(async () => { await db?.close(); });
beforeEach(async () => {
  sent.length = 0;
  nextResult = null;
  await db.owner.query('DELETE FROM boss.push_outbox');
  await db.owner.query("UPDATE boss.members SET status = 'active', email = lower(name) || '@example.com'");
  await db.owner.query("UPDATE boss.grants SET revoked_at = NULL, valid_until = NULL");
  await db.owner.query("UPDATE boss.push_rules SET enabled = true WHERE kind = 'weekly_review'");
  await db.owner.query("UPDATE boss.tasks SET private = (title = 'PRIVATE TASK')");
  await db.owner.query('UPDATE boss.value_assessments SET reviewed_score = NULL');
});

describe('weekly email review', () => {
  it('retries a prior-week unknown message using its original reporting period', async () => {
    await runPushCycle(db.runtime, null, null, now, null, weekly());
    await db.owner.query("UPDATE boss.push_outbox SET status = 'unknown'");
    const id = (await db.owner.query<{ id: string }>('SELECT id FROM boss.push_outbox')).rows[0]!.id;
    expect(JSON.stringify(sent[0]?.payload)).toContain('Public A task');
    await db.owner.query("UPDATE boss.tasks SET private = true WHERE title = 'Public A task'");
    const future = (await db.owner.query<{ id: string }>(
      "INSERT INTO boss.tasks (org_id, member_id, local_date, group_key, title, project, status, tokens, started_at, ended_at) VALUES ($1, $2, '2026-11-18', 'next-week', 'NEXT WEEK TASK', 'Acme', 'done', 100, $3, $3) RETURNING id",
      [org, staff, now])).rows[0]!.id;
    await db.owner.query("INSERT INTO boss.value_assessments (org_id, task_id, model_version, dimensions, score, grade, reason) VALUES ($1, $2, 'v1', '{}', 90, 'A', 'public')", [org, future]);
    const nextWeek = new Date('2026-11-23T01:30:00Z');
    const later = new PushService(db.runtime, null, null, () => nextWeek, null, weekly());
    expect(await later.retry(admin, id)).toMatchObject({ status: 'sent', channel: 'email' });
    expect(sent).toHaveLength(2);
    expect(JSON.stringify(sent[1]?.payload)).toContain('2026-11-09 至 2026-11-15');
    expect(JSON.stringify(sent[1]?.payload)).not.toContain('2026-11-16 至 2026-11-22');
    expect(JSON.stringify(sent[1]?.payload)).not.toMatch(/Public A task|NEXT WEEK TASK/);
  });
  it('persists a valid recipient email longer than the former private-chat ID limit', async () => {
    const email = 'boss@' + ['a'.repeat(60), 'b'.repeat(60), 'c'.repeat(20), 'example', 'com'].join('.');
    await db.owner.query('UPDATE boss.members SET email = $2 WHERE id = $1', [boss, email]);
    await runPushCycle(db.runtime, null, null, now, null, weekly());
    expect(email.length).toBeGreaterThan(128);
    expect(sent[0]?.recipient).toBe(email);
  });
  it('backs off SMTP rejections and leaves unknown outcomes for manual confirmation', async () => {
    nextResult = { status: 'retry', error: 'SMTP 451' };
    await runPushCycle(db.runtime, null, null, now, null, weekly());
    expect((await db.owner.query('SELECT status, attempts, next_attempt_at FROM boss.push_outbox')).rows[0]).toMatchObject({ status: 'pending', attempts: 1, next_attempt_at: new Date(now.getTime() + 120_000) });
    await runPushCycle(db.runtime, null, null, new Date(now.getTime() + 60_000), null, weekly()); expect(sent).toHaveLength(1);
    await runPushCycle(db.runtime, null, null, new Date(now.getTime() + 120_000), null, weekly()); expect(sent).toHaveLength(2);
    expect(sent[0]?.id).toBe(sent[1]?.id);
    await db.owner.query('DELETE FROM boss.push_outbox'); sent.length = 0;
    nextResult = { status: 'unknown', error: 'SMTP result unknown' };
    await runPushCycle(db.runtime, null, null, now, null, weekly());
    await runPushCycle(db.runtime, null, null, new Date(now.getTime() + 600_000), null, weekly());
    expect(sent).toHaveLength(1);
    expect((await db.owner.query('SELECT status FROM boss.push_outbox')).rows[0]?.status).toBe('unknown');
  });

  it('shows an empty week honestly and does not divide by zero', async () => {
    await db.owner.query('UPDATE boss.tasks SET private = true');
    await runPushCycle(db.runtime, null, null, now, null, weekly());
    expect(JSON.stringify(sent)).toContain('本周暂无 A 级任务');
    expect(JSON.stringify(sent)).toContain('暂无可比数据');
    expect(JSON.stringify(sent)).not.toMatch(/NaN|Infinity|PRIVATE TASK/);
  });
  it('sends last week to the active boss once and reports public-task Token efficiency', async () => {
    expect((await push().view(admin)).channels.email).toBe(true);
    expect(await runPushCycle(db.runtime, null, null, now, null, weekly())).toEqual({ queued: 1, delivered: 1 });
    expect(await runPushCycle(db.runtime, null, null, now, null, weekly())).toEqual({ queued: 0, delivered: 0 });
    expect(sent).toHaveLength(1); expect(sent[0]?.recipient).toBe('boss@example.com');
    const text = JSON.stringify(sent[0]?.payload);
    expect(text).toContain('2026-11-09'); expect(text).toContain('2026-11-15'); expect(text).toContain('Public A task');
    expect(text).toContain('下降 50%'); expect(text).not.toMatch(/PRIVATE TASK|RAW PRIVATE REASON|Previous task/);
    expect((await db.owner.query('SELECT channel, status, recipient_member_id, external_message_id FROM boss.push_outbox')).rows).toEqual([
      { channel: 'email', status: 'sent', recipient_member_id: boss, external_message_id: '<weekly@example.test>' },
    ]);
  });

  it('waits for the scheduled local weekday and time, and keeps missing channels off', async () => {
    for (const at of ['2026-11-16T01:29:00Z', '2026-11-15T01:30:00Z', '2026-11-17T01:30:00Z']) {
      expect(await runPushCycle(db.runtime, null, null, new Date(at), null, weekly())).toEqual({ queued: 0, delivered: 0 });
    }
    expect(await runPushCycle(db.runtime, null, null, now)).toEqual({ queued: 0, delivered: 0 });
    expect((await new PushService(db.runtime, null).view(admin)).channels.email).toBe(false);
  });

  it('excludes revoked, expired, disabled and missing-email recipients', async () => {
    for (const sql of [
      'UPDATE boss.grants SET revoked_at = now()',
      "UPDATE boss.grants SET revoked_at = NULL, valid_until = '2026-11-15'",
      "UPDATE boss.grants SET valid_until = NULL; UPDATE boss.members SET status = 'disabled'",
      "UPDATE boss.members SET status = 'active', email = NULL",
    ]) {
      await db.owner.query(sql);
      expect(await runPushCycle(db.runtime, null, null, now, null, weekly())).toEqual({ queued: 0, delivered: 0 });
    }
    expect(sent).toEqual([]);
  });

  it('rechecks the email, boss grant and rule before a pending message is claimed', async () => {
    await withOrgTransaction(db.runtime, { orgId: org }, ({ client }) => weekly().enqueue(client, org, now));
    await db.owner.query("UPDATE boss.members SET email = 'changed@example.com' WHERE id = $1", [boss]);
    await runPushCycle(db.runtime, null, null, now, null, weekly()); expect(sent).toEqual([]);
    await db.owner.query("UPDATE boss.members SET email = 'boss@example.com' WHERE id = $1", [boss]);
    await db.owner.query('UPDATE boss.grants SET revoked_at = now()');
    await runPushCycle(db.runtime, null, null, now, null, weekly()); expect(sent).toEqual([]);
    await db.owner.query('UPDATE boss.grants SET revoked_at = NULL');
    await db.owner.query("UPDATE boss.push_rules SET enabled = false WHERE kind = 'weekly_review'");
    await runPushCycle(db.runtime, null, null, now, null, weekly()); expect(sent).toEqual([]);
  });

  it('refreshes privacy and reviewed scores before sending and preserves the email channel on retry', async () => {
    await withOrgTransaction(db.runtime, { orgId: org }, ({ client }) => weekly().enqueue(client, org, now));
    await db.owner.query("UPDATE boss.tasks SET private = true WHERE title = 'Public A task'");
    await db.owner.query("UPDATE boss.value_assessments SET reviewed_score = 90 WHERE task_id IN (SELECT id FROM boss.tasks WHERE title = 'Public B task')");
    await runPushCycle(db.runtime, null, null, now, null, weekly());
    expect(JSON.stringify(sent)).toContain('Public B task'); expect(JSON.stringify(sent)).not.toContain('Public A task');
    await db.owner.query("UPDATE boss.push_outbox SET status = 'unknown'");
    const id = (await db.owner.query<{ id: string }>('SELECT id FROM boss.push_outbox')).rows[0]!.id;
    await expect(new PushService(db.runtime, mail, null, () => now).retry(admin, id)).rejects.toMatchObject({ code: 'CHANNEL_NOT_CONFIGURED' });
    expect(await push().retry(admin, id)).toMatchObject({ channel: 'email', status: 'sent' });
    expect(sent[0]?.id).toBe(sent[1]?.id);
  });

  it('isolates organizations and denies a non-administrator access to weekly delivery records', async () => {
    await runPushCycle(db.runtime, null, null, now, null, weekly());
    const other = (await db.owner.query<{ id: string }>("INSERT INTO boss.orgs (name) VALUES ('Other') RETURNING id")).rows[0]!.id;
    expect(await withOrgTransaction(db.runtime, { orgId: other }, async ({ client }) => (await client.query("SELECT id FROM boss.push_outbox WHERE channel = 'email'")).rows)).toEqual([]);
    await expect(push().view({ ...admin, grants: [] })).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });
});
