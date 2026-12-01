import { axisTokens, tokens } from './format.js';

export interface Series<K extends string> {
  readonly key: K;
  readonly label: string;
  readonly color: string;
}

/** 堆叠柱状图：与原型 stackBars 相同的尺寸、网格与圆角；每段有 title 提示。 */
export function StackBars<K extends string>({ rows, series, labels, height = 220, label = '每日用量' }: {
  rows: readonly Record<K, number>[];
  series: readonly Series<K>[];
  labels: readonly string[];
  height?: number;
  label?: string;
}) {
  const width = 640;
  const pad = { l: 52, r: 8, t: 12, b: 28 };
  const max = Math.max(...rows.map(row => series.reduce((sum, item) => sum + row[item.key], 0)), 0) || 1;
  const nice = 10 ** Math.floor(Math.log10(max));
  const top = Math.ceil(max / nice) * nice;
  const plot = height - pad.t - pad.b;
  const band = (width - pad.l - pad.r) / Math.max(rows.length, 1);
  return (
    <div className="chart">
      <svg viewBox={`0 0 ${width} ${height}`} role="img" aria-label={label}>
        {[0, 1, 2, 3, 4].map(i => {
          const y = pad.t + (plot * i) / 4;
          return (
            <g key={i}>
              <line x1={pad.l} x2={width - pad.r} y1={y} y2={y} stroke="#eef1f6" />
              <text x={pad.l - 8} y={y + 4} textAnchor="end">{axisTokens(top * (1 - i / 4))}</text>
            </g>
          );
        })}
        {rows.map((row, index) => {
          const x = pad.l + index * band + band * 0.2;
          let y = height - pad.b;
          return (
            <g key={labels[index] ?? index}>
              {series.map(item => {
                const h = (plot * row[item.key]) / top;
                y -= h;
                return <rect key={item.key} x={x} y={y} width={band * 0.6} height={Math.max(h, 0)} rx={3} fill={item.color}><title>{`${labels[index] ?? ''} ${item.label} ${tokens(row[item.key])}`}</title></rect>;
              })}
              {(rows.length <= 14 || index % 3 === 0) && <text x={x + band * 0.3} y={height - 8} textAnchor="middle">{labels[index]}</text>}
            </g>
          );
        })}
      </svg>
    </div>
  );
}
