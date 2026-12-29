import type { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AdminCliTokenCredentials } from '../../../packages/authn/src/admin-cli-tokens.js';
import { AuthService } from '../../../packages/authn/src/auth-service.js';
import { startTestDatabase, type TestDatabase } from '../../../packages/database/tests/postgres.js';
import { AdminCliService, MemoryDeviceAuthStore } from '../../../packages/iam/src/admin-cli.js';
import { MEMBER_HISTORY_TABLES, MemberService } from '../../../packages/iam/src/members.js';
import { SiteSettingsService } from '../../../packages/iam/src/site-settings.js';
import { createApplication } from '../src/application.js';

let database: TestDatabase;
let app: INestApplication;
let base: string;
let orgId: string;
let adminId: string;
let secondAdminId: string;
let bossOnlyId: string;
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
  const site = new SiteSettingsService(database.runtime);
  const adminCli = new AdminCliService(database.runtime, cliCredentials, new MemoryDeviceAuthStore());
  orgId = (await database.owner.query<{ id: string }>("INSERT INTO boss.orgs (name) VALUES ('Acme 团队') RETURNING id")).rows[0]!.id;
  adminId = (await database.owner.query<{ id: string }>("INSERT INTO boss.members (org_id, kind, name, email) VALUES ($1, 'human', 'Acme 管理员', 'admin@example.com') RETURNING id", [orgId])).rows[0]!.id;
  secondAdminId = (await database.owner.query<{ id: string }>("INSERT INTO boss.members (org_id, kind, name, email) VALUES ($1, 'human', '第二超级管理员', 'admin2@example.com') RETURNING id", [orgId])).rows[0]!.id;
  bossOnlyId = (await database.owner.query<{ id: string }>("INSERT INTO boss.members (org_id, kind, name, email) VALUES ($1, 'human', '普通老板', 'boss@example.com') RETURNING id", [orgId])).rows[0]!.id;
  staffId = (await database.owner.query<{ id: string }>("INSERT INTO boss.members (org_id, kind, name, email) VALUES ($1, 'human', '普通成员', 'staff@example.com') RETURNING id", [orgId])).rows[0]!.id;
  await database.owner.query("INSERT INTO boss.grants (org_id, member_id, role_code, scope_kind) VALUES ($1, $2, 'system_admin', 'org'), ($1, $2, 'boss', 'org'), ($1, $3, 'system_admin', 'org'), ($1, $4, 'boss', 'org')", [orgId, adminId, secondAdminId, bossOnlyId]);
  await auth.setPassword({ orgId, memberId: adminId, email: 'admin@example.com' }, 'admin password 1');
  await auth.setPassword({ orgId, memberId: secondAdminId, email: 'admin2@example.com' }, 'admin2 password 1');
  await auth.setPassword({ orgId, memberId: bossOnlyId, email: 'boss@example.com' }, 'boss password 1');
  await auth.setPassword({ orgId, memberId: staffId, email: 'staff@example.com' }, 'staff password 1');
  app = await createApplication({
    probes: { database: async () => 'ok', redis: async () => 'ok', worker: async () => 'ok' },
    auth, members, site, adminCli, cookieSecure: false,
  });
  await app.listen(0, '127.0.0.1');
  base = `http://127.0.0.1:${(app.getHttpServer().address() as { port: number }).port}`;
});

afterAll(async () => {
  await app?.close();
  await database?.close();
});

