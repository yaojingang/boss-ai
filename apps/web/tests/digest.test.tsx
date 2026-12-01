import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it } from 'vitest';
import { AuthContext } from '../src/auth.js';
import { DigestPage } from '../src/digest.js';
import { TasksPage } from '../src/tasks.js';
import { ADMIN_ME, fakeApi, STAFF_ME } from './fake-api.js';

const usage = { input: 1000, output: 200, cacheRead: 98_000, cacheWrite: 800, total: 100_000, cost: 25, codex: 90_000, claudeCode: 10_000, sessions: 5, humanSessions: 2, subAgentSessions: 3, projects: [{ project: 'boss-ai', total: 100_000 }], hours: Array.from({ length: 24 }, (_, h) => (h === 10 ? 100_000 : 0)) };
const task = (id: string, extra: Record<string, unknown> = {}) => ({
  id, date: '2026-11-09', member: { id: 'm-admin', name: 'Acme 管理员' }, title: `任务 ${id}`, project: 'boss-ai', type: '产品能力', status: 'done',
  tokens: 50_000, cost: 12, sessions: 2, score: 82, grade: 'A', reason: '形成方案', reviewed: false, private: false, edited: false, ...extra,
});
const digest = (status: 'draft' | 'confirmed') => ({ status, summary: '今天完成后端方案。', todo: { done: [{ text: '完成方案', tag: 'boss-ai' }], doing: [], next: [{ text: '开始开发', tag: '' }] }, source: 'llm', generatedAt: '2026-11-09T13:00:00Z', confirmedAt: null, edited: false });
const view = (extra: Record<string, unknown> = {}) => ({
  member: { id: 'm-admin', name: 'Acme 管理员', department: '管理层' }, date: '2026-11-09', digestDates: ['2026-11-07'], asOf: '2026-11-09T06:42:00Z', push: { memberDigest: { time: '23:30', enabled: true }, teamDigest: { time: '09:00', enabled: true }, delivery: 'not_connected' }, dates: ['2026-11-03', '2026-11-04', '2026-11-05', '2026-11-06', '2026-11-07', '2026-11-08', '2026-11-09'],
  digest: digest('draft'), tasks: [task('t1'), task('t2', { score: null, grade: null, reason: null, type: null })], hiddenPrivate: 0, usage, canEdit: true, canReview: false, ...extra,
});

function renderPage(page: React.ReactElement, me = ADMIN_ME, path = '/digest') {
  return render(
    <AuthContext.Provider value={{ me, signOut: async () => {}, refresh: async () => {} }}>
      <MemoryRouter initialEntries={[path]}>{page}</MemoryRouter>
    </AuthContext.Provider>,
  );
}

function digestApi(routes: Parameters<typeof fakeApi>[0]) {
  return fakeApi({ 'POST /api/collector/sync': () => ({ status: 200, body: { rejected: 0 } }), ...routes });
}

