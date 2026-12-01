import { costCaption } from '../../../packages/contracts/src/pricing.js';
import { useMemo, useState, type ReactNode } from 'react';
import { CAT, Donut, Empty, Heatmap, HBars, Legend, NEUTRAL, Stack100, VizTip } from './charts/basic.js';
import { movingAverage, TrendChart, type TrendSeries } from './charts/trend-chart.js';
import { GRADE_COLOR, TASK_TYPES, Treemap, typeColor, UNTYPED, ValueScatter, type ValueTask } from './charts/value.js';
import { TOOL_KEYS, useResource, type DashboardTaskFeed, type DashboardTaskStatistics, type TaskStatistics, type DayRow, type Hourly, type MemberSummary, type Summary } from './dashboard-data.js';
import { axisTokens, percent, shanghaiTime, shortDate, tokens, yuan } from './format.js';
import { TokenValue } from './token-value.js';
import { RefreshButton, useSyncRefresh } from './sync-refresh.js';
import { useAuth } from './auth.js';

type Range = 7 | 14 | 30;
const UP_TO = (n: number) => (n > 14 ? 3 : 1);
const yuanAxis = (fen: number) => (fen / 100 >= 1e4 ? `¥${(fen / 1e6).toFixed(1)}万` : `¥${Math.round(fen / 100)}`);
const change = (a: number, b: number) => (b ? `${a >= b ? '+' : '−'}${Math.abs(((a - b) / b) * 100).toFixed(1)}%` : '—');
const TOOL_COLOR = Object.fromEntries(TOOL_KEYS.map((tool, index) => [tool.key, CAT[index]!])) as Record<string, string>;
const WEEK = ['日', '一', '二', '三', '四', '五', '六'];
const dayLabel = (date: string) => `${shortDate(date)} 周${WEEK[new Date(`${date}T00:00:00Z`).getUTCDay()]}`;
const NO_TASKS = '暂无任务：成员生成日报后显示';
const NO_SCORES = '暂无价值评估：配置模型后自动评估';
const average = (values: readonly number[]) => (values.length ? values.reduce((a, b) => a + b, 0) / values.length : null);
const scoredOf = (tasks: readonly ValueTask[]) => tasks.filter(task => task.score !== null);

