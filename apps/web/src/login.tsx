import { useEffect,useState, type FormEvent } from 'react';
import type { MeView } from '../../../packages/contracts/src/members.js';
import { api, ApiError } from './api.js';

const MESSAGE: Record<string, string> = {
  INVALID_CREDENTIALS: '账号或密码不正确，或账号已锁定',
  VALIDATION: '请填写账号和密码',
};

export function LoginPage({ onSignedIn }: { onSignedIn: (me: MeView) => void }) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [sso,setSso]=useState(false);
  useEffect(()=>{void api<{liekan:boolean}>('/api/auth/login-options').then(v=>setSso(v.liekan)).catch(()=>setSso(false));},[]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      onSignedIn(await api<MeView>('/api/auth/login', { method: 'POST', body: { email, password } }));
    } catch (failure) {
      setError(failure instanceof ApiError ? MESSAGE[failure.code] ?? '无法连接 API，请稍后重试' : '无法连接 API，请稍后重试');
      setBusy(false);
    }
  }

  return (
    <main className="login-page">
      <section className="login-card">
        <div className="brand">
          <span className="brand-mark">AI</span>
          <div><b>BOSS AI</b><small>TEAM AI LEDGER</small></div>
        </div>
        <h1>登录 BOSS AI</h1>
        <form onSubmit={submit} noValidate>
          <label className="field">
            账号
            <input className="input" type="text" autoComplete="username" placeholder="邮箱或账号" value={email} onChange={event => setEmail(event.target.value)} required />
          </label>
          <label className="field">
            密码
            <input className="input" type="password" autoComplete="current-password" value={password} onChange={event => setPassword(event.target.value)} required />
          </label>
          {error && <div className="form-error" role="alert">{error}</div>}
          <button className="btn solid" type="submit" disabled={busy}>登录</button>
        </form>
        {new URLSearchParams(window.location.search).get('login_error')==='oidc'&&<div className="form-error" role="alert">猎看登录失败，请重试或使用本地账号</div>}
        {sso&&<a className="btn" href="/api/auth/oidc/start">使用猎看账号登录</a>}
      </section>
    </main>
  );
}