describe('digest page', () => {
  it('syncs local logs before updating the displayed day’s tasks, scores and digest', async () => {
    let uploaded = false;
    const { calls } = digestApi({
      'POST /api/collector/sync': () => { uploaded = true; return { status: 200, body: { rejected: 0 } }; },
      'GET /api/digests': () => ({ status: 200, body: view({ usage: { ...usage, sessions: uploaded ? 9 : 5 } }) }),
      'POST /api/digests/generate': () => ({ status: 200, body: view({ usage: { ...usage, sessions: 9 }, digest: { ...digest('draft'), summary: '最新日志已整理。' }, tasks: [task('new', { score: 93 })] }) }),
    });
    renderPage(<DigestPage />, ADMIN_ME, '/digest?date=2026-11-09');
    await screen.findByText('完成方案');
    await userEvent.click(screen.getByRole('button', { name: '刷新数据' }));
    expect(await screen.findByText('数据已刷新')).toBeInTheDocument();
    expect(calls.map(call => [call.method, call.path])).toEqual([
      ['GET', '/api/digests?date=2026-11-09'], ['POST', '/api/collector/sync'],
      ['GET', '/api/digests?date=2026-11-09'], ['POST', '/api/digests/generate'],
    ]);
    expect(calls.at(-1)?.body).toEqual({ date: '2026-11-09', memberId: ADMIN_ME.member.id });
    expect(screen.getByText('最新日志已整理。')).toBeInTheDocument();
    expect(within(screen.getByText('会话').closest('.metric') as HTMLElement).getByText('9')).toBeInTheDocument();
    expect(within(screen.getByText('平均价值分').closest('.metric') as HTMLElement).getByText('93')).toBeInTheDocument();
  });

  it.each([
    ['LOCAL_COLLECTOR_NOT_CONFIGURED', '本机采集未启用'],
    ['LOCAL_COLLECTOR_BUSY', '采集器正在同步'],
    ['NOT_FOUND', '当前账号未绑定本机采集器'],
    ['LOCAL_COLLECTOR_FAILED', '日志同步失败'],
  ])('keeps the current report when collection fails with %s', async (code, message) => {
    const { calls } = digestApi({
      'GET /api/digests': () => ({ status: 200, body: view() }),
      'POST /api/collector/sync': () => ({ status: 409, body: { error: code } }),
    });
    renderPage(<DigestPage />);
    await screen.findByText('完成方案');
    await userEvent.click(screen.getByRole('button', { name: '刷新数据' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(message);
    expect(screen.getByText('完成方案')).toBeInTheDocument();
    expect(calls.map(call => call.method)).toEqual(['GET', 'POST']);
    expect(screen.getByRole('button', { name: '刷新数据' })).toBeEnabled();
    expect(screen.queryByText('数据已刷新')).not.toBeInTheDocument();
  });

  it('shows partial upload failures after refreshing accepted data', async () => {
    digestApi({
      'POST /api/collector/sync': () => ({ status: 200, body: { rejected: 1 } }),
      'GET /api/digests': () => ({ status: 200, body: view() }),
      'POST /api/digests/generate': () => ({ status: 200, body: view({ digest: { ...digest('draft'), summary: '成功上传的日志已更新。' } }) }),
    });
    renderPage(<DigestPage />);
    await screen.findByText('完成方案');
    await userEvent.click(screen.getByRole('button', { name: '刷新数据' }));
    expect(await screen.findByText('成功上传的日志已更新。')).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('部分日志同步失败');
    expect(screen.queryByText('数据已刷新')).not.toBeInTheDocument();
  });

  it('shows newly uploaded usage if generation fails', async () => {
    let uploaded = false;
    digestApi({
      'POST /api/collector/sync': () => { uploaded = true; return { status: 200, body: { rejected: 0 } }; },
      'GET /api/digests': () => ({ status: 200, body: view({ usage: { ...usage, sessions: uploaded ? 11 : 5 } }) }),
      'POST /api/digests/generate': () => ({ status: 500, body: {} }),
    });
    renderPage(<DigestPage />);
    await screen.findByText('完成方案');
    await userEvent.click(screen.getByRole('button', { name: '刷新数据' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('刷新失败');
    expect(within(screen.getByText('会话').closest('.metric') as HTMLElement).getByText('11')).toBeInTheDocument();
    expect(screen.getByText('完成方案')).toBeInTheDocument();
  });

  it('stops after leaving the page during collection', async () => {
    const { fetchMock } = digestApi({ 'GET /api/digests': () => ({ status: 200, body: view() }) });
    const page = renderPage(<DigestPage />);
    await screen.findByText('完成方案');
    let finish!: (response: Response) => void;
    fetchMock.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    await userEvent.click(screen.getByRole('button', { name: '刷新数据' }));
    expect(screen.getByRole('button', { name: '刷新数据' })).toHaveTextContent('采集并同步中');
    page.unmount();
    await act(async () => { finish(new Response(JSON.stringify({ rejected: 0 }))); });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('refuses a changed default account before generating', async () => {
    let changed = false;
    const { calls } = digestApi({
      'POST /api/collector/sync': () => { changed = true; return { status: 200, body: { rejected: 0 } }; },
      'GET /api/digests': () => ({ status: 200, body: view(changed ? { member: { id: 'other', name: '其他账号', department: null } } : {}) }),
      'POST /api/digests/generate': () => ({ status: 200, body: view() }),
    });
    renderPage(<DigestPage />);
    await screen.findByText('完成方案');
    await userEvent.click(screen.getByRole('button', { name: '刷新数据' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('登录账号已变更');
    expect(calls.some(call => call.path === '/api/digests/generate')).toBe(false);
  });

  it.each([null, digest('draft')])('generates or updates the summary and ToDo during refresh (%j)', async previous => {
    const target = { date: '2026-11-07', member: { id: 'm-staff', name: '研发员工', department: '研发部' }, canEdit: false, canReview: true };
    const updated = view({ ...target, usage: { ...usage, sessions: 9 }, digest: { ...digest('draft'), summary: '已根据最新会话更新摘要。', todo: { done: [{ text: '交付最新成果', tag: 'boss-ai' }], doing: [], next: [] } } });
    const { calls } = digestApi({
      'GET /api/digests': () => ({ status: 200, body: view({ ...target, digest: previous }) }),
      'POST /api/digests/generate': () => ({ status: 200, body: updated }),
    });
    renderPage(<DigestPage />, ADMIN_ME, '/digest?date=2026-11-07&member=m-staff');
    await userEvent.click(await screen.findByRole('button', { name: '刷新数据' }));
    expect(await screen.findByText('数据已刷新')).toBeInTheDocument();
    expect(screen.getByText('已根据最新会话更新摘要。')).toBeInTheDocument();
    expect(screen.getByText('交付最新成果')).toBeInTheDocument();
    expect(within(screen.getByText('会话').closest('.metric') as HTMLElement).getByText('9')).toBeInTheDocument();
    expect(calls.map(call => call.method)).toEqual(['GET', 'GET', 'POST']);
    expect(calls[2]?.body).toEqual({ date: '2026-11-07', memberId: 'm-staff' });
  });

  it('reloads confirmed digests without regenerating their locked content', async () => {
    const { calls } = digestApi({ 'GET /api/digests': () => ({ status: 200, body: view({ digest: digest('confirmed') }) }) });
    renderPage(<DigestPage />);
    await userEvent.click(await screen.findByRole('button', { name: '刷新数据' }));
    expect(await screen.findByText('用量已刷新，已保留确认日报')).toBeInTheDocument();
    expect(screen.getByText('已确认')).toBeInTheDocument();
    expect(calls.map(call => call.method)).toEqual(['GET', 'POST', 'GET']);
  });

  it('reports generation rate limits during refresh and lets the user retry', async () => {
    let limited = true;
    digestApi({
      'GET /api/digests': () => ({ status: 200, body: view() }),
      'POST /api/digests/generate': () => limited ? { status: 429, body: { error: 'RATE_LIMITED' } } : { status: 200, body: view() },
    });
    renderPage(<DigestPage />);
    await userEvent.click(await screen.findByRole('button', { name: '刷新数据' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('生成过于频繁，请稍后再试');
    expect(screen.queryByText('数据已刷新')).not.toBeInTheDocument();
    expect(screen.getByText('完成方案')).toBeInTheDocument();
    limited = false;
    await userEvent.click(screen.getByRole('button', { name: '刷新数据' }));
    expect(await screen.findByText('数据已刷新')).toBeInTheDocument();
  });

  it('refreshes the selected member and date, including summary, ToDo and metrics', async () => {
    const target = { date: '2026-11-07', member: { id: 'm-staff', name: '研发员工', department: '研发部' }, canEdit: false, canReview: false };
    let current = view({ ...target, digest: null, tasks: [] });
    const { calls } = digestApi({ 'GET /api/digests': () => ({ status: 200, body: current }) });
    renderPage(<DigestPage />, ADMIN_ME, '/digest?date=2026-11-07&member=m-staff');
    await screen.findByText('尚未生成日报');
    current = view({ ...target, digest: digest('confirmed'), usage: { ...usage, sessions: 9 } });
    await userEvent.click(screen.getByRole('button', { name: '刷新数据' }));
    expect(await screen.findByText('用量已刷新，已保留确认日报')).toBeInTheDocument();
    expect(screen.getByText('今天完成后端方案。')).toBeInTheDocument();
    expect(screen.getByText('完成方案')).toBeInTheDocument();
    expect(screen.getByText('开始开发')).toBeInTheDocument();
    expect(screen.getByText('已确认')).toBeInTheDocument();
    expect(within(screen.getByText('会话').closest('.metric') as HTMLElement).getByText('9')).toBeInTheDocument();
    expect(screen.queryByText('尚未生成日报')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '刷新数据' })).toBeEnabled();
    expect(calls.map(call => [call.method, call.path])).toEqual([
      ['GET', '/api/digests?date=2026-11-07&member=m-staff'],
      ['GET', '/api/digests?date=2026-11-07&member=m-staff'],
    ]);
  });

  it('keeps the current content while collecting and generating and prevents overlapping actions', async () => {
    const { fetchMock } = digestApi({
      'GET /api/digests': () => ({ status: 200, body: view() }),
      'POST /api/digests/generate': () => ({ status: 200, body: view() }),
    });
    renderPage(<DigestPage />);
    await screen.findByText('今天完成后端方案。');
    const original = fetchMock.getMockImplementation()!;
    let synced!: (response: Response) => void;
    let generated!: (response: Response) => void;
    fetchMock.mockImplementation((input, init) => {
      if (String(input) === '/api/collector/sync') return new Promise(resolve => { synced = resolve; });
      if (String(input) === '/api/digests/generate') return new Promise(resolve => { generated = resolve; });
      return original(input, init);
    });
    const button = screen.getByRole('button', { name: '刷新数据' });
    await userEvent.click(button);
    expect(button).toHaveTextContent('采集并同步中');
    expect(button).toHaveAttribute('aria-busy', 'true');
    expect(button).toBeDisabled();
    for (const name of ['重新生成', '编辑', '确认日报']) expect(screen.getByRole('button', { name })).toBeDisabled();
    expect(screen.getByText('今天完成后端方案。')).toBeInTheDocument();
    await userEvent.click(button);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await act(async () => { synced(new Response(JSON.stringify({ rejected: 0 }))); });
    expect(button).toHaveTextContent('更新任务与日报中');
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(button).toBeDisabled();
    expect(screen.queryByText('数据已刷新')).not.toBeInTheDocument();
    await act(async () => { generated(new Response(JSON.stringify(view()))); });
    await waitFor(() => expect(button).toBeEnabled());
    await userEvent.click(screen.getByRole('button', { name: '编辑' }));
    await userEvent.type(screen.getByLabelText('已完成 第 1 项'), '，待核对');
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute('title', '请先保存或取消 ToDo 编辑');
    await userEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(button).toBeEnabled();
  });

  it.each(['collection', 'read', 'generation'])('ignores a late %s response after the date changes', async phase => {
    const { fetchMock } = digestApi({ 'GET /api/digests': () => ({ status: 200, body: view() }) });
    renderPage(<DigestPage />);
    await screen.findByText('完成方案');
    let finish!: (response: Response) => void;
    if (phase !== 'collection') fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ rejected: 0 })));
    if (phase === 'generation') fetchMock.mockResolvedValueOnce(new Response(JSON.stringify(view())));
    fetchMock.mockImplementationOnce(() => new Promise<Response>(resolve => { finish = resolve; }));
    await userEvent.click(screen.getByRole('button', { name: '刷新数据' }));
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify(view({ date: '2026-11-07', digest: null }))));
    await userEvent.click(screen.getByRole('button', { name: '11/07 周六' }));
    await screen.findByText('尚未生成日报');
    finish(new Response(JSON.stringify(view())));
    await waitFor(() => expect(screen.getByRole('button', { name: '刷新数据' })).toBeEnabled());
    expect(screen.getByRole('heading', { name: 'Acme 管理员 · 11/07 周六' })).toBeInTheDocument();
    expect(screen.getByText('尚未生成日报')).toBeInTheDocument();
    expect(screen.queryByText('数据已刷新')).not.toBeInTheDocument();
  });

  it('keeps the digest after a refresh failure and allows retrying', async () => {
    let failed = false;
    digestApi({
      'GET /api/digests': () => failed ? { status: 500 } : { status: 200, body: view() },
      'POST /api/digests/generate': () => ({ status: 200, body: view() }),
    });
    renderPage(<DigestPage />);
    await screen.findByText('完成方案');
    failed = true;
    await userEvent.click(screen.getByRole('button', { name: '刷新数据' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('刷新失败，请重试');
    expect(screen.getByText('完成方案')).toBeInTheDocument();
    expect(screen.queryByText('数据已刷新')).not.toBeInTheDocument();
    failed = false;
    await userEvent.click(screen.getByRole('button', { name: '刷新数据' }));
    expect(await screen.findByText('数据已刷新')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('shows metrics, summary, ToDo and task assessments', async () => {
    digestApi({ 'GET /api/digests': () => ({ status: 200, body: view() }) });
    renderPage(<DigestPage />);
    expect(await screen.findByText('今天完成后端方案。')).toBeInTheDocument();
    expect(screen.getByText('管理层 · Claude Code、Codex 本机采集 · 数据截至 11-09 14:42')).toBeInTheDocument();
    // 日期条只列出有日报的日期与今天
    expect(screen.getAllByRole('button', { name: /^\d{2}\/\d{2} 周/ }).map(chip => chip.textContent)).toEqual(['11/07 周六', '11/09 周一今天']);
    const sessions = screen.getByText('会话').closest('.metric')!;
    expect(within(sessions as HTMLElement).getByText('人工 2 · 子 Agent 3')).toBeInTheDocument();
    expect(screen.getByText('完成方案')).toBeInTheDocument();
    const status = screen.getByText('日报状态').closest('.metric') as HTMLElement;
    expect(within(status).getByText('草稿 · 23:30 推送')).toBeInTheDocument();
    expect(within(status).getByText('推送渠道未接通，到时不会发送')).toBeInTheDocument();
    const pending = screen.getByText('任务 t2').closest('tr')!;
    expect(within(pending).getByText('待评估')).toBeInTheDocument();
    expect(within(pending).getByText('未分类')).toBeInTheDocument();
    expect(screen.getByRole('img', { name: '时段用量' }).querySelectorAll('rect')).toHaveLength(24);
  });

  it('generates a digest when none exists', async () => {
    let generated = false;
    const api = digestApi({
      'GET /api/digests': () => ({ status: 200, body: view({ digest: generated ? digest('draft') : null, tasks: generated ? [task('t1')] : [] }) }),
      'POST /api/digests/generate': () => {
        generated = true;
        return { status: 200, body: view() };
      },
    });
    renderPage(<DigestPage />);
    await userEvent.click(await screen.findByRole('button', { name: '生成日报' }));
    expect(await screen.findByText('今天完成后端方案。')).toBeInTheDocument();
    expect(screen.getByText('管理层 · Claude Code、Codex 本机采集 · 数据截至 11-09 14:42')).toBeInTheDocument();
    // 日期条只列出有日报的日期与今天
    expect(screen.getAllByRole('button', { name: /^\d{2}\/\d{2} 周/ }).map(chip => chip.textContent)).toEqual(['11/07 周六', '11/09 周一今天']);
    expect(api.calls.find(call => call.method === 'POST')?.body).toEqual({ date: '2026-11-09' });
  });

  it('edits the ToDo list and confirms the digest', async () => {
    let current = view();
    const api = digestApi({
      'GET /api/digests': () => ({ status: 200, body: current }),
      'PUT /api/digests/todo': call => {
        current = view({ digest: { ...digest('draft'), todo: (call.body as { todo: unknown }).todo, edited: true } });
        return { status: 204 };
      },
      'POST /api/digests/confirm': () => {
        current = view({ digest: digest('confirmed') });
        return { status: 204 };
      },
    });
    renderPage(<DigestPage />);
    await userEvent.click(await screen.findByRole('button', { name: '编辑' }));
    const first = screen.getByLabelText('已完成 第 1 项');
    await userEvent.clear(first);
    await userEvent.type(first, '交付方案');
    await userEvent.click(screen.getByRole('button', { name: '添加进行中' }));
    await userEvent.type(screen.getByLabelText('进行中 第 1 项'), '评审');
    await userEvent.click(screen.getByRole('button', { name: '保存' }));
    expect(api.calls.find(call => call.method === 'PUT')?.body).toEqual({
      date: '2026-11-09', todo: { done: [{ text: '交付方案', tag: 'boss-ai' }], doing: [{ text: '评审', tag: '' }], next: [{ text: '开始开发', tag: '' }] },
    });
    await userEvent.click(await screen.findByRole('button', { name: '确认日报' }));
    expect(await screen.findByText('已确认')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '编辑' })).toBeDisabled();
  });

  it('marks a task as private', async () => {
    const api = digestApi({ 'GET /api/digests': () => ({ status: 200, body: view() }), 'PATCH /api/tasks/t1': () => ({ status: 204 }) });
    renderPage(<DigestPage />);
    await userEvent.click(await screen.findByRole('button', { name: '标记私人事务' }));
    await userEvent.click(screen.getByRole('checkbox', { name: '私人事务：任务 t1' }));
    expect(api.calls.find(call => call.method === 'PATCH')?.body).toEqual({ private: true });
  });

  it('lets a reviewer adjust another member’s score, and hides editing', async () => {
    const api = digestApi({
      'GET /api/digests?member=m-staff': () => ({ status: 200, body: view({ member: { id: 'm-staff', name: '研发员工', department: '研发部' }, canEdit: false, canReview: true, hiddenPrivate: 1, tasks: [task('t1', { member: { id: 'm-staff', name: '研发员工' } })] }) }),
      'PUT /api/tasks/t1/review': () => ({ status: 204 }),
    });
    renderPage(<DigestPage />, ADMIN_ME, '/digest?member=m-staff');
    expect(await screen.findByText('私人事务 1 条，不在团队视图中显示')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '编辑' })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: '复核：任务 t1' }));
    await userEvent.clear(screen.getByLabelText('复核分'));
    await userEvent.type(screen.getByLabelText('复核分'), '90');
    await userEvent.type(screen.getByLabelText('复核理由'), '客户已签收');
    await userEvent.click(screen.getByRole('button', { name: '保存' }));
    expect(api.calls.find(call => call.method === 'PUT')?.body).toEqual({ score: 90, reason: '客户已签收' });
  });

  it('explains when generation is rate limited', async () => {
    digestApi({
      'GET /api/digests': () => ({ status: 200, body: view() }),
      'POST /api/digests/generate': () => ({ status: 429, body: { error: 'RATE_LIMITED' } }),
    });
    renderPage(<DigestPage />);
    await userEvent.click(await screen.findByRole('button', { name: '重新生成' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('生成过于频繁');
  });
});

describe('tasks page', () => {
  it('shows grade counts, filters by grade and pages long ledgers', async () => {
    const items = Array.from({ length: 62 }, (_, i) => i<60 ? task(`t${i}`) : { ...task(`t${i}`),score:null,grade:null });
    const ledger = (list: unknown[], nextCursor: string | null = null) => ({ range: { from: '2026-11-03', to: '2026-11-09' }, byGrade: { A: 60, B: 0, C: 0, D: 0, pending: 2 }, tokensByGrade: { A: 3_000_000, B: 0, C: 0, D: 0, pending: 100 }, items: list, nextCursor });
    const api = fakeApi({
      'GET /api/tasks?days=7': () => ({ status: 200, body: ledger(items.slice(0,50),'next') }),
      'GET /api/tasks?days=7&cursor=next': () => ({ status: 200, body: ledger(items.slice(50)) }),
      'GET /api/tasks?days=7&grade=A': () => ({ status: 200, body: ledger(items.slice(0,50),'a-next') }),
    });
    renderPage(<TasksPage />, STAFF_ME, '/tasks');
    expect(await screen.findByText('另有 2 项任务待评估：配置模型后自动评估，或在员工日报中重新生成')).toBeInTheDocument();
    expect(screen.getAllByRole('row')).toHaveLength(51);
    await userEvent.click(screen.getByRole('button', { name: '显示更多（还有 12 项）' }));
    await waitFor(()=>expect(screen.getAllByRole('row')).toHaveLength(63));
    expect(api.calls.map(call=>call.path)).toContain('/api/tasks?days=7&cursor=next');
    await userEvent.click(screen.getByRole('button', { name: /A 级/ }));
    expect(api.calls.map(call => call.path)).toContain('/api/tasks?days=7&grade=A');
    expect(screen.queryByRole('columnheader', { name: '复核' })).not.toBeInTheDocument();
    // 台账只有本人任务时不显示成员列
    expect(screen.queryByRole('columnheader', { name: '成员' })).not.toBeInTheDocument();
  });
});
