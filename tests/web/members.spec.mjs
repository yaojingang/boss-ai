import { expect, test } from '@playwright/test';
import { installFakeApi } from './fixtures/api.mjs';

test('signs in, adds a member with a login and grants a department lead role', async ({ page }) => {
  await installFakeApi(page);
  await page.goto('/members');

  await expect(page.getByRole('heading', { name: '登录 BOSS AI' })).toBeVisible();
  await page.getByLabel('账号').fill('owner@example.com');
  await page.getByLabel('密码').fill('wrong password');
  await page.getByRole('button', { name: '登录' }).click();
  await expect(page.getByRole('alert')).toHaveText('账号或密码不正确，或账号已锁定');
  await page.getByLabel('密码').fill('admin password 1');
  await page.getByRole('button', { name: '登录' }).click();

  await expect(page.getByRole('heading', { level: 1, name: '成员与权限' })).toBeVisible();
  await expect(page.locator('.side-foot')).toContainText('Acme 团队 · 老板');

  await page.getByRole('button', { name: '添加成员' }).click();
  await page.getByLabel('姓名').fill('研发员工');
  await page.getByLabel('邮箱').fill('staff@example.com');
  await page.getByLabel('部门', { exact: true }).selectOption({ label: '研发部' });
  await page.getByLabel('初始密码').fill('staff password 1');
  await page.getByRole('button', { name: '保存' }).click();

  const row = page.getByRole('row', { name: /研发员工/ });
  await expect(row).toContainText('研发部');
  await expect(row).toContainText('已开通');

  await row.getByRole('button', { name: '编辑' }).click();
  await page.getByLabel('角色').selectOption('department_lead');
  await page.getByLabel('负责部门').selectOption({ label: '研发部' });
  await page.getByRole('button', { name: '授予' }).click();
  await expect(page.locator('.grant-row')).toHaveText(/部门负责人 · 研发部/);

  // 单选下拉沿用猎看 GEO 的自定义箭头：距右 12px，文字右侧留白不少于 36px。
  const select = await page.getByLabel('角色').evaluate(element => {
    const style = getComputedStyle(element);
    return { appearance: style.appearance, paddingRight: style.paddingRight, position: style.backgroundPosition };
  });
  expect(select).toEqual({ appearance: 'none', paddingRight: '36px', position: 'calc(100% - 12px) 50%' });

  await expect(page.getByRole('cell', { name: '部门负责人' })).toBeVisible();
  await expect(page.getByRole('row', { name: /^部门负责人/ })).toContainText('本部门 · 记审计');
});

test('signs out from the sidebar', async ({ page }) => {
  await installFakeApi(page, { signedIn: true });
  await page.context().addCookies([{ name: 'boss_csrf', value: 'csrf-test-token', url: 'http://127.0.0.1:5199' }]);
  await page.goto('/overview');
  const user = page.locator('.side-foot').getByRole('button', { name: /Acme 管理员/ });
  await user.click();
  await expect(user).toHaveAttribute('aria-expanded', 'true');
  await page.getByRole('menuitem', { name: '退出登录' }).click();
  await expect(page.getByRole('heading', { name: '登录 BOSS AI' })).toBeVisible();
});

test('keeps the members page within a 375px viewport', async ({ page }) => {
  await installFakeApi(page, { signedIn: true });
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto('/members');
  await expect(page.getByRole('button', { name: '添加成员' })).toBeVisible();
  await expect(page.getByRole('button', { name: '退出' })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});
