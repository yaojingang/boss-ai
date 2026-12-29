import type { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AuthService } from '../../../packages/authn/src/auth-service.js';
import { DeviceCredentials } from '../../../packages/authn/src/devices.js';
import { startTestDatabase, type TestDatabase } from '../../../packages/database/tests/postgres.js';
import { MemberService } from '../../../packages/iam/src/members.js';
import { DeviceService } from '../../../packages/ingest/src/devices.js';
import { IngestService } from '../../../packages/ingest/src/ingest.js';
import { UsageService } from '../../../packages/ingest/src/usage.js';
import { DashboardService } from '../../../packages/analytics/src/dashboard.js';
import { OverviewService } from '../../../packages/analytics/src/overview.js';
import { PushService } from '../../../packages/push/src/service.js';
import { DigestService } from '../../../packages/work/src/digests.js';
import { DigestPipeline } from '../../../packages/work/src/pipeline.js';
import { createApplication } from '../src/application.js';
import { MemoryRateLimiter } from '../src/http/rate-limit.js';
import { Browser } from './browser.js';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Collector } from '../../collector/src/collector.js';
import { FileTokenStore } from '../../collector/src/token-store.js';

let database: TestDatabase;
let app: INestApplication;
let base = '';
let token: string;
const yao = new Browser(() => base);
const staff = new Browser(() => base);
const machine = new Browser(() => base);

const sampledHour = new Date();
sampledHour.setUTCMinutes(0, 0, 0);
const currentHour = () => sampledHour.toISOString();

beforeAll(async () => {
  database = await startTestDatabase();
  const auth = new AuthService(database.auth);
  const members = new MemberService(database.runtime, auth);
  const orgId = (await database.owner.query<{ id: string }>("INSERT INTO boss.orgs (name) VALUES ('Acme 团队') RETURNING id")).rows[0]!.id;
  const add = async (name: string, email: string) => {
    const id = (await database.owner.query<{ id: string }>("INSERT INTO boss.members (org_id, kind, name, email) VALUES ($1, 'human', $2, $3) RETURNING id", [orgId, name, email])).rows[0]!.id;
    await auth.setPassword({ orgId, memberId: id, email }, 'long password 1');
    return id;
  };
  const yaoId = await add('Acme 管理员', 'owner@example.com');
  await add('研发员工', 'staff@example.com');
  await database.owner.query("INSERT INTO boss.grants (org_id, member_id, role_code, scope_kind) VALUES ($1, $2, 'boss', 'org')", [orgId, yaoId]);
  app = await createApplication({
    probes: { database: async () => 'ok', redis: async () => 'ok', worker: async () => 'ok' },
    auth, members, cookieSecure: false,
    devices: new DeviceService(database.runtime, new DeviceCredentials(database.auth)),
    ingest: new IngestService(database.runtime),
    usage: new UsageService(database.runtime),
    limiter: new MemoryRateLimiter(),
    dashboard: new DashboardService(database.runtime),
    overview: new OverviewService(database.runtime),
    push: new PushService(database.runtime, { send: async () => ({ status: 'sent' as const }) }),
    digests: new DigestService(database.runtime, new DigestPipeline(database.runtime, null)),
  });
  await app.listen(0, '127.0.0.1');
  base = `http://127.0.0.1:${(app.getHttpServer().address() as { port: number }).port}`;
  await yao.login('owner@example.com', 'long password 1');
  await staff.login('staff@example.com', 'long password 1');
});

afterAll(async () => {
  await app?.close();
  await database?.close();
});

describe('pairing over HTTP', () => {
  it('creates a pairing code for the signed-in member and pairs a device', async () => {
    expect((await yao.request('POST', '/api/devices/pairing-codes', undefined, { csrf: false })).status).toBe(403);
    const created = await yao.request('POST', '/api/devices/pairing-codes');
    expect(created.status).toBe(201);
    const paired = await machine.request('POST', '/v1/devices/pair', { code: created.body.code, name: 'Acme 管理员的 MacBook', platform: 'darwin' });
    expect(paired.status).toBe(201);
    expect(paired.body).toMatchObject({ member: { name: 'Acme 管理员' }, org: { name: 'Acme 团队' } });
    token = paired.body.token;
    expect((await machine.request('POST', '/v1/devices/pair', { code: created.body.code, name: 'x', platform: 'darwin' })).body).toEqual({ error: 'PAIRING_CODE_INVALID' });
  });
});

