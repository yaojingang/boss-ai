import { z } from 'zod';
import type { Page } from './members.js';
import { gitProviderSchema, repositorySchema, type GitSourceInfo } from './evidence.js';

const sourceName = z.string().trim().min(1).max(120);
export const createSourceSchema = z.discriminatedUnion('kind', [
  z.object({ name: sourceName, kind: z.literal('system') }).strict(),
  z.object({ name: sourceName, kind: z.literal('git'), provider: gitProviderSchema, repository: repositorySchema, project: z.string().trim().min(1).max(200) }).strict(),
]);
export const sourcePageSchema = z.object({ cursor: z.uuid().optional(), limit: z.coerce.number().int().min(1).max(200).default(50) }).strict();
export const createApiKeySchema = z.object({
  scopes: z.array(z.string().regex(/^(?:events:(?:write|[a-z][a-z0-9_.-]{0,79})|skills:(?:register|run)|tasks:report|usage:write)$/)).min(1).max(20),
  allowedMemberIds: z.array(z.uuid()).min(1).max(200),
  expiresAt: z.iso.datetime({ offset: true }).optional(),
}).strict();
export const activityEventSchema = z.object({
  member: z.email().max(320),
  occurred_at: z.iso.datetime({ offset: true }),
  action: z.string().regex(/^[a-z][a-z0-9_.-]{0,79}$/),
  title: z.string().trim().min(1).max(200),
  project: z.string().trim().min(1).max(200),
  artifact_url: z.url().max(2000).refine(value => {
    if (!URL.canParse(value)) return false;
    const url = new URL(value);
    return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password;
  }).optional(),
}).strict();
export const idempotencyKeySchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,199}$/);

export type SourceInput = z.infer<typeof createSourceSchema>;
export type SourcePageQuery = z.infer<typeof sourcePageSchema>;
export type ApiKeyInput = z.infer<typeof createApiKeySchema>;
export type ActivityEventInput = z.infer<typeof activityEventSchema>;
export interface SourceView {
  readonly id: string;
  readonly name: string;
  readonly kind: 'system' | 'git';
  readonly git?: GitSourceInfo;
  readonly status: 'active' | 'disabled';
  readonly lastSeenAt: string | null;
  readonly events: number;
}
export interface ApiKeyView {
  readonly id: string;
  readonly prefix: string;
  readonly scopes: readonly string[];
  readonly allowedMemberIds: readonly string[];
  readonly expiresAt: string | null;
  readonly revokedAt: string | null;
  readonly createdAt: string;
}
export type SourcesPage = Page<SourceView>;
export type ApiKeysPage = Page<ApiKeyView>;
