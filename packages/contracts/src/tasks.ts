import { z } from 'zod';

export const TASK_TYPES = ['客户交付', '商机', '产品能力', '开源资产', '降本', '研发效率', '例行维护', '个人与行政'] as const;
export type TaskType = (typeof TASK_TYPES)[number];
export type Grade = 'A' | 'B' | 'C' | 'D';
export type TaskStatus = 'done' | 'doing';
export const businessDateSchema = z.iso.date().refine(value=>!value.startsWith('0000'),{message:'INVALID_DATE'});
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
