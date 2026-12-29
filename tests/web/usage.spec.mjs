import { expect, test } from '@playwright/test';
import { installFakeApi } from './fixtures/api.mjs';

const json = (route, status, body) => route.fulfill({ status, contentType: 'application/json', body: body === undefined ? '' : JSON.stringify(body) });
const day = (index, scale) => ({
  date: `2026-11-${String(index + 3).padStart(2, '0')}`, input: 5e6 * scale, output: 1e6 * scale, cacheRead: 3e8 * scale, cacheWrite: 2e5 * scale, total: 3.062e8 * scale, cost: 50_000 * scale,
});
const overview = {
  member: { id: 'm-1', name: 'Acme 管理员' }, range: { from: '2026-11-03', to: '2026-11-09' }, timezone: 'Asia/Shanghai',
  price: { input: 1500, output: 6000, cacheRead: 150, cacheWrite: 1800, sample: true },
  totals: { input: 1.4e8, output: 2.8e7, cacheRead: 8.4e9, cacheWrite: 5.6e6, total: 8.5736e9, cost: 1_400_000, sessions: 1552 },
  daily: Array.from({ length: 7 }, (_, index) => day(index, index + 1)),
  models: [{ model: 'gpt-6.1-sol', total: 8e9 }, { model: 'claude-opus-5-5', total: 5.736e8 }],
  projects: [{ project: 'explore-the-geo-system', total: 5e9 }, { project: 'boss-ai', total: 1e9 }],
};

test('shows token usage with a readable daily chart and switches range', async ({ page }) => {
  await installFakeApi(page, { signedIn: true });
  const requested = [];
  await page.route('**/api/usage?**', route => {
    requested.push(new URL(route.request().url()).search);
    return json(route, 200, overview);
  });
  await page.route('**/api/usage/sessions?**', route => json(route, 200, { items: [
    { id: 's1', tool: 'codex', externalId: 'a', parentExternalId: null, project: 'boss-ai', promptSummary: '后端开发方案', turns: 4, startedAt: '2026-11-09T02:00:00Z', tokens: 4.3e7, cost: 8600 },
    { id: 's2', tool: 'codex', externalId: 'b', parentExternalId: 'a', project: 'boss-ai', promptSummary: null, turns: 0, startedAt: '2026-11-09T02:10:00Z', tokens: 1.2e6, cost: 200 },
  ], nextCursor: null }));
  await page.goto('/usage');

  await expect(page.locator('.metric').first()).toContainText('85.74亿');
  await expect(page.getByText('按示例价目估算')).toBeVisible();
  await expect(page.getByText('子 Agent 会话，归入父任务')).toBeVisible();

  // 坐标轴文字完整显示在图表内，不被左边界截断
  const clipped = await page.getByRole('img', { name: '每日用量' }).evaluate(svg => {
    const left = svg.getBoundingClientRect().left;
    return [...svg.querySelectorAll('text')].some(text => text.getBoundingClientRect().left < left - 0.5);
  });
  expect(clipped).toBe(false);

  await page.getByRole('button', { name: /近 30 天/ }).click();
  await page.getByRole('button', { name: 'Codex' }).click();
  await expect.poll(() => requested.at(-1)).toBe('?days=30&tool=codex');
});

