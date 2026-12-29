import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';
import type { MeView } from '../../../packages/contracts/src/members.js';
import { AppRoutes } from '../src/app.js';
import { AuthContext } from '../src/auth.js';
import { adminHref, getAdminBasePath } from '../src/base-path.js';
import { NAV } from '../src/routes.js';
import { ADMIN_ME, LEAD_ME, STAFF_ME, SYSADMIN_ME } from './fake-api.js';

const ready = { status: 'ready', database: 'ok', redis: 'ok', worker: 'ok' };

function renderAt(path: string, me: MeView = ADMIN_ME) {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => (String(url) === '/readyz'
    ? new Response(JSON.stringify(ready), { status: 200 })
    : new Response(JSON.stringify({ error: 'NOT_FOUND' }), { status: 404 }))));
  return render(
    <AuthContext.Provider value={{ me, signOut: async () => {}, refresh: async () => {} }}>
      <MemoryRouter initialEntries={[path]}><AppRoutes /></MemoryRouter>
    </AuthContext.Provider>,
  );
}

describe('application shell', () => {
  it('lists the thirteen pages in four groups without standalone overview/model items or spaces in OKR管理/AI工作台', () => {
    renderAt('/dashboard');
    const nav = screen.getByRole('navigation', { name: '主导航' });
    expect(within(nav).getAllByRole('link')).toHaveLength(13);
    expect(NAV.map(group => group.title)).toEqual(['工作中心', '目标管理', '接入管理', '运营设置']);
    expect(within(nav).getAllByRole('link').map(link => link.textContent)).toEqual([
      '数据看板', '员工日报', '用量明细', '任务价值',
      'OKR管理', '关键项目', '关键任务',
      '系统接入', 'Skill 接入', '本机采集',
      'AI工作台', '消息推送', '成员权限',
    ]);
    expect(within(nav).queryByRole('link', { name: '团队总览' })).not.toBeInTheDocument();
    expect(within(nav).queryByRole('link', { name: '价值模型' })).not.toBeInTheDocument();
    for (const group of NAV) expect(within(nav).getByText(group.title)).toBeInTheDocument();
  });

  it('redirects /model to the workbenches value model tab for authorized roles and blocks employees', () => {
    const { unmount } = renderAt('/model', ADMIN_ME);
    expect(screen.getByRole('heading', { level: 1, name: 'AI工作台' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'AI工作台' })).toHaveAttribute('aria-current', 'page');
    expect(screen.getByRole('tab', { name: '价值模型' })).toHaveAttribute('aria-selected', 'true');
    unmount();

    renderAt('/model', STAFF_ME);
    expect(screen.getByText('无权访问')).toBeInTheDocument();
  });

  it('redirects /overview to the dashboard team overview tab for team roles and blocks employees', () => {
    const { unmount } = renderAt('/overview', ADMIN_ME);
    expect(screen.getByRole('heading', { level: 1, name: '数据看板' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: '数据看板' })).toHaveAttribute('aria-current', 'page');
    expect(screen.getByRole('tab', { name: '团队总览' })).toHaveAttribute('aria-selected', 'true');
    unmount();

    renderAt('/overview', STAFF_ME);
    expect(screen.getByText('无权访问')).toBeInTheDocument();
  });

  it('redirects the root path to the data dashboard and puts it first in navigation', () => {
    renderAt('/');
    expect(screen.getByRole('heading', { level: 1, name: '数据看板' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: '数据看板' })).toHaveAttribute('aria-current', 'page');
    const nav = screen.getByRole('navigation', { name: '主导航' });
    expect(within(nav).getAllByRole('link')[0]).toHaveAccessibleName('数据看板');
  });

  it('switches the title and active item when navigating', async () => {
    renderAt('/overview');
    await userEvent.click(screen.getByRole('link', { name: '用量明细' }));
    expect(screen.getByRole('heading', { level: 1, name: '用量明细' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: '用量明细' })).toHaveAttribute('aria-current', 'page');
  });

  it('links the top bar shortcut to the digest page', () => {
    renderAt('/usage');
    expect(screen.getByRole('link', { name: '我的日报' })).toHaveAttribute('href', '/digest');
  });

  it('shows a not-found message for unknown paths', () => {
    renderAt('/nowhere');
    expect(screen.getByRole('heading', { level: 1, name: '页面不存在' })).toBeInTheDocument();
  });

  it('opens the connected Skill registry in the shell', () => {
    renderAt('/skills');
    expect(screen.getByRole('heading',{name:/Skill 注册表/})).toBeInTheDocument();
    expect(screen.queryByText('未接通')).not.toBeInTheDocument();
  });

  it('lets a signed-in user change their own password from the sidebar menu', async () => {
    const calls: { url: string; method: string; body: unknown }[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url: String(url), method: init?.method ?? 'GET', body: init?.body ? JSON.parse(String(init.body)) : undefined });
      if (String(url) === '/api/auth/password' && init?.method === 'PUT') {
        const body = JSON.parse(String(init.body)) as { currentPassword: string };
        return body.currentPassword === 'wrong pass 1'
          ? new Response(JSON.stringify({ error: 'INVALID_CURRENT_PASSWORD' }), { status: 422, headers: { 'Content-Type': 'application/json' } })
          : new Response(null, { status: 204 });
      }
      return new Response(JSON.stringify({ error: 'NOT_FOUND' }), { status: 404 });
    }));
    render(
      <AuthContext.Provider value={{ me: ADMIN_ME, signOut: async () => {}, refresh: async () => {} }}>
        <MemoryRouter initialEntries={['/overview']}><AppRoutes /></MemoryRouter>
      </AuthContext.Provider>,
    );
    await userEvent.click(screen.getByRole('button', { name: /Acme 管理员/ }));
    await userEvent.click(screen.getByRole('menuitem', { name: '修改密码' }));
    const panel = screen.getByRole('region', { name: '修改密码' });
    await userEvent.type(within(panel).getByLabelText('当前密码'), 'wrong pass 1');
    await userEvent.type(within(panel).getByLabelText('新密码'), 'new secure pass 2');
    await userEvent.type(within(panel).getByLabelText('确认新密码'), 'new secure pass 2');
    await userEvent.click(within(panel).getByRole('button', { name: '保存新密码' }));
    expect(await within(panel).findByRole('alert')).toHaveTextContent('当前密码不正确');

    await userEvent.clear(within(panel).getByLabelText('当前密码'));
    await userEvent.type(within(panel).getByLabelText('当前密码'), 'admin password 1');
    await userEvent.click(within(panel).getByRole('button', { name: '保存新密码' }));
    expect(await within(panel).findByRole('status')).toHaveTextContent('密码已更新');
    expect(calls.filter(c => c.url === '/api/auth/password')).toHaveLength(2);
  });

  it('reads dynamic admin base path from injected meta tag', () => {
    expect(getAdminBasePath()).toBeUndefined();
    const meta = document.createElement('meta');
    meta.setAttribute('name', 'boss-admin-path');
    meta.setAttribute('content', '/ops-7f3a');
    document.head.appendChild(meta);
    try {
      expect(getAdminBasePath()).toBe('/ops-7f3a');
      expect(adminHref('/ops-7f3a', '/members')).toBe('/ops-7f3a/members');
    } finally {
      meta.remove();
    }
  });

  it('approves an admin CLI device code from /cli-auth with permanent expiry by default', async () => {
    const approveBodies: unknown[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (String(url) === '/api/admin-cli/device/ABCD-1234') {
        return new Response(JSON.stringify({ deviceName: 'Work Mac', scopes: ['admin:self', 'admin:data:read'] }), { status: 200 });
      }
      if (String(url) === '/api/admin-cli/device/approve' && init?.method === 'POST') {
        approveBodies.push(JSON.parse(String(init.body)));
        return new Response(null, { status: 204 });
      }
      return new Response(JSON.stringify({ error: 'NOT_FOUND' }), { status: 404 });
    }));
    render(
      <AuthContext.Provider value={{ me: ADMIN_ME, signOut: async () => {}, refresh: async () => {} }}>
        <MemoryRouter initialEntries={['/cli-auth?code=ABCD-1234']}><AppRoutes /></MemoryRouter>
      </AuthContext.Provider>,
    );
    expect(await screen.findByText(/Work Mac/)).toBeInTheDocument();
    expect(screen.getByLabelText('CLI 授权有效期')).toHaveValue('never');
    // Editing the code input clears stale device preview so a different code cannot be blindly approved
    await userEvent.type(screen.getByLabelText('CLI 授权码'), 'X');
    expect(screen.queryByRole('button', { name: '确认授权' })).not.toBeInTheDocument();
    await userEvent.clear(screen.getByLabelText('CLI 授权码'));
    await userEvent.type(screen.getByLabelText('CLI 授权码'), 'ABCD-1234');
    await userEvent.click(screen.getByRole('button', { name: '核对授权码' }));
    expect(await screen.findByText(/Work Mac/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: '确认授权' }));
    expect(await screen.findByRole('status')).toHaveTextContent('已批准设备「Work Mac」的管理员 CLI 授权');
    expect(approveBodies).toEqual([{ userCode: 'ABCD-1234', expiresInDays: null }]);
  });

  it('blocks non-super-admins (employee, department lead, boss-only) from /cli-auth', () => {
    const bossOnly: MeView = {
      ...ADMIN_ME,
      member: { id: 'm-boss', name: '老板', email: 'boss@example.com', kind: 'human' },
      roles: ['employee', 'boss'],
      permissions: ['boss.self.view', 'boss.team.view'],
    };
    for (const nonAdmin of [STAFF_ME, LEAD_ME, bossOnly]) {
      const { unmount } = renderAt('/cli-auth?code=ABCD-1234', nonAdmin);
      expect(screen.getByText('无权访问')).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: '确认授权' })).not.toBeInTheDocument();
      unmount();
    }
  });

  it('gives an employee a personal workspace with department and role and hides admin menus', async () => {
    renderAt('/', STAFF_ME);
    expect(screen.getByRole('heading', { level: 1, name: '数据看板' })).toBeInTheDocument();
    const nav = screen.getByRole('navigation', { name: '主导航' });
    expect(within(nav).getAllByRole('link')).toHaveLength(9);
    expect(within(nav).getByText('个人中心')).toBeInTheDocument();
    expect(within(nav).queryByText('运营设置')).not.toBeInTheDocument();
    expect(within(nav).queryByRole('link', { name: '团队总览' })).not.toBeInTheDocument();
    expect(within(nav).queryByRole('link', { name: '成员权限' })).not.toBeInTheDocument();
    expect(within(nav).queryByRole('link', { name: '系统接入' })).not.toBeInTheDocument();
    expect(within(nav).queryByRole('link', { name: 'AI工作台' })).not.toBeInTheDocument();
    expect(within(nav).queryByRole('link', { name: '消息推送' })).not.toBeInTheDocument();
    expect(within(nav).queryByRole('link', { name: '价值模型' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /研发员工/ })).toHaveTextContent('研发部 · 员工');

    await userEvent.click(screen.getByRole('button', { name: '我的账号与权限' }));
    const profile = screen.getByRole('region', { name: '我的账号与权限' });
    expect(within(profile).getByText('研发员工')).toBeInTheDocument();
    expect(within(profile).getByText('staff@example.com')).toBeInTheDocument();
    expect(within(profile).getByText('研发部')).toBeInTheDocument();
    expect(within(profile).getByText('员工')).toBeInTheDocument();
    expect(within(profile).getByText('仅本人')).toBeInTheDocument();
    expect(within(profile).queryByRole('link', { name: '进入管理员后台' })).not.toBeInTheDocument();

    await userEvent.click(within(profile).getByRole('button', { name: '修改密码' }));
    expect(screen.getByRole('region', { name: '修改密码' })).toBeInTheDocument();

    // Navigating to another page automatically closes the open top panel
    await userEvent.click(within(nav).getByRole('link', { name: '用量明细' }));
    expect(screen.queryByRole('region', { name: '修改密码' })).not.toBeInTheDocument();
  });

  it('blocks an employee from directly opening admin routes', () => {
    renderAt('/members', STAFF_ME);
    expect(screen.getByText('无权访问')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: '返回我的工作台' })).toHaveAttribute('href', '/dashboard');
  });

  it('shows department lead workspace with managed department and hides sysadmin-only pages', async () => {
    renderAt('/', LEAD_ME);
    expect(screen.getByRole('heading', { level: 1, name: '数据看板' })).toBeInTheDocument();
    const nav = screen.getByRole('navigation', { name: '主导航' });
    expect(within(nav).getAllByRole('link')).toHaveLength(11);
    expect(within(nav).getByRole('link', { name: 'AI工作台' })).toBeInTheDocument();
    expect(within(nav).getByRole('link', { name: '成员权限' })).toBeInTheDocument();
    expect(within(nav).queryByRole('link', { name: '系统接入' })).not.toBeInTheDocument();
    expect(within(nav).queryByRole('link', { name: '消息推送' })).not.toBeInTheDocument();
    expect(within(nav).queryByRole('link', { name: '价值模型' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /研发负责人/ })).toHaveTextContent('研发部 · 部门负责人');

    await userEvent.click(screen.getByRole('button', { name: /研发负责人/ }));
    await userEvent.click(screen.getByRole('menuitem', { name: '账号与权限' }));
    const profile = screen.getByRole('region', { name: '我的账号与权限' });
    expect(within(profile).getByText('负责部门')).toBeInTheDocument();
    expect(within(profile).getByText('本部门')).toBeInTheDocument();
  });

  it('routes a pure system administrator to the user management console by default', async () => {
    renderAt('/', SYSADMIN_ME);
    expect(screen.getByRole('heading', { level: 1, name: '成员权限' })).toBeInTheDocument();
    const nav = screen.getByRole('navigation', { name: '主导航' });
    expect(within(nav).getAllByRole('link')).toHaveLength(13);
    expect(within(nav).queryByRole('link', { name: '团队总览' })).not.toBeInTheDocument();
    expect(within(nav).queryByRole('link', { name: '价值模型' })).not.toBeInTheDocument();
    expect(within(nav).getByRole('link', { name: '系统接入' })).toBeInTheDocument();
    expect(within(nav).getByRole('link', { name: 'AI工作台' })).toBeInTheDocument();
    expect(within(nav).getByRole('link', { name: '消息推送' })).toBeInTheDocument();
    expect(within(nav).getByRole('link', { name: '成员权限' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /运维管理员/ })).toHaveTextContent('运维部 · 系统管理员');

    await userEvent.click(screen.getByRole('button', { name: '我的账号与权限' }));
    const profile = screen.getByRole('region', { name: '我的账号与权限' });
    expect(within(profile).getByText('可管理用户、密码、部门与系统配置')).toBeInTheDocument();
    expect(within(profile).getByRole('link', { name: '进入管理员后台' })).toHaveAttribute('href', '/members');
  });
});
