import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AuthService } from '../../authn/src/auth-service.js';
import { DeviceCredentials } from '../../authn/src/devices.js';
import { startTestDatabase, type TestDatabase } from '../../database/tests/postgres.js';
import { DomainError } from '../../iam/src/errors.js';
import { MemberService } from '../../iam/src/members.js';
import { DeviceService } from '../src/devices.js';
import { IngestService } from '../src/ingest.js';
import { UsageService } from '../src/usage.js';

let database: TestDatabase;
let members: MemberService;
let devices: DeviceService;
let ingest: IngestService;
let usage: UsageService;
let orgId: string;
let yaoId: string;
let staffId: string;
let leadId: string;
let clock = new Date('2026-11-09T08:00:00Z');

const code = async (work: Promise<unknown>) => {
  try {
    await work;
    return 'OK';
  } catch (error) {
    if (error instanceof DomainError) return error.code;
    throw error;
  }
};
const actor = async (memberId: string) => (await members.loadActor(orgId, memberId))!;

beforeAll(async () => {
  database = await startTestDatabase();
  const auth = new AuthService(database.auth);
  members = new MemberService(database.runtime, auth);
  const credentials = new DeviceCredentials(database.auth, () => clock);
  devices = new DeviceService(database.runtime, credentials, () => clock);
  ingest = new IngestService(database.runtime, () => clock);
  usage = new UsageService(database.runtime, () => clock);
  orgId = (await database.owner.query<{ id: string }>("INSERT INTO boss.orgs (name) VALUES ('Acme 团队') RETURNING id")).rows[0]!.id;
  const dept = (await database.owner.query<{ id: string }>("INSERT INTO boss.departments (org_id, name) VALUES ($1, '研发部') RETURNING id", [orgId])).rows[0]!.id;
  const insert = async (name: string, department: string | null) =>
    (await database.owner.query<{ id: string }>("INSERT INTO boss.members (org_id, kind, name, department_id) VALUES ($1, 'human', $2, $3) RETURNING id", [orgId, name, department])).rows[0]!.id;
  yaoId = await insert('Acme 管理员', null);
  staffId = await insert('研发员工', dept);
  leadId = await insert('研发负责人', dept);
  await database.owner.query("INSERT INTO boss.grants (org_id, member_id, role_code, scope_kind) VALUES ($1, $2, 'boss', 'org')", [orgId, yaoId]);
  await database.owner.query("INSERT INTO boss.grants (org_id, member_id, role_code, scope_kind, department_id) VALUES ($1, $2, 'department_lead', 'department', $3)", [orgId, leadId, dept]);
});

afterAll(async () => {
  await database?.close();
});

it('waits for old-policy uploads before completing an organization privacy change', async () => {
  const org = (await database.owner.query("INSERT INTO boss.orgs(name) VALUES('Privacy race') RETURNING id")).rows[0].id;
  const member = (await database.owner.query("INSERT INTO boss.members(org_id,kind,name) VALUES($1,'human','Private member') RETURNING id",[org])).rows[0].id;
  const id = (await database.owner.query("INSERT INTO boss.devices(org_id,member_id,name,platform) VALUES($1,$2,'Fixture','darwin') RETURNING id",[org,member])).rows[0].id;
  const device = {orgId:org,memberId:member,deviceId:id};
  const administrator = {orgId:org,memberId:member,departmentId:null,grants:[{role:'system_admin' as const,scope:{kind:'org' as const}}]};
  let proceed!:()=>void, entered!:()=>void;
  const paused = new Promise<void>(resolve=>{proceed=resolve;});
  const reading = new Promise<void>(resolve=>{entered=resolve;});
  let held=false;
  const racing = new IngestService({async connect(){
    const client=await database.runtime.connect();
    return new Proxy(client,{get(target,key){
      if(key==='query')return async(text:string,params?:unknown[])=>{
        const result=await target.query(text,params);
        if(text.startsWith('SELECT upload_prompt_summaries') && !held){held=true;entered();await paused;}
        return result;
      };
      const value=Reflect.get(target,key);return typeof value==='function'?value.bind(target):value;
    }});
  }});
  const session={tool:'codex',externalId:'privacy-race',project:'Acme',promptSummary:'Before policy change',turns:1,startedAt:clock.toISOString(),endedAt:clock.toISOString()};
  const writing=racing.recordSessions(device,[session]);
  await reading;
  let closed=false;
  const closing=devices.setPrivacy(administrator,false).then(()=>{closed=true;});
  try {
    let waiting=false;
    for(let attempt=0;attempt<100 && !closed;attempt++){
      waiting=(await database.owner.query("SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query LIKE 'UPDATE boss.orgs SET upload_prompt_summaries%') AS waiting")).rows[0].waiting;
      if(waiting)break;
      await new Promise(resolve=>setTimeout(resolve,5));
    }
    expect(waiting).toBe(true);
    expect(closed).toBe(false);
  } finally {proceed();await writing;await closing;}
  await ingest.recordSessions(device,[{...session,externalId:'after-disable',promptSummary:'After policy change'}]);
  expect((await database.owner.query("SELECT prompt_summary FROM boss.ai_sessions WHERE org_id=$1 AND external_id='after-disable'",[org])).rows[0].prompt_summary).toBeNull();
});

