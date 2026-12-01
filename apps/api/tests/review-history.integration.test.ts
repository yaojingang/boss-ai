import type { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { AuthService } from '../../../packages/authn/src/auth-service.js';
import { withOrgTransaction } from '../../../packages/database/src/transactions.js';
import { startTestDatabase, type TestDatabase } from '../../../packages/database/tests/postgres.js';
import { MemberService } from '../../../packages/iam/src/members.js';
import { DigestService } from '../../../packages/work/src/digests.js';
import { DigestPipeline } from '../../../packages/work/src/pipeline.js';
import { createApplication } from '../src/application.js';
import { Browser } from './browser.js';
let db: TestDatabase; let app: INestApplication; let base: string; let org: string; let task: string; let foreign: string; let privateTask: string;
const admin = new Browser(() => base); const staff = new Browser(() => base); const outside = new Browser(() => base);
beforeAll(async () => {
  db = await startTestDatabase(); const auth = new AuthService(db.auth); const members = new MemberService(db.runtime, auth);
  org = (await db.owner.query<{ id: string }>("INSERT INTO boss.orgs (name) VALUES ('Acme') RETURNING id")).rows[0]!.id;
  const otherOrg = (await db.owner.query<{ id: string }>("INSERT INTO boss.orgs (name) VALUES ('Other Acme') RETURNING id")).rows[0]!.id;
  const ids: Record<string, string> = {};
  for (const name of ['admin', 'staff', 'outside', 'foreign']) {
    const scope = name === 'foreign' ? otherOrg : org;
    ids[name] = (await db.owner.query<{ id: string }>("INSERT INTO boss.members (org_id, kind, name, email) VALUES ($1, 'human', $2, $3) RETURNING id", [scope, name, name + '@example.com'])).rows[0]!.id;
    await auth.setPassword({ orgId: scope, memberId: ids[name]!, email: name + '@example.com' }, 'example password 1');
  }
  await db.owner.query("INSERT INTO boss.grants (org_id, member_id, role_code, scope_kind) VALUES ($1, $2, 'boss', 'org')", [org, ids.admin]);
  for (const kind of ['public', 'private', 'foreign']) {
    const scope = kind === 'foreign' ? otherOrg : org;
    const id = (await db.owner.query<{ id: string }>("INSERT INTO boss.tasks (org_id, member_id, local_date, group_key, title, project, status, private, started_at, ended_at) VALUES ($1, $2, '2026-11-13', $3, $3, 'Acme', 'done', $4, now(), now()) RETURNING id", [scope, kind === 'foreign' ? ids.foreign : ids.staff, kind, kind === 'private'])).rows[0]!.id;
    await db.owner.query("INSERT INTO boss.value_assessments (org_id, task_id, model_version, dimensions, score, grade, reason) VALUES ($1, $2, 'v1', '{}', 70, 'B', 'Evidence')", [scope, id]);
    if (kind === 'public') task = id; else if (kind === 'private') privateTask = id; else foreign = id;
  }
  app = await createApplication({ auth, members, cookieSecure: false, digests: new DigestService(db.runtime, new DigestPipeline(db.runtime, null)), probes: { database: async () => 'ok', redis: async () => 'ok', worker: async () => 'ok' } });
  await app.listen(0, '127.0.0.1'); base = 'http://127.0.0.1:' + (app.getHttpServer().address() as { port: number }).port;
  for (const [name, browser] of [['admin', admin], ['staff', staff], ['outside', outside]] as const) expect((await browser.login(name + '@example.com', 'example password 1')).status).toBe(200);
});
afterAll(async () => { await app?.close(); await db?.close(); });
it('serves an empty history through the authenticated, visible-task route', async () => {
  const response = await staff.request('GET', `/api/tasks/${task}/reviews`);
  expect(response.status).toBe(200); expect(response.body).toEqual({ items: [], nextBefore: null });
  expect(response.headers.get('cache-control')).toBe('no-store');
});
it('enforces login, scope, private tasks, permissions, CSRF and query limits', async () => {
  expect((await new Browser(() => base).request('GET', `/api/tasks/${task}/reviews`)).status).toBe(401);
  for (const id of [task, privateTask, foreign, 'bad']) expect((await outside.request('GET', `/api/tasks/${id}/reviews`)).status).toBe(404);
  expect((await admin.request('GET', `/api/tasks/${privateTask}/reviews`)).status).toBe(404);
  expect((await admin.request('GET', `/api/tasks/${foreign}/reviews`)).status).toBe(404);
  expect((await staff.request('PUT', `/api/tasks/${task}/review`, { score: 85, reason: 'Review' })).status).toBe(403);
  expect((await admin.request('PUT', `/api/tasks/${task}/review`, { score: 85, reason: 'Review' }, { csrf: false })).status).toBe(403);
  for (const query of ['limit=0', 'limit=201', 'before=0', 'before=bad', 'orgId=other']) expect((await admin.request('GET', `/api/tasks/${task}/reviews?${query}`)).status).toBe(422);
});
it('appends the exact previous score, reviewer, reason and policy and paginates by revision', async () => {
  for (const [score, reason] of [[85, 'Verified delivery'], [90, 'Additional evidence']] as const) expect((await admin.request('PUT', `/api/tasks/${task}/review`, { score, reason })).status).toBe(204);
  const latest = await staff.request('GET', `/api/tasks/${task}/reviews?limit=1`);
  expect(latest.body).toMatchObject({ items: [{ revision: 2, fromScore: 85, toScore: 90, reason: 'Additional evidence', reviewer: { name: 'admin' }, modelVersion: 'v1', fromGrade: 'A', toGrade: 'A', legacy: false }], nextBefore: 2 });
  expect(latest.body.items[0].createdAt).toEqual(expect.any(String));
  const previous = await staff.request('GET', `/api/tasks/${task}/reviews?before=2&limit=1`);
  expect(previous.body).toMatchObject({ items: [{ revision: 1, fromScore: 70, toScore: 85, fromGrade: 'B', toGrade: 'A' }], nextBefore: null });
});
it('rolls back both the score and history if audit persistence fails', async () => {
  await db.owner.query("CREATE FUNCTION boss.reject_review_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.action = 'task.reviewed' THEN RAISE EXCEPTION 'Injected review audit failure'; END IF; RETURN NEW; END $$; CREATE TRIGGER review_audit_failure BEFORE INSERT ON boss.audit_events FOR EACH ROW EXECUTE FUNCTION boss.reject_review_audit()");
  try { expect((await admin.request('PUT', `/api/tasks/${task}/review`, { score: 60, reason: 'Rollback' })).status).toBe(500); }
  finally { await db.owner.query('DROP TRIGGER review_audit_failure ON boss.audit_events; DROP FUNCTION boss.reject_review_audit()'); }
  expect((await db.owner.query('SELECT reviewed_score FROM boss.value_assessments WHERE task_id = $1', [task])).rows[0]!.reviewed_score).toBe(90);
  expect((await admin.request('GET', `/api/tasks/${task}/reviews`)).body.items).toHaveLength(2);
});
it('serializes concurrent reviews and makes history immutable under runtime privileges', async () => {
  expect((await Promise.all([80, 95].map(score => admin.request('PUT', `/api/tasks/${task}/review`, { score, reason: 'Concurrent review' })))).map(row => row.status)).toEqual([204, 204]);
  const rows = (await admin.request('GET', `/api/tasks/${task}/reviews`)).body.items.reverse();
  expect(rows.map((row: { revision: number }) => row.revision)).toEqual([1, 2, 3, 4]);
  for (let index = 1; index < rows.length; index++) expect(rows[index].fromScore).toBe(rows[index - 1].toScore);
  expect((await db.runtime.query('SELECT * FROM boss.assessment_reviews')).rows).toEqual([]);
  await expect(withOrgTransaction(db.runtime, { orgId: org }, ({ client }) => client.query('DELETE FROM boss.assessment_reviews'))).rejects.toThrow(/permission denied/);
  await expect(withOrgTransaction(db.runtime, { orgId: org }, ({ client }) => client.query("UPDATE boss.assessment_reviews SET reason = 'changed'"))).rejects.toThrow(/permission denied/);
});
