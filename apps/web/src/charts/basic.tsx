import { useEffect, useRef, type ReactNode } from 'react';

/** 分类色：猎看品牌蓝作第 1 槽，其余沿用原型已校验的顺序（CVD ΔE ≥ 9.1）。 */
export const CAT = ['#0f62fe', '#eb6834', '#1baf7a', '#eda100', '#e87ba4', '#008300', '#6250d6', '#e34948'] as const;
export const NEUTRAL = '#9aa3b2';
/** 有序蓝色梯度，用于热力图。 */
export const RAMP = ['#cde2fb', '#b7d3f6', '#9ec5f4', '#86b6ef', '#6da7ec', '#5598e7', '#3987e5', '#2a78d6', '#256abf', '#1c5cab', '#184f95', '#104281', '#0d366b'];

export const Empty = ({ children }: { children: ReactNode }) => <div className="viz-empty">{children}</div>;

export function Legend({ items }: { items: readonly (readonly [string, string])[] }) {
  return <div className="legend">{items.map(([name, color]) => <span key={name}><i style={{ background: color }} />{name}</span>)}</div>;
}

export interface Part {
  readonly name: string;
  readonly v: number;
  readonly color: string;
}

export function Donut({ parts, center, sub, fmt }: { parts: readonly Part[]; center: string; sub: string; fmt: (v: number) => string }) {
  const items = parts.filter(part => part.v > 0);
  const total = items.reduce((sum, part) => sum + part.v, 0);
  if (!total) return <Empty>暂无数据</Empty>;
  const R = 74, r = 50, C = 90;
  const point = (angle: number, radius: number) => [C + radius * Math.sin(angle), C - radius * Math.cos(angle)] as const;
  let a0 = 0;
  const arcs = items.map(item => {
    const a1 = a0 + (item.v / total) * Math.PI * 2;
    const tip = `${item.name}\n${fmt(item.v)} · ${((item.v / total) * 100).toFixed(1)}%`;
    let node: ReactNode;
    if (items.length === 1) {
      node = <circle key={item.name} cx={C} cy={C} r={(R + r) / 2} fill="none" stroke={item.color} strokeWidth={R - r} data-tip={tip} />;
    } else {
      const big = a1 - a0 > Math.PI ? 1 : 0;
      const [x0, y0] = point(a0, R), [x1, y1] = point(a1, R), [x2, y2] = point(a1, r), [x3, y3] = point(a0, r);
      node = <path key={item.name} d={`M${x0} ${y0}A${R} ${R} 0 ${big} 1 ${x1} ${y1}L${x2} ${y2}A${r} ${r} 0 ${big} 0 ${x3} ${y3}Z`} fill={item.color} stroke="#fff" strokeWidth={2} className="arc" data-tip={tip} />;
    }
    a0 = a1;
    return node;
  });
  return (
    <div className="donut-wrap">
      <svg viewBox="0 0 180 180" width={180} height={180} className="viz" role="img" aria-label={sub}>
        {arcs}
        <text x={C} y={C - 2} textAnchor="middle" className="donut-center">{center}</text>
        <text x={C} y={C + 16} textAnchor="middle">{sub}</text>
      </svg>
      <div className="donut-legend">
        {items.map(item => (
          <div key={item.name}><i style={{ background: item.color }} /><span>{item.name}</span><b>{((item.v / total) * 100).toFixed(1)}%</b><small>{fmt(item.v)}</small></div>
        ))}
      </div>
    </div>
  );
}

/** 横向条形：一组单一度量，可按身份着色。 */
export function HBars({ rows, fmt }: { rows: readonly { name: string; v: number; color?: string }[]; fmt: (v: number) => string }) {
  const max = Math.max(...rows.map(row => row.v), 1);
  return (
    <div className="hbars">
      {rows.map(row => (
        <div className="hbar" key={row.name} data-tip={`${row.name}\n${fmt(row.v)}`}>
          <span className="hbar-name">{row.name}</span>
          <div className="hbar-track"><i style={{ width: `${Math.max((row.v / max) * 100, 0.6)}%`, background: row.color ?? '#0f62fe' }} /></div>
          <b>{fmt(row.v)}</b>
        </div>
      ))}
    </div>
  );
}

