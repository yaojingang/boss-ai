import { expect, it } from 'vitest';
import { costMinor, splitCost, safeCostNumber, costCaption } from '../src/pricing.js';

it('calculates integer cents exactly from bigint tokens before one rounding step', () => {
  expect(costMinor({ input: 9_007_199_254_740_991n, output: 0n, cacheRead: 0n, cacheWrite: 0n }, { input: 1, output: 0, cacheRead: 0, cacheWrite: 0 })).toBe(9_007_199_255);
  expect(costMinor({ input: 500n, output: 500n, cacheRead: 0n, cacheWrite: 0n }, { input: 1000, output: 1000, cacheRead: 0, cacheWrite: 0 })).toBe(1);
});
it('rejects unsafe or fractional token and cost amounts', () => {
  expect(() => costMinor({ input: Number.MAX_SAFE_INTEGER + 1, output: 0, cacheRead: 0, cacheWrite: 0 })).toThrow();
  expect(() => costMinor({ input: -1, output: 0, cacheRead: 0, cacheWrite: 0 })).toThrow();
  expect(() => costMinor({ input: 1.1, output: 0, cacheRead: 0, cacheWrite: 0 })).toThrow();
  expect(() => costMinor({ input: 9_223_372_036_854_775_807n, output: 0n, cacheRead: 0n, cacheWrite: 0n }, { input: 2_147_483_647, output: 0, cacheRead: 0, cacheWrite: 0 })).toThrow();
});

it('allocates integer cost parts with stable ties and keeps their sum equal to the stored amount',()=>{
 expect(splitCost({input:500,output:500,cacheRead:0,cacheWrite:0},{input:1000,output:1000,cacheRead:0,cacheWrite:0})).toEqual({input:1,output:0,cacheRead:0,cacheWrite:0});
 expect(splitCost({input:0,output:0,cacheRead:0,cacheWrite:0})).toEqual({input:0,output:0,cacheRead:0,cacheWrite:0});
 expect(splitCost({input:1_000_000,output:1_000_000,cacheRead:1_000_000,cacheWrite:1_000_000},undefined,9450)).toEqual({input:1500,output:6000,cacheRead:150,cacheWrite:1800});
 expect(safeCostNumber('42')).toBe(42);expect(safeCostNumber(0)).toBe(0);
 expect(()=>safeCostNumber('-1')).toThrow();expect(()=>safeCostNumber('9007199254740992')).toThrow();expect(()=>safeCostNumber(0.5)).toThrow();
 expect(()=>costMinor({input:1,output:0,cacheRead:0,cacheWrite:0},{input:-1,output:0,cacheRead:0,cacheWrite:0})).toThrow();
});
it('labels configured, sample and mixed cost bases explicitly',()=>{
 expect(costCaption({sample:false})).toBe('按价目表计算');expect(costCaption({sample:true})).toBe('按示例价目估算');expect(costCaption({sample:true,mixed:true})).toBe('含示例价目估算');
});
