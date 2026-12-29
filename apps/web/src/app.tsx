import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { Link, Navigate, NavLink, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { changePasswordSchema, type MeView } from '../../../packages/contracts/src/members.js';
import { api, ApiError } from './api.js';
import { AuthContext, defaultHomePath, displayRoles, hasRole, isSystemAdmin, ROLE_LABEL, roleSummary, useAuth, type AuthValue } from './auth.js';
import { Icon } from './icons.js';
import { LoginPage } from './login.js';
import { CollectorPage } from './collector.js';
import { DashboardPage } from './dashboard.js';
import { DigestPage } from './digest.js';
import { MembersPage } from './members.js';
import { PushPage } from './push.js';
import { TasksPage } from './tasks.js';
import { canAccessPath, canAccessRoute, ROUTES, routeTitle, visibleNav, type RouteAccess } from './routes.js';
import { UsagePage } from './usage.js';
import { SystemsPage } from './systems.js';
import { OkrWorkspace, OkrMobileNavigation } from './okr.js';
import { SkillsPage } from './skills.js';
import { CliAuthPage } from './cli-auth.js';
import { WorkbenchesPage } from './workbenches.js';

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

function AccessDenied({ homePath }: { homePath: string }) {
  return (
    <section className="panel">
      <div className="panel-body empty-state">
        <div>
          <span className="bd gray">无权访问</span>
          <p>当前角色无法访问该后台页面，如需开通请联系系统管理员</p>
          <div style={{ marginTop: 12 }}>
            <Link className="btn primary" to={homePath}>返回我的工作台</Link>
          </div>
        </div>
      </div>
    </section>
  );
}

function GuardedRoute({ access, homePath, children }: { access: RouteAccess; homePath: string; children: ReactNode }) {
  const { me } = useAuth();
  return canAccessRoute(me, access) ? <>{children}</> : <AccessDenied homePath={homePath} />;
}

function Shell({ children }: { children: ReactNode }) {
  const { pathname } = useLocation();
  const { me, signOut } = useAuth();
  const [panel, setPanel] = useState<'none' | 'account' | 'password'>('none');
  const nav = useMemo(() => visibleNav(me), [me]);
  const title = routeTitle(me, pathname);
  const roles = displayRoles(me);
  useEffect(() => {
    setPanel('none');
  }, [pathname, me.member.id]);
  return (
    <>
      <a className="okr-skip" href="#main-content">跳到主要内容</a>
      <aside className="side">
        <div className="brand">
          <span className="brand-mark">AI</span>
          <div><b>BOSS AI</b><small>TEAM AI LEDGER</small></div>
        </div>
        <nav aria-label="主导航">
          {nav.map(group => (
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
        <UserMenu
          name={me.member.name}
          summary={roleSummary(me)}
          onOpenAccount={() => setPanel(current => (current === 'account' ? 'none' : 'account'))}
          onChangePassword={() => setPanel('password')}
          onSignOut={signOut}
        />
      </aside>
      <div className="main">
        <header className="top">
          <h1>{title}</h1>
          <div className="top-actions">
            <button
              className={`top-identity hide-sm${panel === 'account' ? ' on' : ''}`}
              type="button"
              aria-label="我的账号与权限"
              aria-expanded={panel === 'account'}
              onClick={() => setPanel(current => (current === 'account' ? 'none' : 'account'))}
            >
              <span className="top-identity-dept">{me.department?.name ?? me.org.name}</span>
              {roles.map(role => (
                <span key={role} className={`bd ${role === 'employee' ? 'gray' : 'blue'}`}>{ROLE_LABEL[role] ?? role}</span>
              ))}
            </button>
            <button className="btn icon-btn hide-sm" type="button" aria-label="通知" disabled title="通知中心尚未接通"><Icon name="bell" /></button>
            <button
              className={`btn icon-btn show-sm${panel === 'account' ? ' primary' : ''}`}
              type="button"
              aria-label="移动端账号与权限"
              aria-expanded={panel === 'account'}
              onClick={() => setPanel(current => (current === 'account' ? 'none' : 'account'))}
            >
              <span className="avatar sm" aria-hidden="true">{me.member.name.slice(0, 1)}</span>
            </button>
            <NavLink className="btn primary" to="/digest">我的日报</NavLink>
            <button className="btn show-sm" type="button" onClick={() => void signOut()}>退出</button>
          </div>
        </header>
        {/^\/(okr|projects|key-tasks)(\/|$)/.test(pathname) && <OkrMobileNavigation />}
        <main className="content" id="main-content" tabIndex={-1}>
          {panel === 'account' && (
            <AccountProfilePanel
              me={me}
              onChangePassword={() => setPanel('password')}
              onClose={() => setPanel('none')}
            />
          )}
          {panel === 'password' && <ChangePasswordPanel onClose={() => setPanel('none')} />}
          {children}
        </main>
      </div>
    </>
  );
}

/** 侧栏底部的成员信息：点击后展开“账号与权限”“修改密码”与“退出登录”。 */
function UserMenu({ name, summary, onOpenAccount, onChangePassword, onSignOut }: {
  name: string;
  summary: string;
  onOpenAccount: () => void;
  onChangePassword: () => void;
  onSignOut: () => Promise<void>;
}) {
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
          <button type="button" role="menuitem" onClick={() => { setOpen(false); onOpenAccount(); }}>账号与权限</button>
          <button type="button" role="menuitem" onClick={() => { setOpen(false); onChangePassword(); }}>修改密码</button>
          <button type="button" role="menuitem" onClick={() => void onSignOut()}>退出登录</button>
        </div>
      )}
    </div>
  );
}

function AccountProfilePanel({ me, onChangePassword, onClose }: { me: MeView; onChangePassword: () => void; onClose: () => void }) {
  const roles = displayRoles(me);
  const admin = isSystemAdmin(me);
  const teamScope = hasRole(me, 'boss') ? '全组织' : hasRole(me, 'department_lead') ? '本部门' : '仅本人';
  const managed = me.managedDepartments ?? [];
  return (
    <section className="panel" aria-label="我的账号与权限">
      <div className="panel-head">
        <h3>我的账号与权限</h3>
        <button className="btn sm" type="button" onClick={onClose}>关闭</button>
      </div>
      <div className="panel-body">
        <div className="account-summary">
          <div className="person">
            <span className="avatar lg" aria-hidden="true">{me.member.name.slice(0, 1)}</span>
            <div>
              <h2>{me.member.name}</h2>
              <p>{me.member.email ?? '未绑定登录账号'}</p>
            </div>
          </div>
          <div className="row-actions">
            <button className="btn" type="button" onClick={onChangePassword}>修改密码</button>
            {admin && <Link className="btn primary" to="/members" onClick={onClose}>进入管理员后台</Link>}
          </div>
        </div>
        <div className="account-grid">
          <div className="account-item">
            <span>所属组织</span>
            <strong>{me.org.name}</strong>
          </div>
          <div className="account-item">
            <span>所属部门</span>
            <strong>{me.department?.name ?? '未分配'}</strong>
          </div>
          {managed.length > 0 && (
            <div className="account-item">
              <span>负责部门</span>
              <strong>{managed.map(department => department.name).join('、')}</strong>
            </div>
          )}
          <div className="account-item">
            <span>当前角色</span>
            <div className="chips">
              {roles.map(role => (
                <span key={role} className={`bd ${role === 'employee' ? 'gray' : 'blue'}`}>{ROLE_LABEL[role] ?? role}</span>
              ))}
            </div>
          </div>
          <div className="account-item">
            <span>团队数据范围</span>
            <strong>{teamScope}</strong>
          </div>
          <div className="account-item">
            <span>后台管理权限</span>
            <strong>{admin ? '可管理用户、密码、部门与系统配置' : '仅使用个人工作台'}</strong>
          </div>
        </div>
      </div>
    </section>
  );
}

const PASSWORD_ERROR: Record<string, string> = {
  INVALID_CURRENT_PASSWORD: '当前密码不正确',
  LOCAL_PASSWORD_NOT_SET: '当前账号尚未开通本地密码登录',
  RATE_LIMITED: '尝试过于频繁，请稍后再试',
  CSRF_INVALID: '登录状态已变化，请刷新页面后重试',
  UNAUTHENTICATED: '登录已过期，请重新登录',
};

function ChangePasswordPanel({ onClose }: { onClose: () => void }) {
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const acting = useRef(false);

  const parsed = changePasswordSchema.safeParse({ currentPassword, newPassword });
  const mismatch = confirmPassword.length > 0 && newPassword !== confirmPassword;
  const ready = parsed.success && newPassword === confirmPassword && !busy;

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (acting.current || !ready) return;
    acting.current = true;
    setBusy(true);
    setError(null);
    setDone(null);
    try {
      await api('/api/auth/password', { method: 'PUT', body: { currentPassword, newPassword } });
      setCurrentPassword('');
      setNewPassword('');
      setConfirmPassword('');
      setDone('密码已更新，其他设备会话已退出');
    } catch (failure) {
      if (failure instanceof ApiError) {
        setError(failure.code === 'VALIDATION' ? '新密码至少 10 位且不能与当前密码相同' : PASSWORD_ERROR[failure.code] ?? '密码修改失败，请稍后重试');
      } else {
        setError('密码修改失败，请稍后重试');
      }
    } finally {
      acting.current = false;
      setBusy(false);
    }
  }

  return (
    <section className="panel" aria-label="修改密码">
      <div className="panel-head">
        <h3>修改本人密码</h3>
        <button className="btn sm" type="button" onClick={onClose}>关闭</button>
      </div>
      <form className="panel-body" onSubmit={submit} noValidate>
        <div className="form-grid">
          <label className="field">当前密码
            <input className="input" type="password" autoComplete="current-password" value={currentPassword} disabled={busy} onChange={event => setCurrentPassword(event.target.value)} />
          </label>
          <label className="field">新密码
            <input className="input" type="password" autoComplete="new-password" placeholder="至少 10 位，不能与当前密码相同" value={newPassword} disabled={busy} onChange={event => setNewPassword(event.target.value)} />
          </label>
          <label className="field">确认新密码
            <input className="input" type="password" autoComplete="new-password" value={confirmPassword} disabled={busy} onChange={event => setConfirmPassword(event.target.value)} />
            {mismatch && <span className="field-error">两次输入的新密码不一致</span>}
          </label>
        </div>
        {error && <div className="form-error" role="alert">{error}</div>}
        {done && <div className="info" role="status">{done}</div>}
        <div className="form-actions">
          <button className="btn" type="button" disabled={busy} onClick={onClose}>取消</button>
          <button className="btn solid" type="submit" disabled={!ready}>保存新密码</button>
        </div>
      </form>
    </section>
  );
}

