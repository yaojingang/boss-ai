import type { DashboardTaskStatistics, DayRow, Hourly, Summary } from './dashboard-data.js';
import { CAT } from './charts/basic.js';
import { LUMEN } from './charts/lumen.js';
import { GRADE_COLOR, TASK_TYPES, typeColor, UNTYPED, type ValueTask } from './charts/value.js';
import { axisTokens, percent, points10, pointsSum10, tokens, yuan } from './format.js';

const WEEKDAY_NAMES = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'] as const;

export function costPartsOf(day: DayRow, price: Summary['price']) {
  if (day.costParts) return day.costParts;
  const raw = {
    cacheRead: (day.cacheRead * (price.cacheRead ?? 0)) / 1e6,
    input: (day.input * (price.input ?? 0)) / 1e6,
    output: (day.output * (price.output ?? 0)) / 1e6,
    cacheWrite: (day.cacheWrite * (price.cacheWrite ?? 0)) / 1e6,
  };
  const sum = raw.cacheRead + raw.input + raw.output + raw.cacheWrite;
  if (sum > 0 && day.cost > 0) {
    const k = day.cost / sum;
    return {
      cacheRead: raw.cacheRead * k,
      input: raw.input * k,
      output: raw.output * k,
      cacheWrite: raw.cacheWrite * k,
    };
  }
  return raw;
}

export function gradeForScore(score: number | null): { label: string; tone: 'green' | 'blue' | 'amber' | 'red' | 'gray' } {
  if (score === null) return { label: '待评估', tone: 'gray' };
  if (score >= 85) return { label: 'A · 优秀', tone: 'green' };
  if (score >= 70) return { label: 'B · 良好', tone: 'blue' };
  if (score >= 55) return { label: 'C · 关注', tone: 'amber' };
  return { label: 'D · 偏低', tone: 'red' };
}

/** 合并预置类型与全量统计/样本中的自定义类型，确保不遗漏任何真实类型。 */
export function collectTaskTypes(tasks: readonly ValueTask[] | null, statistics?: DashboardTaskStatistics): string[] {
  const seen = new Set<string>(TASK_TYPES);
  const extras: string[] = [];
  for (const row of statistics?.types ?? []) {
    const key = row.type ?? UNTYPED;
    if (key !== UNTYPED && !seen.has(key)) {
      seen.add(key);
      extras.push(key);
    }
  }
  for (const task of tasks ?? []) {
    const key = task.type || UNTYPED;
    if (key !== UNTYPED && !seen.has(key)) {
      seen.add(key);
      extras.push(key);
    }
  }
  return [...TASK_TYPES, ...extras, UNTYPED];
}

export interface TaskOverviewMetrics {
  count: number;
  doneCount: number;
  doneScored: number;
  doneScoreSum: number;
  scoredCount: number;
  aCount: number;
  avgScore: number | null;
  aShare: number | null;
  scoredRate: number | null;
  highValueTokenShare: number | null;
  taskCost: number;
  unitCost: number | null;
  typeCount: number;
}

export function computeTaskMetrics(tasks: readonly ValueTask[] | null, statistics?: DashboardTaskStatistics): TaskOverviewMetrics {
  const list = tasks ?? [];
  const scored = list.filter(t => t.score !== null);
  const workDoneList = list.filter(t => !t.private && t.status !== 'doing' && t.type !== '个人与行政');
  const workDoneScoredList = workDoneList.filter(t => t.score !== null);
  const count = statistics?.total.count ?? list.length;
  const doneCount = statistics?.total.doneCount ?? workDoneList.length;
  const doneScored = statistics?.total.doneScored ?? workDoneScoredList.length;
  const doneScoreSum = statistics?.total.doneScoreSum ?? workDoneScoredList.reduce((s, t) => s + t.score!, 0);
  const scoredCount = statistics?.total.scored ?? scored.length;
  const aCount = statistics?.total.a ?? scored.filter(t => t.grade === 'A').length;
  const avgScore = doneScored > 0 ? doneScoreSum / doneScored : null;
  const taskCost = statistics?.total.cost ?? list.reduce((s, t) => s + t.cost, 0);
  const typeCount = statistics?.types.length ?? (tasks ? new Set(list.map(t => t.type)).size : 0);

  // 高价值 Token 占比（A+B 级任务 Token / 已评估任务总 Token）：优先使用全量 statistics.grades
  let highValueTokenShare: number | null = null;
  if (statistics) {
    const scoredGrades = statistics.grades.filter(g => g.grade !== 'pending');
    const scoredTokens = scoredGrades.reduce((s, g) => s + g.tokens, 0);
    const abTokens = scoredGrades.filter(g => g.grade === 'A' || g.grade === 'B').reduce((s, g) => s + g.tokens, 0);
    if (scoredTokens > 0) highValueTokenShare = (abTokens / scoredTokens) * 100;
  } else if (scored.length > 0) {
    const scoredTokens = scored.reduce((s, t) => s + t.tokens, 0);
    const abTokens = scored.filter(t => t.grade === 'A' || t.grade === 'B').reduce((s, t) => s + t.tokens, 0);
    if (scoredTokens > 0) highValueTokenShare = (abTokens / scoredTokens) * 100;
  }

  return {
    count,
    doneCount,
    doneScored,
    doneScoreSum,
    scoredCount,
    aCount,
    avgScore,
    aShare: scoredCount ? (aCount / scoredCount) * 100 : null,
    scoredRate: count ? (scoredCount / count) * 100 : null,
    highValueTokenShare,
    taskCost,
    unitCost: count ? taskCost / count : null,
    typeCount,
  };
}