describe('pairing', () => {
  it('pairs a device with a one-time code and authenticates its token', async () => {
    clock = new Date('2026-11-09T08:00:00Z');
    const pairing = await devices.createPairingCode(await actor(yaoId));
    expect(pairing.code).toMatch(/^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/);
    const paired = await devices.pair({ code: pairing.code.toLowerCase(), name: 'Acme 管理员的 MacBook', platform: 'darwin' });
    expect(paired).toMatchObject({ member: { name: 'Acme 管理员' }, org: { name: 'Acme 团队' } });
    expect(await devices.authenticate(paired.token)).toEqual({ orgId, memberId: yaoId, deviceId: paired.deviceId });
    expect(await code(devices.pair({ code: pairing.code, name: '再次使用', platform: 'darwin' }))).toBe('PAIRING_CODE_INVALID');
  });

  it('expires pairing codes after ten minutes', async () => {
    clock = new Date('2026-11-09T08:00:00Z');
    const pairing = await devices.createPairingCode(await actor(staffId));
    clock = new Date('2026-11-09T08:10:01Z');
    expect(await code(devices.pair({ code: pairing.code, name: 'x', platform: 'darwin' }))).toBe('PAIRING_CODE_INVALID');
  });

  it('stops authenticating revoked devices and devices of disabled members', async () => {
    clock = new Date('2026-11-09T08:00:00Z');
    const pairing = await devices.createPairingCode(await actor(staffId));
    const paired = await devices.pair({ code: pairing.code, name: '员工电脑', platform: 'darwin' });
    expect(await code(devices.revoke(await actor(leadId), paired.deviceId))).toBe('FORBIDDEN');
    await devices.revoke(await actor(staffId), paired.deviceId);
    expect(await devices.authenticate(paired.token)).toBeNull();

    const second = await devices.pair({ code: (await devices.createPairingCode(await actor(staffId))).code, name: '员工电脑 2', platform: 'darwin' });
    await database.owner.query("UPDATE boss.members SET status = 'disabled' WHERE id = $1", [staffId]);
    expect(await devices.authenticate(second.token)).toBeNull();
    await database.owner.query("UPDATE boss.members SET status = 'active' WHERE id = $1", [staffId]);
    expect(await devices.authenticate('not-a-token')).toBeNull();
  });
});

