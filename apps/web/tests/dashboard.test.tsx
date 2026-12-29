import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';
import { AuthContext } from '../src/auth.js';
import { movingAverage, niceMax, TrendChart } from '../src/charts/trend-chart.js';
import {
  buildCostWaterfall,
  buildEfficiencyBenchmarks,
  buildExecutiveDiagnosis,
  buildMemberPanorama,
  buildPeriodSlope,
  buildTaskVisuals,
} from '../src/dashboard-insights.js';
import { DashboardPage } from '../src/dashboard.js';
import { OverviewPage } from '../src/overview.js';
import { ADMIN_ME, fakeApi, STAFF_ME } from './fake-api.js';

const dates = (n: number) => Array.from({ length: n }, (_, i) => new Date(Date.UTC(2026, 10, 9 - (n - 1 - i))).toISOString().slice(0, 10));
const row = (scale: number) => ({ input: 1000 * scale, output: 200 * scale, cacheRead: 90_000 * scale, cacheWrite: 100 * scale, total: 91_300 * scale, cost: 20 * scale });
const member = (id: string, name: string, kind: 'human' | 'agent', days: number, scale: number) => ({
  id, name, kind, departmentId: kind === 'human' ? 'dep-1' : null, department: kind === 'human' ? '管理层' : null, totals: row(scale * days), daily: Array.from({ length: days }, () => 91_300 * scale),
  tools: { codex: 80_000 * scale * days, claude_code: 11_300 * scale * days }, topModel: 'gpt-6.1-sol',
  today: { ...row(scale), sessions: 3 * scale, codex: 80_000 * scale, claudeCode: 11_300 * scale },
  digest: null as 'draft' | 'confirmed' | null,
});
function summary(days: number, members = [member('m-yao', 'Acme 管理员', 'human', days, 2), member('m-agent', '巡检 Agent', 'agent', days, 0)]) {
  return {
    range: { from: dates(days)[0]!, to: '2026-11-09', dates: dates(days) }, timezone: 'Asia/Shanghai',
    price: { input: 1500, output: 6000, cacheRead: 150, cacheWrite: 1800, sample: true },
    totals: { ...row(2 * days), sessions: 42 },
    daily: dates(days).map(date => ({ date, ...row(2), codex: 160_000, claudeCode: 22_600, sessions: 6 })),
    models: [{ model: 'gpt-6.1-sol', total: 900_000 }, { model: 'claude-opus-5-5', total: 100_000 }],
    members,
    asOf: '2026-11-09T06:42:00Z',
  };
}
const feed = { items: [
  { id: 'k1', memberId: 'm-yao', date: '2026-11-09', title: '后端方案', type: '产品能力', status: 'done' as const, tokens: 900_000, cost: 300, score: 86, grade: 'A' as const },
  { id: 'k2', memberId: 'm-yao', date: '2026-11-08', title: '采集修复', type: '客户交付', status: 'done' as const, tokens: 400_000, cost: 100, score: 64, grade: 'B' as const },
  { id: 'k3', memberId: 'm-agent', date: '2026-11-09', title: '巡检', type: null, status: 'doing' as const, tokens: 50_000, cost: 20, score: null, grade: null },
] };
const hourly = { dates: dates(7), hours: [{ date: '2026-11-09', hour: 9, input: 10, output: 1, cacheRead: 900, cacheWrite: 0, total: 911, codex: 911, claudeCode: 0, sessions: 1 }] };
const okrCompany = {
  scope: 'company' as const,
  scopeLabel: '公司整体 OKR 视角',
  targetMember: null,
  period: '2026 Q4',
  currentPeriod: '2026 Q4',
  today: '2026-11-09',
  periodRange: { start: '2026-10-01', end: '2026-12-31', elapsedPct: 43 },
  range: { from: '2026-10-11', to: '2026-11-09', days: 30 as const },
  kpis: {
    objectiveCount: 1, krCount: 1, avgProgress: 40, progressGap: -3, projectCount: 1,
    activeKeyTasks: 2, doneKeyTasks: 1, attentionCount: 1,
    totalDailyTasks: 3, alignedDailyTasks: 2, unlinkedDailyTasks: 1,
    otherPeriodAlignedTasks: 0, otherPeriodAlignedTokens: 0, otherPeriodAlignedCost: 0,
    totalTaskTokens: 1_350_000, alignedTokens: 900_000, unlinkedTokens: 450_000,
    alignedCost: 300, unlinkedCost: 120, totalUsageTokens: 5_478_000,
    alignedAvgScore: 86, unlinkedAvgScore: 64, alignedAShare: 100,
    activeMemberDays: 10, digestMemberDays: 8, confirmedDigestMemberDays: 6,
  },
  objectives: [{
    id: 'obj-c1', title: '提升 GEO 规模化交付能力', level: 'company' as const,
    departmentId: null, departmentName: null, ownerId: 'm-yao', ownerName: 'Acme 管理员',
    status: 'active' as const, health: 'normal' as const, progress: 40,
    alignedParent: null, alignedChildCount: 1, projectCount: 1, executionProgress: 60, attentionCount: 0,
    work: { linkedTasks: 2, tokens: 900_000, cost: 300, scoredTasks: 1, avgScore: 86, aCount: 1 },
    keyResults: [{
      id: 'kr-c1', objectiveId: 'obj-c1', title: '季度交付 20 份客户诊断报告',
      ownerId: 'm-yao', ownerName: 'Acme 管理员', mode: 'up' as const, unit: '份',
      baseline: 0, target: 20, current: 8, progress: 40, health: 'normal' as const, updatedDate: '2026-11-09',
      projectCount: 1, executionProgress: 60, activeTaskCount: 2, doneTaskCount: 1, attentionCount: 0,
      work: { linkedTasks: 2, tokens: 900_000, cost: 300, scoredTasks: 1, avgScore: 86, aCount: 1 },
    }],
  }],
  supportingObjectives: [],
  keyTasks: [{
    id: 'kt-1', projectId: 'p-1', projectTitle: '诊断交付标准化', objectiveId: 'obj-c1',
    objectiveTitle: '提升 GEO 规模化交付能力', krTitle: '季度交付 20 份客户诊断报告',
    title: '完成模板校验', assigneeId: 'm-yao', assigneeName: 'Acme 管理员', kind: 'task' as const,
    startDate: '2026-10-15', endDate: '2026-11-05', progress: 60, status: 'blocked' as const,
    overdue: true, overdueDays: 4,
    work: { linkedTasks: 1, tokens: 900_000, cost: 300, scoredTasks: 1, avgScore: 86, aCount: 1 },
  }],
  members: [
    { memberId: 'm-yao', personalObjectiveCount: 1, personalProgress: 75, assignedTasks: 2, doneTasks: 1, attentionTasks: 1, linkedDailyTasks: 2, totalDailyTasks: 2, alignedTokens: 900_000, totalTaskTokens: 1_300_000, alignedCost: 300, confirmedDigestDays: 6, activeUsageDays: 10 },
    { memberId: 'm-agent', personalObjectiveCount: 0, personalProgress: null, assignedTasks: 0, doneTasks: 0, attentionTasks: 0, linkedDailyTasks: 0, totalDailyTasks: 1, alignedTokens: 0, totalTaskTokens: 50_000, alignedCost: 0, confirmedDigestDays: 0, activeUsageDays: 0 },
  ],
  guidance: [{
    id: 'g-1', severity: 'high' as const, tag: '卡点排雷',
    title: '关键任务「完成模板校验」已受阻且逾期 4 天',
    detail: '执行人 Acme 管理员，当前进度 60%，建议优先疏通阻塞依赖。',
    actionLabel: '处理关键任务', actionTo: '/key-tasks/kt-1?period=2026%20Q4',
  }],
};
const okrPersonal = {
  ...okrCompany,
  scope: 'personal' as const,
  scopeLabel: '个人 OKR 视角 · Acme 管理员',
  targetMember: { id: 'm-yao', name: 'Acme 管理员', kind: 'human' as const },
  kpis: { ...okrCompany.kpis, avgProgress: 75, progressGap: 32 },
  objectives: [{
    ...okrCompany.objectives[0]!,
    id: 'obj-p1', title: '提升个人 AI 工程效率', level: 'personal' as const, progress: 75,
    alignedParent: { objectiveId: 'obj-c1', objectiveTitle: '提升 GEO 规模化交付能力', krId: 'kr-c1', krTitle: '季度交付 20 份客户诊断报告' },
  }],
};

