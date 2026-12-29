import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it } from 'vitest';
import type { LlmSettingsView } from '../../../packages/contracts/src/llm-settings.js';
import { AuthContext } from '../src/auth.js';
import { LlmSettingsPanel } from '../src/llm-settings.js';
import { WorkbenchesPage } from '../src/workbenches.js';
import { ADMIN_ME, fakeApi } from './fake-api.js';

function makeSettings(overrides: Partial<LlmSettingsView> = {}): LlmSettingsView {
  return {
    enabled: false,
    baseUrl: '',
    model: '',
    hasApiKey: false,
    apiKeyHint: null,
    timeoutMs: 120_000,
    dailyCallLimit: 300,
    collectorSummarizeEnabled: true,
    activeSource: 'none',
    envConfigured: false,
    envModel: null,
    quota: { enabled: false, used: 0, limit: 300, remaining: 300 },
    canManage: true,
    updatedAt: null,
    ...overrides,
  };
}

describe('LlmSettingsPanel', () => {
  it('loads settings, validates & saves team LLM config, tests connection, and triggers recent digest regeneration', async () => {
    let current = makeSettings();
    const { calls } = fakeApi({
      'GET /api/llm-settings': () => ({ status: 200, body: current }),
      'PUT /api/llm-settings': call => {
        const body = call.body as Record<string, unknown>;
        current = makeSettings({
          enabled: Boolean(body.enabled),
          baseUrl: String(body.baseUrl ?? ''),
          model: String(body.model ?? ''),
          hasApiKey: Boolean(body.apiKey || current.hasApiKey),
          apiKeyHint: body.apiKey ? 'sk-••••9999' : current.apiKeyHint,
          dailyCallLimit: Number(body.dailyCallLimit ?? 300),
          collectorSummarizeEnabled: Boolean(body.collectorSummarizeEnabled),
          activeSource: body.enabled ? 'org' : 'none',
          quota: { enabled: Boolean(body.enabled), used: 0, limit: Number(body.dailyCallLimit ?? 300), remaining: Number(body.dailyCallLimit ?? 300) },
          updatedAt: '2026-12-14T10:00:00Z',
        });
        return { status: 200, body: current };
      },
      'POST /api/llm-settings/test': () => ({
        status: 200,
        body: { ok: true, model: 'deepseek-chat', latencyMs: 145, message: '连接成功：模型 deepseek-chat 响应正常（145 ms）' },
      }),
      'POST /api/digests/regenerate-recent': () => ({
        status: 200,
        body: { processed: 4, updated: 3, skipped: 1, failed: 0 },
      }),
    });

    render(
      <AuthContext.Provider value={{ me: ADMIN_ME, signOut: async () => {}, refresh: async () => {} }}>
        <MemoryRouter><LlmSettingsPanel /></MemoryRouter>
      </AuthContext.Provider>,
    );

    expect(await screen.findByText('未配置（规则模式）')).toBeInTheDocument();

    await userEvent.click(screen.getByLabelText(/启用团队总结模型/));
    await userEvent.type(screen.getByLabelText('接口地址（OpenAI 兼容）'), 'https://api.deepseek.com/v1');
    await userEvent.type(screen.getByLabelText('模型标识'), 'deepseek-chat');
    await userEvent.type(screen.getByLabelText('API Key'), 'sk-secret-9999');

    await userEvent.click(screen.getByRole('button', { name: '测试连接' }));
    expect(await screen.findByText(/连接成功：模型 deepseek-chat/)).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: '保存配置' }));
    expect(await screen.findByText('已保存总结模型配置')).toBeInTheDocument();
    expect(screen.getByText('组织配置生效中')).toBeInTheDocument();
    expect(screen.getByText(/sk-••••9999/)).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: '重生成近 7 天未确认日报' }));
    expect(await screen.findByText(/已刷新 3 份未确认日报/)).toBeInTheDocument();
    expect(calls.some(call => call.method === 'PUT' && call.path === '/api/llm-settings')).toBe(true);
    expect(calls.some(call => call.method === 'POST' && call.path === '/api/digests/regenerate-recent')).toBe(true);
  });

  it('requires a fresh key after a provider change and restores reuse at the saved address', async () => {
    const baseUrl = 'https://team.example.org/v1';
    fakeApi({
      'GET /api/llm-settings': () => ({ status: 200, body: makeSettings({ enabled: true, baseUrl, model: 'demo', hasApiKey: true }) }),
    });
    render(<LlmSettingsPanel />);
    const address = await screen.findByDisplayValue(baseUrl);
    const save = screen.getByRole('button', { name: '保存配置' });
    const test = screen.getByRole('button', { name: '测试连接' });
    const user = userEvent.setup();
    await user.clear(address);
    await user.type(address, 'https://new.example.org/v1');
    expect(save).toBeDisabled();
    expect(test).toBeDisabled();
    expect(screen.getByText(/更换接口地址后，请重新输入 API Key/)).toBeVisible();
    const key = screen.getByPlaceholderText('输入供应商 API Key');
    await user.type(key, 'replacement');
    expect(save).toBeEnabled();
    expect(test).toBeEnabled();
    await user.clear(address);
    expect(key).toHaveValue('');
    await user.type(address, baseUrl + '/');
    expect(save).toBeEnabled();
    expect(test).toBeEnabled();
    await user.click(screen.getByRole('button', { name: '清除密钥' }));
    expect(test).toBeDisabled();
  });

  it('opens 总结模型 tab inside WorkbenchesPage for admins', async () => {
    fakeApi({
      'GET /api/llm-settings': () => ({ status: 200, body: makeSettings({ enabled: true, baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat', hasApiKey: true, apiKeyHint: 'sk-••••1234', activeSource: 'org' }) }),
    });
    render(
      <AuthContext.Provider value={{ me: ADMIN_ME, signOut: async () => {}, refresh: async () => {} }}>
        <MemoryRouter initialEntries={['/workbenches?tab=llm']}><WorkbenchesPage /></MemoryRouter>
      </AuthContext.Provider>,
    );
    expect(screen.getByRole('tab', { name: '总结模型' })).toHaveAttribute('aria-selected', 'true');
    expect(await screen.findByDisplayValue('deepseek-chat')).toBeInTheDocument();
  });
});
