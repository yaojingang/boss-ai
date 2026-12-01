import { afterAll, beforeAll, expect, it } from 'vitest';
import type { Actor } from '../../authz/src/index.js';
import { DashboardService } from '../../analytics/src/dashboard.js';
import { startTestDatabase, type TestDatabase } from '../../database/tests/postgres.js';
import { withOrgTransaction } from '../../database/src/transactions.js';
import { teamSummary } from '../../push/src/service.js';
import { WeeklyReviewService } from '../../push/src/weekly-review.js';
import { DigestPipeline } from '../src/pipeline.js';
import { DigestService } from '../src/digests.js';

let db: TestDatabase; let actor: Actor; let taskId: string;
const now = () => new Date('2026-11-16T01:30:00Z');
const bands = { A: 95, B: 75, C: 50 };
beforeAll(async () => {
  db = await startTestDatabase();
  const org = (await db.owner.query<{ id: string }>("INSERT INTO boss.orgs (name) VALUES ('Acme') RETURNING id")).rows[0]!.id;
  const member = (await db.owner.query<{ id: string }>("INSERT INTO boss.members (org_id, kind, name, email) VALUES ($1, 'human', 'Staff', 'staff@example.com') RETURNING id", [org])).rows[0]!.id;
  actor = { orgId: org, memberId: member, departmentId: null, grants: [{ role: 'boss', scope: { kind: 'org' } }] };
  await db.owner.query("INSERT INTO boss.grants (org_id, member_id, role_code, scope_kind) VALUES ($1, $2, 'boss', 'org')", [org, member]);
  taskId = (await db.owner.query<{ id: string }>("INSERT INTO boss.tasks (org_id, member_id, local_date, group_key, title, project, status, started_at, ended_at) VALUES ($1, $2, '2026-11-10', 'task', 'Reviewed task', 'Acme', 'done', $3, $3) RETURNING id", [org, member, now()])).rows[0]!.id;
  await db.owner.query("INSERT INTO boss.value_assessments (org_id, task_id, model_version, dimensions, score, grade, reason, grade_bands, reviewed_score) VALUES ($1, $2, 'v2', '{}', 96, 'A', 'Evidence', $3, 85)", [org, taskId, JSON.stringify(bands)]);
});
afterAll(async () => { await db?.close(); });

it('uses captured bands and effective review scores in the digest, ledger, dashboard and team summary', async () => {
  const digests = new DigestService(db.runtime, new DigestPipeline(db.runtime, null), now);
  const view = await digests.view(actor, { date: '2026-11-10' });
  expect(view.tasks[0]).toMatchObject({ score: 85, grade: 'B', modelVersion: 'v2', reviewed: true });
  expect((await digests.ledger(actor, { days: 7, grade: 'A' })).items).toHaveLength(0);
  expect((await digests.ledger(actor, { days: 7, grade: 'B' })).byGrade.B).toBe(1);
  expect((await new DashboardService(db.runtime, now).tasks(actor, { days: 7 })).items[0]).toMatchObject({ score: 85, grade: 'B' });
  const summary = await withOrgTransaction(db.runtime, actor, ({ client }) => teamSummary(client, '2026-11-10', 'Asia/Shanghai', now()));
  expect(summary.grades).toEqual({ A: 0, B: 1, C: 0, D: 0, pending: 0 });
});

it('uses each assessment’s A cutoff in email totals and top tasks, including manual reviews', async () => {
  await db.owner.query("UPDATE boss.push_rules SET enabled = true WHERE kind = 'weekly_review'");
  const weekly = new WeeklyReviewService({ async send() { return { status: 'sent' }; } });
  await withOrgTransaction(db.runtime, actor, async ({ client }) => { expect(await weekly.enqueue(client, actor.orgId, now())).toBe(1); });
  let payload = (await db.owner.query<{ payload: { text: string } }>('SELECT payload FROM boss.push_outbox')).rows[0]!.payload.text;
  expect(payload).toContain('A 级任务 0 项');
  expect(payload).not.toContain('Reviewed task');
  await db.owner.query('UPDATE boss.value_assessments SET reviewed_score = 95 WHERE task_id = $1', [taskId]);
  await db.owner.query('DELETE FROM boss.push_outbox');
  await withOrgTransaction(db.runtime, actor, ({ client }) => weekly.enqueue(client, actor.orgId, now()));
  payload = (await db.owner.query<{ payload: { text: string } }>('SELECT payload FROM boss.push_outbox')).rows[0]!.payload.text;
  expect(payload).toContain('A 级任务 1 项');
  expect(payload).toContain('Reviewed task');
});
