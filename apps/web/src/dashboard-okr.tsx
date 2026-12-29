import { Link } from 'react-router-dom';
import type {
  DashboardOkrGuidance,
  DashboardOkrKeyTaskItem,
  DashboardOkrKrItem,
  DashboardOkrObjectiveItem,
  DashboardOkrSummary,
} from '../../../packages/contracts/src/dashboard-okr.js';
import { CAT, Donut, Empty } from './charts/basic.js';
import { LUMEN } from './charts/lumen.js';
import { axisTokens, percent, points10, pointsSum10, shortDate, tokens, yuan } from './format.js';

const LEVEL_LABEL = { company: '公司', team: '部门', personal: '个人' } as const;
const HEALTH_META = {
  normal: { label: '正常', tone: 'blue' },
  risk: { label: '有风险', tone: 'amber' },
  blocked: { label: '受阻', tone: 'red' },
} as const;
const TASK_STATUS_LABEL = {
  todo: '待开始',
  doing: '进行中',
  blocked: '受阻',
  done: '已完成',
  cancelled: '已取消',
} as const;

export function okrQuarters(period: string): string[] {
  const year = Number(period.slice(0, 4));
  const q = Number(period.slice(-1));
  if (!Number.isFinite(year) || !Number.isFinite(q)) return [period];
  return [-2, -1, 0, 1, 2].map(offset => {
    const n = year * 4 + (q - 1) + offset;
    return `${Math.floor(n / 4)} Q${(n % 4) + 1}`;
  });
}

function formatKrValue(kr: DashboardOkrKrItem): string {
  if (kr.mode === 'delivery') return kr.current === 1 ? '已交付' : '未交付';
  const suffix = kr.unit === '%' ? '%' : kr.unit ? ` ${kr.unit}` : '';
  return `${kr.current} / ${kr.target}${suffix}`;
}

function progressTone(progress: number | null, elapsedPct: number, health: 'normal' | 'risk' | 'blocked'): string {
  if (health === 'blocked') return LUMEN.red;
  if (health === 'risk') return LUMEN.amber;
  if (progress === null) return LUMEN.ink3;
  if (progress >= elapsedPct) return LUMEN.green;
  if (elapsedPct - progress >= 20) return LUMEN.orange;
  return LUMEN.blue;
}

