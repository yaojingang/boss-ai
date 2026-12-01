import { costCaption,type CostBasis } from '../../../packages/contracts/src/pricing.js';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { api, ApiError } from './api.js';
import { useAuth } from './auth.js';
import { percent, shanghaiTime, shortDate, tokens, yuan } from './format.js';
import { TokenValue } from './token-value.js';
import { Icon } from './icons.js';
import type { PushSchedule } from './dashboard-data.js';
import { TaskTable, type TaskView } from './task-table.js';

interface TodoItem { text: string; tag: string }
interface Todo { done: TodoItem[]; doing: TodoItem[]; next: TodoItem[] }
interface DigestView {
  member: { id: string; name: string; department: string | null };
  date: string;
  dates: string[];
  digestDates: string[];
  asOf: string | null;
  push: PushSchedule;
  digest: { status: 'draft' | 'confirmed'; summary: string; todo: Todo; source: 'llm' | 'rules'; generatedAt: string; confirmedAt: string | null; edited: boolean } | null;
  tasks: TaskView[];
  hiddenPrivate: number;
  usage: {
    price?:CostBasis;
    input: number; output: number; cacheRead: number; cacheWrite: number; total: number; cost: number; codex: number; claudeCode: number; api?: number;
    sessions: number; humanSessions: number; subAgentSessions: number; projects: { project: string; total: number }[]; hours: number[];
  };
  canEdit: boolean;
  canReview: boolean;
}

const WEEK = ['日', '一', '二', '三', '四', '五', '六'];
const dayLabel = (date: string) => `${shortDate(date)} 周${WEEK[new Date(`${date}T00:00:00Z`).getUTCDay()]}`;
const TYPES = [
  { key: 'cacheRead', label: '缓存读取', color: '#c9d8ff' },
  { key: 'input', label: '输入', color: '#0f62fe' },
  { key: 'output', label: '输出', color: '#0e9f6e' },
  { key: 'cacheWrite', label: '缓存写入', color: '#b7791f' },
] as const;
const GROUPS = [
  { key: 'done', label: '已完成', tone: 'green' },
  { key: 'doing', label: '进行中', tone: 'blue' },
  { key: 'next', label: '明日待办', tone: 'gray' },
] as const;

