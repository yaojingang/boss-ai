import { z } from 'zod';
import { anyCollectorToolSchema } from './collector.js';
import type { ModelQuota } from './tasks.js';

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);

/** 模型请求追加路径时会去掉末尾的斜杠，其他地址变化都需要重新提供密钥。 */
export function sameLlmEndpoint(left: string, right: string): boolean {
  const base = left.trim().replace(/\/+$/, '');
  return Boolean(base) && base === right.trim().replace(/\/+$/, '');
}

export function isValidLlmBaseUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    return url.protocol === 'https:' || (url.protocol === 'http:' && LOOPBACK.has(url.hostname));
  } catch {
    return false;
  }
}

export const llmBaseUrlSchema = z.string().trim().max(300).refine(
  value => value === '' || isValidLlmBaseUrl(value),
  { message: 'INVALID_LLM_BASE_URL' },
);

export const llmSettingsUpdateSchema = z.object({
  enabled: z.boolean(),
  baseUrl: llmBaseUrlSchema,
  model: z.string().trim().max(120),
  apiKey: z.string().trim().max(500).optional(),
  clearApiKey: z.boolean().optional(),
  timeoutMs: z.number().int().min(5_000).max(300_000).default(120_000),
  dailyCallLimit: z.number().int().min(1).max(10_000).default(300),
  collectorSummarizeEnabled: z.boolean().default(true),
}).strict();
export type LlmSettingsUpdate = z.infer<typeof llmSettingsUpdateSchema>;

export const llmSettingsTestSchema = z.object({
  baseUrl: llmBaseUrlSchema.optional(),
  model: z.string().trim().max(120).optional(),
  apiKey: z.string().trim().max(500).optional(),
  timeoutMs: z.number().int().min(5_000).max(120_000).optional(),
}).strict();
export type LlmSettingsTestInput = z.infer<typeof llmSettingsTestSchema>;

export interface LlmSettingsView {
  readonly enabled: boolean;
  readonly baseUrl: string;
  readonly model: string;
  readonly hasApiKey: boolean;
  readonly apiKeyHint: string | null;
  readonly timeoutMs: number;
  readonly dailyCallLimit: number;
  readonly collectorSummarizeEnabled: boolean;
  readonly activeSource: 'org' | 'env' | 'none';
  readonly envConfigured: boolean;
  readonly envModel: string | null;
  readonly quota: ModelQuota;
  readonly canManage: boolean;
  readonly updatedAt: string | null;
}

export interface LlmTestResult {
  readonly ok: boolean;
  readonly model: string;
  readonly latencyMs: number;
  readonly message: string;
}

export interface CollectorSummarizerHint {
  readonly enabled: boolean;
  readonly revision: string;
}

const iso = z.iso.datetime({ offset: true });

export const collectorSessionSnippetSchema = z.object({
  externalId: z.string().min(1).max(128),
  tool: anyCollectorToolSchema,
  project: z.string().trim().min(1).max(200),
  turns: z.number().int().min(0).max(1_000_000),
  startedAt: iso,
  endedAt: iso,
  userMessages: z.array(z.string().trim().min(1).max(240)).max(4).default([]),
  assistantConclusion: z.string().trim().max(360).optional(),
}).strict();
export type CollectorSessionSnippet = z.infer<typeof collectorSessionSnippetSchema>;

export const collectorSummarizeBatchSchema = z.object({
  sessions: z.array(collectorSessionSnippetSchema).min(1).max(15),
}).strict();
export type CollectorSummarizeBatch = z.infer<typeof collectorSummarizeBatchSchema>;

const clip = (max: number) => z.string().transform(value => [...value.trim()].slice(0, max).join(''));

export const sessionSummaryItemSchema = z.object({
  externalId: z.string().min(1).max(128),
  summary: clip(60),
  status: z.enum(['done', 'doing']),
  next: z.array(clip(40)).transform(items => items.filter(Boolean).slice(0, 3)).default([]),
});
export type SessionSummaryItem = z.infer<typeof sessionSummaryItemSchema>;

export const collectorSummarizeOutputSchema = z.object({
  summaries: z.array(sessionSummaryItemSchema),
});
export type CollectorSummarizeOutput = z.infer<typeof collectorSummarizeOutputSchema>;
