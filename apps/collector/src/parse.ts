import { createReadStream } from 'node:fs';
import { StringDecoder } from 'node:string_decoder';
import { createZstdDecompress } from 'node:zlib';
import { emptyToolCounts, redactSummary, type SessionItem, type UsageItem } from '../../../packages/contracts/src/collector.js';
import type { FileGroup } from './discover.js';
import { parseExtendedProvider } from './providers.js';
import { cleanAssistantConclusion, selectSubstantiveMessages, type SessionSummaryPayload } from './summarize.js';

export interface Counts {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

/** 一个会话的汇总：只含统计、项目名与脱敏截断的首条指令，不含对话原文。 */
export interface SessionAggregate {
  readonly tool: string;
  readonly externalId: string;
  readonly parentExternalId: string | null;
  readonly project: string;
  /** 仅供本机目录过滤，不可序列化到上传报文。 */
  readonly projectPaths: readonly string[];
  readonly promptSummary: string | null;
  /** 仅供本机总结使用（脱敏后的主要用户消息，绝不直接入库原始对话）。 */
  readonly userMessages?: readonly string[];
  /** 仅供本机总结使用（脱敏且去代码块的助手最终回复结论）。 */
  readonly assistantConclusion?: string | null;
  /** 仅供本机关键词筛选（截断前 8000 字用户真实提问），绝不序列化到上传报文或离线缓存。 */
  readonly userTextForFilter: string;
  readonly turns: number;
  readonly startedAt: string;
  readonly endedAt: string;
  /** 键：`模型|整点 UTC`。 */
  readonly buckets: Map<string, Counts>;
}

type Row = Record<string, unknown> & { payload?: Record<string, unknown> };

/** 按 JSONL 规范仅按 LF / CRLF 切行，避免 Node readline 将字符串内的 U+2028 / U+2029 误判为换行。 */
export async function eachRow(file: string, visit: (row: Row) => void, issue: () => void): Promise<void> {
  const raw = createReadStream(file);
  const input = file.endsWith('.zst') ? raw.pipe(createZstdDecompress()) : raw;
  const decoder = new StringDecoder('utf8');
  let buffer = '';
  const handle = (rawLine: string) => {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (!line) return;
    try {
      visit(JSON.parse(line) as Row);
    } catch {
      // 写入中被截断的行，下次同步再读
      issue();
    }
  };
  for await (const chunk of input) {
    buffer += typeof chunk === 'string' ? chunk : decoder.write(chunk as Buffer);
    let start = 0;
    for (let nl = buffer.indexOf('\n', start); nl !== -1; nl = buffer.indexOf('\n', start)) {
      handle(buffer.slice(start, nl));
      start = nl + 1;
    }
    if (start > 0) buffer = buffer.slice(start);
  }
  buffer += decoder.end();
  if (buffer) handle(buffer);
}

/** 项目名只取目录名；AI Coding 根目录单独标注。 */
export function projectOf(cwd: unknown): string {
  if (typeof cwd !== 'string' || !cwd) return '未知项目';
  const parts = cwd.split(/[\\/]/).filter(Boolean);
  const last = parts.at(-1) ?? cwd;
  return last === 'AI Coding' ? 'AI Coding（根目录）' : last;
}

export const isNoise = (text: string) => !text.trim() || /^(<|#\s*AGENTS|\[Request interrupted|Caveat:)/.test(text.trim());

/** 附件引用只保留用户自己的请求，避免上传本机文件路径。 */
export function promptOf(text: string): string | null {
  const trimmed = text.trimStart();
  if (/^#\s*Files mentioned by the user:/i.test(trimmed)) {
    const request = trimmed.split(/##\s*My request:\s*/i)[1];
    return redactSummary(request ?? '附件');
  }
  return redactSummary(trimmed);
}

export const hourOf = (iso: string) => {
  const date = new Date(iso);
  date.setUTCMinutes(0, 0, 0);
  return date.toISOString();
};

export function add(buckets: Map<string, Counts>, model: string, at: string, counts: Counts) {
  if (counts.input + counts.output + counts.cacheRead + counts.cacheWrite <= 0) return;
  const key = `${model}|${hourOf(at)}`;
  const current = buckets.get(key) ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  buckets.set(key, {
    input: current.input + counts.input, output: current.output + counts.output,
    cacheRead: current.cacheRead + counts.cacheRead, cacheWrite: current.cacheWrite + counts.cacheWrite,
  });
}

export function bounds(times: string[]): { startedAt: string; endedAt: string } | null {
  const valid = times.map(time => Date.parse(time)).filter(Number.isFinite);
  if (!valid.length) return null;
  return { startedAt: new Date(Math.min(...valid)).toISOString(), endedAt: new Date(Math.max(...valid)).toISOString() };
}

export function rounded(buckets: Map<string, Counts>): Map<string, Counts> {
  return new Map([...buckets.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([key, value]) => [key, {
    input: Math.round(value.input), output: Math.round(value.output), cacheRead: Math.round(value.cacheRead), cacheWrite: Math.round(value.cacheWrite),
  }]));
}

export function textOf(content: unknown): string | null {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return null;
  if (content.some(part => (part as { type?: string })?.type === 'tool_result')) return null;
  const text = content.find(part => (part as { type?: string })?.type === 'text') as { text?: string } | undefined;
  return text?.text ?? null;
}

export function assistantTextOf(content: unknown): string | null {
  if (typeof content === 'string') return content.trim() || null;
  if (!Array.isArray(content)) return null;
  const parts = content
    .filter(part => (part as { type?: string })?.type === 'text' || (part as { type?: string })?.type === 'output_text')
    .map(part => (part as { text?: string }).text ?? '')
    .filter(Boolean);
  return parts.length ? parts.join('\n').trim() : null;
}

const MAX_FILTER_TEXT = 8_000;
export function appendFilterText(current: string, addition: string): string {
  if (!addition || current.length >= MAX_FILTER_TEXT) return current;
  const remaining = MAX_FILTER_TEXT - current.length;
  const next = current ? `\n${addition}` : addition;
  return current + next.slice(0, remaining);
}

/** Claude Code：整组文件按 message.id + requestId 去重，主会话文件的用户消息计入轮次与首条指令。 */
export async function parseClaudeGroup(group: FileGroup, issue: () => void = () => {}): Promise<SessionAggregate | null> {
  const seen = new Set<string>();
  const buckets = new Map<string, Counts>();
  const times: string[] = [];
  let project = '未知项目';
  let prompt: string | null = null;
  const userTexts: string[] = [];
  let lastAssistantText: string | null = null;
  let userTextForFilter = '';
  let turns = 0;
  const projectPaths = new Set<string>();
  const externalId = group.key.slice('claude_code:'.length);
  let recognized = false;
  for (const file of group.files) {
    const subagent = file.split(/[\\/]/).includes('subagents');
    await eachRow(file, row => {
      if (['user', 'assistant', 'system', 'progress', 'file-history-snapshot', 'queue-operation'].includes(String(row.type))) recognized = true;
      if (typeof row.cwd === 'string' && row.cwd) projectPaths.add(row.cwd);
      if (typeof row.timestamp === 'string') times.push(row.timestamp);
      if (project === '未知项目' && typeof row.cwd === 'string') project = projectOf(row.cwd);
      const message = row.message as { id?: string; model?: string; content?: unknown; usage?: Record<string, number> } | undefined;
      if (row.type === 'user' && !row.isSidechain && !subagent) {
        const text = textOf(message?.content);
        if (text !== null && !isNoise(text)) {
          turns += 1;
          prompt ??= promptOf(text);
          userTexts.push(text);
          userTextForFilter = appendFilterText(userTextForFilter, text);
        }
      }
      if (row.type === 'assistant' && !row.isSidechain && !subagent) {
        const text = assistantTextOf(message?.content);
        if (text) lastAssistantText = text;
      }
      const usage = message?.usage;
      if (row.type !== 'assistant' || !usage || typeof row.timestamp !== 'string') return;
      const key = `${message?.id}:${String(row.requestId)}`;
      if (seen.has(key)) return;
      seen.add(key);
      add(buckets, message?.model ?? 'claude', row.timestamp, {
        input: usage.input_tokens ?? 0, output: usage.output_tokens ?? 0,
        cacheRead: usage.cache_read_input_tokens ?? 0, cacheWrite: usage.cache_creation_input_tokens ?? 0,
      });
    }, issue);
  }
  if (!recognized) issue();
  const range = bounds(times);
  if (!range || buckets.size === 0) return null;
  return {
    tool: 'claude_code', externalId, parentExternalId: null, project, projectPaths: [...projectPaths],
    promptSummary: prompt, userMessages: selectSubstantiveMessages(userTexts),
    assistantConclusion: cleanAssistantConclusion(lastAssistantText),
    userTextForFilter, turns, ...range, buckets: rounded(buckets),
  };
}

/** Codex：token_count 记录的是累计值，按差值分摊到该事件所在小时；模型取最近的 turn_context。 */
export async function parseCodexFile(group: FileGroup, issue: () => void = () => {}): Promise<SessionAggregate | null> {
  const buckets = new Map<string, Counts>();
  const times: string[] = [];
  let id: string | null = null;
  let parent: string | null = null;
  let project = '未知项目';
  let model = 'gpt';
  let previous = 0;
  const userTexts: string[] = [];
  let lastAssistantText: string | null = null;
  const projectPaths = new Set<string>();
  for (const file of group.files) {
    await eachRow(file, row => {
      const payload = row.payload ?? {};
      if (typeof row.timestamp === 'string') times.push(row.timestamp);
      if (row.type === 'session_meta') {
        // 子 Agent 线程会带上父会话历史（含父会话的 session_meta），会话身份只取第一条。
        if (id !== null) return;
        if (typeof payload.cwd === 'string' && payload.cwd) projectPaths.add(payload.cwd);
        id = typeof payload.id === 'string' ? payload.id : null;
        project = projectOf(payload.cwd);
        const source = payload.source as { subagent?: { thread_spawn?: { parent_thread_id?: string } } } | string | undefined;
        parent = typeof source === 'object' ? source?.subagent?.thread_spawn?.parent_thread_id ?? null : null;
        return;
      }
      if (row.type === 'turn_context') {
        if (typeof payload.cwd === 'string' && payload.cwd) projectPaths.add(payload.cwd);
        if (typeof payload.model === 'string') model = payload.model;
      }
      if (row.type === 'response_item' && payload.type === 'message' && payload.role === 'user') {
        const text = ((payload.content as { type?: string; text?: string }[] | undefined) ?? [])
          .filter(part => part.type === 'input_text').map(part => part.text ?? '').join(' ');
        if (!isNoise(text)) userTexts.push(text);
      }
      if (row.type === 'response_item' && payload.type === 'message' && payload.role === 'assistant') {
        const text = assistantTextOf(payload.content);
        if (text) lastAssistantText = text;
      }
      if (row.type === 'event_msg' && payload.type === 'agent_message' && typeof payload.message === 'string' && payload.message.trim()) {
        lastAssistantText = payload.message.trim();
      }
      const info = payload.info as { total_token_usage?: { total_tokens?: number }; last_token_usage?: Record<string, number> } | undefined;
      if (row.type === 'event_msg' && payload.type === 'token_count' && info && (!info.total_token_usage || typeof info.total_token_usage.total_tokens !== 'number')) issue();
      if (row.type !== 'event_msg' || payload.type !== 'token_count' || !info?.total_token_usage || typeof row.timestamp !== 'string') return;
      const total = info.total_token_usage.total_tokens ?? 0;
      const delta = total - previous;
      if (delta <= 0) return;
      previous = total;
      const last = info.last_token_usage ?? (info.total_token_usage as Record<string, number>);
      const ratio = last.total_tokens ? delta / last.total_tokens : 1;
      const cached = (last.cached_input_tokens ?? 0) * ratio;
      add(buckets, model, row.timestamp, {
        input: Math.max(0, (last.input_tokens ?? 0) * ratio - cached),
        output: (last.output_tokens ?? 0) * ratio,
        cacheRead: cached,
        cacheWrite: (last.cache_write_input_tokens ?? 0) * ratio,
      });
    }, issue);
  }
  if (!id) issue();
  const range = bounds(times);
  if (!id || !range || buckets.size === 0) return null;
  // 子 Agent 线程里的用户消息来自父会话历史，不计轮次、不取摘要，页面显示“归入父任务”。
  const own = parent === null;
  const userTextForFilter = own ? userTexts.reduce((acc, text) => appendFilterText(acc, text), '') : '';
  return {
    tool: 'codex', externalId: id, parentExternalId: parent, project, projectPaths: [...projectPaths],
    promptSummary: own && userTexts[0] ? promptOf(userTexts[0]) : null,
    userMessages: own ? selectSubstantiveMessages(userTexts) : [],
    assistantConclusion: own ? cleanAssistantConclusion(lastAssistantText) : null,
    userTextForFilter, turns: own ? userTexts.length : 0, ...range, buckets: rounded(buckets),
  };
}

export function toUploads(
  sessions: readonly SessionAggregate[],
  { uploadPrompts, summaries }: { uploadPrompts: boolean; summaries?: ReadonlyMap<string, SessionSummaryPayload> },
): { sessions: SessionItem[]; usage: UsageItem[] } {
  return {
    sessions: sessions.map(session => {
      const key = `${session.tool}:${session.externalId}`;
      const summary = uploadPrompts && !session.parentExternalId ? summaries?.get(key) : undefined;
      return {
        tool: session.tool, externalId: session.externalId, project: session.project, turns: session.turns,
        startedAt: session.startedAt, endedAt: session.endedAt,
        ...(session.parentExternalId ? { parentExternalId: session.parentExternalId } : {}),
        ...(uploadPrompts && session.promptSummary ? { promptSummary: session.promptSummary } : {}),
        ...(summary ? {
          taskSummary: summary.taskSummary,
          taskStatus: summary.taskStatus,
          ...(summary.nextSteps.length ? { nextSteps: [...summary.nextSteps] } : {}),
          summarySource: summary.summarySource,
        } : {}),
      };
    }),
    usage: sessions.flatMap(session => [...session.buckets.entries()].map(([key, counts]) => {
      const at = key.lastIndexOf('|');
      return { tool: session.tool, sessionExternalId: session.externalId, model: key.slice(0, at), bucketStart: key.slice(at + 1), ...counts };
    })),
  };
}

/** 统一解析入口：单个文件组可产出一个或多个会话（如 SQLite 存储库）。 */
export async function parseGroup(group: FileGroup, issue: () => void = () => {}, since?: Date): Promise<SessionAggregate[]> {
  if (group.tool === 'codex') {
    const session = await parseCodexFile(group, issue);
    return session ? [session] : [];
  }
  if (group.tool === 'claude_code') {
    const session = await parseClaudeGroup(group, issue);
    return session ? [session] : [];
  }
  return parseExtendedProvider(group, issue, since);
}

export function summarize(sessions: readonly SessionAggregate[]): { sessions: number; usageRows: number; tokens: Record<string, number> } {
  const tokens = emptyToolCounts();
  let usageRows = 0;
  for (const session of sessions) {
    for (const counts of session.buckets.values()) {
      tokens[session.tool] = (tokens[session.tool] ?? 0) + counts.input + counts.output + counts.cacheRead + counts.cacheWrite;
      usageRows += 1;
    }
  }
  return { sessions: sessions.length, usageRows, tokens };
}
