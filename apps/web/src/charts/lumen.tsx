import type { ReactNode } from 'react';
import { axisTokens, points10 } from '../format.js';
import { Empty } from './basic.js';

/** 参考报告 V1 Lumen 视觉色板：品牌钴蓝 + 对比暖橙 + 语义色与顺序热力梯度。 */
export const LUMEN = {
  blue: '#0f62fe',
  orange: '#f47230',
  emerald: '#00b894',
  amber: '#f2a600',
  pink: '#ee7fac',
  green: '#0e9f6e',
  violet: '#6a4ce2',
  red: '#e5484d',
  ink: '#16181d',
  ink2: '#5b6577',
  ink3: '#9aa3b2',
  track: '#eef1f6',
  grid: '#eef1f5',
  line: '#e9ecf1',
} as const;

const SEQ_STOPS = ['#eaf1ff', '#d5e4ff', '#b8d1ff', '#8fb6ff', '#5f96fe', '#2f75f5', '#0f62fe', '#0b4fd1', '#0a3fa8'] as const;

export function seqColor(score: number): string {
  const clamped = Math.max(0, Math.min(100, score));
  const idx = Math.min(SEQ_STOPS.length - 1, Math.floor((clamped / 100) * SEQ_STOPS.length));
  return SEQ_STOPS[idx]!;
}

const polar = (cx: number, cy: number, r: number, deg: number) => {
  const rad = (deg * Math.PI) / 180;
  return [cx + r * Math.cos(rad), cy + r * Math.sin(rad)] as const;
};

function arcPath(cx: number, cy: number, r: number, startDeg: number, endDeg: number): string {
  const [x0, y0] = polar(cx, cy, r, startDeg);
  const [x1, y1] = polar(cx, cy, r, endDeg);
  const sweep = Math.abs(endDeg - startDeg);
  const large = sweep > 180 ? 1 : 0;
  return `M${x0.toFixed(1)} ${y0.toFixed(1)}A${r} ${r} 0 ${large} 1 ${x1.toFixed(1)} ${y1.toFixed(1)}`;
}

/** 270° 综合效能仪表盘（参考报告 Hero Gauge）。 */
export function RadialGauge({ score, label, grade, gradeTone = 'blue', ariaLabel = '综合效能仪表盘', tip }: {
  score: number | null;
  label: string;
  grade?: string | null | undefined;
  gradeTone?: 'green' | 'blue' | 'amber' | 'red' | 'gray' | undefined;
  ariaLabel?: string | undefined;
  tip?: string | undefined;
}) {
  const cx = 110, cy = 104, r = 74;
  const start = 135, span = 270;
  const clamped = score === null ? 0 : Math.max(0, Math.min(100, score));
  const end = start + (clamped / 100) * span;
  const stroke = score === null ? LUMEN.track : clamped >= 80 ? LUMEN.blue : clamped >= 60 ? LUMEN.blue : LUMEN.orange;
  const ticks = [40, 60, 80];
  return (
    <div className="lumen-gauge-wrap" data-tip={tip}>
      <svg viewBox="0 0 220 184" className="viz lumen-gauge" role="img" aria-label={ariaLabel}>
        <path d={arcPath(cx, cy, r, start, start + span)} fill="none" stroke={LUMEN.track} strokeWidth={11} strokeLinecap="round" />
        {score !== null && clamped > 0.5 && (
          <path d={arcPath(cx, cy, r, start, end)} fill="none" stroke={stroke} strokeWidth={11} strokeLinecap="round" />
        )}
        {ticks.map(t => {
          const deg = start + (t / 100) * span;
          const [tx0, ty0] = polar(cx, cy, r + 9, deg);
          const [tx1, ty1] = polar(cx, cy, r + 14, deg);
          const [lx, ly] = polar(cx, cy, r + 24, deg);
          return (
            <g key={t}>
              <line x1={tx0} y1={ty0} x2={tx1} y2={ty1} stroke="#d4dbe6" strokeWidth={1.2} />
              <text x={lx} y={ly + 3} textAnchor="middle" className="lumen-tick">{t}</text>
            </g>
          );
        })}
        <text x={cx} y={cy + 6} textAnchor="middle" className="lumen-gauge-score">{score === null ? '—' : Math.round(score)}</text>
        <text x={cx} y={cy + 26} textAnchor="middle" className="lumen-gauge-sub">{label}</text>
      </svg>
      {grade && <span className={`bd ${gradeTone} lumen-gauge-pill`}>{grade}</span>}
    </div>
  );
}

