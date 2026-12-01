import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Navigate, NavLink, Route, Routes, useLocation } from 'react-router-dom';
import type { MeView } from '../../../packages/contracts/src/members.js';
import { api, ApiError } from './api.js';
import { AuthContext, roleSummary, useAuth, type AuthValue } from './auth.js';
import { Icon } from './icons.js';
import { LoginPage } from './login.js';
import { CollectorPage } from './collector.js';
import { DashboardPage } from './dashboard.js';
import { DigestPage } from './digest.js';
import { MembersPage } from './members.js';
import { OverviewPage } from './overview.js';
import { PushPage } from './push.js';
import { TasksPage } from './tasks.js';
import { NAV, ROUTES } from './routes.js';
import { ValueModelsPage } from './value-models.js';
import { UsagePage } from './usage.js';
import { SystemsPage } from './systems.js';
import { OkrWorkspace, OkrMobileNavigation } from './okr.js';
import { SkillsPage } from './skills.js';

function NotConnected() {
  return (
    <section className="panel">
      <div className="panel-body empty-state">
        <div>
          <span className="bd gray">未接通</span>
          <p>接入真实数据后显示</p>
        </div>
      </div>
    </section>
  );
}

function Shell({ children }: { children: React.ReactNode }) {
  const { pathname } = useLocation();
  const { me, signOut } = useAuth();
  const title = ROUTES.find(route => route.path === pathname || ['/okr', '/projects', '/key-tasks'].includes(route.path) && pathname.startsWith(`${route.path}/`))?.title ?? '页面不存在';
  return (
    <>
      <a className="okr-skip" href="#main-content">跳到主要内容</a>
      <aside className="side">
        <div className="brand">
          <span className="brand-mark">AI</span>
          <div><b>BOSS AI</b><small>TEAM AI LEDGER</small></div>
        </div>
        <nav aria-label="主导航">
          {NAV.map(group => (
            <div key={group.title}>
              <div className="nav-grp">{group.title}</div>
              {group.items.map(item => (
                <NavLink key={item.path} to={item.path} className={({ isActive }) => `nav-item${isActive ? ' on' : ''}`}>
                  <Icon name={item.icon} />{item.title}
                </NavLink>
              ))}
            </div>
          ))}
        </nav>
        <UserMenu name={me.member.name} summary={roleSummary(me)} onSignOut={signOut} />
      </aside>
      <div className="main">
        <header className="top">
          <h1>{title}</h1>
          <div className="top-actions">
            <button className="btn icon-btn" type="button" aria-label="通知" disabled title="通知中心尚未接通"><Icon name="bell" /></button>
            <NavLink className="btn primary" to="/digest">我的日报</NavLink>
            <button className="btn show-sm" type="button" onClick={() => void signOut()}>退出</button>
          </div>
        </header>
        {/^\/(okr|projects|key-tasks)(\/|$)/.test(pathname) && <OkrMobileNavigation />}
        <main className="content" id="main-content" tabIndex={-1}>{children}</main>
      </div>
    </>
  );
}

/** 侧栏底部的成员信息：与原型一致只显示头像、姓名与组织角色，点击后展开“退出登录”。 */
function UserMenu({ name, summary, onSignOut }: { name: string; summary: string; onSignOut: () => Promise<void> }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (event: MouseEvent | KeyboardEvent) => {
      if (event instanceof KeyboardEvent ? event.key === 'Escape' : !ref.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', close);
    return () => {
      document.removeEventListener('mousedown', close);
      document.removeEventListener('keydown', close);
    };
  }, [open]);
  return (
    <div className="side-foot" ref={ref}>
      <button className="side-user-button" type="button" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(value => !value)}>
        <span className="avatar" aria-hidden="true">{name.slice(0, 1)}</span>
        <span className="side-user"><b>{name}</b><small>{summary}</small></span>
      </button>
      {open && (
        <div className="user-menu" role="menu">
          <button type="button" role="menuitem" onClick={() => void onSignOut()}>退出登录</button>
        </div>
      )}
    </div>
  );
}

export function AppRoutes() {
  return (
    <Shell>
      <Routes>
        <Route path="/" element={<Navigate to="/overview" replace />} />
        <Route path="/overview" element={<OverviewPage />} />
        <Route path="/dashboard" element={<DashboardPage />} />
        <Route path="/digest" element={<DigestPage />} />
        <Route path="/tasks" element={<TasksPage />} />
        <Route path="/members" element={<MembersPage />} />
        <Route path="/usage" element={<UsagePage />} />
        <Route path="/collectors" element={<CollectorPage />} />
        <Route path="/push" element={<PushPage />} />
        <Route path="/systems" element={<SystemsPage />} />
        <Route path="/model" element={<ValueModelsPage />} />
        <Route path="/okr" element={<OkrWorkspace module="okr" />} />
        <Route path="/okr/objectives/:id" element={<OkrWorkspace module="okr" />} />
        <Route path="/projects" element={<OkrWorkspace module="projects" />} />
        <Route path="/projects/:id" element={<OkrWorkspace module="projects" />} />
        <Route path="/key-tasks" element={<OkrWorkspace module="key-tasks" />} />
        <Route path="/key-tasks/:id" element={<OkrWorkspace module="key-tasks" />} />
        <Route path="/skills" element={<SkillsPage />} />
        {ROUTES.filter(route => !['/overview', '/dashboard', '/digest', '/tasks', '/members', '/usage', '/collectors', '/push', '/systems', '/model', '/skills', '/okr', '/projects', '/key-tasks'].includes(route.path)).map(route => <Route key={route.path} path={route.path} element={<NotConnected />} />)}
        <Route path="*" element={<NotConnected />} />
      </Routes>
    </Shell>
  );
}

type Session = { readonly kind: 'loading' } | { readonly kind: 'anonymous' } | { readonly kind: 'unreachable' } | { readonly kind: 'signed'; readonly me: MeView };

/** 进入时读取 /api/me：401 显示登录页；其他失败显示无法连接；登录后渲染外壳。 */
export function App() {
  const [session, setSession] = useState<Session>({ kind: 'loading' });

  const refresh = useCallback(async () => {
    try {
      setSession({ kind: 'signed', me: await api<MeView>('/api/me') });
    } catch (failure) {
      setSession(failure instanceof ApiError && failure.status === 401 ? { kind: 'anonymous' } : { kind: 'unreachable' });
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const value = useMemo<AuthValue | null>(() => (session.kind === 'signed' ? {
    me: session.me,
    refresh,
    async signOut() {
      try {
        await api('/api/auth/logout', { method: 'POST' });
      } finally {
        setSession({ kind: 'anonymous' });
      }
    },
  } : null), [session, refresh]);

  if (session.kind === 'loading') return <main className="login-page" aria-busy="true" />;
  if (session.kind === 'anonymous') return <LoginPage onSignedIn={me => setSession({ kind: 'signed', me })} />;
  if (session.kind === 'unreachable') {
    return (
      <main className="login-page">
        <section className="login-card">
          <div className="form-error" role="alert">无法连接 API，请确认服务已启动</div>
          <div className="form-actions"><button className="btn" type="button" onClick={() => void refresh()}>重试</button></div>
        </section>
      </main>
    );
  }
  return (
    <AuthContext.Provider value={value}>
      <AppRoutes />
    </AuthContext.Provider>
  );
}
