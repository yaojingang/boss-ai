import { expect, test } from '@playwright/test';
import { installFakeApi } from './fixtures/api.mjs';

const json = (route, status, body) => route.fulfill({ status, contentType: 'application/json', body: body === undefined ? '' : JSON.stringify(body) });
const dates = ['2026-11-03', '2026-11-04', '2026-11-05', '2026-11-06', '2026-11-07', '2026-11-08', '2026-11-09'];
const usage = { input: 3.4e7, output: 9.6e6, cacheRead: 2.28e9, cacheWrite: 1.5e6, total: 2.33e9, cost: 455_400, codex: 2.2e9, claudeCode: 1.3e8, sessions: 162, humanSessions: 42, subAgentSessions: 120, projects: [{ project: 'explore-the-geo-system', total: 1.6e9 }, { project: 'GEO大会官网', total: 5.1e8 }], hours: Array.from({ length: 24 }, (_, h) => (h > 8 && h < 23 ? 1e8 + h * 1e6 : 0)) };
const task = (id, title, extra = {}) => ({ id, date: '2026-11-09', member: { id: '3d6b460b-0000-4000-8000-000000000001', name: 'Acme 管理员' }, title, project: 'explore-the-geo-system', type: '产品能力', status: 'done', tokens: 3.4e8, cost: 60_000, sessions: 14, score: 82, grade: 'A', reason: '支撑所有客户的数据完整率', reviewed: false, private: false, edited: false, ...extra });

async function install(page) {
  await installFakeApi(page, { signedIn: true });
  await page.context().addCookies([{ name: 'boss_csrf', value: 'csrf-test-token', url: 'http://127.0.0.1:5199' }]);
  const state = { digest: null, generations: 0, syncs: 0, generationGate: null };
  const view = () => ({
    member: { id: '3d6b460b-0000-4000-8000-000000000001', name: 'Acme 管理员', department: null }, date: '2026-11-09', dates, digestDates: state.digest ? ['2026-11-09'] : [], asOf: '2026-11-09T13:34:00Z', digest: state.digest,
    push: { memberDigest: { time: '23:30', enabled: true }, teamDigest: { time: '09:00', enabled: true }, delivery: 'not_connected' },
    tasks: state.digest ? [task('t1', '采集自动核查与失败补采', { score: state.generations > 1 ? 91 : 82 }), task('t2', '品牌词分开清洗', { score: null, grade: null, reason: null, type: null })] : [],
    hiddenPrivate: 0, usage: { ...usage, sessions: usage.sessions + state.syncs }, canEdit: true, canReview: false,
    monthSummary: {
      month: '2026-11', from: '2026-11-01', to: '2026-11-09',
      doneCount: state.digest ? 12 : 10, doneScored: state.digest ? 11 : 10,
      doneScoreSum: state.digest ? (state.generations > 1 ? 910 : 890) : 780,
      avgScore10: state.digest ? (state.generations > 1 ? 8.3 : 8.1) : 7.8,
      doneA: 8, activeDays: 6, privateCount: 0, excludedAdminCount: 0,
      byProject: [{ project: 'explore-the-geo-system', doneCount: 10, doneScored: 10, doneScoreSum: 820 }],
      byType: [{ type: '产品能力', doneCount: 10, doneScored: 10, doneScoreSum: 820 }],
    },
  });
  await page.route('**/api/collector/sync', route => {
    if (route.request().headers()['x-csrf-token'] !== 'csrf-test-token') return json(route, 403, { error: 'CSRF_INVALID' });
    state.syncs += 1;
    return json(route, 200, { rejected: 0 });
  });
  await page.route('**/api/digests**', async route => {
    const request = route.request();
    if (request.method() !== 'GET' && request.headers()['x-csrf-token'] !== 'csrf-test-token') return json(route, 403, { error: 'CSRF_INVALID' });
    const path = new URL(request.url()).pathname;
    if (path === '/api/digests/generate') {
      state.generations += 1;
      if (state.generationGate) await state.generationGate;
      const updated = state.generations > 1;
      state.digest = { status: 'draft', summary: updated ? '最新会话已完成采集链路验收。' : '今天主线在猎看 GEO 的采集链路。', todo: { done: [{ text: updated ? '完成采集链路验收' : '采集自动核查', tag: 'explore-the-geo-system' }], doing: [], next: [] }, source: 'llm', generatedAt: '2026-11-09T13:00:00Z', confirmedAt: null, edited: false };
      return json(route, 200, view());
    }
    if (path === '/api/digests/todo') {
      state.digest = { ...state.digest, todo: JSON.parse(request.postData()).todo, edited: true };
      return json(route, 204);
    }
    if (path === '/api/digests/confirm') {
      state.digest = { ...state.digest, status: 'confirmed' };
      return json(route, 204);
    }
    return json(route, 200, view());
  });
  await page.route('**/api/tasks/*/sessions', route => json(route, 200, {
    taskId: 't1',
    promptVisible: true,
    items: [
      { id: 's1', tool: 'codex', externalId: 'ext-1', parentExternalId: null, project: 'explore-the-geo-system', turns: 8, startedAt: '2026-11-09T09:15:00Z', endedAt: '2026-11-09T10:05:00Z', tokens: 3.4e8, cost: 60_000, taskSummary: '补全了超时重试和失败明细落库', promptSummary: '请排查采集失败补偿任务漏采原因', taskStatus: 'done', nextSteps: ['上线后观察 24 小时重试日志'] },
    ],
  }));
  await page.route('**/api/tasks?**', route => json(route, 200, {
    range: { from: '2026-11-03', to: '2026-11-09' }, byGrade: { A: 1, B: 0, C: 0, D: 0, pending: 1 }, tokensByGrade: { A: 3.4e8, B: 0, C: 0, D: 0, pending: 3.4e8 },
    items: [task('t1', '采集自动核查与失败补采'), task('t2', '品牌词分开清洗', { score: null, grade: null })],
  }));
  return state;
}