function renderWith(page: React.ReactElement) {
  return render(
    <AuthContext.Provider value={{ me: ADMIN_ME, signOut: async () => {}, refresh: async () => {} }}>
      <MemoryRouter initialEntries={['/']}><Routes><Route path="/" element={page} /><Route path="/digest" element={<Where />} /></Routes></MemoryRouter>
    </AuthContext.Provider>,
  );
}

function Where() {
  const location = useLocation();
  return <div>到达 {location.pathname}{location.search}</div>;
}

describe('chart helpers', () => {
  it('computes moving averages and nice axis maxima', () => {
    expect(movingAverage([1, 2, 3, 4], 2)).toEqual([null, 1.5, 2.5, 3.5]);
    expect([niceMax(0), niceMax(1.7), niceMax(23), niceMax(420), niceMax(7_100)]).toEqual([1, 2, 25, 500, 10_000]);
  });

  it('computes audited real-data formulas without sample bias or magic constants', () => {
    const s = summary(7);
    // 7 天切分为前 3 天 vs 后 4 天：必须按日均而非总和对比，同日均下变化率应为 0.0%
    const diag = buildExecutiveDiagnosis(s, 7, feed.items.map(t => ({ ...t, memberName: '', type: t.type ?? '未分类' })));
    expect(diag.summaryText).toContain('后半程日均 Token 较前半程持平');
    expect(diag.badge.label).toBe('B · 良好'); // 综合效能分 74 -> B

    // 效能基准全部基于真实全量口径（评估覆盖率、高价值 Token 占比），不依赖截断样本 status
    const baseStat = { count: 10, scored: 8, scoreSum: 640, a: 4, tokens: 1000, cost: 2000, min: 50, max: 95, medianTokens: 100, doneCount: 10, doingCount: 0, doneScored: 8, doneScoreSum: 640, doneCost: 2000, doneA: 4, privateCount: 0, excludedAdminCount: 0 };
    const fullStats = {
      total: baseStat,
      days: [],
      types: [{ ...baseStat, type: '自定义专项' }],
      projects: [{ ...baseStat, project: 'boss-ai' }],
      members: [],
      memberDays: [],
      memberProjects: [],
      dayTypes: [],
      grades: [
        { grade: 'A' as const, count: 4, tokens: 500 },
        { grade: 'B' as const, count: 2, tokens: 250 },
        { grade: 'C' as const, count: 2, tokens: 150 },
        { grade: 'pending' as const, count: 2, tokens: 100 },
      ],
    };
    const eff = buildEfficiencyBenchmarks(s, [], fullStats);
    expect(eff.bullets.map(b => b.name)).toEqual(['缓存命中率', '平均价值分', 'A 级任务占比', '评估覆盖率', '高价值 Token 占比']);
    expect(eff.bullets.find(b => b.name === '评估覆盖率')?.value).toBeCloseTo(80, 1);
    expect(eff.bullets.find(b => b.name === '高价值 Token 占比')?.value).toBeCloseTo((750 / 900) * 100, 1);
    expect(eff.radarAxes.map(a => a.name)).toEqual(['缓存命中率', '平均价值分', 'A 级占比', '评估覆盖率', '高价值 Token', '成员活跃率']);

    // 自定义任务类型不被静默丢弃
    const visuals = buildTaskVisuals([], fullStats);
    expect(visuals.rangeRows.some(r => r.name === '自定义专项')).toBe(true);
    expect(visuals.roseSlices.some(r => r.name === '自定义专项')).toBe(true);

    // 成本瀑布图分项严格汇总对齐 summary.totals.cost
    const wf = buildCostWaterfall(s);
    expect(wf.total).toBe(s.totals.cost);
    expect(Math.round(wf.steps.reduce((acc, step) => acc + step.value, 0))).toBe(s.totals.cost);

    // 斜率图按真实变化幅度呈现可见斜率
    const slope = buildPeriodSlope(s, []);
    expect(slope.rows.length).toBeGreaterThanOrEqual(4);

    // 全部 6 项达标时雷达图给出正向达标标题而非误报缺口
    const allPassStats = {
      ...fullStats,
      total: { ...fullStats.total, count: 10, scored: 10, scoreSum: 860, a: 6 },
      grades: [{ grade: 'A' as const, count: 6, tokens: 800 }, { grade: 'B' as const, count: 4, tokens: 200 }],
    };
    const allPassSummary = summary(7, [member('m-yao', 'Acme 管理员', 'human', 7, 2)]);
    expect(buildEfficiencyBenchmarks(allPassSummary, [], allPassStats).radarHeadline).toBe('6 项全量效能指标均已达标');

    // 单成员视图下成员矩阵使用个人快照标题，不提示「相对最高成员」
    const singlePanorama = buildMemberPanorama(allPassSummary, 7, [], allPassStats);
    expect(singlePanorama.matrixHeadline).toBe('Acme 管理员 6 维效能快照');
    expect(singlePanorama.matrixRows[0]!.cells[0]!.tip).not.toContain('相对最高成员');

    // TrendChart 在 stackbars keys 为空时不崩溃
    const { container } = render(
      <TrendChart
        label="空堆叠"
        labels={['11/09']}
        panes={[{ title: '类型', h: 60, fmt: String, series: [{ kind: 'stackbars', keys: [] }] }]}
        tipRows={() => ['11/09']}
      />,
    );
    expect(container.querySelector('svg[aria-label="空堆叠"]')).toBeInTheDocument();
  });
});

