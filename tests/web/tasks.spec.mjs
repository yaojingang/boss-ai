import { expect, test } from '@playwright/test';
import { ADMIN_ME, installFakeApi } from './fixtures/api.mjs';

const json = (route, body) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
const deferred = () => { let finish; const promise = new Promise(resolve => { finish = resolve; }); return { promise, finish }; };

for (const width of [1440, 375]) {
  test(`tasks syncs logs and updates today's value scores before reloading the filtered ledger at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 1000 });
    await installFakeApi(page, { signedIn: true });
    await page.context().addCookies([{ name: 'boss_csrf', value: 'csrf-test-token', url: 'http://127.0.0.1:5199' }]);
    const collection = deferred(), generation = deferred(), reads = deferred();
    let synced = false, generated = false;
    await page.route('**/api/collector/sync', async route => {
      expect(route.request().headers()['x-csrf-token']).toBe('csrf-test-token');
      await collection.promise;
      synced = true;
      return json(route, { rejected: 0 });
    });
    await page.route('**/api/digests', route => {
      expect(synced).toBe(true);
      return json(route, { date: '2026-11-10', member: ADMIN_ME.member, digest: null });
    });
    await page.route('**/api/digests/generate', async route => {
      expect(route.request().postDataJSON()).toEqual({ date: '2026-11-10', memberId: ADMIN_ME.member.id });
      expect(route.request().headers()['x-csrf-token']).toBe('csrf-test-token');
      await generation.promise;
      generated = true;
      return json(route, { digest: { status: 'draft' } });
    });
    await page.route('**/api/tasks?**', async route => {
      if (synced) { expect(generated).toBe(true); await reads.promise; }
      return json(route, { range: { from: '2026-10-12', to: '2026-11-10' }, byGrade: { A: generated ? 2 : 1, B: 0, C: 0, D: 0, pending: 0 },
        tokensByGrade: { A: 50_000, B: 0, C: 0, D: 0, pending: 0 },
        items: [{ id: 'task-1', date: '2026-11-10', member: ADMIN_ME.member, title: generated ? '最新日志采集验收' : '原有日志采集方案', project: 'boss-ai', type: '产品能力', status: 'done',
          tokens: 50_000, cost: 12, sessions: 2, score: generated ? 95 : 82, grade: 'A', reason: '已完成验收', reviewed: false, private: false, edited: false }],
      });
    });
    await page.goto('/tasks');
    await expect(page.getByText('原有日志采集方案')).toBeVisible();
    await page.getByRole('button', { name: '近 30 天' }).click();
    await page.getByRole('button', { name: /A 级/ }).click();
    const button = page.getByRole('button', { name: '刷新数据' });
    await expect(button).toBeEnabled();
    const requests = [];
    page.on('request', request => { const url = new URL(request.url()); if (url.pathname.startsWith('/api/')) requests.push(`${request.method()} ${url.pathname}${url.search}`); });
    await button.click();
    await expect(button).toHaveText('采集并同步中…');
    await expect(button).toBeDisabled();
    expect(requests).toEqual(['POST /api/collector/sync']);
    collection.finish();
    await expect(button).toHaveText('更新任务与日报中…');
    await expect.poll(() => requests).toEqual(['POST /api/collector/sync', 'GET /api/digests', 'POST /api/digests/generate']);
    generation.finish();
    await expect(button).toHaveText('刷新中…');
    await expect(button).toBeDisabled();
    await expect(page.getByText('原有日志采集方案')).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    reads.finish();
    await expect(page.getByRole('status')).toHaveText('数据已刷新');
    await expect(button).toBeEnabled();
    expect(requests.slice(3).sort()).toEqual(['GET /api/tasks?days=30', 'GET /api/tasks?days=30&grade=A'].sort());
    await expect(page.getByRole('row', { name: /最新日志采集验收/ })).toContainText('9.5');
    await expect(page.locator('.metric').filter({ hasText: '高价值' })).toContainText('2项');
    await expect(page.getByRole('button', { name: '近 30 天' })).toHaveClass(/on/);
    await expect(page.getByRole('button', { name: /A 级/ })).toHaveClass(/on/);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: test.info().outputPath(`tasks-refresh-${width}.png`), fullPage: true });
  });
}
