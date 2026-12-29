import { costCaption,type CostBasis } from '../../../packages/contracts/src/pricing.js';
import { colorOfTool, labelOfTool, USAGE_TOOLS } from '../../../packages/contracts/src/collector.js';
import { isWorkScoredTask } from '../../../packages/contracts/src/tasks.js';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { api, ApiError } from './api.js';
import { can, hasRole, useAuth } from './auth.js';
import { percent, points10, pointsSum10, shanghaiTime, shortDate, tokens, yuan } from './format.js';
import { TokenValue } from './token-value.js';
import { Icon } from './icons.js';
import type { PushSchedule } from './dashboard-data.js';
import { ReviewForm, TaskTable, TYPE_TONE, type TaskView } from './task-table.js';
import { ReviewHistory } from './review-history.js';
import { TaskSessionsPanel } from './task-sessions.js';
import {
  clockStamp,
  createInitialSyncProgress,
  DigestAsyncSyncBar,
  DigestSyncModal,
  type SyncLogEntry,
  type SyncProgressState,
  type SyncStepKey,
  type SyncStepState,
} from './digest-sync-modal.js';

interface TodoItem { text: string; tag: string }
interface Todo { done: TodoItem[]; doing: TodoItem[]; next: TodoItem[] }
interface MonthWorkSummary {
  month: string;
  from: string;
  to: string;
  effectiveDays: number;
  activeDays: number;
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
  byProject: { project: string; count: number; doneCount: number; doneScoreSum: number; doneScoreSum10: number; tokens: number }[];
  byType: { type: string | null; count: number; doneCount: number; doneScoreSum: number; doneScoreSum10: number; tokens: number }[];
}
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
  monthSummary?: MonthWorkSummary;
  usage: {
    price?:CostBasis;
    input: number; output: number; cacheRead: number; cacheWrite: number; total: number; cost: number; codex: number; claudeCode: number; api?: number;
    tools?: Partial<Record<string, number>>;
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
  const autoCloseTimer = useRef<number | null>(null);
  const [phase, setPhase] = useState<'collecting' | 'generating' | null>(null);
  const [syncProgress, setSyncProgress] = useState<SyncProgressState | null>(null);
  const [syncModalOpen, setSyncModalOpen] = useState(false);
  const [editing, setEditing] = useState<Todo | null>(null);
  const [choosePrivate, setChoosePrivate] = useState(false);
  const [logMode, setLogMode] = useState<'project' | 'type' | 'table'>('project');

  const clearAutoClose = useCallback(() => {
    if (autoCloseTimer.current !== null) {
      window.clearTimeout(autoCloseTimer.current);
      autoCloseTimer.current = null;
    }
  }, []);

  const updateSync = useCallback((id: number, updater: (current: SyncProgressState) => SyncProgressState) => {
    setSyncProgress(current => (current && current.runId === id ? updater(current) : current));
  }, []);

  const patchStep = (steps: readonly SyncStepState[], key: SyncStepKey, patch: Partial<SyncStepState>): SyncStepState[] => (
    steps.map(step => (step.key === key ? { ...step, ...patch } : step))
  );

  const appendLog = (logs: readonly SyncLogEntry[], text: string, tone: SyncLogEntry['tone'] = 'info'): SyncLogEntry[] => (
    [...logs, { id: logs.length + 1, time: clockStamp(), text, tone }]
  );

  const query = new URLSearchParams({ ...(date ? { date } : {}), ...(member ? { member } : {}) }).toString();
  const load = useCallback(async (refresh = false) => {
    if (refresh && refreshing.current) return;
    clearAutoClose();
    const id = ++requestId.current;
    refreshing.current = refresh;
    setLoading(true);
    setPhase(null);
    setRefreshed(false);
    setError(null);
    const includeCollect = refresh && targetMember === me.member.id && window.location.protocol === 'http:'
      && ['localhost', '127.0.0.1', '[::1]', '::1'].includes(window.location.hostname);
    if (refresh) {
      setSyncProgress(createInitialSyncProgress(id, includeCollect));
      setSyncModalOpen(true);
    } else {
      setSyncProgress(null);
      setSyncModalOpen(false);
    }
    let collecting = false;
    let failedStep: SyncStepKey = includeCollect ? 'collect' : 'fetch';
    let received: DigestView | null = null;
    let warning: string | null = null;
    try {
      if (includeCollect) {
        collecting = true;
        failedStep = 'collect';
        setPhase('collecting');
        const result = await api<{ sessions?: number; usageRows?: number; rejected: number }>('/api/collector/sync', { method: 'POST' });
        if (id !== requestId.current) return;
        collecting = false;
        const hasCounts = typeof result.sessions === 'number' || typeof result.usageRows === 'number';
        const sessionsCount = result.sessions ?? 0;
        const usageRowsCount = result.usageRows ?? 0;
        const collectMeta = hasCounts
          ? sessionsCount === 0 && usageRowsCount === 0 && result.rejected === 0
            ? '本机无新增日志'
            : `${sessionsCount} 个会话 · ${usageRowsCount} 条用量${result.rejected > 0 ? ` · ${result.rejected} 条失败` : ''}`
          : result.rejected > 0 ? `部分记录失败（${result.rejected} 条）` : '本机日志已同步';
        if (result.rejected > 0) warning = '部分日志同步失败，已更新成功上传的数据，请重试';
        const nowMs = Date.now();
        updateSync(id, current => ({
          ...current,
          activeStep: 'fetch',
          headline: '正在拉取最新用量与日报快照',
          subtext: '本机采集已完成，正在从服务端同步当前日期的 Token、会话与任务状态…',
          stepStartedAt: nowMs,
          basePercent: 42,
          capPercent: 62,
          warning,
          steps: patchStep(
            patchStep(current.steps, 'collect', {
              status: 'done',
              detail: result.rejected > 0 ? '已完成上传，但存在部分被拒记录' : '已完成本机增量日志扫描与上传',
              meta: collectMeta,
            }),
            'fetch',
            { status: 'active' },
          ),
          logs: appendLog(
            current.logs,
            result.rejected > 0 ? '本机日志同步完成，部分记录被拒待重试' : '本机日志采集与上传已完成',
            result.rejected > 0 ? 'warning' : 'done',
          ),
        }));
      }
      setPhase(null);
      failedStep = 'fetch';
      let data = await api<DigestView>(`/api/digests${query ? `?${query}` : ''}`);
      if (id !== requestId.current) return;
      if (refresh && data.member.id !== targetMember) {
        const message = '登录账号已变更，请刷新页面后重试';
        const stepDetail = '当前登录账号与目标日报不一致，已中止后续更新';
        setError(message);
        updateSync(id, current => ({
          ...current,
          status: 'error',
          activeStep: null,
          headline: '同步未完成',
          subtext: '检测到当前登录账号与查看目标不一致，已中止后续日报更新。',
          finishedAt: Date.now(),
          error: message,
          steps: patchStep(current.steps, 'fetch', { status: 'error', detail: stepDetail, meta: '账号状态变更' }),
          logs: appendLog(current.logs, stepDetail, 'error'),
        }));
        return;
      }
      received = data;
      const snapshotMeta = `${data.usage.sessions} 会话 · ${tokens(data.usage.total)} Token`;
      const shouldGenerate = refresh && (data.canEdit || data.canReview) && data.digest?.status !== 'confirmed';
      if (shouldGenerate) {
        failedStep = 'generate';
        setPhase('generating');
        const nowMs = Date.now();
        updateSync(id, current => ({
          ...current,
          activeStep: 'generate',
          headline: '正在识别任务价值并更新日报',
          subtext: '已拉取最新用量快照，正在聚合任务、评估价值分并生成今日摘要与极简 ToDo…',
          stepStartedAt: nowMs,
          basePercent: 66,
          capPercent: 96,
          steps: patchStep(
            patchStep(current.steps, 'fetch', {
              status: 'done',
              detail: `已获取 ${dayLabel(data.date)} 最新用量与会话快照`,
              meta: snapshotMeta,
            }),
            'generate',
            { status: 'active' },
          ),
          logs: appendLog(current.logs, `快照拉取完成（${snapshotMeta}），开始更新任务与日报`, 'info'),
        }));
        data = await api<DigestView>('/api/digests/generate', { method: 'POST', body: { date: data.date, memberId: targetMember } });
      }
      if (id !== requestId.current) return;
      setView(data);
      setError(warning);
      setRefreshed(refresh);
      if (refresh) {
        const confirmed = data.digest?.status === 'confirmed';
        const finalStatus = warning ? 'warning' : 'done';
        const generateStepPatch: Partial<SyncStepState> = shouldGenerate
          ? {
            status: 'done',
            detail: confirmed ? '日报已被确认，已保留确认内容' : '已完成任务评估、摘要与 ToDo 更新',
            meta: confirmed ? '已保留确认日报' : `${data.tasks.length} 项任务 · ${data.digest?.source === 'llm' ? '模型生成' : '规则生成'}`,
          }
          : {
            status: 'skipped',
            detail: confirmed ? '日报已确认，已跳过重新生成以保留锁定内容' : '当前为只读视图，已完成最新数据刷新',
            meta: confirmed ? '已保留确认日报' : '只读刷新',
          };
        updateSync(id, current => ({
          ...current,
          status: finalStatus,
          activeStep: null,
          headline: warning ? '同步已完成（部分日志待重试）' : '数据同步已完成',
          subtext: confirmed
            ? '最新用量已刷新，已保留员工确认后的日报内容。'
            : `已更新 ${data.tasks.length} 项任务与最新日报摘要，页面数据已实时同步。`,
          finishedAt: Date.now(),
          basePercent: 100,
          capPercent: 100,
          warning,
          summaryNote: warning
            ? '已更新成功上传的数据，部分日志可稍后重试'
            : confirmed
              ? '最新用量已同步，已保留确认后的日报内容'
              : '页面指标、摘要与任务列表均已同步至最新',
          steps: patchStep(
            patchStep(current.steps, 'fetch', {
              status: 'done',
              detail: `已获取 ${dayLabel(data.date)} 最新用量与会话快照`,
              meta: `${data.usage.sessions} 会话 · ${tokens(data.usage.total)} Token`,
            }),
            'generate',
            generateStepPatch,
          ),
          logs: appendLog(
            current.logs,
            confirmed
              ? '同步完成：用量已刷新，已保留确认日报'
              : `同步完成：当前共 ${data.tasks.length} 项任务，页面数据已更新`,
            warning ? 'warning' : 'done',
          ),
        }));
        if (!warning) {
          autoCloseTimer.current = window.setTimeout(() => {
            if (id === requestId.current) setSyncModalOpen(false);
          }, 900);
        }
      }
    } catch (problem) {
      if (id !== requestId.current) return;
      if (received) setView(received);
      const code = problem instanceof ApiError ? problem.code : '';
      const message = code === 'RATE_LIMITED' ? collecting ? '采集过于频繁，请稍后再试' : '生成过于频繁，请稍后再试'
        : collecting ? code === 'LOCAL_COLLECTOR_NOT_CONFIGURED' ? '本机采集未启用，请先配置并配对采集器'
          : code === 'LOCAL_COLLECTOR_BUSY' ? '采集器正在同步，请稍后重试'
            : code === 'NOT_FOUND' ? '当前账号未绑定本机采集器，请使用绑定账号登录' : '日志同步失败，请稍后重试'
          : refresh ? '刷新失败，请重试' : '日报加载失败，请稍后重试';
      setError(message);
      if (refresh) {
        const failedStepDetail = failedStep === 'collect'
          ? '本机采集或上传阶段中断，未覆盖现有数据'
          : failedStep === 'fetch'
            ? '读取最新日报快照时发生异常'
            : '更新任务评估与日报摘要时发生异常';
        updateSync(id, current => ({
          ...current,
          status: 'error',
          activeStep: null,
          headline: '同步未完成',
          subtext: received ? '最新用量快照已拉取并保留，但后续更新步骤未能完成。' : '本次同步在执行过程中遇到异常，已保留页面原有内容。',
          finishedAt: Date.now(),
          error: message,
          steps: patchStep(current.steps, failedStep, {
            status: 'error',
            detail: failedStepDetail,
            meta: failedStep === 'collect' ? '本机采集失败' : failedStep === 'fetch' ? '快照读取失败' : '日报更新失败',
          }),
          logs: appendLog(current.logs, failedStepDetail, 'error'),
        }));
      }
    } finally {
      if (id === requestId.current) {
        refreshing.current = false;
        setPhase(null);
        setLoading(false);
      }
    }
  }, [query, targetMember, me.member.id, clearAutoClose, updateSync]);

  useEffect(() => {
    setEditing(null);
    setChoosePrivate(false);
    void load();
    return () => {
      clearAutoClose();
      requestId.current += 1;
    };
  }, [load, clearAutoClose]);

  const closeSyncModal = useCallback(() => {
    clearAutoClose();
    setSyncModalOpen(false);
  }, [clearAutoClose]);

  const retrySyncModal = useCallback(() => {
    if (editing !== null || busy) return;
    void load(true);
  }, [editing, busy, load]);

  const actingRef = useRef(false);
  const reloadQuietly = useCallback(async () => {
    const startId = requestId.current;
    if (startId !== requestId.current) return;
    await load(false);
  }, [load]);

  async function act(work: () => Promise<unknown>, failure: string) {
    if (actingRef.current) return;
    actingRef.current = true;
    const startId = requestId.current;
    setBusy(true);
    try {
      await work();
      if (requestId.current === startId) await load(false);
    } catch (problem) {
      if (requestId.current === startId) {
        setError(problem instanceof ApiError && problem.code === 'RATE_LIMITED' ? '生成过于频繁，请稍后再试' : problem instanceof ApiError && problem.code === 'DIGEST_CONFIRMED' ? '日报已确认，不能再修改' : failure);
      }
    } finally {
      actingRef.current = false;
      setBusy(false);
    }
  }

  if (!view) return error ? <div className="info form-error" role="alert">{error}</div> : <div className="viz-empty" aria-busy="true">加载中</div>;
  const u = view.usage;
  const d = view.digest;
  const workDoneTasks = view.tasks.filter(task => isWorkScoredTask(task));
  const workDoingTasks = view.tasks.filter(task => !task.private && task.status === 'doing' && task.type !== '个人与行政');
  const privateTasksCount = view.tasks.filter(task => task.private).length;
  const adminTasksCount = view.tasks.filter(task => !task.private && task.type === '个人与行政').length;
  const doneScored = workDoneTasks.filter(task => task.score !== null);
  const doneScoreSumRaw = doneScored.reduce((sum, task) => sum + task.score!, 0);
  const pendingPublic = view.tasks.filter(task => !task.private && task.score === null).length;
  const averageRaw = doneScored.length ? doneScoreSumRaw / doneScored.length : null;
  const canGenerate = view.canEdit || view.canReview;
  const generate = (onlyPending = false) => act(
    () => api('/api/digests/generate', { method: 'POST', body: { date: view.date, ...(member ? { memberId: member } : {}), ...(onlyPending ? { onlyPending: true } : {}) } }),
    '生成失败，请稍后重试',
  );
  const maxHour = Math.max(...u.hours, 1);
  // 与原型一致：日期条只列出有日报的日期，另加当前查看日与今天
  const today = view.dates.at(-1)!;
  const chips = [...new Set([...view.digestDates, view.date, today])].sort();
  const toolValue = (key: string) => u.tools?.[key] ?? (key === 'codex' ? u.codex : key === 'claude_code' ? u.claudeCode : key === 'api' ? (u.api ?? 0) : 0);
  const allToolKeys = [...new Set<string>([...USAGE_TOOLS, ...Object.keys(u.tools ?? {})])];
  const activeLocalTools = allToolKeys.filter(key => key !== 'api' && toolValue(key) > 0);
  const hasExtendedTool = activeLocalTools.some(key => key !== 'codex' && key !== 'claude_code');
  const sourceCaption = hasExtendedTool ? `${activeLocalTools.map(key => labelOfTool(key)).join('、')} 本机采集` : 'Claude Code、Codex 本机采集';
  const visibleUsageTools = allToolKeys.filter(key => key === 'codex' || key === 'claude_code' || key === 'api' || toolValue(key) > 0);
  const subtitle = [view.member.department, sourceCaption, view.asOf ? `数据截至 ${shanghaiTime(view.asOf)}` : null].filter(Boolean).join(' · ');
  const m = view.monthSummary;
  const monthLabel = m ? `${m.month.slice(0, 4)} 年 ${Number(m.month.slice(5, 7))} 月` : null;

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
          <input
            type="date"
            className="input digest-date-picker"
            aria-label="选择日期"
            value={view.date}
            max={today}
            onChange={event => {
              if (event.target.value) setParams({ date: event.target.value, ...(member ? { member } : {}) });
            }}
          />
          <button className={`btn${loading || phase !== null ? ' btn-refresh-spin' : ''}`} type="button" aria-label="刷新数据" aria-busy={loading} disabled={loading || busy || editing !== null}
            title={editing !== null ? '请先保存或取消 ToDo 编辑' : undefined} onClick={() => void load(true)}><Icon name="refresh" />{phase === 'collecting' ? '采集并同步中…' : phase === 'generating' ? '更新任务与日报中…' : loading ? '刷新中…' : '刷新数据'}</button>
          <span className="muted" role="status" style={{ alignSelf: 'center' }}>{refreshed && !busy && !error ? d?.status === 'confirmed' ? '用量已刷新，已保留确认日报' : '数据已刷新' : ''}</span>
        </div>
      </div>
      {syncProgress?.status === 'running' && !syncModalOpen && (
        <DigestAsyncSyncBar progress={syncProgress} onOpen={() => setSyncModalOpen(true)} />
      )}
      {error && <div className="info form-error" role="alert">{error}</div>}

      <div className="metrics">
        <div className="metric"><span>Token</span><strong><TokenValue value={u.total} /></strong><small>缓存读取 {percent(u.cacheRead, u.total)}</small></div>
        <div className="metric"><span>等价成本</span><strong>{yuan(u.cost)}</strong><small>{costCaption(u.price??{sample:true})}</small></div>
        <div className="metric"><span>会话</span><strong>{u.sessions}</strong><small>人工 {u.humanSessions} · 子 Agent {u.subAgentSessions}</small></div>
        <div className="metric">
          <span>今日完成任务</span>
          <strong>{workDoneTasks.length}<em>项</em></strong>
          <small>
            进行中 {workDoingTasks.length}
            {privateTasksCount > 0 ? ` · 私人 ${privateTasksCount}` : ''}
            {adminTasksCount > 0 ? ` · 行政 ${adminTasksCount}` : ''}
          </small>
        </div>
        <div className="metric">
          <span>今日任务总分</span>
          <strong>{doneScored.length ? <>{pointsSum10(doneScoreSumRaw)}<em>分</em></> : '—'}</strong>
          <small>
            {averageRaw === null
              ? (workDoneTasks.length ? '待评估（满分 10/项）' : '暂无已完成工作任务')
              : `均分 ${points10(averageRaw)} / 10 · A 级 ${doneScored.filter(task => task.grade === 'A').length} 项`}
          </small>
        </div>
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

      {m && (
        <section className="panel month-strip" aria-label="本月任务总分累计">
          <div className="month-strip-main">
            <div className="month-strip-title">
              <span className="bd blue">{monthLabel} 累计</span>
              <strong>本月总分 <span className="num">{pointsSum10(m.doneScoreSum)}</span> 分</strong>
              <span className="muted">
                已完成 <b className="num">{m.doneCount}</b> 项工作任务
                {m.avgScore10 !== null ? ` · 均分 ${points10(m.doneScoreSum / m.doneScored)} / 10` : ''}
                {` · 活跃 ${m.activeDays} 天`}
                {m.doneA > 0 ? ` · A 级 ${m.doneA} 项` : ''}
                {m.privateCount > 0 ? ` · 私人 ${m.privateCount} 项（不计入总分）` : ''}
              </span>
            </div>
            <Link className="link" to={`/tasks?month=${m.month}&member=${view.member.id}`}>查看本月完整台账 →</Link>
          </div>
          {m.byProject.length > 0 && (
            <div className="month-strip-projects">
              {m.byProject.slice(0, 6).map(item => (
                <span key={item.project} className="chip">
                  {item.project} <small>{item.doneCount} 项 · {pointsSum10(item.doneScoreSum)} 分</small>
                </span>
              ))}
            </div>
          )}
        </section>
      )}

      <div className="grid-73">
        <div className="stack">
          <section className="panel">
            <div className="panel-head">
              <h3>今日摘要</h3>
              <div className="top-actions">
                <span className="muted">
                  {d ? (d.source === 'llm'
                    ? '由会话一句话总结与提交记录生成'
                    : (hasRole(me, 'system_admin') || can(me, 'boss.model.manage'))
                      ? <>按规则生成 · <Link className="link" to="/workbenches?tab=llm">配置总结模型</Link></>
                      : '按规则生成 · 配置模型后识别任务与价值') : ''}
                </span>
                {canGenerate && d?.status !== 'confirmed' && <button className="btn" type="button" disabled={busy || loading || editing !== null} onClick={() => void generate(false)}>{d ? '重新生成' : '生成日报'}</button>}
              </div>
            </div>
            <div className="summary">{d ? d.summary : <span className="muted">尚未生成日报{u.total ? '' : '，当天没有采集到用量'}</span>}</div>
          </section>

          <section className="panel">
            <div className="panel-head">
              <div>
                <h3>极简 ToDo</h3>
                {workDoneTasks.length > 5 && (
                  <div className="muted" style={{ fontSize: 12, marginTop: 2 }}>
                    今日已完成 {workDoneTasks.length} 项（精选前 5 项供日报确认与飞书推送，全量见下方分类日志清单）
                  </div>
                )}
              </div>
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
            {d && editing !== null && view.canEdit && d.status !== 'confirmed' && (
              <TodoEditor todo={editing} busy={busy} onChange={setEditing} onCancel={() => setEditing(null)} onSave={() => void act(async () => {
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
                {visibleUsageTools.map(key => [
                  <i key={`${key}-i`} style={{ width: 8, height: 8, borderRadius: 2, background: colorOfTool(key) }} />,
                  <span key={`${key}-n`}>{labelOfTool(key)}</span>,
                  <b key={`${key}-v`}>{tokens(toolValue(key))}</b>,
                ])}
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

      {pendingPublic > 0 && canGenerate && d?.status !== 'confirmed' && (
        <div className="info task-pending-bar">
          <span>当日另有 {pendingPublic} 项任务待评估（暂未计入价值总分）</span>
          <button className="btn sm" type="button" disabled={busy || loading || editing !== null} onClick={() => void generate(true)}>补评待评估任务</button>
        </div>
      )}

      {logMode === 'table' ? (
        <TaskTable
          key={`${view.member.id}:${view.date}`}
          title="任务价值评估"
          tasks={view.tasks}
          canReview={view.canReview}
          ownerId={view.canEdit ? view.member.id : null}
          onChanged={reloadQuietly}
          hiddenPrivate={view.hiddenPrivate}
          choosePrivate={choosePrivate && view.canEdit}
          headerExtra={(
            <div className="seg" role="group" aria-label="任务清单视图">
              <button type="button" onClick={() => setLogMode('project')}>按项目清单</button>
              <button type="button" onClick={() => setLogMode('type')}>按类型清单</button>
              <button type="button" className="on" aria-pressed="true" onClick={() => setLogMode('table')}>表格台账</button>
            </div>
          )}
        />
      ) : (
        <GroupedTaskLogPanel
          key={`${view.member.id}:${view.date}`}
          tasks={view.tasks}
          groupBy={logMode}
          onSwitchMode={setLogMode}
          canReview={view.canReview}
          canEdit={view.canEdit}
          digestConfirmed={d?.status === 'confirmed'}
          ownerId={view.canEdit ? view.member.id : null}
          choosePrivate={choosePrivate && view.canEdit}
          hiddenPrivate={view.hiddenPrivate}
          onChanged={reloadQuietly}
        />
      )}
      {!view.canEdit && <div className="muted">查看他人日报 · <Link className="link" to="/digest">回到我的日报</Link></div>}
      <DigestSyncModal
        open={syncModalOpen}
        progress={syncProgress}
        contextLabel={`${view.member.name} · ${dayLabel(view.date)}`}
        onClose={closeSyncModal}
        onRetry={retrySyncModal}
      />
    </>
  );
}

/** 分类任务日志清单：按项目或按任务类型分组展示当日全量任务，支持搜索、状态筛选、折叠、总分小计与会话详情下钻。 */
function GroupedTaskLogPanel({
  tasks,
  groupBy,
  onSwitchMode,
  canReview,
  canEdit,
  digestConfirmed,
  ownerId,
  choosePrivate,
  hiddenPrivate,
  onChanged,
}: {
  tasks: readonly TaskView[];
  groupBy: 'project' | 'type';
  onSwitchMode: (mode: 'project' | 'type' | 'table') => void;
  canReview: boolean;
  canEdit: boolean;
  digestConfirmed: boolean;
  ownerId: string | null;
  choosePrivate: boolean;
  hiddenPrivate: number;
  onChanged: () => void | Promise<void>;
}) {
  const [statusFilter, setStatusFilter] = useState<'all' | 'done' | 'doing'>('all');
  const [keyword, setKeyword] = useState('');
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
  const [detailId, setDetailId] = useState<string | null>(null);
  const [reviewingId, setReviewingId] = useState<string | null>(null);
  const [historyId, setHistoryId] = useState<string | null>(null);
  const [busyTask, setBusyTask] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  useEffect(() => {
    setCollapsed(new Set());
  }, [groupBy]);

  const filtered = useMemo(() => {
    const q = keyword.trim().toLowerCase();
    return tasks.filter(task => {
      if (statusFilter !== 'all' && task.status !== statusFilter) return false;
      if (q && !`${task.title} ${task.project} ${task.type ?? ''} ${task.reason ?? ''}`.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [tasks, statusFilter, keyword]);

  const groups = useMemo(() => {
    const map = new Map<string, TaskView[]>();
    for (const task of filtered) {
      const key = groupBy === 'project' ? (task.project.trim() || '未命名项目') : (task.type ?? '未分类');
      const list = map.get(key) ?? [];
      list.push(task);
      map.set(key, list);
    }
    return [...map.entries()].map(([name, items]) => {
      const workDone = items.filter(task => isWorkScoredTask(task));
      const scoredDone = workDone.filter(task => task.score !== null);
      const scoreSumRaw = scoredDone.reduce((sum, task) => sum + task.score!, 0);
      const totalTokens = items.reduce((sum, task) => sum + task.tokens, 0);
      return {
        name,
        items,
        doneCount: workDone.length,
        scoredCount: scoredDone.length,
        scoreSumRaw,
        avgRaw: scoredDone.length ? scoreSumRaw / scoredDone.length : null,
        totalTokens,
      };
    }).sort((a, b) => b.scoreSumRaw - a.scoreSumRaw || b.doneCount - a.doneCount || b.items.length - a.items.length || a.name.localeCompare(b.name));
  }, [filtered, groupBy]);

  const allCollapsed = groups.length > 0 && groups.every(group => collapsed.has(group.name));

  async function patchTask(taskId: string, patch: { private?: boolean; status?: 'done' | 'doing' }) {
    if (busyTask) return;
    setBusyTask(taskId);
    setActionError(null);
    try {
      await api(`/api/tasks/${taskId}`, { method: 'PATCH', body: patch });
      await onChanged();
    } catch (failure) {
      if (failure instanceof ApiError && failure.code === 'DIGEST_CONFIRMED') {
        setActionError('日报已确认，不能再修改任务状态');
      } else if (failure instanceof ApiError && failure.status === 401) {
        setActionError('会话已过期，请重新登录');
      } else if (failure instanceof ApiError && (failure.status === 403 || failure.status === 404)) {
        setActionError('无法更新任务，请刷新页面后重试');
      } else {
        setActionError(patch.private !== undefined ? '私人事务设置失败，请稍后重试' : '任务更新失败，请稍后重试');
      }
    } finally {
      setBusyTask(null);
    }
  }

  return (
    <section className="panel" aria-label="任务日志清单">
      <div className="panel-head task-log-head">
        <div>
          <h3>任务价值评估与日志清单<span className="count">{filtered.length}</span></h3>
          <div className="muted" style={{ fontSize: 12, marginTop: 2 }}>
            按{groupBy === 'project' ? '项目' : '任务类型'}聚合全部工作对话任务，每项满分 10 分，点击任意任务查看 AI 对话详情
          </div>
        </div>
        <div className="top-actions" style={{ flexWrap: 'wrap' }}>
          <div className="seg" role="group" aria-label="任务清单视图">
            <button type="button" className={groupBy === 'project' ? 'on' : ''} aria-pressed={groupBy === 'project'} onClick={() => onSwitchMode('project')}>按项目清单</button>
            <button type="button" className={groupBy === 'type' ? 'on' : ''} aria-pressed={groupBy === 'type'} onClick={() => onSwitchMode('type')}>按类型清单</button>
            <button type="button" onClick={() => onSwitchMode('table')}>表格台账</button>
          </div>
          <Link className="link" to="/model">评估模型 ↗</Link>
        </div>
      </div>

      <div className="task-log-toolbar">
        <div className="chips">
          {([['all', '全部'], ['done', '已完成'], ['doing', '进行中']] as const).map(([key, label]) => (
            <button key={key} type="button" className={`chip ${statusFilter === key ? 'on' : ''}`} onClick={() => setStatusFilter(key)}>{label}</button>
          ))}
        </div>
        <div className="top-actions">
          <input
            className="input search"
            type="search"
            aria-label="搜索任务日志"
            placeholder="搜索任务、项目或评估依据"
            value={keyword}
            onChange={event => setKeyword(event.target.value)}
          />
          {groups.length > 1 && (
            <button
              className="btn sm"
              type="button"
              onClick={() => setCollapsed(allCollapsed ? new Set() : new Set(groups.map(group => group.name)))}
            >
              {allCollapsed ? '全部展开' : '全部收起'}
            </button>
          )}
        </div>
      </div>

      {actionError && <div className="panel-body form-error" role="alert">{actionError}</div>}

      {groups.length === 0 ? (
        <div className="panel-body"><div className="viz-empty">{tasks.length ? '没有匹配筛选条件的任务' : '暂无任务'}</div></div>
      ) : (
        <div className="task-log-groups">
          {groups.map(group => {
            const isCollapsed = collapsed.has(group.name);
            return (
              <div className="task-log-group" key={group.name}>
                <button
                  type="button"
                  className="task-log-group-head"
                  aria-expanded={!isCollapsed}
                  onClick={() => setCollapsed(prev => {
                    const next = new Set(prev);
                    if (next.has(group.name)) next.delete(group.name);
                    else next.add(group.name);
                    return next;
                  })}
                >
                  <div className="task-log-group-title">
                    <span className="task-log-caret" aria-hidden="true">{isCollapsed ? '▸' : '▾'}</span>
                    <strong>{group.name}</strong>
                    <span className="bd gray">{group.items.length} 项</span>
                    <span className="bd green">完成 {group.doneCount}</span>
                  </div>
                  <div className="task-log-group-metrics num">
                    <span className="task-log-group-score">总分 <b>{group.scoredCount ? pointsSum10(group.scoreSumRaw) : '—'}</b></span>
                    {group.avgRaw !== null && <span className="muted">均分 {points10(group.avgRaw)} / 10</span>}
                    <span className="muted">{tokens(group.totalTokens)}</span>
                  </div>
                </button>
                {!isCollapsed && (
                  <div className="task-log-items">
                    {group.items.map(task => {
                      const reviewable = canReview && task.member.id !== ownerId && task.score !== null;
                      const isExpanded = detailId === task.id;
                      const excluded = task.private || task.type === '个人与行政' || task.status !== 'done';
                      return (
                        <div className="task-log-item" key={task.id}>
                          <div className="task-log-row">
                            <div className="task-log-main">
                              {choosePrivate && task.member.id === ownerId && (
                                <input
                                  type="checkbox"
                                  aria-label={`私人事务：${task.title}`}
                                  checked={task.private}
                                  disabled={busyTask !== null}
                                  onChange={event => { void patchTask(task.id, { private: event.target.checked }); }}
                                />
                              )}
                              {canEdit && !digestConfirmed && task.member.id === ownerId ? (
                                <button
                                  type="button"
                                  className={`bd ${task.status === 'done' ? 'green' : 'blue'} task-status-btn`}
                                  disabled={busyTask !== null}
                                  title="点击切换已完成 / 进行中"
                                  aria-label={`切换状态：${task.title}`}
                                  onClick={() => void patchTask(task.id, { status: task.status === 'done' ? 'doing' : 'done' })}
                                >
                                  {task.status === 'done' ? '已完成' : '进行中'}
                                </button>
                              ) : (
                                <span className={`bd ${task.status === 'done' ? 'green' : 'blue'}`}>{task.status === 'done' ? '已完成' : '进行中'}</span>
                              )}
                              <div className="task-log-body">
                                <div className="task-log-title-line">
                                  <span className="cell-title">{task.title}</span>
                                  {groupBy === 'project'
                                    ? <span className={`bd ${TYPE_TONE(task.type)}`}>{task.type ?? '未分类'}</span>
                                    : <span className="bd gray">{task.project}</span>}
                                  {task.private && <span className="bd gray">私人 · 不计总分</span>}
                                  {!task.private && task.type === '个人与行政' && <span className="bd gray">行政 · 不计总分</span>}
                                  {task.reviewed && <span className="bd blue">已复核</span>}
                                </div>
                                <div className="task-log-sub muted">
                                  {task.reason ? <span>{task.reason}</span> : <span>暂无评估依据</span>}
                                  {task.evidence && task.evidence.items.length > 0 && (
                                    <span> · {task.evidence.commits} 提交 / {task.evidence.pullRequests} PR</span>
                                  )}
                                  {!!task.outputs?.length && <span> · {task.outputs.length} 个产出</span>}
                                </div>
                              </div>
                            </div>
                            <div className="task-log-right">
                              <span className="num muted">{tokens(task.tokens)}</span>
                              <div className={`task-log-score${excluded ? ' is-excluded' : ''}`} title={excluded ? '未计入已完成工作总分' : '计入当日与月度任务总分（满分 10）'}>
                                {task.score === null
                                  ? <span className="bd gray">待评估</span>
                                  : <><span className="num">{points10(task.score)}</span><span className={`grade ${task.grade}`}>{task.grade}</span></>}
                              </div>
                              <button
                                className="link"
                                type="button"
                                aria-expanded={isExpanded}
                                aria-label={`对话详情：${task.title}`}
                                onClick={() => { setDetailId(current => (current === task.id ? null : task.id)); setReviewingId(null); setHistoryId(null); }}
                              >
                                {isExpanded ? '收起详情' : `${task.sessions} 会话 · 详情`}
                              </button>
                              {reviewable && reviewingId !== task.id && (
                                <button className="link" type="button" aria-label={`复核：${task.title}`} onClick={() => { setReviewingId(task.id); setDetailId(null); setHistoryId(null); }}>复核</button>
                              )}
                              {task.reviewed && (
                                <button className="link" type="button" aria-label={`复核记录：${task.title}`} aria-expanded={historyId === task.id} onClick={() => { setHistoryId(current => (current === task.id ? null : task.id)); setDetailId(null); setReviewingId(null); }}>复核记录</button>
                              )}
                            </div>
                          </div>
                          {isExpanded && (
                            <div className="task-log-expand">
                              <TaskSessionsPanel taskId={task.id} dimensions={task.dimensions} reason={task.reason} />
                            </div>
                          )}
                          {historyId === task.id && (
                            <div className="task-log-expand">
                              <ReviewHistory taskId={task.id} />
                            </div>
                          )}
                          {reviewingId === task.id && (
                            <div className="task-log-expand">
                              <ReviewForm task={task} onDone={async () => { await onChanged(); setReviewingId(null); }} onCancel={() => setReviewingId(null)} />
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
      {hiddenPrivate > 0 && <div className="muted" style={{ padding: '12px 24px' }}>私人事务 {hiddenPrivate} 条，不在团队视图中显示</div>}
    </section>
  );
}

function TodoEditor({ todo, busy, onChange, onSave, onCancel }: { todo: Todo; busy: boolean; onChange: (todo: Todo) => void; onSave: () => void; onCancel: () => void }) {
  const update = (key: keyof Todo, items: TodoItem[]) => onChange({ ...todo, [key]: items });
  return (
    <div>
      {GROUPS.map(group => (
        <div className="todo-group" key={group.key}>
          <h4><span className={`bd ${group.tone}`}>{group.label}</span>{todo[group.key].length} / 5</h4>
          {todo[group.key].map((item, index) => (
            <div className="row-actions" key={index} style={{ justifyContent: 'flex-start', marginBottom: 8 }}>
              <input className="input" aria-label={`${group.label} 第 ${index + 1} 项`} value={item.text} maxLength={60} disabled={busy}
                onChange={event => update(group.key, todo[group.key].map((entry, i) => (i === index ? { ...entry, text: event.target.value } : entry)))} />
              <button className="btn sm" type="button" disabled={busy} aria-label={`删除${group.label}第 ${index + 1} 项`} onClick={() => update(group.key, todo[group.key].filter((_, i) => i !== index))}>删除</button>
            </div>
          ))}
          {todo[group.key].length < 5 && <button className="btn sm" type="button" disabled={busy} onClick={() => update(group.key, [...todo[group.key], { text: '', tag: '' }])}>添加{group.label}</button>}
        </div>
      ))}
      <div className="form-actions" style={{ padding: '0 24px 16px' }}>
        <button className="btn" type="button" disabled={busy} onClick={onCancel}>取消</button>
        <button className="btn solid" type="button" disabled={busy} onClick={onSave}>{busy ? '保存中…' : '保存'}</button>
      </div>
    </div>
  );
}
