import { expect, test } from '@playwright/test';

import { ADMIN_ME } from './fixtures/api.mjs';

const ready = { status: 'ready', database: 'ok', redis: 'ok', worker: 'ok' };

test.beforeEach(async ({ page }) => {
  await page.route('**/readyz', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(ready) }));
  await page.route('**/api/me', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(ADMIN_ME) }));
});

test('opens the shell and navigates between pages', async ({ page }) => {
  await page.goto('/');
  await expect(page).toHaveURL(/\/overview$/);
  await expect(page.getByRole('heading', { level: 1, name: '团队总览' })).toBeVisible();
  // 原型顶栏的通知按钮：通知中心尚未接通，保持禁用
  await expect(page.getByRole('button', { name: '通知' })).toBeDisabled();

  const nav = page.getByRole('navigation', { name: '主导航' });
  await expect(nav.getByRole('link')).toHaveCount(14);
  await nav.getByRole('link', { name: '数据看板' }).click();
  await expect(page.getByRole('heading', { level: 1, name: '数据看板' })).toBeVisible();
  await expect(nav.getByRole('link', { name: '数据看板' })).toHaveAttribute('aria-current', 'page');

  // 外壳尺寸与原型一致：228px 侧栏、60px 顶栏、#F5F7FA 画布。
  const shell = await page.evaluate(() => ({
    side: getComputedStyle(document.querySelector('.side')).width,
    top: getComputedStyle(document.querySelector('.top')).height,
    canvas: getComputedStyle(document.body).backgroundColor,
  }));
  expect(shell).toEqual({ side: '228px', top: '60px', canvas: 'rgb(245, 247, 250)' });
});

test('fits a 375px viewport without horizontal scrolling', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto('/overview');
  await expect(page.getByRole('heading', { level: 1, name: '团队总览' })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});
