import { z } from 'zod';
import type { Page } from './members.js';

export const skillNameSchema = z.string().regex(/^[a-z][a-z0-9-]{0,79}$/);
const version = z.string().regex(/^\d{1,5}\.\d{1,5}\.\d{1,5}(?:-[a-zA-Z0-9.-]{1,30})?$/).max(64);
const fields = z.record(z.string().regex(/^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/), z.string().trim().min(1).max(200)).refine(value => Object.keys(value).length <= 30);
export const skillManifestSchema = z.object({
  name: skillNameSchema, version, owner: z.union([z.uuid(), z.email().max(320)]),
  description: z.string().trim().min(1).max(300), inputs: fields, outputs: fields,
  value_tags: z.array(z.string().trim().min(1).max(40)).max(10), status: z.enum(['active', 'disabled']).optional(),
}).strict();
export const outputSchema = z.object({
  title: z.string().trim().min(1).max(200), kind: z.enum(['doc', 'deploy', 'report', 'file']),
  url: z.url().max(2000).refine(value => { if(!URL.canParse(value))return false;const url = new URL(value); return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password; }),
}).strict();
const artifacts = z.array(outputSchema).max(20).default([]);
export const skillRunSchema = z.object({
  skill: skillNameSchema, version, member_id: z.uuid(), session_id: z.uuid().optional(),
  project: z.string().trim().min(1).max(200), started_at: z.iso.datetime({ offset: true }),
  duration_ms: z.number().int().min(0).max(604_800_000),
  tokens: z.string().regex(/^(0|[1-9][0-9]{0,18})$/).refine(value => /^(0|[1-9][0-9]{0,18})$/.test(value) && BigInt(value) <= 9_223_372_036_854_775_807n),
  status: z.enum(['succeeded', 'failed']), result: z.string().trim().min(1).max(300), artifacts,
}).strict();
export const taskReportSchema = z.object({
  external_id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,119}$/), member_id: z.uuid().optional(), session_id: z.uuid().optional(),
  title: z.string().trim().min(1).max(200), project: z.string().trim().min(1).max(200), status: z.enum(['done', 'doing']),
  occurred_at: z.iso.datetime({ offset: true }).optional(), artifacts, next: z.array(z.string().trim().min(1).max(40)).max(5).default([]),
}).strict();
export const personalTokenSchema = z.object({ name: z.string().trim().min(1).max(80), memberId: z.uuid().optional(), expiresAt: z.iso.datetime({ offset: true }).optional() }).strict();
export const ownDigestQuerySchema = z.object({ date: z.iso.date().optional() }).strict();
export const registerSkillSchema = z.object({ sourceId: z.uuid(), manifest: skillManifestSchema }).strict();
export type SkillManifest = z.infer<typeof skillManifestSchema>;
export type SkillRunInput = z.infer<typeof skillRunSchema>;
export type TaskReportInput = z.infer<typeof taskReportSchema>;
export type PersonalTokenInput = z.infer<typeof personalTokenSchema>;
export type OutputLink = z.infer<typeof outputSchema>;
export interface PersonalTokenView { readonly id: string; readonly name: string; readonly memberId: string; readonly prefix: string; readonly expiresAt: string; readonly revokedAt: string | null; readonly createdAt: string }
export interface ReportSubject { readonly id: string; readonly name: string; readonly kind: 'human' | 'agent' }
export interface SkillView { readonly id: string; readonly name: string; readonly version: string; readonly description: string; readonly source: { readonly id: string; readonly name: string }; readonly owner: { readonly id: string; readonly name: string }; readonly manifest: SkillManifest; readonly status: 'active' | 'disabled'; readonly todayRuns: number }
export interface SkillRunView { readonly id: string; readonly member: { readonly id: string; readonly name: string }; readonly startedAt: string; readonly durationMs: number; readonly tokens: string; readonly status: 'succeeded' | 'failed'; readonly result: string; readonly artifacts: readonly OutputLink[] }
export type SkillsPage = Page<SkillView>;
