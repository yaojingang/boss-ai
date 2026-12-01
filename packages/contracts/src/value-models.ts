import { z } from 'zod';
import { DEFAULT_GRADE_BANDS, VALUE_MODEL_V1, type Dimensions, type GradeBands } from './tasks.js';
export { DEFAULT_GRADE_BANDS, type GradeBands } from './tasks.js';

export interface ValueModel {
  readonly version: string;
  readonly weights: Dimensions;
  readonly gradeBands: GradeBands;
  readonly focusProjects: readonly string[];
}
export interface ValueModelVersion extends ValueModel {
  readonly status: 'active' | 'inactive';
  readonly createdAt: string | null;
  readonly createdBy: string | null;
}
export interface ValueModelsView {
  readonly active: ValueModelVersion;
  readonly versions: readonly ValueModelVersion[];
  readonly canManage: boolean;
}

export const DEFAULT_VALUE_MODEL: ValueModel = { ...VALUE_MODEL_V1, gradeBands: DEFAULT_GRADE_BANDS, focusProjects: [] };
export const valueModelVersionSchema = z.string().regex(/^v[1-9]\d{0,8}$/);
const weight = z.number().int().min(0).max(100);
const weights = z.object({ business: weight, completion: weight, reuse: weight, strategy: weight, efficiency: weight }).strict()
  .refine(value => Object.values(value).reduce((a, b) => a + b, 0) === 100, { message: '权重合计须为 100' });
const band = z.number().int().min(1).max(100);
const gradeBands = z.object({ A: band, B: band, C: band }).strict()
  .refine(value => value.A > value.B && value.B > value.C, { message: '等级线须满足 A > B > C > 0' });
const project = z.string().trim().min(1).max(80).regex(/^[^\u0000-\u001f\u007f]+$/);
const focusProjects = z.array(project).max(30).refine(value => new Set(value).size === value.length, { message: '重点项目不可重复' });
export const valueModelCreateSchema = z.object({ baseVersion: valueModelVersionSchema, weights, gradeBands, focusProjects }).strict();
export const valueModelActivateSchema = z.object({ baseVersion: valueModelVersionSchema }).strict();