describe('ingest over HTTP', () => {
  it('enforces the organization prompt policy and accepts only bounded device diagnostics', async () => {
    const member = (await yao.request('GET', '/api/me')).body.member;
    const grant = (await database.owner.query("INSERT INTO boss.grants(org_id,member_id,role_code,scope_kind) SELECT org_id,id,'system_admin','org' FROM boss.members WHERE id=$1 RETURNING id", [member.id])).rows[0].id;
    const policy = { uploadPrompts: false };
    expect((await machine.request('PATCH', '/api/collector/privacy', policy)).status).toBe(401);
    expect((await staff.request('PATCH', '/api/collector/privacy', policy)).status).toBe(403);
    expect((await yao.request('PATCH', '/api/collector/privacy', policy, { csrf: false })).status).toBe(403);
    expect((await yao.request('PATCH', '/api/collector/privacy', { ...policy, orgId: 'foreign' })).status).toBe(422);
    expect((await yao.request('PATCH', '/api/collector/privacy', policy)).status).toBe(204);
    const diagnostics = { pendingSessions: 2, pendingUsageRows: 3, parseErrors: 1, lastError: 'upload_failed' };
    expect((await machine.request('POST', '/v1/devices/status', diagnostics)).status).toBe(401);
    expect((await machine.request('POST', '/v1/devices/status', { ...diagnostics, memberId: 'foreign' }, { bearer: token })).status).toBe(422);
    expect((await machine.request('POST', '/v1/devices/status', { ...diagnostics, parseErrors: -1 }, { bearer: token })).status).toBe(422);
    expect((await machine.request('POST', '/v1/devices/status', { ...diagnostics, lastError: 'arbitrary secret text' }, { bearer: token })).status).toBe(422);
    expect((await machine.request('POST', '/v1/devices/status', diagnostics, { bearer: token })).body).toMatchObject(policy);
    const view = await yao.request('GET', '/api/collector');
    expect(view.body).toMatchObject({ privacy: policy, canManagePrivacy: true, devices: [expect.objectContaining({ pendingSessions: 2, pendingUsageRows: 3, parseErrors: 1, lastError: 'upload_failed' })] });
    const session = { tool: 'codex', externalId: 'privacy-check', project: 'Acme', promptSummary: 'organization private instruction', turns: 1, startedAt: currentHour(), endedAt: currentHour() };
    expect((await machine.request('POST', '/v1/sessions', { sessions: [session] }, { bearer: token })).status).toBe(200);
    expect((await database.owner.query("SELECT prompt_summary FROM boss.ai_sessions WHERE external_id='privacy-check'")).rows[0].prompt_summary).toBeNull();
    expect((await staff.request('GET', '/api/collector')).body).toMatchObject({ canManagePrivacy: false, devices: [] });
    expect((await yao.request('PATCH', '/api/collector/privacy', { uploadPrompts: true })).status).toBe(204);
    await database.owner.query("DELETE FROM boss.ai_sessions WHERE external_id='privacy-check'");
    await database.owner.query('DELETE FROM boss.grants WHERE id=$1', [grant]);
  });

  it('requires a device token', async () => {
    expect((await machine.request('POST', '/v1/sessions', { sessions: [{}] })).status).toBe(401);
    expect((await machine.request('POST', '/v1/sessions', { sessions: [{}] }, { bearer: 'x'.repeat(43) })).status).toBe(401);
  });

  it('accepts sessions and usage with per-item results', async () => {
    const sessions = await machine.request('POST', '/v1/sessions', { sessions: [
      { tool: 'codex', externalId: 'thread-1', project: 'boss-ai', promptSummary: '后端开发方案', turns: 3, startedAt: currentHour(), endedAt: currentHour() },
      { tool: 'codex' },
    ] }, { bearer: token });
    expect(sessions.status).toBe(200);
    expect(sessions.body.results.map((result: { status: string }) => result.status)).toEqual(['accepted', 'rejected']);
    const usage = await machine.request('POST', '/v1/usage', { usage: [
      { tool: 'codex', sessionExternalId: 'thread-1', model: 'gpt-6.1', bucketStart: currentHour(), input: 1000, output: 200, cacheRead: 50_000, cacheWrite: 0 },
    ] }, { bearer: token });
    expect(usage.body.results).toEqual([{ index: 0, status: 'accepted' }]);
  });

  it('rejects oversized and malformed batches', async () => {
    expect((await machine.request('POST', '/v1/usage', { usage: [] }, { bearer: token })).status).toBe(422);
    expect((await machine.request('POST', '/v1/sessions', { sessions: Array.from({ length: 501 }, () => ({})) }, { bearer: token })).status).toBe(422);
  });

  it('accepts a full batch of 2000 usage rows', async () => {
    const start = Date.parse(currentHour());
    const rows = Array.from({ length: 2000 }, (_, index) => ({
      tool: 'codex', sessionExternalId: 'thread-1', model: `model-${index % 4}`, bucketStart: new Date(start - Math.floor(index / 4) * 3_600_000).toISOString(),
      input: 1, output: 1, cacheRead: 1, cacheWrite: 1,
    }));
    const result = await machine.request('POST', '/v1/usage', { usage: rows }, { bearer: token });
    expect(result.status).toBe(200);
    expect(result.body.results.every((item: { status: string }) => item.status === 'accepted')).toBe(true);
  });
});

