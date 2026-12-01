import type { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AuthService } from '../../../packages/authn/src/auth-service.js';
import { DEFAULT_VALUE_MODEL } from '../../../packages/contracts/src/value-models.js';
import { withOrgTransaction } from '../../../packages/database/src/transactions.js';
import { startTestDatabase, type TestDatabase } from '../../../packages/database/tests/postgres.js';
import { MemberService } from '../../../packages/iam/src/members.js';
import { ValueModelService } from '../../../packages/work/src/value-models.js';
import { createApplication } from '../src/application.js';
import { Browser } from './browser.js';
import { chromium, expect as browserExpect } from '@playwright/test';
import { createServer } from 'vite';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';

let database: TestDatabase;
let app: INestApplication;
let base: string;
let orgId: string;
let otherOrg: string;
let adminId: string;
const admin = new Browser(() => base);
const staff = new Browser(() => base);
const input = (baseVersion = 'v1') => ({ baseVersion, weights: { ...DEFAULT_VALUE_MODEL.weights, strategy: 25, business: 20 }, gradeBands: { A: 95, B: 75, C: 50 }, focusProjects: ['Acme'] });

beforeAll(async () => {
  database = await startTestDatabase();
  const auth = new AuthService(database.auth);
  const members = new MemberService(database.runtime, auth);
  orgId = (await database.owner.query<{ id: string }>("INSERT INTO boss.orgs (name) VALUES ('Acme') RETURNING id")).rows[0]!.id;
  otherOrg = (await database.owner.query<{ id: string }>("INSERT INTO boss.orgs (name) VALUES ('Other Acme') RETURNING id")).rows[0]!.id;
  for (const name of ['admin', 'staff']) {
    const email = `${name}@example.com`;
    const memberId = (await database.owner.query<{ id: string }>("INSERT INTO boss.members (org_id, kind, name, email) VALUES ($1, 'human', $2, $3) RETURNING id", [orgId, name, email])).rows[0]!.id;
    if (name === 'admin') {
      adminId = memberId;
      await database.owner.query("INSERT INTO boss.grants (org_id, member_id, role_code, scope_kind) VALUES ($1, $2, 'system_admin', 'org')", [orgId, memberId]);
    }
    await auth.setPassword({ orgId, memberId, email }, 'example password 1');
  }
  app = await createApplication({ probes: { database: async () => 'ok', redis: async () => 'ok', worker: async () => 'ok' }, auth, members, cookieSecure: false, valueModels: new ValueModelService(database.runtime) });
  await app.listen(0, '127.0.0.1');
  base = `http://127.0.0.1:${(app.getHttpServer().address() as { port: number }).port}`;
  expect((await admin.login('admin@example.com', 'example password 1')).status).toBe(200);
  expect((await staff.login('staff@example.com', 'example password 1')).status).toBe(200);
});
afterAll(async () => { await app?.close(); await database?.close(); });

const active = async () => (await admin.request('GET', '/api/value-models')).body.active;

