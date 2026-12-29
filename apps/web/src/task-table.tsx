import type { TaskEvidence } from '../../../packages/contracts/src/evidence.js';
import type { OutputLink } from '../../../packages/contracts/src/skills.js';
import type { Dimensions } from '../../../packages/contracts/src/tasks.js';
import { Fragment, useRef, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { fromPoints10Input, reviewPoints10Schema, toPoints10 } from '../../../packages/contracts/src/tasks.js';
import { ReviewHistory } from './review-history.js';
import { TaskSessionsPanel } from './task-sessions.js';
import { api, ApiError } from './api.js';
import { points10, shortDate, tokens } from './format.js';

export interface TaskView {
  id: string; date: string; member: { id: string; name: string }; title: string; project: string; type: string | null; status: 'done' | 'doing';
  tokens: number; cost: number; sessions: number; startedAt?: string; endedAt?: string;
  score: number | null; score10?: number | null; grade: 'A' | 'B' | 'C' | 'D' | null; dimensions?: Dimensions | null; reason: string | null;
  reviewed: boolean; private: boolean; edited: boolean; evidence?: TaskEvidence; outputs?: readonly OutputLink[];
}

export const TYPE_TONE = (type: string | null) => (!type ? 'gray' : type.includes('客户') || type === '商机' ? 'green' : type.includes('个人') ? 'gray' : 'purple');

/** 任务价值表：满分 10 分制展示与复核；本人可标记私人事务，点击可展开 AI 对话日志详情。 */
export function TaskTable({ title, tasks, showDay = false, showMember = false, canReview = false, ownerId, onChanged, hiddenPrivate = 0, choosePrivate = false, paging, headerExtra }: {
  title: string; tasks: readonly TaskView[]; showDay?: boolean; showMember?: boolean; canReview?: boolean; ownerId?: string | null;
  onChanged: () => void | Promise<void>; hiddenPrivate?: number; choosePrivate?: boolean;
  paging?: { total: number; more: boolean; busy: boolean; load: () => void };
  headerExtra?: React.ReactNode;
}) {
  const [reviewing, setReviewing] = useState<string | null>(null);
  const [history, setHistory] = useState<string | null>(null);
  const [detail, setDetail] = useState<string | null>(null);
  const [toggling, setToggling] = useState<string | null>(null);
  const [privateError, setPrivateError] = useState<string | null>(null);
  const togglingRef = useRef<string | null>(null);
  const columns = 7 + (choosePrivate ? 1 : 0) + (showDay ? 1 : 0) + (showMember ? 1 : 0);
  const [limit, setLimit] = useState(50);

  async function togglePrivate(taskId: string, next: boolean) {
    if (togglingRef.current) return;
    togglingRef.current = taskId;
    setToggling(taskId);
    setPrivateError(null);
    try {
      await api(`/api/tasks/${taskId}`, { method: 'PATCH', body: { private: next } });
      await onChanged();
    } catch (failure) {
      setPrivateError(failure instanceof ApiError && failure.status === 401 ? '会话已过期，请重新登录'
        : failure instanceof ApiError && (failure.status === 403 || failure.status === 404) ? '无法更新私人事务标记，请刷新页面后重试'
          : '私人事务设置失败，请稍后重试');
    } finally {
      togglingRef.current = null;
      setToggling(null);
    }
  }

  return (
    <section className="panel">
      <div className="panel-head">
        <h3>{title}<span className="count">{paging?.total ?? tasks.length}</span></h3>
        <div className="top-actions">
          {headerExtra}
          <Link className="link" to="/model">评估模型 ↗</Link>
        </div>
      </div>
      {privateError && <div className="panel-body form-error" role="alert">{privateError}</div>}
      <div className="table-wrap">
        <table>
          <thead><tr>
            {choosePrivate && <th>私人</th>}
            {showDay && <th>日期</th>}{showMember && <th>成员</th>}
            <th>任务</th><th>类型</th><th>状态</th><th className="r">Token</th><th className="r">价值（满分 10）</th><th>评估依据</th><th>产出证据 / 日志</th>
          </tr></thead>
          <tbody>
            {(paging ? tasks : tasks.slice(0, limit)).map(task => {
              const reviewable = canReview && task.member.id !== ownerId && task.score !== null;
              return (
              <Fragment key={task.id}>
              <tr>
                {choosePrivate && (
                  <td>{task.member.id === ownerId && (
                    <input type="checkbox" aria-label={`私人事务：${task.title}`} checked={task.private} disabled={toggling !== null} onChange={event => { void togglePrivate(task.id, event.target.checked); }} />
                  )}</td>
                )}
                {showDay && <td className="num" style={{ whiteSpace: 'nowrap' }}>{shortDate(task.date)}</td>}
                {showMember && <td style={{ whiteSpace: 'nowrap' }}>{task.member.name}</td>}
                <td style={{ minWidth: 260 }}>
                  <div className="cell-title">{task.title} {task.private && <span className="bd gray">私人</span>}</div>
                  <div className="cell-sub">{task.project}</div>
                </td>
                <td><span className={`bd ${TYPE_TONE(task.type)}`}>{task.type ?? '未分类'}</span></td>
                <td><span className={`bd ${task.status === 'done' ? 'green' : 'blue'}`}>{task.status === 'done' ? '已完成' : '进行中'}</span></td>
                <td className="r">{tokens(task.tokens)}</td>
                <td className="r">{task.score === null
                  ? <span className="bd gray">待评估</span>
                  : <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                    <span className="num">{points10(task.score)}</span><span className={`grade ${task.grade}`}>{task.grade}</span>
                    {reviewable && reviewing !== task.id && <button className="link" type="button" aria-label={`复核：${task.title}`} onClick={() => { setReviewing(task.id); setHistory(null); setDetail(null); }}>复核</button>}
                  </div>}
                </td>
                <td style={{ minWidth: 240, color: 'var(--sub)', fontSize: 12 }}>{task.reason ?? '—'}{task.reviewed && <span className="bd blue" style={{ marginLeft: 6 }}>已复核</span>}{task.reviewed && <button className="link" type="button" style={{ marginLeft: 8 }} aria-label={`复核记录：${task.title}`} aria-expanded={history === task.id} onClick={() => { setHistory(current => current === task.id ? null : task.id); setReviewing(null); setDetail(null); }}>复核记录</button>}</td>
                <td className="num" style={{ whiteSpace: 'nowrap', color: 'var(--sub)', fontSize: 12 }}>
                  <div style={{ display: 'grid', gap: 4 }}>
                    {task.evidence && task.evidence.items.length > 0 && (
                      <>
                        <span>{task.evidence.commits} 次提交 · {task.evidence.pullRequests} 条 PR{task.evidence.items.some(e=>!['commit','pr'].includes(e.kind))?` · ${task.evidence.items.filter(e=>!['commit','pr'].includes(e.kind)).length} 条业务产出`:''}</span>
                        {task.evidence.items.map(item => <a className="link" key={item.id} href={item.url} target="_blank" rel="noopener noreferrer" title={item.title}>{item.title}</a>)}
                      </>
                    )}
                    {!!task.outputs?.length && (
                      <>
                        <span>{task.outputs.length} 个产出</span>
                        {task.outputs.map((item, index) => <a className="link" key={index} href={item.url} target="_blank" rel="noopener noreferrer">{item.title}</a>)}
                      </>
                    )}
                    <button
                      className="link"
                      type="button"
                      style={{ textAlign: 'left' }}
                      aria-expanded={detail === task.id}
                      aria-label={`对话详情：${task.title}`}
                      onClick={() => { setDetail(current => current === task.id ? null : task.id); setHistory(null); setReviewing(null); }}
                    >
                      {detail === task.id ? '收起日志' : `${task.sessions} 个会话 · 详情`}
                    </button>
                  </div>
                </td>
              </tr>
              {detail === task.id && <tr className="review-row"><td colSpan={columns}><TaskSessionsPanel taskId={task.id} dimensions={task.dimensions} reason={task.reason} /></td></tr>}
              {history === task.id && <tr className="review-row"><td colSpan={columns}><ReviewHistory taskId={task.id} /></td></tr>}
              {reviewing === task.id && (
                <tr className="review-row">
                  <td colSpan={columns}>
                    <ReviewForm task={task} onDone={async () => { await onChanged(); setReviewing(null); }} onCancel={() => setReviewing(null)} />
                  </td>
                </tr>
              )}
              </Fragment>
              );
            })}
          </tbody>
        </table>
      </div>
      {paging ? paging.more && <div className="panel-body"><button className="btn" type="button" disabled={paging.busy} onClick={paging.load}>显示更多（还有 {Math.max(0,paging.total-tasks.length)} 项）</button></div>
        : tasks.length > limit && <div className="panel-body"><button className="btn" type="button" onClick={() => setLimit(value => value + 50)}>显示更多（还有 {tasks.length - limit} 项）</button></div>}
      {hiddenPrivate > 0 && <div className="muted" style={{ padding: '12px 24px' }}>私人事务 {hiddenPrivate} 条，不在团队视图中显示</div>}
      {tasks.length === 0 && <div className="panel-body"><div className="viz-empty">暂无任务</div></div>}
    </section>
  );
}

export function ReviewForm({ task, onDone, onCancel }: { task: TaskView; onDone: () => Promise<void>; onCancel: () => void }) {
  const [points, setPoints] = useState(task.score === null ? '' : String(toPoints10(task.score)));
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submitting = useRef(false);
  const scoreValid = points.trim() !== '' && reviewPoints10Schema.shape.points.safeParse(Number(points)).success;
  const parsed = reviewPoints10Schema.safeParse({ points: points.trim() === '' ? NaN : Number(points), reason });
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (submitting.current || !parsed.success) return;
    submitting.current = true; setBusy(true);
    try {
      await api(`/api/tasks/${task.id}/review`, { method: 'PUT', body: { score: fromPoints10Input(parsed.data.points), reason: parsed.data.reason } });
      await onDone();
    } catch (failure) {
      setError(failure instanceof ApiError && failure.code === 'VALIDATION' ? '请填写 0–10 的分数（最多 1 位小数）和复核理由' : '复核失败，请稍后重试');
    } finally { submitting.current = false; setBusy(false); }
  }
  return (
    <form className="row-actions" onSubmit={submit} style={{ flexWrap: 'wrap' }}>
      <input className="input" style={{ width: 84 }} aria-label="复核分" inputMode="decimal" placeholder="0–10" value={points} onChange={event => setPoints(event.target.value)} />
      <input className="input" style={{ width: 180 }} aria-label="复核理由" placeholder="复核理由" value={reason} onChange={event => setReason(event.target.value)} />
      <button className="btn sm solid" type="submit" disabled={busy || !parsed.success}>保存</button>
      <button className="btn sm" type="button" disabled={busy} onClick={onCancel}>取消</button>
      {!error && points.trim() !== '' && !scoreValid && <span className="field-error" role="status">分数须为 0–10 的数值（最多 1 位小数）</span>}
      {error && <span className="field-error" role="alert">{error}</span>}
    </form>
  );
}