/** 动态计算综合诊断结论、综合效能分与透明公式。 */
export function buildExecutiveDiagnosis(summary: Summary, range: number, tasks: readonly ValueTask[] | null, statistics?: DashboardTaskStatistics) {
  const t = summary.totals;
  const m = computeTaskMetrics(tasks, statistics);
  const cacheHit = t.cacheRead + t.input > 0 ? (t.cacheRead / (t.cacheRead + t.input)) * 100 : 0;
  const activeMembers = summary.members.filter(member => member.totals.total > 0).length;
  const activeRate = summary.members.length ? (activeMembers / summary.members.length) * 100 : 0;

  let compositeScore: number | null = null;
  let gaugeFormula = '暂无用量与评估记录';
  if (m.avgScore !== null) {
    compositeScore = Math.round(Math.max(0, Math.min(100, m.avgScore * 0.55 + Math.min(100, cacheHit) * 0.25 + (m.aShare ?? 0) * 0.2)));
    gaugeFormula = '综合效能 = 平均价值分（折算百分制）× 55% + 缓存命中率 × 25% + A 级占比 × 20%';
  } else if (t.total > 0) {
    compositeScore = summary.members.length > 1
      ? Math.round(Math.max(0, Math.min(100, cacheHit * 0.8 + activeRate * 0.2)))
      : Math.round(Math.max(0, Math.min(100, cacheHit)));
    gaugeFormula = summary.members.length > 1
      ? '运行效率 = 缓存命中率 × 80% + 成员活跃率 × 20%（无已评估任务时）'
      : '运行效率 = 缓存读取 / (缓存读取 + 输入) × 100%';
  }
  const badge = gradeForScore(compositeScore);

  // 前后半程严格按日均对比（避免 7 天切 3 天 vs 4 天产生 33.3% 虚增）
  const half = Math.floor(summary.daily.length / 2);
  const leftDays = summary.daily.slice(0, half);
  const rightDays = summary.daily.slice(half);
  const firstHalfAvg = leftDays.length ? leftDays.reduce((s, d) => s + d.total, 0) / leftDays.length : 0;
  const secondHalfAvg = rightDays.length ? rightDays.reduce((s, d) => s + d.total, 0) / rightDays.length : 0;
  const halfDelta = firstHalfAvg > 0 ? ((secondHalfAvg - firstHalfAvg) / firstHalfAvg) * 100 : null;

  const effectiveDays = Math.max(summary.range.effectiveDays ?? summary.daily.length ?? range, 1);
  const scopeName = summary.members.length === 1 ? summary.members[0]!.name : `团队 ${summary.members.length} 人`;
  const periodText = summary.range.month ? `${summary.range.month.slice(0, 4)} 年 ${Number(summary.range.month.slice(5, 7))} 月` : `近 ${range} 天`;
  let headline = `${scopeName}${periodText}尚无用量记录，接入采集器后自动生成分析`;
  if (t.total > 0) {
    if (m.avgScore !== null) {
      const qualityNote = m.avgScore >= 80 ? '高价值产出稳定' : m.avgScore >= 65 ? '产出质量中等，可提升高价值占比' : '价值分偏低，建议聚焦核心任务';
      headline = `${scopeName}${periodText}完成 ${m.doneCount} 项任务、累计总分 ${pointsSum10(m.doneScoreSum)} 分（均分 ${points10(m.avgScore)} / 10）：${qualityNote}`;
    } else {
      const cacheNote = cacheHit >= 80 ? '缓存复用效率高' : '缓存命中偏低，存在成本优化空间';
      headline = `${scopeName}${periodText}消耗 ${tokens(t.total)}，等价成本 ${yuan(t.cost)}，${cacheNote}`;
    }
  }

  const parts: string[] = [];
  if (t.total > 0) {
    parts.push(`区间累计 ${t.sessions} 个活跃会话，日均消耗 ${tokens(t.total / effectiveDays)}，缓存命中率 ${cacheHit.toFixed(1)}%`);
  }
  if (halfDelta !== null) {
    parts.push(
      Math.abs(halfDelta) < 0.5
        ? '后半程日均 Token 较前半程持平'
        : `后半程日均 Token 较前半程${halfDelta > 0 ? '上升' : '下降'} ${Math.abs(halfDelta).toFixed(1)}%`,
    );
  }
  if (m.count > 0) {
    parts.push(`共沉淀 ${m.count} 项任务${m.scoredCount ? `，A 级占比 ${((m.aCount / m.scoredCount) * 100).toFixed(1)}%` : '，待价值评估'}`);
  }
  const summaryText = parts.length ? `${parts.join('；')}。` : '当前区间内暂无会话或任务记录，可通过顶部“刷新数据”同步本机日志。';

  return {
    compositeScore,
    gaugeLabel: m.avgScore !== null ? '综合效能' : '运行效率',
    gaugeFormula,
    badge,
    headline,
    summaryText,
    cacheHit,
    activeMembers,
    metrics: m,
  };
}