export function DigestPage() {
  const { me } = useAuth();
  const [params, setParams] = useSearchParams();
  const date = params.get('date');
  const member = params.get('member');
  const targetMember = member || me.member.id;
  const [view, setView] = useState<DigestView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [refreshed, setRefreshed] = useState(false);
  const requestId = useRef(0);
  const refreshing = useRef(false);
  const [phase, setPhase] = useState<'collecting' | 'generating' | null>(null);
  const [editing, setEditing] = useState<Todo | null>(null);
  const [choosePrivate, setChoosePrivate] = useState(false);

  const query = new URLSearchParams({ ...(date ? { date } : {}), ...(member ? { member } : {}) }).toString();
  const load = useCallback(async (refresh = false) => {
    if (refresh && refreshing.current) return;
    const id = ++requestId.current;
    refreshing.current = refresh;
    setLoading(true);
    setPhase(null);
    setRefreshed(false);
    setError(null);
    let collecting = false;
    let received: DigestView | null = null;
    let warning: string | null = null;
    try {
      if (refresh && targetMember === me.member.id && window.location.protocol === 'http:'
        && ['localhost', '127.0.0.1', '[::1]', '::1'].includes(window.location.hostname)) {
        collecting = true;
        setPhase('collecting');
        const result = await api<{ rejected: number }>('/api/collector/sync', { method: 'POST' });
        if (id !== requestId.current) return;
        collecting = false;
        if (result.rejected > 0) warning = '部分日志同步失败，已更新成功上传的数据，请重试';
      }
      setPhase(null);
      let data = await api<DigestView>(`/api/digests${query ? `?${query}` : ''}`);
      if (id !== requestId.current) return;
      if (refresh && data.member.id !== targetMember) {
        setError('登录账号已变更，请刷新页面后重试');
        return;
      }
      received = data;
      if (refresh && (data.canEdit || data.canReview) && data.digest?.status !== 'confirmed') {
        setPhase('generating');
        data = await api<DigestView>('/api/digests/generate', { method: 'POST', body: { date: data.date, memberId: targetMember } });
      }
      if (id !== requestId.current) return;
      setView(data);
      setError(warning);
      setRefreshed(refresh);
    } catch (problem) {
      if (id !== requestId.current) return;
      if (received) setView(received);
      const code = problem instanceof ApiError ? problem.code : '';
      setError(code === 'RATE_LIMITED' ? collecting ? '采集过于频繁，请稍后再试' : '生成过于频繁，请稍后再试'
        : collecting ? code === 'LOCAL_COLLECTOR_NOT_CONFIGURED' ? '本机采集未启用，请先配置并配对采集器'
          : code === 'LOCAL_COLLECTOR_BUSY' ? '采集器正在同步，请稍后重试'
            : code === 'NOT_FOUND' ? '当前账号未绑定本机采集器，请使用绑定账号登录' : '日志同步失败，请稍后重试'
          : refresh ? '刷新失败，请重试' : '日报加载失败，请稍后重试');
    } finally {
      if (id === requestId.current) {
        refreshing.current = false;
        setPhase(null);
        setLoading(false);
      }
    }
  }, [query, targetMember, me.member.id]);

  useEffect(() => {
    void load();
    return () => { requestId.current += 1; };
  }, [load]);

  async function act(work: () => Promise<unknown>, failure: string) {
    setBusy(true);
    try {
      await work();
      await load();
    } catch (problem) {
      setError(problem instanceof ApiError && problem.code === 'RATE_LIMITED' ? '生成过于频繁，请稍后再试' : problem instanceof ApiError && problem.code === 'DIGEST_CONFIRMED' ? '日报已确认，不能再修改' : failure);
    } finally {
      setBusy(false);
    }
  }

  if (!view) return error ? <div className="info form-error" role="alert">{error}</div> : <div className="viz-empty" aria-busy="true">加载中</div>;
  const u = view.usage;
  const d = view.digest;
  const done = view.tasks.filter(task => task.status === 'done').length;
  const scored = view.tasks.filter(task => task.score !== null);
  const average = scored.length ? Math.round(scored.reduce((sum, task) => sum + task.score!, 0) / scored.length) : null;
  const canGenerate = view.canEdit || view.canReview;
  const generate = () => act(() => api('/api/digests/generate', { method: 'POST', body: { date: view.date, ...(member ? { memberId: member } : {}) } }), '生成失败，请稍后重试');
  const maxHour = Math.max(...u.hours, 1);
  // 与原型一致：日期条只列出有日报的日期，另加当前查看日与今天
  const today = view.dates.at(-1)!;
  const chips = [...new Set([...view.digestDates, view.date, today])].sort();
  const subtitle = [view.member.department, 'Claude Code、Codex 本机采集', view.asOf ? `数据截至 ${shanghaiTime(view.asOf)}` : null].filter(Boolean).join(' · ');

  return (
    <>
      <div className="bar">
        <div className="person">
          <span className="avatar lg">{view.member.name.slice(0, 1)}</span>
          <div><h2>{view.member.name} · {dayLabel(view.date)}</h2><p>{subtitle}</p></div>
        </div>
        <div className="chips">
          {chips.map(item => (
            <button key={item} type="button" className={`chip ${item === view.date ? 'on' : ''}`} onClick={() => setParams({ date: item, ...(member ? { member } : {}) })}>
              {dayLabel(item)}{item === today && <small>今天</small>}
            </button>
          ))}
          <button className="btn" type="button" aria-label="刷新数据" aria-busy={loading} disabled={loading || busy || editing !== null}
            title={editing !== null ? '请先保存或取消 ToDo 编辑' : undefined} onClick={() => void load(true)}><Icon name="refresh" />{phase === 'collecting' ? '采集并同步中…' : phase === 'generating' ? '更新任务与日报中…' : loading ? '刷新中…' : '刷新数据'}</button>
          <span className="muted" role="status" style={{ alignSelf: 'center' }}>{refreshed && !busy && !error ? d?.status === 'confirmed' ? '用量已刷新，已保留确认日报' : '数据已刷新' : ''}</span>
        </div>
      </div>
      {error && <div className="info form-error" role="alert">{error}</div>}

      <div className="metrics">
        <div className="metric"><span>Token</span><strong><TokenValue value={u.total} /></strong><small>缓存读取 {percent(u.cacheRead, u.total)}</small></div>
        <div className="metric"><span>等价成本</span><strong>{yuan(u.cost)}</strong><small>{costCaption(u.price??{sample:true})}</small></div>
        <div className="metric"><span>会话</span><strong>{u.sessions}</strong><small>人工 {u.humanSessions} · 子 Agent {u.subAgentSessions}</small></div>
        <div className="metric"><span>任务</span><strong>{view.tasks.length}</strong><small>完成 {done} · 进行中 {view.tasks.length - done}</small></div>
        <div className="metric"><span>平均价值分</span><strong>{average ?? '—'}</strong><small>{average === null ? (view.tasks.length ? '待评估' : '暂无任务') : `A 级 ${scored.filter(task => task.grade === 'A').length} 项`}</small></div>
        <div className="metric">
          <span>日报状态</span>
          <strong style={{ fontSize: 18, padding: '5px 0' }}>
            {!d ? <span className="bd gray" style={{ fontSize: 13 }}>未生成</span>
              : d.status === 'confirmed' ? <span className="bd green" style={{ fontSize: 13 }}>已确认</span>
                : <span className="bd blue" style={{ fontSize: 13 }}>{view.push.memberDigest.enabled ? `草稿 · ${view.push.memberDigest.time} 推送` : '草稿'}</span>}
          </strong>
          <small>{d?.status === 'draft' && view.push.memberDigest.enabled && view.push.delivery !== 'connected' ? view.push.delivery === 'not_bound' ? '尚未绑定飞书账号，到时不会发送' : '推送渠道未接通，到时不会发送' : '员工确认后进入团队汇总'}</small>
        </div>
      </div>

      <div className="grid-73">
        <div className="stack">
          <section className="panel">
            <div className="panel-head">
              <h3>今日摘要</h3>
              <div className="top-actions">
                <span className="muted">{d ? (d.source === 'llm' ? '由会话摘要与提交记录生成' : '按规则生成 · 配置模型后识别任务与价值') : ''}</span>
                {canGenerate && d?.status !== 'confirmed' && <button className="btn" type="button" disabled={busy || loading || editing !== null} onClick={() => void generate()}>{d ? '重新生成' : '生成日报'}</button>}
              </div>
            </div>
            <div className="summary">{d ? d.summary : <span className="muted">尚未生成日报{u.total ? '' : '，当天没有采集到用量'}</span>}</div>
          </section>

          <section className="panel">
            <div className="panel-head">
              <h3>极简 ToDo</h3>
              {view.canEdit && d && (
                <div className="top-actions">
                  <button className="btn" type="button" disabled={busy || loading || d.status === 'confirmed' || editing !== null} title={d.status === 'confirmed' ? '日报已确认' : undefined} onClick={() => setEditing(structuredClone(d.todo))}>编辑</button>
                  <button className={`btn ${choosePrivate ? 'primary' : ''}`} type="button" aria-pressed={choosePrivate} onClick={() => setChoosePrivate(value => !value)}>标记私人事务</button>
                  {d.status === 'draft' && <button className="btn primary" type="button" disabled={busy || loading || editing !== null} onClick={() => void act(() => api('/api/digests/confirm', { method: 'POST', body: { date: view.date } }), '确认失败，请稍后重试')}>确认日报</button>}
                </div>
              )}
            </div>
            {!d && <div className="panel-body"><div className="viz-empty">生成日报后显示</div></div>}
            {d && editing === null && GROUPS.map(group => (
              <div className="todo-group" key={group.key}>
                <h4><span className={`bd ${group.tone}`}>{group.label}</span>{d.todo[group.key].length} 项</h4>
                {d.todo[group.key].map((item, index) => (
                  <div className={`todo ${group.key}`} key={`${group.key}-${index}`}><i className="box" /><span>{item.text}</span><small>{item.tag}</small></div>
                ))}
              </div>
            ))}
            {d && editing !== null && (
              <TodoEditor todo={editing} onChange={setEditing} onCancel={() => setEditing(null)} onSave={() => act(async () => {
                await api('/api/digests/todo', { method: 'PUT', body: { date: view.date, todo: editing } });
                setEditing(null);
              }, '保存失败：每项需填写内容，每栏最多 5 条')} />
            )}
          </section>
        </div>

        <div className="stack">
          <section className="panel">
            <div className="panel-head"><h3>Token 构成</h3><span className="muted">{tokens(u.total)}</span></div>
            <div className="panel-body">
              <div className="split">{TYPES.map(type => <i key={type.key} style={{ width: `${u.total ? (u[type.key] / u.total) * 100 : 0}%`, background: type.color }} title={type.label} />)}</div>
              <div className="kv" style={{ marginTop: 16 }}>
                {TYPES.map(type => [
                  <i key={`${type.key}-i`} style={{ width: 8, height: 8, borderRadius: 2, background: type.color }} />,
                  <span key={`${type.key}-n`}>{type.label}</span>,
                  <b key={`${type.key}-v`}>{tokens(u[type.key])} · {percent(u[type.key], u.total)}</b>,
                ])}
              </div>
              <div style={{ height: 1, background: 'var(--line)', margin: '16px 0' }} />
              <div className="kv">
                <i style={{ width: 8, height: 8, borderRadius: 2, background: '#0f62fe' }} /><span>Codex</span><b>{tokens(u.codex)}</b>
                <i style={{ width: 8, height: 8, borderRadius: 2, background: '#eb6834' }} /><span>Claude Code</span><b>{tokens(u.claudeCode)}</b>
                <i style={{ width: 8, height: 8, borderRadius: 2, background: '#009d9a' }} /><span>业务系统</span><b>{tokens(u.api??0)}</b>
              </div>
            </div>
          </section>
          <section className="panel">
            <div className="panel-head"><h3>项目分布</h3></div>
            <div className="panel-body kv" style={{ gridTemplateColumns: 'minmax(0,1fr) 120px auto' }}>
              {u.projects.length === 0 && <span className="muted">暂无</span>}
              {u.projects.map(project => [
                <span key={`${project.project}-n`} className="clip" style={{ color: 'var(--ink)' }}>{project.project}</span>,
                <div key={`${project.project}-b`} className="prog"><i style={{ width: `${(project.total / u.projects[0]!.total) * 100}%` }} /></div>,
                <b key={`${project.project}-v`}>{tokens(project.total)}</b>,
              ])}
            </div>
          </section>
          <section className="panel">
            <div className="panel-head"><h3>时段用量</h3><span className="muted">0–23 时</span></div>
            <div className="panel-body" style={{ paddingTop: 12 }}>
              <div className="chart">
                <svg viewBox="0 0 640 150" role="img" aria-label="时段用量">
                  {u.hours.map((value, hour) => {
                    const height = (116 * value) / maxHour;
                    const width = 624 / 24;
                    return (
                      <g key={hour}>
                        <rect x={8 + hour * width + 2} y={126 - height} width={width - 4} height={height} rx={2} fill={value ? '#0f62fe' : '#eef1f6'} opacity={value ? 0.35 + (0.65 * value) / maxHour : 1}><title>{`${hour}:00 ${tokens(value)}`}</title></rect>
                        {hour % 3 === 0 && <text x={8 + hour * width + width / 2} y={144} textAnchor="middle">{hour}</text>}
                      </g>
                    );
                  })}
                </svg>
              </div>
            </div>
          </section>
        </div>
      </div>

      <TaskTable title="任务价值评估" tasks={view.tasks} canReview={view.canReview} ownerId={view.canEdit ? view.member.id : null}
        onChanged={load} hiddenPrivate={view.hiddenPrivate} choosePrivate={choosePrivate && view.canEdit} />
      {!view.canEdit && <div className="muted">查看他人日报 · <Link className="link" to="/digest">回到我的日报</Link></div>}
    </>
  );
}

