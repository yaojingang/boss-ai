import { z } from 'zod';
import { valueModelVersionSchema } from './value-models.js';

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(value => {
  const parsed = new Date(value + 'T00:00:00Z');
  return Number(value.slice(0, 4)) > 0 && Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}, { message: '日期无效' });
export const reassessmentSchema = z.object({ from: date, to: date, baseVersion: valueModelVersionSchema }).strict()
  .refine(value => value.from <= value.to && Date.parse(value.to) - Date.parse(value.from) <= 30 * 86_400_000, { message: '请选择最多 31 天的日期范围' });
export const reviewHistoryQuerySchema = z.object({ before: z.coerce.number().int().min(1).max(2_147_483_647).optional(), limit: z.coerce.number().int().min(1).max(200).default(50) }).strict();
export interface ReassessmentTarget { readonly memberId: string; readonly date: string; readonly taskIds: readonly string[] }
export interface ReassessmentResult { readonly state: 'updated' | 'skipped' | 'limited' | 'failed'; readonly updated: number }
export interface ReassessmentRun {
  readonly id: string; readonly from: string; readonly to: string; readonly modelVersion: string;
  readonly status: 'queued' | 'running' | 'completed' | 'limited' | 'failed';
  readonly updatedTasks: number | null; readonly skipped: number | null; readonly failed: number | null;
  readonly error: string | null; readonly createdAt: string; readonly finishedAt: string | null;
}
export interface ReassessmentsView { readonly today: string; readonly modelAvailable: boolean; readonly runs: readonly ReassessmentRun[] }
export interface ReviewHistoryItem {
  readonly revision: number; readonly reviewer: { readonly id: string; readonly name: string } | null;
  readonly fromScore: number | null; readonly toScore: number; readonly reason: string | null; readonly createdAt: string | null;
  readonly modelVersion: string; readonly fromGrade: string | null; readonly toGrade: string; readonly legacy: boolean;
}
export interface ReviewHistoryView { readonly items: readonly ReviewHistoryItem[]; readonly nextBefore: number | null }
