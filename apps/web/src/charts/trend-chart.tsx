import type { ReactNode } from 'react';

/** 多窗格趋势图：主图 + 若干副图共享时间轴，每个窗格单独纵轴（不做双轴），悬停竖线跨窗格联动。由原型 trend.js 移植。 */

export interface StackKey {
  readonly name: string;
  readonly color: string;
  readonly vals: readonly (number | null)[];
}

export type TrendSeries =
  | { kind: 'area'; name: string; color: string; vals: readonly (number | null)[] }
  | { kind: 'line'; name: string; color: string; vals: readonly (number | null)[]; width?: number; dash?: boolean; dots?: boolean }
  | { kind: 'bars'; name: string; color: string; vals: readonly (number | null)[]; colors?: readonly string[] }
  | { kind: 'stack'; percent?: boolean; keys: readonly StackKey[] }
  | { kind: 'stackbars'; percent?: boolean; keys: readonly StackKey[] }
  | { kind: 'band'; name: string; color: string; hi: readonly (number | null)[]; lo: readonly (number | null)[] }
  | { kind: 'ref'; name: string; v: number };

export interface TrendPane {
  readonly title: string;
  readonly h: number;
  readonly fmt: (value: number) => string;
  readonly min?: number;
  readonly max?: number;
  readonly tag?: { readonly vals: readonly (number | null)[]; readonly color: string };
  readonly series: readonly TrendSeries[];
}

export function niceMax(value: number): number {
  if (!(value > 0)) return 1;
  const power = 10 ** Math.floor(Math.log10(value));
  const mantissa = value / power;
  return (mantissa <= 1 ? 1 : mantissa <= 2 ? 2 : mantissa <= 2.5 ? 2.5 : mantissa <= 5 ? 5 : 10) * power;
}

/** n 期移动平均，不足 n 期为 null。 */
export const movingAverage = (vals: readonly number[], n: number): (number | null)[] =>
  vals.map((_, index) => (index < n - 1 ? null : vals.slice(index - n + 1, index + 1).reduce((a, b) => a + b, 0) / n));

const lastValue = (vals: readonly (number | null)[]) => [...vals].reverse().find(value => value != null) ?? null;

function valuesOf(series: TrendSeries): number[] {
  if (series.kind === 'stack' || series.kind === 'stackbars') {
    if (series.percent) return [100];
    return series.keys[0]!.vals.map((_, index) => series.keys.reduce((sum, key) => sum + (key.vals[index] ?? 0), 0));
  }
  if (series.kind === 'band') return series.hi.filter((value): value is number => value != null);
  if (series.kind === 'ref') return [series.v];
  return series.vals.filter((value): value is number => value != null);
}

function pathOf(vals: readonly (number | null)[], x: (i: number) => number, y: (v: number) => number): string {
  let d = '';
  let pen = false;
  vals.forEach((value, index) => {
    if (value == null) {
      pen = false;
      return;
    }
    d += `${pen ? 'L' : 'M'}${x(index).toFixed(1)} ${y(value).toFixed(1)}`;
    pen = true;
  });
  return d;
}