/** 00 顶部融合区：OKR 核心指标面板（与左侧综合效能表盘、底部 AI 投入产出带构成统一核心指标看板）。 */
export function DashboardOkrCoreMetrics({
  data,
  loading,
  error,
  selectedPeriod,
  onPeriodChange,
  scopeMeta,
  rangeDays,
  rangeLabel,
}: {
  data: DashboardOkrSummary | null;
  loading: boolean;
  error: boolean;
  selectedPeriod: string;
  onPeriodChange: (period: string) => void;
  scopeMeta: string;
  rangeDays: number;
  rangeLabel?: string;
}) {
  const period = data?.period ?? selectedPeriod;
  const activePeriod = selectedPeriod || data?.period || '';
  const quarterOptions = data ? okrQuarters(data.currentPeriod || data.period) : [];
  if (activePeriod && !quarterOptions.includes(activePeriod)) quarterOptions.push(activePeriod);
  const periodQuery = period ? `?period=${encodeURIComponent(period)}` : '';

  const isAgentView = data?.scope === 'personal' && data.targetMember?.kind === 'agent';
  const kpis = data?.kpis;
  const tokenFocusPct = kpis && kpis.totalTaskTokens > 0 ? (kpis.alignedTokens / kpis.totalTaskTokens) * 100 : null;
  const taskAlignPct = kpis && kpis.totalDailyTasks > 0 ? (kpis.alignedDailyTasks / kpis.totalDailyTasks) * 100 : null;
  const digestConfirmPct = kpis && kpis.activeMemberDays > 0 ? (kpis.confirmedDigestMemberDays / kpis.activeMemberDays) * 100 : null;
  const okrTitle = !data
    ? 'OKR 达成度'
    : isAgentView
      ? 'Agent 任务完成率'
      : data.scope === 'company'
        ? '公司 OKR 达成度'
        : data.scope === 'team'
          ? '团队 OKR 达成度'
          : '个人 OKR 达成度';
  const agentTaskPct = isAgentView && kpis && kpis.activeKeyTasks > 0 ? Math.round((kpis.doneKeyTasks / kpis.activeKeyTasks) * 100) : null;
  const totalTaskCost = kpis ? kpis.alignedCost + kpis.unlinkedCost + kpis.otherPeriodAlignedCost : 0;
  const primaryProgress = isAgentView ? agentTaskPct : (kpis?.avgProgress ?? null);
  const elapsedPct = data?.periodRange.elapsedPct ?? 0;

  const gapText = !data || !kpis
    ? (loading ? '加载中' : '—')
    : isAgentView
      ? (kpis.activeKeyTasks > 0 ? `已完成 ${kpis.doneKeyTasks} / ${kpis.activeKeyTasks} 项关键任务` : '暂未指派关键任务')
      : kpis.progressGap === null
        ? `季度时间已过 ${elapsedPct}%`
        : kpis.progressGap >= 0
          ? `领先时间进度 +${kpis.progressGap}pp`
          : `滞后时间进度 ${kpis.progressGap}pp`;
  const gapTone = !data || !kpis
    ? ''
    : isAgentView
      ? (kpis.attentionCount > 0 ? 'danger' : kpis.activeKeyTasks > 0 ? 'good' : '')
      : kpis.progressGap === null ? '' : kpis.progressGap >= 0 ? 'good' : kpis.progressGap <= -15 ? 'danger' : 'warn';

  const primaryBarColor = primaryProgress === null
    ? LUMEN.ink3
    : isAgentView
      ? (kpis && kpis.attentionCount > 0 ? LUMEN.red : LUMEN.blue)
      : progressTone(primaryProgress, elapsedPct, 'normal');

  return (
    <div className="lumen-hero-okr" aria-busy={loading}>
      <div className="lumen-hero-okr-head">
        <div className="lumen-hero-tags">
          {data
            ? <span className={`bd ${data.scope === 'company' ? 'blue' : data.scope === 'team' ? 'purple' : 'green'}`}>{data.scopeLabel}</span>
            : <span className="bd gray">OKR 视角</span>}
          <span className="muted">{scopeMeta}</span>
          {data && (
            <span className="muted lumen-hero-period">
              · 季度已过 <b className="num">{data.periodRange.elapsedPct}%</b>
            </span>
          )}
        </div>
        {data && (
          <div className="okr-dash-controls">
            <label className="okr-dash-select-wrap">
              <span className="muted">季度</span>
              <select
                className="okr-dash-select sm"
                aria-label="OKR 季度"
                value={activePeriod}
                onChange={e => onPeriodChange(e.target.value)}
              >
                {quarterOptions.map(q => <option key={q} value={q}>{q}</option>)}
              </select>
            </label>
            <Link className="btn sm" to={`/okr${periodQuery}`}>管理 OKR →</Link>
          </div>
        )}
      </div>

      {!data && error ? (
        <div className="lumen-hero-okr-error">OKR 核心指标加载失败，请稍后重试</div>
      ) : (
        <div className="lumen-hero-okr-grid">
          <div
            className="lumen-okr-kpi is-primary"
            data-tip={data && kpis
              ? (isAgentView
                ? `Agent 不单独设立个人 OKR，统计其被指派的关键任务完成率\n已完成 ${kpis.doneKeyTasks} / ${kpis.activeKeyTasks} 项`
                : `${okrTitle}\n主视角有效目标 ${kpis.objectiveCount} 个 · KR ${kpis.krCount} 个\n季度时间进度 ${elapsedPct}%`)
              : undefined}
          >
            <span>{okrTitle}</span>
            <div className="lumen-okr-kpi-val">
              <strong className="num">
                {!kpis ? '—' : isAgentView ? (agentTaskPct === null ? '—' : `${agentTaskPct}%`) : kpis.avgProgress === null ? '待设置' : `${Math.round(kpis.avgProgress)}%`}
              </strong>
              {data && primaryProgress !== null && (
                <div className="okr-dash-bar-track lumen-okr-mini-bar" aria-hidden="true">
                  <i style={{ width: `${Math.max(0, Math.min(100, primaryProgress))}%`, background: primaryBarColor }} />
                  {!isAgentView && <em className="okr-dash-time-tick" style={{ left: `${elapsedPct}%` }} />}
                </div>
              )}
            </div>
            <small className={gapTone}>{gapText}</small>
          </div>

          <div
            className="lumen-okr-kpi"
            data-tip={data && kpis ? `Token 目标聚焦度 = 关联本季 OKR 日常任务 Token / 区间可见任务总 Token\n已对齐 ${tokens(kpis.alignedTokens)} / 任务总计 ${tokens(kpis.totalTaskTokens)}${kpis.otherPeriodAlignedTokens > 0 ? `\n其他季度 OKR ${tokens(kpis.otherPeriodAlignedTokens)}` : ''}\n区间总消耗 ${tokens(kpis.totalUsageTokens)}` : undefined}
          >
            <span>Token 目标聚焦度</span>
            <strong className="num">{tokenFocusPct === null ? '—' : `${tokenFocusPct.toFixed(1)}%`}</strong>
            <small>{!kpis ? ' ' : kpis.alignedTokens > 0 ? `已对齐 ${tokens(kpis.alignedTokens)}` : `${rangeLabel ?? `近 ${data?.range.days ?? rangeDays} 天`}暂无关联`}</small>
          </div>

          <div
            className="lumen-okr-kpi"
            data-tip={data && kpis ? `已关联本季 OKR 日常任务等价成本 ${yuan(kpis.alignedCost)}\n未关联 OKR 成本 ${yuan(kpis.unlinkedCost)}${kpis.otherPeriodAlignedCost > 0 ? `\n其他季度 OKR 成本 ${yuan(kpis.otherPeriodAlignedCost)}` : ''}` : undefined}
          >
            <span>目标对齐成本</span>
            <strong className="num">{kpis && kpis.totalDailyTasks > 0 ? yuan(kpis.alignedCost) : '—'}</strong>
            <small>{!kpis ? ' ' : kpis.totalDailyTasks === 0 ? '暂无任务成本' : kpis.unlinkedCost > 0 ? `未关联 ${yuan(kpis.unlinkedCost)}` : `占任务成本 ${percent(kpis.alignedCost, totalTaskCost)}`}</small>
          </div>

          <div
            className="lumen-okr-kpi"
            data-tip={data && kpis ? `任务目标对齐率 = 已关联 OKR 日常任务数 / 区间可见日常任务数\n已对齐 ${kpis.alignedDailyTasks} 项 · 未关联 ${kpis.unlinkedDailyTasks} 项${kpis.otherPeriodAlignedTasks ? ` · 其他季度 ${kpis.otherPeriodAlignedTasks} 项` : ''}` : undefined}
          >
            <span>任务目标对齐率</span>
            <strong className="num">{taskAlignPct === null ? '—' : `${taskAlignPct.toFixed(0)}%`}</strong>
            <small>{!kpis ? ' ' : kpis.totalDailyTasks > 0 ? `已对齐 ${kpis.alignedDailyTasks} / ${kpis.totalDailyTasks} 项` : '暂无日常任务'}</small>
          </div>

          <div
            className="lumen-okr-kpi"
            data-tip={data && kpis ? `当前范围内有效关键任务 ${kpis.activeKeyTasks} 项，已完成 ${kpis.doneKeyTasks} 项\n需关注（风险/受阻/逾期）共 ${kpis.attentionCount} 项` : undefined}
          >
            <span>关键任务推进</span>
            <strong className="num">{kpis && kpis.activeKeyTasks > 0 ? <>{kpis.doneKeyTasks}<em> / {kpis.activeKeyTasks}</em></> : '—'}</strong>
            <small className={!kpis ? '' : kpis.attentionCount > 0 ? 'danger' : kpis.activeKeyTasks > 0 ? 'good' : ''}>
              {!kpis ? ' ' : kpis.attentionCount > 0 ? `需关注 ${kpis.attentionCount} 项` : kpis.activeKeyTasks > 0 ? '无逾期受阻' : '待拆解任务'}
            </small>
          </div>

          <div
            className="lumen-okr-kpi"
            data-tip={data && kpis ? `${rangeLabel ?? `近 ${data.range.days} 天`}有 Token 消耗的活跃人天 ${kpis.activeMemberDays}\n已生成日报 ${kpis.digestMemberDays} 人天 · 已确认 ${kpis.confirmedDigestMemberDays} 人天` : undefined}
          >
            <span>日报日志沉淀</span>
            <strong className="num">{digestConfirmPct === null ? '—' : `${digestConfirmPct.toFixed(0)}%`}</strong>
            <small>{!kpis ? ' ' : kpis.activeMemberDays > 0 ? `已确认 ${kpis.confirmedDigestMemberDays} / ${kpis.activeMemberDays} 人天` : '暂无活跃记录'}</small>
          </div>
        </div>
      )}
    </div>
  );
}

