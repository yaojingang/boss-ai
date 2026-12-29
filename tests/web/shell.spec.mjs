import { expect, test } from '@playwright/test';

import { ADMIN_ME } from './fixtures/api.mjs';

const ready = { status: 'ready', database: 'ok', redis: 'ok', worker: 'ok' };

test.beforeEach(async ({ page }) => {
  await page.route('**/readyz', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(ready) }));
  await page.route('**/api/me', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(ADMIN_ME) }));
});

test('opens the shell and navigates between pages', async ({ page }) => {
  await page.goto('/');
  await expect(page).toHaveURL(/\/dashboard$/);
  await expect(page.getByRole('heading', { level: 1, name: '数据看板' })).toBeVisible();
  // 原型顶栏的通知按钮：通知中心尚未接通，保持禁用
  await expect(page.getByRole('button', { name: '通知' })).toBeDisabled();

  const nav = page.getByRole('navigation', { name: '主导航' });
  await expect(nav.getByRole('link')).toHaveCount(13);
  await expect(nav.getByRole('link').first()).toHaveText('数据看板');
  await expect(nav.getByRole('link', { name: '数据看板' })).toHaveAttribute('aria-current', 'page');
  await expect(nav.getByRole('link', { name: '团队总览' })).toHaveCount(0);
  await expect(nav.getByRole('link', { name: '价值模型' })).toHaveCount(0);
  await expect(nav.getByRole('link', { name: 'OKR管理', exact: true })).toBeVisible();
  await expect(nav.getByRole('link', { name: 'AI工作台', exact: true })).toBeVisible();
  await page.getByRole('tab', { name: '团队总览' }).click();
  await expect(page).toHaveURL(/\/dashboard\?tab=overview$/);
  await expect(page.getByRole('tab', { name: '团队总览' })).toHaveAttribute('aria-selected', 'true');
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
  await expect(page).toHaveURL(/\/dashboard\?tab=overview$/);
  await expect(page.getByRole('heading', { level: 1, name: '数据看板' })).toBeVisible();
  await expect(page.getByRole('tab', { name: '团队总览' })).toHaveAttribute('aria-selected', 'true');
  await page.getByRole('button', { name: '移动端账号与权限' }).click();
  await expect(page.getByRole('region', { name: '我的账号与权限' })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test('shows a personal workspace with department and role for an employee and blocks admin pages', async ({ page }) => {
  const employee = {
    member: { id: '3d6b460b-0000-4000-8000-000000000002', name: '研发员工', email: 'staff@example.com', kind: 'human' },
    department: { id: 'd-rd', name: '研发部' },
    managedDepartments: [],
    org: ADMIN_ME.org,
    roles: ['employee'],
    permissions: ['boss.self.edit_digest', 'boss.self.view'],
  };
  await page.route('**/api/me', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(employee) }));
  await page.route('**/api/digests', route => route.fulfill({
    status: 200, contentType: 'application/json', body: JSON.stringify({
      member: { id: employee.member.id, name: employee.member.name, department: '研发部' },
      date: '2026-11-13', dates: ['2026-11-13'], digestDates: [], asOf: null,
      push: { memberDigest: { enabled: false, time: '23:30' }, delivery: 'not_connected' },
      digest: null, tasks: [], hiddenPrivate: 0,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, cost: 0, codex: 0, claudeCode: 0, sessions: 0, humanSessions: 0, subAgentSessions: 0, projects: [], hours: Array(24).fill(0) },
      canEdit: true, canReview: false,
    }),
  }));

  await page.goto('/');
  await expect(page).toHaveURL(/\/dashboard$/);
  await expect(page.getByRole('heading', { level: 1, name: '数据看板' })).toBeVisible();
  const nav = page.getByRole('navigation', { name: '主导航' });
  await expect(nav.getByRole('link')).toHaveCount(9);
  await expect(nav.getByRole('link', { name: '成员权限' })).toHaveCount(0);
  await expect(page.locator('.side-foot')).toContainText('研发部 · 员工');

  await page.getByRole('button', { name: '我的账号与权限' }).click();
  const profile = page.getByRole('region', { name: '我的账号与权限' });
  await expect(profile).toContainText('研发部');
  await expect(profile).toContainText('员工');
  await expect(profile).toContainText('仅本人');

  await page.goto('/members');
  await expect(page.getByText('无权访问')).toBeVisible();
  await page.getByRole('link', { name: '返回我的工作台' }).click();
  await expect(page).toHaveURL(/\/dashboard$/);
});
