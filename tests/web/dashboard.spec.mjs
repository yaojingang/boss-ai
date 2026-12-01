import { expect, test } from '@playwright/test';
import { ADMIN_ME, installFakeApi } from './fixtures/api.mjs';

const json = (route, body) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
const dates = n => Array.from({ length: n }, (_, i) => new Date(Date.UTC(2026, 10, 9 - (n - 1 - i))).toISOString().slice(0, 10));
const row = s => ({ input: 5e6 * s, output: 1e6 * s, cacheRead: 3e8 * s, cacheWrite: 2e5 * s, total: 3.062e8 * s, cost: 50_000 * s });
function summary(days) {
  const members = [
    { id: 'm-yao', name: 'Acme 管理员', kind: 'human', departmentId: null, totals: row(days), daily: dates(days).map((_, i) => 3.062e8 * (1 + (i % 5))),
      tools: { codex: 2.8e8 * days, claude_code: 0.262e8 * days }, topModel: 'gpt-6.1-sol', today: { ...row(1), sessions: 42, codex: 2.8e8, claudeCode: 0.262e8 } },
    { id: 'm-li', name: '李晨', kind: 'human', departmentId: null, totals: row(days / 3), daily: dates(days).map(() => 1e8),
      tools: { codex: 0, claude_code: 1e8 * days }, topModel: 'claude-opus-5-5', today: { ...row(0.3), sessions: 8, codex: 0, claudeCode: 0.9e8 } },
  ];
  return {
    range: { from: dates(days)[0], to: '2026-11-09', dates: dates(days) }, timezone: 'Asia/Shanghai',
    price: { input: 1500, output: 6000, cacheRead: 150, cacheWrite: 1800, sample: true },
    totals: { ...row(days), sessions: 900 },
    daily: dates(days).map((date, i) => ({ date, ...row(1 + (i % 5)), codex: 2.8e8 * (1 + (i % 5)), claudeCode: 0.262e8 * (1 + (i % 5)), sessions: 30 + i })),
    models: [{ model: 'gpt-6.1-sol', total: 8e9 }, { model: 'claude-opus-5-5', total: 6e8 }],
    members,
  };
}
const hourly = { dates: dates(7), hours: dates(7).flatMap(date => [9, 10, 14, 21].map(hour => ({ date, hour, input: 1e5, output: 2e4, cacheRead: 9e6, cacheWrite: 0, total: 9.12e6, codex: 9e6, claudeCode: 1.2e5, sessions: 3 }))) };

async function install(page) {
  await installFakeApi(page, { signedIn: true });
  await page.route('**/api/collector/sync', route => json(route, { sessions: 0, usageRows: 0, rejected: 0 }));
  await page.route('**/api/digests', route => json(route, { date: '2026-11-09', member: { id: ADMIN_ME.member.id }, digest: null }));
  await page.route('**/api/digests/generate', route => json(route, { digest: { status: 'draft' } }));
  await page.route('**/api/dashboard/hourly**', route => json(route, hourly));
  await page.route('**/api/dashboard/tasks**', route => json(route, { items: [
    { id: 'k1', memberId: 'm-yao', date: '2026-11-09', title: '采集自动核查', type: '产品能力', status: 'done', tokens: 5e8, cost: 90_000, score: 82, grade: 'A' },
    { id: 'k2', memberId: 'm-li', date: '2026-11-08', title: '客户周报', type: '客户交付', status: 'done', tokens: 2e7, cost: 4_000, score: 88, grade: 'A' },
    { id: 'k3', memberId: 'm-yao', date: '2026-11-07', title: '博客订阅', type: '个人与行政', status: 'done', tokens: 5e7, cost: 9_000, score: 36, grade: 'D' },
  ] }));
  await page.route('**/api/overview', route => json(route, {
    date: '2026-11-09',
    push: { memberDigest: { time: '23:30', enabled: true }, teamDigest: { time: '09:00', enabled: true }, delivery: 'not_connected' },
    members: [{ id: 'm-yao', connected: true, lastSyncAt: '2026-11-09T06:00:00Z' }],
    attention: [
      { kind: 'subagent', memberId: 'm-yao', name: 'Acme 管理员', project: 'GEOFlow', share: 0.62, subShare: 0.91 },
      { kind: 'cache', share: 0.981 },
    ],
  }));
  await page.route(/\/api\/dashboard\?/, route => json(route, summary(Number(new URL(route.request().url()).searchParams.get('days')))));
}