export function DashboardOkrSection({
  data,
  loading,
  error,
}: {
  data: DashboardOkrSummary | null;
  loading: boolean;
  error: boolean;
}) {
  if (!data) {
    if (error) {
      return (
        <section className="panel lumen-card">
          <div className="panel-body">
            <Empty>OKR 联动数据加载失败，请稍后重试</Empty>
          </div>
        </section>
      );
    }
    return (
      <section className="panel lumen-card">
        <div className="panel-body">
          <div className="viz-empty" aria-busy="true" style={{ minHeight: 180 }}>加载 OKR 目标与行动指导中</div>
        </div>
      </section>
    );
  }

  const { kpis, period, periodRange, range, scope } = data;
  const rangeText = range.month ? `${range.month.slice(0, 4)} 年 ${Number(range.month.slice(5, 7))} 月` : `近 ${range.days} 天`;
  const periodQuery = `?period=${encodeURIComponent(period)}`;
  const isAgentView = scope === 'personal' && data.targetMember?.kind === 'agent';
  const tokenFocusPct = kpis.totalTaskTokens > 0 ? (kpis.alignedTokens / kpis.totalTaskTokens) * 100 : null;

  // OKR Token 投入分布（严格 100% 对账：主视角目标 + 其他本季对齐 OKR + 跨季度 OKR + 未关联 OKR = totalTaskTokens）
  const allocParts: { name: string; v: number; color: string }[] = data.objectives
    .filter(o => o.work.tokens > 0)
    .map((o, idx) => ({
      name: o.title.length > 14 ? `${o.title.slice(0, 13)}…` : o.title,
      v: o.work.tokens,
      color: CAT[idx % CAT.length]!,
    }));
  const primaryAccountedTokens = allocParts.reduce((sum, p) => sum + p.v, 0);
  const otherAlignedTokens = Math.max(0, kpis.alignedTokens - primaryAccountedTokens);
  if (otherAlignedTokens > 0) {
    const otherLabel = scope === 'company'
      ? '未对齐公司目标的 OKR'
      : scope === 'personal'
        ? '参与的公司/团队 OKR'
        : '其他可见 OKR';
    allocParts.push({ name: otherLabel, v: otherAlignedTokens, color: LUMEN.violet });
  }
  if (kpis.otherPeriodAlignedTokens > 0) {
    allocParts.push({ name: '其他季度 OKR', v: kpis.otherPeriodAlignedTokens, color: '#94a3b8' });
  }
  if (kpis.unlinkedTokens > 0) {
    allocParts.push({ name: '未关联 OKR', v: kpis.unlinkedTokens, color: '#cbd5e1' });
  }
  const hasAllocData = allocParts.some(p => p.v > 0);

  return (
    <div className="okr-dash-wrap" aria-busy={loading}>
      <div className="okr-dash-grid">
        {/* 左侧：目标与 KR 投入产出进度树 */}
        <section className="panel lumen-card">
          <div className="panel-head">
            <div className="lumen-card-head">
              <h3>{scope === 'company' ? '公司 OKR 与 Token 投入产出对照' : scope === 'team' ? '团队 OKR 与 Token 投入产出对照' : `${data.targetMember?.name ?? '个人'} OKR 与 Token 投入产出对照`}</h3>
              <div className="muted lumen-card-sub">将季度目标达成度、项目执行进度与{rangeText} Token / 成本 / 任务价值实时打通</div>
            </div>
            <div className="lumen-panel-right">
              <span
                className="lumen-formula-pill"
                tabIndex={0}
                data-tip={'结果达成度 = KR 指标计算值（独立更新）\n投入 Token / 成本 = 关联到本目标及下级对齐目标关键任务的可见日常任务汇总（去重）\n虚线刻度 = 本季度已过时间进度'}
              >口径</span>
            </div>
          </div>
          <div className="panel-body okr-dash-tree-body">
            {data.objectives.length === 0 ? (
              <div className="okr-dash-empty-box">
                <p>
                  {isAgentView
                    ? `${data.targetMember?.name ?? 'Agent 成员'}不单独设立个人 OKR，主要承接公司/团队关键项目与关键任务执行。`
                    : scope === 'personal'
                      ? `${data.targetMember?.name ?? '当前成员'}在 ${period} 尚未创建个人 OKR。`
                      : `${period} 尚未创建${scope === 'company' ? '公司' : '团队'} OKR。`}
                </p>
                <Link className="btn solid sm" to={isAgentView ? `/key-tasks${periodQuery}` : `/okr${periodQuery}`}>
                  {isAgentView ? '查看关键任务' : '前往创建 OKR'}
                </Link>
              </div>
            ) : (
              <div className="okr-dash-obj-list">
                {data.objectives.map((o, idx) => (
                  <ObjectiveBlock key={o.id} o={o} index={idx} elapsedPct={periodRange.elapsedPct} periodQuery={periodQuery} rangeText={rangeText} />
                ))}
              </div>
            )}

            {/* 补充目标（公司视角展示团队 OKR；个人视角展示参与的公司/部门 OKR） */}
            {data.supportingObjectives.length > 0 && (
              <div className="okr-dash-supporting">
                <div className="okr-dash-subhead">
                  <h4>{scope === 'company' ? '对齐的团队 OKR' : scope === 'personal' ? '参与的公司 / 团队 OKR' : '关联个人目标'}</h4>
                  <span className="muted">{data.supportingObjectives.length} 个目标</span>
                </div>
                <div className="okr-dash-support-list">
                  {data.supportingObjectives.map(o => (
                    <div className="okr-dash-support-row" key={o.id}>
                      <div className="okr-dash-support-main">
                        <span className="bd gray">{LEVEL_LABEL[o.level]}</span>
                        <Link className="okr-dash-link" to={`/okr/objectives/${o.id}${periodQuery}`}>{o.title}</Link>
                        {o.departmentName && <span className="muted">· {o.departmentName}</span>}
                        {o.alignedParent && (
                          <span className="muted okr-dash-align-chip">↑ {o.alignedParent.krTitle}</span>
                        )}
                      </div>
                      <div className="okr-dash-support-stats num">
                        <span>达成 <b>{o.progress === null ? '待设置' : `${Math.round(o.progress)}%`}</b></span>
                        <span>Token <b>{o.work.tokens > 0 ? axisTokens(o.work.tokens) : '0'}</b></span>
                        <span>任务 <b>{o.work.linkedTasks} 项</b></span>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* 未关联 OKR 的计划外/日常工作 */}
            {kpis.unlinkedDailyTasks > 0 && (
              <div className="okr-dash-unlinked">
                <div>
                  <div className="okr-dash-unlinked-title">
                    <span className="bd amber">未关联 OKR</span>
                    <strong>{rangeText}有 {kpis.unlinkedDailyTasks} 项日常任务未绑定目标</strong>
                  </div>
                  <div className="muted">
                    消耗 {tokens(kpis.unlinkedTokens)}（等价 {yuan(kpis.unlinkedCost)}）
                    {kpis.unlinkedAvgScore !== null ? ` · 平均价值分 ${points10(kpis.unlinkedAvgScore)} / 10` : ''}
                    {kpis.alignedAvgScore !== null ? `（已对齐任务均分 ${points10(kpis.alignedAvgScore)} / 10）` : ''}
                  </div>
                </div>
                <Link className="btn sm" to={data.keyTasks.length > 0 ? `/key-tasks${periodQuery}` : `/okr${periodQuery}`}>
                  {data.keyTasks.length > 0 ? '去关键任务关联 →' : '先创建目标与任务 →'}
                </Link>
              </div>
            )}
          </div>
        </section>

        {/* 右侧：行动指导 + OKR Token 投入流向 */}
        <div className="stack">
          <section className="panel lumen-card">
            <div className="panel-head">
              <div className="lumen-card-head">
                <h3>智能诊断与行动指导</h3>
                <div className="muted lumen-card-sub">基于真实 OKR 进度、Token 消耗与日报沉淀自动生成</div>
              </div>
              {data.guidance.length > 0 && <span className="count">{data.guidance.length}</span>}
            </div>
            <div className="panel-body okr-guidance-body">
              {data.guidance.length === 0 ? (
                <Empty>当前指标运转平稳，暂无待处理风险</Empty>
              ) : (
                <div className="okr-guidance-list">
                  {data.guidance.map(item => (
                    <GuidanceCard key={item.id} item={item} />
                  ))}
                </div>
              )}
            </div>
          </section>

          <section className="panel lumen-card okr-dash-alloc-panel">
            <div className="panel-head">
              <div className="lumen-card-head">
                <h3>OKR Token 投入分布</h3>
                <div className="muted lumen-card-sub">{rangeText}日常任务 Token 在各目标与未关联工作间的分配</div>
              </div>
            </div>
            <div className="panel-body">
              {hasAllocData ? (
                <>
                  <Donut
                    parts={allocParts}
                    center={tokenFocusPct === null ? '—' : `${tokenFocusPct.toFixed(0)}%`}
                    sub="目标聚焦度"
                    fmt={tokens}
                  />
                  {(kpis.alignedAvgScore !== null || kpis.unlinkedAvgScore !== null) && (
                    <div className="okr-score-compare">
                      <div>
                        <span className="muted">已对齐任务均分</span>
                        <strong className="num">{kpis.alignedAvgScore === null ? '—' : `${points10(kpis.alignedAvgScore)} / 10`}</strong>
                      </div>
                      <div>
                        <span className="muted">未对齐任务均分</span>
                        <strong className="num">{kpis.unlinkedAvgScore === null ? '—' : `${points10(kpis.unlinkedAvgScore)} / 10`}</strong>
                      </div>
                      <div>
                        <span className="muted">对齐任务 A 级率</span>
                        <strong className="num">{kpis.alignedAShare === null ? '—' : `${kpis.alignedAShare.toFixed(0)}%`}</strong>
                      </div>
                    </div>
                  )}
                </>
              ) : (
                <Empty>{rangeText}暂无已统计 Token 的日常任务</Empty>
              )}
            </div>
          </section>
        </div>
      </div>

      {/* 重点关键任务推进表 */}
      {data.keyTasks.length > 0 && (
        <section className="panel lumen-card okr-dash-tasks-panel">
          <div className="panel-head">
            <div className="lumen-card-head">
              <h3>{scope === 'personal' ? `${data.targetMember?.name ?? '我'}的关键任务与执行沉淀` : '重点关键任务推进（逾期 / 受阻 / 高投入优先）'}</h3>
              <div className="muted lumen-card-sub">展示关键任务执行进度与{rangeText}关联日常工作消耗</div>
            </div>
            <Link className="btn sm" to={`/key-tasks${periodQuery}`}>全部关键任务 →</Link>
          </div>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>关键任务</th>
                  <th>所属项目 / 目标路径</th>
                  <th>执行人</th>
                  <th>截止日期</th>
                  <th>进度</th>
                  <th className="r">{rangeText}关联工作</th>
                  <th>状态</th>
                </tr>
              </thead>
              <tbody>
                {data.keyTasks.slice(0, 8).map(task => (
                  <KeyTaskRow key={task.id} task={task} periodQuery={periodQuery} />
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}
    </div>
  );
}

function ObjectiveBlock({
  o,
  index,
  elapsedPct,
  periodQuery,
  rangeText,
}: {
  o: DashboardOkrObjectiveItem;
  index: number;
  elapsedPct: number;
  periodQuery: string;
  rangeText: string;
}) {
  const health = HEALTH_META[o.health];
  const barColor = progressTone(o.progress, elapsedPct, o.health);
  return (
    <div className="okr-dash-obj" data-okr-objective={o.id}>
      <div className="okr-dash-obj-head">
        <div className="okr-dash-obj-title-wrap">
          <div className="okr-dash-obj-title-row">
            <span className="okr-dash-code">O{index + 1}</span>
            <Link className="okr-dash-obj-link" to={`/okr/objectives/${o.id}${periodQuery}`}>{o.title}</Link>
            <span className={`bd ${health.tone}`}>{health.label}</span>
          </div>
          <div className="okr-dash-obj-meta muted">
            <span>{LEVEL_LABEL[o.level]}</span>
            {o.departmentName && <span>· {o.departmentName}</span>}
            <span>· 负责人 {o.ownerName}</span>
            <span>· {o.keyResults.length} 个 KR</span>
            {o.projectCount > 0 && <span>· {o.projectCount} 个项目</span>}
            {o.alignedChildCount > 0 && <span>· {o.alignedChildCount} 个下级对齐目标</span>}
          </div>
          {o.alignedParent && (
            <div className="okr-dash-parent-path muted">
              ↑ 对齐上级：<Link to={`/okr/objectives/${o.alignedParent.objectiveId}${periodQuery}`}>{o.alignedParent.objectiveTitle} / {o.alignedParent.krTitle}</Link>
            </div>
          )}
        </div>
        <div className="okr-dash-obj-right">
          <div className="okr-dash-obj-pct num">
            <strong>{o.progress === null ? '待设置' : `${Math.round(o.progress)}%`}</strong>
            <small>{rangeText} {o.work.tokens > 0 ? `${axisTokens(o.work.tokens)} · ${yuan(o.work.cost)}` : '0 投入'}</small>
          </div>
          <div className="okr-dash-bar-track" title={`目标达成 ${o.progress === null ? '待设置' : `${Math.round(o.progress)}%`} · 季度时间已过 ${elapsedPct}%`}>
            <i style={{ width: `${Math.max(0, Math.min(100, o.progress ?? 0))}%`, background: barColor }} />
            <em className="okr-dash-time-tick" style={{ left: `${elapsedPct}%` }} />
          </div>
        </div>
      </div>

      {o.keyResults.length > 0 && (
        <div className="okr-dash-kr-list">
          {o.keyResults.map((kr, krIdx) => (
            <div className="okr-dash-kr-row" key={kr.id} data-okr-kr={kr.id}>
              <div className="okr-dash-kr-main">
                <span className="okr-dash-kr-code">KR{krIdx + 1}</span>
                <div className="okr-dash-kr-info">
                  <div className="okr-dash-kr-title">{kr.title}</div>
                  <div className="okr-dash-kr-sub muted">
                    <span>{kr.ownerName}</span>
                    <span>· {formatKrValue(kr)}</span>
                    {kr.executionProgress !== null && <span>· 项目执行 {Math.round(kr.executionProgress)}%</span>}
                  </div>
                </div>
              </div>
              <div className="okr-dash-kr-prog">
                <div className="okr-dash-bar-track sm" title={`KR 达成 ${Math.round(kr.progress)}% · 时间进度 ${elapsedPct}%`}>
                  <i style={{ width: `${Math.max(0, Math.min(100, kr.progress))}%`, background: progressTone(kr.progress, elapsedPct, kr.health) }} />
                  <em className="okr-dash-time-tick" style={{ left: `${elapsedPct}%` }} />
                </div>
                <b className="num">{Math.round(kr.progress)}%</b>
              </div>
              <div className="okr-dash-kr-work num">
                {kr.work.linkedTasks > 0 ? (
                  <>
                    <span className="okr-work-pill">{axisTokens(kr.work.tokens)}</span>
                    <span className="muted">{yuan(kr.work.cost)} · {kr.work.linkedTasks} 项{kr.work.scoredTasks > 0 && kr.work.scoreSum !== undefined ? ` · 总分 ${pointsSum10(kr.work.scoreSum)}` : ''}{kr.work.avgScore !== null ? ` · 均 ${points10(kr.work.avgScore)}` : ''}</span>
                  </>
                ) : (
                  <span className="muted">{rangeText}无关联投入</span>
                )}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function GuidanceCard({ item }: { item: DashboardOkrGuidance }) {
  const tone = item.severity === 'high' ? 'red' : item.severity === 'medium' ? 'amber' : 'green';
  return (
    <div className={`okr-guidance-item is-${item.severity}`}>
      <div className="okr-guidance-head">
        <span className={`bd ${tone}`}>{item.tag}</span>
        <strong>{item.title}</strong>
      </div>
      <p className="okr-guidance-detail">{item.detail}</p>
      <div className="okr-guidance-foot">
        <Link className="link" to={item.actionTo}>{item.actionLabel} →</Link>
      </div>
    </div>
  );
}

function KeyTaskRow({ task, periodQuery }: { task: DashboardOkrKeyTaskItem; periodQuery: string }) {
  const statusTone = task.overdue || task.status === 'blocked' ? 'red' : task.status === 'done' ? 'green' : task.status === 'todo' ? 'gray' : 'blue';
  return (
    <tr>
      <td>
        <Link className="okr-dash-link" to={`/key-tasks/${task.id}${periodQuery}`}>{task.title}</Link>
        {task.kind === 'milestone' && <span className="bd gray" style={{ marginLeft: 6 }}>里程碑</span>}
      </td>
      <td>
        <Link className="muted" to={`/projects/${task.projectId}${periodQuery}`}>{task.projectTitle}</Link>
        {task.krTitle && <div className="cell-sub">{task.krTitle}</div>}
      </td>
      <td className="nowrap">{task.assigneeName}</td>
      <td className="num nowrap">
        {shortDate(task.endDate)}
        {task.overdue && <div className="cell-sub okr-late-text">逾期 {task.overdueDays} 天</div>}
      </td>
      <td style={{ minWidth: 112 }}>
        <div className="okr-dash-inline-prog">
          <div className="okr-dash-bar-track sm"><i style={{ width: `${task.progress}%`, background: task.overdue || task.status === 'blocked' ? LUMEN.red : task.status === 'done' ? LUMEN.green : LUMEN.blue }} /></div>
          <b className="num">{task.progress}%</b>
        </div>
      </td>
      <td className="r num nowrap">
        {task.work.linkedTasks > 0 ? `${task.work.linkedTasks} 项 · ${axisTokens(task.work.tokens)}` : '—'}
      </td>
      <td className="nowrap">
        <span className={`bd ${statusTone}`}>{task.overdue ? '已逾期' : TASK_STATUS_LABEL[task.status]}</span>
      </td>
    </tr>
  );
}
