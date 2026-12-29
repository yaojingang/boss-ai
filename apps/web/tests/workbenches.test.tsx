import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it } from 'vitest';
import { BUILTIN_WORKBENCHES, CONNECTIVITY_PIPELINE } from '../../../packages/contracts/src/workbenches.js';
import { AuthContext } from '../src/auth.js';
import { WorkbenchesPage } from '../src/workbenches.js';
import { ADMIN_ME, fakeApi, LEAD_ME } from './fake-api.js';

function makeListResponse(customItems: Record<string, unknown>[] = [], canTestLocal = true) {
  return {
    items: [
      ...BUILTIN_WORKBENCHES.map((item, idx) => ({
        ...item,
        builtin: true,
        enabled: true,
        orgStats: idx === 0
          ? { sessions30d: 12, tokens30d: 45_000_000, lastActivityAt: '2026-12-13T01:00:00Z' }
          : { sessions30d: 0, tokens30d: 0, lastActivityAt: null },
      })),
      ...customItems,
    ],
    pipeline: CONNECTIVITY_PIPELINE,
    canTestLocal,
  };
}

function renderPage() {
  return render(
    <AuthContext.Provider value={{ me: ADMIN_ME, signOut: async () => {}, refresh: async () => {} }}>
      <MemoryRouter initialEntries={['/workbenches']}><WorkbenchesPage /></MemoryRouter>
    </AuthContext.Provider>,
  );
}