export function AppRoutes() {
  const { me } = useAuth();
  const homePath = defaultHomePath(me);
  const cliAllowed = isSystemAdmin(me);
  return (
    <Shell>
      <Routes>
        <Route path="/" element={<Navigate to={homePath} replace />} />
        <Route path="/overview" element={<GuardedRoute access="team" homePath={homePath}><Navigate to="/dashboard?tab=overview" replace /></GuardedRoute>} />
        <Route path="/dashboard" element={<DashboardPage />} />
        <Route path="/digest" element={<DigestPage />} />
        <Route path="/tasks" element={<TasksPage />} />
        <Route path="/members" element={<GuardedRoute access="team_or_member_admin" homePath={homePath}><MembersPage /></GuardedRoute>} />
        <Route path="/usage" element={<UsagePage />} />
        <Route path="/collectors" element={<CollectorPage />} />
        <Route path="/workbenches" element={<GuardedRoute access="admin_sources_or_model" homePath={homePath}><WorkbenchesPage /></GuardedRoute>} />
        <Route path="/push" element={<GuardedRoute access="admin_push" homePath={homePath}><PushPage /></GuardedRoute>} />
        <Route path="/systems" element={<GuardedRoute access="admin_sources" homePath={homePath}><SystemsPage /></GuardedRoute>} />
        <Route path="/model" element={<GuardedRoute access="team_or_model_admin" homePath={homePath}><Navigate to="/workbenches?tab=model" replace /></GuardedRoute>} />
        <Route path="/okr" element={<OkrWorkspace module="okr" />} />
        <Route path="/okr/objectives/:id" element={<OkrWorkspace module="okr" />} />
        <Route path="/projects" element={<OkrWorkspace module="projects" />} />
        <Route path="/projects/:id" element={<OkrWorkspace module="projects" />} />
        <Route path="/key-tasks" element={<OkrWorkspace module="key-tasks" />} />
        <Route path="/key-tasks/:id" element={<OkrWorkspace module="key-tasks" />} />
        <Route path="/skills" element={<SkillsPage />} />
        <Route path="/cli-auth" element={cliAllowed ? <CliAuthPage /> : <AccessDenied homePath={homePath} />} />
        {ROUTES.filter(route => !['/overview', '/dashboard', '/digest', '/tasks', '/members', '/usage', '/collectors', '/workbenches', '/push', '/systems', '/model', '/skills', '/okr', '/projects', '/key-tasks'].includes(route.path)).map(route => <Route key={route.path} path={route.path} element={<NotConnected />} />)}
        <Route path="*" element={<NotConnected />} />
      </Routes>
    </Shell>
  );
}

type Session = { readonly kind: 'loading' } | { readonly kind: 'anonymous' } | { readonly kind: 'unreachable' } | { readonly kind: 'signed'; readonly me: MeView };

/** 进入时读取 /api/me：401 显示登录页；其他失败显示无法连接；登录后渲染外壳。 */
export function App() {
  const [session, setSession] = useState<Session>({ kind: 'loading' });
  const location = useLocation();
  const navigate = useNavigate();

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

  const handleSignedIn = useCallback((me: MeView) => {
    if (!canAccessPath(me, location.pathname)) {
      navigate(defaultHomePath(me), { replace: true });
    }
    setSession({ kind: 'signed', me });
  }, [location.pathname, navigate]);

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
  if (session.kind === 'anonymous') return <LoginPage onSignedIn={handleSignedIn} />;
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
