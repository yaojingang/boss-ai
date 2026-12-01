import { useCallback, useEffect, useRef, useState } from 'react';
import type { ArtifactView } from '../../../packages/contracts/src/evidence.js';
import type { MemberView, Page } from '../../../packages/contracts/src/members.js';
import { createSourceSchema, type SourceView } from '../../../packages/contracts/src/sources.js';
import { api, ApiError } from './api.js';
import { shanghaiTime } from './format.js';

export function GitSourcePanel({ source, onCreated, onClose }: { source: SourceView | null; onCreated: (source: SourceView) => Promise<void>; onClose: () => void }) {
  const [name, setName] = useState('');
  const [provider, setProvider] = useState<'github' | 'gitee'>('github');
  const [repository, setRepository] = useState('');
  const [project, setProject] = useState('');
  const [records, setRecords] = useState<ArtifactView[]>([]);
  const [members, setMembers] = useState<MemberView[]>([]);
  const [pending, setPending] = useState(true);
  const [cursor, setCursor] = useState<string | null>(null);
  const [choice, setChoice] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [ready, setReady] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const acting = useRef(false);
  const generation = useRef(0);
  const load = useCallback(async (next?: string) => {
    if (!source) return;
    const current = ++generation.current;
    const params = new URLSearchParams({ pending: String(pending), ...(next ? { cursor: next } : {}) });
    const result = await api<Page<ArtifactView>>(`/api/sources/${source.id}/artifacts?${params}`);
    if (current !== generation.current) return;
    setRecords(previous => next ? [...new Map([...previous, ...result.items].map(item => [item.id, item])).values()] : [...result.items]);
    setCursor(result.nextCursor);
    setReady(true);
  }, [source, pending]);

  const act = async (work: () => Promise<void>, fallback: string) => {
    if (acting.current) return;
    acting.current = true; setBusy(true); setError(null);
    try { await work(); }
    catch (error) { setError(error instanceof ApiError && error.code === 'SOURCE_CONFLICT' ? '该仓库已经登记'
      : error instanceof ApiError && error.code === 'IDENTITY_CONFLICT' ? '该作者身份已属于其他成员，请核对后重试'
        : error instanceof ApiError && error.status === 403 ? '只有系统管理员可以管理 Git 接入' : fallback); }
    finally { acting.current = false; setBusy(false); }
  };

  useEffect(() => {
    setReady(false); setCursor(null); setRecords([]); setChoice({}); setError(null);
    void load().catch(() => setError('Git 产出加载失败，请重试'));
    return () => { generation.current += 1; };
  }, [load]);
  const loadMembers = useCallback(async () => {
    if (!source) return;
    const all: MemberView[] = []; let next: string | null = null;
    do { const result: Page<MemberView> = await api(`/api/members${next ? `?cursor=${next}` : ''}`); all.push(...result.items); next = result.nextCursor; } while (next);
    setMembers(all.filter(member => member.status === 'active'));
  }, [source]);
  useEffect(() => { void loadMembers().catch(() => setError('Git 产出加载失败，请重试')); }, [loadMembers]);
  const input = createSourceSchema.safeParse({ kind: 'git', name, provider, repository, project });
  return <section className="panel" aria-label="Git 接入配置">
    <div className="panel-head"><h3>{source ? `${source.name} · Git 产出` : '新建 Git 接入'}</h3><button type="button" className="btn sm" disabled={busy} onClick={onClose}>关闭 Git 配置</button></div>
    {error && <div className="panel-body form-error" role="alert">{error}<button className="btn sm" disabled={busy} onClick={() => void act(async () => { await Promise.all([load(), loadMembers()]); }, 'Git 产出加载失败，请重试')}>重试</button></div>}
    {!source ? <form className="panel-body" onSubmit={event => { event.preventDefault(); if (!input.success) return; void act(async () => { const created = await api<SourceView>('/api/sources', { method: 'POST', body: input.data }); await onCreated(created); }, 'Git 接入创建失败，请检查仓库信息'); }}>
      <div className="form-grid"><label className="field">接入名称<input className="input" maxLength={120} value={name} onChange={event => setName(event.target.value)} /></label>
        <label className="field">代码平台<select className="input" value={provider} onChange={event => setProvider(event.target.value as 'github' | 'gitee')}><option value="github">GitHub</option><option value="gitee">Gitee</option></select></label>
        <label className="field">仓库路径<input className="input" placeholder="owner/repository" maxLength={200} value={repository} onChange={event => setRepository(event.target.value)} /></label>
        <label className="field">项目名<input className="input" aria-label="项目名" maxLength={200} value={project} onChange={event => setProject(event.target.value)} /><span>与 AI 工作台采集的项目名一致</span></label></div>
      <div className="form-actions"><button className="btn solid" disabled={busy || !input.success}>保存 Git 接入</button></div>
    </form> : <>
      <div className="panel-body">
        <div className="kv"><span>仓库</span><span>{source.git?.repository}</span><span>项目</span><span>{source.git?.project}</span><span>签名配置</span><span className={`bd ${source.git?.configured ? 'green' : 'gray'}`}>{source.git?.configured ? '已配置' : '未启用'}</span></div>
        <label className="field" style={{ marginTop: 16 }}>Webhook 地址<input className="input" readOnly value={`${window.location.origin}/hooks/git/${source.id}`} onFocus={event => event.target.select()} /></label>
        <details style={{ marginTop: 16 }}><summary>服务端配置</summary><p className="muted">在服务端环境变量 BOSS_GIT_WEBHOOKS 添加以下绑定，设置随机签名密钥后重启 API；同一密钥填入仓库 Webhook 的 Secret。Gitee 选择“签名密钥”模式，公开回调地址使用 HTTPS。</p><pre className="code">{JSON.stringify([{ sourceId: source.id, orgId: source.git?.orgId, secret: '<至少32字符的随机签名密钥>' }], null, 2)}</pre></details>
        <p className="muted">证据按成员、业务日和项目自动关联任务，下一轮日报评估更新评分。已确认日报保持冻结。</p>
        <label className="field" style={{ display: 'flex', gap: 8 }}><input type="checkbox" checked={pending} disabled={busy} onChange={event => setPending(event.target.checked)} />只看待认领</label>
      </div>
      <div className="table-wrap"><table><thead><tr><th>产出</th><th>作者</th><th>成员</th><th>发生时间</th><th>操作</th></tr></thead><tbody>
        {records.map(record => <tr key={record.id}><td><a className="link" href={record.url} target="_blank" rel="noopener noreferrer">{record.title}</a><div className="cell-sub">{record.kind === 'commit' ? '提交' : 'PR'}</div></td><td>{record.authorEmail ?? record.authorAccount ?? '未提供作者身份'}</td><td>{record.member?.name ?? <span className="bd amber">待认领</span>}</td><td className="num">{shanghaiTime(record.occurredAt)}</td><td>{!record.member && <div className="row-actions"><select className="input" aria-label={`认领 ${record.title}`} disabled={busy || !ready} value={choice[record.id] ?? ''} onChange={event => setChoice(previous => ({ ...previous, [record.id]: event.target.value }))}><option value="">选择成员</option>{members.map(member => <option value={member.id} key={member.id}>{member.name}{member.email ? ` · ${member.email}` : ''}</option>)}</select><button className="btn sm" aria-label={`确认认领 ${record.title}`} disabled={busy || !choice[record.id]} onClick={() => void act(async () => { await api(`/api/sources/${source.id}/artifacts/${record.id}/claim`, { method: 'POST', body: { memberId: choice[record.id] } }); await load(); }, '认领失败，请重试')}>确认认领</button></div>}</td></tr>)}
        {ready && records.length === 0 && <tr><td colSpan={5} className="muted">{pending ? '暂无待认领产出' : '暂无可见 Git 产出'}</td></tr>}
        {!ready && !error && <tr><td colSpan={5} className="muted">正在加载 Git 产出</td></tr>}
      </tbody></table></div>
      {cursor && <div className="panel-body"><button className="btn" disabled={busy || !ready} onClick={() => void act(() => load(cursor), 'Git 产出加载失败，请重试')}>加载更多产出</button></div>}
    </>}
  </section>;
}