for (const width of [1440, 375]) {
test(`collects logs and refreshes digest tasks, scores and ToDo at ${width}px`, async ({ page }) => {
  await page.setViewportSize({ width, height: 1000 });
  const state = await install(page);
  await page.goto('/digest');
  await expect(page.getByText('尚未生成日报')).toBeVisible();
  const requests = [];
  page.on('request', request => {
    const path = new URL(request.url()).pathname;
    if (path.startsWith('/api/digests') || path === '/api/collector/sync') requests.push(`${request.method()} ${path}`);
  });
  let releaseSync;
  let releaseGeneration;
  const syncGate = new Promise(resolve => { releaseSync = resolve; });
  state.generationGate = new Promise(resolve => { releaseGeneration = resolve; });
  await page.route('**/api/collector/sync', async route => {
    expect(route.request().headers()['x-csrf-token']).toBe('csrf-test-token');
    state.syncs += 1;
    await syncGate;
    return json(route, 200, { rejected: 0 });
  });
  await page.getByRole('button', { name: '刷新数据' }).click();
  await expect(page.getByRole('button', { name: '刷新数据' })).toHaveText('采集并同步中…');
  await expect(page.getByRole('button', { name: '刷新数据' })).toBeDisabled();
  expect(requests).toEqual(['POST /api/collector/sync']);
  releaseSync();
  await expect(page.getByRole('button', { name: '刷新数据' })).toHaveText('更新任务与日报中…');
  await expect.poll(() => requests.length).toBe(3);
  await expect(page.getByRole('button', { name: '刷新数据' })).toBeDisabled();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  releaseGeneration();
  await expect(page.getByRole('status')).toHaveText('数据已刷新');
  await expect(page.getByText('今天主线在猎看 GEO 的采集链路。')).toBeVisible();
  await expect(page.getByText('采集自动核查', { exact: true })).toBeVisible();
  expect(state.generations).toBe(1);
  state.generationGate = null;
  await page.getByRole('button', { name: '刷新数据' }).click();
  await expect(page.getByRole('status')).toHaveText('数据已刷新');
  await expect(page.getByText('最新会话已完成采集链路验收。')).toBeVisible();
  await expect(page.getByText('完成采集链路验收', { exact: true })).toBeVisible();
  expect(state.generations).toBe(2);
  expect(state.syncs).toBe(2);
  await expect(page.locator('.metric', { hasText: '会话' }).locator('strong')).toHaveText('164');
  await expect(page.locator('.metric', { hasText: '今日任务总分' }).locator('strong')).toHaveText('9.1分');
  await expect(page.locator('.metric', { hasText: '今日任务总分' })).toContainText('均分 9.1 / 10');
  await expect(page.getByRole('button', { name: '重新生成' })).toBeEnabled();
  expect(requests).toEqual(['POST /api/collector/sync', 'GET /api/digests', 'POST /api/digests/generate', 'POST /api/collector/sync', 'GET /api/digests', 'POST /api/digests/generate']);
  await page.screenshot({ path: test.info().outputPath('digest-refresh-desktop.png'), fullPage: true });
});
}

