import { formatPoints10 } from '../../../packages/contracts/src/tasks.js';

/** 与原型一致的数字格式：亿 / 万，人民币，百分比，北京时间。 */
export function tokens(value: number): string {
  if (value >= 1e8) return `${(value / 1e8).toFixed(2)} 亿`;
  if (value >= 1e7) return `${Math.round(value / 1e4)} 万`;
  if (value >= 1e4) return `${(value / 1e4).toFixed(1)} 万`;
  return String(Math.round(value));
}

/** 坐标轴用的紧凑格式：最多一位小数，去掉空格。 */
export function axisTokens(value: number): string {
  if (value >= 1e8) return `${Number((value / 1e8).toFixed(1))}亿`;
  if (value >= 1e4) return `${Math.round(value / 1e4)}万`;
  return String(Math.round(value));
}

/** 金额以分传入。 */
export function yuan(fen: number): string {
  const value = fen / 100;
  return `¥${value >= 1e4 ? `${(value / 1e4).toFixed(2)} 万` : Math.round(value).toLocaleString('zh-CN')}`;
}

/** 每百万 Token 价格（分）显示为元。 */
export const perMillion = (fen: number | null) => fen===null?'按模型与日期计价': `¥${(fen / 100).toLocaleString('zh-CN', { maximumFractionDigits: 2 })} / 百万`;

export const percent = (part: number, whole: number) => (whole ? `${((part / whole) * 100).toFixed(1)}%` : '—');

export function shanghaiTime(iso: string | null): string {
  if (!iso) return '—';
  return new Date(Date.parse(iso) + 8 * 3600_000).toISOString().slice(5, 16).replace('T', ' ');
}

export const shortDate = (date: string) => date.slice(5).replace('-', '/');

/** 底层 0–100 精确十分位整数按 10 分制格式化（如 82 -> "8.2"，80 -> "8"）。 */
export function points10(score100: number | null | undefined, options?: { readonly fixed?: boolean }): string {
  if (score100 === null || score100 === undefined || !Number.isFinite(score100)) return '—';
  return formatPoints10(score100, options);
}

/** 十分位整数总和按 10 分制格式化，支持千分位展示（如 12345 -> "1,234.5"）。 */
export function pointsSum10(score100Sum: number): string {
  if (!Number.isFinite(score100Sum)) return '—';
  const value = Math.round(score100Sum) / 10;
  return Number.isInteger(value)
    ? value.toLocaleString('zh-CN')
    : value.toLocaleString('zh-CN', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
}