describe('usage pages over HTTP', () => {
  it('shows the signed-in member’s usage, sessions and collector status', async () => {
    const overview = await yao.request('GET', '/api/usage?days=7');
    expect(overview.status).toBe(200);
    expect(overview.body.member.name).toBe('Acme 管理员');
    expect(overview.body.totals.input).toBeGreaterThanOrEqual(1000);
    const sessions = await yao.request('GET', '/api/usage/sessions?days=7&limit=10');
    expect(sessions.body.items[0]).toMatchObject({ externalId: 'thread-1', promptSummary: '后端开发方案' });
    const collector = await yao.request('GET', '/api/collector');
    expect(collector.body.devices.map((device: { name: string }) => device.name)).toEqual(['Acme 管理员的 MacBook']);
    expect(collector.body.tools[0]).toMatchObject({ tool: 'codex' });
  });

  it('validates query parameters', async () => {
    expect((await yao.request('GET', '/api/usage?days=9')).status).toBe(422);
    expect((await yao.request('GET', '/api/usage?tool=notepad')).status).toBe(422);
  });

  it('hides other members from employees and lets the boss see them', async () => {
    const me = (await yao.request('GET', '/api/me')).body;
    expect((await staff.request('GET', `/api/usage?memberId=${me.member.id}`)).status).toBe(404);
    expect((await staff.request('GET', `/api/collector?memberId=${me.member.id}`)).status).toBe(404);
    const staffMe = (await staff.request('GET', '/api/me')).body;
    expect((await yao.request('GET', `/api/usage?memberId=${staffMe.member.id}`)).status).toBe(200);
  });

  it('syncs device heartbeat, discovered projects and owner-only policy with optimistic locking and privacy-safe audit', async () => {
    const staffPairing = await staff.request('POST', '/api/devices/pairing-codes');
    expect(staffPairing.status).toBe(201);
    const staffPaired = await machine.request('POST', '/v1/devices/pair', { code: staffPairing.body.code, name: '研发员工 MacBook', platform: 'darwin' });
    expect(staffPaired.status).toBe(201);
    const staffToken: string = staffPaired.body.token;
    const staffDeviceId: string = staffPaired.body.deviceId;
    const discovered = [
      { projectKey: '1111111111111111', displayName: 'boss-ai', sessionCount: 8, lastActivityAt: currentHour() },
      { projectKey: '2222222222222222', displayName: 'personal / notes', sessionCount: 3, lastActivityAt: currentHour() },
    ];
    const hb = await machine.request('POST', '/v1/devices/status', {
      pendingSessions: 0, pendingUsageRows: 0, parseErrors: 0, lastError: null,
      collectorVersion: '0.2.0', syncIntervalMinutes: 15, policySyncedVersion: 0, discoveredProjects: discovered,
    }, { bearer: staffToken });
    expect(hb.status).toBe(200);
    expect(hb.body).toMatchObject({ uploadPrompts: true, devicePolicy: { version: 0, mode: 'selected', enabledProjectKeys: [] } });

    const policyInput = {
      expectedVersion: 0,
      mode: 'selected',
      enabledProjectKeys: ['1111111111111111'],
      excludeKeywords: ['秘密简历', '个人体检'],
      mixedProjectRules: [{ projectKey: '2222222222222222', includeKeywords: ['客户交付', 'BOSS'] }],
      globalIncludeKeywords: [],
    };
    // CSRF 缺失拒绝、老板/他人无权改员工设备目录（403）、员工改他人设备返回 404
    expect((await staff.request('PATCH', `/api/devices/${staffDeviceId}/policy`, policyInput, { csrf: false })).status).toBe(403);
    expect((await yao.request('PATCH', `/api/devices/${staffDeviceId}/policy`, policyInput)).status).toBe(403);
    const ownerDeviceId = (await yao.request('GET', '/api/collector')).body.devices[0].id;
    expect((await staff.request('PATCH', `/api/devices/${ownerDeviceId}/policy`, policyInput)).status).toBe(404);

    // 本人更新成功
    const updated = await staff.request('PATCH', `/api/devices/${staffDeviceId}/policy`, policyInput);
    expect(updated.status).toBe(200);
    expect(updated.body).toMatchObject({ version: 1, mode: 'selected', enabledProjectKeys: ['1111111111111111'], excludeKeywords: ['秘密简历', '个人体检'] });

    // 旧版本乐观锁冲突返回 409
    expect((await staff.request('PATCH', `/api/devices/${staffDeviceId}/policy`, policyInput)).status).toBe(409);

    // 审计日志不泄露任何关键词原文
    const audits = (await database.owner.query<{ detail: unknown }>("SELECT detail FROM boss.audit_events WHERE action = 'device.policy_updated' AND target_id = $1", [staffDeviceId])).rows;
    expect(audits).toHaveLength(1);
    expect(JSON.stringify(audits[0]!.detail)).not.toContain('秘密简历');
    expect(JSON.stringify(audits[0]!.detail)).not.toContain('客户交付');
    expect(audits[0]!.detail).toMatchObject({ policyVersion: 1, mode: 'selected', enabledProjectCount: 1, excludeKeywordCount: 2, mixedRuleCount: 1 });

    // 管理者查看下属设备时只读且不暴露下属关键词原文
    const staffMe = (await staff.request('GET', '/api/me')).body;
    const bossView = await yao.request('GET', `/api/collector?memberId=${staffMe.member.id}`);
    expect(bossView.status).toBe(200);
    const bossDevice = bossView.body.devices.find((d: { id: string }) => d.id === staffDeviceId);
    expect(bossDevice).toMatchObject({ collectorVersion: '0.2.0', syncIntervalMinutes: 15, canManagePolicy: false });
    expect(JSON.stringify(bossDevice)).not.toContain('秘密简历');
    expect(JSON.stringify(bossDevice)).not.toContain('客户交付');

    // 本人查看自己设备可看到完整策略和候选目录
    const selfView = await staff.request('GET', '/api/collector');
    const selfDevice = selfView.body.devices.find((d: { id: string }) => d.id === staffDeviceId);
    expect(selfDevice).toMatchObject({
      canManagePolicy: true,
      discoveredProjects: discovered,
      policy: { version: 1, enabledProjectKeys: ['1111111111111111'], excludeKeywords: ['秘密简历', '个人体检'] },
    });

    // 本机离线过期的 localPolicyOverride（baseVersion=0 < 1）不会覆盖云端版本 1
    const stalePush = await machine.request('POST', '/v1/devices/status', {
      pendingSessions: 0, pendingUsageRows: 0, parseErrors: 0, lastError: null,
      localPolicyOverride: { baseVersion: 0, mode: 'all', enabledProjectKeys: [], excludeKeywords: [], mixedProjectRules: [], globalIncludeKeywords: [] },
    }, { bearer: staffToken });
    expect(stalePush.status).toBe(200);
    expect(stalePush.body.devicePolicy).toMatchObject({ version: 1, mode: 'selected', enabledProjectKeys: ['1111111111111111'] });

    // 基于最新版本（baseVersion=1）的本机修改原子生效并递增为 2
    const freshPush = await machine.request('POST', '/v1/devices/status', {
      pendingSessions: 0, pendingUsageRows: 0, parseErrors: 0, lastError: null, policySyncedVersion: 1,
      localPolicyOverride: { baseVersion: 1, mode: 'selected', enabledProjectKeys: ['1111111111111111', '2222222222222222'], excludeKeywords: ['秘密简历'], mixedProjectRules: [], globalIncludeKeywords: [] },
    }, { bearer: staffToken });
    expect(freshPush.status).toBe(200);
    expect(freshPush.body.devicePolicy).toMatchObject({ version: 2, enabledProjectKeys: ['1111111111111111', '2222222222222222'] });

    expect((await staff.request('DELETE', `/api/devices/${staffDeviceId}`)).status).toBe(204);
  });

  it('revokes a device so its token stops working', async () => {
    const collector = await yao.request('GET', '/api/collector');
    const deviceId = collector.body.devices[0].id;
    expect((await staff.request('DELETE', `/api/devices/${deviceId}`)).status).toBe(404);
    expect((await yao.request('DELETE', `/api/devices/${deviceId}`)).status).toBe(204);
    expect((await machine.request('POST', '/v1/sessions', { sessions: [{}] }, { bearer: token })).status).toBe(401);
  });
});

