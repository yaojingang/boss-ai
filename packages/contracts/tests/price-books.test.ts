import { expect, it } from 'vitest';
import { priceBookCreateSchema } from '../src/price-books.js';
const valid = { baseVersion: 0, effectiveFrom: '2026-11-13', items: [{ modelPattern: '*', input: 1000, output: 2000, cacheRead: 100, cacheWrite: 500 }] };
it('accepts complete rate books, literal model prefixes, and explicit free prices', () => {
  expect(priceBookCreateSchema.parse(valid)).toEqual(valid);
  expect(priceBookCreateSchema.safeParse({ ...valid, items: [{ modelPattern: '部署名/%_*', input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }] }).success).toBe(true);
});
it('rejects impossible dates, ambiguous patterns, duplicate entries, unsafe prices and forged fields', () => {
  for (const patch of [{ effectiveFrom: '2026-02-29' }, { effectiveFrom: '0000-01-01' }, { baseVersion: -1 }, { orgId: 'forged' }, { items: [] }, { items: [valid.items[0], valid.items[0]] }, ...['a*b','**','bad\u0000model','bad\u007fmodel','bad\u0085model',''].map(modelPattern=>({items:[{...valid.items[0],modelPattern}]})), ...[-1,1.2,2_147_483_648].map(input=>({items:[{...valid.items[0],input}]}))])
    expect(priceBookCreateSchema.safeParse({ ...valid, ...patch }).success).toBe(false);
  expect(priceBookCreateSchema.safeParse({ ...valid, items:Array.from({length:201},(_,index)=>({...valid.items[0],modelPattern:'model-'+index})) }).success).toBe(false);
});
