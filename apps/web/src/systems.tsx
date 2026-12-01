import { useEffect, useRef, useState } from 'react';
import type { Page, MemberView } from '../../../packages/contracts/src/members.js';
import { createApiKeySchema, type ApiKeyView, type ApiKeysPage, type SourcesPage, type SourceView } from '../../../packages/contracts/src/sources.js';
import { api, ApiError } from './api.js';
import { shanghaiTime } from './format.js';
import './systems.css';
import { GitSourcePanel } from './git-source.js';
import { LiekanIntegration } from './liekan.js';

const capabilities = [
  ['G', '#16181d', 'Gitee / GitHub', '提交、PR、合并作为任务产出证据，按提交邮箱匹配成员。', 'Webhook'],
  ['飞', '#3370ff', '飞书', '文档产出证据、组织架构同步。日报渠道在“推送与总结”配置。', '开放平台'],
  ['O', '#7c5cfc', 'OpenAI / Anthropic 组织用量', '团队 API Key 的官方用量接口，按日对账成本。', 'Admin API'],
] as const;
const failureMessage = (error: unknown, fallback: string) => error instanceof ApiError && error.status === 401 ? '会话已过期，请重新登录'
  : error instanceof ApiError && error.status === 403 ? '只有系统管理员可以管理系统接入'
    : error instanceof ApiError && error.status === 404 ? '接入源或授权成员已不可用，请刷新页面'
      : error instanceof ApiError && error.status === 422 ? '请检查接口权限、授权成员和有效期' : fallback;