describe('dashboard over HTTP', () => {
  it('returns the summary for the visible members and validates the range', async () => {
    const summary = await yao.request('GET', '/api/dashboard?days=14');
    expect(summary.status).toBe(200);
    expect(summary.body.daily).toHaveLength(14);
    expect(summary.body.members.map((member: { name: string }) => member.name)).toEqual(['Acme 管理员', '研发员工']);
    expect((await staff.request('GET', '/api/dashboard')).body.members.map((member: { name: string }) => member.name)).toEqual(['研发员工']);
    expect((await yao.request('GET', '/api/dashboard?days=9')).status).toBe(422);
    const currentMonth = new Date(currentHour()).toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' }).slice(0, 7);
    const monthly = await yao.request('GET', `/api/dashboard?month=${currentMonth}`);
    expect(monthly.status).toBe(200);
    expect(monthly.body.range.from).toBe(`${currentMonth}-01`);
    expect((await yao.request('GET', '/api/dashboard?month=2026-13')).status).toBe(422);
    expect((await new Browser(() => base).request('GET', '/api/dashboard')).status).toBe(401);
    const overview = await yao.request('GET', '/api/overview');
    expect(overview.status).toBe(200);
    expect(overview.body.push).toMatchObject({ memberDigest: { time: '23:30' }, delivery: 'not_connected' });
    expect((await staff.request('GET', '/api/overview')).body.members).toHaveLength(1);
    expect((await new Browser(() => base).request('GET', '/api/overview')).status).toBe(401);
  });

  it('hides members outside the scope in both endpoints', async () => {
    const me = (await yao.request('GET', '/api/me')).body;
    expect((await staff.request('GET', `/api/dashboard?members=${me.member.id}`)).status).toBe(404);
    expect((await staff.request('GET', `/api/dashboard/hourly?members=${me.member.id}`)).status).toBe(404);
    const hourly = await yao.request('GET', `/api/dashboard/hourly?members=${me.member.id}`);
    expect(hourly.status).toBe(200);
    expect(hourly.body.dates).toHaveLength(7);
  });
});