test('recovers from a pairing failure and generates a code on the collector page', async ({ page }) => {
  await installFakeApi(page, { signedIn: true });
  await page.route('**/downloads/manifest.json', route => json(route, 200, { version: '0.1.0', file: 'boss-ai-collector-0.1.0.tgz', sha256: 'a'.repeat(64), size: 100 }));
  await page.context().addCookies([{ name: 'boss_csrf', value: 'csrf-test-token', url: 'http://127.0.0.1:5199' }]);
  await page.route('**/api/collector', route => json(route, 200, {
    member: { id: 'm-1', name: 'Acme 管理员' }, devices: [],
    tools: [{ tool: 'codex', sessionsToday: 0, tokensToday: 0, lastActivityAt: null }, { tool: 'claude_code', sessionsToday: 0, tokensToday: 0, lastActivityAt: null }],
  }));
  let attempts = 0;
  await page.route('**/api/devices/pairing-codes', route => {
    if (route.request().headers()['x-csrf-token'] !== 'csrf-test-token') return json(route, 403, { error: 'CSRF_INVALID' });
    if (++attempts === 1) return json(route, 503, { error: 'UNAVAILABLE' });
    return json(route, 201, { code: 'K7F2-9QXD', expiresAt: '2026-11-09T08:10:00Z' });
  });
  await page.goto('/collectors');
  await expect(page.getByRole('link', { name: '下载安装包' })).toHaveAttribute('href', 'http://127.0.0.1:5199/downloads/boss-ai-collector-0.1.0.tgz');
  await expect(page.getByText(/在下方生成配对码绑定本机/)).toBeVisible();
  await page.getByRole('button', { name: '生成配对码' }).click();
  await expect(page.getByRole('alert')).toContainText('配对码生成失败');
  await expect(page.getByRole('button', { name: '生成配对码' })).toBeEnabled();
  await page.getByRole('button', { name: '生成配对码' }).click();
  await expect(page.getByText('K7F2-9QXD').first()).toBeVisible();
  await expect(page.locator('pre.code')).toContainText('pair K7F2-9QXD --server http://127.0.0.1:5199');
  await expect(page.locator('pre.code')).toContainText('projects add "/完整/项目目录"');
  await expect(page.locator('pre.code')).toContainText('skill install codex');
  await expect(page.locator('pre.code')).toContainText('start --every 15m');
  await expect(page.getByText(/项目目录在本机设置/)).toBeVisible();
  await expect(page.getByLabel('一键装配命令')).toContainText('boss-collector setup K7F2-9QXD --server http://127.0.0.1:5199');
});

test('configures device directories and local keywords on the collector page', async ({ page }) => {
  await installFakeApi(page, { signedIn: true });
  await page.context().addCookies([{ name: 'boss_csrf', value: 'csrf-test-token', url: 'http://127.0.0.1:5199' }]);
  let policy = {
    version: 1,
    mode: 'selected',
    enabledProjectKeys: ['1111111111111111'],
    excludeKeywords: [],
    mixedProjectRules: [],
    globalIncludeKeywords: [],
  };
  await page.route('**/api/collector', route => json(route, 200, {
    member: { id: 'm-1', name: 'Acme 管理员' },
    devices: [{
      id: 'd-1', name: 'Acme MacBook', platform: 'darwin',
      pairedAt: '2026-11-09T08:00:00Z', lastSeenAt: '2026-11-09T08:30:00Z', lastSyncAt: '2026-11-09T08:30:00Z',
      heartbeatAt: '2026-11-09T08:30:00Z', health: 'online', collectorVersion: '0.1.0',
      policyVersion: policy.version, policySyncedVersion: 1, canManagePolicy: true, policy,
      discoveredProjects: [
        { projectKey: '1111111111111111', displayName: 'boss-ai', sessionCount: 10, lastActivityAt: '2026-11-09T08:30:00Z' },
        { projectKey: '2222222222222222', displayName: 'work / docs', sessionCount: 5, lastActivityAt: '2026-11-09T08:20:00Z' },
      ],
    }],
    tools: [{ tool: 'codex', sessionsToday: 2, tokensToday: 10000, lastActivityAt: '2026-11-09T08:30:00Z' }, { tool: 'claude_code', sessionsToday: 0, tokensToday: 0, lastActivityAt: null }],
  }));
  await page.route('**/api/devices/d-1/policy', route => {
    expect(route.request().method()).toBe('PATCH');
    expect(route.request().headers()['x-csrf-token']).toBe('csrf-test-token');
    const body = route.request().postDataJSON();
    policy = { ...body, version: policy.version + 1 };
    return json(route, 200, policy);
  });
  await page.goto('/collectors');
  await expect(page.getByText('在线运行中')).toBeVisible();
  await page.getByRole('checkbox', { name: /work \/ docs/ }).check();
  await page.getByRole('button', { name: '填入建议排除词' }).click();
  await page.getByRole('button', { name: '保存采集规则' }).click();
  await expect(page.getByText(/采集规则已保存/)).toBeVisible();
  await expect(page.getByText('待设备同步 v2')).toBeVisible();
});

