import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { PushPage } from '../src/push.js';
import { fakeApi } from './fake-api.js';

const rules = (bot: boolean, limit: number | null) => [
  { kind: 'member_digest', recipients: 'self', cadence: 'daily', time: '23:30', weekday: null, channel: 'feishu_dm', enabled: true, state: 'not_connected' },
  { kind: 'team_digest', recipients: 'leads', cadence: 'next_day', time: '09:00', weekday: null, channel: 'feishu_group', enabled: true, state: bot ? 'on' : 'not_connected' },
  { kind: 'weekly_review', recipients: 'boss', cadence: 'weekly', time: '09:30', weekday: 1, channel: 'email', enabled: false, state: 'not_connected' },
  { kind: 'budget_alert', recipients: 'member_and_leads', cadence: 'realtime', time: null, weekday: null, channel: 'feishu_group', enabled: true, state: !bot ? 'not_connected' : limit ? 'on' : 'needs_limit' },
];
const view = ({ bot = true, limit = null as number | null, outbox = [] as unknown[] } = {}) => ({
  timezone: 'Asia/Shanghai',
  channels: { feishuBot: bot, feishuApp: false, email: false },
  rules: rules(bot, limit),
  budget: { limit },
  outbox,
  preview: {
    date: '2026-11-09', totals: { tokens: 2_332_000_000, cost: 455_400, tasks: 43, average: 62 },
    members: [{ name: 'Acme 管理员', tokens: 2_332_000_000, cost: 455_400, tasks: 43, average: 62 }],
    grades: { A: 0, B: 20, C: 20, D: 3, pending: 0 },
    attention: [{ kind: 'cache', share: 0.97 }],
  },
});
const row = (name: string) => screen.getByText(name, { selector: 'td, td *' }).closest('tr') as HTMLElement;