describe('Admin CLI auth, scopes, controlled deletes, and audit query', () => {
  it('completes device code authorization, enforces scopes, and supports member/department/site/audit operations', async () => {
    const admin = new Browser();
    const staff = new Browser();
    const cli = new Browser();
    expect((await admin.login('admin@example.com', 'admin password 1')).status).toBe(200);
    expect((await staff.login('staff@example.com', 'staff password 1')).status).toBe(200);

    // 1. Device authorization flow
    const started = await cli.request('POST', '/api/admin-cli/device/start', {
      deviceName: 'MacBook Pro',
      scopes: ['admin:self', 'admin:data:read', 'admin:members:read', 'admin:members:write', 'admin:data:delete', 'admin:site:write'],
    });
    expect(started.status).toBe(201);
    expect(started.body.userCode).toMatch(/^[A-Z0-9]{4}-[A-Z0-9]{4}$/);
    expect((await cli.request('POST', '/api/admin-cli/device/poll', { deviceCode: started.body.deviceCode })).body).toEqual({ status: 'pending' });

    // Non-admin cannot approve admin scopes
    expect((await staff.request('POST', '/api/admin-cli/device/approve', { userCode: started.body.userCode })).status).toBe(403);
    // Admin approves in browser
    expect((await admin.request('POST', '/api/admin-cli/device/approve', { userCode: started.body.userCode })).status).toBe(204);

    // CLI polls and receives permanent token once (default expiresAt: null)
    const polled = await cli.request('POST', '/api/admin-cli/device/poll', { deviceCode: started.body.deviceCode });
    expect(polled.status).toBe(200);
    expect(polled.body.status).toBe('approved');
    expect(polled.body.expiresAt).toBeNull();
    const token: string = polled.body.token;
    expect(token).toMatch(/^boss_adm_[A-Za-z0-9_-]{43}$/);
    // Second poll fails (single-use)
    expect((await cli.request('POST', '/api/admin-cli/device/poll', { deviceCode: started.body.deviceCode })).status).toBe(400);

    // 2. Scope enforcement: read-only CLI token cannot write members (also permanent by default)
    const readOnly = await admin.request('POST', '/api/admin-cli/tokens', { name: '只读巡检', scopes: ['admin:members:read', 'admin:data:read'] });
    expect(readOnly.status).toBe(201);
    expect(readOnly.body.expiresAt).toBeNull();
    const readToken: string = readOnly.body.token;
    expect((await cli.request('GET', '/api/members', undefined, { bearer: readToken })).status).toBe(200);
    expect((await cli.request('POST', '/api/members', { kind: 'human', name: '越权测试' }, { bearer: readToken })).body).toEqual({ error: 'INSUFFICIENT_SCOPE' });

    // 3. Full-scope CLI token manages departments, empty members, site path, and audits
    const dept = await cli.request('POST', '/api/departments', { name: '临时部门' }, { bearer: token });
    expect(dept.status).toBe(201);
    const tempMember = await cli.request('POST', '/api/members', { kind: 'human', name: '待删新成员', email: 'temp@example.com', departmentId: dept.body.id }, { bearer: token });
    expect(tempMember.status).toBe(201);

    // Department with member cannot be deleted
    expect((await cli.request('DELETE', `/api/departments/${dept.body.id}`, undefined, { bearer: token })).body).toEqual({ error: 'DEPARTMENT_IN_USE' });

    // Empty member with zero history can be physically deleted
    expect((await cli.request('DELETE', `/api/members/${tempMember.body.id}`, undefined, { bearer: token })).status).toBe(204);
    // Now empty department can be deleted
    expect((await cli.request('DELETE', `/api/departments/${dept.body.id}`, undefined, { bearer: token })).status).toBe(204);

    // Member who has logged in (has audit history) cannot be physically deleted
    expect((await cli.request('DELETE', `/api/members/${staffId}`, undefined, { bearer: token })).body).toEqual({ error: 'MEMBER_HAS_HISTORY' });
    // Admin cannot delete self
    expect((await cli.request('DELETE', `/api/members/${adminId}`, undefined, { bearer: token })).body).toEqual({ error: 'CANNOT_DISABLE_SELF' });

    // Site admin path update via CLI token
    const siteUpdated = await cli.request('PUT', '/api/site/admin-path', { adminPath: '/cli-ops' }, { bearer: token });
    expect(siteUpdated.status).toBe(200);
    expect(siteUpdated.body).toEqual({ adminPath: '/cli-ops', locked: false });

    // Audit events visible to admin/CLI, forbidden to regular staff
    expect((await staff.request('GET', '/api/audit-events')).status).toBe(403);
    const audits = await cli.request('GET', '/api/audit-events?limit=20', undefined, { bearer: token });
    expect(audits.status).toBe(200);
    expect(audits.body.items.map((e: { action: string }) => e.action)).toContain('member.deleted');
    expect(audits.body.items.map((e: { action: string }) => e.action)).toContain('department.deleted');

    // Revoking token immediately blocks further calls
    const tokensList = await cli.request('GET', '/api/admin-cli/tokens', undefined, { bearer: token });
    expect(tokensList.status).toBe(200);
    const readEntry = tokensList.body.items.find((t: { name: string }) => t.name === '只读巡检');
    expect((await cli.request('DELETE', `/api/admin-cli/tokens/${readEntry.id}`, undefined, { bearer: token })).status).toBe(204);
    expect((await cli.request('GET', '/api/members', undefined, { bearer: readToken })).status).toBe(401);

    // 4. Security regression: CLI Bearer token cannot call POST /api/admin-cli/tokens (prevents scope escalation)
    expect((await cli.request('POST', '/api/admin-cli/tokens', { name: 'esc', scopes: ['admin:deploy'] }, { bearer: token })).body).toEqual({ error: 'INSUFFICIENT_SCOPE' });
    // Explicit null expiresAt issues permanent token; past expiresAt is rejected
    const explicitPermanent = await admin.request('POST', '/api/admin-cli/tokens', { name: 'forever', scopes: ['admin:self'], expiresAt: null });
    expect(explicitPermanent.status).toBe(201);
    expect(explicitPermanent.body.expiresAt).toBeNull();
    expect((await admin.request('POST', '/api/admin-cli/tokens', { name: 'expired', scopes: ['admin:self'], expiresAt: '2020-01-01T00:00:00Z' })).status).toBe(422);

    // 5. Super-admin exclusivity: non-super-admins (employee & boss) are completely blocked from boss-admin CLI tokens & device auth
    const bossBrowser = new Browser();
    const admin2Browser = new Browser();
    expect((await bossBrowser.login('boss@example.com', 'boss password 1')).status).toBe(200);
    expect((await admin2Browser.login('admin2@example.com', 'admin2 password 1')).status).toBe(200);
    const selfDevice = await cli.request('POST', '/api/admin-cli/device/start', { deviceName: 'Staff Laptop', scopes: ['admin:self'] });
    expect(selfDevice.status).toBe(201);
    expect((await staff.request('GET', `/api/admin-cli/device/${selfDevice.body.userCode}`)).status).toBe(403);
    expect((await staff.request('POST', '/api/admin-cli/device/approve', { userCode: selfDevice.body.userCode })).status).toBe(403);
    expect((await bossBrowser.request('GET', `/api/admin-cli/device/${selfDevice.body.userCode}`)).status).toBe(403);
    expect((await bossBrowser.request('POST', '/api/admin-cli/device/approve', { userCode: selfDevice.body.userCode })).status).toBe(403);
    expect((await staff.request('POST', '/api/admin-cli/tokens', { name: 'Staff CLI', scopes: ['admin:self'] })).status).toBe(403);
    expect((await bossBrowser.request('POST', '/api/admin-cli/tokens', { name: 'Boss CLI', scopes: ['admin:self', 'admin:data:read'] })).status).toBe(403);

    // Security regression: admin:self-only token cannot list or revoke another super-admin's CLI tokens
    const admin2Self = await admin2Browser.request('POST', '/api/admin-cli/tokens', { name: 'Admin2 CLI', scopes: ['admin:self'] });
    expect(admin2Self.status).toBe(201);
    const adminSelfOnly = await admin.request('POST', '/api/admin-cli/tokens', { name: 'Admin Self', scopes: ['admin:self'] });
    expect(adminSelfOnly.status).toBe(201);
    const selfList = await cli.request('GET', '/api/admin-cli/tokens', undefined, { bearer: adminSelfOnly.body.token });
    expect(selfList.status).toBe(200);
    expect(selfList.body.items.every((t: { memberId: string }) => t.memberId === adminId)).toBe(true);
    expect((await cli.request('DELETE', `/api/admin-cli/tokens/${admin2Self.body.id}`, undefined, { bearer: adminSelfOnly.body.token })).status).toBe(404);

    // 6. Security regression: resetting password or revoking system_admin immediately invalidates CLI tokens
    expect((await cli.request('GET', '/api/me', undefined, { bearer: admin2Self.body.token })).status).toBe(200);
    expect((await admin.request('PUT', `/api/members/${secondAdminId}/password`, { password: 'admin2 password 2' })).status).toBe(204);
    expect((await cli.request('GET', '/api/me', undefined, { bearer: admin2Self.body.token })).status).toBe(401);

    const admin2Login2 = new Browser();
    expect((await admin2Login2.login('admin2@example.com', 'admin2 password 2')).status).toBe(200);
    const admin2Token2 = await admin2Login2.request('POST', '/api/admin-cli/tokens', { name: 'Admin2 Deploy', scopes: ['admin:deploy', 'admin:self'] });
    expect(admin2Token2.status).toBe(201);
    await database.owner.query("UPDATE boss.grants SET revoked_at = now() WHERE member_id = $1 AND role_code = 'system_admin'", [secondAdminId]);
    expect((await cli.request('GET', '/api/me', undefined, { bearer: admin2Token2.body.token })).status).toBe(401);
    await database.owner.query("UPDATE boss.grants SET revoked_at = NULL WHERE member_id = $1 AND role_code = 'system_admin'", [secondAdminId]);

    // 7. Data integrity regression: failed deleteMember MUST NOT wipe boss_auth.accounts
    const bound = await cli.request('POST', '/api/members', { kind: 'human', name: '已绑飞书成员', email: 'bound@example.com', password: 'bound password 1' }, { bearer: token });
    expect(bound.status).toBe(201);
    await database.owner.query(
      "INSERT INTO boss.member_channels (org_id, member_id, channel, app_id, external_user_id, email, verified_at) VALUES ($1, $2, 'feishu_dm', 'app-1', 'ou_bound', 'bound@example.com', now())",
      [orgId, bound.body.id],
    );
    expect((await cli.request('DELETE', `/api/members/${bound.body.id}`, undefined, { bearer: token })).body).toEqual({ error: 'MEMBER_HAS_HISTORY' });
    // Account row must still exist and allow login!
    const boundBrowser = new Browser();
    expect((await boundBrowser.login('bound@example.com', 'bound password 1')).status).toBe(200);

    // 8. Schema invariant: MEMBER_HISTORY_TABLES covers EVERY boss.* table with a FK referencing boss.members
    const fkTables = (await database.owner.query<{ table_name: string }>(
      `SELECT DISTINCT tc.relname AS table_name
         FROM pg_constraint c
         JOIN pg_class tc ON tc.oid = c.conrelid
         JOIN pg_namespace tn ON tn.oid = tc.relnamespace
         JOIN pg_class rc ON rc.oid = c.confrelid
         JOIN pg_namespace rn ON rn.oid = rc.relnamespace
        WHERE c.contype = 'f' AND rn.nspname = 'boss' AND rc.relname = 'members' AND tn.nspname = 'boss'`,
    )).rows.map(r => r.table_name);
    for (const table of fkTables) {
      expect(MEMBER_HISTORY_TABLES).toContain(table);
    }
  });
});