function Panel({ title, sub, extra, children, className = '' }: { title: string; sub?: string; extra?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={`panel ${className}`}>
      <div className="panel-head">
        <div><h3>{title}</h3>{sub && <div className="muted" style={{ marginTop: 4 }}>{sub}</div>}</div>
        {extra && <div className="trend-ctrl">{extra}</div>}
      </div>
      <div className="panel-body">{children}</div>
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
  const [range, setRange] = useState<Range>(30);
  const [memberId, setMemberId] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
  const roster = useResource<Summary>('/api/dashboard?days=7', revision, me.member.id);
  const membersQuery = memberId ? `&members=${memberId}` : '';
  const summary = useResource<Summary>(`/api/dashboard?days=${range}${membersQuery}`, revision, me.member.id);
  const hourly = useResource<Hourly>(`/api/dashboard/hourly${memberId ? `?members=${memberId}` : ''}`, revision, me.member.id);
  const taskFeed = useResource<DashboardTaskFeed>(`/api/dashboard/tasks?days=${range}${membersQuery}`, revision, me.member.id);
  const statistics = taskFeed.data?.statistics;
  const loading = [roster, summary, hourly, taskFeed].some(resource => resource.state === 'loading');
  const failed = [roster, summary, hourly, taskFeed].some(resource => resource.state === 'error');
  const refresh = useSyncRefresh({ loading, failed, scope: `${range}:${memberId ?? ''}`, updateDaily: true, reload: () => setRevision(value => value + 1) });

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

  return (
    <>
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
          <Seg label="时间范围" value={range} options={[[7, '7 天'], [14, '14 天'], [30, '30 天']]} onChange={setRange} />
          <RefreshButton refresh={refresh} />
          <button className="btn" type="button" disabled title="导出接口接通后可用">导出</button>
        </div>
      </div>

      {refresh.error && <div className="info form-error" role="alert">{refresh.error}</div>}
      {failed && <div className="info form-error" role="alert">看板数据加载失败，请稍后重试</div>}
      <Metrics summary={summary.data ?? null} range={range} tasks={tasks} statistics={statistics} busy={loading || refresh.pending} />

      <div className="dash-section"><h2>趋势</h2><span className="muted">主图 + 副图共享时间轴，悬停查看同一时点的全部指标</span></div>
      {summary.data
        ? <Trends summary={summary.data} hourly={hourly.data ?? null} range={range} colorOf={colorOf} tasks={tasks} statistics={statistics} />
        : <section className="panel trend-panel"><div className="panel-body"><Loading height={420} /></div></section>}

      <div className="dash-section"><h2>结构分布</h2><span className="muted">近 {range} 天</span></div>
      {summary.data ? <Structure summary={summary.data} range={range} tasks={tasks} statistics={statistics} /> : <div className="grid3"><Loading /><Loading /><Loading /></div>}

      <div className="dash-section"><h2>任务类型与价值</h2><span className="muted">{tasks ? `${statistics?.total.count ?? tasks.length} 项任务 · 他人的私人事务不计入` : ''}</span></div>
      {tasks ? <TaskSections tasks={tasks} statistics={statistics} members={summary.data?.members ?? []} colorOf={colorOf} /> : <div className="grid-73"><Loading /><Loading /></div>}

      <Panel title="时段热力" sub={`${memberId ? everyone.find(member => member.id === memberId)?.name ?? '' : '全部成员'} · 按小时汇总 · 近 7 天`}>
        {hourly.data ? <HourHeat hourly={hourly.data} /> : hourly.state === 'error' ? <Empty>分时数据加载失败</Empty> : <Loading />}
      </Panel>

      <div className="dash-section"><h2>员工对比</h2><span className="muted">图表的明细表</span></div>
      {summary.data ? <Comparison members={summary.data.members} range={range} colorOf={colorOf} tasks={tasks ?? []} statistics={statistics} /> : <section className="panel"><div className="panel-body"><Loading /></div></section>}
    </>
  );
}

function Metrics({ summary, range, tasks, statistics, busy }: { summary: Summary | null; range: Range; tasks: ValueTask[] | null; statistics?: DashboardTaskStatistics | undefined; busy: boolean }) {
  const t = summary?.totals;
  const scored = tasks ? scoredOf(tasks) : [];
  const count = statistics?.total.count ?? tasks?.length ?? 0;
  const scoredCount = statistics?.total.scored ?? scored.length;
  const aCount = statistics?.total.a ?? scored.filter(task=>task.grade==='A').length;
  const avg = statistics ? statistics.total.scored ? statistics.total.scoreSum/statistics.total.scored : null : average(scored.map(task=>task.score!));
  const types = statistics?.types.length ?? (tasks ? new Set(tasks.map(task=>task.type)).size : 0);
  return (
    <div className="metrics" aria-busy={busy}>
      <div className="metric"><span>Token 消耗</span><strong>{t ? <TokenValue value={t.total} /> : '—'}</strong><small>{t ? `日均 ${tokens(t.total / range)}` : ' '}</small></div>
      <div className="metric"><span>等价成本</span><strong>{t ? yuan(t.cost) : '—'}</strong><small>{t ? `缓存读取占 ${percent(t.cacheRead, t.total)}` : ' '}</small></div>
      <div className="metric"><span>任务</span><strong>{tasks ? <>{count}<em>项</em></> : '—'}</strong><small>{tasks ? `${types} 种类型` : ' '}</small></div>
      <div className="metric"><span>平均价值分</span><strong>{avg === null ? '—' : Math.round(avg)}</strong><small>{avg === null ? (count ? '待评估' : '满分 100') : '满分 100'}</small></div>
      <div className="metric"><span>A 级任务占比</span><strong>{scoredCount ? percent(aCount,scoredCount) : '—'}</strong><small>{scoredCount ? `A 级 ${aCount} 项` : count ? '待评估' : ' '}</small></div>
      <div className="metric"><span>单任务成本</span><strong>{count ? yuan((statistics?.total.cost ?? tasks!.reduce((sum,task)=>sum+task.cost,0))/count) : '—'}</strong><small>按任务 Token 折算</small></div>
    </div>
  );
}

function costParts(day: DayRow, price: Summary['price']) {
  if(day.costParts)return day.costParts;
  return {
    cacheRead: (day.cacheRead * (price.cacheRead??0)) / 1e6,
    input: (day.input * (price.input??0)) / 1e6,
    output: (day.output * (price.output??0)) / 1e6,
    cacheWrite: (day.cacheWrite * (price.cacheWrite??0)) / 1e6,
  };
}

function Trends({ summary, hourly, range, colorOf, tasks, statistics }: { summary: Summary; hourly: Hourly | null; range: Range; colorOf: (id: string) => string; tasks: ValueTask[] | null; statistics?: DashboardTaskStatistics | undefined }) {
  const [granularity, setGranularity] = useState<'day' | 'hour'>('day');
  const [averages, setAverages] = useState<Set<'short' | 'long'>>(new Set(['short', 'long']));
  const [toolMode, setToolMode] = useState<'abs' | 'pct'>('abs');
  const [memberMode, setMemberMode] = useState<'abs' | 'index'>('abs');
  const daily = summary.daily;
  const labels = daily.map(day => shortDate(day.date));
  const hasData = summary.totals.total > 0;

  // ---- 1. Token 用量趋势 ----
  const hourMode = granularity === 'hour' && hourly !== null;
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

  // ---- 2. 工具构成 ----
  const perSession = daily.map(day => (day.sessions ? day.total / day.sessions : null));

  // ---- 3. 成本 ----
  const parts = daily.map(day => costParts(day, summary.price));
  const cost = daily.map(day => day.cost);
  const costAverage = cost.reduce((a, b) => a + b, 0) / Math.max(cost.length, 1);
  const costMa = movingAverage(cost, 5);

  // ---- 4. 成员 ----
  const memberSeries: TrendSeries[] = summary.members.map(member => ({
    kind: 'line', name: member.name, color: colorOf(member.id), dots: range <= 14,
    vals: memberMode === 'index' ? member.daily.map(value => (member.daily[0] ? (value / member.daily[0]) * 100 : null)) : member.daily,
  }));

  return (
    <>
      <section className="panel trend-panel">
        <div className="panel-head">
          <div><h3>Token 用量趋势</h3><div className="muted" style={{ marginTop: 4 }}>{summary.members.length === 1 ? summary.members[0]!.name : '全部成员'} · Claude Code + Codex · {hourMode ? '近 7 天，按小时' : `近 ${range} 天，按日`}</div></div>
          <div className="trend-ctrl">
            <Seg label="粒度" value={granularity} options={[['day', '按日'], ['hour', '按小时']]} onChange={setGranularity} />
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
        <div className="panel-body">
          {!hasData ? <Empty>还没有用量数据，成员接入采集器后显示</Empty> : (
            <>
              <div className="trend-summary">
                <div className="ts-main">
                  <span>{hourMode ? `最近一小时 · ${points.at(-1)?.label ?? ''}` : summary.asOf ? `今日 · 截至 ${shanghaiTime(summary.asOf).slice(6)}` : `今日 · ${shortDate(summary.range.to)}`}</span>
                  <strong>{tokens(last)}</strong>
                  <b>较{hourMode ? '上一小时' : '昨日'} {change(last, prev)}</b>
                </div>
                <dl className="ts-stats">
                  <div><dt>{hourMode ? '峰值时段' : '峰值日'}</dt><dd>{tokens(total[peak] ?? 0)}<small>{points[peak]?.label}</small></dd></div>
                  <div><dt>{hourMode ? '时均' : '日均'}</dt><dd>{tokens(sum / Math.max(points.length, 1))}</dd></div>
                  <div><dt>区间累计</dt><dd>{tokens(sum)}</dd></div>
                  <div><dt>等价成本</dt><dd>{yuan(summary.totals.cost)}</dd></div>
                  <div><dt>缓存命中率</dt><dd>{percent(summary.totals.cacheRead, summary.totals.cacheRead + summary.totals.input)}</dd></div>
                </dl>
              </div>
              <TrendChart
                label="Token 用量趋势"
                labels={points.map(point => point.label)}
                tickEvery={hourMode ? 24 : UP_TO(range)}
                {...(hourMode ? { tickLabel: (_: string, index: number) => points[index]!.day } : {})}
                panes={[
                  { title: '总 Token', h: 210, fmt: axisTokens, tag: { vals: total, color: '#0f62fe' }, series: [
                    { kind: 'area', name: '总量', color: '#0f62fe', vals: total },
                    ...(averages.has('short') ? [{ kind: 'line' as const, name: averageName(shortN), color: '#eb6834', vals: short, width: 1.5 }] : []),
                    ...(averages.has('long') ? [{ kind: 'line' as const, name: averageName(longN), color: '#6250d6', vals: long, width: 1.5 }] : []),
                  ] },
                  { title: '有效 Token', h: 72, fmt: axisTokens, series: [{ kind: 'bars', name: '输入+输出', color: '#5598e7', vals: effective }] },
                  { title: '缓存命中率', h: 64, fmt: value => `${value.toFixed(0)}%`, min: Math.max(0, Math.floor(Math.min(...hitValues, 100) - 2)), max: 100, series: [{ kind: 'line', name: '命中率', color: '#1baf7a', vals: hit, width: 1.5 }] },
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
              <div className="legend trend-foot"><span>有效 Token = 输入 + 输出，不含缓存读写</span></div>
            </>
          )}
        </div>
      </section>

      <Panel className="trend-panel" title="AI 工具构成趋势" sub={`各来源每日 Token、活跃会话与每会话消耗 · 近 ${range} 天`}
        extra={<Seg label="构成方式" value={toolMode} options={[['abs', '绝对值'], ['pct', '占比']]} onChange={setToolMode} />}>
        {!hasData ? <Empty>还没有用量数据</Empty> : (
          <TrendChart label="AI 工具构成趋势" labels={labels} tickEvery={UP_TO(range)} panes={[
            { title: toolMode === 'pct' ? '工具占比' : '工具 Token', h: 190, fmt: toolMode === 'pct' ? value => `${Math.round(value)}%` : axisTokens, ...(toolMode === 'pct' ? { max: 100 } : {}), series: [
              { kind: 'stack', percent: toolMode === 'pct', keys: [{ name: 'Codex', color: TOOL_COLOR.codex!, vals: daily.map(day => day.codex) }, { name: 'Claude Code', color: TOOL_COLOR.claude_code!, vals: daily.map(day => day.claudeCode) }, { name: '业务系统', color: TOOL_COLOR.api!, vals: daily.map(day=>day.api??0) }] },
            ] },
            { title: '活跃会话', h: 72, fmt: value => `${Math.round(value)}`, series: [{ kind: 'bars', name: '会话数', color: '#5598e7', vals: daily.map(day => day.sessions) }] },
            { title: '每会话 Token', h: 64, fmt: axisTokens, series: [{ kind: 'line', name: '均值', color: '#6250d6', vals: perSession, width: 1.5, dots: range <= 14 }] },
          ]} tipRows={index => {
            const day = daily[index]!;
            return [labels[index]!, `Codex　${tokens(day.codex)} · ${percent(day.codex, day.total)}`, `Claude Code　${tokens(day.claudeCode)} · ${percent(day.claudeCode, day.total)}`, `业务系统　${tokens(day.api??0)} · ${percent(day.api??0, day.total)}`, `活跃会话　${day.sessions}`, perSession[index] != null ? `每会话　${tokens(perSession[index]!)}` : null];
          }} />
        )}
      </Panel>

      <Panel className="trend-panel" title="等价成本趋势" sub={`${costCaption(summary.price)} · 近 ${range} 天 · 区间日均 ${yuan(costAverage)}`}>
        {!hasData ? <Empty>还没有用量数据</Empty> : (
          <TrendChart label="等价成本趋势" labels={labels} tickEvery={UP_TO(range)} panes={[
            { title: '每日成本', h: 190, fmt: yuanAxis, tag: { vals: cost, color: '#0f62fe' }, series: [
              { kind: 'area', name: '成本', color: '#0f62fe', vals: cost },
              { kind: 'line', name: '5 日均值', color: '#eb6834', vals: costMa, width: 1.5 },
              { kind: 'ref', name: `日均 ${yuan(costAverage)}`, v: costAverage },
            ] },
            { title: '成本构成', h: 96, fmt: yuanAxis, series: [{ kind: 'stackbars', keys: [
              { name: '缓存读取', color: CAT[0], vals: parts.map(part => part.cacheRead) },
              { name: '输入', color: CAT[1], vals: parts.map(part => part.input) },
              { name: '输出', color: CAT[2], vals: parts.map(part => part.output) },
              { name: '缓存写入', color: CAT[3], vals: parts.map(part => part.cacheWrite) },
            ] }] },
          ]} tipRows={index => [labels[index]!, `成本　${yuan(cost[index]!)}`, costMa[index] != null ? `5 日均值　${yuan(costMa[index]!)}` : null,
            `缓存读取　${yuan(parts[index]!.cacheRead)}`, `输入　${yuan(parts[index]!.input)}`, `输出　${yuan(parts[index]!.output)}`, `缓存写入　${yuan(parts[index]!.cacheWrite)}`]} />
        )}
      </Panel>

      <Panel className="trend-panel" title="成员趋势" sub={`每日 Token · 近 ${range} 天`}
        extra={<Seg label="成员趋势方式" value={memberMode} options={[['abs', '绝对值'], ['index', '相对首日']]} onChange={setMemberMode} />}>
        {!hasData ? <Empty>还没有用量数据</Empty> : (
          <TrendChart label="成员趋势" labels={labels} tickEvery={UP_TO(range)} panes={[
            { title: memberMode === 'index' ? 'Token 指数（首日 = 100）' : '每日 Token', h: 190, fmt: memberMode === 'index' ? value => `${Math.round(value)}` : axisTokens, series: [
              ...(memberMode === 'index' ? [{ kind: 'ref' as const, name: '首日 100', v: 100 }] : []),
              ...memberSeries,
            ] },
          ]} tipRows={index => [labels[index]!, ...summary.members.map(member => `${member.name}　${tokens(member.daily[index] ?? 0)}`)]} />
        )}
      </Panel>

      <ValueTrend statistics={statistics} tasks={tasks} dates={summary.range.dates} range={range} />
    </>
  );
}

function hourlyPoints(hourly: Hourly) {
  const byKey = new Map(hourly.hours.map(row => [`${row.date}|${row.hour}`, row]));
  const points = hourly.dates.flatMap(date => Array.from({ length: 24 }, (_, hour) => {
    const row = byKey.get(`${date}|${hour}`);
    return { label: `${shortDate(date)} ${hour}:00`, day: shortDate(date), total: row?.total ?? 0, input: row?.input ?? 0, output: row?.output ?? 0, cacheRead: row?.cacheRead ?? 0, sessions: row?.sessions ?? 0 };
  }));
  // 今天之后的空小时不画
  const last = points.length - 1 - [...points].reverse().findIndex(point => point.total > 0);
  return last >= 0 && last < points.length ? points.slice(0, last + 1) : points;
}

function Structure({ summary, range, tasks, statistics }: { summary: Summary; range: Range; tasks: ValueTask[] | null; statistics?: DashboardTaskStatistics | undefined }) {
  const scored = tasks ? scoredOf(tasks) : [];
  const scoredCount = statistics?.total.scored ?? scored.length;
  const t = summary.totals;
  const tools = { codex: summary.members.reduce((a, m) => a + m.tools.codex, 0), claude_code: summary.members.reduce((a, m) => a + m.tools.claude_code, 0), api:summary.members.reduce((a,m)=>a+(m.tools.api??0),0) };
  const topModels = summary.models.slice(0, 7).map(model => ({ name: model.model, v: model.total }));
  if (summary.models.length > 7) topModels.push({ name: '其他', v: summary.models.slice(7).reduce((a, m) => a + m.total, 0) });
  const usedTools = TOOL_KEYS.filter(tool => (tools as Record<string, number>)[tool.key]);
  return (
    <>
      <div className="grid3">
        <Panel title="Token 类型构成" sub="缓存读取单价最低，但占量最大">
          <Donut parts={[
            { name: '缓存读取', v: t.cacheRead, color: CAT[0] }, { name: '输入', v: t.input, color: CAT[1] },
            { name: '输出', v: t.output, color: CAT[2] }, { name: '缓存写入', v: t.cacheWrite, color: CAT[3] },
          ]} center={axisTokens(t.total)} sub={`${range} 天合计`} fmt={tokens} />
        </Panel>
        <Panel title="AI 工具占比" sub="按 Token">
          <Donut parts={TOOL_KEYS.map(tool => ({ name: tool.label, v: (tools as Record<string, number>)[tool.key] ?? 0, color: TOOL_COLOR[tool.key]! }))} center={`${usedTools.length} 种`} sub="工作台" fmt={tokens} />
        </Panel>
        <Panel title="价值等级分布" sub="按评估保存的等级线">
          {scoredCount
            ? <Donut parts={(['A', 'B', 'C', 'D'] as const).map(grade => ({ name: `${grade} 级`, v: statistics ? statistics.grades.find(row=>row.grade===grade)?.count ?? 0 : scored.filter(task=>task.grade===grade).length, color: GRADE_COLOR[grade] }))} center={`${scoredCount} 项`} sub="已评估任务" fmt={value => `${value} 项`} />
            : <Empty>{tasks?.length ? NO_SCORES : NO_TASKS}</Empty>}
        </Panel>
      </div>
      <div className="grid2">
        <Panel title="模型 Token 排行" sub={`${summary.models.length} 个模型`}>{topModels.length ? <HBars rows={topModels} fmt={tokens} /> : <Empty>暂无数据</Empty>}</Panel>
        <Panel title="成员工具构成" sub="各成员 Token 在工具间的分布">
          <Stack100 rows={summary.members.map(member => ({ name: member.name, parts: member.tools }))} keys={TOOL_KEYS.map(tool => ({ key: tool.key, label: tool.label, color: TOOL_COLOR[tool.key]! }))} />
          <Legend items={usedTools.map(tool => [tool.label, TOOL_COLOR[tool.key]!] as const)} />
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

function Comparison({ members, range, colorOf, tasks, statistics }: { members: readonly MemberSummary[]; range: Range; colorOf: (id: string) => string; tasks: readonly ValueTask[]; statistics?: DashboardTaskStatistics | undefined }) {
  const max = Math.max(...members.map(member => member.totals.total), 1);
  const topTool = (member: MemberSummary) => TOOL_KEYS.map(tool=>({label:tool.label,value:member.tools[tool.key]??0})).filter(tool=>tool.value>0).sort((a,b)=>b.value-a.value)[0]?.label??'—';
  return (
    <section className="panel">
      <div className="table-wrap">
        <table>
          <thead><tr><th>成员</th><th>{range} 天 Token</th><th className="r">等价成本</th><th className="r">任务</th><th className="r">平均价值分</th><th className="r">A 级占比</th><th className="r">单任务成本</th><th>主力工具</th><th>主力模型</th></tr></thead>
          <tbody>{members.map(member => (
            <tr key={member.id}>
              <td><div className="who"><i className="sw lg" style={{ background: colorOf(member.id) }} /><div><div className="cell-title">{member.name} {member.kind === 'agent' && <span className="bd purple">Agent</span>}</div></div></div></td>
              <td style={{ minWidth: 200 }}><div className="tt-bar"><i style={{ width: `${(member.totals.total / max) * 100}%` }} /><b>{tokens(member.totals.total)}</b></div></td>
              <td className="r">{yuan(member.totals.cost)}</td>
              <MemberTaskCells tasks={tasks.filter(task=>task.memberId===member.id)} statistics={statistics?.members.find(row=>row.memberId===member.id)} />
              <td>{topTool(member)}</td>
              <td className="num">{member.topModel ?? '—'}</td>
            </tr>
          ))}</tbody>
        </table>
      </div>
    </section>
  );
}

function MemberTaskCells({ tasks, statistics }: { tasks: readonly ValueTask[]; statistics?: TaskStatistics | undefined }) {
  const scored = scoredOf(tasks);
  const count = statistics?.count ?? tasks.length;
  const scoredCount = statistics?.scored ?? scored.length;
  const avg = statistics ? statistics.scored ? statistics.scoreSum/statistics.scored : null : average(scored.map(task=>task.score!));
  return (
    <>
      <td className="r">{count || '—'}</td>
      <td className="r">{avg === null ? '—' : Math.round(avg)}</td>
      <td className="r">{scoredCount ? percent(statistics?.a ?? scored.filter(task=>task.grade==='A').length,scoredCount) : '—'}</td>
      <td className="r">{count ? yuan((statistics?.cost ?? tasks.reduce((sum,task)=>sum+task.cost,0))/count) : '—'}</td>
    </>
  );
}

/** 任务价值趋势：每日价值分区间（最高—最低）与均值，任务类型构成，单任务成本。 */
function ValueTrend({ tasks, dates, range, statistics }: { tasks: ValueTask[] | null; dates: readonly string[]; range: Range; statistics?: DashboardTaskStatistics | undefined }) {
  const labels = dates.map(shortDate);
  const byDay = dates.map(date => (tasks ?? []).filter(task => task.date === date));
  const scoredDay = byDay.map(scoredOf);
  const stats = dates.map(date=>statistics?.days.find(row=>row.date===date));
  const hi = scoredDay.map((list,index) => statistics ? stats[index]?.max ?? null : list.length ? Math.max(...list.map(task=>task.score!)) : null);
  const lo = scoredDay.map((list,index) => statistics ? stats[index]?.min ?? null : list.length ? Math.min(...list.map(task=>task.score!)) : null);
  const avg = scoredDay.map((list,index) => statistics ? stats[index]?.scored ? stats[index]!.scoreSum/stats[index]!.scored : null : average(list.map(task=>task.score!)));
  const unitCost = byDay.map((list,index) => statistics ? stats[index]?.count ? stats[index]!.cost/stats[index]!.count : null : list.length ? list.reduce((sum,task)=>sum+task.cost,0)/list.length : null);
  const types = [...TASK_TYPES, UNTYPED].filter(type => statistics ? statistics.types.some(row=>(row.type??UNTYPED)===type) : (tasks??[]).some(task=>task.type===type));
  const countType = (index: number,type: string) => statistics ? statistics.dayTypes.find(row=>row.date===dates[index] && (row.type??UNTYPED)===type)?.count ?? 0 : byDay[index]!.filter(task=>task.type===type).length;
  const hasTasks = Boolean(statistics?.total.count ?? tasks?.length);
  return (
    <Panel className="trend-panel" title="任务价值趋势" sub={`每日价值分区间（最高—最低）与均值、任务类型构成、单任务成本 · 近 ${range} 天`}>
      {!tasks ? <Loading /> : !hasTasks ? <Empty>{NO_TASKS}</Empty> : (
        <TrendChart label="任务价值趋势" labels={labels} tickEvery={UP_TO(range)} panes={[
          { title: '价值分', h: 190, fmt: value => `${Math.round(value)}`, min: 0, max: 100, series: [
            { kind: 'ref', name: '80 分参考', v: 80 },
            { kind: 'ref', name: '60 分参考', v: 60 },
            { kind: 'band', name: '区间', color: '#0f62fe', hi, lo },
            { kind: 'line', name: '均值', color: '#0f62fe', vals: avg, dots: range <= 14 },
          ] },
          { title: '任务类型', h: 96, fmt: value => `${Math.round(value)}`, series: [{ kind: 'stackbars', keys: types.map(type => ({ name: type, color: typeColor(type), vals: byDay.map((_,index) => countType(index,type)) })) }] },
          { title: '单任务成本', h: 64, fmt: yuanAxis, series: [{ kind: 'line', name: '均值', color: '#eb6834', vals: unitCost, dots: range <= 14, width: 1.5 }] },
        ]} tipRows={index => [
          labels[index]!,
          avg[index]!==null ? `价值分　均 ${Math.round(avg[index]!)} · 高 ${hi[index]} · 低 ${lo[index]}` : (statistics ? stats[index]?.count : byDay[index]!.length) ? '当日任务待评估' : '当日无任务',
          ...types.filter(type=>countType(index,type)>0).map(type=>`${type}　${countType(index,type)} 项`),
          unitCost[index] != null ? `单任务成本　${yuan(unitCost[index]!)}` : null,
        ]} />
      )}
    </Panel>
  );
}

/** 任务树状图、类型统计、价值 × 消耗、成员平均价值分与单任务成本。 */
function TaskSections({ tasks, members, colorOf, statistics }: { tasks: readonly ValueTask[]; members: readonly MemberSummary[]; colorOf: (id: string) => string; statistics?: DashboardTaskStatistics | undefined }) {
  const [byCount, setByCount] = useState(false);
  const types = [...TASK_TYPES, UNTYPED].map(type => {
    const list = tasks.filter(task => task.type === type);
    const scored = scoredOf(list);
    const stat = statistics?.types.find(row=>(row.type??UNTYPED)===type);
    return { type, n: stat?.count ?? list.length, tokens: stat?.tokens ?? list.reduce((sum,task)=>sum+task.tokens,0), score: stat ? stat.scored ? stat.scoreSum/stat.scored : null : average(scored.map(task=>task.score!)) };
  }).filter(row => row.n).sort((a, b) => b.n - a.n);
  const maxN = Math.max(...types.map(row => row.n), 1);
  const maxTokens = Math.max(...types.map(row => row.tokens), 1);
  const perMember = members.map(member => {
    const list = tasks.filter(task => task.memberId === member.id);
    const scored = scoredOf(list);
    const stat = statistics?.members.find(row=>row.memberId===member.id);
    return { id:member.id,name:member.name,n:stat?.count ?? list.length,score:stat ? stat.scored ? stat.scoreSum/stat.scored : null : average(scored.map(task=>task.score!)),cost:stat ? stat.count ? stat.cost/stat.count : null : list.length ? list.reduce((sum,task)=>sum+task.cost,0)/list.length : null };
  }).filter(row => row.n);
  if (!tasks.length) return <div className="grid-73"><Panel title="任务树状图"><Empty>{NO_TASKS}</Empty></Panel><Panel title="类型统计"><Empty>{NO_TASKS}</Empty></Panel></div>;
  const treeTasks: ValueTask[] = [...tasks];
  for (const type of types) {
    const sample = tasks.filter(task=>task.type===type.type);
    const remaining = type.n-sample.length;
    if (remaining>0) treeTasks.push({ id:`other:${type.type}`,memberId:'',memberName:'',date:'',title:`其他 ${remaining} 项`,type:type.type,tokens:Math.max(0,type.tokens-sample.reduce((sum,task)=>sum+task.tokens,0)),cost:0,score:null,grade:null,taskCount:remaining });
  }
  return (
    <>
      <div className="grid-73">
        <Panel title="任务树状图" sub={byCount ? '面积 = 任务数，看时间花在哪类工作' : '面积 = Token 消耗，看消耗流向哪类工作'}
          extra={<Seg label="树状图面积" value={byCount ? 'count' : 'tokens'} options={[['tokens', 'Token'], ['count', '任务数']]} onChange={value => setByCount(value === 'count')} />}>
          <Treemap tasks={treeTasks} byCount={byCount} />
        </Panel>
        <Panel title="类型统计" sub="数量、平均价值分与 Token">
          <div className="type-table">
            <div className="tt-head"><span>类型</span><span>任务数</span><span>平均价值分</span><span>Token</span></div>
            {types.map(row => (
              <div className="tt-row" key={row.type} data-tip={`${row.type}\n${row.n} 项${row.score !== null ? ` · 平均 ${Math.round(row.score)} 分` : ' · 待评估'}\nToken ${tokens(row.tokens)}`}>
                <span><i className="sw" style={{ background: typeColor(row.type) }} />{row.type}</span>
                <span className="tt-bar"><i style={{ width: `${(row.n / maxN) * 100}%` }} /><b>{row.n}</b></span>
                <span className="tt-bar">{row.score === null ? <b>—</b> : <><i style={{ width: `${row.score}%` }} /><b>{Math.round(row.score)}</b></>}</span>
                <span className="tt-bar"><i style={{ width: `${Math.max((row.tokens / maxTokens) * 100, 1)}%` }} /><b>{tokens(row.tokens)}</b></span>
              </div>
            ))}
          </div>
        </Panel>
      </div>
      <div className="grid-73">
        <Panel title="价值 × 消耗" sub={`每个点是一项任务；横轴 Token（对数），纵轴价值分${statistics && statistics.total.scored>scoredOf(tasks).length ? `；展示 ${scoredOf(tasks).length} / ${statistics.total.scored} 项` : '；左上为高价值、低消耗'}`}>
          {scoredOf(tasks).length ? <ValueScatter tasks={tasks} medianTokens={statistics?.total.medianTokens} /> : <Empty>{NO_SCORES}</Empty>}
        </Panel>
        <div className="stack">
          <Panel title="成员平均价值分" sub="满分 100">
            {perMember.some(row => row.score !== null)
              ? <HBars rows={perMember.filter(row => row.score !== null).map(row => ({ name: row.name, v: Math.round(row.score!), color: colorOf(row.id) }))} fmt={value => `${value}`} />
              : <Empty>{NO_SCORES}</Empty>}
          </Panel>
          <Panel title="成员单任务成本" sub="越短越省">
            <HBars rows={perMember.map(row => ({ name: row.name, v: row.cost ?? 0, color: colorOf(row.id) }))} fmt={yuan} />
          </Panel>
        </div>
      </div>
    </>
  );
}