/** 00 成本拆解瀑布数据：严格对齐 summary.totals.cost。 */
export function buildCostWaterfall(summary: Summary) {
  const agg = { cacheRead: 0, input: 0, output: 0, cacheWrite: 0 };
  for (const day of summary.daily) {
    const p = costPartsOf(day, summary.price);
    agg.cacheRead += p.cacheRead;
    agg.input += p.input;
    agg.output += p.output;
    agg.cacheWrite += p.cacheWrite;
  }
  const rawTotal = agg.cacheRead + agg.input + agg.output + agg.cacheWrite;
  const targetTotal = summary.totals.cost;
  const scale = rawTotal > 0 && targetTotal > 0 ? targetTotal / rawTotal : 1;
  const total = targetTotal > 0 ? targetTotal : rawTotal;
  const rows = [
    { name: '缓存读取', value: agg.cacheRead * scale, color: LUMEN.blue },
    { name: '输入', value: agg.input * scale, color: LUMEN.orange },
    { name: '输出', value: agg.output * scale, color: LUMEN.emerald },
    { name: '缓存写入', value: agg.cacheWrite * scale, color: LUMEN.amber },
  ].map(item => ({
    ...item,
    share: percent(item.value, total),
    tip: `${item.name}\n${yuan(item.value)} · 占等价总成本 ${percent(item.value, total)}`,
  }));
  const top = [...rows].sort((a, b) => b.value - a.value)[0];
  const headline = total > 0 && top ? `${top.name}占等价成本 ${top.share}，为最大支出项` : '等价成本构成拆解';
  return {
    steps: rows,
    total,
    headline,
    formula: '合计 = 缓存读取 + 输入 + 输出 + 缓存写入（按价目表折算，与总成本对齐）',
  };
}