test('generates, edits and confirms the daily digest', async ({ page }) => {
  await install(page);
  await page.goto('/digest');
  await expect(page.getByRole('heading', { name: /Acme 管理员 · 11\/09/ })).toBeVisible();
  await page.getByRole('button', { name: '生成日报' }).click();
  await expect(page.getByText('今天主线在猎看 GEO 的采集链路。')).toBeVisible();
  await expect(page.getByLabel('本月任务总分累计')).toContainText('89');
  await expect(page.locator('.task-log-item', { hasText: '品牌词分开清洗' })).toContainText('待评估');

  // 展开 AI 对话详情并切换分组视角与表格台账
  await page.getByRole('button', { name: '对话详情：采集自动核查与失败补采' }).click();
  await expect(page.getByText('补全了超时重试和失败明细落库')).toBeVisible();
  await expect(page.getByText('首条指令：请排查采集失败补偿任务漏采原因')).toBeVisible();
  await page.getByRole('button', { name: '按类型清单' }).click();
  await expect(page.locator('.task-log-group-head', { hasText: '产品能力' })).toBeVisible();
  await page.getByRole('button', { name: '表格台账' }).click();
  await expect(page.getByRole('row', { name: /品牌词分开清洗/ })).toContainText('待评估');

  await page.getByRole('button', { name: '编辑' }).click();
  await page.getByRole('button', { name: '添加明日待办' }).click();
  await page.getByLabel('明日待办 第 1 项').fill('回收商汤采集结果');
  await page.getByRole('button', { name: '保存' }).click();
  await expect(page.getByText('回收商汤采集结果')).toBeVisible();

  await page.getByRole('button', { name: '确认日报' }).click();
  await expect(page.locator('.metric').filter({ hasText: '日报状态' })).toContainText('已确认');
  await expect(page.getByRole('button', { name: '编辑' })).toBeDisabled();
});

test('lists tasks by grade on the ledger', async ({ page }) => {
  await install(page);
  await page.goto('/tasks');
  await expect(page.getByRole('row', { name: /采集自动核查与失败补采/ })).toContainText('A');
  await expect(page.getByText(/另有 1 项任务待评估/)).toBeVisible();
});

test('keeps the digest page within a 375px viewport', async ({ page }) => {
  await install(page);
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto('/digest');
  await expect(page.getByRole('button', { name: '生成日报' })).toBeVisible();
  await page.getByRole('button', { name: '刷新数据' }).click();
  await expect(page.getByRole('status')).toHaveText('数据已刷新');
  await expect(page.getByText('今天主线在猎看 GEO 的采集链路。')).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.screenshot({ path: test.info().outputPath('digest-refresh-mobile.png'), fullPage: true });
});

test('shows a centered widescreen sync progress modal and supports closing into background async sync', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 960 });
  const state = await install(page);
  await page.goto('/digest');
  await expect(page.getByText('尚未生成日报')).toBeVisible();

  let releaseSync;
  let releaseGeneration;
  const syncGate = new Promise(resolve => { releaseSync = resolve; });
  state.generationGate = new Promise(resolve => { releaseGeneration = resolve; });
  await page.route('**/api/collector/sync', async route => {
    state.syncs += 1;
    await syncGate;
    return json(route, 200, { sessions: 4, usageRows: 18, rejected: 0 });
  });

  await page.getByRole('button', { name: '刷新数据' }).click();
  const dialog = page.getByRole('dialog', { name: '数据实时同步进度' });
  await expect(dialog).toBeVisible();

  // 校验宽屏且近似居中定位
  const box = await dialog.boundingBox();
  expect(box).not.toBeNull();
  expect(box.width).toBeGreaterThanOrEqual(680);
  expect(Math.abs((box.x + box.width / 2) - 720)).toBeLessThan(80);
  expect(Math.abs((box.y + box.height / 2) - 480)).toBeLessThan(120);

  await expect(dialog.getByText('正在采集并上传本机 AI 日志')).toBeVisible();
  await page.screenshot({ path: test.info().outputPath('digest-sync-modal-collecting.png') });

  // 采集完成后进入任务与日报更新阶段，展示真实采集统计
  releaseSync();
  await expect(dialog.getByText('正在识别任务价值并更新日报')).toBeVisible();
  await expect(dialog.getByText(/4 个会话/)).toBeVisible();
  await page.screenshot({ path: test.info().outputPath('digest-sync-modal-generating.png') });

  // 点击后台同步关闭弹窗，任务继续在后台异步运行并出现可重新展开的进度横幅
  await dialog.getByRole('button', { name: '后台同步' }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByRole('button', { name: '展开进度' })).toBeVisible();
  await page.screenshot({ path: test.info().outputPath('digest-sync-background-banner.png') });

  // 后台异步完成后自动刷新页面数据且不重新打扰弹出窗口
  releaseGeneration();
  await expect(page.getByRole('status')).toHaveText('数据已刷新');
  await expect(page.getByText('今天主线在猎看 GEO 的采集链路。')).toBeVisible();
  await expect(page.getByRole('button', { name: '展开进度' })).toBeHidden();
  await expect(dialog).toBeHidden();
});
