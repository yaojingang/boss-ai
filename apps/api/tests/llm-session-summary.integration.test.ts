import type { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AuthService } from '../../../packages/authn/src/auth-service.js';
import { DeviceCredentials } from '../../../packages/authn/src/devices.js';
import { startTestDatabase, type TestDatabase } from '../../../packages/database/tests/postgres.js';
import { MemberService } from '../../../packages/iam/src/members.js';
import { DeviceService } from '../../../packages/ingest/src/devices.js';
import { IngestService } from '../../../packages/ingest/src/ingest.js';
import { UsageService } from '../../../packages/ingest/src/usage.js';
import { DigestService } from '../../../packages/work/src/digests.js';
import { LlmSettingsService } from '../../../packages/work/src/llm-settings.js';
import { DigestPipeline } from '../../../packages/work/src/pipeline.js';
import { SessionSummarizerService } from '../../../packages/work/src/session-summarizer.js';
import { createApplication } from '../src/application.js';

let database: TestDatabase;
let app: INestApplication;
let base: string;
const NOW = new Date('2026-12-14T10:00:00Z');

class Browser {
  cookies = new Map<string, string>();
  async request(method: string, path: string, body?: unknown, { csrf = true, bearer }: { csrf?: boolean; bearer?: string } = {}) {
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (bearer) headers.Authorization = `Bearer ${bearer}`;
    else if (this.cookies.size) headers.Cookie = [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
    const csrfToken = [...this.cookies].find(([k]) => k.endsWith('boss_csrf'))?.[1];
    if (!bearer && csrf && csrfToken) headers['X-CSRF-Token'] = csrfToken;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const response = await fetch(`${base}${path}`, { method, headers, body: body === undefined ? null : JSON.stringify(body) });
    for (const line of response.headers.getSetCookie()) {
      const [pair] = line.split(';');
      const [name, value] = pair!.split('=');
      if (/Max-Age=0/i.test(line)) this.cookies.delete(name!);
      else this.cookies.set(name!, value!);
    }
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  }
  login(email: string, password: string) {
    return this.request('POST', '/api/auth/login', { email, password });
  }
}

beforeAll(async () => {
  database = await startTestDatabase();
  const auth = new AuthService(database.auth);
  const members = new MemberService(database.runtime, auth);

  const mockFetcher = (async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as { messages?: { content?: string }[] };
    const userContent = body.messages?.[1]?.content ?? '';
    if (userContent === 'ping') {
      return Response.json({ id: 'ping-1', choices: [{ message: { content: '{"ok":true}' } }] });
    }
    const parsedUser = JSON.parse(userContent) as { sessions?: { externalId: string }[] };
    if (Array.isArray(parsedUser.sessions)) {
      return Response.json({
        id: 'sum-1',
        choices: [{
          message: {
            content: JSON.stringify({
              summaries: parsedUser.sessions.map((session, idx) => ({
                externalId: session.externalId,
                summary: idx === 0 ? '新增管理员后台密码与用户管理功能' : '优化阅读器右侧导航栏布局',
                status: idx === 0 ? 'done' : 'doing',
                next: idx === 0 ? [] : ['补齐移动端侧栏折叠交互'],
              })),
            }),
          },
        }],
        usage: { prompt_tokens: 120, completion_tokens: 60 },
      });
    }
    return Response.json({ error: 'unexpected' }, { status: 500 });
  }) as typeof fetch;

  const llmSettings = new LlmSettingsService(database.runtime, {
    encryptionSecret: 'integration-test-secret',
    fetcher: mockFetcher,
    now: () => NOW,
  });
  const sessionSummarizer = new SessionSummarizerService(database.runtime, llmSettings, { fetcher: mockFetcher });
  const devices = new DeviceService(database.runtime, new DeviceCredentials(database.auth), () => NOW, (client, orgId) => llmSettings.collectorHint(client, orgId));
  const ingest = new IngestService(database.runtime, () => NOW);
  const usage = new UsageService(database.runtime, () => NOW);
  // Use null digest LLM to prove collector per-session summaries carry cleanly through rule mode as well
  const pipeline = new DigestPipeline(database.runtime, null, { now: () => NOW });
  const digests = new DigestService(database.runtime, pipeline, () => NOW);

  const orgId = (await database.owner.query<{ id: string }>("INSERT INTO boss.orgs (name) VALUES ('一句话总结团队') RETURNING id")).rows[0]!.id;
  const adminId = (await database.owner.query<{ id: string }>("INSERT INTO boss.members (org_id, kind, name, email) VALUES ($1, 'human', '管理员', 'admin@example.com') RETURNING id", [orgId])).rows[0]!.id;
  const staffId = (await database.owner.query<{ id: string }>("INSERT INTO boss.members (org_id, kind, name, email) VALUES ($1, 'human', '员工小王', 'staff@example.com') RETURNING id", [orgId])).rows[0]!.id;
  await database.owner.query("INSERT INTO boss.grants (org_id, member_id, role_code, scope_kind) VALUES ($1, $2, 'system_admin', 'org')", [orgId, adminId]);
  await auth.setPassword({ orgId, memberId: adminId, email: 'admin@example.com' }, 'admin password 1');
  await auth.setPassword({ orgId, memberId: staffId, email: 'staff@example.com' }, 'staff password 1');

  app = await createApplication({
    probes: { database: async () => 'ok', redis: async () => 'ok', worker: async () => 'ok' },
    auth, members, devices, ingest, usage, digests, llmSettings, sessionSummarizer, cookieSecure: false,
  });
  await app.listen(0, '127.0.0.1');
  base = `http://127.0.0.1:${(app.getHttpServer().address() as { port: number }).port}`;
});

