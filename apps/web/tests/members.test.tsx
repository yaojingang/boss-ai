import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { MeView, MemberView } from '../../../packages/contracts/src/members.js';
import { AuthContext } from '../src/auth.js';
import { MembersPage } from '../src/members.js';
import { ADMIN_ME, fakeApi, STAFF_ME } from './fake-api.js';

const DEPARTMENTS = [{ id: 'd-rd', name: '研发部', parentId: null, memberCount: 1 }];
const ROLES = [
  { role: 'employee', label: '员工', self: 'yes', team: 'no', prompts: 'no', configure: 'no' },
  { role: 'department_lead', label: '部门负责人', self: 'yes', team: 'department', prompts: 'department_audited', configure: 'no' },
  { role: 'boss', label: '老板', self: 'yes', team: 'org', prompts: 'org_audited', configure: 'no' },
  { role: 'system_admin', label: '系统管理员', self: 'yes', team: 'no', prompts: 'no', configure: 'yes' },
];
const admin: MemberView = { id: 'm-admin', kind: 'human', name: 'Acme 管理员', email: 'owner@example.com', status: 'active', department: null, owner: null, roles: ['boss', 'system_admin'], account: { status: 'active' } };
const staff: MemberView = { id: 'm-staff', kind: 'human', name: '研发员工', email: 'staff@example.com', status: 'active', department: { id: 'd-rd', name: '研发部' }, owner: null, roles: [], account: 'none' };

function renderAs(me: MeView) {
  return render(
    <AuthContext.Provider value={{ me, signOut: async () => {}, refresh: async () => {} }}>
      <MembersPage />
    </AuthContext.Provider>,
  );
}

function adminApi(extra: Parameters<typeof fakeApi>[0] = {}) {
  return fakeApi({
    'GET /api/members?limit=50': () => ({ status: 200, body: { items: [admin, staff], nextCursor: null } }),
    'GET /api/departments': () => ({ status: 200, body: DEPARTMENTS }),
    'GET /api/roles': () => ({ status: 200, body: ROLES }),
    ...extra,
  });
}

