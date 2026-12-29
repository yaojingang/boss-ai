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
function okrPayload(url) {
  const params = new URL(url).searchParams;
  const isPersonal = params.has('members');
  const period = params.get('period') || '2026 Q4';
  const days = Number(params.get('days') || 30);
  return {
    scope: isPersonal ? 'personal' : 'company',
    scopeLabel: isPersonal ? '个人 OKR 视角 · Acme 管理员' : '公司整体 OKR 视角',
    targetMember: isPersonal ? { id: 'm-yao', name: 'Acme 管理员', kind: 'human' } : null,
    period,
    currentPeriod: '2026 Q4',
    today: '2026-11-09',
    periodRange: { start: '2026-10-01', end: '2026-12-31', elapsedPct: 43 },
    range: { from: dates(days)[0], to: '2026-11-09', days },
    kpis: {
      objectiveCount: 1, krCount: 1, avgProgress: isPersonal ? 72 : 45, progressGap: isPersonal ? 29 : 2,
      projectCount: 1, activeKeyTasks: 2, doneKeyTasks: 1, attentionCount: 1,
      totalDailyTasks: 3, alignedDailyTasks: 2, unlinkedDailyTasks: 1,
      otherPeriodAlignedTasks: 0, otherPeriodAlignedTokens: 0, otherPeriodAlignedCost: 0,
      totalTaskTokens: 5.7e8, alignedTokens: 5.2e8, unlinkedTokens: 5e7,
      alignedCost: 94_000, unlinkedCost: 9_000, totalUsageTokens: 9e9,
      alignedAvgScore: 85, unlinkedAvgScore: 36, alignedAShare: 100,
      activeMemberDays: 14, digestMemberDays: 12, confirmedDigestMemberDays: 10,
    },
    objectives: [{
      id: isPersonal ? 'obj-p1' : 'obj-c1',
      title: isPersonal ? '个人 AI 交付提效' : '提升 GEO 规模化交付能力',
      level: isPersonal ? 'personal' : 'company',
      departmentId: null, departmentName: null, ownerId: 'm-yao', ownerName: 'Acme 管理员',
      status: 'active', health: 'normal', progress: isPersonal ? 72 : 45,
      alignedParent: isPersonal ? { objectiveId: 'obj-c1', objectiveTitle: '提升 GEO 规模化交付能力', krId: 'kr-c1', krTitle: '交付 20 份客户诊断报告' } : null,
      alignedChildCount: isPersonal ? 0 : 1, projectCount: 1, executionProgress: 65, attentionCount: 0,
      work: { linkedTasks: 2, tokens: 5.2e8, cost: 94_000, scoredTasks: 2, avgScore: 85, aCount: 2 },
      keyResults: [{
        id: isPersonal ? 'kr-p1' : 'kr-c1', objectiveId: isPersonal ? 'obj-p1' : 'obj-c1',
        title: isPersonal ? '沉淀 10 套工程模板' : '交付 20 份客户诊断报告',
        ownerId: 'm-yao', ownerName: 'Acme 管理员', mode: 'up', unit: isPersonal ? '套' : '份',
        baseline: 0, target: isPersonal ? 10 : 20, current: isPersonal ? 7.2 : 9, progress: isPersonal ? 72 : 45,
        health: 'normal', updatedDate: '2026-11-09', projectCount: 1, executionProgress: 65,
        activeTaskCount: 2, doneTaskCount: 1, attentionCount: 0,
        work: { linkedTasks: 2, tokens: 5.2e8, cost: 94_000, scoredTasks: 2, avgScore: 85, aCount: 2 },
      }],
    }],
    supportingObjectives: [],
    keyTasks: [{
      id: 'kt-1', projectId: 'p-1', projectTitle: '诊断交付标准化', objectiveId: 'obj-c1',
      objectiveTitle: '提升 GEO 规模化交付能力', krTitle: '交付 20 份客户诊断报告',
      title: '完成模板校验', assigneeId: 'm-yao', assigneeName: 'Acme 管理员', kind: 'task',
      startDate: '2026-10-15', endDate: '2026-11-05', progress: 60, status: 'blocked',
      overdue: true, overdueDays: 4,
      work: { linkedTasks: 1, tokens: 5e8, cost: 90_000, scoredTasks: 1, avgScore: 82, aCount: 1 },
    }],
    members: [
      { memberId: 'm-yao', personalObjectiveCount: 1, personalProgress: 72, assignedTasks: 2, doneTasks: 1, attentionTasks: 1, linkedDailyTasks: 1, totalDailyTasks: 2, alignedTokens: 5e8, totalTaskTokens: 5.5e8, alignedCost: 90_000, confirmedDigestDays: 8, activeUsageDays: 10 },
      { memberId: 'm-li', personalObjectiveCount: 0, personalProgress: null, assignedTasks: 0, doneTasks: 0, attentionTasks: 0, linkedDailyTasks: 1, totalDailyTasks: 1, alignedTokens: 2e7, totalTaskTokens: 2e7, alignedCost: 4_000, confirmedDigestDays: 2, activeUsageDays: 4 },
    ],
    guidance: [{
      id: 'g-1', severity: 'high', tag: '卡点排雷',
      title: '关键任务「完成模板校验」已受阻且逾期 4 天',
      detail: '执行人 Acme 管理员，当前进度 60%，建议优先疏通阻塞依赖。',
      actionLabel: '处理关键任务', actionTo: `/key-tasks/kt-1?period=${encodeURIComponent(period)}`,
    }],
  };
}