afterAll(async () => {
  await app?.close();
  await database?.close();
});

describe('End-to-end team LLM settings + collector per-session summary + daily digest', () => {
  it('configures team model, summarizes collector sessions, stores clean summaries, and feeds daily digest & ToDo', async () => {
    const admin = new Browser();
    const staff = new Browser();
    expect((await admin.login('admin@example.com', 'admin password 1')).status).toBe(200);
    expect((await staff.login('staff@example.com', 'staff password 1')).status).toBe(200);

    // Employee denied on LLM settings
    expect((await staff.request('GET', '/api/llm-settings')).status).toBe(403);
    expect((await staff.request('PUT', '/api/llm-settings', {
      enabled: true, baseUrl: 'https://api.example.com/v1', model: 'm', apiKey: 'sk-1234567890',
    })).status).toBe(403);

    // Admin configures team model and tests connection
    const save = await admin.request('PUT', '/api/llm-settings', {
      enabled: true,
      baseUrl: 'https://api.deepseek.com/v1',
      model: 'deepseek-chat',
      apiKey: 'sk-team-key-1234567890',
      timeoutMs: 60_000,
      dailyCallLimit: 200,
      collectorSummarizeEnabled: true,
    });
    expect(save.status).toBe(200);
    expect(save.body).toMatchObject({ enabled: true, activeSource: 'org', hasApiKey: true, apiKeyHint: 'sk-••••7890' });
    expect(JSON.stringify(save.body)).not.toContain('sk-team-key-1234567890');

    const testRes = await admin.request('POST', '/api/llm-settings/test', {});
    expect(testRes.status).toBe(200);
    expect(testRes.body.ok).toBe(true);

    // Staff pairs collector device
    const code = (await staff.request('POST', '/api/devices/pairing-codes')).body.code as string;
    const pair = await staff.request('POST', '/v1/devices/pair', { code, name: '小王 Mac', platform: 'darwin' });
    expect(pair.status).toBe(201);
    const deviceToken = pair.body.token as string;

    // Device status announces team summarizer enabled
    const status = await staff.request('POST', '/v1/devices/status', {
      pendingSessions: 0, pendingUsageRows: 0, parseErrors: 0, lastError: null,
    }, { bearer: deviceToken });
    expect(status.status).toBe(200);
    expect(status.body.summarizer.enabled).toBe(true);
    expect(status.body.summarizer.revision).not.toBe('none');

    // Collector summarizes two sessions before uploading
    const sumRes = await staff.request('POST', '/v1/collector/summarize-sessions', {
      sessions: [
        {
          externalId: 'sess-1', tool: 'codex', project: 'boss-ai', turns: 5,
          startedAt: '2026-12-14T01:00:00Z', endedAt: '2026-12-14T02:00:00Z',
          userMessages: ['给BOSS AI增加管理员的后台和密码以及用户管理。这样的话'],
          assistantConclusion: '已完成管理员后台密码与用户管理功能。',
        },
        {
          externalId: 'sess-2', tool: 'claude_code', project: 'assets', turns: 3,
          startedAt: '2026-12-14T03:00:00Z', endedAt: '2026-12-14T03:30:00Z',
          userMessages: ['以这个为例，我觉得可以在阅读器的右侧增加一个侧栏。然'],
          assistantConclusion: '已搭建右侧导航栏，下一步补齐移动端折叠交互。',
        },
      ],
    }, { bearer: deviceToken });
    expect(sumRes.status).toBe(200);
    expect(sumRes.body.enabled).toBe(true);
    expect(sumRes.body.summaries).toHaveLength(2);

    // Collector uploads summarized sessions and usage
    const summaries = sumRes.body.summaries as { externalId: string; summary: string; status: 'done' | 'doing'; next: string[] }[];
    const uploadSessions = await staff.request('POST', '/v1/sessions', {
      sessions: [
        {
          tool: 'codex', externalId: 'sess-1', project: 'boss-ai', turns: 5,
          promptSummary: '给BOSS AI增加管理员的后台和密码以及用户管理。这样的话',
          taskSummary: summaries[0]!.summary, taskStatus: summaries[0]!.status, summarySource: 'collector_llm',
          startedAt: '2026-12-14T01:00:00Z', endedAt: '2026-12-14T02:00:00Z',
        },
        {
          tool: 'claude_code', externalId: 'sess-2', project: 'assets', turns: 3,
          promptSummary: '以这个为例，我觉得可以在阅读器的右侧增加一个侧栏。然',
          taskSummary: summaries[1]!.summary, taskStatus: summaries[1]!.status, nextSteps: summaries[1]!.next, summarySource: 'collector_llm',
          startedAt: '2026-12-14T03:00:00Z', endedAt: '2026-12-14T03:30:00Z',
        },
      ],
    }, { bearer: deviceToken });
    expect(uploadSessions.status).toBe(200);

    const uploadUsage = await staff.request('POST', '/v1/usage', {
      usage: [
        { tool: 'codex', sessionExternalId: 'sess-1', model: 'gpt-5', bucketStart: '2026-12-14T01:00:00Z', input: 1000, output: 500, cacheRead: 0, cacheWrite: 0 },
        { tool: 'claude_code', sessionExternalId: 'sess-2', model: 'claude-sonnet-4', bucketStart: '2026-12-14T03:00:00Z', input: 800, output: 400, cacheRead: 0, cacheWrite: 0 },
      ],
    }, { bearer: deviceToken });
    expect(uploadUsage.status).toBe(200);

    // Regenerate recent unconfirmed digests as admin
    const regen = await admin.request('POST', '/api/digests/regenerate-recent', { days: 7 });
    expect(regen.status).toBe(200);
    expect(regen.body.updated).toBe(1);

    // Staff views daily digest: clean one-sentence summaries in ToDo done/doing + next steps!
    const digest = await staff.request('GET', '/api/digests?date=2026-12-14');
    expect(digest.status).toBe(200);
    expect(digest.body.digest.todo.done).toEqual([{ text: '新增管理员后台密码与用户管理功能', tag: 'boss-ai' }]);
    expect(digest.body.digest.todo.doing).toEqual([{ text: '优化阅读器右侧导航栏布局', tag: 'assets' }]);
    expect(digest.body.digest.todo.next).toEqual([{ text: '补齐移动端侧栏折叠交互', tag: '' }]);

    // Usage sessions view also shows clean taskSummary instead of raw prompt
    const usageSessions = await staff.request('GET', '/api/usage/sessions?days=7');
    expect(usageSessions.status).toBe(200);
    expect(usageSessions.body.items.map((item: { promptSummary: string }) => item.promptSummary)).toEqual(
      expect.arrayContaining(['新增管理员后台密码与用户管理功能', '优化阅读器右侧导航栏布局']),
    );

    // Confirmed digest is skipped by regenerate-recent
    expect((await staff.request('POST', '/api/digests/confirm', { date: '2026-12-14' })).status).toBe(204);
    const regenAfterConfirm = await admin.request('POST', '/api/digests/regenerate-recent', { days: 7 });
    expect(regenAfterConfirm.status).toBe(200);
    expect(regenAfterConfirm.body.processed).toBe(0);
  });
});
