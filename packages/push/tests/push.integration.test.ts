import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import pg from 'pg';
import { AuthService } from '../../authn/src/auth-service.js';
import { DeviceCredentials } from '../../authn/src/devices.js';
import { startTestDatabase, type TestDatabase } from '../../database/tests/postgres.js';
import { DomainError } from '../../iam/src/errors.js';
import { MemberService } from '../../iam/src/members.js';
import { DeviceService } from '../../ingest/src/devices.js';
import { IngestService } from '../../ingest/src/ingest.js';
import type { SendResult } from '../src/feishu.js';
import { MemberDigestService } from '../src/member-digests.js';
import { deliverDue, PushService, runPushCycle, type PushChannel } from '../src/service.js';

let database: TestDatabase;
let members: MemberService;
let orgId: string;
let ids: Record<'admin' | 'boss' | 'staff', string>;
const actor = async (memberId: string) => (await members.loadActor(orgId, memberId))!;
const ownerActor = async () => {
  const admin = await actor(ids.admin);
  return { ...admin, grants: [...admin.grants, { role: 'boss' as const, scope: { kind: 'org' as const } }] };
};
const code = async (work: Promise<unknown>) => {
  try {
    await work;
    return 'OK';
  } catch (error) {
    if (error instanceof DomainError) return error.code;
    throw error;
  }
};

/** 记录收到的卡片，按预设依次返回结果。 */
class FakeChannel implements PushChannel {
  readonly cards: { header: { title: { content: string } } }[] = [];
  constructor(public results: SendResult[] = []) {}
  async send(card: unknown): Promise<SendResult> {
    this.cards.push(card as FakeChannel['cards'][number]);
    return this.results.shift() ?? { status: 'sent' };
  }
}

// 2026-11-10 09:30（上海）
const at = (iso: string) => new Date(iso);
const morning = at('2026-11-10T01:30:00Z');

beforeAll(async () => {
  database = await startTestDatabase();
  members = new MemberService(database.runtime, new AuthService(database.auth));
  orgId = (await database.owner.query<{ id: string }>("INSERT INTO boss.orgs (name) VALUES ('Acme') RETURNING id")).rows[0]!.id;
  const add = async (name: string) => (await database.owner.query<{ id: string }>("INSERT INTO boss.members (org_id, kind, name) VALUES ($1, 'human', $2) RETURNING id", [orgId, name])).rows[0]!.id;
  ids = { admin: await add('系统管理员'), boss: await add('老板'), staff: await add('研发员工') };
  await database.owner.query("INSERT INTO boss.grants (org_id, member_id, role_code, scope_kind) VALUES ($1, $2, 'system_admin', 'org'), ($1, $3, 'boss', 'org')", [orgId, ids.admin, ids.boss]);

  // 研发员工：昨天与今天各有用量，昨天两项任务（一项私人），今天成本较高
  const clock = () => at('2026-11-10T01:00:00Z');
  const devices = new DeviceService(database.runtime, new DeviceCredentials(database.auth, clock), clock);
  const ingest = new IngestService(database.runtime, clock);
  const device = (await devices.authenticate((await devices.pair({ code: (await devices.createPairingCode(await actor(ids.staff))).code, name: 'mac', platform: 'darwin' })).token))!;
  await ingest.recordSessions(device, [
    { tool: 'codex', externalId: 'y', project: 'boss-ai', turns: 1, startedAt: '2026-11-09T02:00:00Z', endedAt: '2026-11-09T02:00:00Z' },
    { tool: 'codex', externalId: 't', project: 'boss-ai', turns: 1, startedAt: '2026-11-10T00:00:00Z', endedAt: '2026-11-10T00:00:00Z' },
  ]);
  await ingest.recordUsage(device, [
    { tool: 'codex', sessionExternalId: 'y', model: 'gpt-6.1', bucketStart: '2026-11-09T02:00:00Z', input: 100_000, output: 10_000, cacheRead: 0, cacheWrite: 0 },
    { tool: 'codex', sessionExternalId: 't', model: 'gpt-6.1', bucketStart: '2026-11-10T00:00:00Z', input: 1_000_000, output: 100_000, cacheRead: 0, cacheWrite: 0 },
  ]);
  const task = async (title: string, isPrivate: boolean, score: number | null) => {
    const id = (await database.owner.query<{ id: string }>(
      `INSERT INTO boss.tasks (org_id, member_id, local_date, group_key, title, project, status, private, started_at, ended_at)
       VALUES ($1, $2, '2026-11-09', $3, $3, 'boss-ai', 'done', $4, now(), now()) RETURNING id`, [orgId, ids.staff, title, isPrivate])).rows[0]!.id;
    if (score !== null) {
      await database.owner.query("INSERT INTO boss.value_assessments (task_id, org_id, model_version, dimensions, score, grade, reason) VALUES ($1, $2, 'v1', '{}', $3, 'B', '依据')", [id, orgId, score]);
    }
  };
  await task('采集修复', false, 72);
  await task('私人事务', true, 90);
}, 120_000);

