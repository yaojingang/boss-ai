import { useEffect, useRef, useState } from 'react';
import { api, ApiError } from './api.js';
import { can, useAuth } from './auth.js';
import { useResource } from './dashboard-data.js';
import { percent } from './format.js';
import { RefreshButton, useSyncRefresh } from './sync-refresh.js';
import { TaskTable, type TaskView } from './task-table.js';

type Grade = 'A' | 'B' | 'C' | 'D';
interface Ledger {
  range: { from: string; to: string };
  byGrade: Record<Grade | 'pending', number>;
  tokensByGrade: Record<Grade | 'pending', number>;
  items: TaskView[];
  nextCursor?: string | null;
}

const GRADE_LABEL: Record<Grade, string> = { A: '高价值', B: '有价值', C: '例行', D: '低关联' };

/** 任务与价值：可见范围内的任务台账，按等级筛选；复核权限可修改评分。 */
export function TasksPage() {
  const { me } = useAuth();
  const [days, setDays] = useState<7 | 30>(7);
  const [grade, setGrade] = useState<Grade | null>(null);
  const [revision, setRevision] = useState(0);
  const allData = useResource<Ledger>(`/api/tasks?days=${days}`, revision, me.member.id);
  const filtered = useResource<Ledger>(grade ? `/api/tasks?days=${days}&grade=${grade}` : null, revision, me.member.id);
  const all = allData.data ?? null;
  const ledger = grade ? filtered.data ?? null : all;
  const loading = allData.state === 'loading' || (grade !== null && filtered.state === 'loading');
  const error = allData.state === 'error' || (grade !== null && filtered.state === 'error');
  const load = () => setRevision(value => value + 1);
  const refresh = useSyncRefresh({ loading, failed: error, scope: `${days}:${grade ?? ''}`, updateDaily: true, reload: load });

  const totalTokens = all ? Object.values(all.tokensByGrade).reduce((a, b) => a + b, 0) : 0;
  const count = all ? Object.values(all.byGrade).reduce((a, b) => a + b, 0) : 0;
  const reviewer = can(me, 'boss.assessment.review');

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
          {([7, 30] as const).map(item => <button key={item} type="button" className={`chip ${days === item ? 'on' : ''}`} onClick={() => setDays(item)}>近 {item} 天</button>)}
          <RefreshButton refresh={refresh} />
        </div>
      </div>
      {refresh.error && <div className="info form-error" role="alert">{refresh.error}</div>}
      {error && <div className="info form-error" role="alert">任务加载失败，请稍后重试</div>}
      <div className="metrics m4" aria-busy={loading || refresh.pending}>
        {(['A', 'B', 'C', 'D'] as const).map(item => (
          <div className="metric" key={item}>
            <span><span className={`grade ${item}`} style={{ width: 20, height: 20, fontSize: 11, marginRight: 6 }}>{item}</span>{GRADE_LABEL[item]}</span>
            <strong>{all?.byGrade[item] ?? '—'}<em>项</em></strong>
            <small>Token 占 {all ? percent(all.tokensByGrade[item], totalTokens) : '—'}</small>
          </div>
        ))}
      </div>
      {all && all.byGrade.pending > 0 && <div className="info">另有 {all.byGrade.pending} 项任务待评估：配置模型后自动评估，或在员工日报中重新生成</div>}
      {ledger && <LedgerTable key={`${days}:${grade}:${revision}:${me.member.id}:${loading}`} ledger={ledger} path={`/api/tasks?days=${days}${grade ? `&grade=${grade}` : ''}`} grade={grade} reviewer={reviewer} ownerId={me.member.id} onChanged={load} />}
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
