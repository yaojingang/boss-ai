import { test, expect } from '@playwright/test';
import { ADMIN_ME } from './fixtures/api.mjs';

async function install(page) {
  let source = null;
  let key = null;
  await page.context().addCookies([{ name: 'boss_csrf', value: 'systems-csrf', url: 'http://127.0.0.1:5199' }]);
  await page.route('**/api/**', async route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const method = request.method();
    const respond = (status, body) => route.fulfill({ status, contentType: 'application/json', body: body === undefined ? '' : JSON.stringify(body) });
    if (method !== 'GET' && request.headers()['x-csrf-token'] !== 'systems-csrf') return respond(403, { error: 'CSRF_INVALID' });
    if (path === '/api/me') return respond(200, ADMIN_ME);
    if (path === '/api/members') return respond(200, { items: [{ id: ADMIN_ME.member.id, name: 'Acme staff', email: 'staff@example.com', status: 'active' }], nextCursor: null });
    if (path === '/api/sources' && method === 'GET') return respond(200, { items: source ? [source] : [], nextCursor: null });
    if (path === '/api/sources' && method === 'POST') {
      const body = request.postDataJSON();
      expect(body).toEqual({ name: 'Acme reports', kind: 'system' });
      source = { id: 's1', ...body, status: 'active', events: 0, lastSeenAt: null };
      return respond(201, source);
    }
    if (path === '/api/sources/s1/keys' && method === 'GET') return respond(200, { items: key ? [key] : [], nextCursor: null });
    if (path === '/api/sources/s1/keys' && method === 'POST') {
      expect(request.postDataJSON()).toEqual({ scopes: ['events:write'], allowedMemberIds: [ADMIN_ME.member.id] });
      key = { id: 'k1', prefix: 'boss_example', scopes: ['events:write'], allowedMemberIds: [ADMIN_ME.member.id], expiresAt: null, revokedAt: null, createdAt: '2026-11-13T00:00:00Z' };
      return respond(201, { ...key, token: 'boss_one_time_secret' });
    }
    if (path === '/api/keys/k1' && method === 'DELETE') { key.revokedAt = new Date().toISOString(); return respond(204); }
    return respond(404, { error: 'NOT_FOUND' });
  });
}

test('creates an integration, issues a key once, and revokes it', async ({ page }) => {
  await install(page);
  await page.goto('/systems');
  await expect(page.getByRole('heading', { level: 1, name: '系统接入' })).toBeVisible();
  await page.getByRole('button', { name: '新建接入', exact: true }).click();
  await page.getByLabel('系统名称').fill('Acme reports');
  await page.getByRole('button', { name: '保存接入' }).click();
  await page.getByRole('button', { name: '配置 Acme reports' }).click();
  await page.getByLabel('Acme staff · staff@example.com').check();
  await page.getByRole('button', { name: '生成密钥' }).click();
  await expect(page.getByLabel('密钥仅显示一次，请立即保存')).toHaveValue('boss_one_time_secret');
  await page.getByRole('button', { name: '已保存密钥' }).click();
  await expect(page.getByLabel('密钥仅显示一次，请立即保存')).toHaveCount(0);
  await page.getByRole('button', { name: '吊销 boss_example' }).click();
  await page.getByRole('button', { name: '确认吊销' }).click();
  await expect(page.getByRole('cell', { name: '已吊销' })).toBeVisible();
  const card = page.getByRole('heading', { name: 'Acme reports' }).locator('..');
  expect(await card.locator('.app-icon').evaluate(element => getComputedStyle(element).width)).toBe('36px');
  await page.screenshot({ path: '.local/systems/desktop.png', fullPage: true });
});

test('keeps the system cards and key form within 375px', async ({ page }) => {
  await install(page);
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto('/systems');
  await page.getByRole('button', { name: '新建接入', exact: true }).click();
  await page.getByLabel('系统名称').fill('Acme reports');
  await page.getByRole('button', { name: '保存接入' }).click();
  await page.getByRole('button', { name: '配置 Acme reports' }).click();
  await expect(page.getByLabel('Acme staff · staff@example.com')).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: '.local/systems/mobile.png', fullPage: true });
});
