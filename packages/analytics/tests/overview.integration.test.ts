import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AuthService } from '../../authn/src/auth-service.js';
import { DeviceCredentials } from '../../authn/src/devices.js';
import { startTestDatabase, type TestDatabase } from '../../database/tests/postgres.js';
import { MemberService } from '../../iam/src/members.js';
import { DeviceService } from '../../ingest/src/devices.js';
import { IngestService } from '../../ingest/src/ingest.js';
import { OverviewService } from '../src/overview.js';

let database: TestDatabase;
let members: MemberService;
let overview: OverviewService;
let orgId: string;
let ids: Record<'yao' | 'lead' | 'staff' | 'sales' | 'newcomer', string>;
const now = new Date('2026-11-09T08:00:00Z');
const clock = () => now;
const actor = async (memberId: string) => (await members.loadActor(orgId, memberId))!;

beforeAll(async () => {
  database = await startTestDatabase();
  members = new MemberService(database.runtime, new AuthService(database.auth));
  overview = new OverviewService(database.runtime, clock);
  orgId = (await database.owner.query<{ id: string }>("INSERT INTO boss.orgs (name) VALUES ('Acme 团队') RETURNING id")).rows[0]!.id;
  const [rd, sales] = (await database.owner.query<{ id: string }>("INSERT INTO boss.departments (org_id, name) VALUES ($1, '研发部'), ($1, '销售部') RETURNING id", [orgId])).rows.map(row => row.id) as [string, string];
  const add = async (name: string, department: string | null) =>
    (await database.owner.query<{ id: string }>("INSERT INTO boss.members (org_id, kind, name, department_id) VALUES ($1, 'human', $2, $3) RETURNING id", [orgId, name, department])).rows[0]!.id;
  ids = { yao: await add('Acme 管理员', null), lead: await add('研发负责人', rd), staff: await add('研发员工', rd), sales: await add('销售员工', sales), newcomer: await add('新同事', rd) };
  await database.owner.query("INSERT INTO boss.grants (org_id, member_id, role_code, scope_kind) VALUES ($1, $2, 'boss', 'org')", [orgId, ids.yao]);
  await database.owner.query("INSERT INTO boss.grants (org_id, member_id, role_code, scope_kind, department_id) VALUES ($1, $2, 'department_lead', 'department', $3)", [orgId, ids.lead, rd]);

  type Session = { id: string; project: string; parent?: string; at: string; input: number; cacheRead: number };
  const upload = async (memberId: string, sessions: Session[], at: () => Date = clock) => {
    const devices = new DeviceService(database.runtime, new DeviceCredentials(database.auth, at), at);
    const ingest = new IngestService(database.runtime, at);
    const pairing = await devices.createPairingCode(await actor(memberId));
    const device = (await devices.authenticate((await devices.pair({ code: pairing.code, name: 'mac', platform: 'darwin' })).token))!;
    await ingest.recordSessions(device, sessions.map(s => ({
      tool: 'codex', externalId: s.id, project: s.project, turns: s.parent ? 0 : 1, startedAt: s.at, endedAt: s.at, ...(s.parent ? { parentExternalId: s.parent } : {}),
    })));
    await ingest.recordUsage(device, sessions.map(s => ({
      tool: 'codex', sessionExternalId: s.id, model: 'gpt-6.1', bucketStart: s.at, input: s.input, output: 0, cacheRead: s.cacheRead, cacheWrite: 0,
    })));
  };
  // 研发员工：geoflow 绝大部分 Token 来自子 Agent 线程
  await upload(ids.staff, [
    { id: 's1', project: 'geoflow', at: '2026-11-09T01:00:00Z', input: 1000, cacheRead: 100_000 },
    { id: 's2', project: 'geoflow', parent: 's1', at: '2026-11-09T01:00:00Z', input: 5000, cacheRead: 3_000_000 },
    { id: 's3', project: 'boss-ai', at: '2026-11-09T02:00:00Z', input: 1000, cacheRead: 200_000 },
  ]);
  await upload(ids.yao, [{ id: 'y1', project: 'boss-ai', at: '2026-11-09T03:00:00Z', input: 2000, cacheRead: 3_000_000 }]);
  // 销售员工：两天前同步过一次之后再无上报
  await upload(ids.sales, [{ id: 'm1', project: 'crm', at: '2026-11-07T03:00:00Z', input: 500, cacheRead: 1000 }], () => new Date('2026-11-07T08:00:00Z'));
  // 研发员工今天有一项尚未评估的任务
  await database.owner.query(
    `INSERT INTO boss.tasks (org_id, member_id, local_date, group_key, title, project, status, started_at, ended_at)
     VALUES ($1, $2, '2026-11-09', 's1', '采集修复', 'geoflow', 'done', $3, $3)`, [orgId, ids.staff, now]);
}, 120_000);