/** 三维同心进度环（参考报告 00 Overview Activity Rings，紧凑高度版）。 */
export function ActivityRings({ items, ariaLabel }: {
  items: readonly { name: string; value: number; display: string; color: string; tip?: string }[];
  ariaLabel: string;
}) {
  if (!items.length) return <Empty>暂无数据</Empty>;
  const cx = 96, cy = 84;
  const radii = [66, 49, 32];
  return (
    <div className="lumen-rings-wrap">
      <div className="lumen-inline-legend">
        {items.map(item => (
          <span key={item.name} data-tip={item.tip}>
            <i style={{ background: item.color }} />
            <span>{item.name}</span>
            <b>{item.display}</b>
          </span>
        ))}
      </div>
      <svg viewBox="0 0 192 168" className="viz lumen-rings" role="img" aria-label={ariaLabel}>
        {items.slice(0, 3).map((item, idx) => {
          const r = radii[idx]!;
          const pct = Math.max(0, Math.min(100, item.value));
          const c = 2 * Math.PI * r;
          const dash = (pct / 100) * c;
          return (
            <g key={item.name} data-tip={item.tip ?? `${item.name}\n${item.display}`}>
              <circle cx={cx} cy={cy} r={r} fill="none" stroke={LUMEN.track} strokeWidth={10} />
              {pct > 0 && (
                <circle
                  cx={cx}
                  cy={cy}
                  r={r}
                  fill="none"
                  stroke={item.color}
                  strokeWidth={10}
                  strokeLinecap="round"
                  strokeDasharray={`${dash.toFixed(1)} ${c.toFixed(1)}`}
                  transform={`rotate(-90 ${cx} ${cy})`}
                  className="arc"
                />
              )}
            </g>
          );
        })}
      </svg>
    </div>
  );
}

/** 成本拆解瀑布图（参考报告 00 Overview Waterfall）。 */
export function CostWaterfall({ steps, total, fmt, ariaLabel }: {
  steps: readonly { name: string; value: number; color: string; share: string; tip?: string }[];
  total: number;
  fmt: (v: number) => string;
  ariaLabel: string;
}) {
  if (!(total > 0) || !steps.length) return <Empty>暂无成本数据</Empty>;
  const w = 360, h = 186, p = { l: 12, r: 12, t: 22, b: 30 };
  const cols = steps.length + 1;
  const cw = (w - p.l - p.r) / cols;
  const bw = Math.min(40, cw * 0.62);
  const max = total * 1.12;
  const y = (v: number) => p.t + (h - p.t - p.b) * (1 - v / (max || 1));
  let acc = 0;
  const nodes: ReactNode[] = [];
  steps.forEach((step, idx) => {
    const x = p.l + idx * cw + (cw - bw) / 2;
    const yBottom = y(acc);
    acc += step.value;
    const yTop = y(acc);
    const barH = Math.max(yBottom - yTop, step.value > 0 ? 3 : 0);
    const nextX = p.l + (idx + 1) * cw + (cw - bw) / 2;
    nodes.push(
      <g key={step.name} className="bar" data-tip={step.tip ?? `${step.name}\n${fmt(step.value)} · ${step.share}`}>
        <rect x={x} y={yTop} width={bw} height={barH} rx={4} fill={step.color} />
        <line x1={x + bw} x2={nextX} y1={yTop} y2={yTop} stroke="#d4dbe6" strokeDasharray="3 3" strokeWidth={1} />
        <text x={x + bw / 2} y={Math.max(12, yTop - 6)} textAnchor="middle" className="lumen-bar-val">{fmt(step.value)}</text>
        <text x={x + bw / 2} y={h - 14} textAnchor="middle">{step.name}</text>
      </g>,
    );
  });
  const tx = p.l + steps.length * cw + (cw - bw) / 2;
  const ty = y(total);
  nodes.push(
    <g key="total" className="bar" data-tip={`合计等价成本\n${fmt(total)}`}>
      <rect x={tx} y={ty} width={bw} height={Math.max(y(0) - ty, 3)} rx={4} fill={LUMEN.ink} />
      <text x={tx + bw / 2} y={Math.max(12, ty - 6)} textAnchor="middle" className="lumen-bar-val strong">{fmt(total)}</text>
      <text x={tx + bw / 2} y={h - 14} textAnchor="middle" className="lumen-axis-strong">合计</text>
    </g>,
  );
  return (
    <svg viewBox={`0 0 ${w} ${h}`} className="viz" role="img" aria-label={ariaLabel}>
      {[0, 0.5, 1].map(f => (
        <line key={f} x1={p.l} x2={w - p.r} y1={y(total * f)} y2={y(total * f)} className="grid" />
      ))}
      <line x1={p.l} x2={w - p.r} y1={y(0)} y2={y(0)} stroke="#dfe3ea" />
      {nodes}
    </svg>
  );
}

/** 10×10 百格华夫饼图（参考报告 03 GEO Waffle）。 */
export function WaffleChart({ items, ariaLabel }: {
  items: readonly { name: string; pct: number; display: string; sub?: string; color: string; tip?: string }[];
  ariaLabel: string;
}) {
  const active = items.filter(item => item.pct > 0);
  if (!active.length) return <Empty>暂无数据</Empty>;
  // 将百分比分配到 100 个格子（最大余数法保证总和恰好 100）
  const raw = active.map(item => (item.pct / active.reduce((s, x) => s + x.pct, 0)) * 100);
  const counts = raw.map(v => Math.floor(v));
  let remain = 100 - counts.reduce((s, v) => s + v, 0);
  raw.map((v, i) => ({ i, frac: v - counts[i]! })).sort((a, b) => b.frac - a.frac).forEach(({ i }) => {
    if (remain > 0) {
      counts[i]! += 1;
      remain -= 1;
    }
  });
  const cells: { color: string; tip: string }[] = [];
  active.forEach((item, idx) => {
    for (let k = 0; k < counts[idx]!; k++) {
      cells.push({ color: item.color, tip: item.tip ?? `${item.name}\n${item.display}${item.sub ? ` · ${item.sub}` : ''}` });
    }
  });
  return (
    <div className="lumen-waffle-wrap">
      <svg viewBox="0 0 184 184" width={184} height={184} className="viz lumen-waffle-svg" role="img" aria-label={ariaLabel}>
        {cells.map((cell, index) => {
          const row = Math.floor(index / 10);
          const col = index % 10;
          return <rect key={index} x={col * 18 + 2} y={row * 18 + 2} width={14.5} height={14.5} rx={3.2} fill={cell.color} className="cell" data-tip={cell.tip} />;
        })}
      </svg>
      <div className="lumen-waffle-legend">
        {active.map(item => (
          <div key={item.name} className="lumen-waffle-item" data-tip={item.tip}>
            <div className="lumen-waffle-label"><i style={{ background: item.color }} /><span>{item.name}</span></div>
            <strong className="num">{item.display}</strong>
            {item.sub && <small>{item.sub}</small>}
          </div>
        ))}
      </div>
    </div>
  );
}

