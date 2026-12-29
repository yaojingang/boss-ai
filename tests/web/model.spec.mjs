import { expect, test } from '@playwright/test';
import { installFakeApi } from './fixtures/api.mjs';

const initial = { version: 'v1', weights: { business: 30, completion: 25, reuse: 20, strategy: 15, efficiency: 10 }, gradeBands: { A: 80, B: 60, C: 40 }, focusProjects: [], status: 'active', createdAt: null, createdBy: null };
const json = (route, status, body) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

test('configures and reloads the value model in the prototype panels', async ({ page }) => {
  await installFakeApi(page, { signedIn: true });
  await page.context().addCookies([{ name: 'boss_csrf', value: 'csrf-test-token', url: 'http://127.0.0.1:5199' }]);
  let active = initial;
  const versions = [initial];
  await page.route('**/api/value-models', async route => {
    if (route.request().method() === 'GET') return json(route, 200, { active, versions, canManage: true });
    if (route.request().headers()['x-csrf-token'] !== 'csrf-test-token') return json(route, 403, { error: 'CSRF_INVALID' });
    const body = route.request().postDataJSON();
    expect(body.baseVersion).toBe('v1');
    expect(body.focusProjects).toEqual(['Acme']);
    active = { ...initial, ...body, version: 'v2' }; versions.unshift(active);
    return json(route, 201, active);
  });
  await page.goto('/model');
  await expect(page).toHaveURL(/\/workbenches\?tab=model$/);
  await expect(page.getByRole('heading', { level: 1, name: 'AI工作台' })).toBeVisible();
  await expect(page.getByRole('tab', { name: '价值模型' })).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByRole('heading', { level: 3 })).toHaveText(['评估维度', '等级（满分 10 分）', '重点项目']);
  expect(await page.locator('.grid-73').evaluate(element => getComputedStyle(element).gap)).toBe('16px');
  expect(await page.locator('.panel-head .bd').evaluate(element => getComputedStyle(element).color)).toBe('rgb(15, 98, 254)');
  await page.getByRole('button', { name: '编辑模型' }).click();
  await page.getByLabel('商业关联权重').fill('20');
  await expect(page.getByRole('button', { name: '保存并生效' })).toBeDisabled();
  await page.getByLabel('战略契合权重').fill('25');
  await page.getByLabel('重点项目，一行一个').fill('Acme');
  await page.getByRole('button', { name: '保存并生效' }).click();
  await expect(page.locator('.panel-head .bd')).toHaveText('v2 · 生效中');
  await page.reload();
  await expect(page.locator('.chips')).toHaveText('Acme');
});
