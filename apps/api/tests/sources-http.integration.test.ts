import type { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AuthService } from '../../../packages/authn/src/auth-service.js';
import { ApiKeyCredentials } from '../../../packages/authn/src/api-keys.js';
import { digestToken } from '../../../packages/authn/src/tokens.js';
import { startTestDatabase, type TestDatabase } from '../../../packages/database/tests/postgres.js';
import { withOrgTransaction } from '../../../packages/database/src/transactions.js';
import { MemberService } from '../../../packages/iam/src/members.js';
import { SourceService } from '../../../packages/ingest/src/sources.js';
import { lockWorkDate, requestWorkRefresh } from '../../../packages/work/src/reports.js';
import { DigestPipeline } from '../../../packages/work/src/pipeline.js';
import type { DigestInput } from '../../../packages/work/src/model.js';
import { createApplication } from '../src/application.js';
import { MemoryRateLimiter } from '../src/http/rate-limit.js';
import { Browser } from './browser.js';

let database: TestDatabase;
let app: INestApplication;
let base: string;
let orgId: string;
let staffId: string;
let foreignMember: string;
let foreignSource: string;
let foreignKey: string;
let source: string;
let token: string;
let key: string;
let clock = new Date('2026-11-13T02:00:00Z');
const admin = new Browser(() => base);
const staff = new Browser(() => base);
const empty = { items: [], nextCursor: null };
const event = () => ({ member: 'staff@example.com', occurred_at: '2026-11-13T01:00:00Z', action: 'report.created', title: 'Acme report', project: 'Acme', artifact_url: 'https://example.com/report/1' });
const send = async (bearer: string | undefined, body: unknown = event(), id: string | undefined = 'report-1') => {
  const response = await fetch(`${base}/v1/events`, { method: 'POST', headers: {
    'Content-Type': 'application/json', ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}), ...(id === undefined ? {} : { 'Idempotency-Key': id }),
  }, body: JSON.stringify(body) });
  return { status: response.status, headers: response.headers, body: await response.json() };
};
const issue = (body: unknown = { scopes: ['events:write'], allowedMemberIds: [staffId] }, id = source) => admin.request('POST', `/api/sources/${id}/keys`, body);

beforeAll(async () => {
  database = await startTestDatabase();
  const auth = new AuthService(database.auth);
  const members = new MemberService(database.runtime, auth);
  orgId = (await database.owner.query("INSERT INTO boss.orgs (name) VALUES ('Acme') RETURNING id")).rows[0].id;
  const other = (await database.owner.query("INSERT INTO boss.orgs (name) VALUES ('Other Acme') RETURNING id")).rows[0].id;
  for (const name of ['admin', 'staff']) {
    const memberId = (await database.owner.query("INSERT INTO boss.members (org_id, kind, name, email) VALUES ($1, 'human', $2, $3) RETURNING id", [orgId, name, `${name}@example.com`])).rows[0].id;
    if (name === 'admin') await database.owner.query("INSERT INTO boss.grants (org_id, member_id, role_code, scope_kind) VALUES ($1, $2, 'system_admin', 'org')", [orgId, memberId]);
    else staffId = memberId;
    await auth.setPassword({ orgId, memberId, email: `${name}@example.com` }, 'example password 1');
  }
  foreignMember = (await database.owner.query("INSERT INTO boss.members (org_id, kind, name, email) VALUES ($1, 'human', 'Other', 'other@example.com') RETURNING id", [other])).rows[0].id;
  foreignSource = (await database.owner.query("INSERT INTO boss.sources (org_id, kind, name) VALUES ($1, 'system', 'Other system') RETURNING id", [other])).rows[0].id;
  const credentials = new ApiKeyCredentials(database.auth, () => clock);
  foreignKey = (await credentials.issue(other, foreignSource, { scopes: ['events:write'], allowedMemberIds: [foreignMember] }, foreignMember)).id;
  app = await createApplication({ probes: { database: async () => 'ok', redis: async () => 'ok', worker: async () => 'ok' }, auth, members, cookieSecure: false,
    sources: new SourceService(database.runtime, credentials, () => clock, new Map(), { lock: lockWorkDate, request: requestWorkRefresh }), limiter: new MemoryRateLimiter(() => clock.getTime()),
  });
  await app.listen(0, '127.0.0.1');
  base = `http://127.0.0.1:${(app.getHttpServer().address() as { port: number }).port}`;
  expect((await admin.login('admin@example.com', 'example password 1')).status).toBe(200);
  expect((await staff.login('staff@example.com', 'example password 1')).status).toBe(200);
});

afterAll(async () => { await app?.close(); await database?.close(); });

