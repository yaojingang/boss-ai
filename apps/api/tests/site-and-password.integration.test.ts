import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AuthService } from '../../../packages/authn/src/auth-service.js';
import { startTestDatabase, type TestDatabase } from '../../../packages/database/tests/postgres.js';
import { MemberService } from '../../../packages/iam/src/members.js';
import { SiteSettingsService } from '../../../packages/iam/src/site-settings.js';
import { createApplication } from '../src/application.js';

let database: TestDatabase;
let app: INestApplication;
let base: string;
let webDir: string;
let adminId: string;
let staffId: string;
let site: SiteSettingsService;

class Browser {
  cookies = new Map<string, string>();
  lastSetCookie: string[] = [];

  async request(method: string, path: string, body?: unknown, { csrf = true } = {}) {
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (this.cookies.size) headers.Cookie = [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
    const csrfToken = [...this.cookies].find(([k]) => k.endsWith('boss_csrf'))?.[1];
    if (csrf && csrfToken) headers['X-CSRF-Token'] = csrfToken;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const response = await fetch(`${base}${path}`, { method, headers, body: body === undefined ? null : JSON.stringify(body), redirect: 'manual' });
    this.lastSetCookie = response.headers.getSetCookie();
    for (const line of this.lastSetCookie) {
      const [pair] = line.split(';');
      const [name, value] = pair!.split('=');
      if (/Max-Age=0/i.test(line)) this.cookies.delete(name!);
      else this.cookies.set(name!, value!);
    }
    const text = await response.text();
    const contentType = response.headers.get('content-type') ?? '';
    return { status: response.status, headers: response.headers, text, body: text && contentType.includes('json') ? JSON.parse(text) : null };
  }

  login(email: string, password: string) {
    return this.request('POST', '/api/auth/login', { email, password });
  }
}

beforeAll(async () => {
  database = await startTestDatabase();
  webDir = mkdtempSync(join(tmpdir(), 'boss-web-dist-'));
  writeFileSync(join(webDir, 'index.html'), '<!doctype html><html><head><title>BOSS AI</title></head><body><div id="root"></div></body></html>');
  const auth = new AuthService(database.auth);
  const members = new MemberService(database.runtime, auth);
  site = new SiteSettingsService(database.runtime);
  const orgId = (await database.owner.query<{ id: string }>("INSERT INTO boss.orgs (name) VALUES ('Acme 团队') RETURNING id")).rows[0]!.id;
  adminId = (await database.owner.query<{ id: string }>("INSERT INTO boss.members (org_id, kind, name, email) VALUES ($1, 'human', 'Acme 管理员', 'admin@example.com') RETURNING id", [orgId])).rows[0]!.id;
  staffId = (await database.owner.query<{ id: string }>("INSERT INTO boss.members (org_id, kind, name, email) VALUES ($1, 'human', '普通成员', 'staff@example.com') RETURNING id", [orgId])).rows[0]!.id;
  await database.owner.query("INSERT INTO boss.grants (org_id, member_id, role_code, scope_kind) VALUES ($1, $2, 'system_admin', 'org'), ($1, $2, 'boss', 'org')", [orgId, adminId]);
  await auth.setPassword({ orgId, memberId: adminId, email: 'admin@example.com' }, 'admin password 1');
  await auth.setPassword({ orgId, memberId: staffId, email: 'staff@example.com' }, 'staff password 1');
  app = await createApplication({
    probes: { database: async () => 'ok', redis: async () => 'ok', worker: async () => 'ok' },
    auth, members, site, webDistDir: webDir, cookieSecure: false,
  });
  await app.listen(0, '127.0.0.1');
  base = `http://127.0.0.1:${(app.getHttpServer().address() as { port: number }).port}`;
});

afterAll(async () => {
  await app?.close();
  await database?.close();
  if (webDir) rmSync(webDir, { recursive: true, force: true });
});

describe('self password change and admin reset guard', () => {
  it('blocks admin from force-resetting their own password without current password', async () => {
    const admin = new Browser();
    expect((await admin.login('admin@example.com', 'admin password 1')).status).toBe(200);
    const resetSelf = await admin.request('PUT', `/api/members/${adminId}/password`, { password: 'bypass attempt 1' });
    expect(resetSelf.status).toBe(422);
    expect(resetSelf.body).toEqual({ error: 'USE_SELF_PASSWORD_CHANGE' });
  });

  it('lets any signed-in user change their own password, rotates current session and revokes other devices', async () => {
    const primary = new Browser();
    const other = new Browser();
    expect((await primary.login('staff@example.com', 'staff password 1')).status).toBe(200);
    expect((await other.login('staff@example.com', 'staff password 1')).status).toBe(200);

    expect((await primary.request('PUT', '/api/auth/password', { currentPassword: 'staff password 1', newPassword: 'staff password 2' }, { csrf: false })).status).toBe(403);
    expect((await primary.request('PUT', '/api/auth/password', { currentPassword: 'staff password 1', newPassword: 'staff password 1' })).status).toBe(422);
    expect((await primary.request('PUT', '/api/auth/password', { currentPassword: 'wrong password', newPassword: 'staff password 2' })).body).toEqual({ error: 'INVALID_CURRENT_PASSWORD' });

    const beforeSession = primary.cookies.get('boss_session');
    const changed = await primary.request('PUT', '/api/auth/password', { currentPassword: 'staff password 1', newPassword: 'staff password 2' });
    expect(changed.status).toBe(204);
    expect(primary.cookies.get('boss_session')).toBeTruthy();
    expect(primary.cookies.get('boss_session')).not.toBe(beforeSession);
    expect((await primary.request('GET', '/api/me')).status).toBe(200);
    expect((await other.request('GET', '/api/me')).status).toBe(401);

    const audits = await database.owner.query("SELECT action FROM boss.audit_events WHERE actor_member_id = $1 AND action = 'auth.password_changed'", [staffId]);
    expect(audits.rowCount).toBe(1);
  });
});

describe('configurable admin base path', () => {
  it('enforces system_admin permission, validates path, hides root, and serves injected SPA HTML on custom path', async () => {
    const admin = new Browser();
    const staff = new Browser();
    expect((await admin.login('admin@example.com', 'admin password 1')).status).toBe(200);
    expect((await staff.login('staff@example.com', 'staff password 2')).status).toBe(200);

    expect((await staff.request('GET', '/api/site')).status).toBe(403);
    expect((await staff.request('PUT', '/api/site/admin-path', { adminPath: '/console' })).status).toBe(403);
    expect((await admin.request('PUT', '/api/site/admin-path', { adminPath: '/console' }, { csrf: false })).status).toBe(403);
    expect((await admin.request('PUT', '/api/site/admin-path', { adminPath: '/api/hack' })).status).toBe(422);

    expect((await admin.request('GET', '/api/site')).body).toEqual({ adminPath: '/', locked: false });
    const rootBefore = await admin.request('GET', '/overview');
    expect(rootBefore.status).toBe(200);
    expect(rootBefore.text).toContain('<meta name="boss-admin-path" content="/">');

    const updated = await admin.request('PUT', '/api/site/admin-path', { adminPath: '/ops-7f3a/' });
    expect(updated.status).toBe(200);
    expect(updated.body).toEqual({ adminPath: '/ops-7f3a', locked: false });

    const options = await fetch(`${base}/api/auth/login-options`);
    const optionsBody = await options.json() as Record<string, unknown>;
    // Unauthenticated login-options must NOT leak hidden custom adminPath
    expect(optionsBody).toEqual({ liekan: false });
    expect('adminPath' in optionsBody).toBe(false);

    // Reordered meta attributes in index.html must still be replaced cleanly
    writeFileSync(join(webDir, 'index.html'), '<!doctype html><html><head><meta content="/" name="boss-admin-path"><title>BOSS AI</title></head><body><div id="root"></div></body></html>');

    const rootHidden = await fetch(`${base}/`, { headers: { Accept: 'text/html' } });
    expect(rootHidden.status).toBe(404);
    const oldPathHidden = await fetch(`${base}/overview`, { headers: { Accept: 'text/html' } });
    expect(oldPathHidden.status).toBe(404);

    const customEntry = await fetch(`${base}/ops-7f3a/okr/objectives/123`, { headers: { Accept: 'text/html' } });
    expect(customEntry.status).toBe(200);
    const html = await customEntry.text();
    expect(html).toContain('<meta name="boss-admin-path" content="/ops-7f3a">');
    expect(html).not.toContain('content="/"');

    const audits = await database.owner.query("SELECT detail FROM boss.audit_events WHERE action = 'site.admin_path_changed'");
    expect(audits.rowCount).toBe(1);
    expect(audits.rows[0]!.detail).toEqual({ from: '/', to: '/ops-7f3a' });
  });

  it('rejects online updates when admin path is locked by environment', async () => {
    const lockedSite = new SiteSettingsService(database.runtime, { defaultAdminPath: '/fixed-ops', locked: true });
    const adminActor = { orgId: (await database.owner.query<{ id: string }>('SELECT id FROM boss.orgs LIMIT 1')).rows[0]!.id, memberId: adminId, departmentId: null, grants: [{ role: 'system_admin' as const, scope: { kind: 'org' as const } }] };
    expect(await lockedSite.getAdminPath()).toBe('/fixed-ops');
    await expect(lockedSite.update(adminActor, { adminPath: '/other' })).rejects.toMatchObject({ code: 'SITE_PATH_LOCKED' });
  });
});

describe('sliding persistent session cookie renewal', () => {
  it('issues 400-day cookies on login and automatically refreshes Set-Cookie after 24h of activity', async () => {
    const days400Seconds = 400 * 24 * 3600;
    const days400Ms = days400Seconds * 1000;
    let clock = new Date('2026-11-15T00:00:00Z');
    const slidingAuth = new AuthService(
      database.auth,
      { absoluteMs: days400Ms, idleMs: days400Ms, maxFailures: 5, lockMs: 15 * 60_000, sliding: true, renewAfterMs: 24 * 3600_000 },
      () => clock,
    );
    const slidingMembers = new MemberService(database.runtime, slidingAuth);
    const slidingApp = await createApplication({
      probes: { database: async () => 'ok', redis: async () => 'ok', worker: async () => 'ok' },
      auth: slidingAuth, members: slidingMembers, cookieSecure: false, now: () => clock,
    });
    await slidingApp.listen(0, '127.0.0.1');
    const slidingBase = `http://127.0.0.1:${(slidingApp.getHttpServer().address() as { port: number }).port}`;
    try {
      const cookies = new Map<string, string>();
      const call = async (method: string, path: string, body?: unknown) => {
        const headers: Record<string, string> = { Accept: 'application/json' };
        if (cookies.size) headers.Cookie = [...cookies].map(([k, v]) => `${k}=${v}`).join('; ');
        if (body !== undefined) headers['Content-Type'] = 'application/json';
        const res = await fetch(`${slidingBase}${path}`, { method, headers, body: body === undefined ? null : JSON.stringify(body) });
        const setCookie = res.headers.getSetCookie();
        for (const line of setCookie) {
          const [pair] = line.split(';');
          const [name, value] = pair!.split('=');
          if (/Max-Age=0/i.test(line)) cookies.delete(name!);
          else cookies.set(name!, value!);
        }
        return { status: res.status, setCookie };
      };

      const login = await call('POST', '/api/auth/login', { email: 'admin@example.com', password: 'admin password 1' });
      expect(login.status).toBe(200);
      expect(login.setCookie.some(line => line.startsWith('boss_session=') && line.includes(`Max-Age=${days400Seconds}`))).toBe(true);
      expect(login.setCookie.some(line => line.startsWith('boss_csrf=') && line.includes(`Max-Age=${days400Seconds}`))).toBe(true);

      // Within 24h: valid without re-sending Set-Cookie
      clock = new Date(clock.getTime() + 6 * 3600_000);
      const sameDay = await call('GET', '/api/me');
      expect(sameDay.status).toBe(200);
      expect(sameDay.setCookie).toEqual([]);

      // After 30 days: session slides forward and Set-Cookie refreshes both cookies to 400 days
      clock = new Date(clock.getTime() + 30 * 86_400_000);
      const renewed = await call('GET', '/api/me');
      expect(renewed.status).toBe(200);
      expect(renewed.setCookie.some(line => line.startsWith('boss_session=') && line.includes(`Max-Age=${days400Seconds}`))).toBe(true);
      expect(renewed.setCookie.some(line => line.startsWith('boss_csrf=') && line.includes(`Max-Age=${days400Seconds}`))).toBe(true);

      // Next request 5 minutes later does not re-emit Set-Cookie
      clock = new Date(clock.getTime() + 5 * 60_000);
      const steady = await call('GET', '/api/me');
      expect(steady.status).toBe(200);
      expect(steady.setCookie).toEqual([]);
    } finally {
      await slidingApp.close();
    }
  });
});
