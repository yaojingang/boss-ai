import { useId, type ReactNode } from 'react';

/**
 * Lumen 统一风格趋势图：
 * - 左侧纵轴（与页面所有柱状/散点/直方图对齐），取消右侧股票报价标签；
 * - 面积图使用柔和纵向渐变填充 + 单调三次平滑曲线（不产生过冲）；
 * - 悬停淡蓝竖向高亮带跨窗格联动；支持全宽与左右分栏两种宽度。
 */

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
  /** 兼容保留字段：不再绘制股市右侧价格方块，改为在末点高亮圆点标注。 */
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

const lastEntry = (vals: readonly (number | null)[]) => {
  for (let i = vals.length - 1; i >= 0; i--) {
    if (vals[i] != null) return { index: i, value: vals[i]! };
  }
  return null;
};

function valuesOf(series: TrendSeries): number[] {
  if (series.kind === 'stack' || series.kind === 'stackbars') {
    if (series.percent) return [100];
    if (!series.keys.length) return [];
    return series.keys[0]!.vals.map((_, index) => series.keys.reduce((sum, key) => sum + (key.vals[index] ?? 0), 0));
  }
  if (series.kind === 'band') return series.hi.filter((value): value is number => value != null);
  if (series.kind === 'ref') return [series.v];
  return series.vals.filter((value): value is number => value != null);
}

/** Fritsch-Carlson 单调三次样条路径：曲线顺滑且严格保持局部单调，不会下探负值或过冲峰值。 */
function smoothSegmentPath(pts: readonly (readonly [number, number])[]): string {
  if (!pts.length) return '';
  if (pts.length === 1) return `M${pts[0]![0].toFixed(1)} ${pts[0]![1].toFixed(1)}`;
  if (pts.length === 2) return `M${pts[0]![0].toFixed(1)} ${pts[0]![1].toFixed(1)}L${pts[1]![0].toFixed(1)} ${pts[1]![1].toFixed(1)}`;
  const n = pts.length;
  const dx: number[] = [];
  const slope: number[] = [];
  for (let i = 0; i < n - 1; i++) {
    const d = pts[i + 1]![0] - pts[i]![0];
    dx.push(d);
    slope.push(d ? (pts[i + 1]![1] - pts[i]![1]) / d : 0);
  }
  const m = new Array<number>(n).fill(0);
  m[0] = slope[0]!;
  m[n - 1] = slope[n - 2]!;
  for (let i = 1; i < n - 1; i++) {
    m[i] = slope[i - 1]! * slope[i]! <= 0 ? 0 : (slope[i - 1]! + slope[i]!) / 2;
  }
  for (let i = 0; i < n - 1; i++) {
    if (slope[i] === 0) {
      m[i] = 0;
      m[i + 1] = 0;
    } else {
      const a = m[i]! / slope[i]!;
      const b = m[i + 1]! / slope[i]!;
      const s = a * a + b * b;
      if (s > 9) {
        const t = 3 / Math.sqrt(s);
        m[i] = t * a * slope[i]!;
        m[i + 1] = t * b * slope[i]!;
      }
    }
  }
  let d = `M${pts[0]![0].toFixed(1)} ${pts[0]![1].toFixed(1)}`;
  for (let i = 0; i < n - 1; i++) {
    const h = dx[i]! / 3;
    const c1x = pts[i]![0] + h;
    const c1y = pts[i]![1] + m[i]! * h;
    const c2x = pts[i + 1]![0] - h;
    const c2y = pts[i + 1]![1] - m[i + 1]! * h;
    d += `C${c1x.toFixed(1)} ${c1y.toFixed(1)} ${c2x.toFixed(1)} ${c2y.toFixed(1)} ${pts[i + 1]![0].toFixed(1)} ${pts[i + 1]![1].toFixed(1)}`;
  }
  return d;
}

function splitSegments(vals: readonly (number | null)[], x: (i: number) => number, y: (v: number) => number): (readonly [number, number])[][] {
  const segments: (readonly [number, number])[][] = [];
  let cur: (readonly [number, number])[] = [];
  vals.forEach((value, index) => {
    if (value == null) {
      if (cur.length) {
        segments.push(cur);
        cur = [];
      }
      return;
    }
    cur.push([x(index), y(value)]);
  });
  if (cur.length) segments.push(cur);
  return segments;
}

/** 估算中英文混排 SVG 文本宽度，避免窗格图例重叠。 */
function textWidth(text: string): number {
  let w = 0;
  for (const ch of text) w += ch.charCodeAt(0) > 127 ? 11.2 : 6.4;
  return w;
}

