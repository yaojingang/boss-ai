import { useEffect, useRef, useState } from 'react';
import './digest-sync.css';

export type SyncStepKey = 'collect' | 'fetch' | 'generate';
export type SyncStepStatus = 'pending' | 'active' | 'done' | 'skipped' | 'error';
export type SyncRunStatus = 'running' | 'done' | 'warning' | 'error';

export interface SyncStepState {
  readonly key: SyncStepKey;
  readonly index: string;
  readonly title: string;
  readonly status: SyncStepStatus;
  readonly detail: string;
  readonly meta?: string | null;
}

export interface SyncLogEntry {
  readonly id: number;
  readonly time: string;
  readonly text: string;
  readonly tone?: 'info' | 'done' | 'warning' | 'error';
}

export interface SyncProgressState {
  readonly runId: number;
  readonly status: SyncRunStatus;
  readonly activeStep: SyncStepKey | null;
  readonly headline: string;
  readonly subtext: string;
  readonly startedAt: number;
  readonly finishedAt: number | null;
  readonly stepStartedAt: number;
  readonly basePercent: number;
  readonly capPercent: number;
  readonly steps: readonly SyncStepState[];
  readonly logs: readonly SyncLogEntry[];
  readonly warning?: string | null;
  readonly error?: string | null;
  readonly summaryNote?: string | null;
}

const STEP_LABEL: Record<SyncStepStatus, string> = {
  pending: '等待中',
  active: '进行中',
  done: '已完成',
  skipped: '已跳过',
  error: '异常',
};

const STATUS_BADGE: Record<SyncRunStatus, { tone: string; text: string }> = {
  running: { tone: 'blue', text: '同步进行中' },
  done: { tone: 'green', text: '同步已完成' },
  warning: { tone: 'amber', text: '部分数据待重试' },
  error: { tone: 'red', text: '同步异常' },
};

export function clockStamp(now = new Date()): string {
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
}

export function createInitialSyncProgress(runId: number, includeCollect: boolean, nowMs = Date.now()): SyncProgressState {
  const stamp = clockStamp(new Date(nowMs));
  return {
    runId,
    status: 'running',
    activeStep: includeCollect ? 'collect' : 'fetch',
    headline: includeCollect ? '正在采集并上传本机 AI 日志' : '正在拉取最新用量与日报数据',
    subtext: includeCollect
      ? '扫描 Codex、Claude Code、Antigravity、Gemini、Cursor、WorkBuddy 等主流 AI 工作台本机增量会话并校验项目范围…'
      : '正在从服务端获取目标日期的最新用量统计与会话记录…',
    startedAt: nowMs,
    finishedAt: null,
    stepStartedAt: nowMs,
    basePercent: includeCollect ? 8 : 18,
    capPercent: includeCollect ? 38 : 56,
    steps: [
      {
        key: 'collect',
        index: '01',
        title: '本机日志采集',
        status: includeCollect ? 'active' : 'skipped',
        detail: includeCollect ? '扫描本机增量日志并上传会话与用量记录' : '当前为他人或远程视图，直接读取云端数据',
        meta: includeCollect ? null : '跳过本机扫描',
      },
      {
        key: 'fetch',
        index: '02',
        title: '拉取最新快照',
        status: includeCollect ? 'pending' : 'active',
        detail: '获取所选日期的 Token 构成、项目分布与日报状态',
        meta: null,
      },
      {
        key: 'generate',
        index: '03',
        title: '任务与日报更新',
        status: 'pending',
        detail: '识别最新任务、评估价值分并生成今日摘要与 ToDo',
        meta: null,
      },
    ],
    logs: [
      {
        id: 1,
        time: stamp,
        text: includeCollect ? '开始扫描本机采集器日志并同步至服务端' : '跳过本机采集，开始拉取最新日报快照',
        tone: 'info',
      },
    ],
    warning: null,
    error: null,
    summaryNote: null,
  };
}

/** 计算任意时刻的实时进度百分比：完成定格 100%，异常按原阶段曲线定格在失败瞬间，既不倒退也不突跳。 */
export function computeSyncPercent(progress: SyncProgressState, endMs: number): number {
  if (progress.status === 'done' || progress.status === 'warning') return 100;
  const stepElapsed = Math.max(0, endMs - progress.stepStartedAt);
  const inGenerate = progress.activeStep === 'generate'
    || progress.steps.some(step => step.key === 'generate' && (step.status === 'active' || step.status === 'error'));
  const tau = inGenerate ? 4200 : 1800;
  const eased = progress.basePercent + (progress.capPercent - progress.basePercent) * (1 - Math.exp(-stepElapsed / tau));
  const bounded = Math.min(progress.capPercent, Math.max(progress.basePercent, Math.round(eased)));
  return progress.status === 'error' ? Math.max(bounded, 12) : bounded;
}