describe('digests over HTTP', () => {
  it('generates, edits and confirms the member’s own digest', async () => {
    const view = await yao.request('GET', '/api/digests');
    expect(view.status).toBe(200);
    // 上一小时可能属于组织时区的前一天；对采集夹具所属业务日生成日报。
    const date = new Date(currentHour()).toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' });
    expect((await yao.request('POST', '/api/digests/generate', { date }, { csrf: false })).status).toBe(403);
    const generated = await yao.request('POST', '/api/digests/generate', { date });
    expect(generated.status).toBe(200);
    expect(generated.body.digest).toMatchObject({ status: 'draft', source: 'rules' });
    expect(generated.body.tasks[0]).toMatchObject({ title: '后端开发方案', grade: null });
    const todo = { done: [{ text: '写完方案', tag: 'boss-ai' }], doing: [], next: [] };
    expect((await yao.request('PUT', '/api/digests/todo', { date, todo })).status).toBe(204);
    expect((await yao.request('PUT', '/api/digests/todo', { date, todo: { done: [{ text: '' }] } })).status).toBe(422);
    expect((await yao.request('POST', '/api/digests/confirm', { date })).status).toBe(204);
    expect((await yao.request('PUT', '/api/digests/todo', { date, todo })).body).toEqual({ error: 'DIGEST_CONFIRMED' });
  });

  it('keeps other members’ digests and tasks behind the scope', async () => {
    const me = (await yao.request('GET', '/api/me')).body;
    expect((await staff.request('GET', `/api/digests?member=${me.member.id}`)).status).toBe(404);
    expect((await staff.request('POST', '/api/digests/generate', { date: '2026-11-09', memberId: me.member.id })).status).toBe(404);
    const task = (await yao.request('GET', '/api/tasks?days=7')).body.items[0];
    expect(task).toMatchObject({ member: { name: 'Acme 管理员' } });
    const sessions = await yao.request('GET', `/api/tasks/${task.id}/sessions`);
    expect(sessions.status).toBe(200);
    expect(sessions.body.taskId).toBe(task.id);
    expect(sessions.body.items.length).toBeGreaterThan(0);
    expect((await staff.request('GET', `/api/tasks/${task.id}/sessions`)).status).toBe(404);
    expect((await new Browser(() => base).request('GET', `/api/tasks/${task.id}/sessions`)).status).toBe(401);
    const currentMonth = new Date(currentHour()).toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' }).slice(0, 7);
    const monthlyLedger = await yao.request('GET', `/api/tasks?month=${currentMonth}&status=done&memberKind=human`);
    expect(monthlyLedger.status).toBe(200);
    expect(monthlyLedger.body.summary).toBeDefined();
    expect((await yao.request('GET', '/api/tasks?month=bad')).status).toBe(422);
    expect((await yao.request('GET', '/api/tasks?project=foo%00bar')).status).toBe(422);
    expect((await staff.request('PATCH', `/api/tasks/${task.id}`, { title: '越权' })).status).toBe(404);
    expect((await staff.request('PUT', `/api/tasks/${task.id}/review`, { score: 90, reason: '越权' })).status).toBe(404);
    expect((await yao.request('PATCH', `/api/tasks/${task.id}`, { private: true })).status).toBe(204);
    expect((await yao.request('GET', '/api/tasks?days=9')).status).toBe(422);
    expect((await yao.request('GET', `/api/dashboard/tasks?month=${currentMonth}`)).status).toBe(200);
    expect((await yao.request('GET', '/api/dashboard/tasks?days=7')).body.items[0]).toMatchObject({ title: '后端开发方案' });
  });
});

