import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { SystemsPage } from '../src/systems.js';
import { fakeApi as baseFakeApi } from './fake-api.js';

const fakeApi=(routes:Parameters<typeof baseFakeApi>[0])=>baseFakeApi({'GET /api/integrations/liekan':()=>({status:200,body:{enabled:false,gateway:false,oidc:false,outputs:[]}}),...routes});

const source = { id: 'source-1', name: 'Acme reports', kind: 'system', status: 'active', events: 0, lastSeenAt: null };
const member = { id: '11111111-1111-4111-8111-111111111111', name: 'Acme staff', email: 'staff@example.com', status: 'active' };
const key = { id: 'key-1', prefix: 'boss_abcdefgh', scopes: ['events:write'], allowedMemberIds: [member.id], expiresAt: null, revokedAt: null, createdAt: '2026-11-13T00:00:00Z' };

describe('system integration page', () => {
  it('clears the previous key cursor when switching to a source whose configuration fails', async () => {
    fakeApi({
      'GET /api/sources': () => ({ status: 200, body: { items: [source, { ...source, id: 'source-2', name: 'Acme second' }], nextCursor: null } }),
      'GET /api/members': () => ({ status: 200, body: { items: [member], nextCursor: null } }),
      'GET /api/sources/source-1/keys': () => ({ status: 200, body: { items: [key], nextCursor: 'key-1' } }),
      'GET /api/sources/source-2/keys': () => ({ status: 500 }),
    });
    render(<SystemsPage />);
    await userEvent.click(await screen.findByRole('button', { name: '配置 Acme reports' }));
    expect(await screen.findByRole('button', { name: '加载更多密钥' })).toBeEnabled();
    await userEvent.click(screen.getByRole('button', { name: '配置 Acme second' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('密钥配置加载失败');
    expect(screen.queryByRole('button', { name: '加载更多密钥' })).not.toBeInTheDocument();
  });
  it('deduplicates newly created sources and keys encountered again on a later page', async () => {
    const created = { ...source, id: 'source-2', name: 'Acme second' };
    const otherKey = { ...key, id: 'key-2', prefix: 'boss_second' };
    fakeApi({
      'GET /api/sources': call => ({ status: 200, body: { items: call.path.includes('cursor') ? [created] : [source], nextCursor: call.path.includes('cursor') ? null : 'source-1' } }),
      'POST /api/sources': () => ({ status: 201, body: created }),
      'GET /api/members': () => ({ status: 200, body: { items: [member], nextCursor: null } }),
      'GET /api/sources/source-2/keys': call => ({ status: 200, body: { items: call.path.includes('cursor') ? [otherKey] : [key], nextCursor: call.path.includes('cursor') ? null : 'key-1' } }),
      'POST /api/sources/source-2/keys': () => ({ status: 201, body: { ...otherKey, token: 'boss_second_secret' } }),
    });
    render(<SystemsPage />);
    await userEvent.click(await screen.findByRole('button', { name: '新建接入' }));
    await userEvent.type(screen.getByLabelText('系统名称'), 'Acme second');
    await userEvent.click(screen.getByRole('button', { name: '保存接入' }));
    await userEvent.click(await screen.findByRole('button', { name: '加载更多系统' }));
    expect(screen.getAllByRole('heading', { name: 'Acme second' })).toHaveLength(1);
    await userEvent.click(screen.getByRole('button', { name: '配置 Acme second' }));
    await userEvent.click(await screen.findByLabelText('Acme staff · staff@example.com'));
    await userEvent.click(screen.getByRole('button', { name: '生成密钥' }));
    await userEvent.click(await screen.findByRole('button', { name: '已保存密钥' }));
    await userEvent.click(screen.getByRole('button', { name: '加载更多密钥' }));
    expect(screen.getAllByRole('cell', { name: 'boss_second' })).toHaveLength(1);
  });
  it('creates a source and scoped key, shows the secret once and confirms revocation', async () => {
    let created = false;
    let issued = false;
    let revoked = false;
    const api = fakeApi({
      'GET /api/sources': () => ({ status: 200, body: { items: created ? [source] : [], nextCursor: null } }),
      'POST /api/sources': () => { created = true; return { status: 201, body: source }; },
      'GET /api/members': () => ({ status: 200, body: { items: [member], nextCursor: null } }),
      'GET /api/sources/source-1/keys': () => ({ status: 200, body: { items: issued ? [{ ...key, revokedAt: revoked ? '2026-11-13T01:00:00Z' : null }] : [], nextCursor: null } }),
      'POST /api/sources/source-1/keys': () => { issued = true; return { status: 201, body: { ...key, token: 'boss_once_only_secret' } }; },
      'DELETE /api/keys/key-1': () => { revoked = true; return { status: 204 }; },
    });
    render(<SystemsPage />);
    await userEvent.click(await screen.findByRole('button', { name: '新建接入' }));
    expect(screen.getByRole('button', { name: '保存接入' })).toBeDisabled();
    await userEvent.type(screen.getByLabelText('系统名称'), 'Acme reports');
    await userEvent.click(screen.getByRole('button', { name: '保存接入' }));
    await screen.findByRole('heading', { name: 'Acme reports' });
    await userEvent.click(screen.getByRole('button', { name: '配置 Acme reports' }));
    await screen.findByRole('group', { name: '授权成员' });
    expect(screen.getByRole('button', { name: '生成密钥' })).toBeDisabled();
    await userEvent.click(screen.getByLabelText('Acme staff · staff@example.com'));
    await userEvent.click(screen.getByRole('button', { name: '生成密钥' }));
    expect(await screen.findByDisplayValue('boss_once_only_secret')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: '已保存密钥' }));
    expect(screen.queryByDisplayValue('boss_once_only_secret')).not.toBeInTheDocument();
    await userEvent.click(await screen.findByRole('button', { name: `吊销 ${key.prefix}` }));
    expect(api.calls.some(call => call.method === 'DELETE')).toBe(false);
    await userEvent.click(screen.getByRole('button', { name: '确认吊销' }));
    expect(await screen.findByText('已吊销')).toBeInTheDocument();
    expect(api.calls.filter(call => call.method === 'POST').map(call => call.body)).toEqual([
      { name: 'Acme reports', kind: 'system' }, { scopes: ['events:write'], allowedMemberIds: [member.id] },
    ]);
  });

  it('shows denied, failed and unavailable states truthfully', async () => {
    fakeApi({ 'GET /api/sources': () => ({ status: 403, body: { error: 'FORBIDDEN' } }) });
    const rendered = render(<SystemsPage />);
    expect(await screen.findByText('只有系统管理员可以管理系统接入')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '新建接入' })).not.toBeInTheDocument();
    rendered.unmount();
    fakeApi({ 'GET /api/sources': () => ({ status: 500, body: {} }) });
    render(<SystemsPage />);
    expect(await screen.findByRole('alert')).toHaveTextContent('系统接入加载失败');
    const git = screen.getByRole('heading', { name: 'Gitee / GitHub' }).closest('.card')!;
    expect(within(git as HTMLElement).getByRole('button', { name: '配置' })).toBeDisabled();
    expect(within(git as HTMLElement).getByText('未启用')).toBeInTheDocument();
  });

  it('retains an issued secret when the subsequent key list refresh fails', async () => {
    let issued = false;
    fakeApi({
      'GET /api/sources': () => ({ status: 200, body: { items: [source], nextCursor: null } }),
      'GET /api/members': () => ({ status: 200, body: { items: [member], nextCursor: null } }),
      'GET /api/sources/source-1/keys': () => issued ? { status: 500 } : { status: 200, body: { items: [], nextCursor: null } },
      'POST /api/sources/source-1/keys': () => { issued = true; return { status: 201, body: { ...key, token: 'boss_preserved_secret' } }; },
    });
    render(<SystemsPage />);
    await userEvent.click(await screen.findByRole('button', { name: '配置 Acme reports' }));
    await userEvent.click(await screen.findByLabelText('Acme staff · staff@example.com'));
    await userEvent.click(screen.getByRole('button', { name: '生成密钥' }));
    expect(await screen.findByDisplayValue('boss_preserved_secret')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '生成密钥' })).toBeDisabled();
  });
});

