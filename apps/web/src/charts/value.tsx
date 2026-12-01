import type { ReactNode } from 'react';
import { tokens } from '../format.js';
import { CAT } from './basic.js';

export const TASK_TYPES = ['客户交付', '商机', '产品能力', '开源资产', '降本', '研发效率', '例行维护', '个人与行政'] as const;
export const UNTYPED = '未分类';
export const typeColor = (type: string) => (TASK_TYPES as readonly string[]).includes(type) ? CAT[(TASK_TYPES as readonly string[]).indexOf(type)]! : '#9aa3b2';
/** 有序：同一蓝色由深到浅。 */
export const GRADE_COLOR = { A: '#184f95', B: '#256abf', C: '#5598e7', D: '#86b6ef' } as const;

export interface ValueTask {
  id: string; memberId: string; date: string; memberName: string; title: string; type: string; tokens: number; cost: number; score: number | null; grade: 'A' | 'B' | 'C' | 'D' | null;
  taskCount?: number;
}

/** 文字颜色随底色明暗切换，保证对比度。 */
function ink(hex: string) {
  const [r, g, b] = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255).map(v => (v <= 0.04 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b! > 0.3 ? '#16181d' : '#fff';
}

interface Box<T> { item: T; a: number; x: number; y: number; w: number; h: number }

/** squarified 矩形树图布局。 */
export function squarify<T extends { v: number }>(items: readonly T[], rect: { x: number; y: number; w: number; h: number }): Box<T>[] {
  const total = items.reduce((sum, item) => sum + item.v, 0);
  if (!total) return [];
  const scale = (rect.w * rect.h) / total;
  const nodes = items.map(item => ({ item, a: item.v * scale })).filter(node => node.a > 0).sort((a, b) => b.a - a.a);
  const out: Box<T>[] = [];
  let r = { ...rect };
  let row: typeof nodes = [];
  const worst = (list: typeof nodes, length: number) => {
    const s = list.reduce((sum, node) => sum + node.a, 0), max = Math.max(...list.map(node => node.a)), min = Math.min(...list.map(node => node.a));
    return Math.max((length * length * max) / (s * s), (s * s) / (length * length * min));
  };
  const place = (list: typeof nodes) => {
    const s = list.reduce((sum, node) => sum + node.a, 0);
    if (r.w >= r.h) {
      const width = s / r.h;
      let y = r.y;
      for (const node of list) {
        const h = node.a / width;
        out.push({ ...node, x: r.x, y, w: width, h });
        y += h;
      }
      r = { x: r.x + width, y: r.y, w: r.w - width, h: r.h };
    } else {
      const height = s / r.w;
      let x = r.x;
      for (const node of list) {
        const w = node.a / height;
        out.push({ ...node, x, y: r.y, w, h: height });
        x += w;
      }
      r = { x: r.x, y: r.y + height, w: r.w, h: r.h - height };
    }
  };
  while (nodes.length) {
    const length = Math.min(r.w, r.h);
    const node = nodes[0]!;
    if (!row.length || worst([...row, node], length) <= worst(row, length)) {
      row.push(node);
      nodes.shift();
    } else {
      place(row);
      row = [];
    }
  }
  if (row.length) place(row);
  return out;
}

/** 任务树状图：类型 → 任务，面积为 Token 或任务数。 */
export function Treemap({ tasks, byCount }: { tasks: readonly ValueTask[]; byCount: boolean }) {
  const w = 640, h = 340;
  const groups = [...TASK_TYPES, UNTYPED].map(type => ({ type, kids: tasks.filter(task => task.type === type) }))
    .filter(group => group.kids.length)
    .map(group => ({ ...group, color: typeColor(group.type), v: group.kids.reduce((sum,task)=>sum+(byCount ? task.taskCount ?? 1 : task.tokens),0) }));
  const nodes: ReactNode[] = [];
  for (const box of squarify(groups, { x: 0, y: 0, w, h })) {
    const group = box.item;
    const head = box.w > 90 && box.h > 64 ? 20 : 0;
    const fg = ink(group.color);
    nodes.push(<rect key={`${group.type}-bg`} x={box.x + 1} y={box.y + 1} width={Math.max(box.w - 2, 0)} height={Math.max(box.h - 2, 0)} rx={6} fill={group.color} />);
    if (head) nodes.push(<text key={`${group.type}-h`} x={box.x + 8} y={box.y + 16} className="tm-head" style={{ fill: fg }}>{group.type} · {byCount ? `${group.v} 项` : tokens(group.v)}</text>);
    const inner = { x: box.x + 2, y: box.y + 2 + head, w: Math.max(box.w - 4, 1), h: Math.max(box.h - 4 - head, 1) };
    for (const kid of squarify(group.kids.map(task => ({ ...task, v: byCount ? task.taskCount ?? 1 : Math.max(task.tokens, 1) })), inner)) {
      const task = kid.item;
      const label = kid.w > 64 && kid.h > 30;
      const chars = Math.max(2, Math.floor((kid.w - 10) / 11.5));
      nodes.push(
        <g key={task.id} className="tm-cell" data-tip={`${task.title}\n${task.memberName} · ${group.type}\nToken ${tokens(task.tokens)}${task.score !== null ? ` · 价值 ${task.score}（${task.grade}）` : ' · 待评估'}`}>
          <rect x={kid.x} y={kid.y} width={kid.w} height={kid.h} fill={group.color} stroke="#fff" strokeWidth={1.5} rx={3} />
          {label && <text x={kid.x + 6} y={kid.y + 16} style={{ fill: fg }} className="tm-label">{task.title.length > chars ? `${task.title.slice(0, chars - 1)}…` : task.title}</text>}
          {label && kid.h > 44 && <text x={kid.x + 6} y={kid.y + 31} style={{ fill: fg }} className="tm-sub">{task.taskCount ? `${task.taskCount} 项` : task.score !== null ? `${task.score} · ${task.grade}` : '待评估'}</text>}
        </g>,
      );
    }
  }
  return <svg viewBox={`0 0 ${w} ${h}`} className="viz" role="img" aria-label="任务树状图">{nodes}</svg>;
}

/** 价值 × 消耗散点：横轴 Token（对数），纵轴价值分；左上为高价值、低消耗。 */
export function ValueScatter({ tasks, medianTokens }: { tasks: readonly ValueTask[]; medianTokens?: number | null | undefined }) {
  const scored = tasks.filter(task => task.score !== null);
  const w = 560, h = 300, p = { l: 40, r: 16, t: 14, b: 32 };
  const lx = (v: number) => Math.log10(Math.max(v, 1e5));
  const x0 = 5, x1 = 10;
  const x = (v: number) => p.l + ((lx(v) - x0) / (x1 - x0)) * (w - p.l - p.r);
  const y = (s: number) => p.t + (h - p.t - p.b) * (1 - s / 100);
  const sorted = scored.map(task => task.tokens).sort((a, b) => a - b);
  const median = medianTokens ?? sorted[Math.floor(sorted.length / 2)] ?? 1e7;
  return (
    <svg viewBox={`0 0 ${w} ${h}`} className="viz" role="img" aria-label="价值与消耗">
      <rect x={p.l} y={y(100)} width={Math.max(x(median) - p.l, 0)} height={y(70) - y(100)} className="quad-good" />
      {[0, 20, 40, 60, 80, 100].map(s => (
        <g key={s}><line x1={p.l} x2={w - p.r} y1={y(s)} y2={y(s)} className="grid" /><text x={p.l - 8} y={y(s) + 4} textAnchor="end">{s}</text></g>
      ))}
      {([[1e5, '10万'], [1e6, '100万'], [1e7, '1000万'], [1e8, '1亿'], [1e9, '10亿']] as const).map(([v, label]) => <text key={label} x={x(v)} y={h - 10} textAnchor="middle">{label}</text>)}
      <line x1={x(median)} x2={x(median)} y1={p.t} y2={h - p.b} className="ref" />
      <line x1={p.l} x2={w - p.r} y1={y(70)} y2={y(70)} className="ref" />
      <text x={p.l + 8} y={y(100) + 16} className="quad-label">高价值 · 低消耗</text>
      <text x={w - p.r - 8} y={y(0) - 8} textAnchor="end" className="quad-label">低价值 · 高消耗</text>
      {scored.map(task => (
        <circle key={task.id} cx={x(task.tokens)} cy={y(task.score!)} r={5} fill="#0f62fe" fillOpacity={0.72} stroke="#fff" strokeWidth={2} className="pt"
          data-tip={`${task.title}\n${task.memberName} · ${task.type}\nToken ${tokens(task.tokens)} · 价值 ${task.score}（${task.grade}）`} />
      ))}
    </svg>
  );
}
