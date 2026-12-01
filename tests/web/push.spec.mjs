import { expect, test } from '@playwright/test';
import { installFakeApi } from './fixtures/api.mjs';

const json = (route, status, body) => route.fulfill({ status, contentType: 'application/json', body: body === undefined ? '' : JSON.stringify(body) });

async function install(page, { app = false, email = false, callbacks = false, quota } = {}) {
  await installFakeApi(page, { signedIn: true });
  await page.context().addCookies([{ name: 'boss_csrf', value: 'csrf-test-token', url: 'http://127.0.0.1:5199' }]);
  const state = { enabled: true, outbox: [], synced: false, weekly: false, weeklyTime: '09:30' };
  const view = () => ({
    ...(quota ? {llm:quota} : {}),
    timezone: 'Asia/Shanghai',
    channels: { feishuBot: true, feishuApp: app, cardCallbacks: callbacks, email },
    ...(app ? { memberBindings: { total: 2, bound: state.synced ? 2 : 1, members: [{ id: 'staff', name: 'Acme staff', state: state.synced ? 'bound' : 'not_found' }] } } : {}),
    rules: [
      { kind: 'member_digest', recipients: 'self', cadence: 'daily', time: '23:30', weekday: null, channel: 'feishu_dm', enabled: true, state: app ? 'on' : 'not_connected' },
      { kind: 'team_digest', recipients: 'leads', cadence: 'next_day', time: '09:00', weekday: null, channel: 'feishu_group', enabled: state.enabled, state: state.enabled ? 'on' : 'off' },
      { kind: 'weekly_review', recipients: 'boss', cadence: 'weekly', time: state.weeklyTime, weekday: 1, channel: 'email', enabled: state.weekly, state: email ? state.weekly ? 'on' : 'off' : 'not_connected' },
      { kind: 'budget_alert', recipients: 'member_and_leads', cadence: 'realtime', time: null, weekday: null, channel: 'feishu_group', enabled: true, state: 'needs_limit' },
    ],
    budget: { limit: null },
    outbox: state.outbox,
    preview: {
      date: '2026-11-09', totals: { tokens: 2.332e9, cost: 455_400, tasks: 43, average: 62 },
      members: [{ name: 'Acme 管理员', tokens: 2.332e9, cost: 455_400, tasks: 43, average: 62 }],
      grades: { A: 0, B: 20, C: 20, D: 3, pending: 0 }, attention: [{ kind: 'cache', share: 0.97 }],
    },
  });
  await page.route('**/api/push**', async route => {
    const request = route.request();
    if (request.method() !== 'GET' && request.headers()['x-csrf-token'] !== 'csrf-test-token') return json(route, 403, { error: 'CSRF_INVALID' });
    const path = new URL(request.url()).pathname;
    if (path === '/api/push/feishu/sync') {
      state.synced = true;
      return json(route, 200, { total: 2, bound: 2, members: [] });
    }
    if (path === '/api/push/rules/team_digest') {
      state.enabled = request.postDataJSON().enabled ?? state.enabled;
      return json(route, 204);
    }
    if (path === '/api/push/rules/weekly_review') {
      const update = request.postDataJSON();
      state.weekly = update.enabled ?? state.weekly;
      state.weeklyTime = update.time ?? state.weeklyTime;
      return json(route, 204);
    }
    if (path === '/api/push/test') {
      const item = { id: 'o1', kind: 'test', title: 'BOSS AI 推送测试', status: 'sent', attempts: 1, lastError: null, createdAt: '2026-11-10T07:20:00Z', sentAt: '2026-11-10T07:20:01Z' };
      state.outbox = [item];
      return json(route, 200, item);
    }
    return json(route, 200, view());
  });
}

test('manages push rules, sends a test message and previews the team digest card', async ({ page }) => {
  await install(page);
  await page.goto('/push');
  await expect(page.getByRole('heading', { level: 1, name: '推送与总结' })).toBeVisible();
  const team = page.getByRole('row', { name: /团队日报汇总/ });
  await expect(team).toContainText('次日 09:00');
  await expect(team).toContainText('启用');
  await team.getByRole('button', { name: '停用团队日报汇总' }).click();
  await expect(team).toContainText('停用');
  await expect(page.getByLabel('团队日报卡片预览')).toContainText('团队日报 · 11/09 周一');
  await page.getByRole('button', { name: '发送测试消息' }).click();
  await expect(page.getByRole('row', { name: /BOSS AI 推送测试/ })).toContainText('已发送');
  // 预览卡片沿用原型的飞书卡片样式：蓝色标题栏、圆角 12px
  const head = await page.locator('.feishu-head').evaluate(element => getComputedStyle(element).backgroundColor);
  expect(head).toBe('rgb(15, 98, 254)');
});

test('displays the exhausted organization model quota',async({page})=>{
  await install(page,{quota:{enabled:true,used:300,limit:300,remaining:0}});
  await page.goto('/push');
  await expect(page.getByText('今日模型额度已用尽（300 / 300）')).toBeVisible();
});

test('synchronizes employee private-message bindings', async ({ page }) => {
  await install(page, { app: true });
  await page.goto('/push');
  await expect(page.getByText('已绑定 1 / 2 人')).toBeVisible();
  await expect(page.getByText('Acme staff：未匹配飞书账号')).toBeVisible();
  await expect(page.getByRole('button', { name: '修改员工日报草稿时间' })).toBeEnabled();
  await page.getByRole('button', { name: '同步飞书成员' }).click();
  await expect(page.getByText('已绑定 2 / 2 人')).toBeVisible();
});

test('enables the configured weekly email and changes its scheduled time', async ({ page }) => {
  await install(page, { email: true });
  await page.goto('/push');
  const weekly = page.getByRole('row', { name: /周度价值复盘/ });
  await expect(weekly).toContainText('周一 09:30');
  await expect(page.locator('.kv')).toContainText('已配置');
  await weekly.getByRole('button', { name: '启用周度价值复盘' }).click();
  await expect(weekly.getByRole('button', { name: '停用周度价值复盘' })).toBeEnabled();
  await weekly.getByRole('button', { name: '修改周度价值复盘时间' }).click();
  await page.getByLabel('周度价值复盘时间', { exact: true }).fill('10:00');
  await page.getByRole('button', { name: '保存周度价值复盘时间' }).click();
  await expect(weekly).toContainText('周一 10:00');
});

test('keeps the push page within a 375px viewport', async ({ page }) => {
  await install(page);
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto('/push');
  await expect(page.getByText('团队日报汇总')).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

for (const callbacks of [true, false]) test(`shows Feishu callback setup state ${callbacks}`, async ({ page }) => {
  await install(page, { app: true, callbacks });
  await page.goto('/push');
  const label = page.locator('.kv > span', { hasText: '飞书卡片交互' });
  await expect(label).toBeVisible();
  await expect(label.locator('xpath=following-sibling::span[1]')).toHaveText(callbacks ? '已配置' : '未启用');
  await page.getByRole('button', { name: '同步飞书成员' }).click();
  await expect(page.getByText('已绑定 2 / 2 人')).toBeVisible();
});
