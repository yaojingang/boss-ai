import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it } from 'vitest';
import { AuthContext } from '../src/auth.js';
import { TasksPage } from '../src/tasks.js';
import { ADMIN_ME, fakeApi, STAFF_ME } from './fake-api.js';

const task = (id: string, score = 82) => ({ id, date: '2026-11-10', member: ADMIN_ME.member, title: `交付 ${id}`, project: 'boss-ai', type: '产品能力', status: 'done',
  tokens: 50_000, cost: 12, sessions: 2, score, grade: 'A', reason: '已验收', reviewed: false, private: false, edited: false });
const ledger = (updated = false) => ({ range: { from: '2026-11-04', to: '2026-11-10' }, byGrade: { A: updated ? 2 : 1, B: 0, C: 0, D: 0, pending: 0 },
  tokensByGrade: { A: 100_000, B: 0, C: 0, D: 0, pending: 0 }, items: [task(updated ? '最新任务' : '原有任务', updated ? 95 : 82)] });
const today = { date: '2026-11-10', member: ADMIN_ME.member, digest: null };
function page(me = ADMIN_ME) {
  return <AuthContext.Provider value={{ me, signOut: async () => {}, refresh: async () => {} }}><MemoryRouter><TasksPage /></MemoryRouter></AuthContext.Provider>;
}
function install(extra: Parameters<typeof fakeApi>[0] = {}) {
  let updated = false;
  return fakeApi({
    'GET /api/tasks': () => ({ status: 200, body: ledger(updated) }),
    'POST /api/collector/sync': () => ({ status: 200, body: { rejected: 0 } }),
    'GET /api/digests': () => ({ status: 200, body: today }),
    'POST /api/digests/generate': () => { updated = true; return { status: 200, body: {} }; },
    ...extra,
  });
}
const deferred = () => { let finish!: () => void; const promise = new Promise<void>(resolve => { finish = resolve; }); return { promise, finish }; };

