import { describe, expect, it } from 'vitest';
import { reassessmentSchema, reviewHistoryQuerySchema } from '../src/reassessment.js';

describe('reassessment and review history contracts', () => {
  it('accepts a real date range up to 31 business days', () => {
    expect(reassessmentSchema.parse({ from: '2026-10-14', to: '2026-11-13', baseVersion: 'v2' })).toMatchObject({ from: '2026-10-14', to: '2026-11-13' });
    for (const patch of [{ from: '2026-10-13' }, { from: '2026-11-14' }, { to: '2026-02-30' }, { from: '0000-01-01', to: '0000-01-02' }, { baseVersion: 'v0' }, { orgId: 'other' }]) {
      expect(reassessmentSchema.safeParse({ from: '2026-11-01', to: '2026-11-13', baseVersion: 'v1', ...patch }).success).toBe(false);
    }
  });
  it('bounds history pagination before any query', () => {
    expect(reviewHistoryQuerySchema.parse({})).toEqual({ limit: 50 });
    expect(reviewHistoryQuerySchema.parse({ before: '3', limit: '2' })).toEqual({ before: 3, limit: 2 });
    for (const body of [{ before: 0 }, { limit: 201 }, { limit: 0 }, { before: 'bad' }, { other: 1 }]) expect(reviewHistoryQuerySchema.safeParse(body).success).toBe(false);
  });
});