it('offers an executable usage payload and creates a usage-only key', async () => {
  const api = fakeApi({
    'GET /api/sources': () => ({status:200,body:{items:[source],nextCursor:null}}),
    'GET /api/members': () => ({status:200,body:{items:[member],nextCursor:null}}),
    'GET /api/sources/source-1/keys': () => ({status:200,body:{items:[],nextCursor:null}}),
    'POST /api/sources/source-1/keys': () => ({status:201,body:{...key,scopes:['usage:write'],token:'boss_example_secret'}}),
  });
  render(<SystemsPage />);
  const panel=screen.getByRole('heading',{name:'上报 Token 用量'}).closest('section')!;
  expect(panel).toHaveTextContent('externalId');expect(panel).toHaveTextContent('usage:write');expect(panel).not.toHaveTextContent('未启用');
  await userEvent.click(await screen.findByRole('button',{name:'配置 Acme reports'}));
  const permission=screen.getByLabelText(/接口权限/);await userEvent.clear(permission);await userEvent.type(permission,'usage:write');
  await userEvent.click(await screen.findByLabelText('Acme staff · staff@example.com'));await userEvent.click(screen.getByRole('button',{name:'生成密钥'}));
  expect(api.calls.find(call=>call.method==='POST')?.body).toEqual({scopes:['usage:write'],allowedMemberIds:[member.id]});
});

it('allows authorizing active agent members without email and shows their name in key rows', async () => {
  const agent = { id: '22222222-2222-4222-8222-222222222222', kind: 'agent', name: '构建 Agent', email: null, status: 'active' };
  const agentKey = { ...key, id: 'key-agent', prefix: 'boss_agentkey', scopes: ['skills:run'], allowedMemberIds: [agent.id] };
  const api = fakeApi({
    'GET /api/sources': () => ({ status: 200, body: { items: [source], nextCursor: null } }),
    'GET /api/members': () => ({ status: 200, body: { items: [member, agent], nextCursor: null } }),
    'GET /api/sources/source-1/keys': () => ({ status: 200, body: { items: [agentKey], nextCursor: null } }),
    'POST /api/sources/source-1/keys': () => ({ status: 201, body: { ...agentKey, id: 'key-agent-2', token: 'boss_agent_secret' } }),
  });
  render(<SystemsPage />);
  await userEvent.click(await screen.findByRole('button', { name: '配置 Acme reports' }));
  expect(await screen.findByRole('cell', { name: '构建 Agent' })).toBeInTheDocument();
  expect(screen.queryByText('已停用成员')).not.toBeInTheDocument();
  await userEvent.click(screen.getByLabelText('构建 Agent · Agent 员工'));
  await userEvent.click(screen.getByRole('button', { name: '生成密钥' }));
  expect(api.calls.find(call => call.method === 'POST')?.body).toEqual({ scopes: ['events:write'], allowedMemberIds: [agent.id] });
});