describe('admin AI workbenches settings page', () => {
  it('renders Top 20 workbenches with official docs, update mechanism, connectivity pipeline, and live log test', async () => {
    const { calls } = fakeApi({
      'GET /api/workbenches': () => ({ status: 200, body: makeListResponse() }),
      'POST /api/workbenches/antigravity/test': () => ({
        status: 200,
        body: {
          key: 'antigravity',
          name: 'Antigravity',
          status: 'ok',
          matchedPaths: ['~/.gemini/antigravity/brain/conv-1/.system_generated/logs/transcript.jsonl'],
          discoveredGroups: 5,
          parsedSessions: 5,
          usageRows: 12,
          totalTokens: 28_500_000,
          parseErrors: 0,
          models: ['gemini-4-neon-high'],
          projects: ['boss-ai'],
          latestActivityAt: '2026-12-13T01:20:00Z',
          elapsedMs: 42,
          message: '日志联通正常：命中 5 组文件，成功解析 5 个会话、12 条小时用量（解析异常 0 处）。',
        },
      }),
    });

    renderPage();
    expect(await screen.findByText('自动采集原理、联通逻辑与官方更新适配机制')).toBeInTheDocument();
    expect(screen.getByText('内置 Top 20 · 自定义 0')).toBeInTheDocument();

    const agRow = screen.getByText('Antigravity').closest('tr')!;
    expect(within(agRow).getByRole('link', { name: '官方文档 ↗' })).toHaveAttribute('href', 'https://antigravity.google/docs');
    expect(within(agRow).getByRole('link', { name: '更新日志 ↗' })).toHaveAttribute('href', 'https://antigravity.google/changelog');

    await userEvent.click(within(agRow).getByRole('button', { name: '测试日志获取' }));
    expect(await screen.findByText('日志获取成功')).toBeInTheDocument();
    expect(screen.getByText(/命中 5 组文件/)).toBeInTheDocument();
    expect(screen.getByText(/gemini-4-neon-high/)).toBeInTheDocument();
    expect(calls.some(call => call.method === 'POST' && call.path === '/api/workbenches/antigravity/test')).toBe(true);
  });

  it('allows creating a custom AI tool and refreshes the catalog', async () => {
    const custom: Record<string, unknown>[] = [];
    const { calls } = fakeApi({
      'GET /api/workbenches': () => ({ status: 200, body: makeListResponse(custom) }),
      'POST /api/workbenches': call => {
        const input = call.body as Record<string, unknown>;
        custom.push({
          key: input.key, name: input.name, vendor: input.vendor, region: input.region, category: input.category,
          color: input.color, protocol: 'jsonl', preset: input.preset, tokenFidelity: 'exact', models: input.models,
          pathHint: (input.logPaths as string[])[0], logPaths: input.logPaths, fileExtensions: input.fileExtensions,
          docsUrl: input.docsUrl, changelogUrl: input.changelogUrl, updateMechanism: input.updateMechanism,
          connectivityPrinciple: input.connectivityPrinciple, builtin: false, enabled: true,
          orgStats: { sessions30d: 0, tokens30d: 0, lastActivityAt: null },
        });
        return { status: 201, body: input };
      },
    });

    renderPage();
    await screen.findByText('内置 Top 20 · 自定义 0');
    await userEvent.click(screen.getByRole('button', { name: '+ 新增 AI 工具' }));
    const formRegion = screen.getByRole('region', { name: '新增自定义 AI 工具' });
    await userEvent.type(within(formRegion).getByPlaceholderText(/kiro_ide/), 'kiro_ide');
    await userEvent.type(within(formRegion).getByPlaceholderText(/AWS Kiro/), 'AWS Kiro');
    await userEvent.type(within(formRegion).getByPlaceholderText(/内部研发平台/), 'AWS');
    const pathsInput = within(formRegion).getByPlaceholderText(/~\/\.kiro\/sessions/);
    await userEvent.clear(pathsInput);
    await userEvent.type(pathsInput, '~/.kiro/sessions');
    await userEvent.type(within(formRegion).getByPlaceholderText('https://docs.example.com'), 'https://kiro.dev/docs');
    await userEvent.click(within(formRegion).getByRole('button', { name: '保存并启用' }));

    expect(await screen.findByText(/已新增自定义 AI 工具「AWS Kiro」/)).toBeInTheDocument();
    expect(screen.getByText('内置 Top 20 · 自定义 1')).toBeInTheDocument();
    expect(screen.getByText('AWS Kiro')).toBeInTheDocument();
    expect(calls.some(call => call.method === 'POST' && call.path === '/api/workbenches')).toBe(true);
  });

  it('switches between AI工作台 and 价值模型 tabs for admins and shows only 价值模型 for department leads', async () => {
    const valueModel = {
      version: 'v1',
      weights: { business: 30, completion: 25, reuse: 20, strategy: 15, efficiency: 10 },
      gradeBands: { A: 80, B: 60, C: 40 },
      focusProjects: ['BOSS AI'],
      status: 'active',
      createdAt: null,
      createdBy: null,
    };
    const { calls } = fakeApi({
      'GET /api/workbenches': () => ({ status: 200, body: makeListResponse() }),
      'GET /api/value-models': () => ({ status: 200, body: { active: valueModel, versions: [valueModel], canManage: true } }),
    });

    const { unmount } = renderPage();
    const tabs = screen.getByRole('tablist', { name: 'AI工作台视图' });
    expect(within(tabs).getByRole('tab', { name: 'AI工作台' })).toHaveAttribute('aria-selected', 'true');
    expect(within(tabs).getByRole('tab', { name: '价值模型' })).toHaveAttribute('aria-selected', 'false');
    expect(await screen.findByText('内置 Top 20 · 自定义 0')).toBeInTheDocument();
    expect(calls.some(call => call.path === '/api/value-models')).toBe(false);

    await userEvent.click(within(tabs).getByRole('tab', { name: '价值模型' }));
    expect(within(tabs).getByRole('tab', { name: '价值模型' })).toHaveAttribute('aria-selected', 'true');
    expect(await screen.findByRole('heading', { level: 3, name: '评估维度' })).toBeInTheDocument();
    expect(calls.some(call => call.path === '/api/value-models')).toBe(true);
    unmount();

    const leadCalls = fakeApi({
      'GET /api/workbenches': () => ({ status: 403, body: {} }),
      'GET /api/value-models': () => ({ status: 200, body: { active: valueModel, versions: [valueModel], canManage: false } }),
    }).calls;
    render(
      <AuthContext.Provider value={{ me: LEAD_ME, signOut: async () => {}, refresh: async () => {} }}>
        <MemoryRouter initialEntries={['/workbenches']}><WorkbenchesPage /></MemoryRouter>
      </AuthContext.Provider>,
    );
    expect(screen.queryByRole('tablist', { name: 'AI工作台视图' })).not.toBeInTheDocument();
    expect(await screen.findByRole('heading', { level: 3, name: '评估维度' })).toBeInTheDocument();
    expect(leadCalls.some(call => call.path === '/api/workbenches')).toBe(false);
  });
});
