import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { startTestDatabase, type TestDatabase } from '../../database/tests/postgres.js';
import { withOrgTransaction } from '../../database/src/transactions.js';
import { MemberDigestService, type PrivateChannel } from '../src/member-digests.js';
import { PushService, runPushCycle } from '../src/service.js';
import type { Actor } from '../../authz/src/index.js';

let db: TestDatabase;
let org: string;
let staff: string;
let admin: Actor;
const now = new Date('2026-11-10T15:30:00Z');
const messages: { card: unknown; id: string; recipient: string }[] = [];
let found = true;
let nextUnknown = false;
const app: PrivateChannel = {
  appId: 'cli_acme',
  async lookupEmails(emails) { return new Map(found ? emails.filter(email => email === 'staff@example.com').map(email => [email, 'ou_staff']) : []); },
  async send(card, context) {
    messages.push({ card, ...context! });
    if (nextUnknown) { nextUnknown = false; return { status: 'unknown', error: '结果未知' }; }
    return { status: 'sent', externalMessageId: 'om_private' };
  },
};
const service = () => new MemberDigestService(db.runtime, app);
const push = () => new PushService(db.runtime, null, null, () => now, service());

beforeAll(async () => {
  db = await startTestDatabase();
  org = (await db.owner.query<{ id: string }>("INSERT INTO boss.orgs (name) VALUES ('Acme') RETURNING id")).rows[0]!.id;
  staff = (await db.owner.query<{ id: string }>("INSERT INTO boss.members (org_id, kind, name, email) VALUES ($1, 'human', 'Staff', 'staff@example.com') RETURNING id", [org])).rows[0]!.id;
  admin = { orgId: org, memberId: staff, departmentId: null, grants: [{ role: 'system_admin', scope: { kind: 'org' } }] };
  await db.owner.query(
    `INSERT INTO boss.daily_digests (org_id, member_id, local_date, summary, todo, source, pipeline_version, generated_at)
     VALUES ($1, $2, '2026-11-10', 'DO NOT SEND RAW PRIVATE SUMMARY', '{"done":[],"doing":[],"next":[]}', 'rules', 'v1', $3)`, [org, staff, now]);
  await db.owner.query(
    `INSERT INTO boss.usage_daily (org_id, member_id, local_date, tool, model, project, input, output, cache_read, cache_write, cost_minor, sessions)
     VALUES ($1, $2, '2026-11-10', 'codex', 'example', 'Acme', 100, 10, 0, 0, 1, 1)`, [org, staff]);
  for (const [title, privateTask] of [['Public task', false], ['PRIVATE TASK', true]] as const) await db.owner.query(
    `INSERT INTO boss.tasks (org_id, member_id, local_date, group_key, title, project, status, private, started_at, ended_at)
     VALUES ($1, $2, '2026-11-10', $3, $3, 'Acme', 'done', $4, $5, $5)`, [org, staff, title, privateTask, now]);
});
afterAll(async () => { await db?.close(); });
beforeEach(async () => {
  messages.length = 0; found = true; nextUnknown = false;
  await db.owner.query('DELETE FROM boss.push_outbox');
  await db.owner.query('DELETE FROM boss.member_channels');
  await db.owner.query("UPDATE boss.members SET status = 'active', email = 'staff@example.com' WHERE id = $1", [staff]);
  await db.owner.query("UPDATE boss.daily_digests SET status = 'draft', todo_edited = false, todo = '{\"done\":[],\"doing\":[],\"next\":[]}'");
  await db.owner.query("UPDATE boss.tasks SET private = (title = 'PRIVATE TASK')");
  await db.owner.query("UPDATE boss.push_rules SET enabled = true WHERE kind = 'member_digest'");
});