/** 01 前后半程斜率对比（严格按日均与全量加权口径，斜率与变化率成正比）。 */
export function buildPeriodSlope(summary: Summary, tasks: readonly ValueTask[] | null, statistics?: DashboardTaskStatistics) {
  const days = summary.daily;
  const half = Math.floor(days.length / 2);
  if (half < 1) return { rows: [], leftHeader: '前半程', rightHeader: '后半程', headline: '前后半程对比', formula: '公式：(后半程日均 − 前半程日均) / 前半程日均' };
  const left = days.slice(0, half);
  const right = days.slice(half);
  const leftDates = new Set(left.map(d => d.date));
  const rightDates = new Set(right.map(d => d.date));

  const avgOf = (arr: readonly DayRow[], fn: (d: DayRow) => number) => arr.reduce((s, d) => s + fn(d), 0) / arr.length;
  const lTok = avgOf(left, d => d.total), rTok = avgOf(right, d => d.total);
  const lCost = avgOf(left, d => d.cost), rCost = avgOf(right, d => d.cost);
  const lSess = avgOf(left, d => d.sessions), rSess = avgOf(right, d => d.sessions);
  const lHitDen = left.reduce((s, d) => s + d.cacheRead + d.input, 0);
  const rHitDen = right.reduce((s, d) => s + d.cacheRead + d.input, 0);
  const lHit = lHitDen ? (left.reduce((s, d) => s + d.cacheRead, 0) / lHitDen) * 100 : 0;
  const rHit = rHitDen ? (right.reduce((s, d) => s + d.cacheRead, 0) / rHitDen) * 100 : 0;

  const taskAvgFor = (dateSet: Set<string>) => {
    if (statistics) {
      const matched = statistics.days.filter(d => dateSet.has(d.date));
      const scored = matched.reduce((s, d) => s + d.scored, 0);
      return scored ? matched.reduce((s, d) => s + d.scoreSum, 0) / scored : null;
    }
    const scored = (tasks ?? []).filter(t => dateSet.has(t.date) && t.score !== null);
    return scored.length ? scored.reduce((s, t) => s + t.score!, 0) / scored.length : null;
  };
  const lScore = taskAvgFor(leftDates);
  const rScore = taskAvgFor(rightDates);

  const delta = (a: number, b: number) => {
    if (!(a > 0)) return b > 0 ? { label: '新增', tone: 'up' as const, pct: 40 } : { label: '0%', tone: 'flat' as const, pct: 0 };
    const pct = ((b - a) / a) * 100;
    return {
      label: Math.abs(pct) < 0.5 ? '0%' : `${pct > 0 ? '+' : '−'}${Math.abs(pct).toFixed(0)}%`,
      tone: Math.abs(pct) < 1 ? 'flat' as const : pct > 0 ? 'up' as const : 'down' as const,
      pct,
    };
  };

  // 基于真实变化幅度计算可见斜率（每 ±40% 对应 ±18 纵向位移）
  const slopePair = (base: number, pct: number) => {
    const shift = Math.max(-18, Math.min(18, (pct / 40) * 18));
    return [Math.max(8, Math.min(92, base - shift / 2)), Math.max(8, Math.min(92, base + shift / 2))] as const;
  };

  const dTok = delta(lTok, rTok);
  const dCost = delta(lCost, rCost);
  const dSess = delta(lSess, rSess);
  const hitDiff = rHit - lHit;
  const [t1, t2] = slopePair(78, dTok.pct);
  const [c1, c2] = slopePair(58, dCost.pct);
  const [s1, s2] = slopePair(38, dSess.pct);
  const [h1, h2] = slopePair(20, hitDiff * 3);

  const rows = [
    { name: '日均 Token', beforeNorm: t1, afterNorm: t2, beforeLabel: axisTokens(lTok), afterLabel: axisTokens(rTok), deltaLabel: dTok.label, highlight: true, tone: dTok.tone },
    { name: '日均成本', beforeNorm: c1, afterNorm: c2, beforeLabel: yuan(lCost), afterLabel: yuan(rCost), deltaLabel: dCost.label, tone: dCost.tone },
    { name: '日均会话', beforeNorm: s1, afterNorm: s2, beforeLabel: lSess.toFixed(1), afterLabel: rSess.toFixed(1), deltaLabel: dSess.label, tone: dSess.tone },
    {
      name: '缓存命中',
      beforeNorm: h1,
      afterNorm: h2,
      beforeLabel: `${lHit.toFixed(1)}%`,
      afterLabel: `${rHit.toFixed(1)}%`,
      deltaLabel: Math.abs(hitDiff) < 0.05 ? '0.0pp' : `${hitDiff > 0 ? '+' : '−'}${Math.abs(hitDiff).toFixed(1)}pp`,
      tone: Math.abs(hitDiff) < 0.3 ? 'flat' as const : hitDiff > 0 ? 'up' as const : 'down' as const,
    },
  ];
  if (lScore !== null && rScore !== null) {
    const diff = rScore - lScore;
    const [v1, v2] = slopePair(90, diff * 2.5);
    rows.unshift({
      name: '价值均分',
      beforeNorm: v1,
      afterNorm: v2,
      beforeLabel: `${points10(lScore)}分`,
      afterLabel: `${points10(rScore)}分`,
      deltaLabel: Math.abs(diff) < 0.5 ? '0' : `${diff > 0 ? '+' : '−'}${points10(Math.abs(diff))}`,
      highlight: false,
      tone: Math.abs(diff) < 1 ? 'flat' as const : diff > 0 ? 'up' as const : 'down' as const,
    });
  }

  const headline = summary.totals.total > 0
    ? `后半程日均消耗 ${dTok.label}，日均成本 ${dCost.label}`
    : '前后半程关键指标变化';
  return {
    rows,
    leftHeader: `前 ${left.length} 天日均`,
    rightHeader: `后 ${right.length} 天日均`,
    headline,
    formula: '变化率 = (后半程日均 − 前半程日均) / 前半程日均；缓存命中按百分点 (pp) 计',
  };
}

/** 01 成员/每日偏离均值发散图。 */
export function buildDivergingDeviation(summary: Summary) {
  if (summary.members.length >= 2) {
    const active = summary.members.filter(m => m.totals.total > 0);
    const list = active.length >= 2 ? active : summary.members;
    const mean = list.reduce((s, m) => s + m.totals.total, 0) / Math.max(list.length, 1);
    const rows = list.slice(0, 10).map(m => {
      const deltaPct = mean > 0 ? ((m.totals.total - mean) / mean) * 100 : 0;
      return {
        id: m.id,
        name: m.name.length > 7 ? `${m.name.slice(0, 6)}…` : m.name,
        deltaPct,
        display: `${deltaPct >= 0 ? '+' : '−'}${Math.abs(deltaPct).toFixed(0)}%`,
        tip: `${m.name}\n区间 Token ${tokens(m.totals.total)} · 团队人均 ${tokens(mean)}\n偏离率 = (${tokens(m.totals.total)} − ${tokens(mean)}) / ${tokens(mean)} = ${deltaPct >= 0 ? '+' : '−'}${Math.abs(deltaPct).toFixed(1)}%`,
      };
    }).sort((a, b) => b.deltaPct - a.deltaPct);
    const leader = rows[0];
    return {
      rows,
      headline: mean > 0 && leader ? `${leader.name}高于人均 ${leader.display}，成员消耗分化明显` : '各成员消耗较团队均值偏离',
      sub: '公式：(成员区间 Token − 团队人均) / 团队人均 × 100%',
    };
  }
  const recent = summary.daily.slice(-7);
  const mean = summary.daily.reduce((s, d) => s + d.total, 0) / Math.max(summary.daily.length, 1);
  const rows = recent.map(d => {
    const deltaPct = mean > 0 ? ((d.total - mean) / mean) * 100 : 0;
    return {
      name: d.date.slice(5).replace('-', '/'),
      deltaPct,
      display: `${deltaPct >= 0 ? '+' : '−'}${Math.abs(deltaPct).toFixed(0)}%`,
      tip: `${d.date}\n当日 Token ${tokens(d.total)} · 区间日均 ${tokens(mean)}\n偏离率 ${deltaPct >= 0 ? '+' : '−'}${Math.abs(deltaPct).toFixed(1)}%`,
    };
  });
  return {
    rows,
    headline: mean > 0 ? '近 7 日波动对比区间日均线' : '每日消耗较区间日均偏离',
    sub: '公式：(当日 Token − 区间日均) / 区间日均 × 100%',
  };
}

