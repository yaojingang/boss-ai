import { z } from 'zod';

const callTime=z.iso.datetime({offset:true}).refine(value=>{const date=new Date(value);return Number.isFinite(date.getTime())&&date.getUTCFullYear()>=1&&date.getUTCFullYear()<=9999&&!/\.\d{4,}/.test(value);}).transform(value=>new Date(value).toISOString());
const label=z.string().trim().min(1).regex(/^[^\p{Cc}]+$/u);
const count = z.number().int().min(0).max(10_000_000_000_000);
export const systemUsageItemSchema = z.object({
  member: z.email().max(320),
  externalId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,127}$/),
  project: label.max(200),
  model: label.max(100),
  occurredAt: callTime,
  input: count, output: count, cacheRead: count.default(0), cacheWrite: count.default(0),
}).strict();
export const systemUsageBatchSchema = z.object({ usage: z.array(z.unknown()).min(1).max(500) }).strict();
export type SystemUsageItem = z.infer<typeof systemUsageItemSchema>;
export interface SystemUsageResult {
  readonly index: number;
  readonly status: 'accepted' | 'duplicate' | 'rejected';
  readonly reason?: string;
}
