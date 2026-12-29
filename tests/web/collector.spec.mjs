import { expect, test } from '@playwright/test';
import { ADMIN_ME } from './fixtures/api.mjs';

test('generates pairing code, exposes Skill zip download, and fits 375px mobile viewport on /collectors', async ({ page }) => {
  await page.context().addCookies([{ name: 'boss_csrf', value: 'collector-csrf', url: 'http://127.0.0.1:5199' }]);
  await page.route('**/downloads/manifest.json', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ version: '0.1.0', file: 'boss-ai-collector-0.1.0.tgz', sha256: 'a'.repeat(64), size: 1024 }),
  }));
  await page.route('**/api/**', async route => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    const method = req.method();
    const reply = (status, body) => route.fulfill({ status, contentType: 'application/json', body: body === undefined ? '' : JSON.stringify(body) });
    if (method !== 'GET' && req.headers()['x-csrf-token'] !== 'collector-csrf') return reply(403, { error: 'CSRF_INVALID' });
    if (path === '/api/me') return reply(200, ADMIN_ME);
    if (path === '/api/collector' && method === 'GET') {
      return reply(200, {
        member: { id: ADMIN_ME.member.id, name: ADMIN_ME.member.name },
        privacy: { uploadPrompts: true },
        canManagePrivacy: true,
        devices: [],
        tools: [
          { tool: 'codex', sessionsToday: 5, tokensToday: 120000, lastActivityAt: '2026-12-12T08:00:00Z' },
          { tool: 'claude_code', sessionsToday: 0, tokensToday: 0, lastActivityAt: null },
        ],
      });
    }
    if (path === '/api/devices/pairing-codes' && method === 'POST') {
      return reply(201, { code: 'ABCD-1234', expiresAt: '2026-12-12T08:10:00Z' });
    }
    return reply(404, { error: 'NOT_FOUND' });
  });

  await page.goto('/collectors');
  await expect(page.getByRole('link', { name: '下载采集 Skill（.zip）' })).toHaveAttribute('href', '/api/skills/packages/boss-collector.zip');
  await expect(page.getByRole('link', { name: '下载安装包' })).toHaveAttribute('href', /\/downloads\/boss-ai-collector-0\.1\.0\.tgz$/);
  await page.getByRole('button', { name: '生成配对码' }).click();
  await expect(page.getByText('ABCD-1234', { exact: true })).toBeVisible();

  await page.setViewportSize({ width: 375, height: 812 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});
