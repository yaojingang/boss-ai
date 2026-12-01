import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { describe, expect, it } from 'vitest';
import { AuthContext } from '../src/auth.js';
import { movingAverage, niceMax } from '../src/charts/trend-chart.js';
import { DashboardPage } from '../src/dashboard.js';
import { OverviewPage } from '../src/overview.js';
import { ADMIN_ME, fakeApi } from './fake-api.js';

const dates = (n: number) => Array.from({ length: n }, (_, i) => new Date(Date.UTC(2026, 10, 9 - (n - 1 - i))).toISOString().slice(0, 10));
const row = (scale: number) => ({ input: 1000 * scale, output: 200 * scale, cacheRead: 90_000 * scale, cacheWrite: 100 * scale, total: 91_300 * scale, cost: 20 * scale });
const member = (id: string, name: string, kind: 'human' | 'agent', days: number, scale: number) => ({
  id, name, kind, departmentId: kind === 'human' ? 'dep-1' : null, department: kind === 'human' ? '管理层' : null, totals: row(scale * days), daily: Array.from({ length: days }, () => 91_300 * scale),
  tools: { codex: 80_000 * scale * days, claude_code: 11_300 * scale * days }, topModel: 'gpt-6.1-sol',
  today: { ...row(scale), sessions: 3 * scale, codex: 80_000 * scale, claudeCode: 11_300 * scale },
});
function summary(days: number, members = [member('m-yao', 'Acme 管理员', 'human', days, 2), member('m-agent', '巡检 Agent', 'agent', days, 0)]) {
  return {
    range: { from: dates(days)[0], to: '2026-11-09', dates: dates(days) }, timezone: 'Asia/Shanghai',
    price: { input: 1500, output: 6000, cacheRead: 150, cacheWrite: 1800, sample: true },
    totals: { ...row(2 * days), sessions: 42 },
    daily: dates(days).map(date => ({ date, ...row(2), codex: 160_000, claudeCode: 22_600, sessions: 6 })),
    models: [{ model: 'gpt-6.1-sol', total: 900_000 }, { model: 'claude-opus-5-5', total: 100_000 }],
    members,
    asOf: '2026-11-09T06:42:00Z',
  };
}
const feed = { items: [
  { id: 'k1', memberId: 'm-yao', date: '2026-11-09', title: '后端方案', type: '产品能力', status: 'done', tokens: 900_000, cost: 300, score: 86, grade: 'A' },
  { id: 'k2', memberId: 'm-yao', date: '2026-11-08', title: '采集修复', type: '客户交付', status: 'done', tokens: 400_000, cost: 100, score: 64, grade: 'B' },
  { id: 'k3', memberId: 'm-agent', date: '2026-11-09', title: '巡检', type: null, status: 'doing', tokens: 50_000, cost: 20, score: null, grade: null },
] };
const hourly = { dates: dates(7), hours: [{ date: '2026-11-09', hour: 9, input: 10, output: 1, cacheRead: 900, cacheWrite: 0, total: 911, codex: 911, claudeCode: 0, sessions: 1 }] };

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
});

describe('dashboard page', () => {
  it('uses full statistics for cards and charts while drawing a bounded sample', async () => {
    const stat = { count:2101,scored:2101,scoreSum:147070,a:0,tokens:21010,cost:4202,min:60,max:80,medianTokens:10 };
    fakeApi({
      'GET /api/dashboard':()=>({status:200,body:summary(30)}),
      'GET /api/dashboard/hourly':()=>({status:200,body:hourly}),
      'GET /api/dashboard/tasks':()=>({status:200,body:{items:[{...feed.items[0],tokens:10,cost:2,score:70,grade:'B'}],statistics:{total:stat,days:[{...stat,date:'2026-11-09'}],types:[{...stat,type:'产品能力'}],members:[{...stat,memberId:'m-yao'}],memberDays:[{...stat,memberId:'m-yao',date:'2026-11-09'}],dayTypes:[{date:'2026-11-09',type:'产品能力',count:2101}],grades:[{grade:'B',count:2101,tokens:21010}]}}}),
    });
    renderWith(<DashboardPage />);
    await screen.findByText('2101 项任务 · 他人的私人事务不计入');
    expect(screen.getByText('任务',{selector:'.metric>span'}).closest('.metric')).toHaveTextContent('2101项');
    expect(screen.getByText('平均价值分',{selector:'.metric>span'}).closest('.metric')).toHaveTextContent('70');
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
    expect(calls.slice(before + 3).map(call => call.path).sort()).toEqual(['/api/dashboard?days=7', '/api/dashboard?days=14&members=m-yao', '/api/dashboard/hourly?members=m-yao', '/api/dashboard/tasks?days=14&members=m-yao'].sort());
    expect(screen.getByRole('button', { name: '14 天' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: 'Acme 管理员' })).toHaveClass('on');
    expect(screen.getByRole('button', { name: '按小时' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByText('平均价值分', { selector: '.metric > span' }).closest('.metric')!.querySelector('strong')).toHaveTextContent('95');
  });

  it('keeps charts visible and waits for all resources after partial failures', async () => {
    let failing = false;
    fakeApi({
      'GET /api/dashboard': () => ({ status: 200, body: summary(30) }),
      'GET /api/dashboard/hourly': () => failing ? { status: 500, body: {} } : { status: 200, body: hourly },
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
    const avg = screen.getByText('平均价值分', { selector: '.metric > span' }).closest('.metric')!;
    expect(within(avg as HTMLElement).getByText('75')).toBeInTheDocument();
    const share = screen.getByText('A 级任务占比', { selector: '.metric > span' }).closest('.metric')!;
    expect(within(share as HTMLElement).getByText('50.0%')).toBeInTheDocument();
    expect(screen.getByText('未分类', { selector: '.tt-row span' })).toBeInTheDocument();
    expect(screen.getByText('gpt-6.1-sol', { selector: '.hbar-name' })).toBeInTheDocument();
    const table = screen.getByRole('columnheader', { name: '30 天 Token' }).closest('table')!;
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
    expect(screen.getByText('今日任务').closest('.metric')!.querySelector('strong')).toHaveTextContent('1');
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
});
