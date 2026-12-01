import type { INestApplication } from '@nestjs/common';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AuthService } from '../../../packages/authn/src/auth-service.js';
import { DeviceCredentials } from '../../../packages/authn/src/devices.js';
import { startTestDatabase, type TestDatabase } from '../../../packages/database/tests/postgres.js';
import { MemberService } from '../../../packages/iam/src/members.js';
import { DeviceService } from '../../../packages/ingest/src/devices.js';
import { IngestService } from '../../../packages/ingest/src/ingest.js';
import { LocalSyncService, type LocalCollectorPort } from '../../../packages/ingest/src/local-sync.js';
import { UsageService } from '../../../packages/ingest/src/usage.js';
import { DashboardService } from '../../../packages/analytics/src/dashboard.js';
import { DigestService } from '../../../packages/work/src/digests.js';
import { DigestPipeline } from '../../../packages/work/src/pipeline.js';
import { createApplication } from '../src/application.js';
import { createLocalCollectorPort } from '../src/local-collector.js';
import { Browser } from './browser.js';
import { Collector } from '../../collector/src/collector.js';
import { FileTokenStore } from '../../collector/src/token-store.js';

let database: TestDatabase;
let app: INestApplication;
let base: string;
let root: string;
let port: LocalCollectorPort;
let localDeviceId: string;
let devices: DeviceService;
let members: MemberService;
let orgId: string;
let ownerId: string;
let foreignToken: string;
const owner = new Browser(() => base);
const staff = new Browser(() => base);
const foreign = new Browser(() => base);
let unavailable = false;
let failure = false;
let wait: Promise<void> | null = null;
let entered: (() => void) | null = null;

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'boss-local-http-'));
  database = await startTestDatabase();
  const auth = new AuthService(database.auth);
  members = new MemberService(database.runtime, auth);
  devices = new DeviceService(database.runtime, new DeviceCredentials(database.auth));
  orgId = (await database.owner.query<{ id: string }>("INSERT INTO boss.orgs (name) VALUES ('猎看科技') RETURNING id")).rows[0]!.id;
  const add = async (org: string, email: string) => {
    const id = (await database.owner.query<{ id: string }>("INSERT INTO boss.members (org_id, kind, name, email) VALUES ($1, 'human', $2, $2) RETURNING id", [org, email])).rows[0]!.id;
    await auth.setPassword({ orgId: org, memberId: id, email }, 'long password 1');
    return id;
  };
  ownerId = await add(orgId, 'owner@example.com');
  await add(orgId, 'staff@example.com');
  const otherOrg = (await database.owner.query<{ id: string }>("INSERT INTO boss.orgs (name) VALUES ('other') RETURNING id")).rows[0]!.id;
  await add(otherOrg, 'other@example.com');
  const localSync = new LocalSyncService({
    device: () => unavailable ? Promise.resolve(null) : port.device(),
    sync: async device => {
      if (failure) throw new Error('private credential');
      if (wait) { entered?.(); await wait; }
      return port.sync(device);
    },
  });
  app = await createApplication({
    probes: { database: async () => 'ok', redis: async () => 'ok', worker: async () => 'ok' },
    auth, members, devices, cookieSecure: false, localSync,
    ingest: new IngestService(database.runtime), usage: new UsageService(database.runtime),
    dashboard: new DashboardService(database.runtime),
    digests: new DigestService(database.runtime, new DigestPipeline(database.runtime, {
      name: 'test-model', promptVersion: 'test-v1',
      complete: async input => ({ output: {
        summary: '已更新本机任务与价值评分', next: ['继续推进工作'],
        tasks: input.candidates.map(candidate => ({ index: candidate.index, title: '整理本机采集任务', status: 'done', type: '产品能力', business: 80, completion: 90, reuse: 70, strategy: 60, reason: '依据采集会话' })),
      } }),
    })),
  });
  await app.listen(0, '127.0.0.1');
  base = `http://127.0.0.1:${(app.getHttpServer().address() as { port: number }).port}`;
  await owner.login('owner@example.com', 'long password 1');
  await staff.login('staff@example.com', 'long password 1');
  await foreign.login('other@example.com', 'long password 1');
  const directory = join(root, 'config');
  const tokens = new FileTokenStore(directory);
  const collector = new Collector({ configDir: directory, sourceHome: root, tokens });
  const code = (await owner.request('POST', '/api/devices/pairing-codes')).body.code;
  await collector.pair({ code, server: base, name: 'local device' });
  localDeviceId = collector.config()!.deviceId;
  port = createLocalCollectorPort({ directory, port: Number(new URL(base).port), authenticate: token => devices.authenticate(token), tokens, sourceHome: root });
  foreignToken = tokens.load()!;
  const selected = join(root, 'Work');
  mkdirSync(selected);
  collector.addProject(selected);
  const logs = join(root, '.codex/sessions', ...new Date().toISOString().slice(0, 10).split('-'));
  mkdirSync(logs, { recursive: true });
  for (const [name, cwd] of [['allowed', selected], ['excluded', join(root, 'Personal')]]) {
    writeFileSync(join(logs, `${name}.jsonl`), [
      { type: 'session_meta', timestamp: new Date().toISOString(), payload: { id: `local-${name}`, cwd } },
      { type: 'event_msg', timestamp: new Date().toISOString(), payload: { type: 'token_count', info: { total_token_usage: { total_tokens: 123 }, last_token_usage: { total_tokens: 123, input_tokens: 123 } } } },
    ].map(value => JSON.stringify(value)).join('\n'));
  }
}, 120_000);

