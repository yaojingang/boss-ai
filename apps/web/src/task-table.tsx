import type { TaskEvidence } from '../../../packages/contracts/src/evidence.js';
import type { OutputLink } from '../../../packages/contracts/src/skills.js';
import { Fragment, useRef, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { reviewSchema } from '../../../packages/contracts/src/tasks.js';
import { ReviewHistory } from './review-history.js';
import { api, ApiError } from './api.js';
import { shortDate, tokens } from './format.js';

export interface TaskView {
  id: string; date: string; member: { id: string; name: string }; title: string; project: string; type: string | null; status: 'done' | 'doing';
  tokens: number; cost: number; sessions: number; score: number | null; grade: 'A' | 'B' | 'C' | 'D' | null; reason: string | null;
  reviewed: boolean; private: boolean; edited: boolean; evidence?: TaskEvidence; outputs?: readonly OutputLink[];
}

const TYPE_TONE = (type: string | null) => (!type ? 'gray' : type.includes('客户') || type === '商机' ? 'green' : type.includes('个人') ? 'gray' : 'purple');

/** 任务价值表：与原型同列；本人可标记私人事务，复核人可修改评分。 */
export function TaskTable({ title, tasks, showDay = false, showMember = false, canReview = false, ownerId, onChanged, hiddenPrivate = 0, choosePrivate = false, paging }: {
  title: string; tasks: readonly TaskView[]; showDay?: boolean; showMember?: boolean; canReview?: boolean; ownerId?: string | null;
  onChanged: () => void | Promise<void>; hiddenPrivate?: number; choosePrivate?: boolean;
  paging?: { total: number; more: boolean; busy: boolean; load: () => void };
}) {
  const [reviewing, setReviewing] = useState<string | null>(null);
  const [history, setHistory] = useState<string | null>(null);
  const columns = 7 + (choosePrivate ? 1 : 0) + (showDay ? 1 : 0) + (showMember ? 1 : 0);
  const [limit, setLimit] = useState(50);
  return (
    <section className="panel">
      <div className="panel-head">
        <h3>{title}<span className="count">{paging?.total ?? tasks.length}</span></h3>
        <Link className="link" to="/model">评估模型 ↗</Link>
      </div>
      <div className="table-wrap">
        <table>
          <thead><tr>
            {choosePrivate && <th>私人</th>}
            {showDay && <th>日期</th>}{showMember && <th>成员</th>}
            <th>任务</th><th>类型</th><th>状态</th><th className="r">Token</th><th className="r">价值</th><th>评估依据</th><th>产出证据</th>
          </tr></thead>
          <tbody>
            {(paging ? tasks : tasks.slice(0, limit)).map(task => {
              const reviewable = canReview && task.member.id !== ownerId && task.score !== null;
              return (
              <Fragment key={task.id}>
              <tr>
                {choosePrivate && (
                  <td>{task.member.id === ownerId && (
                    <input type="checkbox" aria-label={`私人事务：${task.title}`} checked={task.private} onChange={async event => {
                      await api(`/api/tasks/${task.id}`, { method: 'PATCH', body: { private: event.target.checked } });
                      await onChanged();
                    }} />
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
                    <span className="num">{task.score}</span><span className={`grade ${task.grade}`}>{task.grade}</span>
                    {reviewable && reviewing !== task.id && <button className="link" type="button" aria-label={`复核：${task.title}`} onClick={() => { setReviewing(task.id); setHistory(null); }}>复核</button>}
                  </div>}
                </td>
                <td style={{ minWidth: 260, color: 'var(--sub)', fontSize: 12 }}>{task.reason ?? '—'}{task.reviewed && <span className="bd blue" style={{ marginLeft: 6 }}>已复核</span>}{task.reviewed && <button className="link" type="button" style={{ marginLeft: 8 }} aria-label={`复核记录：${task.title}`} aria-expanded={history === task.id} onClick={() => { setHistory(current => current === task.id ? null : task.id); setReviewing(null); }}>复核记录</button>}</td>
                <td className="num" style={{ whiteSpace: 'nowrap', color: 'var(--sub)', fontSize: 12 }}>{task.evidence && task.evidence.items.length ? <div style={{ display: 'grid', gap: 4 }}>
                  <span>{task.evidence.commits} 次提交 · {task.evidence.pullRequests} 条 PR{task.evidence.items.some(e=>!['commit','pr'].includes(e.kind))?` · ${task.evidence.items.filter(e=>!['commit','pr'].includes(e.kind)).length} 条业务产出`:''}</span>
                  {task.evidence.items.map(item => <a className="link" key={item.id} href={item.url} target="_blank" rel="noopener noreferrer" title={item.title}>{item.title}</a>)}
                </div> : !task.outputs?.length&&<>{task.sessions} 个会话</>}
                  {!!task.outputs?.length&&<div style={{display:'grid',gap:4}}><span>{task.outputs.length} 个产出</span>{task.outputs.map((item,index)=><a className="link" key={index} href={item.url} target="_blank" rel="noopener noreferrer">{item.title}</a>)}</div>}
                </td>
              </tr>
              {history === task.id && <tr className="review-row"><td colSpan={columns}><ReviewHistory taskId={task.id} /></td></tr>}
              {reviewing === task.id && (
                <tr className="review-row">
                  <td colSpan={columns}>
                    <ReviewForm task={task} onDone={async () => { setReviewing(null); await onChanged(); }} onCancel={() => setReviewing(null)} />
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

function ReviewForm({ task, onDone, onCancel }: { task: TaskView; onDone: () => Promise<void>; onCancel: () => void }) {
  const [score, setScore] = useState(String(task.score ?? ''));
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submitting = useRef(false);
  const parsed = reviewSchema.safeParse({ score: score.trim() === '' ? NaN : Number(score), reason });
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (submitting.current || !parsed.success) return;
    submitting.current = true; setBusy(true);
    try {
      await api(`/api/tasks/${task.id}/review`, { method: 'PUT', body: parsed.data });
      await onDone();
    } catch (failure) {
      setError(failure instanceof ApiError && failure.code === 'VALIDATION' ? '请填写 0–100 的分数和复核理由' : '复核失败，请稍后重试');
    } finally { submitting.current = false; setBusy(false); }
  }
  return (
    <form className="row-actions" onSubmit={submit} style={{ flexWrap: 'wrap' }}>
      <input className="input" style={{ width: 72 }} aria-label="复核分" inputMode="numeric" value={score} onChange={event => setScore(event.target.value)} />
      <input className="input" style={{ width: 180 }} aria-label="复核理由" placeholder="复核理由" value={reason} onChange={event => setReason(event.target.value)} />
      <button className="btn sm solid" type="submit" disabled={busy || !parsed.success}>保存</button>
      <button className="btn sm" type="button" disabled={busy} onClick={onCancel}>取消</button>
      {error && <span className="field-error" role="alert">{error}</span>}
    </form>
  );
}