describe('rate limiting', () => {
  it('lets only system administrators manage push rules, with CSRF on every change', async () => {
    expect((await yao.request('GET', '/api/push')).status).toBe(403);
    expect((await staff.request('PUT', '/api/push/budget', { limit: 30_000 })).status).toBe(403);
    expect((await new Browser(() => base).request('GET', '/api/push')).status).toBe(401);
    const me = (await yao.request('GET', '/api/me')).body;
    await database.owner.query("INSERT INTO boss.grants (org_id, member_id, role_code, scope_kind) VALUES ($1, $2, 'system_admin', 'org')", [me.org.id, me.member.id]);
    const view = await yao.request('GET', '/api/push');
    expect(view.status).toBe(200);
    expect(view.body.rules.find((rule: { kind: string }) => rule.kind === 'team_digest')).toMatchObject({ time: '09:00', state: 'on' });
    expect((await yao.request('PUT', '/api/push/rules/team_digest', { time: '08:30' }, { csrf: false })).status).toBe(403);
    expect((await yao.request('PUT', '/api/push/rules/team_digest', { time: '08:30' })).status).toBe(204);
    expect((await yao.request('PUT', '/api/push/rules/team_digest', {})).status).toBe(422);
    expect((await yao.request('PUT', '/api/push/budget', { limit: 1.5 })).status).toBe(422);
    expect((await yao.request('PUT', '/api/push/budget', { limit: 30_000 })).status).toBe(204);
    const test = await yao.request('POST', '/api/push/test');
    expect(test.body).toMatchObject({ kind: 'test', status: 'sent' });
    expect((await yao.request('POST', `/api/push/outbox/${test.body.id}/retry`)).status).toBe(409);
    expect((await yao.request('POST', '/api/push/outbox/not-a-uuid/retry')).status).toBe(404);
  });
});