test('dashboard trends respond to filters and show a tooltip on hover', async ({ page }) => {
  await install(page);
  await page.goto('/dashboard');
  const chart = page.getByRole('img', { name: 'Token 用量趋势' });
  await expect(chart).toBeVisible();
  await expect(page.getByRole('img', { name: '时段热力' })).toBeVisible();
  await expect(page.getByRole('img', { name: '任务树状图' })).toBeVisible();
  await expect(page.getByRole('img', { name: '任务价值趋势' })).toBeVisible();

  const box = await chart.boundingBox();
  await page.mouse.move(box.x + box.width * 0.5, box.y + box.height * 0.4);
  await expect(page.locator('.viz-tip')).toBeVisible();
  await expect(page.locator('.viz-tip')).toContainText('总 Token');

  await page.getByRole('button', { name: '按小时' }).click();
  await expect(page.getByText('近 7 天，按小时')).toBeVisible();
  await page.getByRole('button', { name: '7 天' }).click();
  await expect(page.locator('.metric').first()).toContainText('21.43亿');
  await page.getByRole('button', { name: 'Acme 管理员', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Acme 管理员', exact: true })).toHaveClass(/on/);
});

test('team overview lists members today', async ({ page }) => {
  await install(page);
  await page.goto('/overview');
  await expect(page.getByRole('row', { name: /Acme 管理员/ })).toContainText('Codex · Claude Code');
  await expect(page.getByRole('img', { name: '近 7 天 Token' })).toBeVisible();
  await expect(page.locator('.metric', { hasText: '日报推送' })).toContainText('23:30');
  const attention = page.locator('.panel', { has: page.getByRole('heading', { name: /需要关注/ }) });
  await expect(attention.locator('.count')).toHaveText('2');
  await expect(attention).toContainText('GEOFlow 子 Agent 会话偏多');
  await expect(attention.locator('.bd').first()).toHaveText('成本');
  // 原型的需要关注事项：标签与标题同行，说明文字 12px 灰字
  expect(await attention.locator('.attention-detail').first().evaluate(element => getComputedStyle(element).fontSize)).toBe('12px');
  await page.getByRole('row', { name: /Acme 管理员/ }).click();
  await expect(page).toHaveURL(/\/digest/);
});

for (const width of [1440, 375]) {
  test(`overview refreshes every section at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 1000 });
    await install(page);
    await page.goto('/overview');
    const button = page.getByRole('button', { name: '刷新数据' });
    await expect(button).toBeEnabled();

    const requests = [];
    let generated = false;
    let releaseDigest;
    const digestReady = new Promise(resolve => { releaseDigest = resolve; });
    await page.route('**/api/digests', route => {
      requests.push('digest');
      return json(route, { date: '2026-11-09', member: { id: ADMIN_ME.member.id }, digest: null });
    });
    await page.route('**/api/digests/generate', async route => {
      expect(route.request().method()).toBe('POST');
      expect(route.request().postDataJSON()).toEqual({ date: '2026-11-09', memberId: ADMIN_ME.member.id });
      requests.push('generate');
      await digestReady;
      generated = true;
      return json(route, { digest: { status: 'draft' } });
    });
    let releaseSync;
    const syncReady = new Promise(resolve => { releaseSync = resolve; });
    await page.route('**/api/collector/sync', async route => {
      expect(route.request().method()).toBe('POST');
      requests.push('sync');
      await syncReady;
      return json(route, { sessions: 2, usageRows: 3, rejected: 0 });
    });
    let releaseTasks;
    const tasksReady = new Promise(resolve => { releaseTasks = resolve; });
    await page.route(/\/api\/dashboard\?/, route => {
      expect(generated).toBe(true);
      requests.push('summary');
      const data = summary(7);
      data.members[0].digest = 'draft';
      data.members[0].today = { ...row(2), sessions: 84, codex: 5.6e8, claudeCode: 0.524e8 };
      return json(route, data);
    });
    await page.route('**/api/dashboard/tasks**', async route => {
      expect(generated).toBe(true);
      requests.push('tasks');
      await tasksReady;
      return json(route, { items: [{ id: 'new-task', memberId: 'm-yao', date: '2026-11-09', title: '更新后的任务', type: '产品能力', status: 'done', tokens: 10_000, cost: 100, score: 91, grade: 'A' }] });
    });
    await page.route('**/api/overview', route => {
      expect(generated).toBe(true);
      requests.push('extra');
      return json(route, {
        date: '2026-11-09',
        push: { memberDigest: { time: '22:30', enabled: true }, teamDigest: { time: '09:00', enabled: true }, delivery: 'not_connected' },
        members: [{ id: 'm-yao', connected: true, lastSyncAt: '2026-11-09T07:00:00Z' }],
        attention: [],
      });
    });

    await button.click();
    await expect(button).toBeDisabled();
    await expect(button).toHaveText('采集并同步中…');
    expect(requests).toEqual(['sync']);
    releaseSync();
    await expect(button).toHaveText('更新任务与日报中…');
    await expect.poll(() => requests.length).toBe(3);
    expect(requests).toEqual(['sync', 'digest', 'generate']);
    await expect(button).toBeDisabled();
    releaseDigest();
    await expect(button).toHaveText('刷新中…');
    await expect.poll(() => requests.length).toBe(6);
    await expect(button).toBeDisabled();
    releaseTasks();
    await expect(page.getByRole('status')).toHaveText('数据已刷新');
    await expect(button).toBeEnabled();
    expect(requests).toHaveLength(6);
    expect(requests.slice(0, 3)).toEqual(['sync', 'digest', 'generate']);
    expect(requests.slice(3).sort()).toEqual(['extra', 'summary', 'tasks']);
    await expect(page.getByRole('row', { name: /Acme 管理员/ })).toContainText('6.12 亿');
    await expect(page.locator('.metric', { hasText: '今日任务' }).locator('strong')).toHaveText('1');
    await expect(page.locator('.metric', { hasText: '平均价值分' }).locator('strong')).toHaveText('91');
    await expect(page.getByRole('row', { name: /Acme 管理员/ })).toContainText('草稿');
    await expect(page.locator('.metric', { hasText: '日报推送' })).toContainText('22:30');
    await expect(page.getByText('今天没有需要关注的事项')).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  });
}

test('dashboard fits a 375px viewport with trend charts scrolling inside their panels', async ({ page }) => {
  await install(page);
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto('/dashboard');
  await expect(page.getByRole('img', { name: 'Token 用量趋势' })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

for (const width of [1440, 375]) {
  test(`dashboard syncs logs and preserves filters and chart settings at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 1000 });
    await install(page);
    await page.context().addCookies([{ name: 'boss_csrf', value: 'csrf-test-token', url: 'http://127.0.0.1:5199' }]);
    await page.goto('/dashboard');
    await page.getByRole('button', { name: 'Acme 管理员', exact: true }).click();
    await page.getByRole('button', { name: '14 天' }).click();
    const button = page.getByRole('button', { name: '刷新数据' });
    await expect(button).toBeEnabled();
    await page.getByRole('button', { name: '按小时' }).click();
    const requests = [];
    let uploaded = false;
    let releaseSync;
    let releaseGeneration;
    const syncGate = new Promise(resolve => { releaseSync = resolve; });
    const generationGate = new Promise(resolve => { releaseGeneration = resolve; });
    await page.route('**/api/collector/sync', async route => {
      expect(route.request().headers()['x-csrf-token']).toBe('csrf-test-token');
      requests.push('sync');
      await syncGate;
      return json(route, { rejected: 0 });
    });
    await page.route('**/api/digests', route => { requests.push('digest'); return json(route, { date: '2026-11-09', member: { id: ADMIN_ME.member.id }, digest: null }); });
    await page.route('**/api/digests/generate', async route => {
      expect(route.request().postDataJSON()).toEqual({ date: '2026-11-09', memberId: ADMIN_ME.member.id });
      requests.push('generate');
      await generationGate;
      uploaded = true;
      return json(route, { digest: { status: 'draft' } });
    });
    await page.route(/\/api\/dashboard\?/, route => {
      expect(uploaded).toBe(true);
      const params = new URL(route.request().url()).searchParams;
      requests.push(params.has('members') ? 'summary' : 'roster');
      const data = summary(Number(params.get('days')));
      data.totals.total *= 2;
      return json(route, data);
    });
    await page.route('**/api/dashboard/hourly**', route => { expect(uploaded).toBe(true); requests.push('hourly'); return json(route, hourly); });
    await page.route('**/api/dashboard/tasks**', route => {
      expect(uploaded).toBe(true); requests.push('tasks');
      return json(route, { items: [{ id: 'fresh', memberId: 'm-yao', date: '2026-11-09', title: '更新任务', type: '产品能力', status: 'done', tokens: 10_000, cost: 100, score: 94, grade: 'A' }] });
    });
    await button.click();
    await expect(button).toHaveText('采集并同步中…');
    await expect(button).toBeDisabled();
    expect(requests).toEqual(['sync']);
    releaseSync();
    await expect(button).toHaveText('更新任务与日报中…');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    releaseGeneration();
    await expect(page.getByRole('status')).toHaveText('数据已刷新');
    expect(requests.slice(0, 3)).toEqual(['sync', 'digest', 'generate']);
    expect(requests.slice(3).sort()).toEqual(['hourly', 'roster', 'summary', 'tasks']);
    await expect(page.getByRole('button', { name: '按小时' })).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByRole('button', { name: '14 天' })).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByRole('button', { name: 'Acme 管理员', exact: true })).toHaveClass(/on/);
    await expect(page.locator('.metric', { hasText: '平均价值分' }).locator('strong')).toHaveText('94');
    await expect(page.locator('.metric', { hasText: 'Token 消耗' }).locator('strong')).toHaveText('85.74亿');
  });
}
