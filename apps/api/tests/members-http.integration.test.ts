import type { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AuthService } from '../../../packages/authn/src/auth-service.js';
import { startTestDatabase, type TestDatabase } from '../../../packages/database/tests/postgres.js';
import { MemberService } from '../../../packages/iam/src/members.js';
import { createApplication } from '../src/application.js';

let database: TestDatabase;
let app: INestApplication;
let base: string;
let otherOrgMember: string;
let staffId: string;

/** 极简 Cookie 罐：模拟浏览器保存会话与 CSRF Cookie，并按需带上 CSRF 请求头。 */
class Browser {
  cookies = new Map<string, string>();
  lastSetCookie: string[] = [];

  async request(method: string, path: string, body?: unknown, { csrf = true } = {}) {
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (this.cookies.size) headers.Cookie = [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
    const csrfToken = [...this.cookies].find(([k]) => k.endsWith('boss_csrf'))?.[1];
    if (csrf && csrfToken) headers['X-CSRF-Token'] = csrfToken;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const response = await fetch(`${base}${path}`, { method, headers, body: body === undefined ? null : JSON.stringify(body) });
    this.lastSetCookie = response.headers.getSetCookie();
    for (const line of this.lastSetCookie) {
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
  const orgId = (await database.owner.query<{ id: string }>("INSERT INTO boss.orgs (name) VALUES ('Acme 团队') RETURNING id")).rows[0]!.id;
  const otherOrg = (await database.owner.query<{ id: string }>("INSERT INTO boss.orgs (name) VALUES ('别的组织') RETURNING id")).rows[0]!.id;
  otherOrgMember = (await database.owner.query<{ id: string }>("INSERT INTO boss.members (org_id, kind, name) VALUES ($1, 'human', '外部') RETURNING id", [otherOrg])).rows[0]!.id;
  const adminId = (await database.owner.query<{ id: string }>("INSERT INTO boss.members (org_id, kind, name, email) VALUES ($1, 'human', 'Acme 管理员', 'admin@example.com') RETURNING id", [orgId])).rows[0]!.id;
  await database.owner.query("INSERT INTO boss.grants (org_id, member_id, role_code, scope_kind) VALUES ($1, $2, 'system_admin', 'org'), ($1, $2, 'boss', 'org')", [orgId, adminId]);
  await auth.setPassword({ orgId, memberId: adminId, email: 'admin@example.com' }, 'admin password 1');
  app = await createApplication({
    probes: { database: async () => 'ok', redis: async () => 'ok', worker: async () => 'ok' },
    auth, members, cookieSecure: false,
  });
  await app.listen(0, '127.0.0.1');
  base = `http://127.0.0.1:${(app.getHttpServer().address() as { port: number }).port}`;
});

afterAll(async () => {
  await app?.close();
  await database?.close();
});

describe('authentication', () => {
  it('requires a session', async () => {
    const browser = new Browser();
    expect(await browser.request('GET', '/api/me')).toEqual({ status: 401, body: { error: 'UNAUTHENTICATED' } });
  });

  it('rejects wrong credentials without revealing which part was wrong', async () => {
    const browser = new Browser();
    expect(await browser.login('admin@example.com', 'wrong password')).toEqual({ status: 401, body: { error: 'INVALID_CREDENTIALS' } });
    expect(await browser.login('nobody@example.com', 'admin password 1')).toEqual({ status: 401, body: { error: 'INVALID_CREDENTIALS' } });
    expect((await browser.request('POST', '/api/auth/login', { email: 'x' })).status).toBe(422);
  });

  it('sets an HttpOnly strict session cookie and a readable CSRF cookie on login', async () => {
    const browser = new Browser();
    const result = await browser.login('ADMIN@example.com', 'admin password 1');
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ member: { name: 'Acme 管理员' }, org: { name: 'Acme 团队' }, roles: ['employee', 'boss', 'system_admin'] });
    const session = browser.lastSetCookie.find(line => line.startsWith('boss_session='))!;
    const csrf = browser.lastSetCookie.find(line => line.startsWith('boss_csrf='))!;
    expect(session).toMatch(/HttpOnly/);
    expect(session).toMatch(/SameSite=Strict/);
    expect(session).toMatch(/Path=\//);
    expect(csrf).not.toMatch(/HttpOnly/);
    expect((await browser.request('GET', '/api/me')).body.member.name).toBe('Acme 管理员');
    expect(await browser.request('GET', '/api/me')).not.toHaveProperty('body.csrfToken');
  });

  it('logs out and clears both cookies', async () => {
    const browser = new Browser();
    await browser.login('admin@example.com', 'admin password 1');
    expect((await browser.request('POST', '/api/auth/logout', undefined, { csrf: false })).status).toBe(403);
    expect((await browser.request('POST', '/api/auth/logout')).status).toBe(204);
    expect(browser.cookies.size).toBe(0);
    expect((await browser.request('GET', '/api/me')).status).toBe(401);
  });
});

describe('member administration over HTTP', () => {
  const admin = new Browser();
  const staff = new Browser();

  beforeAll(async () => {
    await admin.login('admin@example.com', 'admin password 1');
  });

  it('requires the CSRF header for changes', async () => {
    const result = await admin.request('POST', '/api/members', { kind: 'human', name: '无令牌' }, { csrf: false });
    expect(result).toEqual({ status: 403, body: { error: 'CSRF_INVALID' } });
  });

  it('creates departments and members, then lists them', async () => {
    const department = await admin.request('POST', '/api/departments', { name: '研发部' });
    expect(department.status).toBe(201);
    const created = await admin.request('POST', '/api/members', {
      kind: 'human', name: '研发员工', email: 'staff@example.com', departmentId: department.body.id, password: 'staff password 1',
    });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ name: '研发员工', department: { name: '研发部' }, account: { status: 'active' } });
    staffId = created.body.id;
    const list = await admin.request('GET', '/api/members?limit=10');
    expect(list.body.items.map((member: { name: string }) => member.name)).toEqual(['Acme 管理员', '研发员工']);
    expect((await admin.request('GET', '/api/departments')).body).toEqual([{ id: department.body.id, name: '研发部', parentId: null, memberCount: 1 }]);
  });

