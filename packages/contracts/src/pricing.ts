/** 每百万 Token 的价格，单位：分。 */
export interface PriceList {
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
}

/** 示例价目：页面标注“按示例价目估算”；未覆盖的模型与业务日保留此标记。 */
export const SAMPLE_PRICE: PriceList = { input: 1500, output: 6000, cacheRead: 150, cacheWrite: 1800 };

export interface TokenCounts {
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
}

export const PRICE_KEYS = ['input', 'output', 'cacheRead', 'cacheWrite'] as const;
export type CostParts = Record<(typeof PRICE_KEYS)[number], number>;
export interface CostBasis { readonly sample: boolean; readonly mixed?: boolean }
export interface PricePresentation extends CostBasis {
  readonly input: number | null; readonly output: number | null; readonly cacheRead: number | null; readonly cacheWrite: number | null;
}
export const costCaption = (basis: CostBasis) => !basis.sample ? '按价目表计算' : basis.mixed ? '含示例价目估算' : '按示例价目估算';

/** 接口中的金额必须能用整数分准确表达。 */
export function safeCostNumber(value: string | bigint | number): number {
  if (typeof value === 'number' && (!Number.isSafeInteger(value) || value < 0)) throw new RangeError('Invalid cost amount');
  const amount = BigInt(value);
  if (amount < 0n || amount > BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError('Cost exceeds safe integer range');
  return Number(amount);
}
function integer(value: number | bigint): bigint {
  if (typeof value === 'number' && !Number.isSafeInteger(value)) throw new RangeError('Invalid token or price amount');
  const result = BigInt(value);
  if (result < 0n) throw new RangeError('Invalid token or price amount');
  return result;
}
export type IntegerTokens = { readonly [K in keyof TokenCounts]: number | bigint };
/** 每条小时用量四类合算，用整数运算完成一次四舍五入。 */
export function costMinor(tokens: IntegerTokens, price: PriceList = SAMPLE_PRICE): number {
  const micro = PRICE_KEYS.reduce((sum, key) => sum + integer(tokens[key]) * integer(price[key]), 0n);
  return safeCostNumber((micro + 500_000n) / 1_000_000n);
}
/** 汇总旧记录缺少成本分项时，按权重分摊整数分，余数相同按输入、输出、缓存顺序。 */
export function splitCost(tokens: IntegerTokens, price: PriceList = SAMPLE_PRICE, total = costMinor(tokens, price)): CostParts {
  const weights = PRICE_KEYS.map(key => integer(tokens[key]) * integer(price[key]));
  const sum = weights.reduce((a,b)=>a+b,0n); const amount = BigInt(safeCostNumber(total));
  if (!sum) return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const parts = weights.map((weight,index)=>({index,value:amount*weight/sum,remainder:amount*weight%sum}));
  const left = amount-parts.reduce((acc,part)=>acc+part.value,0n);
  [...parts].sort((a,b)=>a.remainder===b.remainder?a.index-b.index:a.remainder>b.remainder?-1:1).forEach((part,index)=>{if(BigInt(index)<left)part.value+=1n;});
  return Object.fromEntries(parts.map(part=>[PRICE_KEYS[part.index],safeCostNumber(part.value)])) as CostParts;
}
