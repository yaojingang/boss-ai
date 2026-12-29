import { z } from 'zod';
import {
  BUILTIN_TOOLS,
  BUILTIN_WORKBENCHES,
  customWorkbenchPresetSchema,
  safeHomePathSchema,
  toolKeySchema,
  type BuiltinTool,
} from './workbenches.js';

export const TOOLS = BUILTIN_TOOLS;
export const toolSchema = z.enum(TOOLS);
export type Tool = BuiltinTool;
/** 任意合法采集器工具标识（含 Top 20 内置与管理员新增自定义工作台，不含 api）。 */
export const anyCollectorToolSchema = toolKeySchema.refine(value => value !== 'api', 'INVALID_COLLECTOR_TOOL');
export type AnyCollectorTool = string;

export const USAGE_TOOLS = [...TOOLS, 'api'] as const;
export const usageToolSchema = z.enum(USAGE_TOOLS);
export type UsageTool = z.infer<typeof usageToolSchema>;
export const anyUsageToolSchema = toolKeySchema;
export type AnyUsageTool = string;

export const TOOL_LABEL: Record<Tool, string> = Object.fromEntries(
  BUILTIN_WORKBENCHES.map(item => [item.key, item.name]),
) as Record<Tool, string>;

export const USAGE_TOOL_LABEL: Record<string, string> = {
  ...TOOL_LABEL,
  api: '业务系统',
};

export const TOOL_PATH_HINT: Record<Tool, string> = Object.fromEntries(
  BUILTIN_WORKBENCHES.map(item => [item.key, item.pathHint]),
) as Record<Tool, string>;

export const USAGE_TOOL_COLOR: Record<string, string> = {
  ...Object.fromEntries(BUILTIN_WORKBENCHES.map(item => [item.key, item.color])),
  api: '#009d9a',
};

export function labelOfTool(key: string): string {
  return USAGE_TOOL_LABEL[key] ?? key;
}

export function colorOfTool(key: string): string {
  return USAGE_TOOL_COLOR[key] ?? '#64748b';
}

export function isUsageTool(value: string): value is UsageTool {
  return (USAGE_TOOLS as readonly string[]).includes(value);
}

export function emptyUsageToolCounts(): Record<string, number> {
  return Object.fromEntries(USAGE_TOOLS.map(tool => [tool, 0]));
}

export function emptyToolCounts(): Record<string, number> {
  return Object.fromEntries(TOOLS.map(tool => [tool, 0]));
}

export const syncedCustomWorkbenchSchema = z.object({
  key: anyCollectorToolSchema,
  name: z.string().trim().min(1).max(60),
  preset: customWorkbenchPresetSchema,
  logPaths: z.array(safeHomePathSchema).min(1).max(8),
  fileExtensions: z.array(z.string().trim().regex(/^\.[a-z0-9.]{1,12}$/)).min(1).max(6),
}).strict();
export type SyncedCustomWorkbench = z.infer<typeof syncedCustomWorkbenchSchema>;

const iso = z.iso.datetime({ offset: true });
const count = z.number().int().min(0).max(10_000_000_000_000);

/** 配对码：8 位，去掉易混字符，中间一个连字符；大小写不敏感。 */
export const PAIRING_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export const pairSchema = z.object({
  code: z.string().trim().toUpperCase().regex(/^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/),
  name: z.string().trim().min(1).max(120),
  platform: z.string().trim().min(1).max(32),
}).strict();

export const sessionItemSchema = z.object({
  tool: anyCollectorToolSchema,
  externalId: z.string().min(1).max(128),
  parentExternalId: z.string().min(1).max(128).optional(),
  project: z.string().trim().min(1).max(200),
  promptSummary: z.string().max(400).optional(),
  taskSummary: z.string().trim().min(1).max(120).optional(),
  taskStatus: z.enum(['done', 'doing']).optional(),
  nextSteps: z.array(z.string().trim().min(1).max(60)).max(3).optional(),
  summarySource: z.enum(['collector_llm', 'collector_rule']).optional(),
  turns: z.number().int().min(0).max(1_000_000),
  startedAt: iso,
  endedAt: iso,
}).strict().refine(value => Date.parse(value.endedAt) >= Date.parse(value.startedAt), { message: 'ENDED_BEFORE_STARTED', path: ['endedAt'] });