function TodoEditor({ todo, onChange, onSave, onCancel }: { todo: Todo; onChange: (todo: Todo) => void; onSave: () => void; onCancel: () => void }) {
  const update = (key: keyof Todo, items: TodoItem[]) => onChange({ ...todo, [key]: items });
  return (
    <div>
      {GROUPS.map(group => (
        <div className="todo-group" key={group.key}>
          <h4><span className={`bd ${group.tone}`}>{group.label}</span>{todo[group.key].length} / 5</h4>
          {todo[group.key].map((item, index) => (
            <div className="row-actions" key={index} style={{ justifyContent: 'flex-start', marginBottom: 8 }}>
              <input className="input" aria-label={`${group.label} 第 ${index + 1} 项`} value={item.text} maxLength={60}
                onChange={event => update(group.key, todo[group.key].map((entry, i) => (i === index ? { ...entry, text: event.target.value } : entry)))} />
              <button className="btn sm" type="button" aria-label={`删除${group.label}第 ${index + 1} 项`} onClick={() => update(group.key, todo[group.key].filter((_, i) => i !== index))}>删除</button>
            </div>
          ))}
          {todo[group.key].length < 5 && <button className="btn sm" type="button" onClick={() => update(group.key, [...todo[group.key], { text: '', tag: '' }])}>添加{group.label}</button>}
        </div>
      ))}
      <div className="form-actions" style={{ padding: '0 24px 16px' }}>
        <button className="btn" type="button" onClick={onCancel}>取消</button>
        <button className="btn solid" type="button" onClick={onSave}>保存</button>
      </div>
    </div>
  );
}