describe('project-scoped CLI collection', () => {
  it.each([['employee', staff], ['system_admin', yao]] as const)('pairs and collects only selected projects for %s', async (_, browser) => {
    const root = mkdtempSync(join(tmpdir(), 'boss-cli-http-'));
    const suffix = randomUUID();
    try {
      const me = (await browser.request('GET', '/api/me')).body;
      const selected = join(root, 'Work', 'Acme');
      const excluded = `${selected}-personal`;
      mkdirSync(selected, { recursive: true }); mkdirSync(excluded);
      const day = new Date().toISOString().slice(0, 10).split('-');
      const logs = join(root, '.codex/sessions', ...day);
      mkdirSync(logs, { recursive: true });
      for (const [name, cwd] of [['allowed', selected], ['excluded', excluded]]) {
        writeFileSync(join(logs, `${name}.jsonl`), [
          { type: 'session_meta', timestamp: currentHour(), payload: { id: `${name}-${suffix}`, cwd } },
          { type: 'event_msg', timestamp: currentHour(), payload: { type: 'token_count', info: {
            total_token_usage: { total_tokens: 100 }, last_token_usage: { total_tokens: 100, input_tokens: 100 },
          } } },
        ].map(row => JSON.stringify(row)).join('\n'));
      }
      const configDir = join(root, 'config');
      const subject = new Collector({ configDir, sourceHome: root, tokens: new FileTokenStore(configDir) });
      subject.addProject(selected);
      const pairing = await browser.request('POST', '/api/devices/pairing-codes');
      expect(pairing.status).toBe(201);
      await subject.pair({ code: pairing.body.code, server: base, name: `CLI ${suffix}` });
      expect(await subject.sync()).toMatchObject({ sessions: 1, usageRows: 1, rejected: 0 });
      const rows = (await database.owner.query<{ member_id: string; project: string; external_id: string }>(
        'SELECT member_id, project, external_id FROM boss.ai_sessions WHERE external_id IN ($1, $2)', [`allowed-${suffix}`, `excluded-${suffix}`])).rows;
      expect(rows).toEqual([{ member_id: me.member.id, project: 'Acme', external_id: `allowed-${suffix}` }]);
      const body = (await browser.request('GET', '/api/collector')).body;
      expect(body.member.id).toBe(me.member.id);
      expect(body.devices.some((device: { name: string }) => device.name === `CLI ${suffix}`)).toBe(true);
      if (browser === staff) {
        const admin = (await yao.request('GET', '/api/me')).body;
        expect((await staff.request('GET', `/api/collector?memberId=${admin.member.id}`)).status).toBe(404);
      }
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

// 完成正常配对流程后再耗尽同一 IP 的限流窗口。
describe('pairing rate limiting', () => {
  it('limits pairing attempts per address with Retry-After', async () => {
    let last = { status: 0, headers: new Headers() };
    for (let i = 0; i < 11; i++) last = await machine.request('POST', '/v1/devices/pair', { code: 'AAAA-BBBB', name: 'x', platform: 'darwin' });
    expect(last.status).toBe(429);
    expect(Number(last.headers.get('retry-after'))).toBeGreaterThan(0);
  });
});