export function SystemsPage() {
  const [sources, setSources] = useState<SourceView[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [denied, setDenied] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState('');
  const [gitSource, setGitSource] = useState<SourceView | null | undefined>(undefined);
  const [selected, setSelected] = useState<SourceView | null>(null);
  const [keys, setKeys] = useState<ApiKeyView[]>([]);
  const [keyCursor, setKeyCursor] = useState<string | null>(null);
  const [members, setMembers] = useState<MemberView[]>([]);
  const [ready, setReady] = useState(false);
  const [allowed, setAllowed] = useState<string[]>([]);
  const [scopes, setScopes] = useState('events:write');
  const [expiresAt, setExpiresAt] = useState('');
  const [secret, setSecret] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const acting = useRef(false);

  const loadSources = async (cursor?: string) => {
    const result = await api<SourcesPage>(`/api/sources${cursor ? `?cursor=${cursor}` : ''}`);
    setSources(previous => cursor ? [...new Map([...previous, ...result.items].map(item => [item.id, item])).values()] : [...result.items]);
    setNextCursor(result.nextCursor);
    setLoaded(true);
  };

  const act = async (work: () => Promise<void>, fallback: string) => {
    if (acting.current) return;
    acting.current = true;
    setBusy(true);
    setError(null);
    try { await work(); }
    catch (error) { setError(failureMessage(error, fallback)); }
    finally { acting.current = false; setBusy(false); }
  };

  useEffect(() => {
    void loadSources().catch(error => {
      setDenied(error instanceof ApiError && error.status === 403);
      setError(failureMessage(error, '系统接入加载失败，请重试'));
    });
  }, []);

  const configure = async (source: SourceView) => {
    setSelected(source);
    setReady(false);
    setKeys([]);
    setKeyCursor(null);
    setMembers([]);
    setAllowed([]);
    setConfirming(null);
    setScopes('events:write');
    setExpiresAt('');
    const [result, first] = await Promise.all([
      api<ApiKeysPage>(`/api/sources/${source.id}/keys`), api<Page<MemberView>>('/api/members'),
    ]);
    const all = [...first.items];
    let cursor = first.nextCursor;
    while (cursor) {
      const more = await api<Page<MemberView>>(`/api/members?cursor=${cursor}`);
      all.push(...more.items);
      cursor = more.nextCursor;
    }
    setMembers(all.filter(member => member.status === 'active' && member.email));
    setKeys([...result.items]);
    setKeyCursor(result.nextCursor);
    setReady(true);
  };

  const input = createApiKeySchema.safeParse({ scopes: scopes.split(',').map(value => value.trim()).filter(Boolean), allowedMemberIds: allowed,
    ...(expiresAt ? { expiresAt: Number.isFinite(Date.parse(expiresAt)) ? new Date(expiresAt).toISOString() : expiresAt } : {}),
  });
  const futureExpiry = !expiresAt || new Date(expiresAt).getTime() > Date.now();
  const sample = `curl -X POST ${window.location.origin}/v1/events \\\n  -H "Authorization: Bearer $BOSS_API_KEY" \\\n  -H "Content-Type: application/json" \\\n  -H "Idempotency-Key: report-001" \\\n  -d '{
    "member": "member@example.com",
    "occurred_at": "${new Date().toISOString()}",
    "action": "report.created",
    "title": "完成项目报告",
    "project": "项目名称",
    "artifact_url": "https://example.com/report/1"
  }'`;

  if (denied) return <div className="info" role="alert">{error}</div>;
  return (
    <div className="systems-page">
      {error && <div className="info form-error" role="alert">{error}<button className="btn sm" disabled={busy || !!secret} onClick={() => void act(async () => { await loadSources(); if (selected) await configure(selected); }, '系统接入加载失败，请重试')}>重试</button></div>}
      <section className="panel">
        <div className="panel-head"><h3>已登记系统<span className="count">{sources.length}{nextCursor ? '+' : ''}</span></h3>
          <button className="btn solid" type="button" disabled={!loaded || busy || !!secret} onClick={() => setCreating(true)}>新建接入</button></div>
        {creating && <form className="panel-body" onSubmit={event => { event.preventDefault(); void act(async () => {
          const created = await api<SourceView>('/api/sources', { method: 'POST', body: { name: name.trim(), kind: 'system' } });
          setSources(previous => [created, ...previous]); setName(''); setCreating(false);
        }, '接入创建失败，请重试'); }}>
          <label className="field">系统名称<input className="input" value={name} maxLength={120} onChange={event => setName(event.target.value)} autoFocus /></label>
          <div className="form-actions"><button className="btn" type="button" disabled={busy} onClick={() => setCreating(false)}>取消</button><button className="btn solid" disabled={busy || !name.trim()}>保存接入</button></div>
        </form>}
        <div className="cards">
          {loaded&&<LiekanIntegration/>}
          {sources.map(source => <article className="card" key={source.id}>
            <div className="card-top"><span className="app-icon system-icon">{source.name.slice(0, 1)}</span><h4>{source.name}</h4><span className={`bd ${source.status === 'disabled' || (source.kind === 'git' && !source.git?.configured) ? 'gray' : source.lastSeenAt ? 'green' : 'amber'}`}>{source.status === 'disabled' ? '已停用' : source.kind === 'git' && !source.git?.configured ? '未启用' : source.lastSeenAt ? '已接入' : '待上报'}</span></div>
            <p>{source.events} {source.kind === 'git' ? '次 Git 推送' : '次活动事件'} · {source.lastSeenAt ? `最近上报 ${shanghaiTime(source.lastSeenAt)}` : '尚未收到活动事件'}</p>
            <div className="card-foot"><span>{source.kind === 'git' ? 'Git · Webhook' : 'REST · API Key'}</span><button className="link" type="button" aria-label={`配置 ${source.name}`} disabled={busy || !!secret} onClick={() => { if (source.kind === 'git') { setSelected(null); setGitSource(source); } else { setGitSource(undefined); void act(() => configure(source), '密钥配置加载失败，请重试'); } }}>配置 ↗</button></div>
          </article>)}
          {capabilities.map(([icon, color, title, description, method]) => <article className="card" key={title}>
            <div className="card-top"><span className="app-icon" style={{ background: color }}>{icon}</span><h4>{title}</h4><span className="bd gray">未启用</span></div>
            <p>{description}</p><div className="card-foot"><span>{method}</span><button className="link" type="button" disabled={title !== 'Gitee / GitHub' || !loaded || busy || !!secret} title={title === 'Gitee / GitHub' ? '登记 Git 仓库' : '该接入能力尚未启用'} onClick={() => { setSelected(null); setGitSource(null); }}>配置</button></div>
          </article>)}
          <article className="card"><div className="card-top"><span className="app-icon system-icon">+</span><h4>自定义系统</h4><span className="bd green">可用</span></div><p>使用 API Key 调用 /v1/events 上报活动，按事件类型与成员授权。</p><div className="card-foot"><span>REST · API Key</span><button className="link" disabled={!loaded || busy || !!secret} onClick={() => setCreating(true)}>新建接入 ↗</button></div></article>
        </div>
        {nextCursor && <div className="panel-body"><button className="btn" disabled={busy || !!secret} onClick={() => void act(() => loadSources(nextCursor), '系统列表加载失败，请重试')}>加载更多系统</button></div>}
      </section>

      {gitSource !== undefined && <GitSourcePanel key={gitSource?.id ?? 'new-git'} source={gitSource} onClose={() => setGitSource(undefined)} onCreated={async source => { setGitSource(source); await loadSources(); }} />}
      {selected && <section className="panel" aria-label={`${selected.name} 密钥管理`}>
        <div className="panel-head"><h3>{selected.name} · API Key</h3><button className="btn sm" disabled={busy || !!secret} onClick={() => setSelected(null)}>关闭配置</button></div>
        <div className="panel-body">
          {secret && <div className="info"><label className="field">密钥仅显示一次，请立即保存<input className="input system-secret" readOnly value={secret} onFocus={event => event.target.select()} /></label><div className="form-actions"><button className="btn" onClick={() => setSecret(null)}>已保存密钥</button></div></div>}
          <form onSubmit={event => { event.preventDefault(); if (!input.success || !futureExpiry) return; void act(async () => {
            const issued = await api<ApiKeyView & { token: string }>(`/api/sources/${selected.id}/keys`, { method: 'POST', body: input.data });
            setSecret(issued.token);
            const metadata: ApiKeyView = { id: issued.id, prefix: issued.prefix, scopes: issued.scopes, allowedMemberIds: issued.allowedMemberIds, expiresAt: issued.expiresAt, revokedAt: issued.revokedAt, createdAt: issued.createdAt };
            setKeys(previous => [metadata, ...previous]);
          }, '密钥生成失败，请重试'); }}>
            <div className="form-grid"><label className="field">接口权限<input className="input" value={scopes} disabled={busy || !!secret} onChange={event => setScopes(event.target.value)} /><span>事件使用 events:write；用量使用 usage:write；Skill 使用 skills:register、skills:run；主动汇报使用 tasks:report，多个权限用逗号分隔</span></label>
              <label className="field">有效期<input type="datetime-local" className="input" value={expiresAt} disabled={busy || !!secret} onChange={event => setExpiresAt(event.target.value)} /><span>留空表示长期有效</span></label></div>
            <fieldset className="system-members" disabled={busy || !ready || !!secret}><legend>授权成员</legend>
              {members.map(member => <label key={member.id}><input type="checkbox" checked={allowed.includes(member.id)} onChange={event => setAllowed(previous => event.target.checked ? [...previous, member.id] : previous.filter(id => id !== member.id))} />{member.name} · {member.email}</label>)}
              {ready && !members.length && <span className="muted">请先在“成员与权限”添加有邮箱的在职成员</span>}
            </fieldset>
            <div className="form-actions"><button className="btn solid" disabled={busy || !ready || !!secret || !input.success || !futureExpiry}>生成密钥</button></div>
          </form>
        </div>
        <div className="table-wrap"><table><thead><tr><th>密钥前缀</th><th>接口权限</th><th>授权成员</th><th>有效期</th><th>状态</th><th>操作</th></tr></thead><tbody>
          {keys.map(key => <tr key={key.id}><td className="num">{key.prefix}</td><td>{key.scopes.join(', ')}</td><td>{key.allowedMemberIds.map(id => members.find(member => member.id === id)?.name ?? '已停用成员').join('、')}</td><td>{key.expiresAt ? shanghaiTime(key.expiresAt) : '长期有效'}</td><td>{key.revokedAt ? '已吊销' : key.expiresAt && Date.parse(key.expiresAt) <= Date.now() ? '已过期' : '有效'}</td><td>
            {confirming === key.id ? <div className="row-actions"><button className="btn sm" disabled={busy} onClick={() => setConfirming(null)}>取消</button><button className="btn sm" disabled={busy} onClick={() => void act(async () => {
              await api(`/api/keys/${key.id}`, { method: 'DELETE' });
              setKeys(previous => previous.map(item => item.id === key.id ? { ...item, revokedAt: new Date().toISOString() } : item)); setConfirming(null);
            }, '密钥吊销失败，请重试')}>确认吊销</button></div>
              : <button className="btn sm" aria-label={`吊销 ${key.prefix}`} disabled={busy || !!secret || !!key.revokedAt} onClick={() => setConfirming(key.id)}>吊销</button>}
          </td></tr>)}
          {ready && !keys.length && <tr><td colSpan={6} className="muted">尚未创建密钥</td></tr>}
        </tbody></table></div>
        {keyCursor && <div className="panel-body"><button className="btn" disabled={busy || !ready || !!secret} onClick={() => void act(async () => {
          const result = await api<ApiKeysPage>(`/api/sources/${selected.id}/keys?cursor=${keyCursor}`);
          setKeys(previous => [...new Map([...previous, ...result.items].map(item => [item.id, item])).values()]); setKeyCursor(result.nextCursor);
        }, '密钥列表加载失败，请重试')}>加载更多密钥</button></div>}
      </section>}

      <div className="grid2"><section className="panel"><div className="panel-head"><h3>上报活动事件</h3><span className="muted">POST /v1/events</span></div><div className="panel-body"><p className="muted">将成员邮箱换为密钥授权成员。同一事件重试沿用 Idempotency-Key，每个密钥每分钟最多 120 次。</p><pre className="code">{sample}</pre></div></section>
        <section className="panel"><div className="panel-head"><h3>上报 Token 用量</h3><span className="muted">POST /v1/usage</span></div><div className="panel-body"><p className="muted">密钥需 usage:write 和成员授权，每批最多 500 条。externalId 为接入源内唯一调用号，重试沿用原数据；来源由密钥确定。与本机采集重合的调用请仅选择一个来源上报。</p><pre className="code">{`curl -X POST ${window.location.origin}/v1/usage \\\n  -H "Authorization: Bearer $BOSS_API_KEY" \\\n  -H "Content-Type: application/json" \\\n  -d '{"usage":[{
    "member":"staff@example.com",
    "externalId":"request-001",
    "project":"Acme",
    "model":"model-a",
    "occurredAt":"2026-11-13T01:15:00Z",
    "input":12000,"output":800,
    "cacheRead":410000,"cacheWrite":0
  }]}'`}</pre></div></section></div>
    </div>
  );
}
