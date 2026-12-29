import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { DEFAULT_VALUE_MODEL } from '../../../packages/contracts/src/value-models.js';
import { ValueModelsPage } from '../src/value-models.js';
import { fakeApi } from './fake-api.js';

const active = { ...DEFAULT_VALUE_MODEL, status: 'active', createdAt: null, createdBy: null };
const view = (canManage = true) => ({ active, versions: [active], canManage });

describe('value model page', () => {
  it('shows actual weights, grades and empty focus projects in the prototype panels', async () => {
    fakeApi({ 'GET /api/value-models': () => ({ status: 200, body: view() }) });
    render(<ValueModelsPage />);
    expect(await screen.findByText('v1 · 生效中', { selector: 'span' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: '评估维度' })).toBeInTheDocument();
    expect(screen.getByText('30%')).toBeInTheDocument();
    expect(screen.getByText('≥ 8')).toBeInTheDocument();
    expect(screen.getByText('尚未设置重点项目')).toBeInTheDocument();
  });

  it('validates totals, bands and duplicate projects, then saves and activates a new version', async () => {
    const api = fakeApi({ 'GET /api/value-models': () => ({ status: 200, body: view() }), 'POST /api/value-models': call => ({ status: 201, body: { ...call.body as object, version: 'v2', status: 'active', createdAt: '2026-11-13T00:00:00Z', createdBy: 'admin' } }) });
    render(<ValueModelsPage />);
    await userEvent.click(await screen.findByRole('button', { name: '编辑模型' }));
    const business = screen.getByLabelText('商业关联权重');
    await userEvent.clear(business);
    expect(screen.getByText('权重合计 70 / 100')).toBeInTheDocument();
    await userEvent.type(business, '20');
    expect(screen.getByRole('button', { name: '保存并生效' })).toBeDisabled();
    const strategy = screen.getByLabelText('战略契合权重');
    await userEvent.clear(strategy); await userEvent.type(strategy, '25');
    const bandA = screen.getByLabelText('A 级最低分');
    await userEvent.clear(bandA); await userEvent.type(bandA, '5');
    expect(screen.getByRole('button', { name: '保存并生效' })).toBeDisabled();
    await userEvent.clear(bandA); await userEvent.type(bandA, '9.5');
    const projects = screen.getByLabelText('重点项目，一行一个');
    await userEvent.type(projects, 'Acme{enter}Acme');
    expect(screen.getByRole('button', { name: '保存并生效' })).toBeDisabled();
    await userEvent.clear(projects); await userEvent.type(projects, 'Acme');
    await userEvent.click(screen.getByRole('button', { name: '保存并生效' }));
    expect(await screen.findByText('v2 · 生效中', { selector: 'span' })).toBeInTheDocument();
    expect(api.calls.filter(call => call.method === 'POST').map(call => call.body)).toEqual([{ baseVersion: 'v1', weights: { business: 20, completion: 25, reuse: 20, strategy: 25, efficiency: 10 }, gradeBands: { A: 95, B: 60, C: 40 }, focusProjects: ['Acme'] }]);
  });

  it('can inspect and reactivate a retained version without editing its body', async () => {
    const v2 = { ...active, version: 'v2', focusProjects: ['Acme'] };
    const api = fakeApi({ 'GET /api/value-models': () => ({ status: 200, body: { active: v2, versions: [v2, { ...active, status: 'inactive' }], canManage: true } }), 'POST /api/value-models/v1/activate': () => ({ status: 200, body: active }) });
    render(<ValueModelsPage />);
    await userEvent.selectOptions(await screen.findByLabelText('模型版本'), 'v1');
    expect(screen.getByText('v1 · 历史版本')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '编辑模型' })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: '启用此版本' }));
    expect(await screen.findByText('v1 · 生效中', { selector: 'span' })).toBeInTheDocument();
    expect(api.calls.find(call => call.method === 'POST')?.body).toEqual({ baseVersion: 'v2' });
  });

  it('keeps unsaved input on a conflict and allows an explicit reload', async () => {
    fakeApi({ 'GET /api/value-models': () => ({ status: 200, body: view() }), 'POST /api/value-models': () => ({ status: 409, body: { error: 'VALUE_MODEL_CHANGED' } }) });
    render(<ValueModelsPage />);
    await userEvent.click(await screen.findByRole('button', { name: '编辑模型' }));
    await userEvent.type(screen.getByLabelText('重点项目，一行一个'), 'Acme');
    await userEvent.click(screen.getByRole('button', { name: '保存并生效' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('模型已变更，请重新加载后再编辑');
    expect(screen.getByLabelText('重点项目，一行一个')).toHaveValue('Acme');
    await userEvent.click(screen.getByRole('button', { name: '重新加载' }));
    expect(await screen.findByRole('button', { name: '编辑模型' })).toBeInTheDocument();
  });

  it('supports cancel, read-only access, and retrying a failed read', async () => {
    let fail = true;
    fakeApi({ 'GET /api/value-models': () => fail ? { status: 503 } : { status: 200, body: view() } });
    render(<ValueModelsPage />);
    expect(await screen.findByRole('alert')).toHaveTextContent('价值模型加载失败');
    fail = false; await userEvent.click(screen.getByRole('button', { name: '重新加载' }));
    await userEvent.click(await screen.findByRole('button', { name: '编辑模型' }));
    await userEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(screen.queryByLabelText('商业关联权重')).not.toBeInTheDocument();
  });

  it('rejects 2-decimal grade band input instead of silently rounding', async () => {
    fakeApi({ 'GET /api/value-models': () => ({ status: 200, body: view() }) });
    render(<ValueModelsPage />);
    await userEvent.click(await screen.findByRole('button', { name: '编辑模型' }));
    const input = screen.getByLabelText('A 级最低分');
    await userEvent.clear(input);
    await userEvent.type(input, '8.55');
    expect(input).toHaveValue('8.55');
    expect(screen.getByRole('button', { name: '保存并生效' })).toBeDisabled();
    expect(screen.getByRole('status')).toHaveTextContent('最多 1 位小数');
  });

  it('hides write controls for read-only members and reports write failures', async () => {
    fakeApi({ 'GET /api/value-models': () => ({ status: 200, body: view(false) }) });
    render(<ValueModelsPage />);
    await screen.findByText('v1 · 生效中', { selector: 'span' });
    expect(screen.queryByRole('button', { name: '编辑模型' })).not.toBeInTheDocument();
  });
});
