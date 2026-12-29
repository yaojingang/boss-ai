import { z } from 'zod';

export const TASK_TYPES = ['客户交付', '商机', '产品能力', '开源资产', '降本', '研发效率', '例行维护', '个人与行政'] as const;
export type TaskType = (typeof TASK_TYPES)[number];
export const EXCLUDED_WORK_SCORE_TYPES = ['个人与行政'] as const;
export type Grade = 'A' | 'B' | 'C' | 'D';
export type TaskStatus = 'done' | 'doing';
export const businessDateSchema = z.iso.date().refine(value=>!value.startsWith('0000'),{message:'INVALID_DATE'});
export const businessMonthSchema = z.string().regex(/^(?!0000)\d{4}-(0[1-9]|1[0-2])$/, { message: 'INVALID_MONTH' });

/** 底层 0–100 整数（等价于 10 分制十分位）换算为 10 分制数值，保留 1 位小数精度且避免浮点漂移。 */
export function toPoints10(score100: number): number {
  return Math.round(score100) / 10;
}

/** 精确十进制求和：对整数十分位总和一次性除以 10。 */
export function sumPoints10(score100Sum: number): number {
  return Math.round(score100Sum) / 10;
}

/** 10 分制统一格式化：整分默认紧凑展示（如 8），带小数保留 1 位（如 7.5）；fixed=true 恒定 1 位小数。 */
export function formatPoints10(score100: number, options?: { readonly fixed?: boolean }): string {
  const value = Math.round(score100) / 10;
  if (options?.fixed) return value.toFixed(1);
  return Number.isInteger(value) ? String(value) : value.toFixed(1);
}

/** 10 分制输入（0–10，步长 0.1）转换为底层 0–100 整数存储值。 */
export function fromPoints10Input(points10: number): number {
  return Math.round(points10 * 10);
}

/** 业务工作总分计入口径：已完成、非私人且非「个人与行政」的任务计入工作完成数与价值总分。 */
export function isWorkScoredTask(task: { readonly status: TaskStatus; readonly private?: boolean; readonly type?: string | null }): boolean {
  if (task.private) return false;
  if (task.status !== 'done') return false;
  if (task.type && (EXCLUDED_WORK_SCORE_TYPES as readonly string[]).includes(task.type)) return false;
  return true;
}
export interface ModelQuota { readonly enabled: boolean; readonly used: number; readonly limit: number; readonly remaining: number }
export interface GradeBands { readonly A: number; readonly B: number; readonly C: number }
export const DEFAULT_GRADE_BANDS: GradeBands = { A: 80, B: 60, C: 40 };

export interface Dimensions {
  readonly business: number;
  readonly completion: number;
  readonly reuse: number;
  readonly strategy: number;
  readonly efficiency: number;
}

/** 价值模型 v1（已确认）：商业关联 30、产出完成度 25、复用与资产 20、战略契合 15、Token 效率 10。 */
export const VALUE_MODEL_V1 = {
  version: 'v1',
  weights: { business: 30, completion: 25, reuse: 20, strategy: 15, efficiency: 10 } satisfies Dimensions,
} as const;

export function gradeOf(score: number, bands: GradeBands = DEFAULT_GRADE_BANDS): Grade {
  if (score >= bands.A) return 'A';
  if (score >= bands.B) return 'B';
  if (score >= bands.C) return 'C';
  return 'D';
}

export function totalScore(dimensions: Dimensions, weights: Dimensions = VALUE_MODEL_V1.weights): number {
  const sum = (Object.keys(weights) as (keyof Dimensions)[]).reduce((acc, key) => acc + dimensions[key] * weights[key], 0);
  const weight = Object.values(weights).reduce((a, b) => a + b, 0);
  return Math.round(sum / weight);
}

/**
 * Token 效率：与近 30 天同类任务单任务成本中位数比较。不高于中位数一半为 100，达到 8 倍为 20，中间按对数线性；
 * 样本少于 5 个或中位数为 0 时取中性 60。
 */
export function efficiencyScore(cost: number, median: number, samples: number): number {
  if (samples < 5 || median <= 0) return 60;
  const ratio = Math.max(cost, 0) / median;
  if (ratio <= 0.5) return 100;
  if (ratio >= 8) return 20;
  return Math.round(100 - ((Math.log2(ratio) + 1) / 4) * 80);
}

const clip = (max: number) => z.string().transform(value => [...value.trim()].slice(0, max).join(''));
const score = z.number().int().min(0).max(100);

/** LLM 的结构化输出：任务识别与四个维度评分在同一次调用中完成。 */
export const digestOutputSchema = z.object({
  summary: clip(150),
  next: z.array(clip(40)).transform(items => items.filter(Boolean).slice(0, 5)),
  tasks: z.array(z.object({
    index: z.number().int().min(0),
    title: clip(30),
    status: z.enum(['done', 'doing']),
    type: z.enum(TASK_TYPES),
    business: score,
    completion: score,
    reuse: score,
    strategy: score,
    reason: clip(80),
  })),
});
export type DigestOutput = z.infer<typeof digestOutputSchema>;

const todoItem = z.object({ text: z.string().trim().min(1).max(60), tag: z.string().trim().max(30) }).strict();
export const todoSchema = z.object({
  done: z.array(todoItem).max(5),
  doing: z.array(todoItem).max(5),
  next: z.array(todoItem).max(5),
}).strict();
export type Todo = z.infer<typeof todoSchema>;

export const taskEditSchema = z.object({
  title: z.string().trim().min(1).max(60).optional(),
  type: z.enum(TASK_TYPES).optional(),
  status: z.enum(['done', 'doing']).optional(),
  private: z.boolean().optional(),
}).strict().refine(value => Object.keys(value).length > 0, { message: 'EMPTY_UPDATE' });

export const reviewSchema = z.object({
  score,
  reason: z.string().trim().min(1).max(200),
}).strict();

export const reviewPoints10Schema = z.object({
  points: z.number().min(0).max(10).refine(value => Math.abs(Math.round(value * 10) - value * 10) < 1e-6, { message: '最多保留 1 位小数' }),
  reason: z.string().trim().min(1).max(200),
}).strict();