afterAll(async () => {
  await database?.close();
});

beforeEach(async () => {
  await database.owner.query('DELETE FROM boss.push_outbox');
  await database.owner.query('DELETE FROM boss.budget_policies');
  await database.owner.query("UPDATE boss.push_rules SET enabled = true WHERE kind = 'budget_alert'");
  await database.owner.query("UPDATE boss.push_rules SET enabled = true, local_time = '09:00' WHERE kind = 'team_digest'");
});

const outbox = async () => (await database.owner.query<{ kind: string; status: string; attempts: number; dedupe_key: string; last_error: string | null }>(
  'SELECT kind, status, attempts, dedupe_key, last_error FROM boss.push_outbox ORDER BY created_at')).rows;

describe('push cycle', () => {
  it('delivers using a one-connection pool without a nested connection wait', async () => {
    const pool = new pg.Pool({ ...database.runtime.options, max: 1, connectionTimeoutMillis: 1000 });
    try {
      await database.owner.query(
        `INSERT INTO boss.push_outbox (org_id, kind, dedupe_key, channel, title, payload, next_attempt_at)
         VALUES ($1, 'test', 'single-connection', 'feishu_group', 'test', '{}', $2)`, [orgId, morning]);
      const send = { async send() { return { status: 'sent' as const }; } };
      expect(await deliverDue(pool, orgId, send, morning)).toBe(1);
      expect(await outbox()).toMatchObject([{ status: 'sent', attempts: 1 }]);
      const locks = await pool.query<{ count: number }>("SELECT count(*)::int AS count FROM pg_locks WHERE pid = pg_backend_pid() AND locktype = 'advisory'");
      expect(locks.rows[0]?.count).toBe(0);
    } finally { await pool.end(); }
  });
  it('claims only the message being sent even when the planner uses nested loops', async () => {
    // 限制测试连接的计划选项，覆盖嵌套循环重复扫描 LIMIT 锁定子查询的情况。
    const pool = new pg.Pool({ ...database.runtime.options, max: 4,
      options: '-c enable_hashjoin=off -c enable_mergejoin=off -c enable_material=off' });
    let started!: () => void;
    let release!: () => void;
    const sending = new Promise<void>(resolve => { started = resolve; });
    const released = new Promise<void>(resolve => { release = resolve; });
    let snapshot: { dedupe_key: string; status: string }[] = [];
    let sends = 0;
    for (const [index, key] of ['first', 'second'].entries()) await database.owner.query(
      `INSERT INTO boss.push_outbox (org_id, kind, dedupe_key, channel, title, payload, next_attempt_at)
       VALUES ($1, 'test', $2, 'feishu_group', $2, '{}', $3)`, [orgId, key, new Date(morning.getTime() - 1000 + index)]);
    const channel: PushChannel = { async send() {
      sends += 1;
      if (sends === 1) {
        snapshot = (await database.owner.query<{ dedupe_key: string; status: string }>(
          'SELECT dedupe_key, status FROM boss.push_outbox WHERE org_id = $1 ORDER BY dedupe_key', [orgId])).rows;
        started();
        await released;
      }
      return { status: 'sent' };
    } };
    const delivery = deliverDue(pool, orgId, channel, morning);
    try {
      await Promise.race([sending, delivery.then(() => { throw new Error('Expected a send in progress'); })]);
      expect(snapshot).toEqual([{ dedupe_key: 'first', status: 'unknown' }, { dedupe_key: 'second', status: 'pending' }]);
    } finally {
      release();
      try { await delivery; } finally { await pool.end(); }
    }
    expect(sends).toBe(2);
    expect(await outbox()).toMatchObject([{ status: 'sent', attempts: 1 }, { status: 'sent', attempts: 1 }]);
  });

  it('claims a due message only once while another worker is still sending it', async () => {
    let started!: () => void;
    let release!: () => void;
    const sending = new Promise<void>(resolve => { started = resolve; });
    const released = new Promise<void>(resolve => { release = resolve; });
    let sends = 0;
    const channel: PushChannel = { async send() {
      sends += 1;
      started();
      await released;
      return { status: 'sent' };
    } };
    const first = runPushCycle(database.runtime, channel, null, morning);
    try {
      await sending;
      expect(await runPushCycle(database.runtime, channel, null, morning)).toEqual({ queued: 0, delivered: 0 });
      const messageId = (await database.owner.query<{ id: string }>('SELECT id FROM boss.push_outbox WHERE org_id = $1', [orgId])).rows[0]!.id;
      const push = new PushService(database.runtime, channel, null, () => morning);
      expect(await code(push.retry(await actor(ids.admin), messageId))).toBe('PUSH_NOT_RETRYABLE');
      expect(sends).toBe(1);
    } finally {
      release();
      await first;
    }
    expect(await outbox()).toMatchObject([{ status: 'sent', attempts: 1 }]);
  });

  it('keeps an unexpected send failure unknown and still delivers the next message', async () => {
    for (const [index, key] of ['first', 'second'].entries()) {
      await database.owner.query(
        `INSERT INTO boss.push_outbox (org_id, kind, dedupe_key, channel, title, payload, next_attempt_at)
         VALUES ($1, 'test', $2, 'feishu_group', $2, '{}', $3)`, [orgId, key, new Date(morning.getTime() - 1000 + index)]);
    }
    let sends = 0;
    const channel: PushChannel = { async send() {
      sends += 1;
      if (sends === 1) throw new Error('provider exception with private details');
      return { status: 'sent' };
    } };
    expect(await deliverDue(database.runtime, orgId, channel, morning)).toBe(2);
    const rows = await outbox();
    expect(rows.find(row => row.dedupe_key === 'first')).toMatchObject({ status: 'unknown', attempts: 1 });
    expect(rows.find(row => row.dedupe_key === 'second')).toMatchObject({ status: 'sent', attempts: 1 });
    expect(JSON.stringify(rows)).not.toContain('private details');
  });

  it('omits disabled members from both team totals and grade distribution', async () => {
    const memberId = (await database.owner.query<{ id: string }>(
      "INSERT INTO boss.members (org_id, kind, name, status) VALUES ($1, 'human', 'Former staff', 'disabled') RETURNING id", [orgId])).rows[0]!.id;
    await database.owner.query(
      `INSERT INTO boss.tasks (org_id, member_id, local_date, group_key, title, project, status, started_at, ended_at)
       VALUES ($1, $2, '2026-11-09', 'former', 'Former task', 'Acme', 'done', now(), now())`, [orgId, memberId]);
    const push = new PushService(database.runtime, new FakeChannel(), null, () => morning);
    expect((await push.view(await ownerActor())).preview.totals.tasks).toBe(1);
  });

  it('does not retry a pending team digest after its rule is disabled', async () => {
    const channel = new FakeChannel([{ status: 'retry', error: 'HTTP 502' }]);
    await runPushCycle(database.runtime, channel, null, morning);
    await database.owner.query("UPDATE boss.push_rules SET enabled = false WHERE org_id = $1 AND kind = 'team_digest'", [orgId]);
    expect(await runPushCycle(database.runtime, channel, null, at('2026-11-10T02:00:00Z'))).toEqual({ queued: 0, delivered: 0 });
    expect(channel.cards).toHaveLength(1);
    expect(await outbox()).toMatchObject([{ status: 'pending', attempts: 1 }]);
  });

  it('rechecks a pending budget alert against the current budget before sending', async () => {
    const push = new PushService(database.runtime, null, null, () => morning);
    await push.updateRule(await actor(ids.admin), 'team_digest', { enabled: false });
    await push.setBudget(await actor(ids.admin), 100);
    const channel = new FakeChannel([{ status: 'retry', error: 'HTTP 502' }]);
    await runPushCycle(database.runtime, channel, null, morning);
    await push.setBudget(await actor(ids.admin), 100_000);
    expect(await runPushCycle(database.runtime, channel, null, at('2026-11-10T02:00:00Z'))).toEqual({ queued: 0, delivered: 0 });
    await push.setBudget(await actor(ids.admin), null);
    expect(await deliverDue(database.runtime, orgId, channel, at('2026-11-10T02:00:00Z'))).toBe(0);
    expect(channel.cards).toHaveLength(1);
  });

  it('does not send another channel’s payload through the group bot', async () => {
    await database.owner.query(
      `INSERT INTO boss.push_outbox (org_id, kind, dedupe_key, channel, title, payload, next_attempt_at, recipient_member_id, recipient, recipient_app_id)
       VALUES ($1, 'member_digest', 'member:private', 'feishu_dm', 'Private digest', '{}', $2, $3, 'ou_staff', 'cli_acme')`, [orgId, morning, ids.staff]);
    const channel = new FakeChannel();
    expect(await deliverDue(database.runtime, orgId, channel, morning)).toBe(0);
    expect(channel.cards).toEqual([]);
  });

  it('does not expose or deliver an outbox message belonging to another organization', async () => {
    const foreignOrg = (await database.owner.query<{ id: string }>("INSERT INTO boss.orgs (name) VALUES ('Other Acme') RETURNING id")).rows[0]!.id;
    const id = (await database.owner.query<{ id: string }>(
      `INSERT INTO boss.push_outbox (org_id, kind, dedupe_key, channel, title, payload, next_attempt_at)
       VALUES ($1, 'test', 'foreign', 'feishu_group', 'Foreign message', '{}', $2) RETURNING id`, [foreignOrg, morning])).rows[0]!.id;
    const channel = new FakeChannel();
    expect(await deliverDue(database.runtime, orgId, channel, morning, id)).toBe(0);
    const push = new PushService(database.runtime, channel, null, () => morning);
    expect(await code(push.retry(await actor(ids.admin), id))).toBe('NOT_FOUND');
    expect((await push.view(await actor(ids.admin))).outbox).toEqual([]);
    expect(channel.cards).toEqual([]);
  });

  it('sends yesterday’s team digest once after 09:00 without private tasks', async () => {
    const channel = new FakeChannel();
    expect(await runPushCycle(database.runtime, channel, 'https://boss.example.com', at('2026-11-10T00:59:00Z'))).toEqual({ queued: 0, delivered: 0 });
    expect(await runPushCycle(database.runtime, channel, 'https://boss.example.com', morning)).toEqual({ queued: 1, delivered: 1 });
    expect(await runPushCycle(database.runtime, channel, 'https://boss.example.com', at('2026-11-10T02:30:00Z'))).toEqual({ queued: 0, delivered: 0 });
    expect(channel.cards.map(card => card.header.title.content)).toEqual(['团队日报 · 11/09 周一']);
    const body = JSON.stringify(channel.cards[0]);
    expect(body).toContain('任务**\\n1');
    expect(body).toContain('总分 7.2 · 均分 7.2/10 · 完成 1');
    expect(body).not.toContain('9.0');
    expect(body).not.toContain('90');
    expect(body).toContain('"url":"https://boss.example.com/overview"');
    expect(await outbox()).toMatchObject([{ kind: 'team_digest', status: 'sent', attempts: 1, dedupe_key: 'team_digest:2026-11-09' }]);
  });

  it('queues nothing while the channel is not connected or the rule is off', async () => {
    expect(await runPushCycle(database.runtime, null, null, morning)).toEqual({ queued: 0, delivered: 0 });
    await database.owner.query("UPDATE boss.push_rules SET enabled = false WHERE kind = 'team_digest'");
    expect(await runPushCycle(database.runtime, new FakeChannel(), null, morning)).toEqual({ queued: 0, delivered: 0 });
    expect(await outbox()).toEqual([]);
  });

  it('backs off on retryable errors and gives up after five attempts', async () => {
    const channel = new FakeChannel(Array.from({ length: 5 }, () => ({ status: 'retry' as const, error: 'HTTP 502' })));
    await runPushCycle(database.runtime, channel, null, morning);
    expect(await outbox()).toMatchObject([{ status: 'pending', attempts: 1, last_error: 'HTTP 502' }]);
    // 2 分钟内不重试
    await runPushCycle(database.runtime, channel, null, at('2026-11-10T01:31:00Z'));
    expect(channel.cards).toHaveLength(1);
    let time = morning.getTime();
    for (let i = 0; i < 6; i += 1) {
      time += 20 * 60_000;
      await runPushCycle(database.runtime, channel, null, new Date(time));
    }
    expect(channel.cards).toHaveLength(5);
    expect(await outbox()).toMatchObject([{ status: 'failed', attempts: 5 }]);
  });

  it('leaves an unknown result alone until someone retries it by hand', async () => {
    const channel = new FakeChannel([{ status: 'unknown', error: '请求已发出但未收到响应' }]);
    await runPushCycle(database.runtime, channel, null, morning);
    await runPushCycle(database.runtime, channel, null, at('2026-11-10T03:00:00Z'));
    expect(channel.cards).toHaveLength(1);
    expect(await outbox()).toMatchObject([{ status: 'unknown', last_error: '请求已发出但未收到响应' }]);

    const push = new PushService(database.runtime, channel, null, () => at('2026-11-10T03:00:00Z'));
    const id = (await database.owner.query<{ id: string }>('SELECT id FROM boss.push_outbox')).rows[0]!.id;
    expect(await push.retry(await actor(ids.admin), id)).toMatchObject({ status: 'sent', attempts: 1 });
    expect(channel.cards).toHaveLength(2);
    expect(await code(push.retry(await actor(ids.admin), id))).toBe('PUSH_NOT_RETRYABLE');
  });

  it('alerts once per member and day when the budget is exceeded', async () => {
    const push = new PushService(database.runtime, null, null, () => morning);
    await push.setBudget(await actor(ids.admin), 100);
    const channel = new FakeChannel();
    expect(await runPushCycle(database.runtime, channel, null, morning)).toEqual({ queued: 2, delivered: 2 });
    expect(await outbox()).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'team_digest', status: 'sent', attempts: 1 }),
      expect.objectContaining({ kind: 'budget_alert', status: 'sent', attempts: 1 }),
    ]));
    expect(await runPushCycle(database.runtime, channel, null, at('2026-11-10T04:00:00Z'))).toEqual({ queued: 0, delivered: 0 });
    expect(channel.cards.map(card => card.header.title.content).sort()).toEqual(['团队日报 · 11/09 周一', '预算告警 · 研发员工']);
    expect((await outbox()).find(row => row.kind === 'budget_alert')?.dedupe_key).toBe(`budget_alert:2026-11-10:${ids.staff}`);
  });
});

