import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import type { DepartmentView, GrantView, MemberView, Page } from '../../../packages/contracts/src/members.js';
import { adminPathSchema, type SiteSettingsView } from '../../../packages/contracts/src/site.js';
import { api, ApiError } from './api.js';
import { can, ROLE_LABEL, useAuth } from './auth.js';
import { adminHref } from './base-path.js';

interface VisibilityRow {
  readonly role: string;
  readonly label: string;
  readonly self: string;
  readonly team: string;
  readonly prompts: string;
  readonly configure: string;
}

const ERROR_TEXT: Record<string, string> = {
  AGENT_OWNER_REQUIRED: 'Agent 员工需要指定负责人',
  EMAIL_REQUIRED_FOR_LOGIN: '开通登录需要填写邮箱',
  AGENT_CANNOT_LOGIN: 'Agent 员工不能开通登录',
  OWNER_IS_SELF: '负责人不能是自己',
  DEPARTMENT_REQUIRED: '部门负责人需要选择部门',
  EMAIL_TAKEN: '该邮箱已被使用',
  NOT_FOUND: '部门或负责人不存在',
  FORBIDDEN: '没有权限执行此操作',
  CANNOT_DISABLE_SELF: '不能停用自己',
  LAST_ADMIN: '组织至少需要保留一位系统管理员',
  USE_SELF_PASSWORD_CHANGE: '修改本人密码请使用左下角“修改密码”',
  SITE_PATH_LOCKED: '后台路径已由服务端环境变量锁定，无法在线修改',
  CSRF_INVALID: '登录状态已变化，请刷新页面后重试',
  UNAUTHENTICATED: '登录已过期，请重新登录',
};

const FIELD_FALLBACK = '格式不正确';

function explain(error: unknown): { message: string | null; fields: Record<string, string> } {
  if (!(error instanceof ApiError)) return { message: '操作失败，请稍后重试', fields: {} };
  if (error.code === 'VALIDATION') {
    return { message: null, fields: Object.fromEntries(error.details.map(issue => [issue.path, ERROR_TEXT[issue.message] ?? FIELD_FALLBACK])) };
  }
  return { message: ERROR_TEXT[error.code] ?? '操作失败，请稍后重试', fields: {} };
}

const VISIBILITY_BADGE: Record<string, [string, string]> = {
  yes: ['可看', 'green'],
  no: ['不可看', 'gray'],
  department: ['本部门', 'green'],
  org: ['全员', 'green'],
  department_audited: ['本部门 · 记审计', 'amber'],
  org_audited: ['需记审计', 'amber'],
};

const badge = ([text, tone]: [string, string]) => <span className={`bd ${tone}`}>{text}</span>;

function useMembers() {
  const [page, setPage] = useState<Page<MemberView>>({ items: [], nextCursor: null });
  const [query, setQuery] = useState('');
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async (q: string, cursor: string | null = null) => {
    const params = new URLSearchParams({ limit: '50' });
    if (cursor) params.set('cursor', cursor);
    if (q) params.set('q', q);
    try {
      const next = await api<Page<MemberView>>(`/api/members?${params}`);
      setPage(previous => (cursor ? { items: [...previous.items, ...next.items], nextCursor: next.nextCursor } : next));
      setError(null);
    } catch (failure) {
      setError(explain(failure).message);
    }
  }, []);

  useEffect(() => {
    void load('');
  }, [load]);

  return { page, query, setQuery, error, reload: () => load(query), search: (q: string) => load(q), more: () => load(query, page.nextCursor) };
}

type Panel = { readonly mode: 'create' } | { readonly mode: 'edit'; readonly member: MemberView } | null;