/** 根据当前阶段与已耗时计算平滑实时进度百分比（仅在可见且运行中时定时刷新，避免关闭弹窗后空转）。 */
export function useLiveSyncMetrics(progress: SyncProgressState | null, active = true) {
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    if (!active || !progress || progress.status !== 'running') return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 120);
    return () => window.clearInterval(timer);
  }, [active, progress?.runId, progress?.status]);

  if (!progress) return { percent: 0, elapsedText: '0.0s' };
  const endMs = progress.finishedAt ?? Math.max(nowMs, progress.startedAt);
  const elapsedSeconds = Math.max(0, (endMs - progress.startedAt) / 1000);
  const elapsedText = `${elapsedSeconds.toFixed(1)}s`;
  return { percent: computeSyncPercent(progress, endMs), elapsedText };
}

function StepIcon({ status, index }: { status: SyncStepStatus; index: string }) {
  if (status === 'done') {
    return (
      <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={2.1} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M3.5 8.5 6.5 11.5 12.5 4.5" />
      </svg>
    );
  }
  if (status === 'active') {
    return (
      <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" aria-hidden="true">
        <path d="M8 2.2a5.8 5.8 0 1 1-4.9 2.7" />
      </svg>
    );
  }
  if (status === 'error') {
    return (
      <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" aria-hidden="true">
        <path d="M8 4.5v4.3M8 11.5h.01" />
      </svg>
    );
  }
  return <>{index}</>;
}

function OrbitCenterIcon({ status }: { status: SyncRunStatus }) {
  if (status === 'done') {
    return (
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.4} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M5 13l4 4L19 7" />
      </svg>
    );
  }
  if (status === 'error' || status === 'warning') {
    return (
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M12 8v5M12 16.5h.01" />
      </svg>
    );
  }
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M20 7v5h-5M4 17v-5h5M5.5 8a7 7 0 0 1 11.6-2L20 9M4 15l2.9 3A7 7 0 0 0 18.5 16" />
    </svg>
  );
}

