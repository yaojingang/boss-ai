import { z } from 'zod';

export const toolSchema = z.enum(['codex', 'claude_code']);
export const usageToolSchema = z.enum(['codex', 'claude_code', 'api']);
export type UsageTool = z.infer<typeof usageToolSchema>;
export const USAGE_TOOLS: readonly UsageTool[] = ['codex','claude_code','api'];
export const USAGE_TOOL_LABEL: Record<UsageTool,string> = {codex:'Codex',claude_code:'Claude Code',api:'业务系统'};
export type Tool = z.infer<typeof toolSchema>;
export const TOOLS: readonly Tool[] = ['codex', 'claude_code'];
export const TOOL_LABEL: Record<Tool, string> = { codex: 'Codex', claude_code: 'Claude Code' };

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
  tool: toolSchema,
  externalId: z.string().min(1).max(128),
  parentExternalId: z.string().min(1).max(128).optional(),
  project: z.string().trim().min(1).max(200),
  promptSummary: z.string().max(400).optional(),
  turns: z.number().int().min(0).max(1_000_000),
  startedAt: iso,
  endedAt: iso,
}).strict().refine(value => Date.parse(value.endedAt) >= Date.parse(value.startedAt), { message: 'ENDED_BEFORE_STARTED', path: ['endedAt'] });

export const usageItemSchema = z.object({
  tool: toolSchema,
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

export const collectorDiagnosticsSchema = z.object({
  pendingSessions: z.number().int().min(0).max(1_000_000),
  pendingUsageRows: z.number().int().min(0).max(100_000_000),
  parseErrors: z.number().int().min(0).max(1_000_000),
  lastError: z.enum(['upload_failed', 'rejected']).nullable(),
}).strict();
export const collectorPrivacySchema = z.object({ uploadPrompts: z.boolean() }).strict();
export type CollectorDiagnostics = z.infer<typeof collectorDiagnosticsSchema>;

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

/** 指令摘要脱敏并截断到 90 字：本机路径只留文件名，密钥、手机号、邮箱替换；采集器与服务端各执行一次。 */
export function redactSummary(text: string | null | undefined): string | null {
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
  return value ? [...value].slice(0, 90).join('') : null;
}