afterAll(async () => { await app?.close(); await database?.close(); if (root) rmSync(root, { recursive: true, force: true }); });

async function sync(browser = owner, { origin = base, csrf = true, body = {} } = {}) {
  const response = await fetch(`${base}/api/collector/sync`, {
    method: 'POST', headers: {
      Cookie: [...browser.cookies].map(([key, value]) => `${key}=${value}`).join('; '),
      Origin: origin, 'Content-Type': 'application/json',
      ...(csrf ? { 'X-CSRF-Token': browser.cookies.get('boss_csrf')! } : {}),
    }, body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

describe('browser-triggered local collection', () => {
  it('requires login, CSRF and the local page origin', async () => {
    expect((await sync(new Browser(() => base))).status).toBe(401);
    expect((await sync(owner, { csrf: false })).status).toBe(403);
    for (const origin of ['', 'invalid', 'https://evil.example', 'http://127.0.0.1:9999']) expect((await sync(owner, { origin })).status).toBe(403);
  });

  it('denies another member and organisation before reading local logs', async () => {
    expect((await sync(staff)).status).toBe(404);
    expect((await sync(foreign)).status).toBe(404);
    expect((await database.owner.query('SELECT id FROM boss.ai_sessions')).rows).toHaveLength(0);
  });

  it('collects the configured project through real ingest APIs and deduplicates repeats', async () => {
    expect(await sync(owner, { body: { directory: '/ignored', command: 'ignored' } })).toEqual({ status: 200, body: { sessions: 1, usageRows: 1, rejected: 0 } });
    expect((await database.owner.query('SELECT org_id, member_id, project, external_id FROM boss.ai_sessions')).rows).toEqual([
      { org_id: orgId, member_id: ownerId, project: 'Work', external_id: 'local-allowed' },
    ]);
    expect((await database.owner.query('SELECT input::text FROM boss.usage_records')).rows).toEqual([{ input: '123' }]);
    expect(await sync()).toEqual({ status: 200, body: { sessions: 0, usageRows: 0, rejected: 0 } });
  });

  it('updates today’s tasks, scores and digest after upload while retaining ownership and manual edits', async () => {
    const today = (await owner.request('GET', '/api/digests')).body.date;
    expect((await owner.request('POST', '/api/digests/generate', { date: today }, { csrf: false })).status).toBe(403);
    expect((await staff.request('POST', '/api/digests/generate', { date: today, memberId: ownerId })).status).toBe(404);
    expect((await foreign.request('POST', '/api/digests/generate', { date: today, memberId: ownerId })).status).toBe(404);
    const generated = await owner.request('POST', '/api/digests/generate', { date: today });
    expect(generated.status).toBe(200);
    expect(generated.body.digest).toMatchObject({ status: 'draft', source: 'llm', summary: '已更新本机任务与价值评分' });
    expect(generated.body.tasks).toHaveLength(1);
    expect(generated.body.tasks[0].score).toBeGreaterThan(0);
    expect(generated.body.tasks[0].grade).not.toBeNull();
    expect(generated.body.digest.todo.done[0].text).toBe('整理本机采集任务');
    expect((await owner.request('GET', '/api/dashboard/tasks?days=7')).body.items[0]).toMatchObject({ date: today, score: generated.body.tasks[0].score });
    const todo = { done: [{ text: '保留手工待办', tag: '' }], doing: [], next: [] };
    expect((await owner.request('PUT', '/api/digests/todo', { date: today, todo })).status).toBe(204);
    const refreshed = await owner.request('POST', '/api/digests/generate', { date: today });
    expect(refreshed.body.digest.todo).toEqual(todo);
  });

  it('prevents overlapping refreshes', async () => {
    let finish!: () => void;
    wait = new Promise(resolve => { finish = resolve; });
    const started = new Promise<void>(resolve => { entered = resolve; });
    const first = sync();
    await started;
    const response = await sync();
    finish();
    wait = null;
    entered = null;
    expect(response.body.error).toBe('LOCAL_COLLECTOR_BUSY');
    expect((await first).status).toBe(200);
  });

  it('sanitizes collection errors and accepts a later retry', async () => {
    failure = true;
    expect(await sync()).toEqual({ status: 503, body: { error: 'LOCAL_COLLECTOR_FAILED' } });
    failure = false;
    expect((await sync()).status).toBe(200);
    unavailable = true;
    expect(await sync()).toEqual({ status: 409, body: { error: 'LOCAL_COLLECTOR_NOT_CONFIGURED' } });
    unavailable = false;
  });

  it('stops when the bound device is revoked', async () => {
    await devices.revoke((await members.loadActor(orgId, ownerId))!, localDeviceId);
    expect(await devices.authenticate(foreignToken)).toBeNull();
    expect(await sync()).toEqual({ status: 409, body: { error: 'LOCAL_COLLECTOR_NOT_CONFIGURED' } });
  });
});