/** 100% 堆叠条：每行一个成员，较宽分段内嵌百分比标签（参考报告 stacked100）。 */
export function Stack100({ rows, keys }: { rows: readonly { name: string; parts: Record<string, number> }[]; keys: readonly { key: string; label: string; color: string }[] }) {
  return (
    <div className="hbars">
      {rows.map(row => {
        const used = keys.filter(item => (row.parts[item.key] ?? 0) > 0);
        const total = used.reduce((sum, item) => sum + (row.parts[item.key] ?? 0), 0) || 1;
        return (
          <div className="hbar" key={row.name}>
            <span className="hbar-name">{row.name}</span>
            <div className="stack100">
              {used.map(item => {
                const ratio = (row.parts[item.key] ?? 0) / total;
                const pct = Math.round(ratio * 100);
                return (
                  <i key={item.key} style={{ flex: ratio, background: item.color }} data-tip={`${row.name}\n${item.label} ${(ratio * 100).toFixed(1)}%`}>
                    {pct >= 18 && <em>{pct}%</em>}
                  </i>
                );
              })}
            </div>
            <b>{used.length ? `${used.length} 种` : '—'}</b>
          </div>
        );
      })}
    </div>
  );
}

/** 时段热力：行 = 日期，列 = 0–23 时；按平方根映射到蓝色梯度，便于看清低用量时段。 */
export function Heatmap({ rows, value, rowLabel, tip }: {
  rows: readonly string[];
  value: (row: string, hour: number) => number;
  rowLabel: (row: string) => string;
  tip: (row: string, hour: number, v: number) => string;
}) {
  const w = 1100, cell = 30, p = { l: 86, t: 8, b: 26 }, cw = (w - p.l - 8) / 24;
  const max = Math.max(...rows.flatMap(row => Array.from({ length: 24 }, (_, hour) => value(row, hour))), 1);
  const h = p.t + rows.length * cell + p.b;
  return (
    <>
      <svg viewBox={`0 0 ${w} ${h}`} className="viz" role="img" aria-label="时段热力">
        {rows.map((row, r) => (
          <g key={row}>
            <text x={p.l - 12} y={p.t + r * cell + cell / 2 + 4} textAnchor="end">{rowLabel(row)}</text>
            {Array.from({ length: 24 }, (_, hour) => {
              const v = value(row, hour);
              const fill = v ? RAMP[Math.min(RAMP.length - 1, Math.floor(Math.sqrt(v / max) * RAMP.length))] : '#f3f5f8';
              return <rect key={hour} x={p.l + hour * cw + 1} y={p.t + r * cell + 1} width={cw - 2} height={cell - 2} rx={4} fill={fill} className="cell" data-tip={tip(row, hour, v)} />;
            })}
          </g>
        ))}
        {Array.from({ length: 12 }, (_, i) => i * 2).map(hour => (
          <text key={hour} x={p.l + hour * cw + cw / 2} y={p.t + rows.length * cell + 18} textAnchor="middle">{hour}</text>
        ))}
      </svg>
      <div className="ramp-legend"><span>少</span><div style={{ background: `linear-gradient(90deg,${RAMP.join(',')})` }} /><span>多</span><span className="muted">按平方根映射，便于看清低用量时段</span></div>
    </>
  );
}

/** 悬停提示：读取最近的 data-tip 属性，跟随鼠标；与原型同一交互。 */
export function VizTip() {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const element = ref.current!;
    const move = (event: MouseEvent) => {
      const target = (event.target as Element | null)?.closest?.('[data-tip]');
      const text = target?.getAttribute('data-tip');
      if (!text) {
        element.hidden = true;
        return;
      }
      element.textContent = text;
      element.hidden = false;
      const rect = element.getBoundingClientRect();
      const x = event.clientX + 14 + rect.width > innerWidth ? event.clientX - rect.width - 14 : event.clientX + 14;
      const y = event.clientY + 14 + rect.height > innerHeight ? event.clientY - rect.height - 14 : event.clientY + 14;
      element.style.transform = `translate(${x}px, ${y}px)`;
    };
    document.addEventListener('mousemove', move);
    return () => document.removeEventListener('mousemove', move);
  }, []);
  return <div ref={ref} className="viz-tip" role="tooltip" hidden />;
}
