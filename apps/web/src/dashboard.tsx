import { colorOfTool } from '../../../packages/contracts/src/collector.js';
import { costCaption } from '../../../packages/contracts/src/pricing.js';
import type { DashboardOkrMemberItem, DashboardOkrSummary } from '../../../packages/contracts/src/dashboard-okr.js';
import { useMemo, useState, type ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { CAT, Donut, Empty, Heatmap, HBars, Legend, NEUTRAL, Stack100, VizTip } from './charts/basic.js';
import {
  ActivityRings,
  BulletChart,
  CostWaterfall,
  DivergingBarChart,
  GroupedCompareBars,
  HourHistogram,
  LUMEN,
  MatrixHeatmap,
  RadarChart,
  RadialGauge,
  RoseChart,
  ScoreRangeChart,
  SlopeChart,
  Sparkline,
  WaffleChart,
  WeekdayBars,
} from './charts/lumen.js';
import { movingAverage, TrendChart, type TrendSeries } from './charts/trend-chart.js';
import { GRADE_COLOR, Treemap, typeColor, UNTYPED, ValueScatter, type ValueTask } from './charts/value.js';
import {
  buildCostWaterfall,
  buildDivergingDeviation,
  buildEfficiencyBenchmarks,
  buildExecutiveDiagnosis,
  buildMemberPanorama,
  buildPeriodSlope,
  buildTaskVisuals,
  buildTimeRhythm,
  buildWaffleData,
  collectTaskTypes,
  costPartsOf,
} from './dashboard-insights.js';
import { TOOL_KEYS, toolTokensOf, useResource, type DashboardTaskFeed, type DashboardTaskStatistics, type Hourly, type MemberSummary, type Summary, type TaskStatistics } from './dashboard-data.js';
import { DashboardOkrCoreMetrics, DashboardOkrSection } from './dashboard-okr.js';
import { axisTokens, percent, points10, pointsSum10, shanghaiTime, shortDate, tokens, yuan } from './format.js';
import { TokenValue } from './token-value.js';
import { RefreshButton, useSyncRefresh } from './sync-refresh.js';
import { hasTeamAccess, useAuth } from './auth.js';
import { OverviewPage } from './overview.js';

type Range = 7 | 14 | 30;
type PeriodMode = Range | 'month';
const currentLocalMonth = () => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit' }).format(new Date()).slice(0, 7);
const formatMonthText = (month: string) => `${month.slice(0, 4)} 年 ${Number(month.slice(5, 7))} 月`;
const UP_TO = (n: number) => (n > 14 ? 3 : 1);
const yuanAxis = (fen: number) => (fen / 100 >= 1e4 ? `¥${(fen / 1e6).toFixed(1)}万` : `¥${Math.round(fen / 100)}`);
const change = (a: number, b: number) => (b ? `${a >= b ? '+' : '−'}${Math.abs(((a - b) / b) * 100).toFixed(1)}%` : '—');
const TOOL_COLOR = (key: string) => colorOfTool(key);
const WEEK = ['日', '一', '二', '三', '四', '五', '六'];
const dayLabel = (date: string) => `${shortDate(date)} 周${WEEK[new Date(`${date}T00:00:00Z`).getUTCDay()]}`;
const NO_TASKS = '暂无任务：成员生成日报后显示';
const NO_SCORES = '暂无价值评估：配置模型后自动评估';
const scoredOf = (tasks: readonly ValueTask[]) => tasks.filter(task => task.score !== null);

const SECTIONS = [
  { id: 'sec-overview', index: '00', label: '综合概览' },
  { id: 'sec-okr', index: '01', label: '目标与指导' },
  { id: 'sec-trends', index: '02', label: '核心趋势' },
  { id: 'sec-structure', index: '03', label: '结构与效能' },
  { id: 'sec-tasks', index: '04', label: '任务与价值' },
  { id: 'sec-rhythm', index: '05', label: '时段与节奏' },
  { id: 'sec-members', index: '06', label: '成员全景' },
] as const;

function SectionHead({ id, index, title, meta }: { id: string; index: string; title: string; meta?: string }) {
  return (
    <div className="dash-section lumen-sec-head" id={id}>
      <div className="lumen-sec-left">
        <span className="lumen-sec-idx num">{index}</span>
        <h2>{title}</h2>
      </div>
      {meta && <span className="muted">{meta}</span>}
    </div>
  );
}

function Panel({ title, sub, formula, extra, children, className = '', bodyTop = false }: { title: string; sub?: string; formula?: string; extra?: ReactNode; children: ReactNode; className?: string; bodyTop?: boolean }) {
  return (
    <section className={`panel lumen-card ${className}`}>
      <div className="panel-head">
        <div className="lumen-card-head">
          <h3>{title}</h3>
          {sub && <div className="muted lumen-card-sub">{sub}</div>}
        </div>
        <div className="lumen-panel-right">
          {formula && <span className="lumen-formula-pill" tabIndex={0} aria-label={`计算口径：${formula}`} data-tip={`计算口径\n${formula}`}>口径</span>}
          {extra && <div className="trend-ctrl">{extra}</div>}
        </div>
      </div>
      <div className={`panel-body${bodyTop ? ' lumen-body-top' : ''}`}>{children}</div>
    </section>
  );
}

function Seg<T extends string | number>({ value, options, onChange, label }: { value: T; options: readonly (readonly [T, string])[]; onChange: (value: T) => void; label: string }) {
  return (
    <div className="seg" role="group" aria-label={label}>
      {options.map(([key, text]) => <button key={String(key)} type="button" className={value === key ? 'on' : ''} aria-pressed={value === key} onClick={() => onChange(key)}>{text}</button>)}
    </div>
  );
}

function Loading({ height = 160 }: { height?: number }) {
  return <div className="viz-empty" aria-busy="true" style={{ minHeight: height }}>加载中</div>;
}

export function DashboardPage() {
  const { me } = useAuth();
  const [searchParams, setSearchParams] = useSearchParams();
  const canViewTeamOverview = hasTeamAccess(me);
  const activeTab: 'analytics' | 'overview' = canViewTeamOverview && searchParams.get('tab') === 'overview' ? 'overview' : 'analytics';
  const switchTab = (next: 'analytics' | 'overview') => {
    const params = new URLSearchParams(searchParams);
    if (next === 'overview') params.set('tab', 'overview');
    else params.delete('tab');
    setSearchParams(params);
  };

  return (
    <>
      {canViewTeamOverview && (
        <div className="dash-tabs" role="tablist" aria-label="数据看板视图">
          <button
            type="button"
            role="tab"
            id="dash-tab-analytics"
            aria-selected={activeTab === 'analytics'}
            aria-controls="dash-panel-analytics"
            className={activeTab === 'analytics' ? 'on' : ''}
            onClick={() => switchTab('analytics')}
          >
            数据分析
          </button>
          <button
            type="button"
            role="tab"
            id="dash-tab-overview"
            aria-selected={activeTab === 'overview'}
            aria-controls="dash-panel-overview"
            className={activeTab === 'overview' ? 'on' : ''}
            onClick={() => switchTab('overview')}
          >
            团队总览
          </button>
        </div>
      )}
      {activeTab === 'overview' ? (
        <div role="tabpanel" id="dash-panel-overview" aria-labelledby="dash-tab-overview">
          <OverviewPage />
        </div>
      ) : (
        <div role={canViewTeamOverview ? 'tabpanel' : undefined} id={canViewTeamOverview ? 'dash-panel-analytics' : undefined} aria-labelledby={canViewTeamOverview ? 'dash-tab-analytics' : undefined}>
          <DashboardAnalytics />
        </div>
      )}
    </>
  );
}

function DashboardAnalytics() {
  const { me } = useAuth();
  const [periodMode, setPeriodMode] = useState<PeriodMode>(30);
  const [selectedMonth, setSelectedMonth] = useState<string>(currentLocalMonth);
  const [memberId, setMemberId] = useState<string | null>(null);
  const [okrPeriod, setOkrPeriod] = useState('');
  const [revision, setRevision] = useState(0);
  const roster = useResource<Summary>('/api/dashboard?days=7', revision, me.member.id);
  const defaultMonth = roster.data?.range.to ? roster.data.range.to.slice(0, 7) : selectedMonth;
  const activeMonth = selectedMonth <= defaultMonth ? selectedMonth : defaultMonth;
  const membersQuery = memberId ? `&members=${memberId}` : '';
  const periodQuery = okrPeriod ? `&period=${encodeURIComponent(okrPeriod)}` : '';
  const timeQuery = periodMode === 'month' ? `month=${activeMonth}` : `days=${periodMode}`;
  const summary = useResource<Summary>(`/api/dashboard?${timeQuery}${membersQuery}`, revision, me.member.id);
  const hourly = useResource<Hourly>(`/api/dashboard/hourly${memberId ? `?members=${memberId}` : ''}`, revision, me.member.id);
  const taskFeed = useResource<DashboardTaskFeed>(`/api/dashboard/tasks?${timeQuery}${membersQuery}`, revision, me.member.id);
  const okr = useResource<DashboardOkrSummary>(`/api/dashboard/okr?${timeQuery}${membersQuery}${periodQuery}`, revision, me.member.id);
  const statistics = taskFeed.data?.statistics;
  const loading = [roster, summary, hourly, taskFeed, okr].some(resource => resource.state === 'loading');
  const failed = [roster, summary, hourly, taskFeed, okr].some(resource => resource.state === 'error');
  const refresh = useSyncRefresh({ loading, failed, scope: `${timeQuery}:${memberId ?? ''}:${okrPeriod}`, updateDaily: true, reload: () => setRevision(value => value + 1) });
  const range = (summary.data?.range.effectiveDays ?? summary.data?.daily.length ?? (periodMode === 'month' ? 30 : periodMode));
  const isHistoricalMonth = periodMode === 'month' && summary.data?.range.isCurrentMonth === false;
  const rangeLabel = periodMode === 'month' ? formatMonthText(activeMonth) : `近 ${periodMode} 天`;

  const everyone = roster.data?.members ?? [];
  const colorOf = useMemo(() => {
    const map = new Map(everyone.map((member, index) => [member.id, CAT[index % CAT.length]!]));
    return (id: string) => map.get(id) ?? NEUTRAL;
  }, [everyone]);
  const tasks = useMemo<ValueTask[] | null>(() => {
    if (!taskFeed.data) return null;
    const names = new Map(everyone.map(member => [member.id, member.name]));
    return taskFeed.data.items.map(task => ({ ...task, memberName: names.get(task.memberId) ?? '', type: task.type ?? UNTYPED }));
  }, [taskFeed, everyone]);

  const selectedName = memberId ? everyone.find(member => member.id === memberId)?.name ?? '' : '全部成员';

  return (
    <div className="lumen-dash">
      <VizTip />
      <div className="bar dash-filters">
        <div className="chips">
          {(everyone.length > 1 || memberId !== null) && (
            <>
              <button type="button" className={`chip ${memberId === null ? 'on' : ''}`} onClick={() => setMemberId(null)}>全部成员</button>
              {everyone.map(member => (
                <button key={member.id} type="button" className={`chip ${memberId === member.id ? 'on' : ''}`} onClick={() => setMemberId(member.id)}>
                  <i className="sw" style={{ background: colorOf(member.id) }} />{member.name}
                </button>
              ))}
            </>
          )}
        </div>
        <div className="chips">
          <Seg label="时间范围" value={periodMode} options={[[7, '7 天'], [14, '14 天'], [30, '30 天'], ['month', '按月']]} onChange={next => {
            if (next === 'month' && roster.data?.range.to) setSelectedMonth(roster.data.range.to.slice(0, 7));
            setPeriodMode(next);
          }} />
          {periodMode === 'month' && (
            <input
              type="month"
              className="input month-picker-input"
              aria-label="选择月份"
              value={activeMonth}
              max={defaultMonth}
              onChange={event => { if (event.target.value) setSelectedMonth(event.target.value); }}
            />
          )}
          <RefreshButton refresh={refresh} />
          <button className="btn" type="button" disabled title="导出接口接通后可用">导出</button>
        </div>
      </div>

      <nav className="dash-toc" aria-label="看板分区导航">
        {SECTIONS.map(sec => (
          <a key={sec.id} href={`#${sec.id}`} className="dash-toc-link">
            <span className="num">{sec.index}</span>
            <span>{sec.label}</span>
          </a>
        ))}
      </nav>

      {refresh.error && <div className="info form-error" role="alert">{refresh.error}</div>}
      {failed && <div className="info form-error" role="alert">看板数据加载失败，请稍后重试</div>}

      <SectionHead id="sec-overview" index="00" title="综合概览" meta={summary.data ? `${summary.data.range.from} 至 ${summary.data.range.to} · ${rangeLabel}` : rangeLabel} />
      <ExecutiveHero
        summary={summary.data ?? null}
        range={range}
        rangeLabel={rangeLabel}
        tasks={tasks}
        statistics={statistics}
        okr={okr.data ?? null}
        okrLoading={okr.state === 'loading'}
        okrError={okr.state === 'error'}
        selectedPeriod={okrPeriod}
        onPeriodChange={setOkrPeriod}
        busy={loading || refresh.pending}
      />

      {summary.data
        ? <OverviewVisualRow summary={summary.data} range={range} tasks={tasks} statistics={statistics} />
        : <div className="grid3"><Loading height={220} /><Loading height={220} /><Loading height={220} /></div>}

      <SectionHead
        id="sec-okr"
        index="01"
        title="目标与指导"
        meta={okr.data ? `${okr.data.scopeLabel} · ${okr.data.period}（${okr.data.periodRange.start} 至 ${okr.data.periodRange.end}）· 季度已过 ${okr.data.periodRange.elapsedPct}%` : 'OKR 目标达成度、Token 聚焦度与行动指导'}
      />
      <DashboardOkrSection
        data={okr.data ?? null}
        loading={okr.state === 'loading'}
        error={okr.state === 'error'}
      />

      <SectionHead id="sec-trends" index="02" title="核心趋势" meta="主图 + 副图共享时间轴，悬停联动查看同一时点的全部指标" />
      {summary.data
        ? <Trends summary={summary.data} hourly={hourly.data ?? null} range={range} rangeLabel={rangeLabel} isHistoricalMonth={isHistoricalMonth} colorOf={colorOf} tasks={tasks} statistics={statistics} />
        : <section className="panel trend-panel"><div className="panel-body"><Loading height={420} /></div></section>}

      <SectionHead id="sec-structure" index="03" title="结构与效能" meta={`Token 构成、工具模型占比与效能基准 · ${rangeLabel}`} />
      {summary.data
        ? <Structure summary={summary.data} rangeLabel={rangeLabel} tasks={tasks} statistics={statistics} />
        : <div className="grid3"><Loading /><Loading /><Loading /></div>}

      <SectionHead id="sec-tasks" index="04" title="任务与价值" meta={tasks ? `${statistics?.total.doneCount ?? tasks.length} 项已完成工作任务 · 总分 ${pointsSum10(statistics?.total.doneScoreSum ?? 0)} 分 · 私人与行政不计入总分` : ''} />
      {tasks
        ? <TaskSections tasks={tasks} statistics={statistics} members={summary.data?.members ?? []} colorOf={colorOf} />
        : <div className="grid-73"><Loading /><Loading /></div>}

      <SectionHead id="sec-rhythm" index="05" title="时段与节奏" meta={`${selectedName} · 分时强度与星期工作节律${isHistoricalMonth ? '（分时仅覆盖近 7 天）' : ''}`} />
      {summary.data
        ? <RhythmSection summary={summary.data} hourly={hourly.data ?? null} hourlyError={hourly.state === 'error'} selectedName={selectedName} isHistoricalMonth={isHistoricalMonth} />
        : <section className="panel"><div className="panel-body"><Loading height={220} /></div></section>}

      <SectionHead id="sec-members" index="06" title="成员全景" meta={`多维矩阵热力、个人 OKR 与月度任务总分对照 · ${rangeLabel}`} />
      {summary.data
        ? <MemberPanoramaSection summary={summary.data} range={range} rangeLabel={rangeLabel} colorOf={colorOf} tasks={tasks ?? []} statistics={statistics} okrMembers={okr.data?.members ?? null} selectedMemberId={memberId} onSelectMember={id => setMemberId(current => (current === id ? null : id))} />
        : <section className="panel"><div className="panel-body"><Loading /></div></section>}
    </div>
  );
}

/** 00 顶部核心指标看板（综合效能仪表盘 + OKR 核心指标矩阵 + AI 投入产出 6 列指标带）。 */
function ExecutiveHero({
  summary,
  range,
  rangeLabel,
  tasks,
  statistics,
  okr,
  okrLoading,
  okrError,
  selectedPeriod,
  onPeriodChange,
  busy,
}: {
  summary: Summary | null;
  range: number;
  rangeLabel: string;
  tasks: ValueTask[] | null;
  statistics?: DashboardTaskStatistics | undefined;
  okr?: DashboardOkrSummary | null | undefined;
  okrLoading: boolean;
  okrError: boolean;
  selectedPeriod: string;
  onPeriodChange: (period: string) => void;
  busy: boolean;
}) {
  const diag = useMemo(() => (summary ? buildExecutiveDiagnosis(summary, range, tasks, statistics) : null), [summary, range, tasks, statistics]);
  const t = summary?.totals;
  const scored = tasks ? scoredOf(tasks) : [];
  const count = statistics?.total.count ?? tasks?.length ?? 0;
  const doneCount = statistics?.total.doneCount ?? (tasks ? tasks.filter(task => !task.private && task.status !== 'doing' && task.type !== '个人与行政').length : 0);
  const doneScored = statistics?.total.doneScored ?? (tasks ? tasks.filter(task => !task.private && task.status !== 'doing' && task.type !== '个人与行政' && task.score !== null).length : 0);
  const doneScoreSum = statistics?.total.doneScoreSum ?? (tasks ? tasks.filter(task => !task.private && task.status !== 'doing' && task.type !== '个人与行政' && task.score !== null).reduce((sum, task) => sum + task.score!, 0) : 0);
  const scoredCount = statistics?.total.scored ?? scored.length;
  const aCount = statistics?.total.a ?? scored.filter(task => task.grade === 'A').length;
  const avg = doneScored > 0 ? doneScoreSum / doneScored : null;
  const types = statistics?.types.length ?? (tasks ? new Set(tasks.map(task => task.type)).size : 0);
  const effectiveDays = Math.max(summary?.range.effectiveDays ?? summary?.daily.length ?? range, 1);
  const scopeMeta = summary
    ? `${summary.members.length === 1 ? summary.members[0]!.name : `覆盖 ${summary.members.length} 名成员`} · ${costCaption(summary.price)}`
    : '正在汇总真实运行数据';

  return (
    <section className="panel lumen-card lumen-hero" aria-busy={busy}>
      <div className="lumen-hero-top">
        <div className="lumen-hero-gauge">
          <RadialGauge
            score={diag?.compositeScore ?? null}
            label={diag?.gaugeLabel ?? '综合效能'}
            grade={diag?.badge.label ?? '加载中'}
            gradeTone={diag?.badge.tone ?? 'gray'}
            ariaLabel="综合效能仪表盘"
            tip={diag ? `${diag.gaugeLabel} ${diag.compositeScore ?? '—'} / 100\n${diag.gaugeFormula}` : undefined}
          />
        </div>
        <div className="lumen-hero-right">
          <DashboardOkrCoreMetrics
            data={okr ?? null}
            loading={okrLoading}
            error={okrError}
            selectedPeriod={selectedPeriod}
            onPeriodChange={onPeriodChange}
            scopeMeta={scopeMeta}
            rangeDays={range}
            rangeLabel={rangeLabel}
          />
          <div className="lumen-hero-meta">
            <span>统计周期 <b>{rangeLabel}</b></span>
            <span>活跃成员 <b className="num">{diag ? `${diag.activeMembers} / ${summary!.members.length}` : '—'}</b></span>
            <span>活跃会话 <b className="num">{t ? t.sessions.toLocaleString('zh-CN') : '—'}</b></span>
            <span>使用模型 <b className="num">{summary ? `${summary.models.length} 个` : '—'}</b></span>
            <span>截至时间 <b className="num">{summary?.asOf ? shanghaiTime(summary.asOf) : '—'}</b></span>
          </div>
        </div>
      </div>

      <div className="metrics lumen-hero-metrics" aria-busy={busy}>
        <div className="metric"><span>Token 消耗</span><strong>{t ? <TokenValue value={t.total} /> : '—'}</strong><small>{t ? `日均 ${tokens(t.total / effectiveDays)}` : ' '}</small></div>
        <div className="metric"><span>等价成本</span><strong>{t ? yuan(t.cost) : '—'}</strong><small>{t ? `缓存读取占 ${percent(t.cacheRead, t.total)}` : ' '}</small></div>
        <div className="metric"><span>已完成任务</span><strong>{tasks ? <>{doneCount}<em>项</em></> : '—'}</strong><small>{tasks ? `共 ${count} 项 · ${types} 种类型` : ' '}</small></div>
        <div className="metric"><span>任务价值总分</span><strong>{doneScored ? <>{pointsSum10(doneScoreSum)}<em>分</em></> : '—'}</strong><small>{avg === null ? (count ? '待评估（满分 10/项）' : '满分 10/项') : `均分 ${points10(avg)} / 10`}</small></div>
        <div className="metric"><span>A 级任务占比</span><strong>{scoredCount ? percent(aCount, scoredCount) : '—'}</strong><small>{scoredCount ? `A 级 ${aCount} 项` : count ? '待评估' : ' '}</small></div>
        <div className="metric"><span>单任务成本</span><strong>{count ? yuan((statistics?.total.cost ?? tasks!.reduce((sum, task) => sum + task.cost, 0)) / count) : '—'}</strong><small>按任务 Token 折算</small></div>
      </div>
    </section>
  );
}

/** 00 总览三联图：三维效能同心环 + 价值等级甜甜圈 + 等价成本瀑布图（参考报告 Section 00）。 */
function OverviewVisualRow({ summary, range, tasks, statistics }: { summary: Summary; range: number; tasks: ValueTask[] | null; statistics?: DashboardTaskStatistics | undefined }) {
  const diag = useMemo(() => buildExecutiveDiagnosis(summary, range, tasks, statistics), [summary, range, tasks, statistics]);
  const waterfall = useMemo(() => buildCostWaterfall(summary), [summary]);
  const scored = tasks ? scoredOf(tasks) : [];
  const scoredCount = statistics?.total.scored ?? scored.length;
  const ringItems = [
    { name: '缓存命中', value: diag.cacheHit, display: `${diag.cacheHit.toFixed(0)}%`, color: LUMEN.blue, tip: `缓存命中率\n${diag.cacheHit.toFixed(1)}%` },
    { name: '平均价值', value: diag.metrics.avgScore ?? 0, display: diag.metrics.avgScore === null ? '待评' : `${points10(diag.metrics.avgScore)}分`, color: LUMEN.orange, tip: `平均价值分\n${diag.metrics.avgScore === null ? '待评估' : `${points10(diag.metrics.avgScore)} / 10`}` },
    { name: 'A 级产出', value: diag.metrics.aShare ?? 0, display: diag.metrics.aShare === null ? '待评' : `${diag.metrics.aShare.toFixed(0)}%`, color: LUMEN.emerald, tip: `A 级任务占比\n${diag.metrics.aShare === null ? '待评估' : `${diag.metrics.aShare.toFixed(1)}%`}` },
  ];
  const weakestRing = [...ringItems].sort((a, b) => a.value - b.value)[0];
  const ringTitle = diag.metrics.scoredCount > 0 && weakestRing
    ? (weakestRing.value >= 80 ? '三维效能均衡优秀，各项达标' : `「${weakestRing.name}」是当前三维效能中最薄弱的一环`)
    : '三维效能健康环';
  const gradeTitle = scoredCount
    ? `${scoredCount} 项已评估任务中 A 级 ${diag.metrics.aCount} 项`
    : '价值等级分布';

  return (
    <div className="grid3 lumen-overview-row">
      <Panel title={ringTitle} formula={'缓存命中 = cacheRead / (cacheRead + input)\n平均价值 = Σ分 / 已评估数\nA 级产出 = A 级数 / 已评估数'}>
        <ActivityRings items={ringItems} ariaLabel="三维效能环" />
      </Panel>
      <Panel title={gradeTitle} formula="各等级占比 = 该等级任务数 / 已评估总任务数（优先使用全量统计）">
        {scoredCount
          ? (
            <Donut
              parts={(['A', 'B', 'C', 'D'] as const).map(grade => ({
                name: `${grade} 级`,
                v: statistics ? statistics.grades.find(row => row.grade === grade)?.count ?? 0 : scored.filter(task => task.grade === grade).length,
                color: GRADE_COLOR[grade],
              }))}
              center={`${scoredCount} 项`}
              sub="已评估任务"
              fmt={value => `${value} 项`}
            />
          )
          : <Empty>{tasks?.length ? NO_SCORES : NO_TASKS}</Empty>}
      </Panel>
      <Panel title={waterfall.headline} formula={waterfall.formula}>
        <CostWaterfall steps={waterfall.steps} total={waterfall.total} fmt={yuan} ariaLabel="等价成本拆解瀑布图" />
      </Panel>
    </div>
  );
}

function Trends({ summary, hourly, range, rangeLabel, isHistoricalMonth, colorOf, tasks, statistics }: { summary: Summary; hourly: Hourly | null; range: number; rangeLabel: string; isHistoricalMonth: boolean; colorOf: (id: string) => string; tasks: ValueTask[] | null; statistics?: DashboardTaskStatistics | undefined }) {
  const [granularity, setGranularity] = useState<'day' | 'hour'>('day');
  const [averages, setAverages] = useState<Set<'short' | 'long'>>(new Set(['short', 'long']));
  const [toolMode, setToolMode] = useState<'abs' | 'pct'>('abs');
  const [memberMode, setMemberMode] = useState<'abs' | 'index' | 'score'>('abs');
  const daily = summary.daily;
  const labels = daily.map(day => shortDate(day.date));
  const hasData = summary.totals.total > 0;

  // ---- 1. Token 用量趋势 ----
  const hourMode = !isHistoricalMonth && granularity === 'hour' && hourly !== null;
  const points = hourMode ? hourlyPoints(hourly) : daily.map(day => ({ label: shortDate(day.date), day: shortDate(day.date), total: day.total, input: day.input, output: day.output, cacheRead: day.cacheRead, sessions: day.sessions }));
  const total = points.map(point => point.total);
  const [shortN, longN] = hourMode ? [6, 24] : [5, 10];
  const averageName = (n: number) => (hourMode ? `${n} 小时均值` : `${n} 日均值`);
  const short = movingAverage(total, shortN), long = movingAverage(total, longN);
  const effective = points.map(point => point.input + point.output);
  const hit = points.map(point => (point.cacheRead + point.input ? (point.cacheRead / (point.cacheRead + point.input)) * 100 : null));
  const hitValues = hit.filter((value): value is number => value != null);
  const last = total.at(-1) ?? 0, prev = total.at(-2) ?? 0;
  const peak = total.indexOf(Math.max(...total));
  const sum = total.reduce((a, b) => a + b, 0);
  const windowCacheRead = hourMode ? points.reduce((acc, p) => acc + p.cacheRead, 0) : summary.totals.cacheRead;
  const windowInput = hourMode ? points.reduce((acc, p) => acc + p.input, 0) : summary.totals.input;

  // ---- 2. 工具构成 ----
  const perSession = daily.map(day => (day.sessions ? day.total / day.sessions : null));

  // ---- 3. 成本 ----
  const parts = daily.map(day => costPartsOf(day, summary.price));
  const cost = daily.map(day => day.cost);
  const costAverage = cost.reduce((a, b) => a + b, 0) / Math.max(cost.length, 1);
  const costMa = movingAverage(cost, 5);

  // ---- 4. 成员 ----
  const memberDailyScores = useMemo(() => new Map(summary.members.map(member => [
    member.id,
    summary.range.dates.map(date => {
      const stat = statistics?.memberDays.find(row => row.memberId === member.id && row.date === date);
      if (stat) return Math.round(stat.doneScoreSum) / 10;
      const raw = (tasks ?? []).filter(t => !t.private && t.memberId === member.id && t.date === date && t.status !== 'doing' && t.type !== '个人与行政' && t.score !== null).reduce((s, t) => s + t.score!, 0);
      return Math.round(raw) / 10;
    }),
  ])), [summary.members, summary.range.dates, statistics, tasks]);
  const memberSeries: TrendSeries[] = summary.members.map(member => ({
    kind: 'line', name: member.name, color: colorOf(member.id), dots: range <= 14,
    vals: memberMode === 'score'
      ? (memberDailyScores.get(member.id) ?? [])
      : memberMode === 'index'
        ? member.daily.map(value => (member.daily[0] ? (value / member.daily[0]) * 100 : null))
        : member.daily,
  }));

  // ---- 5. 斜率对比 + 发散偏离 ----
  const slope = useMemo(() => buildPeriodSlope(summary, tasks, statistics), [summary, tasks, statistics]);
  const diverging = useMemo(() => buildDivergingDeviation(summary), [summary]);

  const tickCompact = (n: number) => (n > 14 ? 5 : n > 7 ? 3 : 1);

  return (
    <>
      <section className="panel lumen-card trend-panel">
        <div className="panel-head">
          <div className="lumen-card-head">
            <h3>Token 用量趋势</h3>
            <div className="muted lumen-card-sub">{summary.members.length === 1 ? summary.members[0]!.name : '全部成员'} · Claude Code + Codex · {hourMode ? '近 7 天，按小时' : `${rangeLabel}，按日`}</div>
          </div>
          <div className="lumen-panel-right">
            <span className="lumen-formula-pill" data-tip={'总 Token = 输入 + 输出 + 缓存读取 + 缓存写入\n有效 Token = 输入 + 输出\n缓存命中率 = 缓存读取 / (缓存读取 + 输入)'}>口径</span>
            <div className="trend-ctrl">
              {!isHistoricalMonth && <Seg label="粒度" value={granularity} options={[['day', '按日'], ['hour', '按小时']]} onChange={setGranularity} />}
              <div className="seg" role="group" aria-label="均线">
                {([['short', shortN, '#eb6834'], ['long', longN, '#6250d6']] as const).map(([key, n, color]) => (
                  <button key={key} type="button" className={averages.has(key) ? 'on' : ''} aria-pressed={averages.has(key)} onClick={() => setAverages(previous => {
                    const next = new Set(previous);
                    if (next.has(key)) next.delete(key);
                    else next.add(key);
                    return next;
                  })}><i className="sw" style={{ background: color }} />{averageName(n)}</button>
                ))}
              </div>
            </div>
          </div>
        </div>
        <div className="panel-body">
          {!hasData ? <Empty>还没有用量数据，成员接入采集器后显示</Empty> : (
            <>
              <div className="lumen-trend-kpis">
                <div className="lumen-tk-item primary">
                  <span>{hourMode ? `最近一小时 · ${points.at(-1)?.label ?? ''}` : isHistoricalMonth ? `月末 · ${shortDate(summary.range.to)}` : summary.asOf ? `今日 · 截至 ${shanghaiTime(summary.asOf).slice(6)}` : `今日 · ${shortDate(summary.range.to)}`}</span>
                  <div className="lumen-tk-val">
                    <strong className="num">{tokens(last)}</strong>
                    <span className="bd gray">较{hourMode ? '上一小时' : isHistoricalMonth ? '前一日' : '昨日'} {change(last, prev)}</span>
                  </div>
                </div>
                <div className="lumen-tk-item"><span>{hourMode ? '峰值时段' : '峰值日'}</span><strong className="num">{tokens(total[peak] ?? 0)}</strong><small>{points[peak]?.label}</small></div>
                <div className="lumen-tk-item"><span>{hourMode ? '时均' : '日均'}</span><strong className="num">{tokens(sum / Math.max(points.length, 1))}</strong><small>共 {points.length} {hourMode ? '小时' : '天'}</small></div>
                <div className="lumen-tk-item"><span>区间累计</span><strong className="num">{tokens(sum)}</strong><small>{hourMode ? '近 7 天分时汇总' : `等价 ${yuan(summary.totals.cost)}`}</small></div>
                <div className="lumen-tk-item"><span>缓存命中率</span><strong className="num">{percent(windowCacheRead, windowCacheRead + windowInput)}</strong><small>有效 Token = 输入 + 输出</small></div>
              </div>
              <TrendChart
                label="Token 用量趋势"
                width={1040}
                labels={points.map(point => point.label)}
                tickEvery={hourMode ? 24 : UP_TO(range)}
                {...(hourMode ? { tickLabel: (_: string, index: number) => points[index]!.day } : {})}
                panes={[
                  { title: '总 Token', h: 168, fmt: axisTokens, series: [
                    { kind: 'area', name: '总量', color: '#0f62fe', vals: total },
                    ...(averages.has('short') ? [{ kind: 'line' as const, name: averageName(shortN), color: '#f47230', vals: short, width: 1.6 }] : []),
                    ...(averages.has('long') ? [{ kind: 'line' as const, name: averageName(longN), color: '#6a4ce2', vals: long, width: 1.6, dash: true }] : []),
                  ] },
                  { title: '有效 Token', h: 58, fmt: axisTokens, series: [{ kind: 'bars', name: '输入+输出', color: '#5598e7', vals: effective }] },
                  { title: '缓存命中率', h: 54, fmt: value => `${value.toFixed(0)}%`, min: Math.max(0, Math.floor(Math.min(...hitValues, 100) - 2)), max: 100, series: [{ kind: 'line', name: '命中率', color: '#0e9f6e', vals: hit, width: 1.8 }] },
                ]}
                tipRows={index => [
                  points[index]!.label,
                  `总 Token　${tokens(total[index]!)}`,
                  averages.has('short') && short[index] != null ? `${averageName(shortN)}　${tokens(short[index]!)}` : null,
                  averages.has('long') && long[index] != null ? `${averageName(longN)}　${tokens(long[index]!)}` : null,
                  `有效 Token　${tokens(effective[index]!)}`,
                  hit[index] != null ? `缓存命中率　${hit[index]!.toFixed(1)}%` : null,
                  `活跃会话　${points[index]!.sessions}`,
                ]}
              />
            </>
          )}
        </div>
      </section>

      <div className="grid2">
        {(() => {
          const activeTrendTools = TOOL_KEYS.filter(tool => daily.some(day => toolTokensOf(day, tool.key) > 0));
          const seriesTools = activeTrendTools.length ? activeTrendTools : TOOL_KEYS.filter(tool => tool.key === 'codex' || tool.key === 'claude_code' || tool.key === 'api');
          return (
            <Panel className="trend-panel" title="AI 工具构成趋势" sub={`来源每日 Token、活跃会话与单会话消耗 · ${rangeLabel}`}
              formula={'每会话 Token = 当日总 Token / 当日活跃会话数\n占比模式 = 各工具 Token / 当日总 Token'}
              extra={<Seg label="构成方式" value={toolMode} options={[['abs', '绝对值'], ['pct', '占比']]} onChange={setToolMode} />}>
              {!hasData ? <Empty>还没有用量数据</Empty> : (
                <TrendChart label="AI 工具构成趋势" width={560} labels={labels} tickEvery={tickCompact(range)} panes={[
                  { title: toolMode === 'pct' ? '工具占比' : '工具 Token', h: 138, fmt: toolMode === 'pct' ? value => `${Math.round(value)}%` : axisTokens, ...(toolMode === 'pct' ? { max: 100 } : {}), series: [
                    { kind: 'stack', percent: toolMode === 'pct', keys: seriesTools.map(tool => ({ name: tool.label, color: TOOL_COLOR(tool.key), vals: daily.map(day => toolTokensOf(day, tool.key)) })) },
                  ] },
                  { title: '活跃会话', h: 52, fmt: value => `${Math.round(value)}`, series: [{ kind: 'bars', name: '会话数', color: '#5598e7', vals: daily.map(day => day.sessions) }] },
                  { title: '每会话 Token', h: 48, fmt: axisTokens, series: [{ kind: 'line', name: '均值', color: '#6a4ce2', vals: perSession, width: 1.6, dots: range <= 14 }] },
                ]} tipRows={index => {
                  const day = daily[index]!;
                  return [
                    labels[index]!,
                    ...seriesTools.map(tool => {
                      const v = toolTokensOf(day, tool.key);
                      return `${tool.label}　${tokens(v)} · ${percent(v, day.total)}`;
                    }),
                    `活跃会话　${day.sessions}`,
                    perSession[index] != null ? `每会话　${tokens(perSession[index]!)}` : null,
                  ];
                }} />
              )}
            </Panel>
          );
        })()}

        <Panel className="trend-panel" title="等价成本趋势" sub={`${costCaption(summary.price)} · 区间日均 ${yuan(costAverage)}`}
          formula={'每日成本 = 当日全部模型用量按价目表折算的金额合计\n5 日均值 = 过去 5 日成本滑动平均'}>
          {!hasData ? <Empty>还没有用量数据</Empty> : (
            <TrendChart label="等价成本趋势" width={560} labels={labels} tickEvery={tickCompact(range)} panes={[
              { title: '每日成本', h: 162, fmt: yuanAxis, series: [
                { kind: 'area', name: '成本', color: '#0f62fe', vals: cost },
                { kind: 'line', name: '5 日均值', color: '#f47230', vals: costMa, width: 1.6 },
                { kind: 'ref', name: `日均 ${yuan(costAverage)}`, v: costAverage },
              ] },
              { title: '成本构成', h: 114, fmt: yuanAxis, series: [{ kind: 'stackbars', keys: [
                { name: '缓存读取', color: CAT[0], vals: parts.map(part => part.cacheRead) },
                { name: '输入', color: CAT[1], vals: parts.map(part => part.input) },
                { name: '输出', color: CAT[2], vals: parts.map(part => part.output) },
                { name: '缓存写入', color: CAT[3], vals: parts.map(part => part.cacheWrite) },
              ] }] },
            ]} tipRows={index => [labels[index]!, `成本　${yuan(cost[index]!)}`, costMa[index] != null ? `5 日均值　${yuan(costMa[index]!)}` : null,
              `缓存读取　${yuan(parts[index]!.cacheRead)}`, `输入　${yuan(parts[index]!.input)}`, `输出　${yuan(parts[index]!.output)}`, `缓存写入　${yuan(parts[index]!.cacheWrite)}`]} />
          )}
        </Panel>
      </div>

      <div className="grid2">
        <ValueTrend statistics={statistics} tasks={tasks} dates={summary.range.dates} range={range} rangeLabel={rangeLabel} />
        <Panel className="trend-panel" title="成员趋势" sub={`${memberMode === 'score' ? '每日任务价值总分对比' : '每日 Token 走势对比'} · ${rangeLabel}`}
          formula={'绝对值 = 成员当日总 Token\n相对首日 = 成员当日 Token / 成员首日 Token × 100\n任务总分 = 成员当日已完成工作任务 10 分制得分合计'}
          extra={<Seg label="成员趋势方式" value={memberMode} options={[['abs', 'Token'], ['index', '相对首日'], ['score', '任务总分']]} onChange={setMemberMode} />}>
          {memberMode === 'score' && !tasks ? <Loading /> : !hasData ? <Empty>还没有用量数据</Empty> : (
            <TrendChart label="成员趋势" width={560} labels={labels} tickEvery={tickCompact(range)} panes={[
              { title: memberMode === 'score' ? '每日任务总分（10 分制求和）' : memberMode === 'index' ? 'Token 指数（首日 = 100）' : '每日 Token', h: 318, fmt: memberMode === 'score' ? value => `${Number(value.toFixed(1))}` : memberMode === 'index' ? value => `${Math.round(value)}` : axisTokens, series: [
                ...(memberMode === 'index' ? [{ kind: 'ref' as const, name: '首日 100', v: 100 }] : []),
                ...memberSeries,
              ] },
            ]} tipRows={index => [
              labels[index]!,
              ...summary.members.map(member => memberMode === 'score'
                ? `${member.name}　${memberDailyScores.get(member.id)?.[index] ?? 0} 分`
                : `${member.name}　${tokens(member.daily[index] ?? 0)}`),
            ]} />
          )}
        </Panel>
      </div>

      <div className="grid2">
        <Panel title={slope.headline} sub={`${slope.leftHeader} vs ${slope.rightHeader} 演变（斜率图）`} formula={slope.formula}>
          <SlopeChart rows={slope.rows} leftHeader={slope.leftHeader} rightHeader={slope.rightHeader} ariaLabel="前后半程趋势对比" />
        </Panel>
        <Panel title={diverging.headline} sub={diverging.sub} formula={diverging.sub}>
          <DivergingBarChart rows={diverging.rows} leftLegend="← 低于均值" rightLegend="高于均值 →" ariaLabel="区间偏离分布" />
        </Panel>
      </div>
    </>
  );
}

function hourlyPoints(hourly: Hourly) {
  const byKey = new Map(hourly.hours.map(row => [`${row.date}|${row.hour}`, row]));
  const points = hourly.dates.flatMap(date => Array.from({ length: 24 }, (_, hour) => {
    const row = byKey.get(`${date}|${hour}`);
    return { label: `${shortDate(date)} ${hour}:00`, day: shortDate(date), total: row?.total ?? 0, input: row?.input ?? 0, output: row?.output ?? 0, cacheRead: row?.cacheRead ?? 0, sessions: row?.sessions ?? 0 };
  }));
  const last = points.length - 1 - [...points].reverse().findIndex(point => point.total > 0);
  return last >= 0 && last < points.length ? points.slice(0, last + 1) : points;
}

function Structure({ summary, rangeLabel, tasks, statistics }: { summary: Summary; rangeLabel: string; tasks: ValueTask[] | null; statistics?: DashboardTaskStatistics | undefined }) {
  const t = summary.totals;
  const tools = Object.fromEntries(
    TOOL_KEYS.map(tool => [tool.key, summary.members.reduce((a, m) => a + (m.tools[tool.key] ?? 0), 0)]),
  ) as Record<string, number>;
  const topModels = summary.models.slice(0, 7).map(model => ({ name: model.model, v: model.total }));
  if (summary.models.length > 7) topModels.push({ name: '其他', v: summary.models.slice(7).reduce((a, m) => a + m.total, 0) });
  const usedTools = TOOL_KEYS.filter(tool => (tools[tool.key] ?? 0) > 0);
  const waffle = useMemo(() => buildWaffleData(summary, tasks, statistics), [summary, tasks, statistics]);
  const efficiency = useMemo(() => buildEfficiencyBenchmarks(summary, tasks, statistics), [summary, tasks, statistics]);

  const toolsTotal = Object.values(tools).reduce((sum, value) => sum + value, 0);
  const topToolEntry = [...usedTools].sort((a, b) => ((tools as Record<string, number>)[b.key] ?? 0) - ((tools as Record<string, number>)[a.key] ?? 0))[0];
  const toolHeadline = topToolEntry && toolsTotal > 0
    ? `${topToolEntry.label} 为主力来源，占比 ${percent((tools as Record<string, number>)[topToolEntry.key] ?? 0, toolsTotal)}`
    : 'AI 工具占比';
  const tokenHeadline = t.total > 0
    ? `缓存读取占 ${percent(t.cacheRead, t.total)}，有效输入输出占 ${percent(t.input + t.output, t.total)}`
    : 'Token 类型构成';

  return (
    <>
      <div className="grid3">
        <Panel title={tokenHeadline} sub="Token 类型构成 · 缓存读取单价最低但占量最大">
          <Donut parts={[
            { name: '缓存读取', v: t.cacheRead, color: CAT[0] }, { name: '输入', v: t.input, color: CAT[1] },
            { name: '输出', v: t.output, color: CAT[2] }, { name: '缓存写入', v: t.cacheWrite, color: CAT[3] },
          ]} center={axisTokens(t.total)} sub={`${rangeLabel}合计`} fmt={tokens} />
        </Panel>
        <Panel title={toolHeadline} sub="AI 工具占比 · 按 Token 消耗汇总">
          <Donut parts={TOOL_KEYS.map(tool => ({ name: tool.label, v: (tools as Record<string, number>)[tool.key] ?? 0, color: TOOL_COLOR(tool.key) }))} center={`${usedTools.length} 种`} sub="工作台" fmt={tokens} />
        </Panel>
        <Panel title={waffle.headline} sub={waffle.sub}>
          <WaffleChart items={waffle.items} ariaLabel="任务质量百格图" />
        </Panel>
      </div>
      <div className="grid2">
        <Panel title={efficiency.bulletHeadline} sub="全量效能基准子弹图 · 黑色竖线为推荐目标线" formula={'缓存命中率 = cacheRead / (cacheRead + input)\n评估覆盖率 = 已评估任务数 / 总任务数\n高价值 Token = (A+B 级任务 Token) / 已评估任务总 Token'}>
          <BulletChart rows={efficiency.bullets} ariaLabel="核心效能基准子弹图" />
        </Panel>
        <Panel title={efficiency.radarHeadline} sub="6 项全量运行与质量维度轮廓对照" formula="6 轴归一化至 0–100 轮廓对照：缓存命中率、平均价值分（满分 10）、A 级占比、评估覆盖率、高价值 Token 占比、成员活跃率">
          <RadarChart axes={efficiency.radarAxes} currentLabel="当前表现" benchmarkLabel="推荐基准" ariaLabel="多维效能雷达图" />
        </Panel>
      </div>
      <div className="grid2">
        <Panel title="模型 Token 排行" sub={`${summary.models.length} 个模型`} bodyTop>
          {topModels.length ? <HBars rows={topModels} fmt={tokens} /> : <Empty>暂无数据</Empty>}
        </Panel>
        <Panel title="成员工具构成" sub="各成员 Token 在工具间的分布（100% 堆叠）" bodyTop>
          <Stack100 rows={summary.members.map(member => ({ name: member.name, parts: member.tools as Record<string, number> }))} keys={TOOL_KEYS.map(tool => ({ key: tool.key, label: tool.label, color: TOOL_COLOR(tool.key) }))} />
          <Legend items={usedTools.map(tool => [tool.label, TOOL_COLOR(tool.key)] as const)} />
        </Panel>
      </div>
    </>
  );
}

/** 04 时段与节奏：7×24 热力矩阵 + 24 小时集中度直方图 + 星期节奏分布。 */
function RhythmSection({ summary, hourly, hourlyError, selectedName, isHistoricalMonth }: { summary: Summary; hourly: Hourly | null; hourlyError: boolean; selectedName: string; isHistoricalMonth: boolean }) {
  const rhythm = useMemo(() => buildTimeRhythm(summary, hourly), [summary, hourly]);
  return (
    <>
      <Panel title="时段热力" sub={`${selectedName} · 按小时汇总 · 近 7 天${isHistoricalMonth ? '（历史月份分时数据暂仅覆盖最近 7 天）' : ''}${hourly && rhythm.byHour.some(h => h.total > 0) ? ` · 峰值 ${rhythm.peakHour}:00` : ''}`}>
        {hourly ? <HourHeat hourly={hourly} /> : hourlyError ? <Empty>分时数据加载失败</Empty> : <Loading />}
      </Panel>
      <div className="grid2">
        <Panel title={rhythm.hourHeadline} sub="24 小时活跃分布直方图（近 7 天按小时聚合）">
          <HourHistogram hours={rhythm.byHour} workShare={rhythm.workShare} peakHour={rhythm.peakHour} ariaLabel="24 小时活跃分布" />
        </Panel>
        <Panel title={rhythm.weekdayHeadline} sub="周一至周日日均 Token 节奏 · 虚线为整体日均">
          <WeekdayBars days={rhythm.weekdays} ariaLabel="星期活跃节奏" />
        </Panel>
      </div>
    </>
  );
}

function HourHeat({ hourly }: { hourly: Hourly }) {
  const byKey = new Map(hourly.hours.map(row => [`${row.date}|${row.hour}`, row.total]));
  return (
    <Heatmap
      rows={hourly.dates}
      value={(date, hour) => byKey.get(`${date}|${hour}`) ?? 0}
      rowLabel={dayLabel}
      tip={(date, hour, value) => `${dayLabel(date)} ${hour}:00\n${tokens(value)}`}
    />
  );
}

/** 06 成员全景：多维矩阵热力图 + 今日与日均分组双柱 + 带趋势折线与个人 OKR 聚焦度的员工明细表。 */
function MemberPanoramaSection({ summary, range, rangeLabel, colorOf, tasks, statistics, okrMembers, selectedMemberId, onSelectMember }: {
  summary: Summary;
  range: number;
  rangeLabel: string;
  colorOf: (id: string) => string;
  tasks: readonly ValueTask[];
  statistics?: DashboardTaskStatistics | undefined;
  okrMembers?: readonly DashboardOkrMemberItem[] | null | undefined;
  selectedMemberId: string | null;
  onSelectMember: (id: string) => void;
}) {
  const panorama = useMemo(() => buildMemberPanorama(summary, range, tasks, statistics), [summary, range, tasks, statistics]);
  const isHistoricalMonth = Boolean(summary.range.month && summary.range.isCurrentMonth === false);
  const lastDayName = isHistoricalMonth ? `月末 (${shortDate(summary.range.to)})` : '今日 Token';
  return (
    <>
      <div className="grid2">
        <Panel title={panorama.matrixHeadline} sub="成员 × 6 维效能矩阵热力图（含任务总分，分值越高蓝色越深）" bodyTop>
          <MatrixHeatmap rows={panorama.matrixRows} columns={panorama.columns} ariaLabel="成员多维效能矩阵" />
        </Panel>
        <Panel title={panorama.compareHeadline} sub={`${isHistoricalMonth ? `月末 (${shortDate(summary.range.to)})` : '今日'}用量与${rangeLabel}日均双柱对比`} bodyTop>
          <GroupedCompareBars rows={panorama.todayVsAvg} aName={lastDayName} bName={`${rangeLabel}日均`} fmt={axisTokens} ariaLabel="今日与日均对比" />
        </Panel>
      </div>
      <Comparison members={summary.members} rangeLabel={rangeLabel} colorOf={colorOf} tasks={tasks} statistics={statistics} okrMembers={okrMembers} selectedMemberId={selectedMemberId} onSelectMember={onSelectMember} />
    </>
  );
}

function Comparison({ members, rangeLabel, colorOf, tasks, statistics, okrMembers, selectedMemberId, onSelectMember }: {
  members: readonly MemberSummary[];
  rangeLabel: string;
  colorOf: (id: string) => string;
  tasks: readonly ValueTask[];
  statistics?: DashboardTaskStatistics | undefined;
  okrMembers?: readonly DashboardOkrMemberItem[] | null | undefined;
  selectedMemberId: string | null;
  onSelectMember: (id: string) => void;
}) {
  const [kindFilter, setKindFilter] = useState<'all' | 'human' | 'agent'>('all');
  const [sortBy, setSortBy] = useState<'default' | 'scoreSum' | 'doneCount'>('default');
  const hasAgents = members.some(m => m.kind === 'agent');
  const visible = useMemo(() => {
    const base = kindFilter === 'all' ? members : members.filter(m => m.kind === kindFilter);
    if (sortBy === 'default') return base;
    const statOf = (id: string) => statistics?.members.find(row => row.memberId === id);
    return [...base].sort((a, b) => {
      const sa = statOf(a.id), sb = statOf(b.id);
      if (sortBy === 'scoreSum') return (sb?.doneScoreSum ?? 0) - (sa?.doneScoreSum ?? 0) || (sb?.doneCount ?? 0) - (sa?.doneCount ?? 0);
      return (sb?.doneCount ?? 0) - (sa?.doneCount ?? 0) || (sb?.doneScoreSum ?? 0) - (sa?.doneScoreSum ?? 0);
    });
  }, [members, kindFilter, sortBy, statistics]);
  const max = Math.max(...visible.map(member => member.totals.total), 1);
  const topTool = (member: MemberSummary) => TOOL_KEYS.map(tool => ({ label: tool.label, value: member.tools[tool.key] ?? 0 })).filter(tool => tool.value > 0).sort((a, b) => b.value - a.value)[0]?.label ?? '—';
  const okrByMember = useMemo(() => new Map((okrMembers ?? []).map(item => [item.memberId, item])), [okrMembers]);
  return (
    <section className="panel lumen-card">
      <div className="panel-head">
        <div className="lumen-card-head">
          <h3>员工对比明细</h3>
          <div className="muted lumen-card-sub">点击成员行可切换至该成员个人数据看板与个人 OKR 视角，再次点击恢复全部</div>
        </div>
        <div className="trend-ctrl">
          {hasAgents && (
            <Seg label="成员类型" value={kindFilter} options={[['all', '全部'], ['human', '仅员工'], ['agent', '仅 Agent']]} onChange={setKindFilter} />
          )}
          <Seg label="排序" value={sortBy} options={[['default', '默认'], ['scoreSum', '按总分'], ['doneCount', '按任务数']]} onChange={setSortBy} />
        </div>
      </div>
      <div className="table-wrap lumen-member-table">
        <table>
          <thead>
            <tr>
              <th>成员</th>
              <th>{rangeLabel} Token</th>
              <th>走势</th>
              <th className="r">等价成本</th>
              <th className="r">完成任务</th>
              <th className="r">任务总分</th>
              <th className="r">均分(/10)</th>
              <th className="r">A 级占比</th>
              <th className="r">单任务成本</th>
              <th className="r">个人 OKR</th>
              <th className="r">目标聚焦度</th>
              <th>主力工具</th>
              <th>主力模型</th>
              <th>日报</th>
            </tr>
          </thead>
          <tbody>{visible.map(member => {
            const okrRow = okrByMember.get(member.id);
            const focusPct = okrRow && okrRow.totalTaskTokens > 0 ? Math.round((okrRow.alignedTokens / okrRow.totalTaskTokens) * 100) : null;
            return (
            <tr
              key={member.id}
              className={`click${selectedMemberId === member.id ? ' selected' : ''}`}
              tabIndex={0}
              aria-pressed={selectedMemberId === member.id}
              onClick={() => onSelectMember(member.id)}
              onKeyDown={event => {
                if (event.key === 'Enter' || event.key === ' ') {
                  event.preventDefault();
                  onSelectMember(member.id);
                }
              }}
            >
              <td><div className="who"><i className="sw lg" style={{ background: colorOf(member.id) }} /><div><div className="cell-title">{member.name} {member.kind === 'agent' && <span className="bd purple">Agent</span>}</div></div></div></td>
              <td style={{ minWidth: 146 }}><div className="tt-bar"><i style={{ width: `${(member.totals.total / max) * 100}%` }} /><b>{tokens(member.totals.total)}</b></div></td>
              <td><Sparkline values={member.daily} color={colorOf(member.id)} ariaLabel={`${member.name}每日走势`} /></td>
              <td className="r">{yuan(member.totals.cost)}</td>
              <MemberTaskCells tasks={tasks.filter(task => task.memberId === member.id)} statistics={statistics?.members.find(row => row.memberId === member.id)} />
              <td className="r num nowrap">
                {okrRow?.personalProgress !== null && okrRow?.personalProgress !== undefined
                  ? `${Math.round(okrRow.personalProgress)}%`
                  : okrRow && okrRow.assignedTasks > 0
                    ? `${okrRow.doneTasks}/${okrRow.assignedTasks}任务`
                    : '—'}
              </td>
              <td className="r num nowrap" title={okrRow ? `已关联 OKR 任务 ${okrRow.linkedDailyTasks}/${okrRow.totalDailyTasks} 项 · Token ${tokens(okrRow.alignedTokens)}` : undefined}>
                {focusPct !== null ? `${focusPct}%` : okrRow && okrRow.totalDailyTasks > 0 ? '0%' : '—'}
              </td>
              <td className="nowrap">{topTool(member)}</td>
              <td className="num nowrap">{member.topModel ?? '—'}</td>
              <td className="nowrap" onClick={event => event.stopPropagation()}>
                <Link className="link" to={`/digest?member=${member.id}`}>清单 →</Link>
              </td>
            </tr>
            );
          })}</tbody>
        </table>
      </div>
    </section>
  );
}

function MemberTaskCells({ tasks, statistics }: { tasks: readonly ValueTask[]; statistics?: TaskStatistics | undefined }) {
  const scored = scoredOf(tasks);
  const doneList = tasks.filter(task => !task.private && task.status !== 'doing' && task.type !== '个人与行政');
  const doneScoredList = doneList.filter(task => task.score !== null);
  const count = statistics?.count ?? tasks.length;
  const doneCount = statistics?.doneCount ?? doneList.length;
  const doneScored = statistics?.doneScored ?? doneScoredList.length;
  const doneScoreSum = statistics?.doneScoreSum ?? doneScoredList.reduce((sum, task) => sum + task.score!, 0);
  const scoredCount = statistics?.scored ?? scored.length;
  const avg = doneScored > 0 ? doneScoreSum / doneScored : null;
  return (
    <>
      <td className="r num">{doneCount || '—'}</td>
      <td className="r num"><b>{doneScored ? pointsSum10(doneScoreSum) : '—'}</b></td>
      <td className="r num">{avg === null ? '—' : points10(avg)}</td>
      <td className="r">{scoredCount ? percent(statistics?.a ?? scored.filter(task => task.grade === 'A').length, scoredCount) : '—'}</td>
      <td className="r">{count ? yuan((statistics?.cost ?? tasks.reduce((sum, task) => sum + task.cost, 0)) / count) : '—'}</td>
    </>
  );
}

/** 任务价值趋势：支持切换「累计总分与完成数」或「单任务均分区间（满分 10）」。 */
function ValueTrend({ tasks, dates, range, rangeLabel, statistics }: { tasks: ValueTask[] | null; dates: readonly string[]; range: number; rangeLabel: string; statistics?: DashboardTaskStatistics | undefined }) {
  const [mode, setMode] = useState<'sum' | 'avg'>('sum');
  const labels = dates.map(shortDate);
  const byDay = dates.map(date => (tasks ?? []).filter(task => task.date === date));
  const scoredDay = byDay.map(scoredOf);
  const stats = dates.map(date => statistics?.days.find(row => row.date === date));
  const hi = scoredDay.map((list, index) => (statistics ? (stats[index]?.max !== null && stats[index]?.max !== undefined ? stats[index]!.max! / 10 : null) : list.length ? Math.max(...list.map(task => task.score!)) / 10 : null));
  const lo = scoredDay.map((list, index) => (statistics ? (stats[index]?.min !== null && stats[index]?.min !== undefined ? stats[index]!.min! / 10 : null) : list.length ? Math.min(...list.map(task => task.score!)) / 10 : null));
  const avgRaw = scoredDay.map((list, index) => (statistics ? (stats[index]?.doneScored ? stats[index]!.doneScoreSum / stats[index]!.doneScored : null) : (() => { const ds = list.filter(t => !t.private && t.status !== 'doing' && t.type !== '个人与行政'); return ds.length ? ds.reduce((s, t) => s + t.score!, 0) / ds.length : null; })()));
  const avg = avgRaw.map(v => (v === null ? null : v / 10));
  const dailyScoreSum = byDay.map((list, index) => {
    if (statistics) return Math.round(stats[index]?.doneScoreSum ?? 0) / 10;
    const raw = list.filter(t => !t.private && t.status !== 'doing' && t.type !== '个人与行政' && t.score !== null).reduce((s, t) => s + t.score!, 0);
    return Math.round(raw) / 10;
  });
  const dailyDoneCount = byDay.map((list, index) => (statistics ? stats[index]?.doneCount ?? 0 : list.filter(t => !t.private && t.status !== 'doing' && t.type !== '个人与行政').length));
  const unitCost = byDay.map((list, index) => (statistics ? (stats[index]?.count ? stats[index]!.cost / stats[index]!.count : null) : list.length ? list.reduce((sum, task) => sum + task.cost, 0) / list.length : null));
  const types = collectTaskTypes(tasks, statistics).filter(type => (statistics ? statistics.types.some(row => (row.type ?? UNTYPED) === type) : (tasks ?? []).some(task => task.type === type)));
  const countType = (index: number, type: string) => (statistics ? statistics.dayTypes.find(row => row.date === dates[index] && (row.type ?? UNTYPED) === type)?.count ?? 0 : byDay[index]!.filter(task => task.type === type).length);
  const hasTasks = Boolean(statistics?.total.count ?? tasks?.length);
  const tickCompact = range > 14 ? 5 : range > 7 ? 3 : 1;
  return (
    <Panel className="trend-panel" title="任务价值趋势" sub={`${mode === 'sum' ? '每日已完成任务价值总分、类型构成与单任务成本' : '每日单任务价值分区间与均分（满分 10）'} · ${rangeLabel}`}
      formula={'每日总分 = 当日已完成工作任务 10 分制求和\n价值均分 = 当日 Σ分 / 当日已评估任务数（满分 10）\n单任务成本 = 当日任务总成本 / 当日任务数'}
      extra={<Seg label="价值趋势模式" value={mode} options={[['sum', '每日总分'], ['avg', '单任务均分']]} onChange={setMode} />}>
      {!tasks ? <Loading /> : !hasTasks ? <Empty>{NO_TASKS}</Empty> : (
        <TrendChart label="任务价值趋势" width={560} labels={labels} tickEvery={tickCompact} panes={[
          mode === 'sum'
            ? { title: '每日任务总分', h: 138, fmt: value => `${Number(value.toFixed(1))}`, series: [
              { kind: 'area', name: '任务总分', color: '#0f62fe', vals: dailyScoreSum },
              { kind: 'line', name: '5 日均线', color: '#f47230', vals: movingAverage(dailyScoreSum, 5), width: 1.5 },
            ] }
            : { title: '价值分（满分 10）', h: 138, fmt: value => `${Number(value.toFixed(1))}`, min: 0, max: 10, series: [
              { kind: 'ref', name: '8 分参考', v: 8 },
              { kind: 'ref', name: '6 分参考', v: 6 },
              { kind: 'band', name: '区间', color: '#0f62fe', hi, lo },
              { kind: 'line', name: '均值', color: '#0f62fe', vals: avg, dots: range <= 14 },
            ] },
          { title: '任务类型', h: 56, fmt: value => `${Math.round(value)}`, series: [{ kind: 'stackbars', keys: types.map(type => ({ name: type, color: typeColor(type), vals: byDay.map((_, index) => countType(index, type)) })) }] },
          { title: '单任务成本', h: 48, fmt: yuanAxis, series: [{ kind: 'line', name: '均值', color: '#f47230', vals: unitCost, dots: range <= 14, width: 1.6 }] },
        ]} tipRows={index => [
          labels[index]!,
          `完成任务　${dailyDoneCount[index]} 项 · 当日总分 ${dailyScoreSum[index]} 分`,
          avgRaw[index] !== null ? `单任务分　均 ${points10(avgRaw[index])} · 高 ${hi[index] !== null && hi[index] !== undefined ? points10(hi[index]! * 10) : '—'} · 低 ${lo[index] !== null && lo[index] !== undefined ? points10(lo[index]! * 10) : '—'}` : (statistics ? stats[index]?.count : byDay[index]!.length) ? '当日任务待评估' : '当日无任务',
          ...types.filter(type => countType(index, type) > 0).map(type => `${type}　${countType(index, type)} 项`),
          unitCost[index] != null ? `单任务成本　${yuan(unitCost[index]!)}` : null,
        ]} />
      )}
    </Panel>
  );
}

/** 03 任务树状图、类型/项目统计、价值 × 消耗四象限、成员总分排行与单任务成本、区间哑铃图与玫瑰图。 */
function TaskSections({ tasks, members, colorOf, statistics }: { tasks: readonly ValueTask[]; members: readonly MemberSummary[]; colorOf: (id: string) => string; statistics?: DashboardTaskStatistics | undefined }) {
  const [treeMode, setTreeMode] = useState<'tokens' | 'count' | 'score'>('tokens');
  const [groupTab, setGroupTab] = useState<'type' | 'project'>('type');
  const [rankMode, setRankMode] = useState<'sum' | 'avg'>('sum');
  const visuals = useMemo(() => buildTaskVisuals(tasks, statistics), [tasks, statistics]);
  const types = collectTaskTypes(tasks, statistics).map(type => {
    const list = tasks.filter(task => task.type === type);
    const doneList = list.filter(t => !t.private && t.status !== 'doing' && t.type !== '个人与行政');
    const doneScoredList = doneList.filter(t => t.score !== null);
    const stat = statistics?.types.find(row => (row.type ?? UNTYPED) === type);
    const doneScored = stat?.doneScored ?? doneScoredList.length;
    const doneScoreSum = stat?.doneScoreSum ?? doneScoredList.reduce((s, t) => s + t.score!, 0);
    return { type, n: stat?.count ?? list.length, doneCount: stat?.doneCount ?? doneList.length, doneScored, doneScoreSum, tokens: stat?.tokens ?? list.reduce((sum, task) => sum + task.tokens, 0), score: doneScored > 0 ? doneScoreSum / doneScored : null };
  }).filter(row => row.n).sort((a, b) => b.doneScoreSum - a.doneScoreSum || b.n - a.n);

  const projects = useMemo(() => {
    if (statistics?.projects?.length) {
      return [...statistics.projects]
        .map(row => ({
          name: row.project || '未命名项目',
          n: row.count,
          doneCount: row.doneCount,
          doneScored: row.doneScored,
          doneScoreSum: row.doneScoreSum,
          score: row.doneScored ? row.doneScoreSum / row.doneScored : null,
          tokens: row.tokens,
        }))
        .sort((a, b) => b.doneScoreSum - a.doneScoreSum || b.n - a.n);
    }
    const map = new Map<string, ValueTask[]>();
    for (const task of tasks) {
      const key = task.project || '未命名项目';
      const list = map.get(key) ?? [];
      list.push(task);
      map.set(key, list);
    }
    return [...map.entries()].map(([name, list]) => {
      const doneList = list.filter(t => !t.private && t.status !== 'doing' && t.type !== '个人与行政');
      const doneScoredList = doneList.filter(t => t.score !== null);
      const doneScoreSum = doneScoredList.reduce((s, t) => s + t.score!, 0);
      return {
        name,
        n: list.length,
        doneCount: doneList.length,
        doneScored: doneScoredList.length,
        doneScoreSum,
        score: doneScoredList.length ? doneScoreSum / doneScoredList.length : null,
        tokens: list.reduce((s, t) => s + t.tokens, 0),
      };
    }).sort((a, b) => b.doneScoreSum - a.doneScoreSum || b.n - a.n);
  }, [tasks, statistics]);

  const activeRows = groupTab === 'type'
    ? types.map(row => ({ name: row.type, color: typeColor(row.type), n: row.n, doneCount: row.doneCount, doneScored: row.doneScored, doneScoreSum: row.doneScoreSum, score: row.score, tokens: row.tokens }))
    : projects.map((row, index) => ({ name: row.name, color: CAT[index % CAT.length]!, n: row.n, doneCount: row.doneCount, doneScored: row.doneScored, doneScoreSum: row.doneScoreSum, score: row.score, tokens: row.tokens }));
  const maxN = Math.max(...activeRows.map(row => row.n), 1);
  const maxScoreSum = Math.max(...activeRows.map(row => row.doneScoreSum), 1);
  const maxTokens = Math.max(...activeRows.map(row => row.tokens), 1);

  const perMember = members.map(member => {
    const list = tasks.filter(task => task.memberId === member.id);
    const doneList = list.filter(t => !t.private && t.status !== 'doing' && t.type !== '个人与行政');
    const doneScoredList = doneList.filter(t => t.score !== null);
    const stat = statistics?.members.find(row => row.memberId === member.id);
    const doneScored = stat?.doneScored ?? doneScoredList.length;
    const doneScoreSum = stat?.doneScoreSum ?? doneScoredList.reduce((s, t) => s + t.score!, 0);
    return {
      id: member.id,
      name: member.name,
      n: stat?.count ?? list.length,
      doneCount: stat?.doneCount ?? doneList.length,
      doneScored,
      doneScoreSum,
      score: doneScored > 0 ? doneScoreSum / doneScored : null,
      cost: stat ? (stat.count ? stat.cost / stat.count : null) : list.length ? list.reduce((sum, task) => sum + task.cost, 0) / list.length : null,
    };
  }).filter(row => row.n);

  if (!tasks.length) return <div className="grid-73"><Panel title="任务树状图"><Empty>{NO_TASKS}</Empty></Panel><Panel title="类型与项目统计"><Empty>{NO_TASKS}</Empty></Panel></div>;
  const treeTasks: ValueTask[] = [...tasks];
  for (const type of types) {
    const sample = tasks.filter(task => task.type === type.type);
    const remaining = type.n - sample.length;
    if (remaining > 0) {
      const sampleScoreSum = sample.filter(t => !t.private && t.status !== 'doing' && t.type !== '个人与行政' && t.score !== null).reduce((s, t) => s + t.score!, 0);
      treeTasks.push({
        id: `other:${type.type}`, memberId: '', memberName: '', date: '',
        title: `其他 ${remaining} 项`, type: type.type,
        tokens: Math.max(0, type.tokens - sample.reduce((sum, task) => sum + task.tokens, 0)),
        cost: 0, score: null, grade: null, taskCount: remaining,
        scoreSum: Math.max(0, type.doneScoreSum - sampleScoreSum),
      });
    }
  }
  return (
    <>
      <div className="grid-73">
        <Panel title="任务树状图" sub={treeMode === 'count' ? '面积 = 任务数，看时间花在哪类工作' : treeMode === 'score' ? '面积 = 已完成任务价值总分（10 分制求和），看高价值产出流向' : '面积 = Token 消耗，看消耗流向哪类工作'}
          extra={<Seg label="树状图面积" value={treeMode} options={[['tokens', 'Token'], ['count', '任务数'], ['score', '价值总分']]} onChange={setTreeMode} />}>
          <Treemap tasks={treeTasks} mode={treeMode} />
        </Panel>
        <Panel title={groupTab === 'type' ? '类型统计' : '项目统计'} sub="任务数、价值总分（求和）与 Token" bodyTop
          extra={<Seg label="统计维度" value={groupTab} options={[['type', '按类型'], ['project', '按项目']]} onChange={setGroupTab} />}>
          <div className="type-table">
            <div className="tt-head"><span>{groupTab === 'type' ? '类型' : '项目'}</span><span>任务数</span><span>价值总分</span><span>Token</span></div>
            {activeRows.slice(0, 12).map(row => (
              <div className="tt-row" key={row.name} data-tip={`${row.name}\n共 ${row.n} 项（完成 ${row.doneCount} 项）\n价值总分 ${pointsSum10(row.doneScoreSum)} 分${row.score !== null ? ` · 均分 ${points10(row.score)} / 10` : ' · 待评估'}\nToken ${tokens(row.tokens)}`}>
                <span className="clip"><i className="sw" style={{ background: row.color }} />{row.name}</span>
                <span className="tt-bar"><i style={{ width: `${(row.n / maxN) * 100}%` }} /><b>{row.n}</b></span>
                <span className="tt-bar">{row.doneScored > 0 ? <><i style={{ width: `${row.doneScoreSum > 0 ? Math.max((row.doneScoreSum / maxScoreSum) * 100, 2) : 0}%` }} /><b>{pointsSum10(row.doneScoreSum)}</b></> : <b>—</b>}</span>
                <span className="tt-bar"><i style={{ width: `${Math.max((row.tokens / maxTokens) * 100, 1)}%` }} /><b>{tokens(row.tokens)}</b></span>
              </div>
            ))}
          </div>
        </Panel>
      </div>
      <div className="grid2">
        <Panel title={visuals.rangeHeadline} sub="各任务类型价值分分布区间（最低—均值—最高，满分 10）">
          <ScoreRangeChart rows={visuals.rangeRows} ariaLabel="任务类型价值分区间" />
        </Panel>
        <Panel title={visuals.roseHeadline} sub="南丁格尔玫瑰图 · 按任务类型消耗规模展开">
          <RoseChart slices={visuals.roseSlices} ariaLabel="任务类型投入玫瑰图" />
        </Panel>
      </div>
      <div className="grid-73">
        <Panel title="价值 × 消耗" sub={`每个点是一项任务；横轴 Token（对数），纵轴价值分（满分 10）${statistics && statistics.total.scored > scoredOf(tasks).length ? `；展示 ${scoredOf(tasks).length} / ${statistics.total.scored} 项` : '；左上为高价值、低消耗'}`}>
          {scoredOf(tasks).length ? <ValueScatter tasks={tasks} medianTokens={statistics?.total.medianTokens} /> : <Empty>{NO_SCORES}</Empty>}
        </Panel>
        <div className="stack">
          <Panel
            title={rankMode === 'sum' ? '成员任务价值总分排行' : '成员平均价值分'}
            sub={rankMode === 'sum' ? '已完成工作任务 10 分制求和' : '满分 10'}
            bodyTop
            extra={<Seg label="成员价值排行" value={rankMode} options={[['sum', '总分'], ['avg', '均分']]} onChange={setRankMode} />}
          >
            {rankMode === 'sum'
              ? (perMember.some(row => row.doneScored > 0)
                ? <HBars rows={[...perMember].filter(row => row.doneScored > 0).sort((a, b) => b.doneScoreSum - a.doneScoreSum).map(row => ({ name: `${row.name}（${row.doneCount}项）`, v: row.doneScoreSum, color: colorOf(row.id) }))} fmt={value => `${pointsSum10(value)} 分`} />
                : <Empty>{NO_SCORES}</Empty>)
              : (perMember.some(row => row.score !== null)
                ? <HBars rows={[...perMember].filter(row => row.score !== null).sort((a, b) => b.score! - a.score!).map(row => ({ name: row.name, v: Math.round(row.score!), color: colorOf(row.id) }))} fmt={value => `${points10(value)} / 10`} />
                : <Empty>{NO_SCORES}</Empty>)}
          </Panel>
          <Panel title="成员单任务成本" sub="越短越省" bodyTop>
            <HBars rows={perMember.map(row => ({ name: row.name, v: row.cost ?? 0, color: colorOf(row.id) }))} fmt={yuan} />
          </Panel>
        </div>
      </div>
    </>
  );
}
