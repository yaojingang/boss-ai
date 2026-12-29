import type { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AdminCliTokenCredentials } from '../../../packages/authn/src/admin-cli-tokens.js';
import { AuthService } from '../../../packages/authn/src/auth-service.js';
import { startTestDatabase, type TestDatabase } from '../../../packages/database/tests/postgres.js';
import { AdminCliService, MemoryDeviceAuthStore } from '../../../packages/iam/src/admin-cli.js';
import { MemberService } from '../../../packages/iam/src/members.js';
import { WorkbenchService } from '../../../packages/ingest/src/workbenches.js';
import { createApplication } from '../src/application.js';

let database: TestDatabase;
let app: INestApplication;
let base: string;
let orgId: string;
let adminId: string;
let staffId: string;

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
  const cliCredentials = new AdminCliTokenCredentials(database.auth);
  const members = new MemberService(database.runtime, auth, cliCredentials);
  const adminCli = new AdminCliService(database.runtime, cliCredentials, new MemoryDeviceAuthStore());
  const workbenches = new WorkbenchService(database.runtime, {
    probe: async target => ({
      key: target.key,
      name: target.name,
      status: 'ok',
      matchedPaths: ['~/.kiro/sessions/1.jsonl'],
      discoveredGroups: 1,
      parsedSessions: 2,
      usageRows: 2,
      totalTokens: 1500,
      parseErrors: 0,
      models: ['claude-sonnet-4'],
      projects: ['boss-ai'],
      latestActivityAt: '2026-12-12T10:00:00Z',
      elapsedMs: 12,
      message: '成功读取 2 个会话',
    }),
  });
  orgId = (await database.owner.query<{ id: string }>("INSERT INTO boss.orgs (name) VALUES ('工作台测试团队') RETURNING id")).rows[0]!.id;
  adminId = (await database.owner.query<{ id: string }>("INSERT INTO boss.members (org_id, kind, name, email) VALUES ($1, 'human', '系统管理员', 'admin@example.com') RETURNING id", [orgId])).rows[0]!.id;
  staffId = (await database.owner.query<{ id: string }>("INSERT INTO boss.members (org_id, kind, name, email) VALUES ($1, 'human', '普通成员', 'staff@example.com') RETURNING id", [orgId])).rows[0]!.id;
  await database.owner.query("INSERT INTO boss.grants (org_id, member_id, role_code, scope_kind) VALUES ($1, $2, 'system_admin', 'org')", [orgId, adminId]);
  await auth.setPassword({ orgId, memberId: adminId, email: 'admin@example.com' }, 'admin password 1');
  await auth.setPassword({ orgId, memberId: staffId, email: 'staff@example.com' }, 'staff password 1');

  app = await createApplication({
    probes: { database: async () => 'ok', redis: async () => 'ok', worker: async () => 'ok' },
    auth, members, adminCli, workbenches, cookieSecure: false,
  });
  await app.listen(0, '127.0.0.1');
  base = `http://127.0.0.1:${(app.getHttpServer().address() as { port: number }).port}`;
});

afterAll(async () => {
  await app?.close();
  await database?.close();
});

describe('AI Workbenches HTTP & Admin CLI scopes', () => {
  it('enforces admin permissions, supports custom workbench CRUD + local probe, and honors Admin CLI scopes', async () => {
    const admin = new Browser();
    const staff = new Browser();
    const cli = new Browser();
    expect((await admin.login('admin@example.com', 'admin password 1')).status).toBe(200);
    expect((await staff.login('staff@example.com', 'staff password 1')).status).toBe(200);

    // Regular employee denied on all workbench endpoints
    expect((await staff.request('GET', '/api/workbenches')).status).toBe(403);
    expect((await staff.request('POST', '/api/workbenches', { key: 'kiro_ide', name: 'Kiro', vendor: 'AWS', logPaths: ['~/.kiro/logs'] })).status).toBe(403);

    // Issue read-only vs full-ops Admin CLI tokens
    const readTok = (await admin.request('POST', '/api/admin-cli/tokens', { name: 'ro', scopes: ['admin:data:read'] })).body.token as string;
    const opsTok = (await admin.request('POST', '/api/admin-cli/tokens', { name: 'ops', scopes: ['admin:data:read', 'admin:site:write', 'admin:data:delete'] })).body.token as string;

    // Read-only CLI token can list builtin Top 20 workbenches, cannot create
    const initial = await cli.request('GET', '/api/workbenches', undefined, { bearer: readTok });
    expect(initial.status).toBe(200);
    expect(initial.body.items.length).toBeGreaterThanOrEqual(20);
    expect(initial.body.canTestLocal).toBe(true);
    expect((await cli.request('POST', '/api/workbenches', { key: 'kiro_ide', name: 'Kiro', vendor: 'AWS', logPaths: ['~/.kiro/logs'] }, { bearer: readTok })).body).toEqual({ error: 'INSUFFICIENT_SCOPE' });

    // Ops CLI token can create, conflict-check, update, test, and delete custom workbench
    const created = await cli.request('POST', '/api/workbenches', {
      key: 'kiro_ide',
      name: 'AWS Kiro',
      vendor: 'AWS',
      region: 'global',
      category: 'ide',
      color: '#4f46e5',
      preset: 'jsonl_generic',
      logPaths: ['~/.kiro/sessions'],
      fileExtensions: ['.jsonl'],
      models: ['claude-sonnet-4'],
      docsUrl: 'https://kiro.dev/docs',
      changelogUrl: 'https://kiro.dev/changelog',
      enabled: true,
    }, { bearer: opsTok });
    expect(created.status).toBe(201);
    expect(created.body.key).toBe('kiro_ide');

    // Duplicate key returns 409 SOURCE_CONFLICT
    expect((await cli.request('POST', '/api/workbenches', {
      key: 'kiro_ide', name: 'Dup', vendor: 'AWS', logPaths: ['~/.kiro/sessions'],
    }, { bearer: opsTok })).status).toBe(409);

    // Update & probe test (both builtin and custom)
    const updated = await cli.request('PATCH', '/api/workbenches/kiro_ide', { enabled: false, name: 'Kiro Enterprise' }, { bearer: opsTok });
    expect(updated.status).toBe(200);
    expect(updated.body).toMatchObject({ name: 'Kiro Enterprise', enabled: false });

    const probedBuiltin = await cli.request('POST', '/api/workbenches/codex/test', undefined, { bearer: opsTok });
    expect(probedBuiltin.status).toBe(200);
    expect(probedBuiltin.body.status).toBe('ok');

    const probedCustom = await cli.request('POST', '/api/workbenches/kiro_ide/test', undefined, { bearer: opsTok });
    expect(probedCustom.status).toBe(200);
    expect(probedCustom.body.parsedSessions).toBe(2);

    // Invalid or unknown key returns 404
    expect((await cli.request('PATCH', '/api/workbenches/NOT-VALID!', { enabled: true }, { bearer: opsTok })).status).toBe(404);
    expect((await cli.request('DELETE', '/api/workbenches/missing_tool', undefined, { bearer: opsTok })).status).toBe(404);

    // Delete succeeds with admin:data:delete scope
    expect((await cli.request('DELETE', '/api/workbenches/kiro_ide', undefined, { bearer: readTok })).status).toBe(403);
    expect((await cli.request('DELETE', '/api/workbenches/kiro_ide', undefined, { bearer: opsTok })).status).toBe(204);
  });
});