  it('reports field problems as 422', async () => {
    const result = await admin.request('POST', '/api/members', { kind: 'agent', name: '无负责人' });
    expect(result.status).toBe(422);
    expect(result.body).toEqual({ error: 'VALIDATION', details: [{ path: 'ownerMemberId', message: 'AGENT_OWNER_REQUIRED' }] });
    expect((await admin.request('GET', '/api/members?limit=999')).status).toBe(422);
  });

  it('limits an employee to themselves and denies administration', async () => {
    await staff.login('staff@example.com', 'staff password 1');
    expect((await staff.request('GET', '/api/members')).body.items.map((member: { name: string }) => member.name)).toEqual(['研发员工']);
    expect((await staff.request('POST', '/api/members', { kind: 'human', name: '越权' })).status).toBe(403);
    expect((await staff.request('GET', `/api/members/${staffId}/grants`)).status).toBe(403);
  });

  it('answers 404 for members of another organization', async () => {
    expect((await admin.request('PATCH', `/api/members/${otherOrgMember}`, { name: '改名' })).status).toBe(404);
    expect((await admin.request('GET', `/api/members/${otherOrgMember}/grants`)).status).toBe(404);
    expect((await admin.request('PATCH', '/api/members/not-a-uuid', { name: '改名' })).status).toBe(404);
  });

  it('grants and revokes roles', async () => {
    const departments = (await admin.request('GET', '/api/departments')).body;
    const grant = await admin.request('POST', `/api/members/${staffId}/grants`, { role: 'department_lead', departmentId: departments[0].id });
    expect(grant.status).toBe(201);
    expect((await staff.request('GET', '/api/me')).body.roles).toEqual(['employee', 'department_lead']);
    expect((await admin.request('DELETE', `/api/grants/${grant.body.id}`)).status).toBe(204);
    expect((await staff.request('GET', '/api/me')).body.roles).toEqual(['employee']);
  });

  it('protects the last system administrator', async () => {
    const me = (await admin.request('GET', '/api/me')).body;
    const grants = (await admin.request('GET', `/api/members/${me.member.id}/grants`)).body;
    const adminGrant = grants.find((grant: { role: string }) => grant.role === 'system_admin');
    expect(await admin.request('DELETE', `/api/grants/${adminGrant.id}`)).toEqual({ status: 422, body: { error: 'LAST_ADMIN' } });
    expect((await admin.request('PATCH', `/api/members/${me.member.id}`, { status: 'disabled' })).body).toEqual({ error: 'CANNOT_DISABLE_SELF' });
  });

  it('signs a disabled member out on the next request', async () => {
    expect((await admin.request('PATCH', `/api/members/${staffId}`, { status: 'disabled' })).status).toBe(200);
    expect((await staff.request('GET', '/api/me')).status).toBe(401);
    expect((await staff.login('staff@example.com', 'staff password 1')).status).toBe(401);
  });

  it('resets passwords', async () => {
    await admin.request('PATCH', `/api/members/${staffId}`, { status: 'active' });
    expect((await admin.request('PUT', `/api/members/${staffId}/password`, { password: 'renewed password' })).status).toBe(204);
    expect((await new Browser().login('staff@example.com', 'renewed password')).status).toBe(200);
  });

  it('serves the role visibility table', async () => {
    const roles = (await admin.request('GET', '/api/roles')).body;
    expect(roles.map((row: { label: string }) => row.label)).toEqual(['员工', '部门负责人', '老板', '系统管理员']);
  });
});

describe('cookie hardening', () => {
  it('uses __Host- prefixed secure cookies when enabled', async () => {
    const secureApp = await createApplication({
      probes: { database: async () => 'ok', redis: async () => 'ok', worker: async () => 'ok' },
      auth: new AuthService(database.auth), members: new MemberService(database.runtime, new AuthService(database.auth)), cookieSecure: true,
    });
    await secureApp.listen(0, '127.0.0.1');
    try {
      const port = (secureApp.getHttpServer().address() as { port: number }).port;
      const response = await fetch(`http://127.0.0.1:${port}/api/auth/login`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'admin@example.com', password: 'admin password 1' }),
      });
      const cookies = response.headers.getSetCookie();
      expect(cookies.find(line => line.startsWith('__Host-boss_session='))).toMatch(/; Secure/);
      expect(cookies.find(line => line.startsWith('__Host-boss_csrf='))).toMatch(/; Secure/);
    } finally {
      await secureApp.close();
    }
  });
});