export function TrendChart({ labels, panes, tipRows, tickEvery = 1, tickLabel, width = 1040, label }: {
  labels: readonly string[];
  panes: readonly TrendPane[];
  tipRows: (index: number) => readonly (string | null)[];
  tickEvery?: number;
  tickLabel?: (label: string, index: number) => string;
  width?: number;
  label: string;
}) {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const L = 54, R = 16, GAP = 22, TOP = 26, AXIS = 24;
  const n = Math.max(labels.length, 1);
  const bw = (width - L - R) / n;
  const x = (i: number) => L + (i + 0.5) * bw;
  const defs: ReactNode[] = [];
  const nodes: ReactNode[] = [];
  let y0 = TOP;

  panes.forEach((pane, paneIndex) => {
    const all = pane.series.flatMap(valuesOf);
    const min = pane.min ?? 0;
    const max = pane.max ?? niceMax(Math.max(...all, 0) * 1.06);
    const h = pane.h;
    const top = y0;
    const y = (v: number) => top + h * (1 - (v - min) / (max - min || 1));
    const ticks = h >= 130 ? 3 : 2;
    const key = (suffix: string) => `p${paneIndex}-${suffix}`;

    if (paneIndex > 0) {
      nodes.push(<line key={key('sep')} x1={0} x2={width} y1={top - GAP + 2} y2={top - GAP + 2} stroke="#f1f4f8" strokeWidth={1} />);
    }

    for (let k = 0; k <= ticks; k++) {
      const v = min + ((max - min) * k) / ticks;
      nodes.push(
        <line
          key={key(`g${k}`)}
          x1={L}
          x2={width - R}
          y1={y(v)}
          y2={y(v)}
          className={k === 0 ? 'axis' : 'grid'}
          {...(k > 0 ? { strokeDasharray: '3 3' } : {})}
        />,
      );
      nodes.push(<text key={key(`t${k}`)} x={L - 8} y={y(v) + 3.5} textAnchor="end" className="lumen-tick">{pane.fmt(v)}</text>);
    }

    pane.series.forEach((series, seriesIndex) => {
      const id = key(`s${seriesIndex}`);
      if (series.kind === 'area') {
        const gradId = `${uid}-${id}-grad`;
        defs.push(
          <linearGradient key={gradId} id={gradId} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor={series.color} stopOpacity={0.2} />
            <stop offset="100%" stopColor={series.color} stopOpacity={0.01} />
          </linearGradient>,
        );
        const segs = splitSegments(series.vals, x, y);
        segs.forEach((seg, segIdx) => {
          const lineD = smoothSegmentPath(seg);
          const first = seg[0]!;
          const last = seg.at(-1)!;
          nodes.push(<path key={`${id}a${segIdx}`} d={`${lineD}L${last[0].toFixed(1)} ${y(min).toFixed(1)}L${first[0].toFixed(1)} ${y(min).toFixed(1)}Z`} fill={`url(#${gradId})`} />);
          nodes.push(<path key={`${id}l${segIdx}`} d={lineD} fill="none" stroke={series.color} strokeWidth={2.2} strokeLinejoin="round" strokeLinecap="round" />);
        });
        const end = lastEntry(series.vals);
        if (end) {
          nodes.push(<circle key={`${id}end`} cx={x(end.index)} cy={y(end.value)} r={4} fill={series.color} stroke="#fff" strokeWidth={2} />);
        }
      } else if (series.kind === 'line') {
        const segs = splitSegments(series.vals, x, y);
        segs.forEach((seg, segIdx) => {
          nodes.push(
            <path
              key={`${id}-${segIdx}`}
              d={smoothSegmentPath(seg)}
              fill="none"
              stroke={series.color}
              strokeWidth={series.width ?? 2}
              strokeLinejoin="round"
              strokeLinecap="round"
              {...(series.dash ? { strokeDasharray: '5 4' } : {})}
            />,
          );
        });
        if (series.dots) {
          series.vals.forEach((value, index) => value != null && nodes.push(<circle key={`${id}d${index}`} cx={x(index)} cy={y(value)} r={3.2} fill={series.color} stroke="#fff" strokeWidth={1.5} />));
        } else {
          const end = lastEntry(series.vals);
          if (end) nodes.push(<circle key={`${id}end`} cx={x(end.index)} cy={y(end.value)} r={3} fill={series.color} stroke="#fff" strokeWidth={1.4} />);
        }
      } else if (series.kind === 'bars') {
        series.vals.forEach((value, index) => {
          if (!value) return;
          const barTop = y(Math.max(value, min));
          const barW = Math.max(bw * 0.56, 2);
          nodes.push(<rect key={`${id}b${index}`} x={x(index) - barW / 2} y={barTop} width={barW} height={Math.max(y(min) - barTop, 1)} rx={barW > 6 ? 3 : 1} fill={series.colors?.[index] ?? series.color} fillOpacity={0.86} />);
        });
      } else if (series.kind === 'stack' || series.kind === 'stackbars') {
        if (!series.keys.length) return;
        const base = series.keys[0]!.vals.map(() => 0);
        const totals = base.map((_, index) => series.keys.reduce((sum, item) => sum + (item.vals[index] ?? 0), 0) || 1);
        series.keys.forEach((item, itemIndex) => {
          const vals = item.vals.map((value, index) => (series.percent ? ((value ?? 0) / totals[index]!) * 100 : value ?? 0));
          if (series.kind === 'stackbars') {
            const barW = Math.max(bw * 0.56, 2);
            vals.forEach((value, index) => {
              if (!value) return;
              const y1 = y(base[index]!), y2 = y(base[index]! + value);
              nodes.push(<rect key={`${id}k${itemIndex}b${index}`} x={x(index) - barW / 2} y={y2} width={barW} height={Math.max(y1 - y2 - 1, 0.8)} rx={barW > 6 ? 2 : 0} fill={item.color} fillOpacity={0.9} />);
            });
          } else {
            const upper = vals.map((value, index) => `${x(index).toFixed(1)},${y(base[index]! + value).toFixed(1)}`).join(' ');
            const lower = base.map((value, index) => `${x(index).toFixed(1)},${y(value).toFixed(1)}`).reverse().join(' ');
            nodes.push(<polygon key={`${id}k${itemIndex}`} points={`${upper} ${lower}`} fill={item.color} fillOpacity={0.8} stroke="#fff" strokeWidth={1.2} />);
          }
          vals.forEach((value, index) => (base[index]! += value));
        });
      } else if (series.kind === 'band') {
        const idx = series.hi.map((value, index) => (value == null ? null : index)).filter((index): index is number => index != null);
        if (idx.length) {
          nodes.push(<polygon key={id} points={`${idx.map(i => `${x(i).toFixed(1)},${y(series.hi[i]!).toFixed(1)}`).join(' ')} ${[...idx].reverse().map(i => `${x(i).toFixed(1)},${y(series.lo[i]!).toFixed(1)}`).join(' ')}`} fill={series.color} fillOpacity={0.14} />);
        }
      } else {
        nodes.push(<line key={`${id}r`} x1={L} x2={width - R} y1={y(series.v)} y2={y(series.v)} className="ref" />);
        nodes.push(<text key={`${id}rl`} x={width - R - 4} y={y(series.v) - 5} textAnchor="end" className="ref-label">{series.name}</text>);
      }
    });

    // 窗格标题与柔和色点图例（无股票式右侧价格牌）
    let tx = L;
    let legendIdx = 0;
    nodes.push(<text key={key('title')} x={tx} y={top - 10} className="pane-title">{pane.title}</text>);
    tx += textWidth(pane.title) + 16;
    for (const series of pane.series) {
      if (series.kind === 'ref') continue;
      const keys = series.kind === 'stack' || series.kind === 'stackbars' ? series.keys : [series];
      for (const item of keys) {
        const end = 'vals' in item ? lastEntry(item.vals) : null;
        const showVal = end != null && !(('percent' in series) && series.percent) && series.kind !== 'band';
        const text = `${item.name}${showVal ? ` ${pane.fmt(end.value)}` : ''}`;
        const itemW = 12 + textWidth(text) + 14;
        if (tx + itemW > width - R + 8) break;
        const idx = legendIdx++;
        nodes.push(<rect key={key(`k${idx}`)} x={tx} y={top - 18} width={8} height={8} rx={2} fill={item.color} />);
        nodes.push(<text key={key(`kt${idx}`)} x={tx + 12} y={top - 10} className="pane-key">{text}</text>);
        tx += itemW;
      }
    }
    y0 += h + GAP + 16;
  });

  const bottom = y0 - GAP - 16;
  const height = bottom + AXIS;
  labels.forEach((text, index) => {
    if (index % tickEvery === 0) nodes.push(<text key={`tick${index}`} x={x(index)} y={height - 6} textAnchor="middle" className="lumen-tick">{tickLabel ? tickLabel(text, index) : text}</text>);
  });
  labels.forEach((_, index) => {
    nodes.push(
      <g key={`col${index}`} className="col" data-tip={tipRows(index).filter((row): row is string => row != null).join('\n')}>
        <rect x={L + index * bw} y={TOP - 4} width={bw} height={bottom - TOP + 4} fill="transparent" />
        <line className="guide" x1={x(index)} x2={x(index)} y1={TOP - 4} y2={bottom} />
      </g>,
    );
  });

  return (
    <svg viewBox={`0 0 ${width} ${height}`} className="viz trend" role="img" aria-label={label}>
      {defs.length > 0 && <defs>{defs}</defs>}
      {nodes}
    </svg>
  );
}