describe('members page', () => {
  it('lists members with department, roles and login status', async () => {
    adminApi();
    renderAs(ADMIN_ME);
    const row = (await screen.findByText('研发员工')).closest('tr')!;
    expect(within(row).getByText('研发部')).toBeInTheDocument();
    expect(within(row).getByText('未开通')).toBeInTheDocument();
    const adminRow = screen.getByText('Acme 管理员').closest('tr')!;
    expect(within(adminRow).getByText('老板')).toBeInTheDocument();
    expect(within(adminRow).getByText('系统管理员')).toBeInTheDocument();
  });

  it('renders the visibility table from the role definitions', async () => {
    adminApi();
    renderAs(ADMIN_ME);
    const leadRow = (await screen.findByRole('cell', { name: '部门负责人' })).closest('tr')!;
    expect(within(leadRow).getByText('本部门 · 记审计')).toBeInTheDocument();
    const bossRow = screen.getByRole('cell', { name: '老板' }).closest('tr')!;
    expect(within(bossRow).getByText('全员')).toBeInTheDocument();
    expect(within(bossRow).getByText('需记审计')).toBeInTheDocument();
  });

  it('adds a member with a login and refreshes the list', async () => {
    let items: MemberView[] = [admin, staff];
    const api = adminApi({
      'GET /api/members?limit=50': () => ({ status: 200, body: { items, nextCursor: null } }),
      'POST /api/members': call => {
        const created: MemberView = { ...staff, id: 'm-new', name: '新同事', email: 'new@example.com', account: { status: 'active' } };
        items = [...items, created];
        return { status: 201, body: { ...created, input: call.body } };
      },
    });
    renderAs(ADMIN_ME);
    await userEvent.click(await screen.findByRole('button', { name: '添加成员' }));
    await userEvent.type(screen.getByLabelText('姓名'), '新同事');
    await userEvent.type(screen.getByLabelText('邮箱'), 'new@example.com');
    await userEvent.selectOptions(screen.getByLabelText('部门'), 'd-rd');
    await userEvent.type(screen.getByLabelText('初始密码'), 'first password 1');
    await userEvent.click(screen.getByRole('button', { name: '保存' }));
    expect(await screen.findByText('新同事')).toBeInTheDocument();
    expect(api.calls.find(call => call.method === 'POST')?.body).toEqual({
      kind: 'human', name: '新同事', email: 'new@example.com', departmentId: 'd-rd', password: 'first password 1',
    });
  });

  it('asks for an owner when adding an agent and shows field errors from the API', async () => {
    adminApi({ 'POST /api/members': () => ({ status: 422, body: { error: 'VALIDATION', details: [{ path: 'ownerMemberId', message: 'AGENT_OWNER_REQUIRED' }] } }) });
    renderAs(ADMIN_ME);
    await userEvent.click(await screen.findByRole('button', { name: '添加成员' }));
    await userEvent.selectOptions(screen.getByLabelText('类型'), 'agent');
    expect(screen.queryByLabelText('初始密码')).not.toBeInTheDocument();
    expect(screen.getByLabelText('负责人')).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText('姓名'), '巡检 Agent');
    await userEvent.click(screen.getByRole('button', { name: '保存' }));
    expect(await screen.findByText('Agent 员工需要指定负责人')).toBeInTheDocument();
  });

  it('edits a member, grants a department lead role and revokes it', async () => {
    let grants: unknown[] = [];
    const api = adminApi({
      'PATCH /api/members/m-staff': () => ({ status: 200, body: { ...staff, name: '研发主管' } }),
      'GET /api/members/m-staff/grants': () => ({ status: 200, body: grants }),
      'POST /api/members/m-staff/grants': call => {
        grants = [{ id: 'g-1', role: 'department_lead', department: { id: 'd-rd', name: '研发部' }, validUntil: null, createdAt: '2026-11-09T10:00:00Z', input: call.body }];
        return { status: 201, body: grants[0] };
      },
      'DELETE /api/grants/g-1': () => {
        grants = [];
        return { status: 204 };
      },
    });
    renderAs(ADMIN_ME);
    const row = (await screen.findByText('研发员工')).closest('tr')!;
    await userEvent.click(within(row).getByRole('button', { name: '编辑' }));
    const name = await screen.findByLabelText('姓名');
    await userEvent.clear(name);
    await userEvent.type(name, '研发主管');
    await userEvent.click(screen.getByRole('button', { name: '保存' }));
    expect(api.calls.find(call => call.method === 'PATCH')?.body).toEqual({ name: '研发主管', departmentId: 'd-rd', status: 'active' });

    await userEvent.selectOptions(await screen.findByLabelText('角色'), 'department_lead');
    await userEvent.selectOptions(screen.getByLabelText('负责部门'), 'd-rd');
    await userEvent.click(screen.getByRole('button', { name: '授予' }));
    expect(api.calls.find(call => call.path === '/api/members/m-staff/grants' && call.method === 'POST')?.body).toEqual({ role: 'department_lead', departmentId: 'd-rd' });
    const grantRow = (await screen.findByText('部门负责人 · 研发部')).closest('.grant-row')!;
    await userEvent.click(within(grantRow as HTMLElement).getByRole('button', { name: '撤销' }));
    expect(await screen.findByText('暂无授权，按员工权限访问')).toBeInTheDocument();
  });

  it('shows the last-administrator protection message', async () => {
    adminApi({
      'GET /api/members/m-admin/grants': () => ({ status: 200, body: [{ id: 'g-admin', role: 'system_admin', department: null, validUntil: null, createdAt: '2026-11-09T10:00:00Z' }] }),
      'DELETE /api/grants/g-admin': () => ({ status: 422, body: { error: 'LAST_ADMIN' } }),
    });
    renderAs(ADMIN_ME);
    const row = (await screen.findByText('Acme 管理员')).closest('tr')!;
    await userEvent.click(within(row).getByRole('button', { name: '编辑' }));
    const grantRow = (await screen.findByText('系统管理员 · 全组织')).closest('.grant-row')!;
    await userEvent.click(within(grantRow as HTMLElement).getByRole('button', { name: '撤销' }));
    expect(await screen.findByText('组织至少需要保留一位系统管理员')).toBeInTheDocument();
  });

  it('disables management controls for members without the permission', async () => {
    fakeApi({
      'GET /api/members?limit=50': () => ({ status: 200, body: { items: [{ ...staff, account: null }], nextCursor: null } }),
      'GET /api/departments': () => ({ status: 200, body: DEPARTMENTS }),
      'GET /api/roles': () => ({ status: 200, body: ROLES }),
    });
    renderAs(STAFF_ME);
    await screen.findByText('研发员工');
    expect(screen.getByRole('button', { name: '添加成员' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '添加成员' })).toHaveAttribute('title', '需要系统管理员权限');
    expect(screen.queryByRole('button', { name: '编辑' })).not.toBeInTheDocument();
    expect(screen.queryByRole('columnheader', { name: '登录' })).not.toBeInTheDocument();
  });

  it('searches and loads more pages', async () => {
    const api = fakeApi({
      'GET /api/members?limit=50': () => ({ status: 200, body: { items: [admin], nextCursor: 'next-1' } }),
      'GET /api/members?limit=50&cursor=next-1': () => ({ status: 200, body: { items: [staff], nextCursor: null } }),
      'GET /api/members?limit=50&q=%E7%A0%94%E5%8F%91': () => ({ status: 200, body: { items: [staff], nextCursor: null } }),
      'GET /api/departments': () => ({ status: 200, body: DEPARTMENTS }),
      'GET /api/roles': () => ({ status: 200, body: ROLES }),
    });
    renderAs(ADMIN_ME);
    await userEvent.click(await screen.findByRole('button', { name: '加载更多' }));
    expect(await screen.findByText('研发员工')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '加载更多' })).not.toBeInTheDocument();
    await userEvent.type(screen.getByRole('searchbox', { name: '搜索成员' }), '研发{Enter}');
    expect(api.calls.some(call => call.path === '/api/members?limit=50&q=%E7%A0%94%E5%8F%91')).toBe(true);
  });

  it('adds a department', async () => {
    const api = adminApi({ 'POST /api/departments': () => ({ status: 201, body: { id: 'd-new', name: '交付部', parentId: null, memberCount: 0 } }) });
    renderAs(ADMIN_ME);
    await userEvent.type(await screen.findByLabelText('新部门名称'), '交付部');
    await userEvent.click(screen.getByRole('button', { name: '添加部门' }));
    expect(api.calls.find(call => call.path === '/api/departments' && call.method === 'POST')?.body).toEqual({ name: '交付部' });
  });

  it('reloads the member table after granting/revoking roles and resetting password', async () => {
    let roles: MemberView['roles'] = [];
    let account: MemberView['account'] = 'none';
    let grants: unknown[] = [];
    adminApi({
      'GET /api/members?limit=50': () => ({ status: 200, body: { items: [admin, { ...staff, roles, account }], nextCursor: null } }),
      'GET /api/members/m-staff/grants': () => ({ status: 200, body: grants }),
      'POST /api/members/m-staff/grants': () => {
        roles = ['department_lead'];
        grants = [{ id: 'g-1', role: 'department_lead', department: { id: 'd-rd', name: '研发部' }, validUntil: null, createdAt: '2026-11-09T10:00:00Z' }];
        return { status: 201, body: grants[0] };
      },
      'DELETE /api/grants/g-1': () => {
        roles = [];
        grants = [];
        return { status: 204 };
      },
      'PUT /api/members/m-staff/password': () => {
        account = { status: 'active' };
        return { status: 204 };
      },
    });
    renderAs(ADMIN_ME);
    const staffRow = () => screen.getByText('研发员工').closest('tr')!;
    await userEvent.click(within(await screen.findByText('研发员工').then(el => el.closest('tr')!)).getByRole('button', { name: '编辑' }));
    await userEvent.selectOptions(await screen.findByLabelText('角色'), 'department_lead');
    await userEvent.selectOptions(screen.getByLabelText('负责部门'), 'd-rd');
    await userEvent.click(screen.getByRole('button', { name: '授予' }));
    expect(await within(staffRow()).findByText('部门负责人')).toBeInTheDocument();

    const grantRow = screen.getByText('部门负责人 · 研发部').closest('.grant-row')!;
    await userEvent.click(within(grantRow as HTMLElement).getByRole('button', { name: '撤销' }));
    expect(await within(staffRow()).findByText('员工')).toBeInTheDocument();

    await userEvent.type(screen.getByLabelText('新密码'), 'new-valid-password-1');
    await userEvent.click(screen.getByRole('button', { name: '重置密码' }));
    expect(await within(staffRow()).findByText('已开通')).toBeInTheDocument();
  });

  it('keeps human owner choices when editing an agent found by search', async () => {
    const agent: MemberView = { id: 'm-agent', kind: 'agent', name: '巡检 Agent', email: null, status: 'active', department: null, owner: { id: 'm-staff', name: '研发员工' }, roles: [], account: null };
    adminApi({
      'GET /api/members?limit=50': () => ({ status: 200, body: { items: [admin, staff, agent], nextCursor: null } }),
      'GET /api/members?limit=50&q=%E5%B7%A1%E6%A3%80': () => ({ status: 200, body: { items: [agent], nextCursor: null } }),
      'GET /api/members/m-agent/grants': () => ({ status: 200, body: [] }),
    });
    renderAs(ADMIN_ME);
    await screen.findByText('巡检 Agent');
    await userEvent.type(screen.getByRole('searchbox', { name: '搜索成员' }), '巡检{Enter}');
    const row = (await screen.findByText('巡检 Agent')).closest('tr')!;
    await userEvent.click(within(row).getByRole('button', { name: '编辑' }));
    const ownerSelect = await screen.findByLabelText('负责人');
    expect(within(ownerSelect).getByRole('option', { name: '研发员工' })).toBeInTheDocument();
    expect(within(ownerSelect).getByRole('option', { name: 'Acme 管理员' })).toBeInTheDocument();
    expect(ownerSelect).toHaveValue('m-staff');
  });

  it('guides admin to self password menu when editing themselves and allows updating admin base path', async () => {
    let adminPath = '/';
    const selfAdmin: MemberView = { ...admin, id: ADMIN_ME.member.id };
    const api = adminApi({
      'GET /api/members?limit=50': () => ({ status: 200, body: { items: [selfAdmin, staff], nextCursor: null } }),
      'GET /api/members/m-yao/grants': () => ({ status: 200, body: [] }),
      'GET /api/site': () => ({ status: 200, body: { adminPath, locked: false } }),
      'PUT /api/site/admin-path': call => {
        adminPath = (call.body as { adminPath: string }).adminPath;
        return { status: 200, body: { adminPath, locked: false } };
      },
    });
    renderAs(ADMIN_ME);
    const selfRow = (await screen.findByText('Acme 管理员')).closest('tr')!;
    await userEvent.click(within(selfRow).getByRole('button', { name: '编辑' }));
    expect(screen.queryByRole('button', { name: '重置密码' })).not.toBeInTheDocument();
    expect(screen.getByText(/修改本人密码请点击左下角/)).toBeInTheDocument();

    const pathInput = await screen.findByLabelText('管理后台路径');
    await userEvent.clear(pathInput);
    await userEvent.type(pathInput, '/ops-console');
    await userEvent.click(screen.getByRole('button', { name: '更新路径' }));
    expect(await screen.findByText(/后台路径已更新为 \/ops-console/)).toBeInTheDocument();
    expect(api.calls.find(call => call.path === '/api/site/admin-path')?.body).toEqual({ adminPath: '/ops-console' });
  });

  it('refreshes current auth profile when editing self', async () => {
    const refresh = vi.fn(async () => {});
    const selfAdmin: MemberView = { ...admin, id: ADMIN_ME.member.id };
    adminApi({
      'GET /api/members?limit=50': () => ({ status: 200, body: { items: [selfAdmin, staff], nextCursor: null } }),
      [`PATCH /api/members/${ADMIN_ME.member.id}`]: () => ({ status: 200, body: { ...selfAdmin, department: { id: 'd-rd', name: '研发部' } } }),
      [`GET /api/members/${ADMIN_ME.member.id}/grants`]: () => ({ status: 200, body: [] }),
    });
    render(
      <AuthContext.Provider value={{ me: ADMIN_ME, signOut: async () => {}, refresh }}>
        <MembersPage />
      </AuthContext.Provider>,
    );
    const selfRow = (await screen.findByText('Acme 管理员')).closest('tr')!;
    await userEvent.click(within(selfRow).getByRole('button', { name: '编辑' }));
    await userEvent.selectOptions(screen.getByLabelText('部门'), 'd-rd');
    await userEvent.click(screen.getByRole('button', { name: '保存' }));
    expect(refresh).toHaveBeenCalledTimes(1);
  });
});
