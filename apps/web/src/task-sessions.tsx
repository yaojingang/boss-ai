import { useCallback, useEffect, useRef, useState } from 'react';
import { labelOfTool } from '../../../packages/contracts/src/collector.js';
import type { Dimensions } from '../../../packages/contracts/src/tasks.js';
import { api } from './api.js';
import { points10, shanghaiTime, tokens, yuan } from './format.js';

interface TaskSessionItem {
  id: string;
  tool: string;
  externalId: string;
  parentExternalId: string | null;
  project: string;
  turns: number;
  startedAt: string;
  endedAt: string;
  tokens: number;
  cost: number;
  taskSummary: string | null;
  promptSummary: string | null;
  taskStatus: 'done' | 'doing' | null;
  nextSteps: string[];
}

interface TaskSessionsResponse {
  taskId: string;
  promptVisible: boolean;
  items: TaskSessionItem[];
}

const DIM_LABELS: readonly (readonly [keyof Dimensions, string])[] = [
  ['business', '商业关联'],
  ['completion', '产出完成度'],
  ['reuse', '复用与资产'],
  ['strategy', '战略契合'],
  ['efficiency', 'Token 效率'],
];

/** 任务详情下钻面板：展示五维价值拆解（10 分制）与关联的 AI 对话日志明细。 */
export function TaskSessionsPanel({
  taskId,
  dimensions,
  reason,
}: {
  taskId: string;
  dimensions?: Dimensions | null | undefined;
  reason?: string | null | undefined;
}) {
  const [data, setData] = useState<TaskSessionsResponse | null>(null);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState(false);
  const request = useRef(0);

  const load = useCallback(async () => {
    const id = ++request.current;
    setData(null);
    setBusy(true);
    setError(false);
    try {
      const response = await api<TaskSessionsResponse>(`/api/tasks/${taskId}/sessions`);
      if (id === request.current) setData(response);
    } catch {
      if (id === request.current) setError(true);
    } finally {
      if (id === request.current) setBusy(false);
    }
  }, [taskId]);

  useEffect(() => {
    void load();
    return () => { request.current += 1; };
  }, [load]);

  return (
    <div className="task-session-box" aria-label="任务日志与价值详情">
      {dimensions && (
        <div className="task-dim-section">
          <div className="task-detail-label">价值五维评分（满分 10）{reason ? <span className="muted"> · {reason}</span> : null}</div>
          <div className="task-dim-grid">
            {DIM_LABELS.map(([key, label]) => (
              <div className="task-dim-item" key={key}>
                <div className="task-dim-head"><span>{label}</span><b className="num">{points10(dimensions[key])}</b></div>
                <div className="prog"><i style={{ width: `${Math.max(0, Math.min(100, dimensions[key]))}%` }} /></div>
              </div>
            ))}
          </div>
        </div>
      )}
      <div className="task-detail-label">关联 AI 对话日志{data ? <span className="muted"> · {data.items.length} 个会话</span> : null}</div>
      {error && (
        <div className="field-error" role="alert">
          会话日志加载失败 <button className="link" type="button" onClick={() => void load()}>重试</button>
        </div>
      )}
      {busy && <div className="muted" aria-busy="true">加载会话明细中…</div>}
      {!busy && !error && data && data.items.length === 0 && <div className="muted">该任务无关联采集会话（可能为主动汇报任务）</div>}
      {!busy && !error && data && data.items.length > 0 && (
        <ul className="task-session-list">
          {data.items.map(item => {
            const startLabel = shanghaiTime(item.startedAt);
            const endLabel = shanghaiTime(item.endedAt);
            const sameDay = startLabel.slice(0, 5) === endLabel.slice(0, 5);
            const steps = Array.isArray(item.nextSteps) ? item.nextSteps : [];
            return (
            <li key={item.id} className="task-session-row">
              <div className="task-session-meta">
                <span className="bd blue">{labelOfTool(item.tool)}</span>
                {item.parentExternalId && <span className="bd purple">子 Agent</span>}
                <span className="num muted">{startLabel} – {sameDay && endLabel.length > 6 ? endLabel.slice(6) : endLabel}</span>
                <span className="num muted">{item.turns} 轮 · {tokens(item.tokens)} · {yuan(item.cost)}</span>
              </div>
              <div className="task-session-text">
                {item.taskSummary
                  ? <div><strong>对话总结：</strong>{item.taskSummary}</div>
                  : null}
                {item.promptSummary
                  ? <div className="muted">首条指令：{item.promptSummary}</div>
                  : !item.taskSummary ? <div className="muted">{item.parentExternalId ? '子 Agent 协作线程' : data.promptVisible ? '无指令摘要' : '指令摘要已隐藏'}</div> : null}
                {steps.length > 0 && (
                  <div className="muted">后续建议：{steps.join('；')}</div>
                )}
              </div>
            </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
