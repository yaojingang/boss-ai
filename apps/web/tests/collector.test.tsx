import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { AuthContext } from '../src/auth.js';
import { CollectorPage } from '../src/collector.js';
import { ADMIN_ME, STAFF_ME, fakeApi } from './fake-api.js';

const status = (devices: unknown[]) => ({
  member: { id: 'm-admin', name: 'Acme 管理员' },
  devices,
  tools: [
    { tool: 'codex', sessionsToday: 47, tokensToday: 1_712_730_167, lastActivityAt: '2026-11-09T08:20:00Z' },
    { tool: 'claude_code', sessionsToday: 0, tokensToday: 0, lastActivityAt: null },
  ],
});
const macbook = { id: 'd-1', name: 'Acme 管理员的 MacBook', platform: 'darwin', pairedAt: '2026-11-09T08:00:00Z', lastSeenAt: '2026-11-09T08:30:00Z', lastSyncAt: '2026-11-09T08:30:00Z' };

function renderPage(me = ADMIN_ME) {
  return render(
    <AuthContext.Provider value={{ me, signOut: async () => {}, refresh: async () => {} }}>
      <CollectorPage />
    </AuthContext.Provider>,
  );
}

describe('collector page', () => {
  it('shows queue diagnostics and lets an administrator change the organization prompt policy', async () => {
    let uploadPrompts = true;
    const server = fakeApi({
      'GET /api/collector': () => ({ status: 200, body: { ...status([{ ...macbook, pendingSessions: 2, parseErrors: 1 }]), privacy: { uploadPrompts }, canManagePrivacy: true } }),
      'PATCH /api/collector/privacy': call => { uploadPrompts = (call.body as { uploadPrompts: boolean }).uploadPrompts; return { status: 204 }; },
    });
    renderPage();
    expect(await screen.findByText(/待上传 2 个会话/)).toBeInTheDocument();
    expect(screen.getByText(/1 个日志解析异常/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: '关闭组织摘要上传' }));
    expect(await screen.findByText('组织已关闭')).toBeInTheDocument();
    expect(server.calls.some(call => call.path === '/api/collector/privacy' && call.method === 'PATCH')).toBe(true);
  });
  it('downloads a published collector and uses the current server in its installation command', async () => {
    fakeApi({
      'GET /api/collector': () => ({ status: 200, body: status([]) }),
      'GET /downloads/manifest.json': () => ({ status: 200, body: { version: '0.1.0', file: 'boss-ai-collector-0.1.0.tgz', sha256: 'a'.repeat(64), size: 100 } }),
    });
    renderPage();
    const link = await screen.findByRole('link', { name: '下载安装包' });
    expect(link).toHaveAttribute('href', window.location.origin + '/downloads/boss-ai-collector-0.1.0.tgz');
    expect(document.querySelector('pre.code')).toHaveTextContent('npm install -g "' + window.location.origin + '/downloads/boss-ai-collector-0.1.0.tgz"');
    expect(document.querySelector('pre.code')).toHaveTextContent('登录后自启');
  });
  it('disables download when no safe collector artifact is published', async () => {
    fakeApi({
      'GET /api/collector': () => ({ status: 200, body: status([]) }),
      'GET /downloads/manifest.json': () => ({ status: 200, body: { version: '0.1.0', file: '../../private.env', sha256: 'a'.repeat(64), size: 100 } }),
    });
    renderPage();
    await screen.findByText(/在下方生成配对码绑定本机/);
    expect(screen.getByRole('button', { name: '下载安装包' })).toBeDisabled();
    expect(screen.queryByRole('link', { name: '下载安装包' })).not.toBeInTheDocument();
  });
  it('disables pairing during a request and avoids issuing a second pairing code', async () => {
    let complete!: (response: Response) => void;
    const pending = new Promise<Response>(resolve => { complete = resolve; });
    const server = fakeApi({ 'GET /api/collector': () => ({ status: 200, body: status([]) }) });
    const original = server.fetchMock.getMockImplementation()!;
    let posts = 0;
    server.fetchMock.mockImplementation((input, init) => {
      if (init?.method === 'POST') { posts += 1; return pending; }
      return original(input, init);
    });
    renderPage();
    await screen.findByText(/在下方生成配对码绑定本机/);
    const button = screen.getByRole('button', { name: '生成配对码' });
    await userEvent.click(button);
    expect(button).toBeDisabled();
    await userEvent.click(button);
    expect(posts).toBe(1);
    complete(Response.json({ code: 'K7F2-9QXD', expiresAt: '2026-11-09T08:10:00Z' }, { status: 201 }));
    expect(await screen.findByText('K7F2-9QXD')).toBeInTheDocument();
    expect(button).toBeEnabled();
  });
  it('shows pairing failures and lets the user retry', async () => {
    let failed = true;
    fakeApi({
      'GET /api/collector': () => ({ status: 200, body: status([]) }),
      'POST /api/devices/pairing-codes': () => failed ? { status: 503, body: { error: 'UNAVAILABLE' } }
        : { status: 201, body: { code: 'K7F2-9QXD', expiresAt: '2026-11-09T08:10:00Z' } },
    });
    renderPage();
    await screen.findByText(/在下方生成配对码绑定本机/);
    await userEvent.click(screen.getByRole('button', { name: '生成配对码' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('配对码生成失败');
    failed = false;
    await userEvent.click(screen.getByRole('button', { name: '生成配对码' }));
    expect(await screen.findByText('K7F2-9QXD')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('retains the device when removal fails and displays an actionable error', async () => {
    fakeApi({
      'GET /api/collector': () => ({ status: 200, body: status([macbook]) }),
      'DELETE /api/devices/d-1': () => ({ status: 503, body: { error: 'UNAVAILABLE' } }),
    });
    renderPage();
    await screen.findByRole('heading', { name: 'Acme 管理员的 MacBook' });
    await userEvent.click(screen.getByRole('button', { name: '移除 Acme 管理员的 MacBook' }));
    await userEvent.click(screen.getByRole('button', { name: '确认移除' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('设备移除失败');
    expect(screen.getByRole('heading', { name: 'Acme 管理员的 MacBook' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '确认移除' })).toBeEnabled();
  });
  it.each([ADMIN_ME, STAFF_ME])('offers project selection and Skill installation to $member.name', async me => {
    fakeApi({ 'GET /api/collector': () => ({ status: 200, body: status([]) }) });
    renderPage(me);
    expect(await screen.findByRole('button', { name: '生成配对码' })).toBeEnabled();
    const instructions = screen.getByText(/projects add/).closest('pre')!;
    expect(instructions).toHaveTextContent('skill install codex');
    expect(instructions).toHaveTextContent('skill install claude');
    expect(instructions).toHaveTextContent('start --every 15m');
    expect(screen.getByText(/项目目录在本机设置/)).toBeInTheDocument();
    const skillZip = screen.getByRole('link', { name: '下载采集 Skill（.zip）' });
    expect(skillZip).toHaveAttribute('href', '/api/skills/packages/boss-collector.zip');
    expect(screen.getByText(/第 1 步/)).toBeInTheDocument();
    expect(screen.getByText(/第 2 步/)).toBeInTheDocument();
    expect(screen.getByText(/第 3 步/)).toBeInTheDocument();
    expect(screen.getByText(/第 4 步/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '复制 AI 接入指令' })).toBeEnabled();
  });
  it('shows each workbench with today’s sessions and tokens', async () => {
    fakeApi({ 'GET /api/collector': () => ({ status: 200, body: status([macbook]) }) });
    renderPage();
    const codex = (await screen.findByRole('cell', { name: 'Codex' })).closest('tr')!;
    expect(within(codex).getByText('47')).toBeInTheDocument();
    expect(within(codex).getByText('17.13 亿')).toBeInTheDocument();
    expect(within(codex).getByText('已采集')).toBeInTheDocument();
    const claude = screen.getByRole('cell', { name: 'Claude Code' }).closest('tr')!;
    expect(within(claude).getByText('今日无会话')).toBeInTheDocument();
    expect(screen.getByText(/^最近同步 11-09 16:30 ·/)).toBeInTheDocument();
  });

  it('generates a pairing code and shows the pairing command', async () => {
    const api = fakeApi({
      'GET /api/collector': () => ({ status: 200, body: status([]) }),
      'POST /api/devices/pairing-codes': () => ({ status: 201, body: { code: 'K7F2-9QXD', expiresAt: '2026-11-09T08:10:00Z' } }),
    });
    renderPage();
    expect(await screen.findByText(/在下方生成配对码绑定本机/)).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: '我的设备' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: '生成配对码' }));
    expect(await screen.findByText('K7F2-9QXD')).toBeInTheDocument();
    expect(screen.getByText(/10 分钟内有效/)).toBeInTheDocument();
    expect(screen.getByText(/pair K7F2-9QXD --server/)).toBeInTheDocument();
    expect(api.calls.find(call => call.method === 'POST')?.path).toBe('/api/devices/pairing-codes');
  });

  it('removes a device after confirmation', async () => {
    let devices = [macbook];
    const api = fakeApi({
      'GET /api/collector': () => ({ status: 200, body: status(devices) }),
      'DELETE /api/devices/d-1': () => {
        devices = [];
        return { status: 204 };
      },
    });
    renderPage();
    expect(await screen.findByRole('heading', { name: 'Acme 管理员的 MacBook' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: '移除 Acme 管理员的 MacBook' }));
    expect(screen.getByText('移除后该设备的令牌立即失效，需要重新配对才能上传')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: '确认移除' }));
    expect(await screen.findByText(/在下方生成配对码绑定本机/)).toBeInTheDocument();
    expect(api.calls.some(call => call.method === 'DELETE')).toBe(true);
  });

  it('lists what is and is not uploaded', async () => {
    fakeApi({ 'GET /api/collector': () => ({ status: 200, body: status([macbook]) }) });
    renderPage();
    const panel = (await screen.findByRole('heading', { name: '上传内容' })).closest('.panel')!;
    expect(within(panel as HTMLElement).getByText('完整对话原文')).toBeInTheDocument();
    expect(within(panel as HTMLElement).getAllByText('不上传')).toHaveLength(2);
    expect(within(panel as HTMLElement).getByText('员工可关闭')).toBeInTheDocument();
  });

  it('lets the device owner select discovered projects, configure exclude/mixed keywords and shows offline health', async () => {
    let savedBody: Record<string, unknown> | null = null;
    let currentPolicy = {
      version: 1,
      mode: 'selected' as const,
      enabledProjectKeys: ['1111111111111111'],
      excludeKeywords: ['个人体检'],
      mixedProjectRules: [],
      globalIncludeKeywords: [],
    };
    const ownedDevice = {
      ...macbook,
      health: 'offline' as const,
      heartbeatAt: '2026-11-08T08:00:00Z',
      collectorVersion: '0.1.0',
      policyVersion: currentPolicy.version,
      policySyncedVersion: 1,
      canManagePolicy: true,
      policy: currentPolicy,
      discoveredProjects: [
        { projectKey: '1111111111111111', displayName: 'boss-ai', sessionCount: 12, lastActivityAt: '2026-11-09T08:00:00Z' },
        { projectKey: '2222222222222222', displayName: 'personal / notes', sessionCount: 4, lastActivityAt: '2026-11-09T07:00:00Z' },
      ],
    };
    fakeApi({
      'GET /api/collector': () => ({ status: 200, body: status([{ ...ownedDevice, policy: currentPolicy, policyVersion: currentPolicy.version }]) }),
      'PATCH /api/devices/d-1/policy': call => {
        savedBody = call.body as Record<string, unknown>;
        currentPolicy = { ...(call.body as typeof currentPolicy), version: currentPolicy.version + 1 };
        return { status: 200, body: currentPolicy };
      },
    });
    renderPage();
    expect(await screen.findByText('已离线')).toBeInTheDocument();
    expect(screen.getByText('boss-ai')).toBeInTheDocument();
    expect(screen.getByText('personal / notes')).toBeInTheDocument();
    // 为未勾选的混杂目录输入工作关键词
    await userEvent.type(screen.getByLabelText('personal / notes 工作关键词'), '客户交付，BOSS');
    // 点击一键填入建议排除词
    await userEvent.click(screen.getByRole('button', { name: '填入建议排除词' }));
    await userEvent.click(screen.getByRole('button', { name: '保存采集规则' }));
    expect(await screen.findByText(/采集规则已保存/)).toBeInTheDocument();
    expect(savedBody).toMatchObject({
      expectedVersion: 1,
      mode: 'selected',
      enabledProjectKeys: ['1111111111111111'],
      mixedProjectRules: [{ projectKey: '2222222222222222', includeKeywords: ['客户交付', 'BOSS'] }],
    });
    expect((savedBody as unknown as { excludeKeywords: string[] }).excludeKeywords).toEqual(expect.arrayContaining(['个人体检', '个人简历']));

    // 回归：输入单字排除词时绝不静默丢弃，必须报错阻断保存
    savedBody = null;
    const excludeInput = screen.getByLabelText(/隐私排除词/);
    await userEvent.clear(excludeInput);
    await userEvent.type(excludeInput, '病，个人简历');
    await userEvent.click(screen.getByRole('button', { name: '保存采集规则' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/“病”长度须为 2–40 字/);
    expect(savedBody).toBeNull();

    // 回归：切到全局工作关键词模式但不填关键词时阻断保存
    await userEvent.clear(excludeInput);
    await userEvent.click(screen.getByRole('button', { name: '仅按工作关键词（不限目录）' }));
    await userEvent.click(screen.getByRole('button', { name: '保存采集规则' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/至少需要填写 1 个工作关键词/);
    expect(savedBody).toBeNull();
  });
});