describe('push page', () => {
  it.each([true, false])('shows callback setup state %s without enabling a missing configuration', async enabled => {
    fakeApi({ 'GET /api/push': () => ({ status: 200, body: { ...view(), channels: { feishuBot: true, feishuApp: true, email: false, cardCallbacks: enabled } } }) });
    render(<PushPage />);
    const label = await screen.findByText('飞书卡片交互');
    expect(label.nextElementSibling).toHaveTextContent(enabled ? '已配置' : '未启用');
  });
  it('shows an exhausted model quota in the existing budget panel', async () => {
    fakeApi({ 'GET /api/push': () => ({ status: 200, body: { ...view(), llm: { enabled: true, used: 300, limit: 300, remaining: 0 } } }) });
    render(<PushPage />);
    expect(await screen.findByText('今日模型额度已用尽（300 / 300）')).toBeInTheDocument();
  });
  it('enables configured email rules and confirms mailbox checks before retrying email', async () => {
    let enabled = false;
    const api = fakeApi({
      'GET /api/push': () => ({ status: 200, body: {
        ...view({ bot: false, outbox: [{ id: 'mail-1', kind: 'weekly_review', channel: 'email', title: 'Weekly review', status: 'unknown', attempts: 1, lastError: '结果未知', createdAt: '2026-11-16T01:30:00Z', sentAt: null }] }),
        channels: { feishuBot: false, feishuApp: false, email: true },
        rules: rules(false, null).map(rule => rule.kind === 'weekly_review' ? { ...rule, enabled, state: enabled ? 'on' : 'off' } : rule),
      } }),
      'PUT /api/push/rules/weekly_review': () => { enabled = true; return { status: 204 }; },
      'POST /api/push/outbox/mail-1/retry': () => ({ status: 200, body: {} }),
    });
    render(<PushPage />);
    await screen.findByText('周度价值复盘');
    const weekly = row('周度价值复盘');
    expect(within(weekly).getByRole('button', { name: '启用周度价值复盘' })).toBeEnabled();
    expect(screen.getByText('邮件', { selector: '.kv span' }).nextElementSibling).toHaveTextContent('已配置');
    await userEvent.click(within(weekly).getByRole('button', { name: '启用周度价值复盘' }));
    await screen.findByRole('button', { name: '停用周度价值复盘' });
    await userEvent.click(within(row('Weekly review')).getByRole('button', { name: '重发' }));
    expect(screen.getByText('确认收件箱没有收到再重发')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: '确认重发' }));
    expect(api.calls.filter(call => call.method !== 'GET').map(call => call.path)).toEqual(['/api/push/rules/weekly_review', '/api/push/outbox/mail-1/retry']);
  });
  it('shows private delivery bindings and synchronizes members through the real action endpoint', async () => {
    let synced = false;
    const api = fakeApi({
      'GET /api/push': () => ({ status: 200, body: {
        ...view(), channels: { feishuBot: true, feishuApp: true, email: false },
        rules: rules(true, null).map(rule => rule.kind === 'member_digest' ? { ...rule, state: 'on' } : rule),
        memberBindings: { total: 2, bound: synced ? 2 : 1, members: [{ id: 'staff', name: 'Acme staff', state: synced ? 'bound' : 'not_found' }] },
      } }),
      'POST /api/push/feishu/sync': () => { synced = true; return { status: 200, body: {} }; },
    });
    render(<PushPage />);
    expect(await screen.findByText('已绑定 1 / 2 人')).toBeInTheDocument();
    expect(screen.getByText('Acme staff：未匹配飞书账号')).toBeInTheDocument();
    expect(within(row('员工日报草稿')).getByRole('button', { name: '修改员工日报草稿时间' })).toBeEnabled();
    await userEvent.click(screen.getByRole('button', { name: '同步飞书成员' }));
    expect(await screen.findByText('已绑定 2 / 2 人')).toBeInTheDocument();
    expect(api.calls.some(call => call.method === 'POST' && call.path === '/api/push/feishu/sync')).toBe(true);
  });
  it('lists the four rules with their channel state and previews the team digest card', async () => {
    fakeApi({ 'GET /api/push': () => ({ status: 200, body: view() }) });
    render(<PushPage />);
    expect(await screen.findByText('团队日报汇总')).toBeInTheDocument();
    expect(within(row('员工日报草稿')).getByText('未接通')).toHaveAttribute('title', '飞书私聊需要接入飞书自建应用');
    expect(within(row('团队日报汇总')).getByText('次日 09:00')).toBeInTheDocument();
    expect(within(row('团队日报汇总')).getByText('启用')).toBeInTheDocument();
    expect(within(row('周度价值复盘')).getByText('周一 09:30')).toBeInTheDocument();
    expect(within(row('预算告警')).getByText('待设阈值')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '新建规则' })).toBeDisabled();
    expect(within(row('员工日报草稿')).getByRole('button', { name: '停用员工日报草稿' })).toBeDisabled();
    const preview = screen.getByLabelText('团队日报卡片预览');
    expect(within(preview).getByText('团队日报 · 11/09 周一')).toBeInTheDocument();
    expect(within(preview).getByText('Acme 管理员 · 价值分 62 · 任务 43')).toBeInTheDocument();
    expect(within(preview).getByText('缓存读取占 97%')).toBeInTheDocument();
  });

  it('switches a rule, changes its time and saves the budget in fen', async () => {
    const api = fakeApi({
      'GET /api/push': () => ({ status: 200, body: view() }),
      'PUT /api/push/rules/team_digest': () => ({ status: 204 }),
      'PUT /api/push/budget': () => ({ status: 204 }),
    });
    render(<PushPage />);
    await userEvent.click(await screen.findByRole('button', { name: '停用团队日报汇总' }));
    await userEvent.click(screen.getByRole('button', { name: '修改团队日报汇总时间' }));
    const time = screen.getByLabelText('团队日报汇总时间');
    await userEvent.clear(time);
    await userEvent.type(time, '08:30');
    await userEvent.click(screen.getByRole('button', { name: '保存团队日报汇总时间' }));
    await userEvent.type(screen.getByLabelText('单人单日成本上限（元）'), '300.5');
    await userEvent.click(screen.getByRole('button', { name: '保存成本上限' }));
    const writes = api.calls.filter(call => call.method === 'PUT').map(call => [call.path, call.body]);
    expect(writes).toEqual([
      ['/api/push/rules/team_digest', { enabled: false }],
      ['/api/push/rules/team_digest', { time: '08:30' }],
      ['/api/push/budget', { limit: 30_050 }],
    ]);
  });

  it('sends a test message and asks for confirmation before resending an unknown result', async () => {
    const unknown = { id: 'o1', kind: 'team_digest', title: '团队日报 · 11/09 周一', status: 'unknown', attempts: 1, lastError: '请求已发出但未收到响应', createdAt: '2026-11-10T01:30:00Z', sentAt: null };
    const api = fakeApi({
      'GET /api/push': () => ({ status: 200, body: view({ outbox: [unknown] }) }),
      'POST /api/push/test': () => ({ status: 200, body: { ...unknown, id: 'o2', kind: 'test', status: 'sent' } }),
      'POST /api/push/outbox/o1/retry': () => ({ status: 200, body: { ...unknown, status: 'sent' } }),
    });
    render(<PushPage />);
    await userEvent.click(await screen.findByRole('button', { name: '发送测试消息' }));
    expect(within(row('团队日报 · 11/09 周一')).getByText('结果未知')).toBeInTheDocument();
    await userEvent.click(within(row('团队日报 · 11/09 周一')).getByRole('button', { name: '重发' }));
    expect(screen.getByText('确认群里没有收到再重发')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: '确认重发' }));
    expect(api.calls.filter(call => call.method === 'POST').map(call => call.path)).toEqual(['/api/push/test', '/api/push/outbox/o1/retry']);
  });

  it('explains how to connect the group bot when it is not configured', async () => {
    fakeApi({ 'GET /api/push': () => ({ status: 200, body: view({ bot: false }) }) });
    render(<PushPage />);
    expect(await screen.findByText('在服务端环境变量配置 BOSS_FEISHU_BOT_WEBHOOK 并重启后接通')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '发送测试消息' })).not.toBeInTheDocument();
    expect(within(row('团队日报汇总')).getByText('未接通')).toHaveAttribute('title', '群机器人尚未配置');
  });

  it('tells non-administrators they cannot manage push rules', async () => {
    fakeApi({ 'GET /api/push': () => ({ status: 403, body: { error: 'FORBIDDEN' } }) });
    render(<PushPage />);
    expect(await screen.findByText('只有系统管理员可以管理推送规则')).toBeInTheDocument();
  });
});
