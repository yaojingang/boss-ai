import type { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AuthService } from '../../../packages/authn/src/auth-service.js';
import { startTestDatabase, type TestDatabase } from '../../../packages/database/tests/postgres.js';
import { MemberService } from '../../../packages/iam/src/members.js';
import { PushService, type PushChannel } from '../../../packages/push/src/service.js';
import { createApplication } from '../src/application.js';
import { Browser } from './browser.js';

let database: TestDatabase;
let app: INestApplication;
let base: string;
let foreignMessage: string;
const admin = new Browser(() => base);
const staff = new Browser(() => base);
const now = () => new Date('2026-11-10T01:30:00Z');
const channel: PushChannel = { async send() { return { status: 'sent' }; } };

beforeAll(async () => {
  database = await startTestDatabase();
  const auth = new AuthService(database.auth);
  const members = new MemberService(database.runtime, auth);
  const orgId = (await database.owner.query<{ id: string }>("INSERT INTO boss.orgs (name) VALUES ('Acme') RETURNING id")).rows[0]!.id;
  const otherOrg = (await database.owner.query<{ id: string }>("INSERT INTO boss.orgs (name) VALUES ('Other Acme') RETURNING id")).rows[0]!.id;
  for (const name of ['admin', 'staff']) {
    const email = `${name}@example.com`;
    const memberId = (await database.owner.query<{ id: string }>(
      "INSERT INTO boss.members (org_id, kind, name, email) VALUES ($1, 'human', $2, $3) RETURNING id", [orgId, name, email])).rows[0]!.id;
    if (name === 'admin') await database.owner.query(
      "INSERT INTO boss.grants (org_id, member_id, role_code, scope_kind) VALUES ($1, $2, 'system_admin', 'org')", [orgId, memberId]);
    await auth.setPassword({ orgId, memberId, email }, 'example password 1');
  }
  foreignMessage = (await database.owner.query<{ id: string }>(
    `INSERT INTO boss.push_outbox (org_id, kind, dedupe_key, channel, title, payload, status)
     VALUES ($1, 'test', 'foreign', 'feishu_group', 'Other organization', '{}', 'unknown') RETURNING id`, [otherOrg])).rows[0]!.id;
  app = await createApplication({
    probes: { database: async () => 'ok', redis: async () => 'ok', worker: async () => 'ok' },
    auth, members, cookieSecure: false, push: new PushService(database.runtime, channel, null, now),
  });
  await app.listen(0, '127.0.0.1');
  base = `http://127.0.0.1:${(app.getHttpServer().address() as { port: number }).port}`;
  expect((await admin.login('admin@example.com', 'example password 1')).status).toBe(200);
  expect((await staff.login('staff@example.com', 'example password 1')).status).toBe(200);
});

afterAll(async () => {
  await app?.close();
  await database?.close();
});

describe('push HTTP authorization and validation', () => {
  const operations = () => [
    ['GET', '/api/push', undefined],
    ['PUT', '/api/push/rules/team_digest', { enabled: false }],
    ['PUT', '/api/push/budget', { limit: 100 }],
    ['POST', '/api/push/test', undefined],
    ['POST', '/api/push/feishu/sync', undefined],
    ['POST', `/api/push/outbox/${foreignMessage}/retry`, undefined],
  ] as const;

  it('requires login for every push endpoint', async () => {
    const anonymous = new Browser(() => base);
    for (const [method, path, body] of operations()) {
      expect((await anonymous.request(method, path, body)).status).toBe(401);
    }
  });

  it('requires system administrator permissions for every push endpoint', async () => {
    for (const [method, path, body] of operations()) {
      expect((await staff.request(method, path, body)).status).toBe(403);
    }
  });

  it('requires CSRF for every write endpoint', async () => {
    for (const [method, path, body] of operations().slice(1)) {
      expect((await admin.request(method, path, body, { csrf: false })).status).toBe(403);
    }
  });

  it('hides foreign messages and rejects malformed or nonexistent message IDs', async () => {
    const view = await admin.request('GET', '/api/push');
    expect(view.status).toBe(200);
    expect(view.headers.get('cache-control')).toBe('no-store');
    expect(view.body.outbox).toEqual([]);
    for (const id of [foreignMessage, 'not-a-uuid', '00000000-0000-4000-8000-000000000001']) {
      expect((await admin.request('POST', `/api/push/outbox/${id}/retry`)).status).toBe(404);
    }
  });

  it('rejects invalid rule fields and budget values with field errors', async () => {
    for (const body of [{}, { time: '25:00' }, { enabled: true, channel: 'email' }]) {
      const result = await admin.request('PUT', '/api/push/rules/team_digest', body);
      expect(result.status).toBe(422);
      expect(result.body.details).toEqual(expect.any(Array));
    }
    for (const limit of [0, -1, 1.5, 100_000_001]) {
      expect((await admin.request('PUT', '/api/push/budget', { limit })).status).toBe(422);
    }
    expect((await admin.request('PUT', '/api/push/rules/missing', { enabled: false })).status).toBe(404);
    expect((await admin.request('PUT', '/api/push/rules/budget_alert', { time: '09:00' })).status).toBe(422);
    expect((await admin.request('POST', '/api/push/feishu/sync')).status).toBe(409);
  });

  it('saves rules and budgets, sends a test message, and records the actions', async () => {
    expect((await admin.request('PUT', '/api/push/rules/team_digest', { enabled: false, time: '08:30' })).status).toBe(204);
    expect((await admin.request('PUT', '/api/push/budget', { limit: 30_050 })).status).toBe(204);
    const sent = await admin.request('POST', '/api/push/test');
    expect(sent.status).toBe(200);
    expect(sent.body).toMatchObject({ status: 'sent', attempts: 1 });
    expect((await admin.request('POST', `/api/push/outbox/${sent.body.id}/retry`)).status).toBe(409);
    const view = await admin.request('GET', '/api/push');
    expect(view.body.rules.find((rule: { kind: string }) => rule.kind === 'team_digest')).toMatchObject({ enabled: false, time: '08:30' });
    expect(view.body.budget.limit).toBe(30_050);
    expect((await admin.request('PUT', '/api/push/budget', { limit: null })).status).toBe(204);
    const actions = (await database.owner.query<{ action: string }>("SELECT action FROM boss.audit_events WHERE target_kind = 'push'")).rows.map(row => row.action);
    expect(actions).toEqual(expect.arrayContaining(['push.rule.updated', 'push.budget.updated', 'push.test.sent']));
  });
});