export function DigestSyncModal({
  open,
  progress,
  contextLabel,
  onClose,
  onRetry,
}: {
  open: boolean;
  progress: SyncProgressState | null;
  contextLabel: string;
  onClose: () => void;
  onRetry: () => void;
}) {
  const visible = open && progress !== null;
  const { percent, elapsedText } = useLiveSyncMetrics(progress, visible);
  const dialogRef = useRef<HTMLDivElement>(null);
  const feedListRef = useRef<HTMLUListElement>(null);

  useEffect(() => {
    if (!visible) return;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    dialogRef.current?.focus();
    const handleKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
      }
    };
    document.addEventListener('keydown', handleKey);
    return () => {
      document.removeEventListener('keydown', handleKey);
      document.body.style.overflow = previousOverflow;
    };
  }, [visible, onClose]);

  useEffect(() => {
    if (!visible) return;
    const list = feedListRef.current;
    if (list) list.scrollTop = list.scrollHeight;
  }, [visible, progress?.logs.length]);

  if (!visible || !progress) return null;

  const badge = STATUS_BADGE[progress.status];
  const radius = 31;
  const circumference = 2 * Math.PI * radius;
  const strokeOffset = circumference * (1 - percent / 100);
  const strokeColor = progress.status === 'done'
    ? '#0e9f6e'
    : progress.status === 'warning'
      ? '#b7791f'
      : progress.status === 'error'
        ? '#f04452'
        : '#0f62fe';

  return (
    <div
      className="sync-modal-backdrop"
      onMouseDown={event => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        className="sync-modal"
        role="dialog"
        aria-modal="true"
        aria-label="数据实时同步进度"
        data-status={progress.status}
      >
        <div className="sync-modal-accent" aria-hidden="true" />
        <div className="sync-modal-head">
          <div className="sync-modal-title-group">
            <h3>实时数据同步</h3>
            <span className={`bd ${badge.tone}`}>{badge.text}</span>
            <span className="sync-modal-context">{contextLabel}</span>
          </div>
          <button
            className="sync-modal-close"
            type="button"
            aria-label="关闭同步窗口"
            title={progress.status === 'running' ? '关闭弹窗并在后台继续同步' : '关闭弹窗'}
            onClick={onClose}
          >
            <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" aria-hidden="true">
              <path d="M5 5l10 10M15 5 5 15" />
            </svg>
          </button>
        </div>

        <div className="sync-modal-body">
          <div className="sync-hero">
            <div className="sync-orbit" aria-hidden="true">
              {progress.status === 'running' && <span className="sync-orbit-pulse" />}
              <svg className="sync-orbit-svg" viewBox="0 0 76 76">
                <circle
                  className={progress.status === 'running' ? 'sync-orbit-dashed' : undefined}
                  cx="38"
                  cy="38"
                  r="35"
                  fill="none"
                  stroke="rgba(15, 98, 254, 0.16)"
                  strokeWidth="1.5"
                  strokeDasharray="4 5"
                />
                <circle cx="38" cy="38" r={radius} fill="none" stroke="rgba(15, 23, 42, 0.08)" strokeWidth="4" />
                <circle
                  className="sync-orbit-arc"
                  cx="38"
                  cy="38"
                  r={radius}
                  fill="none"
                  stroke={strokeColor}
                  strokeWidth="4"
                  strokeLinecap="round"
                  strokeDasharray={circumference}
                  strokeDashoffset={strokeOffset}
                />
              </svg>
              <span className={`sync-orbit-core${progress.status === 'running' ? ' is-spinning' : ''}`}>
                <OrbitCenterIcon status={progress.status} />
              </span>
            </div>

            <div className="sync-hero-main">
              <div className="sync-hero-heading">{progress.headline}</div>
              <div className="sync-hero-sub">{progress.subtext}</div>
              <div
                className="sync-bar-track"
                role="progressbar"
                aria-label="同步进度"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={percent}
              >
                <div
                  className={`sync-bar-fill${progress.status === 'running' ? ' is-active' : ''}`}
                  style={{ width: `${percent}%` }}
                />
              </div>
            </div>

            <div className="sync-hero-stats">
              <span className="sync-percent">{percent}%</span>
              <span className="sync-elapsed">已耗时 {elapsedText}</span>
            </div>
          </div>

          <div className="sync-steps">
            {progress.steps.map(step => (
              <div className="sync-step" key={step.key} data-state={step.status}>
                <div className="sync-step-head">
                  <div className="sync-step-id">
                    <span className="sync-step-badge"><StepIcon status={step.status} index={step.index} /></span>
                    <span className="sync-step-title">{step.title}</span>
                  </div>
                  <span className="sync-step-state-tag">{STEP_LABEL[step.status]}</span>
                </div>
                <div className="sync-step-detail">{step.detail}</div>
                {step.meta && <div className="sync-step-meta">{step.meta}</div>}
              </div>
            ))}
          </div>

          {progress.error && <div className="sync-modal-error">{progress.error}</div>}
          {!progress.error && progress.warning && <div className="sync-modal-warning">{progress.warning}</div>}

          <div className="sync-feed">
            <div className="sync-feed-head">
              <span>实时同步记录</span>
              {progress.status === 'running' && (
                <span className="sync-live-pill"><i className="sync-live-dot" aria-hidden="true" />实时更新中</span>
              )}
            </div>
            <ul className="sync-feed-list" ref={feedListRef}>
              {progress.logs.map(entry => (
                <li key={entry.id} data-tone={entry.tone ?? 'info'}>
                  <span className="sync-feed-time">{entry.time}</span>
                  <span>{entry.text}</span>
                </li>
              ))}
            </ul>
          </div>
        </div>

        <div className="sync-modal-foot">
          <span className="sync-modal-hint">
            {progress.status === 'running'
              ? '关闭窗口不会中断任务，系统将在后台异步完成同步并自动刷新日报'
              : progress.status === 'error'
                ? '已保留当前页面内容，可直接重试或关闭窗口'
                : progress.summaryNote ?? '当前日报与统计指标已更新为最新数据'}
          </span>
          <div className="sync-modal-actions">
            {progress.status === 'running' && (
              <button className="btn primary" type="button" onClick={onClose}>后台同步</button>
            )}
            {progress.status === 'error' && (
              <>
                <button className="btn" type="button" onClick={onClose}>关闭</button>
                <button className="btn solid" type="button" onClick={onRetry}>重试同步</button>
              </>
            )}
            {(progress.status === 'done' || progress.status === 'warning') && (
              <button className="btn solid" type="button" onClick={onClose}>完成</button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

/** 弹窗关闭后、后台仍在异步同步时显示的紧凑实时进度条，可随时重新展开宽屏弹窗。 */
export function DigestAsyncSyncBar({
  progress,
  onOpen,
}: {
  progress: SyncProgressState;
  onOpen: () => void;
}) {
  const { percent, elapsedText } = useLiveSyncMetrics(progress);
  return (
    <div className="sync-async-bar" aria-live="polite">
      <div className="sync-async-left">
        <span className="sync-async-spinner" aria-hidden="true">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
            <path d="M20 7v5h-5M4 17v-5h5M5.5 8a7 7 0 0 1 11.6-2L20 9M4 15l2.9 3A7 7 0 0 0 18.5 16" />
          </svg>
        </span>
        <div className="sync-async-text">
          <strong>后台异步同步中 · {progress.headline}</strong>
          <small>已耗时 {elapsedText} · 完成后将自动更新当前页面数据</small>
        </div>
      </div>
      <div className="sync-async-progress">
        <div className="sync-bar-track" aria-hidden="true">
          <div className="sync-bar-fill is-active" style={{ width: `${percent}%` }} />
        </div>
        <b>{percent}%</b>
      </div>
      <button className="btn sm primary" type="button" onClick={onOpen}>展开进度</button>
    </div>
  );
}