/** 02 华夫饼格阵图（任务等级结构优先，全量 statistics 驱动）。 */
export function buildWaffleData(summary: Summary, tasks: readonly ValueTask[] | null, statistics?: DashboardTaskStatistics) {
  const m = computeTaskMetrics(tasks, statistics);
  if (m.count > 0) {
    const grades = (['A', 'B', 'C', 'D'] as const).map(g => {
      const cnt = statistics ? (statistics.grades.find(row => row.grade === g)?.count ?? 0) : (tasks ?? []).filter(t => t.grade === g).length;
      return {
        name: `${g} 级任务`,
        pct: (cnt / m.count) * 100,
        display: `${((cnt / m.count) * 100).toFixed(0)}%`,
        sub: `${cnt} 项`,
        color: g === 'A' ? LUMEN.blue : g === 'B' ? LUMEN.emerald : g === 'C' ? LUMEN.orange : '#cbd5e1',
      };
    });
    const pending = Math.max(0, m.count - m.scoredCount);
    if (pending > 0) {
      grades.push({
        name: '待评估',
        pct: (pending / m.count) * 100,
        display: `${((pending / m.count) * 100).toFixed(0)}%`,
        sub: `${pending} 项`,
        color: '#d8dee8',
      });
    }
    const headline = m.scoredCount
      ? `每 100 项任务中约 ${Math.round((m.aCount / m.count) * 100)} 项达到 A 级`
      : `${m.count} 项任务等待价值模型评估`;
    return { items: grades, headline, sub: '公式：各等级任务数 / 区间总任务数（10×10 每格 1%）' };
  }
  const t = summary.totals;
  if (!(t.total > 0)) return { items: [], headline: '暂无任务与用量构成', sub: '10×10 百格视图' };
  const items = [
    { name: '缓存读取', pct: (t.cacheRead / t.total) * 100, display: `${((t.cacheRead / t.total) * 100).toFixed(0)}%`, sub: tokens(t.cacheRead), color: LUMEN.blue },
    { name: '输入', pct: (t.input / t.total) * 100, display: `${((t.input / t.total) * 100).toFixed(0)}%`, sub: tokens(t.input), color: LUMEN.orange },
    { name: '输出', pct: (t.output / t.total) * 100, display: `${((t.output / t.total) * 100).toFixed(0)}%`, sub: tokens(t.output), color: LUMEN.emerald },
    { name: '缓存写入', pct: (t.cacheWrite / t.total) * 100, display: `${((t.cacheWrite / t.total) * 100).toFixed(0)}%`, sub: tokens(t.cacheWrite), color: LUMEN.amber },
  ];
  return { items, headline: `每 100 个 Token 中约 ${Math.round((t.cacheRead / t.total) * 100)} 个来自缓存复用`, sub: '公式：各类 Token / 总 Token（无任务时显示）' };
}

