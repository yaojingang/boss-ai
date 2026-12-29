import { useEffect, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { businessMonthSchema, TASK_TYPES, type TaskType } from '../../../packages/contracts/src/tasks.js';
import { api, ApiError } from './api.js';
import { can, useAuth } from './auth.js';
import { useResource } from './dashboard-data.js';
import { percent, points10, pointsSum10, tokens, yuan } from './format.js';
import { RefreshButton, useSyncRefresh } from './sync-refresh.js';
import { TaskTable, type TaskView } from './task-table.js';

type Grade = 'A' | 'B' | 'C' | 'D';
interface LedgerSummary {
  count: number;
  doneCount: number;
  doingCount: number;
  doneScored: number;
  doneScoreSum: number;
  doneScoreSum10: number;
  avgScore10: number | null;
  doneA: number;
  privateCount: number;
  excludedAdminCount: number;
}
interface LedgerMemberTotal {
  memberId: string;
  name: string;
  kind: 'human' | 'agent';
  department: string | null;
  count: number;
  doneCount: number;
  doingCount: number;
  doneScored: number;
  doneScoreSum: number;
  doneScoreSum10: number;
  avgScore10: number | null;
  doneA: number;
  tokens: number;
  cost: number;
  topProjects: { project: string; doneCount: number; doneScoreSum10: number }[];
}
interface Ledger {
  range: { from: string; to: string; month?: string };
  byGrade: Record<Grade | 'pending', number>;
  tokensByGrade: Record<Grade | 'pending', number>;
  summary?: LedgerSummary;
  memberTotals?: LedgerMemberTotal[];
  projects?: { project: string; count: number; doneCount: number; doneScoreSum10: number }[];
  items: TaskView[];
  nextCursor?: string | null;
}

const GRADE_LABEL: Record<Grade, string> = { A: '高价值', B: '有价值', C: '例行', D: '低关联' };
const currentLocalMonth = () => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit' }).format(new Date()).slice(0, 7);
const parseMonthParam = (raw: string | null) => (raw && businessMonthSchema.safeParse(raw).success ? raw : null);

/** 任务价值：支持滚动周期与自然月筛选、月度人员总分汇总表、多维筛选与 10 分制复核。 */
export function TasksPage() {
  const { me } = useAuth();
  const [searchParams] = useSearchParams();
  const urlMonth = parseMonthParam(searchParams.get('month'));
  const urlMember = searchParams.get('member');
  const [mode, setMode] = useState<'7' | '30' | 'month'>(urlMonth ? 'month' : '7');
  const [month, setMonth] = useState(urlMonth || currentLocalMonth());
  const [maxMonth, setMaxMonth] = useState<string | null>(null);
  const [grade, setGrade] = useState<Grade | null>(null);
  const [status, setStatus] = useState<'all' | 'done' | 'doing'>('all');
  const [memberKind, setMemberKind] = useState<'all' | 'human' | 'agent'>('all');
  const [memberId, setMemberId] = useState<string | null>(urlMember);
  const [project, setProject] = useState<string>('');
  const [taskType, setTaskType] = useState<TaskType | ''>('');
  const [tab, setTab] = useState<'ledger' | 'members'>(urlMonth && !urlMember ? 'members' : 'ledger');
  const [sawMultiMembers, setSawMultiMembers] = useState(false);
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    if (urlMonth) {
      setMode('month');
      setMonth(urlMonth);
      setTab(urlMember ? 'ledger' : 'members');
    }
    if (urlMember !== null) setMemberId(urlMember);
  }, [urlMonth, urlMember]);

  const effectiveMonth = maxMonth && month > maxMonth ? maxMonth : month;

  const buildPath = (withGrade: boolean) => {
    const params = new URLSearchParams();
    if (mode === 'month') params.set('month', effectiveMonth);
    else params.set('days', mode);
    if (withGrade && grade) params.set('grade', grade);
    if (status !== 'all') params.set('status', status);
    if (memberKind !== 'all') params.set('memberKind', memberKind);
    if (memberId) params.set('member', memberId);
    if (project) params.set('project', project);
    if (taskType) params.set('type', taskType);
    return `/api/tasks?${params.toString()}`;
  };

  const basePath = buildPath(false);
  const filteredPath = grade ? buildPath(true) : null;
  const allData = useResource<Ledger>(basePath, revision, me.member.id);
  const filtered = useResource<Ledger>(filteredPath, revision, me.member.id);
  const all = allData.data ?? null;
  const ledger = grade ? filtered.data ?? null : all;
  const loading = allData.state === 'loading' || (grade !== null && filtered.state === 'loading');
  const error = allData.state === 'error' || (grade !== null && filtered.state === 'error');
  const load = () => setRevision(value => value + 1);
  const scopeKey = `${basePath}:${grade ?? ''}`;
  const refresh = useSyncRefresh({ loading, failed: error, scope: scopeKey, updateDaily: true, reload: load });

  useEffect(() => {
    if (all?.range.to && mode !== 'month') {
      const serverMonth = all.range.to.slice(0, 7);
      setMaxMonth(serverMonth);
    }
    if ((all?.memberTotals?.length ?? 0) > 1) setSawMultiMembers(true);
  }, [all, mode]);

  const totalTokens = all ? Object.values(all.tokensByGrade).reduce((a, b) => a + b, 0) : 0;
  const count = all ? Object.values(all.byGrade).reduce((a, b) => a + b, 0) : 0;
  const reviewer = can(me, 'boss.assessment.review');
  const summary = all?.summary;
  const memberTotals = all?.memberTotals ?? [];
  const projects = (all?.projects ?? []).filter(p => p.project.trim().length > 0);
  const selectedMemberName = memberId ? (memberTotals.find(row => row.memberId === memberId)?.name ?? null) : null;
  const pickerMaxMonth = maxMonth ?? currentLocalMonth();

  return (
    <>
      <div className="bar">
        <div className="chips">
          <button type="button" className={`chip ${grade === null ? 'on' : ''}`} onClick={() => setGrade(null)}>全部等级 <small>{count}</small></button>
          {(['A', 'B', 'C', 'D'] as const).map(item => (
            <button key={item} type="button" className={`chip ${grade === item ? 'on' : ''}`} onClick={() => setGrade(item)}>{item} 级 <small>{all?.byGrade[item] ?? 0}</small></button>
          ))}
        </div>
        <div className="chips">
          {(['7', '30'] as const).map(item => (
            <button key={item} type="button" className={`chip ${mode === item ? 'on' : ''}`} onClick={() => setMode(item)}>近 {item} 天</button>
          ))}
          <button type="button" className={`chip ${mode === 'month' ? 'on' : ''}`} onClick={() => { if (maxMonth) setMonth(maxMonth); setMode('month'); }}>按月</button>
          {mode === 'month' && (
            <input
              type="month"
              className="input month-picker-input"
              aria-label="选择统计月份"
              value={effectiveMonth}
              max={pickerMaxMonth}
              onChange={event => { if (event.target.value) setMonth(event.target.value); }}
            />
          )}
          <RefreshButton refresh={refresh} />
        </div>
      </div>

      <div className="bar" style={{ marginTop: -4 }}>
        <div className="chips">
          {([['all', '全部状态'], ['done', '已完成'], ['doing', '进行中']] as const).map(([key, label]) => (
            <button key={key} type="button" className={`chip ${status === key ? 'on' : ''}`} onClick={() => setStatus(key)}>{label}</button>
          ))}
          {(sawMultiMembers || memberTotals.length > 1 || memberKind !== 'all') && (
            <>
              <span className="muted" style={{ alignSelf: 'center' }}>|</span>
              {([['all', '全部成员'], ['human', '仅员工'], ['agent', '仅 Agent']] as const).map(([key, label]) => (
                <button key={key} type="button" className={`chip ${memberKind === key ? 'on' : ''}`} onClick={() => setMemberKind(key)}>{label}</button>
              ))}
            </>
          )}
          {memberId && (
            <button type="button" className="chip on" onClick={() => setMemberId(null)}>
              {selectedMemberName ? `成员：${selectedMemberName} ×` : '已筛选成员 ×'}
            </button>
          )}
        </div>
        <div className="chips">
          {(projects.length > 0 || project !== '') && (
            <select className="input" style={{ width: 150, minHeight: 34, fontSize: 12 }} aria-label="按项目筛选" value={project} onChange={event => setProject(event.target.value)}>
              <option value="">全部项目</option>
              {project !== '' && !projects.some(p => p.project === project) && <option value={project}>{project}（0项）</option>}
              {projects.map(p => <option key={p.project} value={p.project}>{p.project}（{p.doneCount}项）</option>)}
            </select>
          )}
          <select className="input" style={{ width: 140, minHeight: 34, fontSize: 12 }} aria-label="按类型筛选" value={taskType} onChange={event => setTaskType(event.target.value as TaskType | '')}>
            <option value="">全部类型</option>
            {TASK_TYPES.map(t => <option key={t} value={t}>{t}</option>)}
          </select>
          {(memberTotals.length > 0 || tab === 'members') && (
            <div className="seg" role="group" aria-label="台账视图">
              <button type="button" className={tab === 'members' ? 'on' : ''} aria-pressed={tab === 'members'} onClick={() => setTab('members')}>人员总分汇总</button>
              <button type="button" className={tab === 'ledger' ? 'on' : ''} aria-pressed={tab === 'ledger'} onClick={() => setTab('ledger')}>任务明细台账</button>
            </div>
          )}
        </div>
      </div>

      {refresh.error && <div className="info form-error" role="alert">{refresh.error}</div>}
      {error && <div className="info form-error" role="alert">任务加载失败，请稍后重试</div>}

      {summary && (
        <div className="metrics m4" aria-busy={loading || refresh.pending}>
          <div className="metric">
            <span>已完成工作任务</span>
            <strong>{summary.doneCount}<em>项</em></strong>
            <small>进行中 {summary.doingCount} · 共 {summary.count} 项</small>
          </div>
          <div className="metric">
            <span>任务价值总分（求和）</span>
            <strong>{summary.doneScored ? <>{pointsSum10(summary.doneScoreSum)}<em>分</em></> : '—'}</strong>
            <small>{summary.avgScore10 !== null ? `均分 ${points10(summary.doneScoreSum / summary.doneScored)} / 10` : '满分 10 分/项'}</small>
          </div>
          <div className="metric">
            <span>A 级高价值完成</span>
            <strong>{summary.doneA}<em>项</em></strong>
            <small>{summary.doneScored ? `占已评完成 ${percent(summary.doneA, summary.doneScored)}` : '待评估'}</small>
          </div>
          <div className="metric">
            <span>评估与口径</span>
            <strong>{summary.doneScored}<em>/ {summary.doneCount}</em></strong>
            <small>私人与行政不计入工作总分</small>
          </div>
        </div>
      )}

      <div className="metrics m4" aria-busy={loading || refresh.pending}>
        {(['A', 'B', 'C', 'D'] as const).map(item => (
          <div className="metric" key={item}>
            <span><span className={`grade ${item}`} style={{ width: 20, height: 20, fontSize: 11, marginRight: 6 }}>{item}</span>{GRADE_LABEL[item]}</span>
            <strong>{all?.byGrade[item] ?? '—'}<em>项</em></strong>
            <small>Token 占 {all ? percent(all.tokensByGrade[item], totalTokens) : '—'}</small>
          </div>
        ))}
      </div>
      {all && all.byGrade.pending > 0 && <div className="info">另有 {all.byGrade.pending} 项任务待评估：配置模型后自动评估，或在员工日报中点击「补评待评估任务」</div>}

      {tab === 'members' && (
        <section className="panel" aria-label="人员任务总分汇总">
          <div className="panel-head">
            <h3>{mode === 'month' ? `${effectiveMonth.slice(0, 4)} 年 ${Number(effectiveMonth.slice(5, 7))} 月` : `近 ${mode} 天`}人员任务总分汇总<span className="count">{memberTotals.length}</span></h3>
            <span className="muted">按已完成工作任务 10 分制求和排序 · 点击成员下钻查看其任务明细</span>
          </div>
          {memberTotals.length === 0 ? (
            <div className="panel-body"><div className="viz-empty">当前筛选条件下暂无成员汇总记录</div></div>
          ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>成员</th>
                  <th className="r">已完成任务</th>
                  <th className="r">任务价值总分</th>
                  <th className="r">单任务均分(/10)</th>
                  <th className="r">A 级完成</th>
                  <th>主力项目分布</th>
                  <th className="r">Token</th>
                  <th className="r">等价成本</th>
                  <th>操作</th>
                </tr>
              </thead>
              <tbody>
                {memberTotals.map(row => (
                  <tr key={row.memberId}>
                    <td>
                      <div className="cell-title">{row.name} {row.kind === 'agent' && <span className="bd purple">Agent</span>}</div>
                      <div className="cell-sub">{row.department ?? (row.kind === 'agent' ? 'Agent 员工' : '未分配部门')}</div>
                    </td>
                    <td className="r num">{row.doneCount}</td>
                    <td className="r num"><strong>{row.doneScored ? `${pointsSum10(row.doneScoreSum)} 分` : '—'}</strong></td>
                    <td className="r num">{row.doneScored ? points10(row.doneScoreSum / row.doneScored) : '—'}</td>
                    <td className="r num">{row.doneA}</td>
                    <td>
                      <div className="chips">
                        {row.topProjects.length ? row.topProjects.map(p => (
                          <span key={p.project} className="chip">{p.project} <small>{p.doneCount}项 · {pointsSum10(Math.round(p.doneScoreSum10 * 10))}分</small></span>
                        )) : <span className="muted">—</span>}
                      </div>
                    </td>
                    <td className="r num">{tokens(row.tokens)}</td>
                    <td className="r num">{yuan(row.cost)}</td>
                    <td className="nowrap">
                      <button type="button" className="link" onClick={() => { setMemberId(row.memberId); setTab('ledger'); }}>看明细</button>
                      {' · '}
                      <Link className="link" to={`/digest?member=${row.memberId}`}>看日报</Link>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          )}
        </section>
      )}

      {tab === 'ledger' && ledger && (
        <LedgerTable
          key={`${scopeKey}:${revision}:${me.member.id}`}
          ledger={ledger}
          path={grade ? buildPath(true) : basePath}
          grade={grade}
          reviewer={reviewer}
          ownerId={me.member.id}
          onChanged={load}
        />
      )}
    </>
  );
}

function LedgerTable({ ledger, path, grade, reviewer, ownerId, onChanged }: { ledger: Ledger; path: string; grade: Grade | null; reviewer: boolean; ownerId: string; onChanged: () => void }) {
  const [extra, setExtra] = useState<TaskView[]>([]);
  const [cursor, setCursor] = useState(ledger.nextCursor);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const [denied, setDenied] = useState(false);
  const active = useRef(true);
  const working = useRef(false);
  useEffect(() => { active.current = true; return () => { active.current = false; }; }, []);
  const load = async () => {
    if (!cursor || working.current) return;
    working.current = true; setBusy(true); setError(false);
    try {
      const page = await api<Ledger>(`${path}&cursor=${encodeURIComponent(cursor)}`);
      if (active.current) { setExtra(previous => [...previous, ...page.items]); setCursor(page.nextCursor); }
    } catch (failure) {
      if (active.current) { setError(true); if (failure instanceof ApiError && [401,403,404].includes(failure.status)) setDenied(true); }
    } finally { working.current = false; if (active.current) setBusy(false); }
  };
  const items = denied ? [] : [...ledger.items,...extra];
  const total = grade ? ledger.byGrade[grade] : Object.values(ledger.byGrade).reduce((sum,value)=>sum+value,0);
  return <>{error && <div className="info" role="alert">任务加载失败，请刷新后重试</div>}<TaskTable title="任务台账" tasks={items} showDay showMember={new Set(items.map(task=>task.member.id)).size>1} canReview={reviewer} ownerId={ownerId} onChanged={onChanged}
    paging={{ total: denied ? 0 : total, more: !denied && Boolean(cursor), busy, load: () => void load() }} /></>;
}
