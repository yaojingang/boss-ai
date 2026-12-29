import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Actor } from '../../authz/src/index.js';
import { startTestDatabase, type TestDatabase } from '../../database/tests/postgres.js';
import { LlmSettingsService } from '../src/llm-settings.js';
import { SessionSummarizerService } from '../src/session-summarizer.js';

let db: TestDatabase;
let orgId: string;
let otherOrgId: string;
let admin: Actor;
let lead: Actor;
let employee: Actor;
let otherAdmin: Actor;

beforeAll(async () => {
  db = await startTestDatabase();
  orgId = (await db.owner.query<{ id: string }>("INSERT INTO boss.orgs (name) VALUES ('模型配置测试团队') RETURNING id")).rows[0]!.id;
  otherOrgId = (await db.owner.query<{ id: string }>("INSERT INTO boss.orgs (name) VALUES ('其他团队') RETURNING id")).rows[0]!.id;
  const deptId = (await db.owner.query<{ id: string }>("INSERT INTO boss.departments (org_id, name) VALUES ($1, '研发') RETURNING id", [orgId])).rows[0]!.id;
  const adminId = (await db.owner.query<{ id: string }>("INSERT INTO boss.members (org_id, kind, name, email) VALUES ($1, 'human', '管理员', 'admin@example.com') RETURNING id", [orgId])).rows[0]!.id;
  const leadId = (await db.owner.query<{ id: string }>("INSERT INTO boss.members (org_id, kind, name, email, department_id) VALUES ($1, 'human', '负责人', 'lead@example.com', $2) RETURNING id", [orgId, deptId])).rows[0]!.id;
  const staffId = (await db.owner.query<{ id: string }>("INSERT INTO boss.members (org_id, kind, name, email, department_id) VALUES ($1, 'human', '员工', 'staff@example.com', $2) RETURNING id", [orgId, deptId])).rows[0]!.id;
  const otherAdminId = (await db.owner.query<{ id: string }>("INSERT INTO boss.members (org_id, kind, name, email) VALUES ($1, 'human', '别家管理员', 'other@example.com') RETURNING id", [otherOrgId])).rows[0]!.id;

  admin = { orgId, memberId: adminId, departmentId: null, grants: [{ role: 'system_admin', scope: { kind: 'org' } }] };
  lead = { orgId, memberId: leadId, departmentId: deptId, grants: [{ role: 'department_lead', scope: { kind: 'department', departmentId: deptId } }] };
  employee = { orgId, memberId: staffId, departmentId: deptId, grants: [] };
  otherAdmin = { orgId: otherOrgId, memberId: otherAdminId, departmentId: null, grants: [{ role: 'system_admin', scope: { kind: 'org' } }] };
});

afterAll(async () => {
  await db?.close();
});