export const usageItemSchema = z.object({
  tool: anyCollectorToolSchema,
  sessionExternalId: z.string().min(1).max(128),
  model: z.string().trim().min(1).max(100),
  bucketStart: iso,
  input: count,
  output: count,
  cacheRead: count,
  cacheWrite: count,
}).strict().refine(value => Date.parse(value.bucketStart) % 3_600_000 === 0, { message: 'BUCKET_NOT_ON_HOUR', path: ['bucketStart'] });

export const sessionsBatchSchema = z.object({ sessions: z.array(z.unknown()).min(1).max(500) }).strict();
export const usageBatchSchema = z.object({ usage: z.array(z.unknown()).min(1).max(2000) }).strict();

export const projectKeySchema = z.string().regex(/^[a-f0-9]{16}$/);
export const keywordSchema = z.string().trim().min(2).max(40);
export const devicePolicyModeSchema = z.enum(['selected', 'all', 'keywords']);

export const discoveredProjectSchema = z.object({
  projectKey: projectKeySchema,
  displayName: z.string().trim().min(1).max(120),
  sessionCount: z.number().int().min(0).max(1_000_000),
  lastActivityAt: iso.nullable(),
}).strict();

export const mixedProjectRuleSchema = z.object({
  projectKey: projectKeySchema,
  includeKeywords: z.array(keywordSchema).max(50),
}).strict();

export const devicePolicyPayloadSchema = z.object({
  mode: devicePolicyModeSchema,
  enabledProjectKeys: z.array(projectKeySchema).max(200),
  excludeKeywords: z.array(keywordSchema).max(50),
  mixedProjectRules: z.array(mixedProjectRuleSchema).max(100),
  globalIncludeKeywords: z.array(keywordSchema).max(50),
}).strict();

export const devicePolicySchema = devicePolicyPayloadSchema.extend({
  version: z.number().int().min(0),
}).strict();

export const devicePolicyUpdateSchema = devicePolicyPayloadSchema.extend({
  expectedVersion: z.number().int().min(0).optional(),
}).strict();

export const localPolicyOverrideSchema = devicePolicyPayloadSchema.extend({
  baseVersion: z.number().int().min(0),
}).strict();

export const collectorDiagnosticsSchema = z.object({
  pendingSessions: z.number().int().min(0).max(1_000_000),
  pendingUsageRows: z.number().int().min(0).max(100_000_000),
  parseErrors: z.number().int().min(0).max(1_000_000),
  lastError: z.enum(['upload_failed', 'rejected']).nullable(),
  collectorVersion: z.string().trim().min(1).max(32).optional(),
  syncIntervalMinutes: z.number().int().min(1).max(1440).nullable().optional(),
  policySyncedVersion: z.number().int().min(0).optional(),
  discoveredProjects: z.array(discoveredProjectSchema).max(200).optional(),
  localPolicyOverride: localPolicyOverrideSchema.optional(),
}).strict();
export const collectorPrivacySchema = z.object({ uploadPrompts: z.boolean() }).strict();
export type DiscoveredProject = z.infer<typeof discoveredProjectSchema>;
export type MixedProjectRule = z.infer<typeof mixedProjectRuleSchema>;
export type DevicePolicyPayload = z.infer<typeof devicePolicyPayloadSchema>;
export type DevicePolicy = z.infer<typeof devicePolicySchema>;
export type DevicePolicyUpdate = z.infer<typeof devicePolicyUpdateSchema>;
export type CollectorDiagnostics = z.infer<typeof collectorDiagnosticsSchema>;

export const DEFAULT_DEVICE_POLICY: DevicePolicyPayload = {
  mode: 'selected',
  enabledProjectKeys: [],
  excludeKeywords: [],
  mixedProjectRules: [],
  globalIncludeKeywords: [],
};

function uniqueStrings(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of values) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(trimmed);
  }
  return result;
}

