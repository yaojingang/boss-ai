import { describe, expect, it } from 'vitest';
import { DEFAULT_VALUE_MODEL, valueModelCreateSchema } from '../src/value-models.js';

const input = () => ({ ...DEFAULT_VALUE_MODEL, baseVersion: 'v1', version: undefined });

describe('value model configuration', () => {
  const valid = () => ({ baseVersion: 'v1', weights: DEFAULT_VALUE_MODEL.weights, gradeBands: DEFAULT_VALUE_MODEL.gradeBands, focusProjects: [] });
  it('preserves the current defaults and accepts a normalized project list', () => {
    expect(DEFAULT_VALUE_MODEL).toEqual({ version: 'v1', weights: { business: 30, completion: 25, reuse: 20, strategy: 15, efficiency: 10 }, gradeBands: { A: 80, B: 60, C: 40 }, focusProjects: [] });
    expect(valueModelCreateSchema.parse({ ...valid(), focusProjects: [' Acme ', 'Beta'] }).focusProjects).toEqual(['Acme', 'Beta']);
  });

  it('requires five integer weights totaling 100 and descending integer grade bands', () => {
    for (const weights of [{ ...valid().weights, business: 31 }, { ...valid().weights, business: 29.5, completion: 25.5 }, { ...valid().weights, business: -1, completion: 56 }, { business: 100 }, { ...valid().weights, extra: 0 }]) {
      expect(valueModelCreateSchema.safeParse({ ...valid(), weights }).success).toBe(false);
    }
    for (const gradeBands of [{ A: 60, B: 60, C: 40 }, { A: 100, B: 101, C: 50 }, { A: 80, B: 60, C: 0 }, { A: 80.5, B: 60, C: 40 }, { A: 80, B: 60 }]) {
      expect(valueModelCreateSchema.safeParse({ ...valid(), gradeBands }).success).toBe(false);
    }
  });

  it('rejects missing versions, extra fields and unsafe or excessive project names', () => {
    for (const extra of [{ baseVersion: '' }, { baseVersion: 'v0' }, { baseVersion: 'v01' }, { status: 'active' }, { orgId: 'foreign' }]) {
      expect(valueModelCreateSchema.safeParse({ ...valid(), ...extra }).success).toBe(false);
    }
    for (const focusProjects of [[''], ['Acme', ' Acme '], ['a\nb'], ['x'.repeat(81)], Array.from({ length: 31 }, (_, i) => String(i))]) {
      expect(valueModelCreateSchema.safeParse({ ...valid(), focusProjects }).success).toBe(false);
    }
    expect(valueModelCreateSchema.safeParse(input()).success).toBe(false);
  });
});