/** 02 核心效能基准子弹图 + 6 维效能雷达图（100% 真实全量口径，零启发式魔数）。 */
export function buildEfficiencyBenchmarks(summary: Summary, tasks: readonly ValueTask[] | null, statistics?: DashboardTaskStatistics) {
  const t = summary.totals;
  const m = computeTaskMetrics(tasks, statistics);
  const cacheHit = t.cacheRead + t.input > 0 ? (t.cacheRead / (t.cacheRead + t.input)) * 100 : null;
  const activeRate = summary.members.length ? (summary.members.filter(mb => mb.totals.total > 0).length / summary.members.length) * 100 : null;

  const bullets = [
    {
      name: '缓存命中率',
      value: cacheHit,
      target: 80,
      display: cacheHit === null ? '—' : `${cacheHit.toFixed(1)}%`,
      targetLabel: '80%',
      tip: `缓存命中率 = 缓存读取 / (缓存读取 + 输入)\n当前 ${cacheHit === null ? '—' : `${cacheHit.toFixed(1)}%`} · 目标 80%`,
    },
    {
      name: '平均价值分',
      value: m.avgScore,
      target: 75,
      display: m.avgScore === null ? '—' : `${points10(m.avgScore)} / 10`,
      targetLabel: '7.5 分',
      tip: `平均价值分 = Σ已评估任务分 / 已评估任务数（满分 10 分）\n当前 ${m.avgScore === null ? '待评估' : `${points10(m.avgScore)} / 10`} · 目标 7.5 分`,
    },
    {
      name: 'A 级任务占比',
      value: m.aShare,
      target: 40,
      display: m.aShare === null ? '—' : `${m.aShare.toFixed(1)}%`,
      targetLabel: '40%',
      tip: `A 级任务占比 = A 级任务数 / 已评估任务数\n当前 ${m.aShare === null ? '待评估' : `${m.aShare.toFixed(1)}%`} · 目标 40%`,
    },
    {
      name: '评估覆盖率',
      value: m.scoredRate,
      target: 90,
      display: m.scoredRate === null ? '—' : `${m.scoredRate.toFixed(0)}%`,
      targetLabel: '90%',
      tip: `评估覆盖率 = 已评估任务数 / 区间总任务数\n当前 ${m.scoredRate === null ? '暂无任务' : `${m.scoredCount}/${m.count} (${m.scoredRate.toFixed(1)}%)`} · 目标 90%`,
    },
    {
      name: '高价值 Token 占比',
      value: m.highValueTokenShare,
      target: 70,
      display: m.highValueTokenShare === null ? '—' : `${m.highValueTokenShare.toFixed(1)}%`,
      targetLabel: '70%',
      tip: `高价值 Token 占比 = (A+B 级任务 Token) / 已评估任务总 Token\n当前 ${m.highValueTokenShare === null ? '待评估' : `${m.highValueTokenShare.toFixed(1)}%`} · 目标 70%`,
    },
  ];
  const passed = bullets.filter(b => b.value !== null && b.value >= b.target).length;
  const measurable = bullets.filter(b => b.value !== null).length;

  const radarAxes = [
    { name: '缓存命中率', current: cacheHit ?? 0, benchmark: 80, display: cacheHit === null ? '—' : `${cacheHit.toFixed(1)}%`, benchmarkDisplay: '80%', hasValue: cacheHit !== null },
    {
      name: '平均价值分',
      current: m.avgScore ?? 0,
      benchmark: 75,
      display: m.avgScore === null ? '—' : `${points10(m.avgScore)} 分`,
      benchmarkDisplay: '7.5 分',
      gapDisplay: m.avgScore === null ? undefined : `${((m.avgScore - 75) / 10).toFixed(1)}`,
      hasValue: m.avgScore !== null,
    },
    { name: 'A 级占比', current: m.aShare ?? 0, benchmark: 40, display: m.aShare === null ? '—' : `${m.aShare.toFixed(1)}%`, benchmarkDisplay: '40%', hasValue: m.aShare !== null },
    { name: '评估覆盖率', current: m.scoredRate ?? 0, benchmark: 90, display: m.scoredRate === null ? '—' : `${m.scoredRate.toFixed(0)}%`, benchmarkDisplay: '90%', hasValue: m.scoredRate !== null },
    { name: '高价值 Token', current: m.highValueTokenShare ?? 0, benchmark: 70, display: m.highValueTokenShare === null ? '—' : `${m.highValueTokenShare.toFixed(1)}%`, benchmarkDisplay: '70%', hasValue: m.highValueTokenShare !== null },
    { name: '成员活跃率', current: activeRate ?? 0, benchmark: 80, display: activeRate === null ? '—' : `${activeRate.toFixed(0)}%`, benchmarkDisplay: '80%', hasValue: activeRate !== null },
  ];

  // 仅在有真实测算值的维度中寻找未达标缺口；全量达标时给出正向结论
  const measurableAxes = radarAxes.filter(axis => axis.display !== '—');
  const lagging = [...measurableAxes].filter(axis => axis.current < axis.benchmark).sort((a, b) => (b.benchmark - b.current) - (a.benchmark - a.current));
  const radarHeadline = !measurableAxes.length
    ? '6 维全量效能轮廓对比'
    : lagging.length > 0
      ? `「${lagging[0]!.name}」距目标线缺口最大`
      : measurableAxes.length === radarAxes.length
        ? '6 项全量效能指标均已达标'
        : `已测算的 ${measurableAxes.length} 项效能指标均已达标`;
  return {
    bullets,
    bulletHeadline: measurable ? `${measurable} 项全量效能指标中 ${passed} 项达标` : '核心效能基准对照',
    radarAxes,
    radarHeadline,
  };
}