export function MembersPage() {
  const { me, refresh } = useAuth();
  const manage = can(me, 'boss.members.manage');
  const members = useMembers();
  const [departments, setDepartments] = useState<DepartmentView[]>([]);
  const [visibility, setVisibility] = useState<VisibilityRow[]>([]);
  const [panel, setPanel] = useState<Panel>(null);
  const [knownHumans, setKnownHumans] = useState<Record<string, { id: string; name: string }>>({});

  const loadDepartments = useCallback(async () => setDepartments(await api<DepartmentView[]>('/api/departments')), []);
  useEffect(() => {
    void loadDepartments().catch(() => {});
    void api<VisibilityRow[]>('/api/roles').then(setVisibility, () => {});
  }, [loadDepartments]);

  useEffect(() => {
    setKnownHumans(previous => {
      const next = { ...previous };
      let changed = false;
      for (const member of members.page.items) {
        if (member.kind !== 'human') continue;
        if (member.status === 'active') {
          if (next[member.id]?.name !== member.name) {
            next[member.id] = { id: member.id, name: member.name };
            changed = true;
          }
        } else if (member.id in next) {
          delete next[member.id];
          changed = true;
        }
      }
      return changed ? next : previous;
    });
  }, [members.page.items]);

  const showAccount = members.page.items.some(member => member.account !== null);
  const humans = Object.values(knownHumans);

  return (
    <>
      <section className="panel">
        <div className="panel-head">
          <h3>成员<span className="count">{members.page.items.length}</span></h3>
          <div className="row-actions">
            <form role="search" onSubmit={event => { event.preventDefault(); void members.search(members.query); }}>
              <input className="input search" type="search" aria-label="搜索成员" placeholder="姓名或邮箱" value={members.query} onChange={event => members.setQuery(event.target.value)} />
            </form>
            <button className="btn solid" type="button" disabled={!manage} title={manage ? undefined : '需要系统管理员权限'} onClick={() => setPanel({ mode: 'create' })}>添加成员</button>
          </div>
        </div>
        {panel && (
          <MemberForm
            key={panel.mode === 'edit' ? panel.member.id : 'create'}
            panel={panel}
            currentMemberId={me.member.id}
            departments={departments}
            owners={humans}
            onClose={() => setPanel(null)}
            onChanged={async () => {
              await members.reload();
              if (panel.mode === 'edit' && panel.member.id === me.member.id) await refresh();
            }}
            onSaved={async member => {
              await Promise.all([
                members.reload(),
                loadDepartments(),
                ...(member.id === me.member.id ? [refresh()] : []),
              ]);
              setPanel(panel.mode === 'edit' ? { mode: 'edit', member } : null);
            }}
          />
        )}
        {members.error && <div className="panel-body form-error" role="alert">{members.error}</div>}
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>成员</th><th>部门</th><th>角色</th>
                {showAccount && <th>登录</th>}
                <th>状态</th>
                {manage && <th className="r">操作</th>}
              </tr>
            </thead>
            <tbody>
              {members.page.items.map(member => (
                <tr key={member.id} className={panel?.mode === 'edit' && panel.member.id === member.id ? 'selected' : undefined}>
                  <td>
                    <div className="who">
                      <span className={`avatar ${member.kind === 'agent' ? 'agent' : ''}`}>{member.name.slice(0, 1)}</span>
                      <div>
                        <div className="cell-title">{member.name}</div>
                        <div className="cell-sub">{member.kind === 'agent' ? `Agent 员工${member.owner ? ` · 负责人 ${member.owner.name}` : ''}` : member.email ?? '—'}</div>
                      </div>
                    </div>
                  </td>
                  <td>{member.department?.name ?? '—'}</td>
                  <td><div className="chips">{member.roles.length ? member.roles.map(role => <span key={role} className="bd blue">{ROLE_LABEL[role]}</span>) : <span className="bd gray">员工</span>}</div></td>
                  {showAccount && <td>{member.kind === 'agent' ? '—' : member.account === 'none' || member.account === null ? badge(['未开通', 'gray']) : member.account.status === 'active' ? badge(['已开通', 'green']) : badge(['已停用', 'gray'])}</td>}
                  <td>{member.status === 'active' ? badge(['在职', 'green']) : badge(['停用', 'gray'])}</td>
                  {manage && <td className="r"><button className="btn sm" type="button" onClick={() => setPanel({ mode: 'edit', member })}>编辑</button></td>}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {members.page.nextCursor && (
          <div className="panel-body"><button className="btn" type="button" onClick={() => void members.more()}>加载更多</button></div>
        )}
      </section>

      <Departments departments={departments} manage={manage} onCreated={loadDepartments} />

      {manage && <SitePathPanel />}

      <section className="panel">
        <div className="panel-head"><h3>可见范围</h3></div>
        <div className="table-wrap">
          <table>
            <thead><tr><th>角色</th><th>本人明细</th><th>他人汇总</th><th>他人指令摘要</th><th>配置接入</th></tr></thead>
            <tbody>
              {visibility.map(row => (
                <tr key={row.role}>
                  <td className="cell-title">{row.label}</td>
                  <td>{badge(VISIBILITY_BADGE[row.self]!)}</td>
                  <td>{badge(VISIBILITY_BADGE[row.team]!)}</td>
                  <td>{badge(VISIBILITY_BADGE[row.prompts]!)}</td>
                  <td>{row.configure === 'yes' ? badge(['可配置', 'green']) : badge(['—', 'gray'])}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </>
  );
}

function MemberForm({ panel, currentMemberId, departments, owners, onClose, onChanged, onSaved }: {
  panel: Exclude<Panel, null>;
  currentMemberId: string;
  departments: readonly DepartmentView[];
  owners: readonly { id: string; name: string }[];
  onClose: () => void;
  onChanged: () => Promise<void>;
  onSaved: (member: MemberView) => Promise<void>;
}) {
  const editing = panel.mode === 'edit' ? panel.member : null;
  const ownerOptions = editing?.owner && !owners.some(owner => owner.id === editing.owner!.id)
    ? [...owners, editing.owner]
    : owners;
  const [kind, setKind] = useState<'human' | 'agent'>(editing?.kind ?? 'human');
  const [name, setName] = useState(editing?.name ?? '');
  const [email, setEmail] = useState(editing?.email ?? '');
  const [departmentId, setDepartmentId] = useState(editing?.department?.id ?? '');
  const [ownerId, setOwnerId] = useState(editing?.owner?.id ?? '');
  const [status, setStatus] = useState(editing?.status ?? 'active');
  const [password, setPassword] = useState('');
  const [problem, setProblem] = useState<{ message: string | null; fields: Record<string, string> }>({ message: null, fields: {} });
  const [busy, setBusy] = useState(false);

  async function save(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setProblem({ message: null, fields: {} });
    try {
      const saved = editing
        ? await api<MemberView>(`/api/members/${editing.id}`, {
          method: 'PATCH',
          body: { name, departmentId: departmentId || null, status, ...(kind === 'agent' ? { ownerMemberId: ownerId || null } : {}) },
        })
        : await api<MemberView>('/api/members', {
          method: 'POST',
          body: {
            kind, name,
            ...(email ? { email } : {}),
            ...(departmentId ? { departmentId } : {}),
            ...(kind === 'agent' && ownerId ? { ownerMemberId: ownerId } : {}),
            ...(kind === 'human' && password ? { password } : {}),
          },
        });
      await onSaved(saved);
    } catch (failure) {
      setProblem(explain(failure));
    } finally {
      setBusy(false);
    }
  }

  const fieldError = (path: string) => problem.fields[path] && <span className="field-error">{problem.fields[path]}</span>;

  return (
    <div className="panel-body" style={{ borderBottom: '1px solid var(--line)' }}>
      <form onSubmit={save} noValidate>
        <div className="form-grid">
          {!editing && (
            <label className="field">类型
              <select className="input" aria-label="类型" value={kind} onChange={event => setKind(event.target.value as 'human' | 'agent')}>
                <option value="human">人类成员</option>
                <option value="agent">Agent 员工</option>
              </select>
            </label>
          )}
          <label className="field">姓名
            <input className="input" value={name} onChange={event => setName(event.target.value)} />
            {fieldError('name')}
          </label>
          {!editing && (
            <label className="field">邮箱
              <input className="input" type="text" placeholder="账号或邮箱（如 admin）" value={email} onChange={event => setEmail(event.target.value)} />
              {fieldError('email')}
            </label>
          )}
          <label className="field">部门
            <select className="input" aria-label="部门" value={departmentId} onChange={event => setDepartmentId(event.target.value)}>
              <option value="">未分配</option>
              {departments.map(department => <option key={department.id} value={department.id}>{department.name}</option>)}
            </select>
          </label>
          {kind === 'agent' && (
            <label className="field">负责人
              <select className="input" aria-label="负责人" value={ownerId} onChange={event => setOwnerId(event.target.value)}>
                <option value="">请选择</option>
                {ownerOptions.filter(owner => owner.id !== editing?.id).map(owner => <option key={owner.id} value={owner.id}>{owner.name}</option>)}
              </select>
              {fieldError('ownerMemberId')}
            </label>
          )}
          {editing && (
            <label className="field">状态
              <select className="input" aria-label="状态" value={status} onChange={event => setStatus(event.target.value as 'active' | 'disabled')}>
                <option value="active">在职</option>
                <option value="disabled">停用</option>
              </select>
            </label>
          )}
          {!editing && kind === 'human' && (
            <label className="field">初始密码
              <input className="input" type="password" autoComplete="new-password" placeholder="留空则暂不开通登录" value={password} onChange={event => setPassword(event.target.value)} />
              {fieldError('password')}
            </label>
          )}
        </div>
        {problem.message && <div className="form-error" role="alert">{problem.message}</div>}
        <div className="form-actions">
          <button className="btn" type="button" onClick={onClose}>{editing ? '关闭' : '取消'}</button>
          <button className="btn solid" type="submit" disabled={busy}>保存</button>
        </div>
      </form>
      {editing && <Grants member={editing} departments={departments} onChanged={onChanged} />}
      {editing && editing.kind === 'human' && editing.email && (editing.id === currentMemberId
        ? <div className="muted" style={{ marginTop: 12 }}>修改本人密码请点击左下角账号菜单中的“修改密码”。</div>
        : <PasswordReset memberId={editing.id} onChanged={onChanged} />)}
    </div>
  );
}

function Grants({ member, departments, onChanged }: { member: MemberView; departments: readonly DepartmentView[]; onChanged: () => Promise<void> }) {
  const [grants, setGrants] = useState<GrantView[]>([]);
  const [role, setRole] = useState('');
  const [departmentId, setDepartmentId] = useState('');
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const acting = useRef(false);

  const load = useCallback(async () => setGrants(await api<GrantView[]>(`/api/members/${member.id}/grants`)), [member.id]);
  useEffect(() => {
    void load().catch(failure => setMessage(explain(failure).message));
  }, [load]);

  async function run(work: () => Promise<unknown>) {
    if (acting.current) return;
    acting.current = true;
    setBusy(true);
    setMessage(null);
    try {
      await work();
      await Promise.all([load(), onChanged()]);
    } catch (failure) {
      const problem = explain(failure);
      setMessage(problem.message ?? Object.values(problem.fields)[0] ?? null);
    } finally {
      acting.current = false;
      setBusy(false);
    }
  }

  const ready = role !== '' && (role !== 'department_lead' || departmentId !== '');

  return (
    <>
      <div className="sub-title">角色授权</div>
      <div className="grant-list">
        {grants.length === 0 && <div className="muted">暂无授权，按员工权限访问</div>}
        {grants.map(grant => (
          <div className="grant-row" key={grant.id}>
            <span>{ROLE_LABEL[grant.role]} · {grant.department?.name ?? '全组织'}</span>
            <button className="btn sm" type="button" disabled={busy} onClick={() => void run(() => api(`/api/grants/${grant.id}`, { method: 'DELETE' }))}>撤销</button>
          </div>
        ))}
      </div>
      <form className="form-grid" onSubmit={event => {
        event.preventDefault();
        void run(async () => {
          await api(`/api/members/${member.id}/grants`, { method: 'POST', body: { role, ...(role === 'department_lead' ? { departmentId } : {}) } });
          setRole('');
          setDepartmentId('');
        });
      }}>
        <label className="field">角色
          <select className="input" aria-label="角色" value={role} disabled={busy} onChange={event => setRole(event.target.value)}>
            <option value="">请选择</option>
            <option value="department_lead">部门负责人</option>
            <option value="boss">老板</option>
            <option value="system_admin">系统管理员</option>
          </select>
        </label>
        {role === 'department_lead' && (
          <label className="field">负责部门
            <select className="input" aria-label="负责部门" value={departmentId} disabled={busy} onChange={event => setDepartmentId(event.target.value)}>
              <option value="">请选择</option>
              {departments.map(department => <option key={department.id} value={department.id}>{department.name}</option>)}
            </select>
          </label>
        )}
        <div className="field" style={{ alignSelf: 'end' }}>
          <button className="btn" type="submit" disabled={!ready || busy}>授予</button>
        </div>
      </form>
      {message && <div className="form-error" role="alert">{message}</div>}
    </>
  );
}

function PasswordReset({ memberId, onChanged }: { memberId: string; onChanged: () => Promise<void> }) {
  const [password, setPassword] = useState('');
  const [result, setResult] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const acting = useRef(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (acting.current) return;
    acting.current = true;
    setBusy(true);
    try {
      await api(`/api/members/${memberId}/password`, { method: 'PUT', body: { password } });
      setPassword('');
      setResult('密码已重置，该成员需要重新登录');
      await onChanged();
    } catch (failure) {
      const problem = explain(failure);
      setResult(problem.fields.password ? '密码至少 10 位' : problem.message);
    } finally {
      acting.current = false;
      setBusy(false);
    }
  }

  return (
    <form className="form-grid" onSubmit={submit}>
      <div className="sub-title" style={{ gridColumn: '1 / -1', marginBottom: 0 }}>重置密码</div>
      <label className="field">新密码
        <input className="input" type="password" autoComplete="new-password" value={password} disabled={busy} onChange={event => setPassword(event.target.value)} />
      </label>
      <div className="field" style={{ alignSelf: 'end' }}>
        <button className="btn" type="submit" disabled={busy || password.length === 0}>重置密码</button>
      </div>
      {result && <div className="muted" role="status" style={{ gridColumn: '1 / -1' }}>{result}</div>}
    </form>
  );
}

function Departments({ departments, manage, onCreated }: { departments: readonly DepartmentView[]; manage: boolean; onCreated: () => Promise<void> }) {
  const [name, setName] = useState('');
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const acting = useRef(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (acting.current) return;
    acting.current = true;
    setBusy(true);
    try {
      await api('/api/departments', { method: 'POST', body: { name } });
      setName('');
      setMessage(null);
      await onCreated();
    } catch (failure) {
      setMessage(explain(failure).message ?? '部门名称不正确');
    } finally {
      acting.current = false;
      setBusy(false);
    }
  }

  return (
    <section className="panel">
      <div className="panel-head">
        <h3>部门<span className="count">{departments.length}</span></h3>
        {manage && (
          <form className="row-actions" onSubmit={submit}>
            <input className="input search" aria-label="新部门名称" placeholder="新部门名称" value={name} disabled={busy} onChange={event => setName(event.target.value)} />
            <button className="btn" type="submit" disabled={busy || !name.trim()}>添加部门</button>
          </form>
        )}
      </div>
      <div className="panel-body">
        <div className="chips">
          {departments.length === 0 && <span className="muted">暂无部门</span>}
          {departments.map(department => <span key={department.id} className="chip">{department.name}<small>{department.memberCount}</small></span>)}
        </div>
        {message && <div className="form-error" role="alert">{message}</div>}
      </div>
    </section>
  );
}

function SitePathPanel() {
  const [settings, setSettings] = useState<SiteSettingsView | null>(null);
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [savedPath, setSavedPath] = useState<string | null>(null);
  const acting = useRef(false);

  useEffect(() => {
    let active = true;
    void api<SiteSettingsView>('/api/site').then(result => {
      if (!active) return;
      setSettings(result);
      setValue(result.adminPath);
    }).catch(() => {});
    return () => { active = false; };
  }, []);

  if (!settings) return null;
  const parsed = adminPathSchema.safeParse(value);
  const unchanged = parsed.success && parsed.data === settings.adminPath;

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (acting.current || !parsed.success || settings?.locked) return;
    acting.current = true;
    setBusy(true);
    setError(null);
    setSavedPath(null);
    try {
      const updated = await api<SiteSettingsView>('/api/site/admin-path', { method: 'PUT', body: { adminPath: parsed.data } });
      setSettings(updated);
      setValue(updated.adminPath);
      setSavedPath(updated.adminPath);
    } catch (failure) {
      setError(explain(failure).message ?? '路径格式不正确，仅支持小写字母、数字、-、_，且不可使用系统保留前缀');
    } finally {
      acting.current = false;
      setBusy(false);
    }
  }

  return (
    <section className="panel">
      <div className="panel-head">
        <h3>管理后台路径</h3>
        {settings.locked ? <span className="bd amber">环境变量锁定</span> : <span className="bd green">可配置</span>}
      </div>
      <form className="panel-body" onSubmit={submit} noValidate>
        <div className="form-grid">
          <label className="field">管理后台路径
            <input className="input num" aria-label="管理后台路径" value={value} disabled={busy || settings.locked} placeholder="/ 或 /ops-console" onChange={event => setValue(event.target.value)} />
            <span>默认 /；设为非根路径后，访问 / 将返回 404 隐藏登录入口，OIDC 与飞书卡片链接自动同步更新</span>
          </label>
          <div className="field" style={{ alignSelf: 'end' }}>
            <button className="btn solid" type="submit" disabled={busy || settings.locked || !parsed.success || unchanged}>更新路径</button>
          </div>
        </div>
        {!parsed.success && value.trim() !== '' && <div className="field-error">路径必须以 / 开头，仅含小写字母、数字、-、_，最多 3 级且不能使用 api/v1/hooks/assets 等保留前缀</div>}
        {error && <div className="form-error" role="alert">{error}</div>}
        {savedPath && (
          <div className="info" role="status">
            后台路径已更新为 {savedPath}，请使用新地址访问：
            {' '}<a className="link" href={adminHref(savedPath, '/members')}>{window.location.origin}{adminHref(savedPath, '/members')}</a>
          </div>
        )}
      </form>
    </section>
  );
}