describe('value model HTTP and database contract', () => {
  it('requires login, mutation permission and CSRF', async () => {
    const anonymous = new Browser(() => base);
    for (const [method, path, body] of [['GET', '/api/value-models', undefined], ['POST', '/api/value-models', input()], ['POST', '/api/value-models/v1/activate', { baseVersion: 'v1' }]] as const) {
      expect((await anonymous.request(method, path, body)).status).toBe(401);
      if (method !== 'GET') {
        expect((await staff.request(method, path, body)).status).toBe(403);
        expect((await admin.request(method, path, body, { csrf: false })).status).toBe(403);
      }
    }
    expect((await staff.request('GET', '/api/value-models')).body.canManage).toBe(false);
  });

  it('reads unchanged defaults for a new organization and validates every configurable field', async () => {
    const response = await admin.request('GET', '/api/value-models');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.body).toMatchObject({ active: DEFAULT_VALUE_MODEL, canManage: true });
    expect(response.body.versions).toHaveLength(1);
    for (const change of [{ weights: { ...input().weights, business: 21 } }, { gradeBands: { A: 75, B: 75, C: 50 } }, { focusProjects: ['Acme', ' Acme '] }, { orgId: otherOrg }, { baseVersion: 'v0' }]) {
      const result = await admin.request('POST', '/api/value-models', { ...input(), ...change });
      expect(result.status).toBe(422); expect(result.body.details).toEqual(expect.any(Array));
    }
    expect((await active()).version).toBe('v1');
  });

  it('serializes concurrent saves, retains immutable defaults and writes an audit event', async () => {
    const results = await Promise.all([admin.request('POST', '/api/value-models', input()), admin.request('POST', '/api/value-models', input())]);
    expect(results.map(result => result.status).sort()).toEqual([201, 409]);
    const view = (await admin.request('GET', '/api/value-models')).body;
    expect(view.active).toMatchObject({ version: 'v2', weights: input().weights, gradeBands: input().gradeBands, focusProjects: ['Acme'], createdBy: adminId });
    expect(view.versions.find((model: { version: string }) => model.version === 'v1')).toMatchObject(DEFAULT_VALUE_MODEL);
    expect((await database.owner.query("SELECT action, detail FROM boss.audit_events WHERE action = 'value_model.created'")).rows).toEqual([expect.objectContaining({ detail: { version: 'v2', previousVersion: 'v1' } })]);
  });

  it('rejects stale activation, hidden versions and malformed routes; can reactivate a retained version', async () => {
    expect((await admin.request('POST', '/api/value-models/v1/activate', { baseVersion: 'v1' })).status).toBe(409);
    for (const version of ['v999', 'bad', 'v01']) {
      expect((await admin.request('POST', `/api/value-models/${version}/activate`, { baseVersion: 'v2' })).status).toBe(404);
    }
    expect((await admin.request('POST', '/api/value-models/v1/activate', { baseVersion: 'v2', extra: true })).status).toBe(422);
    expect((await admin.request('POST', '/api/value-models/v1/activate', { baseVersion: 'v2' })).status).toBe(200);
    expect((await active()).version).toBe('v1');
    expect((await admin.request('POST', '/api/value-models/v1/activate', { baseVersion: 'v1' })).status).toBe(200);
    const created = await admin.request('POST', '/api/value-models', input('v1'));
    expect(created.body.version).toBe('v3');
    expect((await admin.request('POST', '/api/value-models/v2/activate', { baseVersion: 'v3' })).status).toBe(200);
  });

  it('forces RLS and limits runtime writes to version creation and activation', async () => {
    expect((await database.runtime.query('SELECT * FROM boss.value_models')).rows).toEqual([]);
    await withOrgTransaction(database.runtime, { orgId: otherOrg }, async ({ client }) => {
      expect((await client.query('SELECT * FROM boss.value_models')).rows).toEqual([]);
    });
    const flags = (await database.owner.query("SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid = 'boss.value_models'::regclass")).rows[0];
    expect(flags).toEqual({ relrowsecurity: true, relforcerowsecurity: true });
    await expect(withOrgTransaction(database.runtime, { orgId }, ({ client }) => client.query("UPDATE boss.value_models SET weights = '{}'"))).rejects.toThrow(/permission denied/);
    await expect(withOrgTransaction(database.runtime, { orgId }, ({ client }) => client.query('DELETE FROM boss.value_models'))).rejects.toThrow(/permission denied/);
    await expect(withOrgTransaction(database.runtime, { orgId }, ({ client }) => client.query("UPDATE boss.value_models SET status = 'active'"))).rejects.toThrow(/duplicate key/);
    await expect(withOrgTransaction(database.runtime, { orgId }, ({ client }) => client.query("INSERT INTO boss.value_models (org_id, version, weights, grade_bands, focus_projects) VALUES ($1, 1, $2, $3, '[]')", [otherOrg, JSON.stringify(DEFAULT_VALUE_MODEL.weights), JSON.stringify(DEFAULT_VALUE_MODEL.gradeBands)]))).rejects.toThrow(/row-level security/);
  });

  it('edits, saves, reloads and reactivates a version through Edge and the real API', async () => {
    const web = await createServer({ configFile: resolve('apps/web/vite.config.ts'), server: { port: 0, proxy: { '^/(api|v1|readyz|healthz)(/|$)': { target: base } } } });
    let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
    try {
      await web.listen();
      const url = 'http://127.0.0.1:' + (web.httpServer!.address() as { port: number }).port;
      browser = await chromium.launch({ channel: 'msedge' });
      const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
      await page.goto(url + '/model');
      await page.getByLabel('账号').fill('admin@example.com');
      await page.getByLabel('密码').fill('example password 1');
      await page.getByRole('button', { name: '登录' }).click();
      await browserExpect(page.getByRole('heading', { name: '评估维度' })).toBeVisible();
      mkdirSync('.local/w6', { recursive: true });
      await page.screenshot({ path: '.local/w6/model-desktop.png', fullPage: true });
      await page.getByRole('button', { name: '编辑模型' }).click();
      await page.getByLabel('重点项目，一行一个').fill('Beta');
      await page.getByRole('button', { name: '保存并生效' }).click();
      await browserExpect(page.locator('.chips')).toHaveText('Beta');
      expect((await active()).focusProjects).toEqual(['Beta']);
      await page.reload();
      await browserExpect(page.locator('.chips')).toHaveText('Beta');
      await page.getByLabel('模型版本').selectOption('v1');
      await page.getByRole('button', { name: '启用此版本' }).click();
      await browserExpect(page.locator('.panel-head .bd')).toHaveText('v1 · 生效中');
      expect((await active()).version).toBe('v1');
      const mobile = await browser.newPage({ viewport: { width: 375, height: 900 } });
      await mobile.context().addCookies(await page.context().cookies());
      await mobile.goto(url + '/model');
      await browserExpect(mobile.getByRole('heading', { name: '评估维度' })).toBeVisible();
      await mobile.getByRole('button', { name: '编辑模型' }).click();
      await browserExpect(mobile.getByLabel('商业关联权重')).toBeVisible();
      expect(await mobile.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await mobile.screenshot({ path: '.local/w6/model-mobile.png', fullPage: true });
    } finally { await browser?.close(); await web.close(); }
  }, 60_000);
});