/** 03 任务类型价值分区间 & 玫瑰图数据（支持自定义类型，全量 statistics 驱动）。 */
export function buildTaskVisuals(tasks: readonly ValueTask[], statistics?: DashboardTaskStatistics) {
  const allTypes = collectTaskTypes(tasks, statistics);
  const typeRows = allTypes.map(type => {
    const list = tasks.filter(t => t.type === type);
    const scored = list.filter(t => t.score !== null);
    const stat = statistics?.types.find(row => (row.type ?? UNTYPED) === type);
    const count = stat?.count ?? list.length;
    const doneScoreSum = stat?.doneScoreSum ?? list.filter(t => t.status !== 'doing' && t.type !== '个人与行政' && t.score !== null).reduce((s, t) => s + t.score!, 0);
    const toks = stat?.tokens ?? list.reduce((s, t) => s + t.tokens, 0);
    const scoredCnt = stat?.scored ?? scored.length;
    const avg = stat ? (stat.scored ? stat.scoreSum / stat.scored : null) : (scored.length ? scored.reduce((s, t) => s + t.score!, 0) / scored.length : null);
    const min = stat ? stat.min : (scored.length ? Math.min(...scored.map(t => t.score!)) : null);
    const max = stat ? stat.max : (scored.length ? Math.max(...scored.map(t => t.score!)) : null);
    return { type, count, doneScoreSum, tokens: toks, scoredCount: scoredCnt, avg, min, max, color: typeColor(type) };
  }).filter(row => row.count > 0);

  const rangeRows = typeRows
    .filter(r => r.avg !== null && r.min !== null && r.max !== null)
    .sort((a, b) => b.avg! - a.avg!)
    .map(r => ({
      name: r.type,
      min: r.min!,
      avg: r.avg!,
      max: r.max!,
      count: r.scoredCount,
      color: r.color,
    }));

  const totalTokens = typeRows.reduce((s, r) => s + r.tokens, 0);
  const totalCount = typeRows.reduce((s, r) => s + r.count, 0);
  const useTokens = totalTokens > 0;
  const roseSlices = [...typeRows]
    .sort((a, b) => (useTokens ? b.tokens - a.tokens : b.count - a.count))
    .map(r => {
      const val = useTokens ? r.tokens : r.count;
      const whole = useTokens ? totalTokens : totalCount;
      return {
        name: r.type,
        value: val,
        display: useTokens ? tokens(r.tokens) : `${r.count} 项`,
        share: percent(val, whole),
        color: r.color,
        tip: `${r.type}\n${r.count} 项 · 总分 ${pointsSum10(r.doneScoreSum)} 分 · Token ${tokens(r.tokens)} (${percent(val, whole)})${r.avg !== null ? ` · 均分 ${points10(r.avg)} / 10` : ''}`,
      };
    });

  const bestRange = rangeRows[0];
  const topSlice = roseSlices[0];
  return {
    rangeRows,
    rangeHeadline: bestRange ? `「${bestRange.name}」平均价值最高（${points10(bestRange.avg)} / 10）` : '各任务类型价值分区间',
    roseSlices,
    roseHeadline: topSlice ? `「${topSlice.name}」投入占比最高，达 ${topSlice.share}` : '任务类型投入结构',
  };
}

/** 04 24 小时直方图与星期节奏分布。 */
export function buildTimeRhythm(summary: Summary, hourly: Hourly | null) {
  const byHour = Array.from({ length: 24 }, (_, hour) => ({ hour, total: 0, sessions: 0 }));
  for (const row of hourly?.hours ?? []) {
    if (row.hour >= 0 && row.hour < 24) {
      byHour[row.hour]!.total += row.total;
      byHour[row.hour]!.sessions += row.sessions;
    }
  }
  const hourTotal = byHour.reduce((s, h) => s + h.total, 0);
  const workTotal = byHour.filter(h => h.hour >= 9 && h.hour <= 18).reduce((s, h) => s + h.total, 0);
  const workShare = hourTotal > 0 ? (workTotal / hourTotal) * 100 : 0;
  const peak = [...byHour].sort((a, b) => b.total - a.total)[0]!;

  const buckets = Array.from({ length: 7 }, (_, idx) => ({
    label: WEEKDAY_NAMES[idx]!,
    tokens: 0,
    sessions: 0,
    count: 0,
    isWeekend: idx >= 5,
  }));
  for (const day of summary.daily) {
    const jsDay = new Date(`${day.date}T00:00:00Z`).getUTCDay();
    const monIdx = (jsDay + 6) % 7;
    buckets[monIdx]!.tokens += day.total;
    buckets[monIdx]!.sessions += day.sessions;
    buckets[monIdx]!.count += 1;
  }
  const weekdays = buckets.map(b => ({
    label: b.label,
    avgTokens: b.count ? b.tokens / b.count : 0,
    avgSessions: b.count ? b.sessions / b.count : 0,
    count: b.count,
    isWeekend: b.isWeekend,
  }));
  const peakWeekday = [...weekdays].sort((a, b) => b.avgTokens - a.avgTokens)[0];

  return {
    byHour,
    workShare,
    peakHour: peak.hour,
    hourHeadline: hourTotal > 0 ? `峰值出现在 ${peak.hour}:00，非工作时段占 ${(100 - workShare).toFixed(1)}%` : '24 小时活跃分布',
    weekdays,
    weekdayHeadline: peakWeekday && peakWeekday.avgTokens > 0 ? `${peakWeekday.label}日均消耗最高，达 ${tokens(peakWeekday.avgTokens)}` : '星期活跃节奏',
  };
}