afterAll(async () => {
  await database?.close();
});

describe('team overview', () => {
  it('returns the default push schedule and marks delivery as not connected', async () => {
    const result = await overview.overview(await actor(ids.yao));
    expect(result.date).toBe('2026-11-09');
    expect(result.push).toEqual({ memberDigest: { time: '23:30', enabled: true }, teamDigest: { time: '09:00', enabled: true }, delivery: 'not_connected' });
  });

  it('reports which members have a collector and when it last synced', async () => {
    const result = await overview.overview(await actor(ids.yao));
    const byId = new Map(result.members.map(member => [member.id, member]));
    expect(byId.get(ids.staff)).toEqual({ id: ids.staff, connected: true, lastSyncAt: now.toISOString() });
    expect(byId.get(ids.newcomer)).toEqual({ id: ids.newcomer, connected: false, lastSyncAt: null });
  });

  it('lists stale collectors, sub-Agent heavy projects, cache share and pending evaluations', async () => {
    const result = await overview.overview(await actor(ids.yao));
    expect(result.attention).toEqual([
      { kind: 'collector', memberId: ids.sales, name: '销售员工', hours: 48, lastSyncAt: '2026-11-07T08:00:00.000Z' },
      { kind: 'subagent', memberId: ids.staff, name: '研发员工', project: 'geoflow', share: expect.closeTo(3_106_000 / 3_307_000, 4), subShare: expect.closeTo(3_005_000 / 3_106_000, 4) },
      { kind: 'cache', share: expect.closeTo(6_300_000 / 6_309_000, 4) },
      { kind: 'pending', count: 1 },
    ]);
  });

  it('limits attention items to the members a department lead can see', async () => {
    const result = await overview.overview(await actor(ids.lead));
    expect(result.attention.map(item => item.kind)).toEqual(['subagent', 'cache', 'pending']);
    expect(result.members.map(member => member.id).sort()).toEqual([ids.lead, ids.staff, ids.newcomer].sort());
  });

  it('shows an employee only their own items', async () => {
    const result = await overview.overview(await actor(ids.sales));
    expect(result.members.map(member => member.id)).toEqual([ids.sales]);
    expect(result.attention).toEqual([{ kind: 'collector', memberId: ids.sales, name: '销售员工', hours: 48, lastSyncAt: '2026-11-07T08:00:00.000Z' }]);
  });

  it('seeds the default push rules for every new organisation', async () => {
    const { rows } = await database.owner.query<{ kind: string; enabled: boolean }>('SELECT kind, enabled FROM boss.push_rules WHERE org_id = $1 ORDER BY kind', [orgId]);
    expect(rows).toEqual([
      { kind: 'budget_alert', enabled: true }, { kind: 'collector_offline', enabled: false }, { kind: 'member_digest', enabled: true }, { kind: 'team_digest', enabled: true }, { kind: 'weekly_review', enabled: false },
    ]);
  });

  it('lets the runtime role change only the schedule and switch of a push rule', async () => {
    await expect(database.runtime.query("UPDATE boss.push_rules SET channel = 'email' WHERE kind = 'member_digest'")).rejects.toThrow(/permission denied/);
  });
});