describe('dashboard page', () => {
  it('uses full statistics for cards and charts while drawing a bounded sample', async () => {
    const stat = { count:2101,scored:2101,scoreSum:147070,a:0,tokens:21010,cost:4202,min:60,max:80,medianTokens:10,doneCount:2101,doingCount:0,doneScored:2101,doneScoreSum:147070,doneCost:4202,doneA:0,privateCount:0,excludedAdminCount:0 };
    fakeApi({
      'GET /api/dashboard':()=>({status:200,body:summary(30)}),
      'GET /api/dashboard/hourly':()=>({status:200,body:hourly}),
      'GET /api/dashboard/okr':()=>({status:200,body:okrCompany}),
      'GET /api/dashboard/tasks':()=>({status:200,body:{items:[{...feed.items[0],tokens:10,cost:2,score:70,grade:'B'}],statistics:{total:stat,days:[{...stat,date:'2026-11-09'}],types:[{...stat,type:'产品能力'}],projects:[{...stat,project:'boss-ai'}],members:[{...stat,memberId:'m-yao'}],memberDays:[{...stat,memberId:'m-yao',date:'2026-11-09'}],memberProjects:[{...stat,memberId:'m-yao',project:'boss-ai'}],dayTypes:[{date:'2026-11-09',type:'产品能力',count:2101,doneCount:2101,doneScoreSum:147070}],grades:[{grade:'B',count:2101,tokens:21010}]}}}),
    });
    renderWith(<DashboardPage />);
    await screen.findByText(/2101 项已完成工作任务 · 总分 14,707 分/);
    expect(screen.getByText('已完成任务',{selector:'.metric>span'}).closest('.metric')).toHaveTextContent('2101项');
    expect(screen.getByText('任务价值总分',{selector:'.metric>span'}).closest('.metric')).toHaveTextContent('14,707分');
    expect(screen.getByText('任务价值总分',{selector:'.metric>span'}).closest('.metric')).toHaveTextContent('均分 7 / 10');
    expect(screen.getByRole('img',{name:'已评估任务'})).toHaveTextContent('2101 项');
    expect(screen.getByText(/展示 1 \/ 2101 项/)).toBeInTheDocument();
    expect(screen.getByRole('img',{name:'任务树状图'})).toHaveTextContent('其他 2100 项');
    expect(screen.getByRole('row',{name:/Acme 管理员.*¥/})).toHaveTextContent('2101');
  });
  it('keeps a way to clear a member filter when refresh removes that member from the roster', async () => {
    let refreshed = false;
    fakeApi({
      'GET /api/dashboard': call => refreshed && call.path.includes('members=') ? { status: 404, body: {} }
        : { status: 200, body: summary(30, refreshed ? [member('m-agent', '巡检 Agent', 'agent', 30, 0)] : undefined) },
      'GET /api/dashboard/hourly': () => ({ status: 200, body: hourly }),
      'GET /api/dashboard/tasks': () => ({ status: 200, body: feed }),
      'GET /api/dashboard/okr': call => refreshed && call.path.includes('members=') ? { status: 404, body: {} } : { status: 200, body: call.path.includes('members=') ? okrPersonal : okrCompany },
      'POST /api/collector/sync': () => { refreshed = true; return { status: 200, body: { rejected: 0 } }; },
      'GET /api/digests': () => ({ status: 200, body: { date: '2026-11-09', member: { id: ADMIN_ME.member.id }, digest: { status: 'confirmed' } } }),
    });
    renderWith(<DashboardPage />);
    await userEvent.click(await screen.findByRole('button', { name: 'Acme 管理员' }));
    await waitFor(() => expect(screen.getByRole('button', { name: '刷新数据' })).toBeEnabled());
    await userEvent.click(screen.getByRole('button', { name: '刷新数据' }));
    await screen.findByText('刷新失败，请重试');
    await userEvent.click(screen.getByRole('button', { name: '全部成员' }));
    expect(await screen.findByRole('img', { name: 'Token 用量趋势' })).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('collects and updates daily work before refreshing every filtered dashboard resource', async () => {
    let updated = false;
    const { calls } = fakeApi({
      'POST /api/collector/sync': () => ({ status: 200, body: { rejected: 0 } }),
      'GET /api/digests': () => ({ status: 200, body: { date: '2026-11-09', member: { id: ADMIN_ME.member.id }, digest: null } }),
      'POST /api/digests/generate': () => { updated = true; return { status: 200, body: {} }; },
      'GET /api/dashboard': call => ({ status: 200, body: summary(call.path.includes('days=14') ? 14 : call.path.includes('days=30') ? 30 : 7) }),
      'GET /api/dashboard/hourly': () => ({ status: 200, body: hourly }),
      'GET /api/dashboard/okr': call => ({ status: 200, body: call.path.includes('members=') ? okrPersonal : okrCompany }),
      'GET /api/dashboard/tasks': () => ({ status: 200, body: updated ? { items: [{ ...feed.items[0], score: 95 }] } : feed }),
    });
    renderWith(<DashboardPage />);
    await userEvent.click(await screen.findByRole('button', { name: 'Acme 管理员' }));
    await userEvent.click(screen.getByRole('button', { name: '14 天' }));
    await screen.findByRole('img', { name: 'Token 用量趋势' });
    await userEvent.click(screen.getByRole('button', { name: '按小时' }));
    const before = calls.length;
    await userEvent.click(screen.getByRole('button', { name: '刷新数据' }));
    expect(await screen.findByText('数据已刷新')).toBeInTheDocument();
    expect(calls.slice(before, before + 3).map(call => [call.method, call.path])).toEqual([
      ['POST', '/api/collector/sync'], ['GET', '/api/digests'], ['POST', '/api/digests/generate'],
    ]);
    expect(calls.find(call => call.path === '/api/digests/generate')?.body).toEqual({ date: '2026-11-09', memberId: ADMIN_ME.member.id });
    expect(calls.slice(before + 3).map(call => call.path).sort()).toEqual(['/api/dashboard?days=7', '/api/dashboard?days=14&members=m-yao', '/api/dashboard/hourly?members=m-yao', '/api/dashboard/okr?days=14&members=m-yao', '/api/dashboard/tasks?days=14&members=m-yao'].sort());
    expect(screen.getByRole('button', { name: '14 天' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: 'Acme 管理员' })).toHaveClass('on');
    expect(screen.getByRole('button', { name: '按小时' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByText('任务价值总分', { selector: '.metric > span' }).closest('.metric')!.querySelector('strong')).toHaveTextContent('9.5分');
  });

  it('keeps charts visible and waits for all resources after partial failures', async () => {
    let failing = false;
    fakeApi({
      'GET /api/dashboard': () => ({ status: 200, body: summary(30) }),
      'GET /api/dashboard/hourly': () => failing ? { status: 500, body: {} } : { status: 200, body: hourly },
      'GET /api/dashboard/okr': () => ({ status: 200, body: okrCompany }),
      'GET /api/dashboard/tasks': () => ({ status: 200, body: feed }),
      'POST /api/collector/sync': () => ({ status: 200, body: { rejected: 0 } }),
      'GET /api/digests': () => ({ status: 200, body: { date: '2026-11-09', member: { id: ADMIN_ME.member.id }, digest: null } }),
      'POST /api/digests/generate': () => ({ status: 200, body: {} }),
    });
    renderWith(<DashboardPage />);
    await screen.findByRole('img', { name: 'Token 用量趋势' });
    failing = true;
    await userEvent.click(screen.getByRole('button', { name: '刷新数据' }));
    expect(await screen.findByText('刷新失败，请重试')).toBeInTheDocument();
    expect(screen.getByRole('img', { name: 'Token 用量趋势' })).toBeInTheDocument();
    expect(screen.queryByText('数据已刷新')).not.toBeInTheDocument();
    failing = false;
    await userEvent.click(screen.getByRole('button', { name: '刷新数据' }));
    expect(await screen.findByText('数据已刷新')).toBeInTheDocument();
  });

  it('clears retained charts when permission is denied after refresh', async () => {
    let denied = false;
    fakeApi({
      'GET /api/dashboard': () => denied ? { status: 403, body: {} } : { status: 200, body: summary(30) },
      'GET /api/dashboard/hourly': () => denied ? { status: 403, body: {} } : { status: 200, body: hourly },
      'GET /api/dashboard/okr': () => denied ? { status: 403, body: {} } : { status: 200, body: okrCompany },
      'GET /api/dashboard/tasks': () => denied ? { status: 403, body: {} } : { status: 200, body: feed },
      'POST /api/collector/sync': () => ({ status: 200, body: { rejected: 0 } }),
      'GET /api/digests': () => ({ status: 200, body: { date: '2026-11-09', member: { id: ADMIN_ME.member.id }, digest: { status: 'confirmed' } } }),
    });
    renderWith(<DashboardPage />);
    await screen.findByRole('img', { name: 'Token 用量趋势' });
    denied = true;
    await userEvent.click(screen.getByRole('button', { name: '刷新数据' }));
    await screen.findByText('刷新失败，请重试');
    expect(screen.queryByRole('img', { name: 'Token 用量趋势' })).not.toBeInTheDocument();
    expect(screen.queryByRole('img', { name: '时段热力' })).not.toBeInTheDocument();
  });

  it('stops generation when the login account changes in another tab', async () => {
    const { calls } = fakeApi({
      'GET /api/dashboard': () => ({ status: 200, body: summary(30) }),
      'GET /api/dashboard/hourly': () => ({ status: 200, body: hourly }),
      'GET /api/dashboard/okr': () => ({ status: 200, body: okrCompany }),
      'GET /api/dashboard/tasks': () => ({ status: 200, body: feed }),
      'POST /api/collector/sync': () => ({ status: 200, body: { rejected: 0 } }),
      'GET /api/digests': () => ({ status: 200, body: { date: '2026-11-09', member: { id: 'other' }, digest: null } }),
    });
    renderWith(<DashboardPage />);
    await screen.findByRole('img', { name: 'Token 用量趋势' });
    await userEvent.click(screen.getByRole('button', { name: '刷新数据' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('登录账号已变更');
    expect(calls.some(call => call.path === '/api/digests/generate')).toBe(false);
  });

  function api() {
    return fakeApi({
      'GET /api/dashboard?days=7': () => ({ status: 200, body: summary(7) }),
      'GET /api/dashboard?days=30': () => ({ status: 200, body: summary(30) }),
      'GET /api/dashboard?days=14': () => ({ status: 200, body: summary(14) }),
      'GET /api/dashboard?days=30&members=m-yao': () => ({ status: 200, body: summary(30, [member('m-yao', 'Acme 管理员', 'human', 30, 2)]) }),
      'GET /api/dashboard?days=14&members=m-yao': () => ({ status: 200, body: summary(14, [member('m-yao', 'Acme 管理员', 'human', 14, 2)]) }),
      'GET /api/dashboard/hourly': () => ({ status: 200, body: hourly }),
      'GET /api/dashboard/hourly?members=m-yao': () => ({ status: 200, body: hourly }),
      'GET /api/dashboard/okr': call => ({ status: 200, body: call.path.includes('members=m-yao') ? okrPersonal : okrCompany }),
      'GET /api/dashboard/tasks': () => ({ status: 200, body: feed }),
    });
  }

  it('renders usage and task modules from real data', async () => {
    api();
    renderWith(<DashboardPage />);
    expect(await screen.findByRole('img', { name: 'Token 用量趋势' })).toBeInTheDocument();
    for (const name of ['AI 工具构成趋势', '等价成本趋势', '成员趋势', '时段热力']) expect(screen.getByRole('img', { name })).toBeInTheDocument();
    const metric = screen.getByText('Token 消耗').closest('.metric')!;
    expect(metric.querySelector('strong')).toHaveTextContent('547.8万');
    expect(screen.getByText('全部成员 · Claude Code + Codex · 近 30 天，按日')).toBeInTheDocument();
    expect(screen.getByText('今日 · 截至 14:42')).toBeInTheDocument();
    expect(await screen.findByRole('img', { name: '任务价值趋势' })).toBeInTheDocument();
    for (const name of ['任务树状图', '价值与消耗']) expect(screen.getByRole('img', { name })).toBeInTheDocument();
    const avg = screen.getByText('任务价值总分', { selector: '.metric > span' }).closest('.metric')!;
    expect(within(avg as HTMLElement).getByText('15')).toBeInTheDocument();
    expect(within(avg as HTMLElement).getByText('均分 7.5 / 10')).toBeInTheDocument();
    const share = screen.getByText('A 级任务占比', { selector: '.metric > span' }).closest('.metric')!;
    expect(within(share as HTMLElement).getByText('50.0%')).toBeInTheDocument();
    expect(screen.getByText('未分类', { selector: '.tt-row span' })).toBeInTheDocument();
    expect(screen.getByText('gpt-6.1-sol', { selector: '.hbar-name' })).toBeInTheDocument();
    const table = screen.getByRole('columnheader', { name: '近 30 天 Token' }).closest('table')!;
    expect(within(table).getByText('巡检 Agent')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '导出' })).toBeDisabled();
  });

  it('filters by member and range and shows the hourly view', async () => {
    const calls = api().calls;
    renderWith(<DashboardPage />);
    await userEvent.click(await screen.findByRole('button', { name: 'Acme 管理员' }));
    expect(calls.map(call => call.path)).toContain('/api/dashboard?days=30&members=m-yao');
    expect(calls.map(call => call.path)).toContain('/api/dashboard/hourly?members=m-yao');
    await userEvent.click(screen.getByRole('button', { name: '14 天' }));
    expect(calls.map(call => call.path)).toContain('/api/dashboard?days=14&members=m-yao');
    await userEvent.click(await screen.findByRole('button', { name: '按小时' }));
    expect(await screen.findByText('Acme 管理员 · Claude Code + Codex · 近 7 天，按小时')).toBeInTheDocument();
    expect(screen.getByText('近 7 天分时汇总')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /6 小时均值/ })).toHaveAttribute('aria-pressed', 'true');
    await userEvent.click(screen.getByRole('button', { name: /6 小时均值/ }));
    expect(screen.getByRole('button', { name: /6 小时均值/ })).toHaveAttribute('aria-pressed', 'false');
  });

  it('shows a tooltip with every indicator when hovering a trend column', async () => {
    api();
    renderWith(<DashboardPage />);
    const chart = await screen.findByRole('img', { name: 'Token 用量趋势' });
    const column = chart.querySelector('.col')!;
    fireEvent.mouseMove(column);
    const tip = screen.getByRole('tooltip', { hidden: true });
    expect(tip.textContent).toContain('总 Token');
    expect(tip.textContent).toContain('缓存命中率');
  });

  it('renders the upgraded Lumen analytics visualizations from real data', async () => {
    api();
    renderWith(<DashboardPage />);
    expect(await screen.findByRole('img', { name: '综合效能仪表盘' })).toBeInTheDocument();
    for (const name of [
      '三维效能环',
      '等价成本拆解瀑布图',
      '前后半程趋势对比',
      '区间偏离分布',
      '任务质量百格图',
      '核心效能基准子弹图',
      '多维效能雷达图',
      '任务类型价值分区间',
      '任务类型投入玫瑰图',
      '24 小时活跃分布',
      '星期活跃节奏',
      '成员多维效能矩阵',
      '今日与日均对比',
    ]) {
      expect(screen.getByRole('img', { name })).toBeInTheDocument();
    }
    const sectionNav = screen.getByRole('navigation', { name: '看板分区导航' });
    expect(within(sectionNav).getByRole('link', { name: /综合概览/ })).toBeInTheDocument();
    expect(within(sectionNav).getByRole('link', { name: /目标与指导/ })).toBeInTheDocument();
    expect(within(sectionNav).getByRole('link', { name: /核心趋势/ })).toBeInTheDocument();
    expect(within(sectionNav).getByRole('link', { name: /成员全景/ })).toBeInTheDocument();
  });

  it('integrates company OKR in team view and switches to personal OKR when selecting a member or quarter', async () => {
    const { calls } = api();
    renderWith(<DashboardPage />);
    expect(await screen.findByRole('link', { name: '提升 GEO 规模化交付能力' })).toBeInTheDocument();
    expect(screen.getByText('公司 OKR 达成度')).toBeInTheDocument();
    expect(screen.getByText('Token 目标聚焦度')).toBeInTheDocument();
    expect(screen.getByText('关键任务「完成模板校验」已受阻且逾期 4 天')).toBeInTheDocument();
    // 成员对比表展示个人 OKR 达成度与目标聚焦度
    const memberRow = screen.getByRole('row', { name: /Acme 管理员.*¥/ });
    expect(memberRow).toHaveTextContent('75%');
    expect(memberRow).toHaveTextContent('69%');

    // 点击成员后切换为个人 OKR 视角
    await userEvent.click(screen.getByRole('button', { name: 'Acme 管理员' }));
    expect(await screen.findByRole('link', { name: '提升个人 AI 工程效率' })).toHaveAttribute('href', '/okr/objectives/obj-p1?period=2026%20Q4');
    expect(screen.getByText('个人 OKR 达成度')).toBeInTheDocument();
    expect(calls.map(c => c.path)).toContain('/api/dashboard/okr?days=30&members=m-yao');

    // 切换 OKR 季度应触发带 period 参数的新请求
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'OKR 季度' }), '2026 Q3');
    expect(calls.some(c => c.path.includes('/api/dashboard/okr') && c.path.includes('period=2026%20Q3'))).toBe(true);

    // 未关联 OKR 横幅按钮应跳转至关键任务页（而非无关联入口的 /tasks）
    expect(screen.getByRole('link', { name: /去关键任务关联/ })).toHaveAttribute('href', '/key-tasks?period=2026%20Q4');
  });

  it('fuses OKR core KPIs into the top hero and omits verbose hero copy and overview card subtitles in both team and member views', async () => {
    api();
    const { container } = renderWith(<DashboardPage />);
    expect(await screen.findByRole('img', { name: '综合效能仪表盘' })).toBeInTheDocument();

    const checkCleanOverview = (okrLabel: string) => {
      const hero = container.querySelector('.lumen-hero') as HTMLElement;
      expect(hero).toBeInTheDocument();
      // 顶部不再渲染冗长结论标题、总结段落和「结论」标签
      expect(hero.querySelector('.lumen-hero-title')).toBeNull();
      expect(hero.querySelector('.lumen-hero-desc')).toBeNull();
      // 顶部融合 OKR 核心指标与 AI 投入产出核心指标
      for (const label of [okrLabel, 'Token 目标聚焦度', '目标对齐成本', '任务目标对齐率', '关键任务推进', '日报日志沉淀', 'Token 消耗', '等价成本', '已完成任务', '任务价值总分', 'A 级任务占比', '单任务成本']) {
        expect(within(hero).getByText(label)).toBeInTheDocument();
      }
      // 01 目标与指导区不重复渲染顶部已融合的 6 项汇总卡片
      expect(container.querySelector('.okr-dash-summary')).toBeNull();
      // 概览三联图去掉冗余副标题，仅保留结论标题与口径提示
      expect(screen.queryByText('缓存效率 · 平均价值分 · A 级产出率')).not.toBeInTheDocument();
      expect(screen.queryByText('按评估保存的等级线统计')).not.toBeInTheDocument();
      expect(screen.queryByText('等价成本按计费分项累进至总成本')).not.toBeInTheDocument();
    };

    checkCleanOverview('公司 OKR 达成度');

    // 切换到个人成员视图，同样去掉冗长文字并切换为个人 OKR 核心指标
    await userEvent.click(screen.getByRole('button', { name: 'Acme 管理员' }));
    await screen.findByText('个人 OKR 达成度');
    checkCleanOverview('个人 OKR 达成度');
  });

  it('reconciles unaligned OKR tokens in the allocation donut and renders Agent execution view without personal OKR prompt', async () => {
    const okrAgent = {
      ...okrPersonal,
      scopeLabel: 'Agent 执行视角 · 巡检 Agent',
      targetMember: { id: 'm-agent', name: '巡检 Agent', kind: 'agent' as const },
      kpis: {
        ...okrPersonal.kpis,
        objectiveCount: 0, krCount: 0, avgProgress: null, progressGap: null,
        activeKeyTasks: 2, doneKeyTasks: 1, attentionCount: 0,
        totalTaskTokens: 1_000_000, alignedTokens: 600_000, unlinkedTokens: 250_000,
        otherPeriodAlignedTasks: 1, otherPeriodAlignedTokens: 150_000, otherPeriodAlignedCost: 50,
      },
      objectives: [],
      supportingObjectives: okrCompany.objectives,
      guidance: [],
    };
    fakeApi({
      'GET /api/dashboard': () => ({ status: 200, body: summary(30, [member('m-agent', '巡检 Agent', 'agent', 30, 1)]) }),
      'GET /api/dashboard/hourly': () => ({ status: 200, body: hourly }),
      'GET /api/dashboard/tasks': () => ({ status: 200, body: feed }),
      'GET /api/dashboard/okr': () => ({ status: 200, body: okrAgent }),
    });
    renderWith(<DashboardPage />);
    expect(await screen.findByText('Agent 任务完成率')).toBeInTheDocument();
    expect(screen.getByText(/不单独设立个人 OKR/)).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: '前往创建 OKR' })).not.toBeInTheDocument();
    // 环图同时展示 参与的公司/团队 OKR、其他季度 OKR、未关联 OKR，严格 100% 对账
    expect(screen.getByText('参与的公司/团队 OKR')).toBeInTheDocument();
    expect(screen.getByText('其他季度 OKR')).toBeInTheDocument();
    expect(screen.getByText('未关联 OKR', { selector: '.donut-legend span' })).toBeInTheDocument();
  });

  it('reports a failed load', async () => {
    fakeApi({ 'GET /api/dashboard?days=7': () => ({ status: 200, body: summary(7) }), 'GET /api/dashboard?days=30': () => ({ status: 500, body: {} }) });
    renderWith(<DashboardPage />);
    expect(await screen.findByRole('alert')).toHaveTextContent('看板数据加载失败');
  });
});