describe('ingest and rollup', () => {
  let device: { orgId: string; memberId: string; deviceId: string };

  beforeAll(async () => {
    clock = new Date('2026-11-09T08:00:00Z');
    const paired = await devices.pair({ code: (await devices.createPairingCode(await actor(yaoId))).code, name: 'MacBook 2', platform: 'darwin' });
    device = (await devices.authenticate(paired.token))!;
  });

  it('accepts valid sessions, rejects invalid items individually and redacts summaries', async () => {
    const results = await ingest.recordSessions(device, [
      { tool: 'codex', externalId: 'thread-a', project: 'boss-ai', promptSummary: '用 sk-abcdefghijklmnopqrstuv 测试', turns: 4, startedAt: '2026-11-08T15:30:00Z', endedAt: '2026-11-09T02:10:00Z' },
      { tool: 'codex', externalId: 'thread-b', parentExternalId: 'thread-a', project: 'boss-ai', turns: 0, startedAt: '2026-11-09T01:00:00Z', endedAt: '2026-11-09T01:20:00Z' },
      { tool: 'claude_code', externalId: 'claude-1', project: 'explore-the-geo-system', promptSummary: '数据看板', turns: 12, startedAt: '2026-11-09T02:00:00Z', endedAt: '2026-11-09T03:00:00Z' },
      { tool: 'notepad', externalId: 'x' },
    ]);
    expect(results.map(result => result.status)).toEqual(['accepted', 'accepted', 'accepted', 'rejected']);
    const stored = await database.owner.query<{ prompt_summary: string }>("SELECT prompt_summary FROM boss.ai_sessions WHERE external_id = 'thread-a'");
    expect(stored.rows[0]!.prompt_summary).toBe('用 [已脱敏] 测试');
  });

  it('upserts hourly usage, rejects unknown sessions and rebuilds daily rows in the org time zone', async () => {
    const bucket = (iso: string, model: string, input: number, cacheRead: number, session = 'thread-a', tool = 'codex') =>
      ({ tool, sessionExternalId: session, model, bucketStart: iso, input, output: 100, cacheRead, cacheWrite: 0 });
    const results = await ingest.recordUsage(device, [
      bucket('2026-11-08T15:00:00Z', 'gpt-6.1', 1000, 1_000_000), // 北京时间 11/08 23 点
      bucket('2026-11-08T16:00:00Z', 'gpt-6.1', 2000, 2_000_000), // 北京时间 11/09 0 点
      bucket('2026-11-09T01:00:00Z', 'gpt-6.1', 500, 0, 'thread-b'),
      bucket('2026-11-09T02:00:00Z', 'claude-opus', 300, 900_000, 'claude-1', 'claude_code'),
      bucket('2026-11-09T02:00:00Z', 'gpt-6.1', 1, 1, 'missing'),
      bucket('2026-11-09T02:30:00Z', 'gpt-6.1', 1, 1),
    ]);
    expect(results.map(result => result.status)).toEqual(['accepted', 'accepted', 'accepted', 'accepted', 'rejected', 'rejected']);
    expect(results[4]).toMatchObject({ reason: 'UNKNOWN_SESSION' });

    // 重复上报同一小时按最新值覆盖
    await ingest.recordUsage(device, [bucket('2026-11-08T16:00:00Z', 'gpt-6.1', 3000, 2_000_000)]);
    const daily = await database.owner.query<{ local_date: string; tool: string; input: string; cache_read: string; sessions: number; cost_minor: string }>(
      "SELECT to_char(local_date, 'YYYY-MM-DD') AS local_date, tool, input, cache_read, sessions, cost_minor FROM boss.usage_daily WHERE member_id = $1 ORDER BY local_date, tool", [yaoId]);
    expect(daily.rows).toEqual([
      { local_date: '2026-11-08', tool: 'codex', input: '1000', cache_read: '1000000', sessions: 1, cost_minor: '152' },
      { local_date: '2026-11-09', tool: 'claude_code', input: '300', cache_read: '900000', sessions: 1, cost_minor: '136' },
      { local_date: '2026-11-09', tool: 'codex', input: '3500', cache_read: '2000000', sessions: 2, cost_minor: '306' },
    ]);
  });

  it('keeps the last copy when a batch repeats a session or usage row', async () => {
    // 放在 7 天窗口之外，不影响后面的汇总断言
    const session = { tool: 'codex', externalId: 'dup-1', project: 'boss-ai', turns: 1, startedAt: '2026-10-01T01:00:00Z', endedAt: '2026-10-01T01:30:00Z' };
    const sessions = await ingest.recordSessions(device, [session, { ...session, turns: 2 }]);
    expect(sessions.map(result => result.status)).toEqual(['accepted', 'accepted']);
    const row = { tool: 'codex', sessionExternalId: 'dup-1', model: 'gpt-6.1', bucketStart: '2026-10-01T01:00:00Z', input: 1, output: 0, cacheRead: 0, cacheWrite: 0 };
    const usageResults = await ingest.recordUsage(device, [row, { ...row, input: 5 }]);
    expect(usageResults.map(result => result.status)).toEqual(['accepted', 'accepted']);
    const stored = await database.owner.query<{ turns: number; input: string }>(
      "SELECT s.turns, r.input FROM boss.ai_sessions s JOIN boss.usage_records r ON r.session_id = s.id WHERE s.external_id = 'dup-1'");
    expect(stored.rows).toEqual([{ turns: 2, input: '5' }]);
  });

  it('marks the device as synced', async () => {
    const list = await devices.collector(await actor(yaoId), yaoId);
    expect(list.devices.find(item => item.id === device.deviceId)?.lastSyncAt).toBe('2026-11-09T08:00:00.000Z');
  });
});

