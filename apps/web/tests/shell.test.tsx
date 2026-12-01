import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';
import { AppRoutes } from '../src/app.js';
import { AuthContext } from '../src/auth.js';
import { NAV } from '../src/routes.js';
import { ADMIN_ME } from './fake-api.js';

const ready = { status: 'ready', database: 'ok', redis: 'ok', worker: 'ok' };

function renderAt(path: string) {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => (String(url) === '/readyz'
    ? new Response(JSON.stringify(ready), { status: 200 })
    : new Response(JSON.stringify({ error: 'NOT_FOUND' }), { status: 404 }))));
  return render(
    <AuthContext.Provider value={{ me: ADMIN_ME, signOut: async () => {}, refresh: async () => {} }}>
      <MemoryRouter initialEntries={[path]}><AppRoutes /></MemoryRouter>
    </AuthContext.Provider>,
  );
}

describe('application shell', () => {
  it('lists the fourteen pages in four groups', () => {
    renderAt('/overview');
    const nav = screen.getByRole('navigation', { name: '主导航' });
    expect(within(nav).getAllByRole('link')).toHaveLength(14);
    expect(NAV.map(group => group.title)).toEqual(['工作中心', '目标管理', '接入管理', '运营设置']);
    for (const group of NAV) expect(within(nav).getByText(group.title)).toBeInTheDocument();
  });

  it('redirects the root path to the team overview', () => {
    renderAt('/');
    expect(screen.getByRole('heading', { level: 1, name: '团队总览' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: '团队总览' })).toHaveAttribute('aria-current', 'page');
  });

  it('switches the title and active item when navigating', async () => {
    renderAt('/overview');
    await userEvent.click(screen.getByRole('link', { name: 'Token 用量' }));
    expect(screen.getByRole('heading', { level: 1, name: 'Token 用量' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Token 用量' })).toHaveAttribute('aria-current', 'page');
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
});