test('keeps the usage page within a 375px viewport', async ({ page }) => {
  await installFakeApi(page, { signedIn: true });
  await page.route('**/api/usage?**', route => json(route, 200, overview));
  await page.route('**/api/usage/sessions?**', route => json(route, 200, { items: [], nextCursor: null }));
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto('/usage');
  await expect(page.locator('.metric').first()).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

for (const width of [1440, 375]) {
  test(`usage syncs logs and reloads the filtered first session page at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 1000 });
    await installFakeApi(page, { signedIn: true });
    await page.context().addCookies([{ name: 'boss_csrf', value: 'csrf-test-token', url: 'http://127.0.0.1:5199' }]);
    let uploaded = false;
    let releaseSync;
    let releaseSessions;
    const syncGate = new Promise(resolve => { releaseSync = resolve; });
    const sessionsGate = new Promise(resolve => { releaseSessions = resolve; });
    await page.route('**/api/usage?**', route => json(route, 200, { ...overview, totals: { ...overview.totals, total: uploaded ? 9e9 : overview.totals.total } }));
    await page.route('**/api/usage/sessions?**', async route => {
      const more = new URL(route.request().url()).searchParams.has('cursor');
      if (uploaded) await sessionsGate;
      return json(route, 200, { items: [{ id: more ? 'more' : uploaded ? 'new' : 'old', tool: 'codex', externalId: 'a', parentExternalId: null,
        project: more ? 'geo第二页' : uploaded ? 'geo新会话' : 'geo原会话', promptSummary: 'geo工作', turns: 4, startedAt: '2026-11-09T02:00:00Z', tokens: 100_000, cost: 100,
      }], nextCursor: more ? null : 'c1' });
    });
    await page.route('**/api/collector/sync', async route => {
      expect(route.request().headers()['x-csrf-token']).toBe('csrf-test-token');
      await syncGate;
      uploaded = true;
      return json(route, 200, { rejected: 0 });
    });
    await page.goto('/usage');
    await page.getByRole('button', { name: /近 30 天/ }).click();
    await page.getByRole('button', { name: 'Codex', exact: true }).click();
    await page.getByRole('searchbox', { name: '搜索会话' }).fill('geo');
    await page.getByRole('searchbox', { name: '搜索会话' }).press('Enter');
    await expect(page.getByText('geo原会话')).toBeVisible();
    await page.getByRole('button', { name: '加载更多' }).click();
    await expect(page.getByText('geo第二页')).toBeVisible();
    const requests = [];
    page.on('request', request => { const url = new URL(request.url()); if (url.pathname.startsWith('/api/')) requests.push(`${request.method()} ${url.pathname}${url.search}`); });
    const button = page.getByRole('button', { name: '刷新数据' });
    await button.click();
    await expect(button).toHaveText('采集并同步中…');
    await expect(button).toBeDisabled();
    expect(requests).toEqual(['POST /api/collector/sync']);
    releaseSync();
    await expect(button).toHaveText('刷新中…');
    await expect.poll(() => requests.length).toBe(3);
    await expect(button).toBeDisabled();
    releaseSessions();
    await expect(page.getByRole('status')).toHaveText('数据已刷新');
    expect(requests).toEqual(['POST /api/collector/sync', 'GET /api/usage?days=30&tool=codex', 'GET /api/usage/sessions?days=30&tool=codex&limit=30&q=geo']);
    await expect(page.getByText('geo新会话')).toBeVisible();
    await expect(page.getByText('geo第二页')).toHaveCount(0);
    await expect(page.locator('.metric', { hasText: '总 Token' }).locator('strong')).toHaveText('90.00亿');
    await expect(page.getByRole('searchbox', { name: '搜索会话' })).toHaveValue('geo');
    await expect(page.getByRole('button', { name: 'Codex', exact: true })).toHaveClass(/on/);
    await expect(page.getByRole('button', { name: /近 30 天/ })).toHaveClass(/on/);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  });
}