/** 效能基准子弹图（参考报告 02 SEO Bullet Graph，紧凑等高版）。 */
export function BulletChart({ rows, ariaLabel }: {
  rows: readonly { name: string; value: number | null; target: number; display: string; targetLabel: string; tip?: string }[];
  ariaLabel: string;
}) {
  if (!rows.length) return <Empty>暂无数据</Empty>;
  const w = 480, rowH = 36, p = { l: 108, r: 62, t: 8, b: 18 };
  const h = p.t + rows.length * rowH + p.b;
  const barW = w - p.l - p.r;
  const x = (pct: number) => p.l + (Math.max(0, Math.min(100, pct)) / 100) * barW;
  return (
    <svg viewBox={`0 0 ${w} ${h}`} className="viz lumen-compact-svg" role="img" aria-label={ariaLabel}>
      {rows.map((row, idx) => {
        const cy = p.t + idx * rowH + rowH / 2;
        const val = row.value ?? 0;
        const color = row.value === null ? '#d4dbe6' : val >= row.target ? LUMEN.blue : val >= row.target * 0.75 ? LUMEN.orange : LUMEN.red;
        return (
          <g key={row.name} className="bar" data-tip={row.tip ?? `${row.name}\n当前 ${row.display} · 目标 ${row.targetLabel}`}>
            <text x={p.l - 10} y={cy + 4} textAnchor="end" className="lumen-axis-strong">{row.name}</text>
            <rect x={p.l} y={cy - 9} width={barW} height={18} rx={4} fill="#f1f4f8" />
            <rect x={p.l} y={cy - 9} width={barW * 0.8} height={18} rx={4} fill="#e7edf7" />
            <rect x={p.l} y={cy - 9} width={barW * 0.5} height={18} rx={4} fill="#dce4f0" />
            {row.value !== null && (
              <rect x={p.l} y={cy - 4.5} width={Math.max(x(val) - p.l, val > 0 ? 4 : 0)} height={9} rx={3} fill={color} />
            )}
            <line x1={x(row.target)} x2={x(row.target)} y1={cy - 11} y2={cy + 11} stroke={LUMEN.ink} strokeWidth={2} />
            <text x={w - p.r + 10} y={cy + 4} className="lumen-bar-val strong">{row.display}</text>
          </g>
        );
      })}
      {[0, 50, 80, 100].map(t => (
        <text key={t} x={x(t)} y={h - 3} textAnchor="middle" className="lumen-tick">{t}%</text>
      ))}
    </svg>
  );
}

