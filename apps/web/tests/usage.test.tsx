import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { AuthContext } from '../src/auth.js';
import { axisTokens, percent, shanghaiTime, tokens, yuan } from '../src/format.js';
import { UsagePage } from '../src/usage.js';
import { ADMIN_ME, fakeApi } from './fake-api.js';

const day = (date: string, scale: number) => ({ date, input: 10_000 * scale, output: 2_000 * scale, cacheRead: 900_000 * scale, cacheWrite: 1_000 * scale, total: 913_000 * scale, cost: 300 * scale });
const overview = (days: number) => ({
  member: { id: 'm-admin', name: 'Acme 管理员' },
  range: { from: days === 7 ? '2026-11-03' : '2026-10-11', to: '2026-11-09' },
  timezone: 'Asia/Shanghai',
  price: { input: 1500, output: 6000, cacheRead: 150, cacheWrite: 1800, sample: true },
  totals: { input: 70_000, output: 14_000, cacheRead: 1_715_000_000, cacheWrite: 7_000, total: 1_715_091_000, cost: 332_100, sessions: 49 },
  daily: Array.from({ length: days }, (_, i) => day(`2026-11-${String(i + 1).padStart(2, '0')}`, i + 1)),
  models: [{ model: 'gpt-6.1-sol', total: 1_700_000_000 }, { model: 'claude-opus-5', total: 15_091_000 }],
  projects: [{ project: 'explore-the-geo-system', total: 1_000_000_000 }, { project: 'GEO大会官网', total: 440_000_000 }],
});
const session = (id: string, extra = {}) => ({
  id, tool: 'codex', externalId: id, parentExternalId: null, project: 'boss-ai', promptSummary: '做后端方案', turns: 3,
  startedAt: '2026-11-09T01:00:00.000Z', tokens: 1_200_000, cost: 210, ...extra,
});

function renderPage() {
  return render(
    <AuthContext.Provider value={{ me: ADMIN_ME, signOut: async () => {}, refresh: async () => {} }}>
      <UsagePage />
    </AuthContext.Provider>,
  );
}

describe('format', () => {
  it('matches the prototype formats', () => {
    expect(tokens(171_509_100_0)).toBe('17.15 亿');
    expect(tokens(14_160_000)).toBe('1416 万');
    expect(tokens(418_800)).toBe('41.9 万');
    expect(tokens(999)).toBe('999');
    expect(yuan(332_100)).toBe('¥3,321');
    expect(yuan(5_570_000)).toBe('¥5.57 万');
    expect(percent(1, 0)).toBe('—');
    expect([axisTokens(4_000_000_000), axisTokens(1_250_000_000), axisTokens(300_000), axisTokens(0)]).toEqual(['40亿', '12.5亿', '30万', '0']);
    expect(shanghaiTime('2026-11-09T01:00:00Z')).toBe('11-09 09:00');
    expect(shanghaiTime(null)).toBe('—');
  });
});

