import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it } from 'vitest';
import { App } from '../src/app.js';
import { ADMIN_ME, fakeApi, READY } from './fake-api.js';

const renderApp = () => render(<MemoryRouter initialEntries={['/overview']}><App /></MemoryRouter>);

describe('sign in', () => {
  it('shows the login page when there is no session', async () => {
    fakeApi({ 'GET /api/me': () => ({ status: 401, body: { error: 'UNAUTHENTICATED' } }) });
    renderApp();
    expect(await screen.findByRole('heading', { name: '登录 BOSS AI' })).toBeInTheDocument();
    expect(screen.queryByRole('navigation', { name: '主导航' })).not.toBeInTheDocument();
  });

  it('signs in and opens the shell with the member in the sidebar', async () => {
    let signedIn = false;
    const api = fakeApi({
      'GET /api/me': () => (signedIn ? { status: 200, body: ADMIN_ME } : { status: 401, body: { error: 'UNAUTHENTICATED' } }),
      'POST /api/auth/login': () => {
        signedIn = true;
        return { status: 200, body: ADMIN_ME };
      },
      'GET /readyz': () => READY,
    });
    renderApp();
    await userEvent.type(await screen.findByLabelText('账号'), 'owner@example.com');
    await userEvent.type(screen.getByLabelText('密码'), 'admin password 1');
    await userEvent.click(screen.getByRole('button', { name: '登录' }));
    expect(await screen.findByRole('navigation', { name: '主导航' })).toBeInTheDocument();
    expect(screen.getByText('Acme 团队 · 老板')).toBeInTheDocument();
    expect(api.calls.find(call => call.path === '/api/auth/login')?.body).toEqual({ email: 'owner@example.com', password: 'admin password 1' });
  });

  it('accepts an account name that is not an email address', async () => {
    fakeApi({ 'GET /api/me': () => ({ status: 401, body: { error: 'UNAUTHENTICATED' } }) });
    renderApp();
    const account = await screen.findByLabelText('账号');
    expect(account).toHaveAttribute('type', 'text');
    expect(account).toHaveAttribute('autocomplete', 'username');
  });

  it('explains wrong credentials without saying which part was wrong', async () => {
    fakeApi({
      'GET /api/me': () => ({ status: 401, body: { error: 'UNAUTHENTICATED' } }),
      'POST /api/auth/login': () => ({ status: 401, body: { error: 'INVALID_CREDENTIALS' } }),
    });
    renderApp();
    await userEvent.type(await screen.findByLabelText('账号'), 'owner@example.com');
    await userEvent.type(screen.getByLabelText('密码'), 'wrong');
    await userEvent.click(screen.getByRole('button', { name: '登录' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('账号或密码不正确，或账号已锁定');
  });

  it('reports when the API cannot be reached', async () => {
    fakeApi({ 'GET /api/me': () => ({ status: 503, body: { error: 'UNAVAILABLE' } }) });
    renderApp();
    expect(await screen.findByRole('alert')).toHaveTextContent('无法连接 API');
  });

  it('signs out with the CSRF header and returns to the login page', async () => {
    document.cookie = 'boss_csrf=csrf-token-value; path=/';
    let signedIn = true;
    const api = fakeApi({
      'GET /api/me': () => (signedIn ? { status: 200, body: ADMIN_ME } : { status: 401, body: { error: 'UNAUTHENTICATED' } }),
      'POST /api/auth/logout': () => {
        signedIn = false;
        return { status: 204 };
      },
      'GET /readyz': () => READY,
    });
    renderApp();
    await userEvent.click(await screen.findByRole('button', { name: /^Acme 管理员/ }));
    await userEvent.click(screen.getByRole('menuitem', { name: '退出登录' }));
    expect(await screen.findByRole('heading', { name: '登录 BOSS AI' })).toBeInTheDocument();
    expect(api.calls.find(call => call.path === '/api/auth/logout')?.headers['x-csrf-token']).toBe('csrf-token-value');
    document.cookie = 'boss_csrf=; max-age=0; path=/';
  });
});