async function install(page) {
  await installFakeApi(page, { signedIn: true });
  await page.route('**/api/collector/sync', route => json(route, { sessions: 0, usageRows: 0, rejected: 0 }));
  await page.route('**/api/digests', route => json(route, { date: '2026-11-09', member: { id: ADMIN_ME.member.id }, digest: null }));
  await page.route('**/api/digests/generate', route => json(route, { digest: { status: 'draft' } }));
  await page.route('**/api/dashboard/hourly**', route => json(route, hourly));
  await page.route('**/api/dashboard/okr**', route => json(route, okrPayload(route.request().url())));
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
  await expect(page.getByRole('img', { name: 'Token 用量趋势' })).toBeVisible();
  await expect(page.getByRole('img', { name: '综合效能仪表盘' })).toBeVisible();
  await expect(page.getByRole('img', { name: '三维效能环' })).toBeVisible();
  await expect(page.getByRole('img', { name: '等价成本拆解瀑布图' })).toBeVisible();
  await expect(page.getByRole('img', { name: '核心效能基准子弹图' })).toBeVisible();
  await expect(page.getByRole('img', { name: '多维效能雷达图' })).toBeVisible();
  await expect(page.getByRole('img', { name: '24 小时活跃分布' })).toBeVisible();
  await expect(page.getByRole('img', { name: '成员多维效能矩阵' })).toBeVisible();
  await expect(page.getByRole('img', { name: '时段热力' })).toBeVisible();
  await expect(page.getByRole('img', { name: '任务树状图' })).toBeVisible();
  await expect(page.getByRole('img', { name: '任务价值趋势' })).toBeVisible();
  await expect(page.getByRole('link', { name: '提升 GEO 规模化交付能力' })).toBeVisible();
  const hero = page.locator('.lumen-hero');
  await expect(hero.locator('.lumen-hero-title')).toHaveCount(0);
  await expect(hero.locator('.lumen-hero-desc')).toHaveCount(0);
  await expect(hero.getByText('公司 OKR 达成度')).toBeVisible();
  await expect(hero.getByText('Token 目标聚焦度')).toBeVisible();
  await expect(page.locator('.okr-dash-summary')).toHaveCount(0);
  await expect(page.getByText('缓存效率 · 平均价值分 · A 级产出率')).toHaveCount(0);
  await expect(page.getByText('按评估保存的等级线统计')).toHaveCount(0);
  await expect(page.getByText('等价成本按计费分项累进至总成本')).toHaveCount(0);
  await expect(page.getByText('关键任务「完成模板校验」已受阻且逾期 4 天')).toBeVisible();
  // 行动指导卡片采用四边等宽 1px 细边框，不使用单侧加粗边形成圆括弧视觉
  const guidanceBorders = await page.locator('.okr-guidance-item').first().evaluate(el => {
    const s = getComputedStyle(el);
    return [s.borderTopWidth, s.borderRightWidth, s.borderBottomWidth, s.borderLeftWidth];
  });
  expect(guidanceBorders).toEqual(['1px', '1px', '1px', '1px']);

  await chart.scrollIntoViewIfNeeded();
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
  await expect(page.getByRole('link', { name: '个人 AI 交付提效' })).toBeVisible();
  await expect(hero.getByText('个人 OKR 达成度')).toBeVisible();
  await expect(hero.locator('.lumen-hero-title')).toHaveCount(0);
  await expect(hero.locator('.lumen-hero-desc')).toHaveCount(0);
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
    await expect(page.locator('.metric', { hasText: '今日完成任务' }).locator('strong')).toHaveText('1项');
    await expect(page.locator('.metric', { hasText: '今日任务总分' }).locator('strong')).toHaveText('9.1分');
    await expect(page.locator('.metric', { hasText: '今日任务总分' })).toContainText('均分 9.1 / 10');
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
    await page.route('**/api/dashboard/okr**', route => { expect(uploaded).toBe(true); requests.push('okr'); return json(route, okrPayload(route.request().url())); });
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
    expect(requests.slice(3).sort()).toEqual(['hourly', 'okr', 'roster', 'summary', 'tasks']);
    await expect(page.getByRole('button', { name: '按小时' })).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByRole('button', { name: '14 天' })).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByRole('button', { name: 'Acme 管理员', exact: true })).toHaveClass(/on/);
    await expect(page.locator('.metric', { hasText: '任务价值总分' }).locator('strong')).toHaveText('9.4分');
    await expect(page.locator('.metric', { hasText: '任务价值总分' })).toContainText('均分 9.4 / 10');
    await expect(page.locator('.metric', { hasText: 'Token 消耗' }).locator('strong')).toHaveText('85.74亿');
  });
}