/** 05 成员 × 6 维效能矩阵热力图（含任务总分）+ 今日与日均对比。 */
export function buildMemberPanorama(summary: Summary, range: number, tasks: readonly ValueTask[], statistics?: DashboardTaskStatistics) {
  const effectiveDays = Math.max(summary.range.effectiveDays ?? summary.daily.length ?? range, 1);
  const members = summary.members.slice(0, 10);
  const maxTokens = Math.max(...members.map(m => m.totals.total), 1);
  const memberTaskStats = members.map(member => {
    const stat = statistics?.members.find(r => r.memberId === member.id);
    const list = tasks.filter(t => t.memberId === member.id);
    const scored = list.filter(t => t.score !== null);
    const doneList = list.filter(t => !t.private && t.status !== 'doing' && t.type !== '个人与行政');
    const doneScoredList = doneList.filter(t => t.score !== null);
    const count = stat?.doneCount ?? doneList.length;
    const doneScored = stat?.doneScored ?? doneScoredList.length;
    const doneScoreSum = stat?.doneScoreSum ?? doneScoredList.reduce((s, t) => s + t.score!, 0);
    const scoredCnt = stat?.scored ?? scored.length;
    const avg = doneScored > 0 ? doneScoreSum / doneScored : null;
    const aShare = scoredCnt ? ((stat?.a ?? scored.filter(t => t.grade === 'A').length) / scoredCnt) * 100 : null;
    return { member, count, doneScored, doneScoreSum, avg, aShare };
  });
  const maxCount = Math.max(...memberTaskStats.map(r => r.count), 1);
  const maxScoreSum = Math.max(...memberTaskStats.map(r => r.doneScoreSum), 1);

  const columns = ['Token 规模', '缓存效率', '完成任务', '任务总分', '均分(/10)', 'A 级占比'] as const;
  const singleMember = members.length === 1;
  const matrixRows = memberTaskStats.map(({ member, count, doneScored, doneScoreSum, avg, aShare }) => {
    const tokScore = member.totals.total > 0 ? Math.round((member.totals.total / maxTokens) * 100) : 0;
    const hitDen = member.totals.cacheRead + member.totals.input;
    const hitScore = hitDen > 0 ? Math.round((member.totals.cacheRead / hitDen) * 100) : null;
    const taskScore = count > 0 ? Math.round((count / maxCount) * 100) : 0;
    const sumScore = doneScored > 0 ? Math.round((doneScoreSum / maxScoreSum) * 100) : null;
    return {
      id: member.id,
      name: member.name,
      cells: [
        { score: tokScore, display: axisTokens(member.totals.total), tip: `${member.name} · Token 规模\n${tokens(member.totals.total)}${singleMember ? '' : `（相对最高成员 ${tokScore}%）`}` },
        { score: hitScore, display: hitScore === null ? '—' : `${hitScore}%`, tip: `${member.name} · 缓存效率 = cacheRead / (cacheRead + input)\n${hitScore === null ? '暂无数据' : `${hitScore}%`}` },
        { score: taskScore, display: count ? `${count}` : '—', tip: `${member.name} · 完成任务数\n${count} 项${singleMember ? '' : `（相对最高成员 ${taskScore}%）`}` },
        { score: sumScore, display: doneScored > 0 ? pointsSum10(doneScoreSum) : '—', tip: `${member.name} · 任务价值总分（10 分制求和）\n${doneScored > 0 ? `${pointsSum10(doneScoreSum)} 分${singleMember ? '' : `（相对最高成员 ${sumScore ?? 0}%）`}` : '待评估'}` },
        { score: avg === null ? null : Math.round(avg), display: avg === null ? '—' : points10(avg), tip: `${member.name} · 单任务均分（满分 10）\n${avg === null ? '待评估' : `${points10(avg)} / 10`}` },
        { score: aShare === null ? null : Math.round(aShare), display: aShare === null ? '—' : `${Math.round(aShare)}%`, tip: `${member.name} · A 级占比 = A 级数 / 已评估数\n${aShare === null ? '待评估' : `${aShare.toFixed(1)}%`}` },
      ],
    };
  });

  const isHistoricalMonth = Boolean(summary.range.month && summary.range.isCurrentMonth === false);
  const lastDayLabel = isHistoricalMonth ? `月末 (${summary.range.to.slice(5).replace('-', '/')})` : '今日';
  const todayVsAvg = members.map(m => {
    const dailyAvg = m.totals.total / effectiveDays;
    return {
      id: m.id,
      name: m.name,
      a: m.today.total,
      b: dailyAvg,
      tip: `${m.name}\n${lastDayLabel} ${tokens(m.today.total)} · 区间日均 ${tokens(dailyAvg)}`,
    };
  });
  const surging = todayVsAvg.filter(r => r.b > 0 && r.a > r.b).length;

  return {
    columns,
    matrixRows,
    matrixHeadline: singleMember ? `${members[0]!.name} 6 维效能快照` : members.length ? `跨 ${columns.length} 项核心维度扫描 ${members.length} 名成员表现` : '成员多维效能矩阵',
    todayVsAvg,
    compareHeadline: surging > 0 ? `${surging} 名成员${lastDayLabel}用量高于区间日均水平` : `成员${lastDayLabel}用量与区间日均对比`,
    gradeColors: GRADE_COLOR,
    catColors: CAT,
  };
}
