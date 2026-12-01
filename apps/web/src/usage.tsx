import { USAGE_TOOL_LABEL as TOOL_LABEL, USAGE_TOOLS, type UsageTool as Tool } from '../../../packages/contracts/src/collector.js';
import { costCaption,type PricePresentation } from '../../../packages/contracts/src/pricing.js';
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { api, ApiError } from './api.js';
import { perMillion, percent, shanghaiTime, shortDate, tokens, yuan } from './format.js';
import { TokenValue } from './token-value.js';
import { StackBars } from './stack-bars.js';
import { useResource } from './dashboard-data.js';
import { RefreshButton, useSyncRefresh } from './sync-refresh.js';
import { useAuth } from './auth.js';


interface TokenRow { input: number; output: number; cacheRead: number; cacheWrite: number; total: number; cost: number }
interface Overview {
  member: { id: string; name: string };
  range: { from: string; to: string };
  price: PricePresentation;
  totals: TokenRow & { sessions: number };
  daily: (TokenRow & { date: string })[];
  models: { model: string; total: number }[];
  projects: { project: string; total: number }[];
}
interface SessionRow {
  id: string; tool: Tool; externalId: string; parentExternalId: string | null; project: string; promptSummary: string | null;
  turns: number; startedAt: string; tokens: number; cost: number;
}

// 颜色沿用原型：输入蓝、输出绿、缓存读取浅蓝、缓存写入琥珀
const SERIES = [
  { key: 'input', label: '输入', color: '#0f62fe' },
  { key: 'output', label: '输出', color: '#0e9f6e' },
  { key: 'cacheWrite', label: '缓存写入', color: '#b7791f' },
  { key: 'cacheRead', label: '缓存读取', color: '#c9d8ff' },
] as const;
const LEGEND = ['cacheRead', 'input', 'output', 'cacheWrite'] as const;

function query(days: 7 | 30, tool: Tool | null, extra: Record<string, string> = {}) {
  const params = new URLSearchParams({ days: String(days) });
  if (tool) params.set('tool', tool);
  for (const [key, value] of Object.entries(extra)) params.set(key, value);
  return params.toString();
}