describe('system sources and API keys', () => {
  const operations = () => [
    ['GET', '/api/sources', undefined], ['POST', '/api/sources', { name: 'Acme', kind: 'system' }],
    ['GET', `/api/sources/${foreignSource}/keys`, undefined],
    ['POST', `/api/sources/${foreignSource}/keys`, { scopes: ['events:write'], allowedMemberIds: [staffId] }],
    ['DELETE', `/api/keys/${foreignKey}`, undefined],
  ] as const;

  it('requires login, action permission and CSRF on every management endpoint', async () => {
    const anonymous = new Browser(() => base);
    for (const [method, path, body] of operations()) {
      expect((await anonymous.request(method, path, body)).status).toBe(401);
      expect((await staff.request(method, path, body)).status).toBe(403);
      if (method !== 'GET') expect((await admin.request(method, path, body, { csrf: false })).status).toBe(403);
    }
  });

  it('starts empty, creates a real source, and hides foreign and invalid IDs', async () => {
    const list = await admin.request('GET', '/api/sources');
    expect(list.status).toBe(200);
    expect(list.body).toEqual(empty);
    expect(list.headers.get('cache-control')).toBe('no-store');
    const created = await admin.request('POST', '/api/sources', { name: ' Acme reports ', kind: 'system' });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ name: 'Acme reports', kind: 'system', events: 0, lastSeenAt: null });
    source = created.body.id;
    for (const id of [foreignSource, 'invalid', '00000000-0000-4000-8000-000000000001']) {
      expect((await issue(undefined, id)).status).toBe(404);
      expect((await admin.request('GET', `/api/sources/${id}/keys`)).status).toBe(404);
    }
    expect((await admin.request('DELETE', `/api/keys/${foreignKey}`)).status).toBe(404);
    expect((await admin.request('DELETE', '/api/keys/invalid')).status).toBe(404);
  });

  it('validates strict bodies, pagination, scopes, expiry and member ownership', async () => {
    for (const body of [{}, { name: ' ' }, { name: 'Acme', kind: 'git' }, { name: 'Acme', kind: 'system', orgId }]) {
      const response = await admin.request('POST', '/api/sources', body);
      expect(response.status).toBe(422);
      expect(response.body.details).toEqual(expect.any(Array));
    }
    for (const query of ['limit=201', 'limit=0', 'cursor=invalid', 'extra=1']) expect((await admin.request('GET', `/api/sources?${query}`)).status).toBe(422);
    for (const body of [{}, { scopes: [], allowedMemberIds: [staffId] }, { scopes: ['admin'], allowedMemberIds: [staffId] }, { scopes: ['events:write'], allowedMemberIds: [] }, { scopes: ['events:write'], allowedMemberIds: [staffId], expiresAt: '2020-01-01T00:00:00Z' }]) expect((await issue(body)).status).toBe(422);
    expect((await issue({ scopes: ['events:write'], allowedMemberIds: [foreignMember] })).status).toBe(404);
  });

  it('returns the plaintext once, stores only a digest, and lists metadata without secrets', async () => {
    const issued = await issue();
    expect(issued.status).toBe(201);
    token = issued.body.token;
    key = issued.body.id;
    expect(token).toMatch(/^boss_[A-Za-z0-9_-]{43}$/);
    const stored = (await database.owner.query('SELECT * FROM boss_auth.api_keys WHERE id = $1', [key])).rows[0];
    expect(stored.digest).toEqual(digestToken(token));
    expect(JSON.stringify(stored)).not.toContain(token);
    const list = await admin.request('GET', `/api/sources/${source}/keys`);
    expect(list.body.items[0]).toMatchObject({ id: key, prefix: token.slice(0, 13), scopes: ['events:write'], allowedMemberIds: [staffId], revokedAt: null });
    expect(JSON.stringify(list.body)).not.toContain(token);
    const audits = (await database.owner.query("SELECT * FROM boss.audit_events WHERE target_kind = 'source'")).rows;
    expect(audits.map(row => row.action)).toEqual(expect.arrayContaining(['source.created', 'source.key.created']));
    expect(JSON.stringify(audits)).not.toContain(token);
  });

  it('paginates sources and key metadata deterministically', async () => {
    await admin.request('POST', '/api/sources', { name: 'Second', kind: 'system' });
    const first = await admin.request('GET', '/api/sources?limit=1');
    const second = await admin.request('GET', `/api/sources?limit=1&cursor=${first.body.nextCursor}`);
    expect(first.body.items).toHaveLength(1);
    expect(second.body.items).toHaveLength(1);
    expect(second.body.items[0].id).not.toBe(first.body.items[0].id);
    expect(second.body.nextCursor).toBeNull();
    expect((await admin.request('GET', `/api/sources/${source}/keys?cursor=invalid`)).status).toBe(422);
  });

  it('rolls back key creation and revocation when their audit cannot be stored', async () => {
    await database.owner.query(`CREATE FUNCTION boss.reject_key_audit() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.action IN ('source.key.created', 'source.key.revoked') THEN RAISE EXCEPTION 'Injected audit failure'; END IF; RETURN NEW; END $$;
      CREATE TRIGGER reject_key_audit BEFORE INSERT ON boss.audit_events FOR EACH ROW EXECUTE FUNCTION boss.reject_key_audit()`);
    try {
      const before = Number((await database.owner.query('SELECT count(*) FROM boss_auth.api_keys WHERE source_id = $1', [source])).rows[0].count);
      expect((await issue()).status).toBe(500);
      expect(Number((await database.owner.query('SELECT count(*) FROM boss_auth.api_keys WHERE source_id = $1', [source])).rows[0].count)).toBe(before);
      expect((await admin.request('DELETE', `/api/keys/${key}`)).status).toBe(500);
      expect((await database.owner.query('SELECT revoked_at FROM boss_auth.api_keys WHERE id = $1', [key])).rows[0].revoked_at).toBeNull();
      expect((await send(token, { ...event(), member: 'other@example.com' }, 'after-audit-failure')).status).toBe(404);
    } finally {
      await database.owner.query('DROP TRIGGER reject_key_audit ON boss.audit_events; DROP FUNCTION boss.reject_key_audit()');
    }
  });

  it('accepts an event and safely deduplicates concurrent retries', async () => {
    const results = await Promise.all(Array.from({ length: 4 }, () => send(token)));
    expect(results.every(result => result.status === 200)).toBe(true);
    expect(results.filter(result => result.body.status === 'accepted')).toHaveLength(1);
    expect(new Set(results.map(result => result.body.id)).size).toBe(1);
    expect((await database.owner.query('SELECT * FROM boss.activity_events WHERE source_id = $1', [source])).rows).toHaveLength(1);
    expect((await send(token, { ...event(), title: 'Changed' })).status).toBe(409);
    const list = await admin.request('GET', '/api/sources');
    expect(list.body.items.find((item: { id: string }) => item.id === source)).toMatchObject({ events: 1, lastSeenAt: clock.toISOString() });
  });

  it('enforces scopes, active members, source state, and member whitelists on every event', async () => {
    const restricted = await issue({ scopes: ['events:report.created'], allowedMemberIds: [staffId] });
    expect((await send(restricted.body.token, event(), 'limited')).status).toBe(200);
    expect((await send(restricted.body.token, { ...event(), action: 'deploy.completed' }, 'scope')).status).toBe(403);
    expect((await send(token, { ...event(), member: 'admin@example.com' }, 'member')).status).toBe(404);
    expect((await send(token, { ...event(), member: 'other@example.com' }, 'foreign')).status).toBe(404);
    await database.owner.query("UPDATE boss.members SET status = 'disabled' WHERE id = $1", [staffId]);
    expect((await send(token, event(), 'disabled')).status).toBe(404);
    expect((await issue()).status).toBe(404);
    await database.owner.query("UPDATE boss.members SET status = 'active' WHERE id = $1", [staffId]);
    await database.owner.query("UPDATE boss.sources SET status = 'disabled' WHERE id = $1", [source]);
    expect((await send(token, event(), 'source-disabled')).status).toBe(401);
    await database.owner.query("UPDATE boss.sources SET status = 'active' WHERE id = $1", [source]);
  });

  it('refreshes historical work with scoped, redacted activity events and deduplicates the refresh', async () => {
    const date = '2026-11-11';
    const session = (await database.owner.query("INSERT INTO boss.ai_sessions(org_id,member_id,tool,external_id,project,turns,started_at,ended_at) VALUES($1,$2,'codex','event-work','Acme',1,$3,$3) RETURNING id", [orgId, staffId, `${date}T01:00:00Z`])).rows[0].id;
    await database.owner.query("INSERT INTO boss.usage_records(org_id,member_id,session_id,tool,model,bucket_start,input,output,cache_read,cache_write) VALUES($1,$2,$3,'codex','test',$4,10,0,0,0)", [orgId, staffId, session, `${date}T01:00:00Z`]);
    const body = { ...event(), occurred_at: `${date}T02:00:00Z`, title: '完成报告 contact@example.com', artifact_url: 'https://example.com/report/1?token=private#fragment' };
    const accepted = await send(token, body, 'historical-work');
    expect(accepted.status).toBe(200);
    const refresh = await database.owner.query('SELECT revision FROM boss.evidence_refreshes WHERE member_id=$1 AND local_date=$2', [staffId, date]);
    expect(refresh.rows).toHaveLength(1);
    expect((await send(token, body, 'historical-work')).body.status).toBe('duplicate');
    expect((await database.owner.query('SELECT revision FROM boss.evidence_refreshes WHERE member_id=$1 AND local_date=$2', [staffId, date])).rows).toEqual(refresh.rows);
    let seen: DigestInput | undefined;
    const pipeline = new DigestPipeline(database.runtime, { name: 'fake', promptVersion: 'test', async complete(input) {
      seen = input;
      return { output: { summary: '公开报告', next: [], tasks: input.candidates.map(candidate => ({ index: candidate.index, title: '项目报告', status: 'done' as const, type: '产品能力' as const, business: 70, completion: 80, reuse: 60, strategy: 50, reason: '业务报告已完成' })) } };
    } });
    await pipeline.run(orgId, staffId, date);
    expect(seen?.candidates[0]).toMatchObject({ events: [{ action: 'report.created', title: '完成报告 [已脱敏]' }] });
    expect(JSON.stringify(seen)).not.toContain('contact@example.com');
    expect(JSON.stringify(seen)).not.toContain('token=private');
    const stored = (await database.owner.query('SELECT title,payload FROM boss.activity_events WHERE id=$1', [accepted.body.id])).rows[0];
    expect(stored.payload).toEqual({ artifact_url: 'https://example.com/report/1' });
    expect(stored.title).not.toContain('contact@example.com');
    expect((await database.owner.query('SELECT revision=processed_revision AS done FROM boss.evidence_refreshes WHERE member_id=$1 AND local_date=$2', [staffId, date])).rows[0].done).toBe(true);
  });

  it('requires a valid key, idempotency header and strict event fields', async () => {
    for (const bearer of [undefined, 'invalid', `boss_${'a'.repeat(43)}`]) expect((await send(bearer)).status).toBe(401);
    for (const body of [{}, { ...event(), artifact_url: 'not-a-url' }, { ...event(), artifact_url: 'javascript:alert(1)' }, { ...event(), org_id: orgId }, { ...event(), occurred_at: 'yesterday' }]) expect((await send(token, body)).status).toBe(422);
    // fetch omits the header for the dedicated missing-header check.
    const response = await fetch(`${base}/v1/events`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify(event()) });
    expect(response.status).toBe(422);
    expect((await send(token, event(), ' ')).status).toBe(422);
  });

  it('limits each key to 120 requests per minute and resets the window', async () => {
    const issued = await issue();
    for (let i = 0; i < 120; i++) expect((await send(issued.body.token, event(), `rate-${i}`)).status).toBe(200);
    const limited = await send(issued.body.token);
    expect(limited.status).toBe(429);
    expect(limited.headers.get('retry-after')).toBe('60');
    expect((await send(token, event(), 'independent')).status).toBe(200);
    clock = new Date(clock.getTime() + 60_001);
    expect((await send(issued.body.token, event(), 'reset')).status).toBe(200);
  });

  it('expires and revokes keys immediately, including repeated revocation', async () => {
    const expiresAt = new Date(clock.getTime() + 1000).toISOString();
    const expiring = await issue({ scopes: ['events:write'], allowedMemberIds: [staffId], expiresAt });
    expect((await send(expiring.body.token, event(), 'before-expiry')).status).toBe(200);
    clock = new Date(clock.getTime() + 1000);
    expect((await send(expiring.body.token)).status).toBe(401);
    expect((await admin.request('DELETE', `/api/keys/${key}`)).status).toBe(204);
    expect((await admin.request('DELETE', `/api/keys/${key}`)).status).toBe(204);
    expect((await send(token)).status).toBe(401);
    expect((await admin.request('DELETE', '/api/keys/00000000-0000-4000-8000-000000000001')).status).toBe(404);
  });

  it('forces RLS and separates business and credential database roles', async () => {
    await withOrgTransaction(database.runtime, { orgId }, async ({ client }) => {
      expect((await client.query('SELECT id FROM boss.sources WHERE id = $1', [foreignSource])).rows).toEqual([]);
      expect((await client.query('SELECT * FROM boss.activity_events WHERE org_id <> $1', [orgId])).rows).toEqual([]);
    });
    await expect(database.runtime.query('SELECT * FROM boss_auth.api_keys')).rejects.toThrow(/permission denied/);
    await expect(database.auth.query('SELECT * FROM boss.activity_events')).rejects.toThrow(/permission denied/);
    await expect(database.auth.query('SELECT * FROM boss.audit_events')).rejects.toThrow(/permission denied/);
    const tables = (await database.owner.query("SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid IN ('boss.sources'::regclass, 'boss.activity_events'::regclass)")).rows;
    expect(tables).toHaveLength(2);
    expect(tables.every(table => table.relrowsecurity && table.relforcerowsecurity)).toBe(true);
  });
});