export function TrendChart({ labels, panes, tipRows, tickEvery = 1, tickLabel, width = 1100, label }: {
  labels: readonly string[];
  panes: readonly TrendPane[];
  tipRows: (index: number) => readonly (string | null)[];
  tickEvery?: number;
  tickLabel?: (label: string, index: number) => string;
  width?: number;
  label: string;
}) {
  const L = 8, R = 76, GAP = 18, TOP = 22, AXIS = 22;
  const n = Math.max(labels.length, 1);
  const bw = (width - L - R) / n;
  const x = (i: number) => L + (i + 0.5) * bw;
  const nodes: ReactNode[] = [];
  let y0 = TOP;
  panes.forEach((pane, paneIndex) => {
    const all = pane.series.flatMap(valuesOf);
    const min = pane.min ?? 0;
    const max = pane.max ?? niceMax(Math.max(...all, 0) * 1.04);
    const h = pane.h;
    const top = y0;
    const y = (v: number) => top + h * (1 - (v - min) / (max - min || 1));
    const ticks = h >= 150 ? 4 : 2;
    const key = (suffix: string) => `p${paneIndex}-${suffix}`;
    for (let k = 0; k <= ticks; k++) {
      const v = min + ((max - min) * k) / ticks;
      nodes.push(<line key={key(`g${k}`)} x1={L} x2={width - R} y1={y(v)} y2={y(v)} className="grid" />);
      nodes.push(<text key={key(`t${k}`)} x={width - R + 8} y={y(v) + 4}>{pane.fmt(v)}</text>);
    }
    nodes.push(<line key={key('axis')} x1={L} x2={width - R} y1={top + h} y2={top + h} className="axis" />);
    pane.series.forEach((series, seriesIndex) => {
      const id = key(`s${seriesIndex}`);
      if (series.kind === 'area') {
        const d = pathOf(series.vals, x, y);
        const first = series.vals.findIndex(value => value != null);
        const last = series.vals.length - 1 - [...series.vals].reverse().findIndex(value => value != null);
        if (first >= 0) nodes.push(<path key={`${id}a`} d={`${d}L${x(last)} ${y(min)}L${x(first)} ${y(min)}Z`} fill={series.color} fillOpacity={0.1} />);
        nodes.push(<path key={`${id}l`} d={d} fill="none" stroke={series.color} strokeWidth={2} strokeLinejoin="round" />);
      } else if (series.kind === 'line') {
        nodes.push(<path key={id} d={pathOf(series.vals, x, y)} fill="none" stroke={series.color} strokeWidth={series.width ?? 2} strokeLinejoin="round" strokeLinecap="round" {...(series.dash ? { strokeDasharray: '5 4' } : {})} />);
        if (series.dots) series.vals.forEach((value, index) => value != null && nodes.push(<circle key={`${id}d${index}`} cx={x(index)} cy={y(value)} r={3.5} fill={series.color} stroke="#fff" strokeWidth={1.5} />));
      } else if (series.kind === 'bars') {
        series.vals.forEach((value, index) => {
          if (!value) return;
          const barTop = y(Math.max(value, min));
          nodes.push(<rect key={`${id}b${index}`} x={x(index) - bw * 0.32} y={barTop} width={Math.max(bw * 0.64, 1)} height={Math.max(y(min) - barTop, 0.5)} rx={bw > 10 ? 2 : 0} fill={series.colors?.[index] ?? series.color} />);
        });
      } else if (series.kind === 'stack' || series.kind === 'stackbars') {
        const base = series.keys[0]!.vals.map(() => 0);
        const totals = base.map((_, index) => series.keys.reduce((sum, item) => sum + (item.vals[index] ?? 0), 0) || 1);
        series.keys.forEach((item, itemIndex) => {
          const vals = item.vals.map((value, index) => (series.percent ? ((value ?? 0) / totals[index]!) * 100 : value ?? 0));
          if (series.kind === 'stackbars') {
            vals.forEach((value, index) => {
              if (!value) return;
              const y1 = y(base[index]!), y2 = y(base[index]! + value);
              nodes.push(<rect key={`${id}k${itemIndex}b${index}`} x={x(index) - bw * 0.32} y={y2} width={bw * 0.64} height={Math.max(y1 - y2 - 1, 0.5)} fill={item.color} />);
            });
          } else {
            const upper = vals.map((value, index) => `${x(index)},${y(base[index]! + value)}`).join(' ');
            const lower = base.map((value, index) => `${x(index)},${y(value)}`).reverse().join(' ');
            nodes.push(<polygon key={`${id}k${itemIndex}`} points={`${upper} ${lower}`} fill={item.color} fillOpacity={0.78} stroke="#fff" strokeWidth={1} />);
          }
          vals.forEach((value, index) => (base[index]! += value));
        });
      } else if (series.kind === 'band') {
        const idx = series.hi.map((value, index) => (value == null ? null : index)).filter((index): index is number => index != null);
        if (idx.length) {
          nodes.push(<polygon key={id} points={`${idx.map(i => `${x(i)},${y(series.hi[i]!)}`).join(' ')} ${[...idx].reverse().map(i => `${x(i)},${y(series.lo[i]!)}`).join(' ')}`} fill={series.color} fillOpacity={0.14} />);
        }
      } else {
        nodes.push(<line key={`${id}r`} x1={L} x2={width - R} y1={y(series.v)} y2={y(series.v)} className="ref" />);
        nodes.push(<text key={`${id}rl`} x={L + 6} y={y(series.v) - 5} className="ref-label">{series.name}</text>);
      }
    });
    // 窗格标题：名称 + 各系列当前值（色块标识系列，文字用正文色）
    let tx = L + 2;
    nodes.push(<text key={key('title')} x={tx} y={top - 8} className="pane-title">{pane.title}</text>);
    tx += pane.title.length * 12.5 + 14;
    for (const series of pane.series) {
      if (series.kind === 'ref') continue;
      const keys = series.kind === 'stack' || series.kind === 'stackbars' ? series.keys : [series];
      for (const item of keys) {
        const value = 'vals' in item ? lastValue(item.vals) : null;
        const text = `${item.name}${value != null && !(('percent' in series) && series.percent) && series.kind !== 'band' ? ` ${pane.fmt(value)}` : ''}`;
        nodes.push(<rect key={key(`k${tx}`)} x={tx} y={top - 16} width={8} height={8} rx={2} fill={item.color} />);
        nodes.push(<text key={key(`kt${tx}`)} x={tx + 12} y={top - 8} className="pane-key">{text}</text>);
        tx += 12 + text.length * 7.2 + 16;
      }
    }
    if (pane.tag) {
      const value = lastValue(pane.tag.vals);
      if (value != null) {
        nodes.push(<rect key={key('tag')} x={width - R + 2} y={y(value) - 9} width={R - 4} height={18} rx={4} fill={pane.tag.color} />);
        nodes.push(<text key={key('tagt')} x={width - R + 8} y={y(value) + 4} className="tag-text">{pane.fmt(value)}</text>);
      }
    }
    y0 += h + GAP + 14;
  });
  const bottom = y0 - GAP - 14;
  const height = bottom + AXIS;
  labels.forEach((text, index) => {
    if (index % tickEvery === 0) nodes.push(<text key={`tick${index}`} x={x(index)} y={height - 5} textAnchor="middle">{tickLabel ? tickLabel(text, index) : text}</text>);
  });
  labels.forEach((_, index) => {
    nodes.push(
      <g key={`col${index}`} className="col" data-tip={tipRows(index).filter((row): row is string => row != null).join('\n')}>
        <line className="guide" x1={x(index)} x2={x(index)} y1={TOP - 4} y2={bottom} />
        <rect x={L + index * bw} y={TOP - 4} width={bw} height={bottom - TOP + 4} fill="transparent" />
      </g>,
    );
  });
  return <svg viewBox={`0 0 ${width} ${height}`} className="viz trend" role="img" aria-label={label}>{nodes}</svg>;
}