describe('usage queries', () => {
  it('summarizes the member’s usage for a range and splits by tool', async () => {
    clock = new Date('2026-11-09T08:00:00Z');
    const report = await usage.overview(await actor(yaoId), { days: 7 });
    expect(report.range).toEqual({ from: '2026-11-03', to: '2026-11-09' });
    expect(report.totals).toMatchObject({ input: 4800, cacheRead: 3_900_000, sessions: 3 });
    expect(report.daily).toHaveLength(7);
    expect(report.daily.at(-1)).toMatchObject({ date: '2026-11-09', input: 3800 });
    expect(report.models.map(row => row.model)).toEqual(['gpt-6.1', 'claude-opus']);
    expect(report.projects.map(row => row.project)).toEqual(['boss-ai', 'explore-the-geo-system']);
    expect(report.price.sample).toBe(true);
    const claudeOnly = await usage.overview(await actor(yaoId), { days: 7, tool: 'claude_code' });
    expect(claudeOnly.totals.input).toBe(300);
  });

  it('lists sessions with their own summaries and child sessions marked', async () => {
    const page = await usage.sessions(await actor(yaoId), { days: 7, limit: 10 });
    expect(page.items.map(item => [item.externalId, item.promptSummary, item.parentExternalId])).toEqual([
      ['claude-1', '数据看板', null], ['thread-b', null, 'thread-a'], ['thread-a', '用 [已脱敏] 测试', null],
    ]);
    expect(page.items[2]!.tokens).toBe(1000 + 100 + 1_000_000 + 3000 + 100 + 2_000_000);
    expect((await usage.sessions(await actor(yaoId), { days: 7, limit: 10, q: '看板' })).items).toHaveLength(1);
  });

  it('hides other members outside the reach and audits prompt summary views', async () => {
    expect(await code(usage.overview(await actor(staffId), { days: 7, memberId: yaoId }))).toBe('NOT_FOUND');
    expect(await code(usage.sessions(await actor(leadId), { days: 7, limit: 10, memberId: yaoId }))).toBe('NOT_FOUND');
    await usage.sessions(await actor(yaoId), { days: 7, limit: 10, memberId: yaoId });
    expect((await database.owner.query("SELECT 1 FROM boss.audit_events WHERE action = 'prompts.viewed'")).rowCount).toBe(0);
    const staffDevice = await devices.pair({ code: (await devices.createPairingCode(await actor(staffId))).code, name: '员工电脑 3', platform: 'darwin' });
    const staff = (await devices.authenticate(staffDevice.token))!;
    await ingest.recordSessions(staff, [{ tool: 'codex', externalId: 'staff-1', project: 'geo', promptSummary: '员工的指令', turns: 1, startedAt: '2026-11-09T01:00:00Z', endedAt: '2026-11-09T01:10:00Z' }]);
    await ingest.recordUsage(staff, [{ tool: 'codex', sessionExternalId: 'staff-1', model: 'gpt-6.1', bucketStart: '2026-11-09T01:00:00Z', input: 10, output: 1, cacheRead: 0, cacheWrite: 0 }]);
    const seenByLead = await usage.sessions(await actor(leadId), { days: 7, limit: 10, memberId: staffId });
    expect(seenByLead.items[0]!.promptSummary).toBe('员工的指令');
    expect((await database.owner.query("SELECT detail FROM boss.audit_events WHERE action = 'prompts.viewed'")).rows[0].detail).toMatchObject({ memberId: staffId });
    const totals = (await usage.overview(await actor(leadId),{days:7,memberId:staffId})).totals;
    const privateTask = (await database.owner.query(`INSERT INTO boss.tasks(org_id,member_id,local_date,group_key,title,project,status,private,started_at,ended_at)
      VALUES($1,$2,'2026-11-09','private-session','私人事务','geo','done',true,now(),now()) RETURNING id`,[orgId,staffId])).rows[0].id;
    await database.owner.query('INSERT INTO boss.task_sessions(org_id,task_id,session_id) VALUES($1,$2,$3)',[orgId,privateTask,seenByLead.items[0]!.id]);
    for(const viewer of [leadId,yaoId]) {
      expect((await usage.sessions(await actor(viewer),{days:7,limit:1,memberId:staffId})).items).toEqual([]);
      expect((await usage.sessions(await actor(viewer),{days:7,limit:1,memberId:staffId,q:'员工的指令'})).items).toEqual([]);
    }
    expect((await usage.sessions(await actor(staffId),{days:7,limit:10})).items[0]!.promptSummary).toBe('员工的指令');
    expect((await usage.overview(await actor(leadId),{days:7,memberId:staffId})).totals).toEqual(totals);
  });

  it('reports collector status per tool for today', async () => {
    const status = await devices.collector(await actor(yaoId), yaoId);
    expect(status.tools).toHaveLength(20);
    expect(status.tools.slice(0, 2)).toEqual([
      expect.objectContaining({ tool: 'codex', sessionsToday: 2 }),
      expect.objectContaining({ tool: 'claude_code', sessionsToday: 1 }),
    ]);
    expect(status.tools.slice(2).every(item => item.sessionsToday === 0 && item.tokensToday === 0)).toBe(true);
    expect(status.devices.map(item => item.name)).toContain('Acme 管理员的 MacBook');
    expect(await code(devices.collector(await actor(staffId), yaoId))).toBe('NOT_FOUND');
  });
});