export function UsagePage() {
  const { me } = useAuth();
  const [days, setDays] = useState<7 | 30>(7);
  const [tool, setTool] = useState<Tool | null>(null);
  const [revision, setRevision] = useState(0);
  const data = useResource<Overview>(`/api/usage?${query(days, tool)}`, revision, me.member.id);
  const overview = data.data ?? null;
  const [sessionData, setSessionData] = useState<{ key: string; items: SessionRow[]; nextCursor: string | null }>({ key: '', items: [], nextCursor: null });
  const [sessionsBusy, setSessionsBusy] = useState(true);
  const [sessionsError, setSessionsError] = useState(false);
  const sessionRequest = useRef(0);
  const [q, setQ] = useState('');
  const [search, setSearch] = useState('');
  const sessionKey = JSON.stringify([me.member.id, days, tool, search]);
  const sessions = sessionData.key === sessionKey ? sessionData : { items: [], nextCursor: null };

  const loadSessions = useCallback(async (search: string, cursor: string | null = null) => {
    const id = ++sessionRequest.current;
    const key = JSON.stringify([me.member.id, days, tool, search]);
    setSessionsBusy(true);
    setSessionsError(false);
    try {
      const page = await api<{ items: SessionRow[]; nextCursor: string | null }>(
        `/api/usage/sessions?${query(days, tool, { limit: '30', ...(search ? { q: search } : {}), ...(cursor ? { cursor } : {}) })}`);
      if (id === sessionRequest.current) setSessionData(previous => ({ key,
        items: cursor && previous.key === key ? [...previous.items, ...page.items] : page.items, nextCursor: page.nextCursor,
      }));
    } catch (problem) {
      if (id === sessionRequest.current) {
        const denied = problem instanceof ApiError && [401, 403, 404].includes(problem.status);
        setSessionData(previous => !denied && previous.key === key ? previous : { key, items: [], nextCursor: null });
        setSessionsError(true);
      }
    } finally { if (id === sessionRequest.current) setSessionsBusy(false); }
  }, [days, tool, revision, me.member.id]);

  useEffect(() => {
    void loadSessions(search);
    return () => { sessionRequest.current += 1; };
  }, [loadSessions, search]);

  const loading = data.state === 'loading' || sessionsBusy || sessionData.key !== sessionKey;
  const failed = data.state === 'error' || sessionsError;
  const refresh = useSyncRefresh({ loading, failed, scope: sessionKey, reload: () => setRevision(value => value + 1) });

  const totals = overview?.totals;
  const price = overview?.price;

  return (
    <>
      <div className="bar">
        <div className="chips">
          {([null, ...USAGE_TOOLS] as const).map(item => (
            <button key={item ?? 'all'} type="button" className={`chip ${tool === item ? 'on' : ''}`} onClick={() => setTool(item)}>{item ? TOOL_LABEL[item] : '全部'}</button>
          ))}
        </div>
        <div className="chips">
          {([7, 30] as const).map(item => (
            <button key={item} type="button" className={`chip ${days === item ? 'on' : ''}`} onClick={() => setDays(item)}>
              近 {item} 天{days === item && overview && <small>{overview.range.from.slice(5)} – {overview.range.to.slice(5)}</small>}
            </button>
          ))}
          <RefreshButton refresh={refresh} />
        </div>
      </div>

      {refresh.error && <div className="info form-error" role="alert">{refresh.error}</div>}
      {failed && <div className="info form-error" role="alert">{data.state === 'error' ? '用量加载失败，请稍后重试' : '会话加载失败，请刷新重试'}</div>}
      {totals && totals.total === 0 && <div className="info">还没有用量数据，请先在“AI 工作台采集”绑定设备并同步</div>}

      {totals && price && (
        <div className="metrics" aria-busy={loading || refresh.pending}>
          <div className="metric"><span>总 Token</span><strong><TokenValue value={totals.total} /></strong><small>{totals.sessions} 个会话</small></div>
          <div className="metric"><span>等价成本</span><strong>{yuan(totals.cost)}</strong><small>{costCaption(price)}</small></div>
          <div className="metric"><span>输入</span><strong><TokenValue value={totals.input} /></strong><small>{perMillion(price.input)}</small></div>
          <div className="metric"><span>输出</span><strong><TokenValue value={totals.output} /></strong><small>{perMillion(price.output)}</small></div>
          <div className="metric"><span>缓存读取</span><strong><TokenValue value={totals.cacheRead} /></strong><small>占 {percent(totals.cacheRead, totals.total)} · {perMillion(price.cacheRead)}</small></div>
          <div className="metric"><span>缓存写入</span><strong><TokenValue value={totals.cacheWrite} /></strong><small>{perMillion(price.cacheWrite)}</small></div>
        </div>
      )}

      {overview && (
        <div className="grid-73">
          <section className="panel">
            <div className="panel-head">
              <h3>每日用量</h3>
              <div className="legend">{LEGEND.map(key => {
                const item = SERIES.find(entry => entry.key === key)!;
                return <span key={key}><i style={{ background: item.color }} />{item.label}</span>;
              })}</div>
            </div>
            <div className="panel-body">
              <StackBars rows={overview.daily} series={SERIES} labels={overview.daily.map(row => shortDate(row.date))} height={240} />
            </div>
          </section>
          <section className="panel">
            <div className="panel-head"><h3>模型</h3><span className="muted">{days} 天</span></div>
            <div className="table-wrap">
              <table>
                <thead><tr><th>模型</th><th className="r">Token</th><th className="r">占比</th></tr></thead>
                <tbody>{overview.models.map(row => (
                  <tr key={row.model}><td className="num">{row.model}</td><td className="r">{tokens(row.total)}</td><td className="r">{percent(row.total, overview.totals.total)}</td></tr>
                ))}</tbody>
              </table>
            </div>
          </section>
        </div>
      )}

      {overview && overview.projects.length > 0 && (
        <section className="panel">
          <div className="panel-head"><h3>项目</h3><span className="muted">按 Token 排序，前 8</span></div>
          <div className="panel-body kv" style={{ gridTemplateColumns: 'minmax(0,220px) 1fr auto auto' }}>
            {overview.projects.map(row => [
              <span key={`${row.project}-name`} className="clip" style={{ color: 'var(--ink)' }}>{row.project}</span>,
              <div key={`${row.project}-bar`} className="prog"><i style={{ width: `${(row.total / overview.projects[0]!.total) * 100}%` }} /></div>,
              <b key={`${row.project}-total`}>{tokens(row.total)}</b>,
              <b key={`${row.project}-share`} style={{ color: 'var(--faint)', fontWeight: 400 }}>{percent(row.total, overview.totals.total)}</b>,
            ])}
          </div>
        </section>
      )}

      <section className="panel" aria-busy={sessionsBusy || refresh.pending}>
        <div className="panel-head">
          <h3>会话<span className="count">{totals ? totals.sessions : sessions.items.length}</span></h3>
          <form role="search" onSubmit={(event: FormEvent) => { event.preventDefault(); if (q === search) void loadSessions(search); else setSearch(q); }}>
            <input className="input search" type="search" aria-label="搜索会话" placeholder="搜索项目或指令" value={q} onChange={event => setQ(event.target.value)} />
          </form>
        </div>
        <div className="table-wrap">
          <table>
            <thead><tr><th>开始</th><th>工具</th><th>项目</th><th>首条指令</th><th className="r">轮次</th><th className="r">Token</th><th className="r">等价成本</th></tr></thead>
            <tbody>{sessions.items.map(row => (
              <tr key={row.id}>
                <td className="num" style={{ whiteSpace: 'nowrap' }}>{shanghaiTime(row.startedAt)}</td>
                <td><span className={`bd ${row.tool === 'codex' ? 'blue' : 'purple'}`}>{TOOL_LABEL[row.tool]}</span></td>
                <td className="clip" style={{ maxWidth: 180 }}>{row.project}</td>
                <td><div className="clip">{row.promptSummary ?? <span style={{ color: 'var(--faint)' }}>{row.parentExternalId ? '子 Agent 会话，归入父任务' : '—'}</span>}</div></td>
                <td className="r">{row.turns || '—'}</td>
                <td className="r">{tokens(row.tokens)}</td>
                <td className="r">{yuan(row.cost)}</td>
              </tr>
            ))}</tbody>
          </table>
        </div>
        {sessions.nextCursor && <div className="panel-body"><button className="btn" type="button" disabled={loading || refresh.pending} onClick={() => void loadSessions(search, sessions.nextCursor)}>加载更多</button></div>}
        <div className="muted" style={{ padding: '12px 24px' }}>指令摘要已截断并脱敏，原始对话不离开员工电脑</div>
      </section>
    </>
  );
}