describe('usage page', () => {
  it('syncs before reloading usage and the first session page while preserving filters and search', async () => {
    let uploaded = false;
    const { calls } = fakeApi({
      'GET /api/usage': call => ({ status: 200, body: { ...overview(call.path.includes('days=30') ? 30 : 7), totals: { ...overview(7).totals, total: uploaded ? 2_000_000_000 : 1_715_091_000 } } }),
      'GET /api/usage/sessions': call => ({ status: 200, body: { items: [session(call.path.includes('cursor=c1') ? 'more' : uploaded ? 'new' : 'old', { project: call.path.includes('cursor=c1') ? '第二页项目' : uploaded ? '新会话' : '旧会话' })], nextCursor: call.path.includes('cursor=c1') ? null : 'c1' } }),
      'POST /api/collector/sync': () => { uploaded = true; return { status: 200, body: { rejected: 0 } }; },
    });
    renderPage();
    await screen.findByText('旧会话');
    await userEvent.click(screen.getByRole('button', { name: /近 30 天/ }));
    await userEvent.click(screen.getByRole('button', { name: 'Codex' }));
    await userEvent.type(screen.getByRole('searchbox', { name: '搜索会话' }), 'geo{Enter}');
    await screen.findByText('旧会话');
    await userEvent.click(screen.getByRole('button', { name: '加载更多' }));
    await screen.findByText('第二页项目');
    const before = calls.length;
    await userEvent.click(screen.getByRole('button', { name: '刷新数据' }));
    expect(await screen.findByText('数据已刷新')).toBeInTheDocument();
    expect(calls.slice(before).map(call => [call.method, call.path])).toEqual([
      ['POST', '/api/collector/sync'], ['GET', '/api/usage?days=30&tool=codex'], ['GET', '/api/usage/sessions?days=30&tool=codex&limit=30&q=geo'],
    ]);
    expect(screen.getByText('新会话')).toBeInTheDocument();
    expect(screen.queryByText('第二页项目')).not.toBeInTheDocument();
    expect(screen.getByRole('searchbox', { name: '搜索会话' })).toHaveValue('geo');
    expect(screen.getByRole('button', { name: 'Codex' })).toHaveClass('on');
    expect(screen.getByRole('button', { name: /近 30 天/ })).toHaveClass('on');
    expect(screen.getByText('总 Token').closest('.metric')!.querySelector('strong')).toHaveTextContent('20.00亿');
  });

  it('disables repeated refresh until collection and both data reads finish', async () => {
    const { fetchMock } = fakeApi({
      'GET /api/usage': () => ({ status: 200, body: overview(7) }),
      'GET /api/usage/sessions': () => ({ status: 200, body: { items: [session('a')], nextCursor: null } }),
    });
    renderPage();
    await screen.findByText('做后端方案');
    const pending: ((response: Response) => void)[] = [];
    fetchMock.mockImplementation(() => new Promise(resolve => { pending.push(resolve); }));
    const button = screen.getByRole('button', { name: '刷新数据' });
    await userEvent.click(button);
    expect(button).toBeDisabled();
    expect(button).toHaveTextContent('采集并同步中');
    await userEvent.click(button);
    expect(pending).toHaveLength(1);
    await act(async () => { pending[0]!(new Response(JSON.stringify({ rejected: 0 }))); });
    expect(pending).toHaveLength(3);
    await act(async () => { pending[1]!(new Response(JSON.stringify(overview(7)))); });
    expect(button).toBeDisabled();
    expect(screen.queryByText('数据已刷新')).not.toBeInTheDocument();
    await act(async () => { pending[2]!(new Response(JSON.stringify({ items: [], nextCursor: null }))); });
    await waitFor(() => expect(button).toBeEnabled());
    expect(screen.getByText('数据已刷新')).toBeInTheDocument();
  });

  it('reports a failed session reload and retries without claiming success', async () => {
    let failed = false;
    fakeApi({
      'GET /api/usage': () => ({ status: 200, body: overview(7) }),
      'GET /api/usage/sessions': () => failed ? { status: 500, body: {} } : { status: 200, body: { items: [], nextCursor: null } },
      'POST /api/collector/sync': () => ({ status: 200, body: { rejected: 0 } }),
    });
    renderPage();
    await screen.findByText('总 Token');
    failed = true;
    await userEvent.click(screen.getByRole('button', { name: '刷新数据' }));
    expect(await screen.findByText('刷新失败，请重试')).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('会话加载失败');
    failed = false;
    await userEvent.click(screen.getByRole('button', { name: '刷新数据' }));
    expect(await screen.findByText('数据已刷新')).toBeInTheDocument();
  });

  it.each([
    ['LOCAL_COLLECTOR_NOT_CONFIGURED', '本机采集未启用'],
    ['LOCAL_COLLECTOR_BUSY', '采集器正在同步'],
    ['NOT_FOUND', '当前账号未绑定本机采集器'],
    ['LOCAL_COLLECTOR_FAILED', '日志同步失败'],
  ])('keeps existing data and shows %s when collection fails', async (code, message) => {
    const { calls } = fakeApi({
      'GET /api/usage': () => ({ status: 200, body: overview(7) }),
      'GET /api/usage/sessions': () => ({ status: 200, body: { items: [], nextCursor: null } }),
      'POST /api/collector/sync': () => ({ status: 409, body: { error: code } }),
    });
    renderPage();
    await screen.findByText('总 Token');
    await userEvent.click(screen.getByRole('button', { name: '刷新数据' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(message);
    expect(calls.filter(call => call.method === 'GET')).toHaveLength(2);
    expect(screen.queryByText('数据已刷新')).not.toBeInTheDocument();
  });

  it('stops after leaving the page during collection', async () => {
    const { fetchMock } = fakeApi({
      'GET /api/usage': () => ({ status: 200, body: overview(7) }),
      'GET /api/usage/sessions': () => ({ status: 200, body: { items: [], nextCursor: null } }),
    });
    const page = renderPage();
    await screen.findByText('总 Token');
    let finish!: (response: Response) => void;
    fetchMock.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    await userEvent.click(screen.getByRole('button', { name: '刷新数据' }));
    page.unmount();
    await act(async () => { finish(new Response(JSON.stringify({ rejected: 0 }))); });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('discards cached sessions and metrics when their read permission is denied', async () => {
    let denied = false;
    fakeApi({
      'GET /api/usage': () => denied ? { status: 403, body: {} } : { status: 200, body: overview(7) },
      'GET /api/usage/sessions': () => denied ? { status: 403, body: {} } : { status: 200, body: { items: [session('a')], nextCursor: null } },
      'POST /api/collector/sync': () => ({ status: 200, body: { rejected: 0 } }),
    });
    renderPage();
    await screen.findByText('做后端方案');
    denied = true;
    await userEvent.click(screen.getByRole('button', { name: '刷新数据' }));
    await screen.findByText('刷新失败，请重试');
    expect(screen.queryByText('做后端方案')).not.toBeInTheDocument();
    expect(screen.queryByText('总 Token')).not.toBeInTheDocument();
  });

  it('shows metrics, daily chart, models, projects and sessions for the last 7 days', async () => {
    fakeApi({
      'GET /api/usage?days=7': () => ({ status: 200, body: overview(7) }),
      'GET /api/usage/sessions?days=7&limit=30': () => ({ status: 200, body: { items: [session('a'), session('b', { promptSummary: null, parentExternalId: 'a', turns: 0 })], nextCursor: null } }),
    });
    renderPage();
    const total = (await screen.findByText('总 Token')).closest('.metric')!;
    expect(total.querySelector('strong')).toHaveTextContent('17.15亿');
    expect(within(total as HTMLElement).getByText('49 个会话')).toBeInTheDocument();
    expect(screen.getByText('按示例价目估算')).toBeInTheDocument();
    expect(screen.getByText('¥15 / 百万')).toBeInTheDocument();
    expect(screen.getByRole('img', { name: '每日用量' }).querySelectorAll('rect')).toHaveLength(28);
    expect(screen.getByText('gpt-6.1-sol')).toBeInTheDocument();
    expect(screen.getByText('GEO大会官网')).toBeInTheDocument();
    expect(screen.getByText('做后端方案')).toBeInTheDocument();
    expect(screen.getByText('子 Agent 会话，归入父任务')).toBeInTheDocument();
  });

  it('switches tool and range and reloads', async () => {
    const api = fakeApi({
      'GET /api/usage?days=7': () => ({ status: 200, body: overview(7) }),
      'GET /api/usage?days=30': () => ({ status: 200, body: overview(30) }),
      'GET /api/usage?days=30&tool=claude_code': () => ({ status: 200, body: overview(30) }),
      'GET /api/usage/sessions?days=7&limit=30': () => ({ status: 200, body: { items: [], nextCursor: null } }),
      'GET /api/usage/sessions?days=30&limit=30': () => ({ status: 200, body: { items: [], nextCursor: null } }),
      'GET /api/usage/sessions?days=30&tool=claude_code&limit=30': () => ({ status: 200, body: { items: [], nextCursor: null } }),
    });
    renderPage();
    await userEvent.click(await screen.findByRole('button', { name: /近 30 天/ }));
    await userEvent.click(screen.getByRole('button', { name: 'Claude Code' }));
    expect(api.calls.map(call => call.path)).toContain('/api/usage?days=30&tool=claude_code');
    expect(await screen.findByRole('button', { name: /近 30 天/ })).toHaveClass('on');
  });

  it('searches sessions and loads more', async () => {
    const api = fakeApi({
      'GET /api/usage?days=7': () => ({ status: 200, body: overview(7) }),
      'GET /api/usage/sessions?days=7&limit=30': () => ({ status: 200, body: { items: [session('a')], nextCursor: 'c1' } }),
      'GET /api/usage/sessions?days=7&limit=30&cursor=c1': () => ({ status: 200, body: { items: [session('b', { project: '第二页项目' })], nextCursor: null } }),
      'GET /api/usage/sessions?days=7&limit=30&q=geo': () => ({ status: 200, body: { items: [], nextCursor: null } }),
    });
    renderPage();
    await userEvent.click(await screen.findByRole('button', { name: '加载更多' }));
    expect(await screen.findByText('第二页项目')).toBeInTheDocument();
    await userEvent.type(screen.getByRole('searchbox', { name: '搜索会话' }), 'geo{Enter}');
    expect(api.calls.some(call => call.path === '/api/usage/sessions?days=7&limit=30&q=geo')).toBe(true);
  });

  it('shows an empty state before the collector has uploaded anything', async () => {
    fakeApi({
      'GET /api/usage?days=7': () => ({ status: 200, body: { ...overview(7), totals: { ...overview(7).totals, total: 0, sessions: 0 }, models: [], projects: [] } }),
      'GET /api/usage/sessions?days=7&limit=30': () => ({ status: 200, body: { items: [], nextCursor: null } }),
    });
    renderPage();
    expect(await screen.findByText('还没有用量数据，请先在“AI 工作台采集”绑定设备并同步')).toBeInTheDocument();
  });

  it('reports load failures', async () => {
    fakeApi({ 'GET /api/usage?days=7': () => ({ status: 500, body: { error: 'INTERNAL' } }) });
    renderPage();
    expect(await screen.findByRole('alert')).toHaveTextContent('用量加载失败');
  });
});

it('filters business calls and labels them separately from desktop collectors',async()=>{
  const {calls}=fakeApi({
    'GET /api/usage':()=>({status:200,body:overview(7)}),
    'GET /api/usage/sessions':()=>({status:200,body:{items:[session('business',{tool:'api',project:'Acme calls'})],nextCursor:null}}),
  });
  renderPage();await screen.findByText('Acme calls');await userEvent.click(screen.getByRole('button',{name:'业务系统'}));
  await waitFor(()=>expect(calls.some(call=>call.path==='/api/usage?days=7&tool=api')).toBe(true));
  expect(await screen.findByRole('cell',{name:'业务系统'})).toBeInTheDocument();
});