/** 6 维效能雷达图（左图右表并排布局，避免纵向过高并提升数值可读性）。 */
export function RadarChart({ axes, currentLabel, benchmarkLabel, ariaLabel }: {
  axes: readonly {
    name: string;
    current: number;
    benchmark: number;
    display: string;
    benchmarkDisplay?: string | undefined;
    gapDisplay?: string | undefined;
    hasValue?: boolean | undefined;
  }[];
  currentLabel: string;
  benchmarkLabel: string;
  ariaLabel: string;
}) {
  if (axes.length < 3) return <Empty>暂无数据</Empty>;
  const w = 264, h = 216, cx = 132, cy = 108, R = 70;
  const angle = (i: number) => -90 + (360 / axes.length) * i;
  const poly = (getter: (axis: typeof axes[number]) => number) =>
    axes.map((axis, i) => {
      const [px, py] = polar(cx, cy, (Math.max(0, Math.min(100, getter(axis))) / 100) * R, angle(i));
      return `${px.toFixed(1)},${py.toFixed(1)}`;
    }).join(' ');
  return (
    <div>
      <div className="lumen-inline-legend">
        <span><i style={{ background: LUMEN.blue }} />{currentLabel}</span>
        <span><i style={{ background: LUMEN.orange }} />{benchmarkLabel}</span>
      </div>
      <div className="lumen-radar-wrap">
        <svg viewBox={`0 0 ${w} ${h}`} width={w} height={h} className="viz lumen-radar-svg" role="img" aria-label={ariaLabel}>
          {[25, 50, 75, 100].map(ring => (
            <polygon
              key={ring}
              points={axes.map((_, i) => {
                const [px, py] = polar(cx, cy, (ring / 100) * R, angle(i));
                return `${px.toFixed(1)},${py.toFixed(1)}`;
              }).join(' ')}
              fill="none"
              stroke={LUMEN.grid}
              strokeWidth={1}
            />
          ))}
          {axes.map((axis, i) => {
            const [px, py] = polar(cx, cy, R, angle(i));
            const [lx, ly] = polar(cx, cy, R + 17, angle(i));
            const anchor = Math.abs(lx - cx) < 10 ? 'middle' : lx > cx ? 'start' : 'end';
            return (
              <g key={axis.name}>
                <line x1={cx} y1={cy} x2={px} y2={py} stroke={LUMEN.grid} strokeWidth={1} />
                <text x={lx} y={ly + 3} textAnchor={anchor} className="lumen-tick" style={{ fill: LUMEN.ink }}>{axis.name}</text>
              </g>
            );
          })}
          <polygon points={poly(a => a.benchmark)} fill={LUMEN.orange} fillOpacity={0.08} stroke={LUMEN.orange} strokeWidth={1.5} strokeDasharray="4 3" />
          <polygon points={poly(a => a.current)} fill={LUMEN.blue} fillOpacity={0.16} stroke={LUMEN.blue} strokeWidth={2} />
          {axes.map((axis, i) => {
            const [px, py] = polar(cx, cy, (Math.max(0, Math.min(100, axis.current)) / 100) * R, angle(i));
            const benchText = axis.benchmarkDisplay ?? `${Math.round(axis.benchmark)}%`;
            return (
              <circle
                key={axis.name}
                cx={px}
                cy={py}
                r={3.5}
                fill={LUMEN.blue}
                stroke="#fff"
                strokeWidth={1.4}
                className="pt"
                data-tip={`${axis.name}\n${currentLabel} ${axis.display}\n${benchmarkLabel} ${benchText}`}
              />
            );
          })}
        </svg>
        <div className="lumen-radar-list">
          {axes.map(axis => {
            const hasVal = axis.hasValue ?? (axis.display !== '—');
            const diff = axis.current - axis.benchmark;
            const ok = diff >= 0;
            const benchText = axis.benchmarkDisplay ?? `${Math.round(axis.benchmark)}%`;
            const gapText = axis.gapDisplay ?? (Math.abs(diff) < 1 ? diff.toFixed(1) : String(Math.round(diff)));
            return (
              <div key={axis.name} className="lumen-radar-row" data-tip={`${axis.name}\n当前 ${axis.display} · 目标 ${benchText}`}>
                <span>{axis.name}</span>
                <b className="num">{axis.display}</b>
                {hasVal
                  ? <small className={ok ? 'good' : 'warn'}>{ok ? '达标' : gapText}</small>
                  : <small className="muted">待评</small>}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

/** 防止斜率图左右标签重叠的简单排布。 */
function spreadY(targets: readonly number[], minY: number, maxY: number, minGap: number): number[] {
  const indexed = targets.map((y, i) => ({ y, i })).sort((a, b) => a.y - b.y);
  for (let k = 1; k < indexed.length; k++) {
    if (indexed[k]!.y < indexed[k - 1]!.y + minGap) {
      indexed[k]!.y = indexed[k - 1]!.y + minGap;
    }
  }
  const last = indexed.at(-1);
  if (last && last.y > maxY) {
    const shift = last.y - maxY;
    for (const item of indexed) item.y = Math.max(minY, item.y - shift);
  }
  const result = new Array<number>(targets.length);
  for (const item of indexed) result[item.i] = item.y;
  return result;
}

/** 前后半程斜率对比图（动态高度，消除冗余留白）。 */
export function SlopeChart({ rows, leftHeader, rightHeader, ariaLabel }: {
  rows: readonly { name: string; beforeNorm: number; afterNorm: number; beforeLabel: string; afterLabel: string; deltaLabel: string; highlight?: boolean; tone?: 'up' | 'down' | 'flat'; tip?: string }[];
  leftHeader: string;
  rightHeader: string;
  ariaLabel: string;
}) {
  if (!rows.length) return <Empty>数据不足，至少需要 2 天记录</Empty>;
  const w = 460, xL = 160, xR = 300, top = 30;
  const h = Math.max(166, 44 + rows.length * 30);
  const bot = h - 18;
  const mapY = (v: number) => top + (bot - top) * (1 - Math.max(0, Math.min(100, v)) / 100);
  const leftYs = spreadY(rows.map(r => mapY(r.beforeNorm)), top, bot, 22);
  const rightYs = spreadY(rows.map(r => mapY(r.afterNorm)), top, bot, 22);
  return (
    <svg viewBox={`0 0 ${w} ${h}`} className="viz lumen-compact-svg" role="img" aria-label={ariaLabel}>
      <text x={xL} y={16} textAnchor="middle" className="lumen-axis-strong">{leftHeader}</text>
      <text x={xR} y={16} textAnchor="middle" className="lumen-axis-strong">{rightHeader}</text>
      <line x1={xL} x2={xL} y1={top - 6} y2={bot + 6} stroke="#d4dbe6" strokeWidth={1.2} />
      <line x1={xR} x2={xR} y1={top - 6} y2={bot + 6} stroke="#d4dbe6" strokeWidth={1.2} />
      {rows.map((row, i) => {
        const y1 = leftYs[i]!;
        const y2 = rightYs[i]!;
        const color = row.highlight ? LUMEN.blue : row.tone === 'down' ? LUMEN.orange : '#5b92fa';
        const deltaColor = row.tone === 'up' ? LUMEN.green : row.tone === 'down' ? LUMEN.orange : LUMEN.ink3;
        return (
          <g key={row.name} data-tip={row.tip ?? `${row.name}\n${leftHeader} ${row.beforeLabel} → ${rightHeader} ${row.afterLabel} (${row.deltaLabel})`}>
            <line x1={xL} y1={y1} x2={xR} y2={y2} stroke={color} strokeWidth={row.highlight ? 2.6 : 1.5} strokeOpacity={row.highlight ? 1 : 0.78} />
            <circle cx={xL} cy={y1} r={row.highlight ? 4.2 : 3.2} fill={color} stroke="#fff" strokeWidth={1.2} />
            <circle cx={xR} cy={y2} r={row.highlight ? 4.2 : 3.2} fill={color} stroke="#fff" strokeWidth={1.2} />
            <text x={xL - 10} y={y1 + 4} textAnchor="end" className={row.highlight ? 'lumen-bar-val strong' : 'lumen-slope-lbl'}>{row.name} {row.beforeLabel}</text>
            <text x={xR + 10} y={y2 + 4} textAnchor="start" className={row.highlight ? 'lumen-bar-val strong' : 'lumen-slope-lbl'}>
              {row.afterLabel} <tspan fill={deltaColor}>{row.deltaLabel}</tspan>
            </text>
          </g>
        );
      })}
    </svg>
  );
}

/** 中心零轴发散条形图（参考报告 01 Panorama Diverging Bar）。 */
export function DivergingBarChart({ rows, leftLegend, rightLegend, ariaLabel }: {
  rows: readonly { id?: string; name: string; deltaPct: number; display: string; tip?: string }[];
  leftLegend: string;
  rightLegend: string;
  ariaLabel: string;
}) {
  if (!rows.length) return <Empty>暂无对比数据</Empty>;
  const w = 460, rowH = 28, p = { l: 100, r: 44, t: 10, b: 14 };
  const h = p.t + rows.length * rowH + p.b;
  const maxAbs = Math.max(...rows.map(r => Math.abs(r.deltaPct)), 20);
  const cx = p.l + (w - p.l - p.r) / 2;
  const half = Math.max(36, (w - p.l - p.r) / 2 - 42);
  return (
    <div>
      <div className="lumen-inline-legend">
        <span><i style={{ background: LUMEN.red }} />{leftLegend}</span>
        <span><i style={{ background: LUMEN.blue }} />{rightLegend}</span>
      </div>
      <svg viewBox={`0 0 ${w} ${h}`} className="viz" role="img" aria-label={ariaLabel}>
        <line x1={cx} x2={cx} y1={p.t} y2={h - p.b} stroke="#cbd5e1" strokeWidth={1.2} />
        {rows.map((row, i) => {
          const cy = p.t + i * rowH + rowH / 2;
          const len = (Math.abs(row.deltaPct) / maxAbs) * half;
          const pos = row.deltaPct >= 0;
          const bx = pos ? cx : cx - len;
          const color = pos ? LUMEN.blue : LUMEN.red;
          return (
            <g key={row.id ?? `${row.name}-${i}`} className="bar" data-tip={row.tip ?? `${row.name}\n偏离均值 ${row.display}`}>
              <text x={p.l - 10} y={cy + 4} textAnchor="end" className="lumen-axis-strong">{row.name}</text>
              <rect x={bx} y={cy - 6} width={Math.max(len, 2)} height={12} rx={3} fill={color} fillOpacity={0.9} />
              <text x={pos ? cx + len + 6 : cx - len - 6} y={cy + 4} textAnchor={pos ? 'start' : 'end'} className="lumen-bar-val" style={{ fill: color }}>{row.display}</text>
            </g>
          );
        })}
      </svg>
    </div>
  );
}

/** 任务类型价值分区间哑铃图（紧凑行高）。 */
export function ScoreRangeChart({ rows, ariaLabel }: {
  rows: readonly { name: string; min: number; avg: number; max: number; count: number; color: string; tip?: string }[];
  ariaLabel: string;
}) {
  if (!rows.length) return <Empty>暂无已评估任务</Empty>;
  const w = 460, rowH = 30, p = { l: 84, r: 44, t: 18, b: 22 };
  const h = p.t + rows.length * rowH + p.b;
  const x = (score: number) => p.l + (Math.max(0, Math.min(100, score)) / 100) * (w - p.l - p.r);
  return (
    <div>
      <div className="lumen-inline-legend">
        <span><i style={{ background: LUMEN.orange }} />最低分</span>
        <span><i style={{ background: LUMEN.blue }} />均分</span>
        <span><i style={{ background: LUMEN.green }} />最高分</span>
      </div>
      <svg viewBox={`0 0 ${w} ${h}`} className="viz" role="img" aria-label={ariaLabel}>
        <rect x={x(60)} y={p.t} width={x(80) - x(60)} height={h - p.t - p.b} fill="#edf2ff" rx={4} />
        <text x={(x(60) + x(80)) / 2} y={p.t - 4} textAnchor="middle" className="lumen-tick" style={{ fill: LUMEN.blue }}>6–8 标准带</text>
        {[0, 20, 40, 60, 80, 100].map(t => (
          <g key={t}>
            <line x1={x(t)} x2={x(t)} y1={p.t} y2={h - p.b} className={t === 80 ? 'ref' : 'grid'} />
            <text x={x(t)} y={h - 6} textAnchor="middle" className="lumen-tick">{t / 10}</text>
          </g>
        ))}
        {rows.map((row, i) => {
          const cy = p.t + i * rowH + rowH / 2;
          return (
            <g key={row.name} data-tip={row.tip ?? `${row.name}（${row.count} 项）\n最高 ${points10(row.max)} · 均值 ${points10(row.avg)} · 最低 ${points10(row.min)}（满分 10）`}>
              <text x={p.l - 10} y={cy + 4} textAnchor="end" className="lumen-axis-strong">{row.name}</text>
              <line x1={x(row.min)} x2={x(row.max)} y1={cy} y2={cy} stroke="#cbd5e1" strokeWidth={3} strokeLinecap="round" />
              <circle cx={x(row.min)} cy={cy} r={4} fill={LUMEN.orange} stroke="#fff" strokeWidth={1.2} />
              <circle cx={x(row.max)} cy={cy} r={4} fill={LUMEN.green} stroke="#fff" strokeWidth={1.2} />
              <circle cx={x(row.avg)} cy={cy} r={5.5} fill={LUMEN.blue} stroke="#fff" strokeWidth={1.8} className="pt" />
              <text x={w - p.r + 10} y={cy + 4} className="lumen-bar-val strong">{points10(row.avg)}</text>
            </g>
          );
        })}
      </svg>
    </div>
  );
}

/** 南丁格尔玫瑰图（参考报告 03 GEO Nightingale Rose）。 */
export function RoseChart({ slices, ariaLabel }: {
  slices: readonly { name: string; value: number; display: string; share: string; color: string; tip?: string }[];
  ariaLabel: string;
}) {
  const active = slices.filter(slice => slice.value > 0);
  if (!active.length) return <Empty>暂无任务数据</Empty>;
  const cx = 104, cy = 104, maxR = 82, minR = 16;
  const maxVal = Math.max(...active.map(s => s.value), 1);
  const step = 360 / active.length;
  return (
    <div className="lumen-rose-wrap">
      <svg viewBox="0 0 208 208" width={208} height={208} className="viz lumen-rose-svg" role="img" aria-label={ariaLabel}>
        {[0.35, 0.68, 1].map(f => (
          <circle key={f} cx={cx} cy={cy} r={minR + (maxR - minR) * f} fill="none" stroke={LUMEN.grid} strokeWidth={1} />
        ))}
        {active.map((slice, i) => {
          const r = minR + Math.sqrt(slice.value / maxVal) * (maxR - minR);
          const a0 = -90 + i * step;
          const a1 = a0 + step;
          const [x0, y0] = polar(cx, cy, r, a0);
          const [x1, y1] = polar(cx, cy, r, a1);
          const large = step > 180 ? 1 : 0;
          const d = active.length === 1
            ? `M${cx} ${cy - r}A${r} ${r} 0 1 1 ${cx - 0.1} ${cy - r}Z`
            : `M${cx} ${cy}L${x0.toFixed(1)} ${y0.toFixed(1)}A${r.toFixed(1)} ${r.toFixed(1)} 0 ${large} 1 ${x1.toFixed(1)} ${y1.toFixed(1)}Z`;
          return (
            <path
              key={slice.name}
              d={d}
              fill={slice.color}
              fillOpacity={0.86}
              stroke="#fff"
              strokeWidth={1.8}
              className="arc"
              data-tip={slice.tip ?? `${slice.name}\n${slice.display} · ${slice.share}`}
            />
          );
        })}
        <circle cx={cx} cy={cy} r={12} fill="#fff" />
      </svg>
      <div className="donut-legend">
        {active.map(slice => (
          <div key={slice.name} data-tip={slice.tip}>
            <i style={{ background: slice.color }} />
            <span>{slice.name}</span>
            <b>{slice.share}</b>
            <small>{slice.display}</small>
          </div>
        ))}
      </div>
    </div>
  );
}

/** 24 小时活跃分布直方图（紧凑高度）。 */
export function HourHistogram({ hours, workShare, peakHour, ariaLabel }: {
  hours: readonly { hour: number; total: number; sessions: number }[];
  workShare: number;
  peakHour: number;
  ariaLabel: string;
}) {
  const max = Math.max(...hours.map(h => h.total), 0);
  if (!(max > 0)) return <Empty>暂无分时数据</Empty>;
  const w = 500, h = 178, p = { l: 46, r: 12, t: 16, b: 26 };
  const cw = (w - p.l - p.r) / 24;
  const y = (v: number) => p.t + (h - p.t - p.b) * (1 - v / (max * 1.1));
  return (
    <div>
      <div className="lumen-inline-legend">
        <span><i style={{ background: LUMEN.blue }} />工作时段 09–18 时 <b>{workShare.toFixed(1)}%</b></span>
        <span><i style={{ background: LUMEN.orange }} />非工作时段 <b>{(100 - workShare).toFixed(1)}%</b></span>
      </div>
      <svg viewBox={`0 0 ${w} ${h}`} className="viz" role="img" aria-label={ariaLabel}>
        {[0, 0.5, 1].map(f => (
          <g key={f}>
            <line x1={p.l} x2={w - p.r} y1={y(max * f)} y2={y(max * f)} className="grid" />
            <text x={p.l - 6} y={y(max * f) + 3} textAnchor="end" className="lumen-tick">{axisTokens(max * f)}</text>
          </g>
        ))}
        {hours.map(row => {
          const isWork = row.hour >= 9 && row.hour <= 18;
          const bx = p.l + row.hour * cw + 2;
          const bw = Math.max(cw - 4, 4);
          const by = y(row.total);
          const bh = Math.max(y(0) - by, row.total > 0 ? 2 : 0);
          return (
            <g key={row.hour} className="bar" data-tip={`${row.hour}:00–${row.hour}:59（${isWork ? '工作时段' : '非工作时段'}）\n近 7 天合计 ${axisTokens(row.total)} · 会话 ${row.sessions}`}>
              <rect x={bx} y={by} width={bw} height={bh} rx={3} fill={isWork ? LUMEN.blue : LUMEN.orange} fillOpacity={row.hour === peakHour ? 1 : 0.82} />
              {row.hour === peakHour && <circle cx={bx + bw / 2} cy={Math.max(8, by - 5)} r={3} fill={LUMEN.ink} />}
            </g>
          );
        })}
        {Array.from({ length: 12 }, (_, i) => i * 2).map(hour => (
          <text key={hour} x={p.l + hour * cw + cw / 2} y={h - 8} textAnchor="middle" className="lumen-tick">{hour}</text>
        ))}
      </svg>
    </div>
  );
}

/** 星期活跃节奏柱状图（周一至周日日均消耗，与 24 小时直方图等高）。 */
export function WeekdayBars({ days, ariaLabel }: {
  days: readonly { label: string; avgTokens: number; avgSessions: number; count: number; isWeekend: boolean }[];
  ariaLabel: string;
}) {
  const max = Math.max(...days.map(d => d.avgTokens), 0);
  if (!(max > 0)) return <Empty>暂无每日数据</Empty>;
  const avgAll = days.reduce((s, d) => s + d.avgTokens, 0) / Math.max(days.filter(d => d.count > 0).length, 1);
  const w = 460, h = 178, p = { l: 46, r: 16, t: 20, b: 26 };
  const cw = (w - p.l - p.r) / days.length;
  const bw = Math.min(34, cw * 0.56);
  const y = (v: number) => p.t + (h - p.t - p.b) * (1 - v / (max * 1.15));
  return (
    <div>
      <div className="lumen-inline-legend">
        <span><i style={{ background: LUMEN.blue }} />工作日日均</span>
        <span><i style={{ background: LUMEN.orange }} />周末日均</span>
      </div>
      <svg viewBox={`0 0 ${w} ${h}`} className="viz" role="img" aria-label={ariaLabel}>
        {[0, 0.5, 1].map(f => (
          <g key={f}>
            <line x1={p.l} x2={w - p.r} y1={y(max * f)} y2={y(max * f)} className="grid" />
            <text x={p.l - 6} y={y(max * f) + 3} textAnchor="end" className="lumen-tick">{axisTokens(max * f)}</text>
          </g>
        ))}
        <line x1={p.l} x2={w - p.r} y1={y(avgAll)} y2={y(avgAll)} className="ref" />
        {days.map((day, i) => {
          const bx = p.l + i * cw + (cw - bw) / 2;
          const by = y(day.avgTokens);
          const bh = Math.max(y(0) - by, day.avgTokens > 0 ? 2 : 0);
          return (
            <g key={day.label} className="bar" data-tip={`${day.label}（共 ${day.count} 天）\n日均 Token ${axisTokens(day.avgTokens)} · 日均会话 ${day.avgSessions.toFixed(1)}`}>
              <rect x={bx} y={by} width={bw} height={bh} rx={4} fill={day.isWeekend ? LUMEN.orange : LUMEN.blue} fillOpacity={0.88} />
              {day.avgTokens > 0 && <text x={bx + bw / 2} y={Math.max(12, by - 5)} textAnchor="middle" className="lumen-bar-val">{axisTokens(day.avgTokens)}</text>}
              <text x={bx + bw / 2} y={h - 8} textAnchor="middle">{day.label}</text>
            </g>
          );
        })}
      </svg>
    </div>
  );
}

/** 成员 × 核心维度矩阵热力图（参考报告 03 GEO Matrix Heatmap）。 */
export function MatrixHeatmap({ rows, columns, ariaLabel }: {
  rows: readonly { id: string; name: string; cells: readonly { score: number | null; display: string; tip: string }[] }[];
  columns: readonly string[];
  ariaLabel: string;
}) {
  if (!rows.length || !columns.length) return <Empty>暂无成员对比数据</Empty>;
  const w = 480, rowH = 34, p = { l: 92, r: 10, t: 30, b: 10 };
  const cw = (w - p.l - p.r) / columns.length;
  const h = p.t + rows.length * rowH + p.b;
  return (
    <div>
      <div className="lumen-matrix-bar">
        <span>0</span>
        <div style={{ background: `linear-gradient(90deg, ${SEQ_STOPS.join(',')})` }} />
        <span>100</span>
      </div>
      <svg viewBox={`0 0 ${w} ${h}`} className="viz" role="img" aria-label={ariaLabel}>
        {columns.map((col, c) => (
          <text key={col} x={p.l + c * cw + cw / 2} y={18} textAnchor="middle" className="lumen-axis-strong">{col}</text>
        ))}
        {rows.map((row, r) => (
          <g key={row.id}>
            <text x={p.l - 10} y={p.t + r * rowH + rowH / 2 + 4} textAnchor="end" className="lumen-axis-strong">
              {row.name.length > 7 ? `${row.name.slice(0, 6)}…` : row.name}
            </text>
            {row.cells.map((cell, c) => {
              const fill = cell.score === null ? '#f3f5f8' : seqColor(cell.score);
              const lightText = cell.score !== null && cell.score >= 58;
              return (
                <g key={c} className="cell" data-tip={cell.tip}>
                  <rect x={p.l + c * cw + 2} y={p.t + r * rowH + 2} width={cw - 4} height={rowH - 4} rx={5} fill={fill} />
                  <text x={p.l + c * cw + cw / 2} y={p.t + r * rowH + rowH / 2 + 4} textAnchor="middle" className="lumen-cell-val" style={{ fill: lightText ? '#fff' : LUMEN.ink }}>
                    {cell.display}
                  </text>
                </g>
              );
            })}
          </g>
        ))}
      </svg>
    </div>
  );
}

/** 分组对比双柱图（紧凑高度，与成员矩阵等高）。 */
export function GroupedCompareBars({ rows, aName, bName, fmt, ariaLabel }: {
  rows: readonly { id?: string; name: string; a: number; b: number; tip: string }[];
  aName: string;
  bName: string;
  fmt: (v: number) => string;
  ariaLabel: string;
}) {
  const max = Math.max(...rows.flatMap(r => [r.a, r.b]), 0);
  if (!(max > 0) || !rows.length) return <Empty>暂无对比数据</Empty>;
  const w = 460, h = 180, p = { l: 46, r: 12, t: 16, b: 28 };
  const cw = (w - p.l - p.r) / rows.length;
  const bw = Math.min(18, cw * 0.34);
  const y = (v: number) => p.t + (h - p.t - p.b) * (1 - v / (max * 1.15));
  return (
    <div>
      <div className="lumen-inline-legend">
        <span><i style={{ background: LUMEN.blue }} />{aName}</span>
        <span><i style={{ background: LUMEN.orange }} />{bName}</span>
      </div>
      <svg viewBox={`0 0 ${w} ${h}`} className="viz" role="img" aria-label={ariaLabel}>
        {[0, 0.5, 1].map(f => (
          <g key={f}>
            <line x1={p.l} x2={w - p.r} y1={y(max * f)} y2={y(max * f)} className="grid" />
            <text x={p.l - 6} y={y(max * f) + 3} textAnchor="end" className="lumen-tick">{fmt(max * f)}</text>
          </g>
        ))}
        {rows.map((row, i) => {
          const cx = p.l + i * cw + cw / 2;
          const ay = y(row.a), by = y(row.b);
          return (
            <g key={row.id ?? `${row.name}-${i}`} className="bar" data-tip={row.tip}>
              <rect x={cx - bw - 1.5} y={ay} width={bw} height={Math.max(y(0) - ay, row.a > 0 ? 2 : 0)} rx={3} fill={LUMEN.blue} />
              <rect x={cx + 1.5} y={by} width={bw} height={Math.max(y(0) - by, row.b > 0 ? 2 : 0)} rx={3} fill={LUMEN.orange} />
              <text x={cx} y={h - 9} textAnchor="middle">{row.name.length > 5 ? `${row.name.slice(0, 4)}…` : row.name}</text>
            </g>
          );
        })}
      </svg>
    </div>
  );
}

/** 迷你趋势折线（参考报告 04 Page Inspector Sparkline，嵌入成员明细表）。 */
export function Sparkline({ values, color = LUMEN.blue, ariaLabel }: {
  values: readonly number[];
  color?: string;
  ariaLabel?: string;
}) {
  const w = 92, h = 24, pad = 3;
  const max = Math.max(...values, 0);
  if (!values.length || !(max > 0)) return <span className="muted">—</span>;
  const step = values.length > 1 ? (w - pad * 2) / (values.length - 1) : 0;
  const pts = values.map((v, i) => [pad + i * step, h - pad - (v / max) * (h - pad * 2)] as const);
  const line = pts.map(([px, py], i) => `${i === 0 ? 'M' : 'L'}${px.toFixed(1)} ${py.toFixed(1)}`).join('');
  const [lx, ly] = pts.at(-1)!;
  const area = `${line}L${lx.toFixed(1)} ${h - pad}L${pts[0]![0].toFixed(1)} ${h - pad}Z`;
  return (
    <svg viewBox={`0 0 ${w} ${h}`} width={w} height={h} className="lumen-spark" role="img" aria-label={ariaLabel ?? '每日趋势'}>
      <path d={area} fill={color} fillOpacity={0.12} />
      <path d={line} fill="none" stroke={color} strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round" />
      <circle cx={lx} cy={ly} r={2.3} fill={color} />
    </svg>
  );
}