const push = { memberDigest: { time: '23:30', enabled: true }, teamDigest: { time: '09:00', enabled: true }, delivery: 'not_connected' };
const extra = (attention: unknown[] = [], members = [{ id: 'm-yao', connected: true, lastSyncAt: '2026-11-09T06:00:00Z' }, { id: 'm-agent', connected: false, lastSyncAt: null }]) =>
  ({ status: 200, body: { date: '2026-11-09', push, members, attention } });

function overviewApi(routes: Parameters<typeof fakeApi>[0]) {
  return fakeApi({
    'GET /api/digests': () => ({ status: 200, body: { date: '2026-11-09', member: { id: ADMIN_ME.member.id }, digest: null } }),
    'POST /api/digests/generate': () => ({ status: 200, body: {} }),
    ...routes,
  });
}

describe('overview page', () => {
  it.each(['/api/collector/sync', '/api/digests'])('stops follow-up generation after leaving the page during %s', async pendingPath => {
    const { fetchMock } = overviewApi({
      'POST /api/collector/sync': () => ({ status: 200, body: { rejected: 0 } }),
      'GET /api/dashboard?days=7': () => ({ status: 200, body: summary(7) }),
      'GET /api/dashboard/tasks?days=7': () => ({ status: 200, body: feed }),
      'GET /api/overview': () => extra(),
    });
    const page = renderWith(<OverviewPage />);
    await screen.findByText('今天没有需要关注的事项');
    const original = fetchMock.getMockImplementation()!;
    let finish!: (response: Response) => void;
    fetchMock.mockImplementation((input, init) => String(input) === pendingPath ? new Promise(resolve => { finish = resolve; }) : original(input, init));
    await userEvent.click(screen.getByRole('button', { name: '刷新数据' }));
    const count = fetchMock.mock.calls.length;
    page.unmount();
    await act(async () => { finish(new Response(JSON.stringify({ rejected: 0, date: '2026-11-09', member: { id: ADMIN_ME.member.id }, digest: null }))); });
    expect(fetchMock).toHaveBeenCalledTimes(count);
  });

  it('does not generate for an account that changed in another tab', async () => {
    const { calls } = overviewApi({
      'POST /api/collector/sync': () => ({ status: 200, body: { rejected: 0 } }),
      'GET /api/digests': () => ({ status: 200, body: { date: '2026-11-09', member: { id: 'other-account' }, digest: null } }),
      'GET /api/dashboard?days=7': () => ({ status: 200, body: summary(7) }),
      'GET /api/dashboard/tasks?days=7': () => ({ status: 200, body: feed }),
      'GET /api/overview': () => extra(),
    });
    renderWith(<OverviewPage />);
    await screen.findByText('今天没有需要关注的事项');
    await userEvent.click(screen.getByRole('button', { name: '刷新数据' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('登录账号已变更');
    expect(calls.some(call => call.path === '/api/digests/generate')).toBe(false);
    expect(calls.filter(call => call.path === '/api/dashboard?days=7')).toHaveLength(1);
  });

  it('uses the server’s current business date after collection and waits for generation', async () => {
    const { calls, fetchMock } = overviewApi({
      'POST /api/collector/sync': () => ({ status: 200, body: { rejected: 0 } }),
      'GET /api/digests': () => ({ status: 200, body: { date: '2026-11-10', member: { id: ADMIN_ME.member.id }, digest: { status: 'draft' } } }),
      'GET /api/dashboard?days=7': () => ({ status: 200, body: summary(7) }),
      'GET /api/dashboard/tasks?days=7': () => ({ status: 200, body: feed }),
      'GET /api/overview': () => extra(),
    });
    renderWith(<OverviewPage />);
    await screen.findByText('今天没有需要关注的事项');
    const original = fetchMock.getMockImplementation()!;
    let finish!: (response: Response) => void;
    let generatedBody: unknown;
    fetchMock.mockImplementation((input, init) => {
      if (String(input) !== '/api/digests/generate') return original(input, init);
      generatedBody = JSON.parse(String(init?.body));
      return new Promise(resolve => { finish = resolve; });
    });
    const button = screen.getByRole('button', { name: '刷新数据' });
    await userEvent.click(button);
    expect(button).toHaveTextContent('更新任务与日报中');
    expect(button).toBeDisabled();
    expect(generatedBody).toEqual({ date: '2026-11-10', memberId: ADMIN_ME.member.id });
    expect(calls.map(call => call.path)).toEqual(['/api/dashboard?days=7', '/api/dashboard/tasks?days=7', '/api/overview', '/api/collector/sync', '/api/digests']);
    await userEvent.click(button);
    expect(fetchMock).toHaveBeenCalledTimes(6);
    finish(new Response(JSON.stringify({ digest: { status: 'draft' } })));
    expect(await screen.findByText('数据已刷新')).toBeInTheDocument();
    expect(button).toBeEnabled();
  });

  it('keeps confirmed digests and refreshes the latest usage', async () => {
    const { calls } = overviewApi({
      'POST /api/collector/sync': () => ({ status: 200, body: { rejected: 0 } }),
      'GET /api/digests': () => ({ status: 200, body: { date: '2026-11-09', member: { id: ADMIN_ME.member.id }, digest: { status: 'confirmed' } } }),
      'GET /api/dashboard?days=7': () => ({ status: 200, body: summary(7) }),
      'GET /api/dashboard/tasks?days=7': () => ({ status: 200, body: feed }),
      'GET /api/overview': () => extra(),
    });
    renderWith(<OverviewPage />);
    await screen.findByText('今天没有需要关注的事项');
    await userEvent.click(screen.getByRole('button', { name: '刷新数据' }));
    expect(await screen.findByText('用量已刷新，已保留确认日报')).toBeInTheDocument();
    expect(calls.some(call => call.path === '/api/digests/generate')).toBe(false);
    expect(calls.filter(call => call.path === '/api/dashboard?days=7')).toHaveLength(2);
  });

  it('acknowledges a digest confirmed between reading and generation', async () => {
    overviewApi({
      'POST /api/collector/sync': () => ({ status: 200, body: { rejected: 0 } }),
      'POST /api/digests/generate': () => ({ status: 200, body: { digest: { status: 'confirmed' } } }),
      'GET /api/dashboard?days=7': () => ({ status: 200, body: summary(7) }),
      'GET /api/dashboard/tasks?days=7': () => ({ status: 200, body: feed }),
      'GET /api/overview': () => extra(),
    });
    renderWith(<OverviewPage />);
    await screen.findByText('今天没有需要关注的事项');
    await userEvent.click(screen.getByRole('button', { name: '刷新数据' }));
    expect(await screen.findByText('用量已刷新，已保留确认日报')).toBeInTheDocument();
    expect(screen.queryByText('数据已刷新')).not.toBeInTheDocument();
  });

  it.each([['GET /api/digests', 'INTERNAL_ERROR'], ['POST /api/digests/generate', 'INTERNAL_ERROR'], ['POST /api/digests/generate', 'RATE_LIMITED']])('reloads uploaded usage and allows retrying after %s fails with %s', async (endpoint, code) => {
    let fail = true;
    const { calls } = overviewApi({
      'POST /api/collector/sync': () => ({ status: 200, body: { rejected: 0 } }),
      'GET /api/dashboard?days=7': () => ({ status: 200, body: summary(7) }),
      'GET /api/dashboard/tasks?days=7': () => ({ status: 200, body: feed }),
      'GET /api/overview': () => extra(),
      [endpoint]: () => fail ? { status: 500, body: { error: code } } : { status: 200, body: { date: '2026-11-09', member: { id: ADMIN_ME.member.id }, digest: null } },
    });
    renderWith(<OverviewPage />);
    await screen.findByText('今天没有需要关注的事项');
    const button = screen.getByRole('button', { name: '刷新数据' });
    await userEvent.click(button);
    expect(await screen.findByRole('alert')).toHaveTextContent(code === 'RATE_LIMITED' ? '生成过于频繁' : '任务与日报更新失败');
    await waitFor(() => expect(button).toBeEnabled());
    expect(calls.filter(call => call.path === '/api/dashboard?days=7')).toHaveLength(2);
    expect(screen.queryByText('数据已刷新')).not.toBeInTheDocument();
    fail = false;
    await userEvent.click(button);
    expect(await screen.findByText('数据已刷新')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('refreshes all overview resources and displays the new values', async () => {
    let updated = false;
    const { calls } = overviewApi({
      'POST /api/collector/sync': () => ({ status: 200, body: { sessions: 2, usageRows: 3, rejected: 0 } }),
      'POST /api/digests/generate': () => { updated = true; return { status: 200, body: {} }; },
      'GET /api/dashboard?days=7': () => ({ status: 200, body: summary(7, updated ? [member('m-yao', 'Acme 管理员', 'human', 7, 3)] : undefined) }),
      'GET /api/dashboard/tasks?days=7': () => ({ status: 200, body: updated ? { items: [feed.items[0]] } : feed }),
      'GET /api/overview': () => extra(updated ? [{ kind: 'pending', count: 5 }] : []),
    });
    renderWith(<OverviewPage />);
    await screen.findByText('今天没有需要关注的事项');
    await userEvent.click(screen.getByRole('button', { name: '刷新数据' }));
    expect(await screen.findByText('数据已刷新')).toBeInTheDocument();
    expect(screen.getByText('今日团队 Token').closest('.metric')!.querySelector('strong')).toHaveTextContent('27.4万');
    expect(screen.getByText('今日完成任务').closest('.metric')!.querySelector('strong')).toHaveTextContent('1项');
    expect(screen.getByText('5 项任务待评估')).toBeInTheDocument();
    expect(screen.queryByText('巡检 Agent')).not.toBeInTheDocument();
    for (const path of ['/api/dashboard?days=7', '/api/dashboard/tasks?days=7', '/api/overview']) {
      expect(calls.filter(call => call.path === path)).toHaveLength(2);
    }
    expect(calls.filter(call => call.method === 'POST').map(call => call.path)).toEqual(['/api/collector/sync', '/api/digests/generate']);
    expect(calls.find(call => call.path === '/api/digests/generate')?.body).toEqual({ date: '2026-11-09', memberId: ADMIN_ME.member.id });
  });

  it('disables refresh until every resource settles and prevents repeated requests', async () => {
    const { fetchMock } = overviewApi({
      'GET /api/dashboard?days=7': () => ({ status: 200, body: summary(7) }),
      'GET /api/dashboard/tasks?days=7': () => ({ status: 200, body: feed }),
      'GET /api/overview': () => extra(),
    });
    renderWith(<OverviewPage />);
    expect(screen.getByRole('button', { name: '刷新数据' })).toBeDisabled();
    await screen.findByText('今天没有需要关注的事项');
    const pending: (() => void)[] = [];
    fetchMock.mockImplementation(input => String(input).startsWith('/api/digests') ? Promise.resolve(new Response(JSON.stringify({ date: '2026-11-09', member: { id: ADMIN_ME.member.id }, digest: null }))) : String(input) === '/api/collector/sync' ? Promise.resolve(new Response(JSON.stringify({ sessions: 0, usageRows: 0, rejected: 0 }))) : new Promise<Response>(resolve => {
      const body = String(input) === '/api/dashboard?days=7' ? summary(7)
        : String(input) === '/api/dashboard/tasks?days=7' ? feed : extra().body;
      pending.push(() => resolve(new Response(JSON.stringify(body), { status: 200 })));
    }));
    const button = screen.getByRole('button', { name: '刷新数据' });
    await userEvent.click(button);
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute('aria-busy', 'true');
    expect(button).toHaveTextContent('刷新中');
    await userEvent.click(button);
    expect(pending).toHaveLength(3);
    pending[0]!();
    pending[1]!();
    await screen.findByText('Acme 管理员');
    expect(button).toBeDisabled();
    expect(screen.queryByText('数据已刷新')).not.toBeInTheDocument();
    pending[2]!();
    await waitFor(() => expect(button).toBeEnabled());
    expect(screen.getByText('数据已刷新')).toBeInTheDocument();
  });

  it('reports partial failures and retries failed loads without claiming success', async () => {
    let failed = true;
    const { calls } = overviewApi({
      'POST /api/collector/sync': () => ({ status: 200, body: { sessions: 0, usageRows: 0, rejected: 0 } }),
      'GET /api/dashboard?days=7': () => ({ status: 200, body: summary(7) }),
      'GET /api/dashboard/tasks?days=7': () => failed ? { status: 500, body: {} } : { status: 200, body: feed },
      'GET /api/overview': () => extra(),
    });
    renderWith(<OverviewPage />);
    expect(await screen.findByRole('alert')).toHaveTextContent('任务数据加载失败');
    const button = screen.getByRole('button', { name: '刷新数据' });
    await userEvent.click(button);
    expect(await screen.findByText('刷新失败，请重试')).toBeInTheDocument();
    expect(button).toBeEnabled();
    expect(screen.queryByText('数据已刷新')).not.toBeInTheDocument();
    failed = false;
    await userEvent.click(button);
    expect(await screen.findByText('数据已刷新')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    for (const path of ['/api/dashboard?days=7', '/api/dashboard/tasks?days=7', '/api/overview']) {
      expect(calls.filter(call => call.path === path)).toHaveLength(3);
    }
  });

  it('waits for local collection before reading dashboard data', async () => {
    const { calls, fetchMock } = overviewApi({
      'GET /api/dashboard?days=7': () => ({ status: 200, body: summary(7) }),
      'GET /api/dashboard/tasks?days=7': () => ({ status: 200, body: feed }),
      'GET /api/overview': () => extra(),
    });
    renderWith(<OverviewPage />);
    await screen.findByText('今天没有需要关注的事项');
    let finish!: (response: Response) => void;
    fetchMock.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const button = screen.getByRole('button', { name: '刷新数据' });
    await userEvent.click(button);
    expect(button).toHaveTextContent('采集并同步中');
    expect(button).toBeDisabled();
    expect(screen.getByText('Acme 管理员')).toBeInTheDocument();
    expect(calls).toHaveLength(3);
    await userEvent.click(button);
    expect(fetchMock).toHaveBeenCalledTimes(4);
    finish(new Response(JSON.stringify({ sessions: 2, usageRows: 3, rejected: 0 })));
    expect(await screen.findByText('数据已刷新')).toBeInTheDocument();
    expect(calls).toHaveLength(8);
  });

  it.each([
    ['LOCAL_COLLECTOR_NOT_CONFIGURED', '本机采集未启用'],
    ['LOCAL_COLLECTOR_BUSY', '采集器正在同步'],
    ['NOT_FOUND', '当前账号未绑定本机采集器'],
    ['LOCAL_COLLECTOR_FAILED', '日志同步失败'],
  ])('shows a collection failure for %s without claiming refreshed data', async (code, message) => {
    const { calls } = overviewApi({
      'GET /api/dashboard?days=7': () => ({ status: 200, body: summary(7) }),
      'GET /api/dashboard/tasks?days=7': () => ({ status: 200, body: feed }),
      'GET /api/overview': () => extra(),
      'POST /api/collector/sync': () => ({ status: 409, body: { error: code } }),
    });
    renderWith(<OverviewPage />);
    await screen.findByText('今天没有需要关注的事项');
    await userEvent.click(screen.getByRole('button', { name: '刷新数据' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(message);
    expect(screen.getByRole('button', { name: '刷新数据' })).toBeEnabled();
    expect(screen.queryByText('数据已刷新')).not.toBeInTheDocument();
    expect(calls.filter(call => call.method === 'GET')).toHaveLength(3);
  });

  it('shows partial upload failures while reloading accepted data', async () => {
    overviewApi({
      'GET /api/dashboard?days=7': () => ({ status: 200, body: summary(7) }),
      'GET /api/dashboard/tasks?days=7': () => ({ status: 200, body: feed }),
      'GET /api/overview': () => extra(),
      'POST /api/collector/sync': () => ({ status: 200, body: { sessions: 2, usageRows: 3, rejected: 1 } }),
    });
    renderWith(<OverviewPage />);
    await screen.findByText('今天没有需要关注的事项');
    await userEvent.click(screen.getByRole('button', { name: '刷新数据' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('部分日志同步失败');
    await waitFor(() => expect(screen.getByRole('button', { name: '刷新数据' })).toBeEnabled());
    expect(screen.queryByText('数据已刷新')).not.toBeInTheDocument();
  });

  it('shows today’s members, the 7-day chart and pending task metrics', async () => {
    overviewApi({ 'GET /api/dashboard?days=7': () => ({ status: 200, body: summary(7) }), 'GET /api/overview': () => extra() });
    renderWith(<OverviewPage />);
    const active = (await screen.findByText('活跃成员')).closest('.metric')!;
    expect(within(active as HTMLElement).getByText('1')).toBeInTheDocument();
    expect(within(active as HTMLElement).getByText('人 1 · Agent 1')).toBeInTheDocument();
    const yao = screen.getByText('Acme 管理员').closest('tr')!;
    expect(within(yao).getByText('Codex · Claude Code')).toBeInTheDocument();
    expect(within(yao).getByText('管理层')).toBeInTheDocument();
    const agent = screen.getByText('巡检 Agent').closest('tr')!;
    expect(within(agent).getByText('Agent 员工')).toBeInTheDocument();
    expect(screen.queryByText('就绪')).not.toBeInTheDocument();
    expect(screen.getByRole('img', { name: '近 7 天 Token' }).querySelectorAll('rect')).toHaveLength(21);
    expect(within(agent).getByText('未接入')).toBeInTheDocument();
    const pushMetric = screen.getByText('日报推送').closest('.metric')!;
    expect(pushMetric.querySelector('strong')).toHaveTextContent('23:30未接通');
    expect(within(pushMetric as HTMLElement).getByText('团队汇总次日 09:00')).toBeInTheDocument();
    expect(await screen.findByText('今天没有需要关注的事项')).toBeInTheDocument();
    await userEvent.click(agent);
    expect(await screen.findByText('到达 /digest?member=m-agent')).toBeInTheDocument();
  });

  it('opens the signed-in member’s own digest without a member parameter', async () => {
    overviewApi({ 'GET /api/dashboard?days=7': () => ({ status: 200, body: summary(7, [member(ADMIN_ME.member.id, ADMIN_ME.member.name, 'human', 7, 1)]) }), 'GET /api/overview': () => extra() });
    renderWith(<OverviewPage />);
    await userEvent.click((await screen.findByText(ADMIN_ME.member.name)).closest('tr')!);
    expect(await screen.findByText('到达 /digest')).toBeInTheDocument();
  });
  it('lists attention items with the prototype’s tags and wording', async () => {
    overviewApi({
      'GET /api/dashboard?days=7': () => ({ status: 200, body: summary(7) }),
      'GET /api/overview': () => extra([
        { kind: 'collector', memberId: 'm-sales', name: '销售员工', hours: 48, lastSyncAt: '2026-11-07T08:00:00Z' },
        { kind: 'subagent', memberId: 'm-yao', name: 'Acme 管理员', project: 'GEOFlow', share: 0.62, subShare: 0.91 },
        { kind: 'cache', share: 0.981 },
        { kind: 'pending', count: 3 },
      ]),
    });
    renderWith(<OverviewPage />);
    const panel = (await screen.findByText('需要关注')).closest('.panel') as HTMLElement;
    expect(await within(panel).findByText('4')).toBeInTheDocument();
    expect(within(panel).getAllByText(/^(风险|成本|口径|评估)$/).map(tag => tag.textContent)).toEqual(['风险', '成本', '口径', '评估']);
    expect(within(panel).getByText('销售员工的采集器 48 小时未同步')).toBeInTheDocument();
    expect(within(panel).getByText('最近同步 11-07 16:00，今天的用量与日报可能不完整。')).toBeInTheDocument();
    expect(within(panel).getByText('GEOFlow 子 Agent 会话偏多')).toBeInTheDocument();
    expect(within(panel).getByText('今天 GEOFlow 占Acme 管理员 Token 的 62%，其中子 Agent 线程占 91%，多为无用户指令的自动执行。')).toBeInTheDocument();
    expect(within(panel).getByText('缓存读取占 98%')).toBeInTheDocument();
    expect(within(panel).getByText('3 项任务待评估')).toBeInTheDocument();
  });

  it('keeps the member table when the attention request fails', async () => {
    overviewApi({ 'GET /api/dashboard?days=7': () => ({ status: 200, body: summary(7) }), 'GET /api/overview': () => ({ status: 500, body: {} }) });
    renderWith(<OverviewPage />);
    expect(await screen.findByText('需要关注事项加载失败，请稍后重试')).toBeInTheDocument();
    expect(screen.getByText('Acme 管理员')).toBeInTheDocument();
  });

  it('uses distinct keys when a member has multiple gateway discrepancies across models', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    overviewApi({
      'GET /api/dashboard?days=7': () => ({ status: 200, body: summary(7) }),
      'GET /api/overview': () => extra([
        { kind: 'gateway', memberId: 'm-yao', name: 'Acme 管理员', date: '2026-11-09', model: 'gpt-5', difference: '1200' },
        { kind: 'gateway', memberId: 'm-yao', name: 'Acme 管理员', date: '2026-11-09', model: 'claude-sonnet', difference: '800' },
      ]),
    });
    renderWith(<OverviewPage />);
    expect(await screen.findByText(/gpt-5/)).toBeInTheDocument();
    expect(screen.getByText(/claude-sonnet/)).toBeInTheDocument();
    expect(errorSpy.mock.calls.flat().join(' ')).not.toContain('same key');
    errorSpy.mockRestore();
  });

  it('switches between analytics and team overview tabs in DashboardPage for team users and hides the tab for employees', async () => {
    const { calls } = fakeApi({
      'GET /api/dashboard': () => ({ status: 200, body: summary(30) }),
      'GET /api/dashboard/hourly': () => ({ status: 200, body: hourly }),
      'GET /api/dashboard/okr': () => ({ status: 200, body: okrCompany }),
      'GET /api/dashboard/tasks': () => ({ status: 200, body: feed }),
      'GET /api/overview': () => extra(),
    });
    const { unmount } = render(
      <AuthContext.Provider value={{ me: ADMIN_ME, signOut: async () => {}, refresh: async () => {} }}>
        <MemoryRouter initialEntries={['/dashboard']}>
          <Routes><Route path="/dashboard" element={<DashboardPage />} /><Route path="/digest" element={<Where />} /></Routes>
        </MemoryRouter>
      </AuthContext.Provider>,
    );
    const tabs = screen.getByRole('tablist', { name: '数据看板视图' });
    expect(within(tabs).getByRole('tab', { name: '数据分析' })).toHaveAttribute('aria-selected', 'true');
    expect(within(tabs).getByRole('tab', { name: '团队总览' })).toHaveAttribute('aria-selected', 'false');
    expect(calls.some(call => call.path === '/api/overview')).toBe(false);

    await userEvent.click(within(tabs).getByRole('tab', { name: '团队总览' }));
    expect(within(tabs).getByRole('tab', { name: '团队总览' })).toHaveAttribute('aria-selected', 'true');
    expect(await screen.findByText('今日团队 Token')).toBeInTheDocument();
    expect(calls.some(call => call.path === '/api/overview')).toBe(true);

    await userEvent.click(within(tabs).getByRole('tab', { name: '数据分析' }));
    expect(within(tabs).getByRole('tab', { name: '数据分析' })).toHaveAttribute('aria-selected', 'true');
    expect(await screen.findByRole('heading', { level: 2, name: '综合概览' })).toBeInTheDocument();
    unmount();

    const staffCalls = fakeApi({
      'GET /api/dashboard': () => ({ status: 200, body: summary(30) }),
      'GET /api/dashboard/hourly': () => ({ status: 200, body: hourly }),
      'GET /api/dashboard/okr': () => ({ status: 200, body: okrPersonal }),
      'GET /api/dashboard/tasks': () => ({ status: 200, body: feed }),
      'GET /api/overview': () => ({ status: 403, body: {} }),
    }).calls;
    render(
      <AuthContext.Provider value={{ me: STAFF_ME, signOut: async () => {}, refresh: async () => {} }}>
        <MemoryRouter initialEntries={['/dashboard?tab=overview']}>
          <Routes><Route path="/dashboard" element={<DashboardPage />} /></Routes>
        </MemoryRouter>
      </AuthContext.Provider>,
    );
    expect(screen.queryByRole('tablist', { name: '数据看板视图' })).not.toBeInTheDocument();
    expect(await screen.findByRole('heading', { level: 2, name: '综合概览' })).toBeInTheDocument();
    expect(staffCalls.some(call => call.path === '/api/overview')).toBe(false);
  });
});