describe('push settings', () => {
  it('shows rules, channel state, budget and the next team digest to administrators only', async () => {
    const push = new PushService(database.runtime, new FakeChannel(), null, () => morning);
    const view = await push.view(await ownerActor());
    expect(view.channels).toEqual({ feishuBot: true, feishuApp: false, cardCallbacks: false, email: false });
    expect(view.rules.map(rule => [rule.kind, rule.time, rule.channel, rule.state])).toEqual([
      ['member_digest', '23:30', 'feishu_dm', 'not_connected'],
      ['team_digest', '09:00', 'feishu_group', 'on'],
      ['weekly_review', '09:30', 'email', 'not_connected'],
      ['budget_alert', null, 'feishu_group', 'needs_limit'],
      ['collector_offline', '10:00', 'feishu_dm', 'not_connected'],
    ]);
    expect(view.preview).toMatchObject({ date: '2026-11-09', totals: { tasks: 1, doneTasks: 1, scoreSum: 72, average: 72 }, grades: { B: 1 } });
    expect(await code(push.view(await actor(ids.boss)))).toBe('FORBIDDEN');
    expect(await code(push.view(await actor(ids.staff)))).toBe('FORBIDDEN');
    const offline = await new PushService(database.runtime, null, null, () => morning).view(await actor(ids.admin));
    expect(offline.rules.every(rule => rule.state === 'not_connected')).toBe(true);
  });

  it('does not expose team work or costs to a configuration-only administrator through the preview', async () => {
    const view = await new PushService(database.runtime, new FakeChannel(), null, () => morning).view(await actor(ids.admin));
    expect(view.preview.members).toEqual([]);
    expect(view.preview.totals).toEqual({ tokens: 0, cost: 0, tasks: 0, doneTasks: 0, scoreSum: 0, average: null });
    expect(view.preview.grades).toEqual({ A: 0, B: 0, C: 0, D: 0, pending: 0 });
    expect(JSON.stringify(view.preview)).not.toContain('研发员工');
  });

  it('updates a rule’s switch and time, validates input and writes audit events', async () => {
    const push = new PushService(database.runtime, null, null, () => morning);
    const admin = await actor(ids.admin);
    await push.updateRule(admin, 'team_digest', { enabled: false, time: '08:30' });
    const rule = (await database.owner.query("SELECT enabled, to_char(local_time, 'HH24:MI') AS time FROM boss.push_rules WHERE org_id = $1 AND kind = 'team_digest'", [orgId])).rows[0];
    expect(rule).toEqual({ enabled: false, time: '08:30' });
    expect(await code(push.updateRule(admin, 'team_digest', { time: '25:00' }))).toBe('VALIDATION');
    expect(await code(push.updateRule(admin, 'budget_alert', { time: '09:00' }))).toBe('VALIDATION');
    expect(await code(push.updateRule(admin, 'unknown', { enabled: true }))).toBe('NOT_FOUND');
    expect(await code(push.updateRule(await actor(ids.boss), 'team_digest', { enabled: true }))).toBe('FORBIDDEN');
    expect(await code(push.setBudget(admin, -5))).toBe('VALIDATION');
    expect(await code(push.setBudget(await actor(ids.staff), 100))).toBe('FORBIDDEN');
    const actions = (await database.owner.query<{ action: string }>("SELECT action FROM boss.audit_events WHERE target_kind = 'push' ORDER BY occurred_at")).rows.map(row => row.action);
    expect(actions).toContain('push.rule.updated');
  });

  it('sends a test message immediately and refuses when no channel is connected', async () => {
    const channel = new FakeChannel();
    const result = await new PushService(database.runtime, channel, null, () => morning).sendTest(await actor(ids.admin));
    expect(result).toMatchObject({ kind: 'test', status: 'sent', title: 'BOSS AI 推送测试' });
    expect(JSON.stringify(channel.cards[0])).toContain('**系统管理员** 于 11-10 09:30');
    expect(await code(new PushService(database.runtime, null).sendTest(await actor(ids.admin)))).toBe('CHANNEL_NOT_CONFIGURED');
  });

  it('sends workday-aware collector offline reminders via feishu DM and deduplicates within 3 days', async () => {
    await database.owner.query("UPDATE boss.push_rules SET enabled = true, local_time = '10:00' WHERE org_id = $1 AND kind = 'collector_offline'", [orgId]);
    const offlineMemberId = (await database.owner.query<{ id: string }>(
      "INSERT INTO boss.members (org_id, kind, name, email) VALUES ($1, 'human', '离线成员', 'offline@example.com') RETURNING id", [orgId])).rows[0]!.id;
    const sent: { recipient: string; card: unknown }[] = [];
    const dmApp = {
      appId: 'cli_offline_app',
      lookupEmails: async () => new Map([['offline@example.com', 'ou_offline_1']]),
      send: async (card: unknown, ctx?: { readonly recipient: string }) => {
        sent.push({ recipient: ctx?.recipient ?? '', card });
        return { status: 'sent' as const };
      },
    };
    const memberDigests = new MemberDigestService(database.runtime, dmApp);
    await memberDigests.sync(await actor(ids.admin));
    // 插入一台 3 个工作日未心跳的设备（2026-11-11 周三 10:30，上次心跳 2026-11-06 周五）
    const deviceId = (await database.owner.query<{ id: string }>(
      "INSERT INTO boss.devices (org_id, member_id, name, platform, created_at, heartbeat_at) VALUES ($1, $2, 'Offline Mac', 'darwin', '2026-11-01T00:00:00Z', '2026-11-06T02:00:00Z') RETURNING id",
      [orgId, offlineMemberId])).rows[0]!.id;
    try {
      // 周末（2026-11-14 周六 10:30）不触发
      const weekend = await runPushCycle(database.runtime, null, 'https://boss.example.com', new Date('2026-11-14T02:30:00Z'), memberDigests);
      expect(weekend.delivered).toBe(0);
      // 工作日到点（2026-11-11 周三 10:30 Asia/Shanghai = 02:30Z）触发一次提醒
      const wed = await runPushCycle(database.runtime, null, 'https://boss.example.com', new Date('2026-11-11T02:30:00Z'), memberDigests);
      expect(wed.delivered).toBe(1);
      expect(sent).toHaveLength(1);
      expect(sent[0]!.recipient).toBe('ou_offline_1');
      expect(JSON.stringify(sent[0]!.card)).toContain('Offline Mac');
      // 次日（2026-11-12 周四，仍在 3 天去重窗口内）不重复打扰
      const thu = await runPushCycle(database.runtime, null, 'https://boss.example.com', new Date('2026-11-12T02:30:00Z'), memberDigests);
      expect(thu.delivered).toBe(0);

      // 回归测试：若已入队的离线提醒对应的设备在发送前恢复心跳，不误发且不阻塞后续其他成员的私聊发送
      const secondMemberId = (await database.owner.query<{ id: string }>(
        "INSERT INTO boss.members (org_id, kind, name, email) VALUES ($1, 'human', '仍离线成员', 'still-offline@example.com') RETURNING id", [orgId])).rows[0]!.id;
      const secondDeviceId = (await database.owner.query<{ id: string }>(
        "INSERT INTO boss.devices (org_id, member_id, name, platform, created_at, heartbeat_at) VALUES ($1, $2, 'Still Offline Mac', 'darwin', '2026-11-01T00:00:00Z', '2026-11-06T02:00:00Z') RETURNING id",
        [orgId, secondMemberId])).rows[0]!.id;
      try {
        const dmApp2 = {
          appId: 'cli_offline_app',
          lookupEmails: async () => new Map([['offline@example.com', 'ou_offline_1'], ['still-offline@example.com', 'ou_offline_2']]),
          send: dmApp.send,
        };
        const digests2 = new MemberDigestService(database.runtime, dmApp2);
        await digests2.sync(await actor(ids.admin));
        // 清理 11-11 的记录后，2026-11-16 周一入队两人，再让第一人立刻上线
        await database.owner.query("DELETE FROM boss.push_outbox WHERE kind = 'collector_offline' AND org_id = $1", [orgId]);
        const mon = new Date('2026-11-16T02:30:00Z');
        const queuedCount = await database.runtime.connect().then(async client => {
          try {
            await client.query('BEGIN');
            await client.query("SELECT set_config('boss.org_id', $1, true)", [orgId]);
            const count = await digests2.enqueueCollectorOffline(client, orgId, mon, 'https://boss.example.com');
            await client.query('COMMIT');
            return count;
          } finally { client.release(); }
        });
        expect(queuedCount).toBe(2);
        // 第一人恢复心跳
        await database.owner.query('UPDATE boss.devices SET heartbeat_at = $2 WHERE id = $1', [deviceId, mon]);
        const deliveredCount = await deliverDue(database.runtime, orgId, dmApp2, mon, undefined, {
          appId: dmApp2.appId, refresh: (client, id, at) => digests2.refresh(client, id, at, 'https://boss.example.com'),
        });
        expect(deliveredCount).toBe(1);
        expect(sent.at(-1)?.recipient).toBe('ou_offline_2');
      } finally {
        await database.owner.query("DELETE FROM boss.push_outbox WHERE kind = 'collector_offline' AND org_id = $1", [orgId]);
        await database.owner.query('DELETE FROM boss.member_channels WHERE member_id = $1', [secondMemberId]);
        await database.owner.query('DELETE FROM boss.devices WHERE id = $1', [secondDeviceId]);
        await database.owner.query('DELETE FROM boss.members WHERE id = $1', [secondMemberId]);
      }
    } finally {
      await database.owner.query("DELETE FROM boss.push_outbox WHERE kind = 'collector_offline' AND org_id = $1", [orgId]);
      await database.owner.query('DELETE FROM boss.member_channels WHERE member_id = $1', [offlineMemberId]);
      await database.owner.query('DELETE FROM boss.devices WHERE id = $1', [deviceId]);
      await database.owner.query('DELETE FROM boss.members WHERE id = $1', [offlineMemberId]);
      await database.owner.query("UPDATE boss.push_rules SET enabled = false WHERE org_id = $1 AND kind = 'collector_offline'", [orgId]);
    }
  });
});