describe('LlmSettingsService & SessionSummarizerService', () => {
  it('enforces permissions, encrypts api key at rest, keeps key on blank update, and falls back to env when org config disabled', async () => {
    const envFallback = { baseUrl: 'https://env.example.com/v1', apiKey: 'sk-env-secret-1234', model: 'env-model', timeoutMs: 60_000 };
    const service = new LlmSettingsService(db.runtime, { encryptionSecret: 'test-secret-key-for-aes-gcm', envFallback });

    await expect(service.view(employee)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(service.update(lead, {
      enabled: true, baseUrl: 'https://api.example.com/v1', model: 'gpt-4o-mini', apiKey: 'sk-test-9999',
      timeoutMs: 60_000, dailyCallLimit: 200, collectorSummarizeEnabled: true,
    })).rejects.toMatchObject({ code: 'FORBIDDEN' });

    const initial = await service.view(lead);
    expect(initial.canManage).toBe(false);
    expect(initial.activeSource).toBe('env');
    expect(initial.envConfigured).toBe(true);
    expect(initial.envModel).toBe('env-model');

    const saved = await service.update(admin, {
      enabled: true,
      baseUrl: 'https://api.deepseek.com/v1',
      model: 'deepseek-chat',
      apiKey: 'sk-live-secret-abcdef9999',
      timeoutMs: 90_000,
      dailyCallLimit: 250,
      collectorSummarizeEnabled: true,
    });
    expect(saved.enabled).toBe(true);
    expect(saved.activeSource).toBe('org');
    expect(saved.hasApiKey).toBe(true);
    expect(saved.apiKeyHint).toBe('sk-••••9999');
    expect(JSON.stringify(saved)).not.toContain('sk-live-secret-abcdef9999');

    // Verify ciphertext in DB does not contain raw API key
    const dbRow = (await db.owner.query<{ api_key_encrypted: string }>('SELECT api_key_encrypted FROM boss.llm_settings WHERE org_id = $1', [orgId])).rows[0]!;
    expect(dbRow.api_key_encrypted).toBeTruthy();
    expect(dbRow.api_key_encrypted).not.toContain('sk-live-secret-abcdef9999');

    // Updating without apiKey keeps the stored key intact
    const updated = await service.update(admin, {
      enabled: true,
      baseUrl: 'https://api.deepseek.com/v1',
      model: 'deepseek-reasoner',
      timeoutMs: 90_000,
      dailyCallLimit: 250,
      collectorSummarizeEnabled: true,
    });
    expect(updated.hasApiKey).toBe(true);
    expect(updated.model).toBe('deepseek-reasoner');
    const resolved = await service.resolveForOrg(orgId);
    expect(resolved.config?.apiKey).toBe('sk-live-secret-abcdef9999');
    expect(resolved.config?.model).toBe('deepseek-reasoner');
    expect(resolved.dailyCallLimit).toBe(250);

    // Other org cannot see orgId's settings
    const otherView = await service.view(otherAdmin);
    expect(otherView.enabled).toBe(false);
    expect(otherView.hasApiKey).toBe(false);
  });

  it('summarizes collector session snippets via org model, logs llm_calls without persisting raw text, and respects quota', async () => {
    const requests: unknown[] = [];
    const fetcher = (async (_url: string | URL | Request, init?: RequestInit) => {
      requests.push(JSON.parse(String(init?.body ?? '{}')));
      return new Response(JSON.stringify({
        id: 'req-summary-1',
        choices: [{
          message: {
            content: JSON.stringify({
              summaries: [
                {
                  externalId: 'sess-1',
                  summary: '为 BOSS AI 补齐管理员后台密码与用户管理功能',
                  status: 'done',
                  next: ['补充用户管理权限的集成测试'],
                },
                {
                  externalId: 'sess-2',
                  summary: '在阅读器右侧增加导航侧栏组件',
                  status: 'doing',
                  next: ['完成侧栏响应式折叠交互'],
                },
              ],
            }),
          },
        }],
        usage: { prompt_tokens: 180, completion_tokens: 95 },
      }), { status: 200, headers: { 'Content-Type': 'application/json', 'x-request-id': 'req-summary-1' } });
    }) as typeof fetch;

    const settings = new LlmSettingsService(db.runtime, { encryptionSecret: 'test-secret-key-for-aes-gcm', fetcher });
    const summarizer = new SessionSummarizerService(db.runtime, settings, { fetcher });

    const testResult = await settings.testConnection(admin, {});
    expect(testResult.ok).toBe(true);
    expect(testResult.model).toBe('deepseek-reasoner');

    const result = await summarizer.summarizeForOrg(orgId, {
      sessions: [
        {
          externalId: 'sess-1',
          tool: 'codex',
          project: 'boss-ai',
          turns: 6,
          startedAt: '2026-12-14T01:00:00Z',
          endedAt: '2026-12-14T02:00:00Z',
          userMessages: ['给BOSS AI增加管理员的后台和密码以及用户管理。这样的话'],
          assistantConclusion: '已完成管理员密码设置接口与用户管理页面，已通过前端单元测试。',
        },
        {
          externalId: 'sess-2',
          tool: 'claude_code',
          project: 'assets',
          turns: 4,
          startedAt: '2026-12-14T03:00:00Z',
          endedAt: '2026-12-14T03:40:00Z',
          userMessages: ['以这个为例，我觉得可以在阅读器的右侧增加一个侧栏。'],
          assistantConclusion: '已搭好右侧栏骨架，下一步还需要处理窄屏折叠。',
        },
      ],
    });

    expect(result.enabled).toBe(true);
    expect(result.summaries).toEqual([
      {
        externalId: 'sess-1',
        summary: '为 BOSS AI 补齐管理员后台密码与用户管理功能',
        status: 'done',
        next: ['补充用户管理权限的集成测试'],
      },
      {
        externalId: 'sess-2',
        summary: '在阅读器右侧增加导航侧栏组件',
        status: 'doing',
        next: ['完成侧栏响应式折叠交互'],
      },
    ]);

    const calls = (await db.owner.query<{ purpose: string; status: string; external_request_id: string }>(
      "SELECT purpose, status, external_request_id FROM boss.llm_calls WHERE org_id = $1 AND purpose = 'session_summary'",
      [orgId],
    )).rows;
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ purpose: 'session_summary', status: 'succeeded', external_request_id: 'req-summary-1' });
  });

  it('only reuses credentials for their configured model endpoint', async () => {
    const envFallback = { baseUrl: 'https://env.example.org/v1', apiKey: randomUUID(), model: 'demo', timeoutMs: 30_000 };
    const team = { enabled: true, baseUrl: 'https://team.example.org/v1', model: 'demo' };
    const teamKey = randomUUID();
    const replacement = randomUUID();
    const requests: string[] = [];
    const service = new LlmSettingsService(db.runtime, {
      envFallback, encryptionSecret: randomUUID(),
      fetcher: async (url, init) => {
        const authorization = new Headers(init?.headers).get('authorization');
        const used = [envFallback.apiKey, teamKey, replacement].findIndex(key => authorization === 'Bearer ' + key);
        requests.push(String(url) + '#' + used);
        return Response.json({ choices: [{ message: { content: 'ok' } }] });
      },
    });
    expect((await service.testConnection(otherAdmin, { baseUrl: team.baseUrl })).ok).toBe(false);
    expect(requests).toHaveLength(0);
    expect((await service.testConnection(otherAdmin, {})).ok).toBe(true);
    await service.update(otherAdmin, { ...team, apiKey: teamKey });
    expect((await service.testConnection(otherAdmin, { baseUrl: team.baseUrl + '/' })).ok).toBe(true);
    const changed = { baseUrl: 'https://new.example.org/v1', model: team.model };
    expect((await service.testConnection(otherAdmin, changed)).ok).toBe(false);
    expect((await service.testConnection(otherAdmin, { baseUrl: team.baseUrl + '/other' })).ok).toBe(false);
    expect(requests).toEqual([envFallback.baseUrl + '/chat/completions#0', team.baseUrl + '/chat/completions#1']);
    expect((await service.testConnection(otherAdmin, { ...changed, apiKey: replacement })).ok).toBe(true);
    expect(requests.at(-1)).toBe(changed.baseUrl + '/chat/completions#2');
  });

  it('requires an explicit replacement or removal when moving a stored key to another endpoint', async () => {
    const service = new LlmSettingsService(db.runtime, { encryptionSecret: randomUUID() });
    const original = { enabled: true, baseUrl: 'https://first.example.org/v1', model: 'demo' };
    const changed = { ...original, baseUrl: 'https://second.example.org/v1' };
    await service.update(otherAdmin, { ...original, apiKey: randomUUID() });
    await expect(service.update(otherAdmin, changed)).rejects.toMatchObject({ code: 'VALIDATION' });
    await expect(service.update(otherAdmin, { ...changed, enabled: false })).rejects.toMatchObject({ code: 'VALIDATION' });
    expect(await service.view(otherAdmin)).toMatchObject({ ...original, hasApiKey: true });
    const replacement = randomUUID();
    await service.update(otherAdmin, { ...changed, apiKey: replacement });
    expect((await service.resolveForOrg(otherOrgId)).config?.apiKey === replacement).toBe(true);
    expect(await service.update(otherAdmin, { ...original, enabled: false, clearApiKey: true })).toMatchObject({ hasApiKey: false });
  });
});