describe('employee private digests', () => {
  it('reports configured push channels and verifies the current member binding', async () => {
    const schedule = () => withOrgTransaction(db.runtime, admin, ({ client }) => push().schedule(client, staff));
    expect(await schedule()).toMatchObject({ delivery: 'not_bound', teamDelivery: 'not_connected' });
    await push().syncMembers(admin);
    expect(await schedule()).toMatchObject({ delivery: 'connected' });
    await db.owner.query("UPDATE boss.members SET email='changed@example.com' WHERE id=$1", [staff]);
    expect(await schedule()).toMatchObject({ delivery: 'not_bound' });
    expect(await withOrgTransaction(db.runtime, admin, ({ client }) => new PushService(db.runtime, app).schedule(client, staff))).toMatchObject({ delivery: 'not_connected', teamDelivery: 'connected' });
  });

  it('refreshes a queued card after the employee marks its task private', async () => {
    await push().syncMembers(admin);
    await withOrgTransaction(db.runtime, { orgId: org }, ({ client }) => service().enqueue(client, org, now, null));
    expect(JSON.stringify((await db.owner.query('SELECT payload FROM boss.push_outbox')).rows)).toContain('Public task');
    await db.owner.query('UPDATE boss.tasks SET private = true');
    expect(await runPushCycle(db.runtime, null, null, now, service())).toEqual({ queued: 0, delivered: 1 });
    expect(JSON.stringify(messages)).not.toMatch(/Public task|PRIVATE TASK|RAW PRIVATE/);
    expect(JSON.stringify((await db.owner.query('SELECT payload FROM boss.push_outbox')).rows)).not.toContain('Public task');
  });

  it('refreshes employee edits before a pending private card is sent', async () => {
    await db.owner.query('UPDATE boss.tasks SET private = false');
    await push().syncMembers(admin);
    await withOrgTransaction(db.runtime, { orgId: org }, ({ client }) => service().enqueue(client, org, now, null));
    await db.owner.query(`UPDATE boss.daily_digests SET todo_edited = true,
      todo = '{"done":[{"text":"Newest employee edit","tag":""}],"doing":[],"next":[]}'`);
    await runPushCycle(db.runtime, null, null, now, service());
    expect(JSON.stringify(messages)).toContain('Newest employee edit');
    expect(JSON.stringify(messages)).not.toContain('Public task');
  });
  it('binds a member by email and sends one private card with a stored external message ID', async () => {
    expect(await push().syncMembers(admin)).toMatchObject({ total: 1, bound: 1 });
    expect(await runPushCycle(db.runtime, null, null, now, service())).toEqual({ queued: 1, delivered: 1 });
    expect(await runPushCycle(db.runtime, null, null, now, service())).toEqual({ queued: 0, delivered: 0 });
    expect(messages).toHaveLength(1);
    expect(messages[0]!.recipient).toBe('ou_staff');
    expect(JSON.stringify(messages)).toContain('Public task');
    expect(JSON.stringify(messages)).not.toMatch(/PRIVATE TASK|RAW PRIVATE/);
    expect((await db.owner.query('SELECT channel, recipient, external_message_id FROM boss.push_outbox')).rows)
      .toEqual([{ channel: 'feishu_dm', recipient: 'ou_staff', external_message_id: 'om_private' }]);
  });

  it('shows unbound and missing-configuration states and rejects a staff sync', async () => {
    found = false;
    expect(await push().syncMembers(admin)).toMatchObject({ bound: 0 });
    expect((await push().view(admin)).memberBindings?.members[0]).toMatchObject({ state: 'not_found' });
    expect(await runPushCycle(db.runtime, null, null, now, service())).toEqual({ queued: 0, delivered: 0 });
    await expect(push().syncMembers({ ...admin, grants: [] })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(new PushService(db.runtime, null).syncMembers(admin)).rejects.toMatchObject({ code: 'CHANNEL_NOT_CONFIGURED' });
    await expect(service().sync({ ...admin, grants: [] })).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('keeps employee ToDo edits in private cards when the day contains no private tasks', async () => {
    await db.owner.query('UPDATE boss.tasks SET private = false');
    await db.owner.query(`UPDATE boss.daily_digests SET todo_edited = true,
      todo = '{"done":[{"text":"Edited public item","tag":""}],"doing":[],"next":[{"text":"Next public item","tag":""}]}'`);
    await push().syncMembers(admin);
    await runPushCycle(db.runtime, null, null, now, service());
    expect(JSON.stringify(messages)).toContain('Edited public item');
    expect(JSON.stringify(messages)).toContain('Next public item');
  });

  it('shows missing emails, does not queue before the schedule, and does not send for disabled members', async () => {
    await db.owner.query('UPDATE boss.members SET email = NULL WHERE id = $1', [staff]);
    expect((await push().syncMembers(admin)).members[0]?.state).toBe('missing_email');
    await db.owner.query("UPDATE boss.members SET email = 'staff@example.com' WHERE id = $1", [staff]);
    await push().syncMembers(admin);
    expect(await runPushCycle(db.runtime, null, null, new Date('2026-11-10T14:00:00Z'), service())).toEqual({ queued: 0, delivered: 0 });
    await db.owner.query("UPDATE boss.members SET status = 'disabled' WHERE id = $1", [staff]);
    expect(await runPushCycle(db.runtime, null, null, now, service())).toEqual({ queued: 0, delivered: 0 });
    expect((await push().view(admin)).memberBindings).toMatchObject({ total: 0, bound: 0 });
  });

  it('retains the private channel and outbox UUID when an administrator retries an unknown result', async () => {
    await push().syncMembers(admin);
    nextUnknown = true;
    await runPushCycle(db.runtime, null, null, now, service());
    const id = (await db.owner.query<{ id: string }>('SELECT id FROM boss.push_outbox')).rows[0]!.id;
    await expect(new PushService(db.runtime, app, null, () => now).retry(admin, id)).rejects.toMatchObject({ code: 'CHANNEL_NOT_CONFIGURED' });
    expect(await push().retry(admin, id)).toMatchObject({ channel: 'feishu_dm', status: 'sent' });
    expect(messages).toHaveLength(2);
    expect(messages[0]?.id).toBe(messages[1]?.id);
    expect(messages[0]?.recipient).toBe(messages[1]?.recipient);
  });

  it('does not persist a stale directory response after the member email changes', async () => {
    const changing: PrivateChannel = { ...app, async lookupEmails() {
      await db.owner.query("UPDATE boss.members SET email = 'new@example.com' WHERE id = $1", [staff]);
      return new Map([['staff@example.com', 'ou_old']]);
    } };
    expect(await new MemberDigestService(db.runtime, changing).sync(admin)).toMatchObject({ bound: 0 });
    expect((await db.owner.query('SELECT * FROM boss.member_channels')).rows).toEqual([]);
  });

  it('does not erase verified bindings when the directory is unavailable', async () => {
    await push().syncMembers(admin);
    const offline: PrivateChannel = { ...app, async lookupEmails() { throw new Error('private provider data'); } };
    await expect(new MemberDigestService(db.runtime, offline).sync(admin)).rejects.toMatchObject({ code: 'CHANNEL_UNAVAILABLE' });
    expect((await push().view(admin)).memberBindings?.bound).toBe(1);
  });

  it('does not send when the rule is disabled, the draft is confirmed, or the recipient identity changes', async () => {
    await push().syncMembers(admin);
    await withOrgTransaction(db.runtime, { orgId: org }, ({ client }) => service().enqueue(client, org, now, 'https://boss.example.com'));
    await db.owner.query("UPDATE boss.members SET email = 'different@example.com' WHERE id = $1", [staff]);
    expect(await runPushCycle(db.runtime, null, null, now, service())).toEqual({ queued: 0, delivered: 0 });
    expect(messages).toEqual([]);
    await db.owner.query("UPDATE boss.members SET email = 'staff@example.com' WHERE id = $1", [staff]);
    await db.owner.query("UPDATE boss.daily_digests SET status = 'confirmed'");
    expect(await runPushCycle(db.runtime, null, null, now, service())).toEqual({ queued: 0, delivered: 0 });
    await db.owner.query("UPDATE boss.daily_digests SET status = 'draft'");
    await db.owner.query("UPDATE boss.push_rules SET enabled = false WHERE kind = 'member_digest'");
    expect(await runPushCycle(db.runtime, null, null, now, service())).toEqual({ queued: 0, delivered: 0 });
  });

  it('enforces RLS and composite member references for bindings', async () => {
    await push().syncMembers(admin);
    const foreignOrg = (await db.owner.query<{ id: string }>("INSERT INTO boss.orgs (name) VALUES ('Other Acme') RETURNING id")).rows[0]!.id;
    expect(await withOrgTransaction(db.runtime, { orgId: foreignOrg }, async ({ client }) => (await client.query('SELECT * FROM boss.member_channels')).rows)).toEqual([]);
    await expect(withOrgTransaction(db.runtime, { orgId: org }, ({ client }) => client.query(
      "INSERT INTO boss.member_channels (org_id, member_id, channel, app_id, email) VALUES ($1, $2, 'feishu_dm', 'cli_acme', 'x@example.com')", [foreignOrg, staff]))).rejects.toThrow();
    const foreignMember = (await db.owner.query<{ id: string }>("INSERT INTO boss.members (org_id, kind, name) VALUES ($1, 'human', 'Foreign staff') RETURNING id", [foreignOrg])).rows[0]!.id;
    await expect(withOrgTransaction(db.runtime, { orgId: org }, ({ client }) => client.query(
      "INSERT INTO boss.member_channels (org_id, member_id, channel, app_id) VALUES ($1, $2, 'feishu_dm', 'cli_acme')", [org, foreignMember]))).rejects.toThrow(/foreign key/);
  });
});