describe('tasks refresh', () => {
  it('loads the next server page and clears it when switching grade', async () => {
    const { calls } = install({ 'GET /api/tasks': call => ({ status:200,body: call.path.includes('grade=') ? ledger() : call.path.includes('cursor=') ? { ...ledger(),items:[task('第二页')],nextCursor:null } : { ...ledger(),byGrade:{ A:2,B:0,C:0,D:0,pending:0 },nextCursor:'next' } }) });
    render(page());
    await userEvent.click(await screen.findByRole('button', { name:'显示更多（还有 1 项）' }));
    expect(await screen.findByText('交付 第二页')).toBeInTheDocument();
    expect(screen.getByText('交付 原有任务')).toBeInTheDocument();
    expect(calls.some(call=>call.path.includes('cursor=next'))).toBe(true);
    await userEvent.click(screen.getByRole('button',{name:/A 级/}));
    await waitFor(()=>expect(screen.queryByText('交付 第二页')).not.toBeInTheDocument());
  });
  it('syncs logs and updates the owner’s server-local today before reloading the selected grade and range', async () => {
    const { calls } = install();
    render(page());
    await screen.findByText('交付 原有任务');
    await userEvent.click(screen.getByRole('button', { name: '近 30 天' }));
    await userEvent.click(screen.getByRole('button', { name: /A 级/ }));
    await waitFor(() => expect(screen.getByRole('button', { name: '刷新数据' })).toBeEnabled());
    const before = calls.length;
    await userEvent.click(screen.getByRole('button', { name: '刷新数据' }));
    await screen.findByText('数据已刷新');
    expect(calls.slice(before).map(call => `${call.method} ${call.path}`)).toEqual([
      'POST /api/collector/sync', 'GET /api/digests', 'POST /api/digests/generate', 'GET /api/tasks?days=30', 'GET /api/tasks?days=30&grade=A',
    ]);
    expect(calls.find(call => call.path === '/api/digests/generate')?.body).toEqual({ date: today.date, memberId: ADMIN_ME.member.id });
    expect(screen.getByRole('row', { name: /交付 最新任务/ })).toHaveTextContent('9.5');
    expect(screen.getByText('高价值').closest('.metric')).toHaveTextContent('2项');
    expect(screen.getByRole('button', { name: '近 30 天' })).toHaveClass('on');
    expect(screen.getByRole('button', { name: /A 级/ })).toHaveClass('on');
  });

  it('keeps the old ledger visible and prevents repeat refresh until collection, generation and both reads finish', async () => {
    const { fetchMock, calls } = install();
    render(page());
    await screen.findByText('交付 原有任务');
    await userEvent.click(screen.getByRole('button', { name: /A 级/ }));
    await waitFor(() => expect(screen.getByRole('button', { name: '刷新数据' })).toBeEnabled());
    const sync = deferred(), generate = deferred(), all = deferred(), filtered = deferred();
    const fallback = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => {
      const response = fallback(input, init);
      const path = new URL(String(input), 'http://127.0.0.1').pathname;
      if (path === '/api/collector/sync') await sync.promise;
      if (path === '/api/digests/generate') await generate.promise;
      if (path === '/api/tasks') await (String(input).includes('grade=') ? filtered.promise : all.promise);
      return response;
    });
    const before = calls.length;
    const button = screen.getByRole('button', { name: '刷新数据' });
    await userEvent.click(button);
    await userEvent.click(button);
    expect(calls.slice(before).map(call => call.path)).toEqual(['/api/collector/sync']);
    expect(button).toBeDisabled();
    expect(button).toHaveTextContent('采集并同步中');
    expect(screen.getByText('交付 原有任务')).toBeInTheDocument();
    await act(async () => { sync.finish(); });
    expect(button).toHaveTextContent('更新任务与日报中');
    expect(calls.slice(before)).toHaveLength(3);
    await act(async () => { generate.finish(); });
    expect(button).toHaveTextContent('刷新中');
    await act(async () => { all.finish(); });
    expect(button).toBeDisabled();
    expect(screen.queryByText('数据已刷新')).not.toBeInTheDocument();
    await act(async () => { filtered.finish(); });
    expect(await screen.findByText('数据已刷新')).toBeInTheDocument();
    expect(button).toBeEnabled();
    expect(screen.getByRole('row', { name: /交付 最新任务/ })).toHaveTextContent('9.5');
  });

  it('keeps existing tasks when collection fails and allows retry', async () => {
    let failing = true;
    const { calls } = install({ 'POST /api/collector/sync': () => failing ? { status: 503, body: { error: 'LOCAL_COLLECTOR_FAILED' } } : { status: 200, body: { rejected: 0 } } });
    render(page());
    await screen.findByText('交付 原有任务');
    const before = calls.length;
    await userEvent.click(screen.getByRole('button', { name: '刷新数据' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('日志同步失败');
    expect(calls.slice(before).map(call => call.path)).toEqual(['/api/collector/sync']);
    expect(screen.getByText('交付 原有任务')).toBeInTheDocument();
    failing = false;
    await userEvent.click(screen.getByRole('button', { name: '刷新数据' }));
    expect(await screen.findByText('数据已刷新')).toBeInTheDocument();
  });

  it('reloads uploaded data after generation fails and reports the failure', async () => {
    const { calls } = install({ 'POST /api/digests/generate': () => ({ status: 500, body: {} }) });
    render(page());
    await screen.findByText('交付 原有任务');
    await userEvent.click(screen.getByRole('button', { name: '刷新数据' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('任务与日报更新失败');
    await waitFor(() => expect(screen.getByRole('button', { name: '刷新数据' })).toBeEnabled());
    expect(calls.filter(call => call.path.startsWith('/api/tasks'))).toHaveLength(2);
    expect(screen.queryByText('数据已刷新')).not.toBeInTheDocument();
  });

  it('clears denied cached tasks and permits retry', async () => {
    let denied = false;
    install({
      'GET /api/tasks': () => denied ? { status: 403, body: { error: 'FORBIDDEN' } } : { status: 200, body: ledger() },
      'POST /api/collector/sync': () => { denied = true; return { status: 200, body: { rejected: 0 } }; },
    });
    render(page());
    await screen.findByText('交付 原有任务');
    await userEvent.click(screen.getByRole('button', { name: '刷新数据' }));
    expect(await screen.findByText('刷新失败，请重试')).toBeInTheDocument();
    expect(screen.queryByText('交付 原有任务')).not.toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('任务加载失败');
    expect(screen.getByRole('button', { name: '刷新数据' })).toBeEnabled();
  });

  it('preserves confirmed daily work and rereads the ledger without generation', async () => {
    const { calls } = install({ 'GET /api/digests': () => ({ status: 200, body: { ...today, digest: { status: 'confirmed' } } }) });
    render(page());
    await screen.findByText('交付 原有任务');
    await userEvent.click(screen.getByRole('button', { name: '刷新数据' }));
    await screen.findByText('用量已刷新，已保留确认日报');
    expect(calls.some(call => call.path === '/api/digests/generate')).toBe(false);
    expect(screen.getByText('交付 原有任务')).toBeInTheDocument();
  });

  it('drops old account data and stops the previous collection when the account changes', async () => {
    const { fetchMock, calls } = install();
    const rendered = render(page());
    await screen.findByText('交付 原有任务');
    const gate = deferred();
    const fallback = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => {
      if (String(input).includes('/api/collector/sync')) { await gate.promise; return fallback(input, init); }
      if (String(input).includes('/api/tasks')) return new Response(JSON.stringify({ ...ledger(), items: [] }));
      return fallback(input, init);
    });
    await userEvent.click(screen.getByRole('button', { name: '刷新数据' }));
    rendered.rerender(page(STAFF_ME));
    expect(screen.queryByText('交付 原有任务')).not.toBeInTheDocument();
    await act(async () => { gate.finish(); });
    expect(await screen.findByText('暂无任务')).toBeInTheDocument();
    expect(calls.some(call => call.path === '/api/digests')).toBe(false);
  });

  it('ignores delayed responses for a previous time range', async () => {
    const { fetchMock } = install();
    const gate = deferred();
    const fallback = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => {
      if (String(input).includes('days=30')) return new Response(JSON.stringify(ledger(true)));
      const response = fallback(input, init);
      if (String(input).includes('days=7')) await gate.promise;
      return response;
    });
    render(page());
    await userEvent.click(screen.getByRole('button', { name: '近 30 天' }));
    await screen.findByText('交付 最新任务');
    await act(async () => { gate.finish(); });
    expect(screen.getByRole('button', { name: '近 30 天' })).toHaveClass('on');
    expect(screen.queryByText('交付 原有任务')).not.toBeInTheDocument();
    expect(within(screen.getByText('任务台账').closest('section')!).getAllByRole('row')).toHaveLength(2);
  });

  it('switches to monthly mode and renders per-member monthly total scores with drill-down', async () => {
    const monthlyLedger = {
      range: { from: '2026-11-01', to: '2026-11-10', month: '2026-11' },
      byGrade: { A: 2, B: 1, C: 0, D: 0, pending: 0 },
      tokensByGrade: { A: 100_000, B: 20_000, C: 0, D: 0, pending: 0 },
      summary: { count: 3, doneCount: 3, doingCount: 0, doneScored: 3, doneScoreSum: 225, doneScoreSum10: 22.5, avgScore10: 7.5, doneA: 2, privateCount: 0, excludedAdminCount: 0 },
      memberTotals: [{
        memberId: ADMIN_ME.member.id, name: 'Acme 管理员', kind: 'human', department: '管理层',
        count: 3, doneCount: 3, doingCount: 0, doneScored: 3, doneScoreSum: 225, doneScoreSum10: 22.5, avgScore10: 7.5, doneA: 2,
        tokens: 120_000, cost: 36, topProjects: [{ project: 'boss-ai', doneCount: 3, doneScoreSum10: 22.5 }],
      }],
      projects: [{ project: 'boss-ai', count: 3, doneCount: 3, doneScoreSum10: 22.5 }],
      items: [task('月度交付', 85)],
      nextCursor: null,
    };
    const { calls } = install({ 'GET /api/tasks': () => ({ status: 200, body: monthlyLedger }) });
    render(page());
    await screen.findByText('交付 月度交付');
    await userEvent.click(screen.getByRole('button', { name: '按月' }));
    expect(calls.some(call => call.path.includes('month='))).toBe(true);
    await userEvent.click(screen.getByRole('button', { name: '人员总分汇总' }));
    expect(await screen.findByText('22.5 分')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: '看明细' }));
    expect(calls.some(call => call.path.includes(`member=${ADMIN_ME.member.id}`))).toBe(true);
  });

  it('never strands the user when memberKind filters down to zero members on the summary tab', async () => {
    const twoMembers = {
      range: { from: '2026-11-04', to: '2026-11-10' },
      byGrade: { A: 2, B: 0, C: 0, D: 0, pending: 0 },
      tokensByGrade: { A: 100_000, B: 0, C: 0, D: 0, pending: 0 },
      summary: { count: 2, doneCount: 2, doingCount: 0, doneScored: 2, doneScoreSum: 170, doneScoreSum10: 17, avgScore10: 8.5, doneA: 2, privateCount: 0, excludedAdminCount: 0 },
      memberTotals: [
        { memberId: ADMIN_ME.member.id, name: 'Acme 管理员', kind: 'human', department: '管理层', count: 1, doneCount: 1, doingCount: 0, doneScored: 1, doneScoreSum: 85, doneScoreSum10: 8.5, avgScore10: 8.5, doneA: 1, tokens: 50_000, cost: 15, topProjects: [] },
        { memberId: 'member-2', name: '李明', kind: 'human', department: '研发', count: 1, doneCount: 1, doingCount: 0, doneScored: 1, doneScoreSum: 85, doneScoreSum10: 8.5, avgScore10: 8.5, doneA: 1, tokens: 50_000, cost: 15, topProjects: [] },
      ],
      projects: [{ project: 'boss-ai', count: 2, doneCount: 2, doneScoreSum10: 17 }],
      items: [task('人类任务', 85)],
      nextCursor: null,
    };
    const emptyAgents = {
      range: { from: '2026-11-04', to: '2026-11-10' },
      byGrade: { A: 0, B: 0, C: 0, D: 0, pending: 0 },
      tokensByGrade: { A: 0, B: 0, C: 0, D: 0, pending: 0 },
      summary: { count: 0, doneCount: 0, doingCount: 0, doneScored: 0, doneScoreSum: 0, doneScoreSum10: 0, avgScore10: null, doneA: 0, privateCount: 0, excludedAdminCount: 0 },
      memberTotals: [],
      projects: [],
      items: [],
      nextCursor: null,
    };
    install({
      'GET /api/tasks': call => ({ status: 200, body: call.path.includes('memberKind=agent') ? emptyAgents : twoMembers }),
    });
    render(page());
    await screen.findByText('交付 人类任务');
    await userEvent.click(screen.getByRole('button', { name: '人员总分汇总' }));
    await userEvent.click(screen.getByRole('button', { name: '仅 Agent' }));
    expect(await screen.findByText('当前筛选条件下暂无成员汇总记录')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '全部成员' })).toBeVisible();
    await userEvent.click(screen.getByRole('button', { name: '全部成员' }));
    expect(await screen.findByText('李明')).toBeInTheDocument();
  });
});