export function normalizeDevicePolicy(input: DevicePolicyPayload): DevicePolicyPayload {
  const enabledProjectKeys = [...new Set(input.enabledProjectKeys)].sort();
  const excludeKeywords = uniqueStrings(input.excludeKeywords);
  const globalIncludeKeywords = uniqueStrings(input.globalIncludeKeywords);
  const byKey = new Map<string, string[]>();
  for (const rule of input.mixedProjectRules) {
    const keywords = uniqueStrings(rule.includeKeywords);
    if (keywords.length) byKey.set(rule.projectKey, keywords);
  }
  const mixedProjectRules = [...byKey.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([projectKey, includeKeywords]) => ({ projectKey, includeKeywords }));
  return { mode: input.mode, enabledProjectKeys, excludeKeywords, mixedProjectRules, globalIncludeKeywords };
}

const ASCII_TOKEN = /^[A-Za-z0-9_-]+$/;
const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** 本机关键词匹配：纯英文走词边界（忽略大小写），含中文走子串匹配，禁止任意正则。 */
export function matchesKeyword(text: string, keyword: string): boolean {
  const trimmed = keyword.trim();
  if (!trimmed || !text) return false;
  if (ASCII_TOKEN.test(trimmed)) {
    return new RegExp(`(?<![A-Za-z0-9_])${escapeRegExp(trimmed)}(?![A-Za-z0-9_])`, 'i').test(text);
  }
  return text.toLowerCase().includes(trimmed.toLowerCase());
}

export function matchesAnyKeyword(text: string, keywords: readonly string[]): boolean {
  return keywords.some(keyword => matchesKeyword(text, keyword));
}

export type SessionItem = z.infer<typeof sessionItemSchema>;
export type UsageItem = z.infer<typeof usageItemSchema>;

export interface ItemResult {
  readonly index: number;
  readonly status: 'accepted' | 'rejected';
  readonly reason?: string;
}

const SECRET = /(sk-[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{12,}|[A-Za-z0-9+/]{40,}|1[3-9]\d{9}|[\w.+-]+@[\w-]+\.[\w.-]+)/g;

const QUOTED_PATH = /(@?)"(\/(?:Users|home)\/[^"]+)"/g;
// 允许路径中间出现带空格的目录名（如 “AI Coding/”），以后面紧跟斜杠为准。
const BARE_PATH = /\/(?:Users|home)\/\S+(?: [^\s/]+\/\S*)*/g;
const WINDOWS_QUOTED_PATH = /(@?)"([A-Za-z]:\\[^"]+)"/g;
const WINDOWS_BARE_PATH = /[A-Za-z]:\\[^\s<>"|]+(?: [^\s\\<>"|]+\\[^\s<>"|]*)*/g;
const fileName = (path: string) => path.replace(/[\\/]+$/, '').split(/[\\/]/).at(-1) ?? '';

/** 通用脱敏并按指定长度截断：本机路径只留文件名，密钥、手机号、邮箱替换。 */
export function redactText(text: string | null | undefined, maxLength = 90): string | null {
  const value = String(text ?? '')
    .replace(QUOTED_PATH, (_, at: string, path: string) => `${at}${fileName(path)}`)
    .replace(BARE_PATH, path => fileName(path))
    .replace(WINDOWS_QUOTED_PATH, (_, at: string, path: string) => `${at}${fileName(path)}`)
    .replace(WINDOWS_BARE_PATH, path => fileName(path))
    .replace(/(?<![A-Za-z0-9_-])boss_[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/g, '[已脱敏]')
    .replace(SECRET, '[已脱敏]')
    .replace(/\b(password|passwd|api[_-]?key|secret|access[_-]?token)\s*[:=]\s*[^\s,;]+/gi, '$1=[已脱敏]')
    .replace(/\s+/g, ' ')
    .trim();
  return value ? [...value].slice(0, maxLength).join('') : null;
}

/** 指令摘要脱敏并截断到 90 字：本机路径只留文件名，密钥、手机号、邮箱替换；采集器与服务端各执行一次。 */
export function redactSummary(text: string | null | undefined): string | null {
  return redactText(text, 90);
}
