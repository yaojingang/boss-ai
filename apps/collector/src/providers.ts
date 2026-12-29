import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { SyncedCustomWorkbench } from '../../../packages/contracts/src/collector.js';
import { isSafeHomeLogPath } from '../../../packages/contracts/src/workbenches.js';
import type { FileGroup } from './discover.js';
import {
  add, appendFilterText, bounds, eachRow, isNoise, projectOf, promptOf, rounded, textOf,
  type Counts, type SessionAggregate,
} from './parse.js';
import { resolveProjectRoot } from './projects.js';

const safeStat = (file: string) => {
  try { return statSync(file); } catch { return null; }
};

const signatureWithWal = (files: readonly string[]): { files: string[]; mtimeMs: number; signature: string } => {
  const expanded: string[] = [];
  for (const file of files) {
    if (safeStat(file)) expanded.push(file);
    for (const suffix of ['-wal', '-shm']) {
      if (safeStat(`${file}${suffix}`)) expanded.push(`${file}${suffix}`);
    }
  }
  let maxMtime = 0;
  const parts: string[] = [];
  for (const file of expanded) {
    const stat = safeStat(file);
    if (!stat) continue;
    if (stat.mtimeMs > maxMtime) maxMtime = stat.mtimeMs;
    parts.push(`${file}:${stat.size}:${Math.floor(stat.mtimeMs)}`);
  }
  return { files: expanded, mtimeMs: maxMtime, signature: parts.join('|') };
};

const signatureOfFiles = (files: readonly string[]) =>
  files.map(file => {
    const stat = safeStat(file);
    return stat ? `${file}:${stat.size}:${Math.floor(stat.mtimeMs)}` : `${file}:0:0`;
  }).join('|');

function walkMatching(directory: string, predicate: (name: string, path: string) => boolean, found: string[] = [], maxDepth = 6): string[] {
  if (maxDepth < 0 || !existsSync(directory)) return found;
  let entries;
  try { entries = readdirSync(directory, { withFileTypes: true }); } catch { return found; }
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) walkMatching(path, predicate, found, maxDepth - 1);
    else if (entry.isFile() && predicate(entry.name, path)) found.push(path);
  }
  return found;
}

const isoFrom = (value: unknown): string | null => {
  if (typeof value === 'number' && Number.isFinite(value)) {
    const ms = value > 1e12 ? value : value > 1e9 ? value * 1000 : NaN;
    return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
  }
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
    const numeric = Number(value);
    if (Number.isFinite(numeric)) return isoFrom(numeric);
  }
  return null;
};

const clipId = (value: string) => value.slice(0, 128);
const clipModel = (value: unknown, fallback: string) => {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, 100) : fallback;
};

function readJsonSafe<T>(file: string): T | null {
  try { return JSON.parse(readFileSync(file, 'utf8')) as T; } catch { return null; }
}

function readProjectRootFile(dir: string): string | null {
  const rootFile = join(dir, '.project_root');
  if (!existsSync(rootFile)) return null;
  try {
    const text = readFileSync(rootFile, 'utf8').trim();
    return text && isAbsolute(text) ? text : null;
  } catch { return null; }
}

function openSqliteReadOnly(file: string): DatabaseSync | null {
  try {
    return new DatabaseSync(file, { readOnly: true });
  } catch {
    return null;
  }
}

function collectCandidatePaths(value: unknown, out: Set<string>, depth = 0): void {
  if (depth > 4 || value == null) return;
  if (typeof value === 'string') {
    let trimmed = value.trim();
    if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
      try {
        const unquoted = JSON.parse(trimmed) as unknown;
        if (typeof unquoted === 'string') trimmed = unquoted.trim();
      } catch {
        trimmed = trimmed.slice(1, -1).trim();
      }
    }
    if (isAbsolute(trimmed) && !trimmed.includes('/.gemini/antigravity/') && !trimmed.startsWith('/dev/')) {
      out.add(trimmed);
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectCandidatePaths(item, out, depth + 1);
    return;
  }
  if (typeof value === 'object') {
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (/(path|cwd|dir|file|root|workspace|uri)/i.test(key)) {
        if (typeof item === 'string' && item.startsWith('file://')) {
          try { collectCandidatePaths(decodeURIComponent(new URL(item).pathname), out, depth + 1); } catch { /* 忽略非法 URI */ }
        } else {
          collectCandidatePaths(item, out, depth + 1);
        }
      } else if (key === 'arguments' || key === 'args' || key === 'input') {
        collectCandidatePaths(item, out, depth + 1);
      }
    }
  }
}

function resolveDominantProject(rawPaths: Iterable<string>, fallback: string): { project: string; projectPaths: string[] } {
  const counts = new Map<string, number>();
  for (const raw of rawPaths) {
    let dir = (() => {
      const st = safeStat(raw);
      if (st?.isDirectory()) return raw;
      if (st?.isFile()) return dirname(raw);
      return /\.[a-z0-9]{1,8}$/i.test(basename(raw)) ? dirname(raw) : raw;
    })();
    while (dir && dirname(dir) !== dir && !existsSync(dir)) dir = dirname(dir);
    const root = resolveProjectRoot(dir);
    if (!root) continue;
    counts.set(root, (counts.get(root) ?? 0) + 1);
  }
  if (!counts.size) return { project: fallback, projectPaths: [] };
  const ranked = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  return { project: projectOf(ranked[0]![0]), projectPaths: ranked.map(([path]) => path) };
}

function extractUsageNumbers(usage: Record<string, unknown> | undefined): Counts | null {
  if (!usage || typeof usage !== 'object') return null;
  const num = (...keys: string[]) => {
    for (const key of keys) {
      const value = usage[key];
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value;
    }
    return 0;
  };
  const cacheObj = (typeof usage.cache === 'object' && usage.cache !== null ? usage.cache : {}) as Record<string, unknown>;
  const cacheRead = num('cache_read_input_tokens', 'cache_read_tokens', 'cached_input_tokens', 'cached_tokens', 'cached', 'cacheRead', 'cacheReads', 'cachedContentTokenCount')
    || (typeof cacheObj.read === 'number' ? cacheObj.read : 0);
  const cacheWrite = num('cache_creation_input_tokens', 'cache_write_input_tokens', 'cache_write_tokens', 'cacheWrite', 'cacheWrites')
    || (typeof cacheObj.write === 'number' ? cacheObj.write : 0);
  const rawInput = num('input_tokens', 'prompt_tokens', 'input', 'tokensIn', 'promptTokenCount');
  // OpenAI/Gemini/Kimi 的 prompt_tokens / input 常含 cached，避免重复计算
  const subtractCached = ('prompt_tokens' in usage || 'promptTokenCount' in usage || 'cached' in usage) && !('cache_read_input_tokens' in usage);
  const input = subtractCached ? Math.max(0, rawInput - cacheRead) : rawInput;
  const output = num('output_tokens', 'completion_tokens', 'output', 'tokensOut', 'candidatesTokenCount')
    + num('reasoning', 'reasoning_tokens', 'thoughts', 'thinking_tokens', 'thoughtsTokenCount')
    + num('tool', 'tool_tokens');
  if (input + output + cacheRead + cacheWrite <= 0) return null;
  return { input, output, cacheRead, cacheWrite };
}

// ============================================================
// 1. Antigravity (~/.gemini/antigravity/brain/<id>/.system_generated/logs/transcript.jsonl)
// ============================================================

export function discoverAntigravity(home: string, since: Date): FileGroup[] {
  const root = join(home, '.gemini/antigravity/brain');
  if (!existsSync(root)) return [];
  const result: FileGroup[] = [];
  let dirs;
  try { dirs = readdirSync(root, { withFileTypes: true }); } catch { return result; }
  for (const entry of dirs) {
    if (!entry.isDirectory()) continue;
    const file = join(root, entry.name, '.system_generated/logs/transcript.jsonl');
    const st = safeStat(file);
    if (!st || st.mtimeMs < since.getTime()) continue;
    result.push({
      key: `antigravity:${entry.name}`,
      tool: 'antigravity',
      files: [file],
      signature: signatureOfFiles([file]),
    });
  }
  return result.sort((a, b) => a.key.localeCompare(b.key));
}

export async function parseAntigravityGroup(group: FileGroup, issue: () => void = () => {}): Promise<SessionAggregate | null> {
  const externalId = clipId(group.key.slice('antigravity:'.length));
  const buckets = new Map<string, Counts>();
  const times: string[] = [];
  const rawPaths = new Set<string>();
  let prompt: string | null = null;
  let userTextForFilter = '';
  let turns = 0;

  for (const file of group.files) {
    await eachRow(file, row => {
      const ts = isoFrom(row.created_at ?? row.timestamp);
      if (ts) times.push(ts);
      const type = String(row.type ?? '');
      if (type === 'USER_INPUT') {
        const rawText = textOf(row.content);
        const unwrapped = rawText ? (/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i.exec(rawText)?.[1] ?? rawText) : null;
        if (unwrapped && !isNoise(unwrapped)) {
          turns += 1;
          prompt ??= promptOf(unwrapped);
          userTextForFilter = appendFilterText(userTextForFilter, unwrapped);
        }
      }
      if (Array.isArray(row.tool_calls)) collectCandidatePaths(row.tool_calls, rawPaths);
      if (type === 'PLANNER_RESPONSE' && ts) {
        const input = typeof row.input_tokens === 'number' ? row.input_tokens : 0;
        const output = (typeof row.output_tokens === 'number' ? row.output_tokens : 0)
          + (typeof row.thinking_tokens === 'number' ? row.thinking_tokens : 0);
        const cacheRead = typeof row.cache_read_tokens === 'number' ? row.cache_read_tokens : 0;
        const cacheWrite = typeof row.cache_write_tokens === 'number' ? row.cache_write_tokens : 0;
        if (input + output + cacheRead + cacheWrite > 0) {
          add(buckets, clipModel(row.model, 'gemini'), ts, { input, output, cacheRead, cacheWrite });
        }
      }
    }, issue);
  }
  const range = bounds(times);
  if (!range || buckets.size === 0) return null;
  const { project, projectPaths } = resolveDominantProject(rawPaths, 'Antigravity');
  return {
    tool: 'antigravity', externalId, parentExternalId: null, project, projectPaths,
    promptSummary: prompt, userTextForFilter, turns, ...range, buckets: rounded(buckets),
  };
}

// ============================================================
// 2. Gemini CLI (~/.gemini/tmp/<project>/chats/*.json)
// ============================================================

export function discoverGeminiCli(home: string, since: Date): FileGroup[] {
  const root = join(home, '.gemini/tmp');
  if (!existsSync(root)) return [];
  const result: FileGroup[] = [];
  let projects;
  try { projects = readdirSync(root, { withFileTypes: true }); } catch { return result; }
  for (const project of projects) {
    if (!project.isDirectory()) continue;
    const chatsDir = join(root, project.name, 'chats');
    if (!existsSync(chatsDir)) continue;
    for (const file of walkMatching(chatsDir, name => /\.(json|jsonl)$/.test(name), [], 2)) {
      const st = safeStat(file);
      if (!st || st.mtimeMs < since.getTime()) continue;
      const stem = basename(file).replace(/\.(json|jsonl)$/, '');
      result.push({
        key: `gemini_cli:${project.name}:${stem}`,
        tool: 'gemini_cli',
        files: [file],
        signature: signatureOfFiles([file]),
      });
    }
  }
  return result.sort((a, b) => a.key.localeCompare(b.key));
}

export async function parseGeminiCliGroup(group: FileGroup, issue: () => void = () => {}): Promise<SessionAggregate | null> {
  const file = group.files[0];
  if (!file) return null;
  const projectDir = dirname(dirname(file));
  const projectRoot = readProjectRootFile(projectDir);
  const buckets = new Map<string, Counts>();
  const times: string[] = [];
  let externalId = clipId(group.key.slice('gemini_cli:'.length));
  let prompt: string | null = null;
  let userTextForFilter = '';
  let turns = 0;

  const seenMsgIds = new Set<string>();
  const visitMessage = (row: Record<string, unknown>, fallbackTs?: unknown) => {
    if (typeof row.id === 'string' && row.id) {
      if (seenMsgIds.has(row.id)) return;
      seenMsgIds.add(row.id);
    }
    const ts = isoFrom(row.timestamp ?? fallbackTs);
    if (ts) times.push(ts);
    const role = String(row.type ?? row.role ?? '');
    if (role === 'user') {
      const content = row.content ?? (row.message as { content?: unknown } | undefined)?.content;
      const text = textOf(content);
      if (text && !isNoise(text)) {
        turns += 1;
        prompt ??= promptOf(text);
        userTextForFilter = appendFilterText(userTextForFilter, text);
      }
    } else if (ts) {
      const counts = extractUsageNumbers((row.tokens ?? row.usageMetadata ?? row.usage) as Record<string, unknown> | undefined);
      if (counts) add(buckets, clipModel(row.model, 'gemini'), ts, counts);
    }
  };

  if (file.endsWith('.json')) {
    const data = readJsonSafe<Record<string, unknown>>(file);
    if (!data || typeof data !== 'object') { issue(); return null; }
    if (typeof data.sessionId === 'string' && data.sessionId) externalId = clipId(data.sessionId);
    for (const t of [data.startTime, data.lastUpdated]) {
      const ts = isoFrom(t);
      if (ts) times.push(ts);
    }
    const messages = Array.isArray(data.messages) ? data.messages : [];
    for (const msg of messages) {
      if (msg && typeof msg === 'object') visitMessage(msg as Record<string, unknown>, data.lastUpdated ?? data.startTime);
    }
  } else {
    let latestMessages: Record<string, unknown>[] = [];
    let fallbackTs: unknown = null;
    await eachRow(file, row => {
      if (typeof row.sessionId === 'string' && row.sessionId) externalId = clipId(row.sessionId);
      for (const t of [row.startTime, row.lastUpdated]) {
        const ts = isoFrom(t);
        if (ts) { times.push(ts); fallbackTs = ts; }
      }
      const set = row.$set as { messages?: unknown; lastUpdated?: unknown } | undefined;
      if (set && typeof set === 'object') {
        const ts = isoFrom(set.lastUpdated);
        if (ts) { times.push(ts); fallbackTs = ts; }
        if (Array.isArray(set.messages)) {
          latestMessages = set.messages.filter((m): m is Record<string, unknown> => Boolean(m) && typeof m === 'object');
        }
        return;
      }
      if ('type' in row || 'role' in row) visitMessage(row, fallbackTs);
    }, issue);
    for (const msg of latestMessages) visitMessage(msg, fallbackTs);
  }

  const range = bounds(times);
  if (!range || buckets.size === 0) return null;
  const project = projectRoot ? projectOf(projectRoot) : projectOf(basename(projectDir));
  return {
    tool: 'gemini_cli', externalId, parentExternalId: null, project,
    projectPaths: projectRoot ? [projectRoot] : [],
    promptSummary: prompt, userTextForFilter, turns, ...range, buckets: rounded(buckets),
  };
}

// ============================================================
// 3. Cursor (state.vscdb -> cursorDiskKV composerData / bubbleId)
// ============================================================

export function discoverCursor(home: string, since: Date): FileGroup[] {
  const candidates = [
    join(home, 'Library/Application Support/Cursor/User/globalStorage/state.vscdb'),
    join(home, '.config/Cursor/User/globalStorage/state.vscdb'),
    join(home, 'AppData/Roaming/Cursor/User/globalStorage/state.vscdb'),
  ];
  const result: FileGroup[] = [];
  for (const file of candidates) {
    if (!existsSync(file)) continue;
    const { mtimeMs, signature } = signatureWithWal([file]);
    if (mtimeMs < since.getTime()) continue;
    result.push({
      key: `cursor:${file}`,
      tool: 'cursor',
      files: [file],
      signature,
    });
  }
  return result;
}

export function parseCursorGroup(group: FileGroup, since?: Date): SessionAggregate[] {
  const file = group.files[0];
  if (!file) return [];
  const db = openSqliteReadOnly(file);
  if (!db) return [];
  const sinceMs = since?.getTime() ?? 0;
  try {
    const hasKv = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='cursorDiskKV'").get();
    if (!hasKv) return [];
    const composers = new Map<string, {
      name: string | null;
      model: string;
      createdAt: number | null;
      updatedAt: number | null;
      paths: Set<string>;
      turns: number;
      prompt: string | null;
      userText: string;
      times: string[];
      buckets: Map<string, Counts>;
    }>();

    const getComposer = (id: string) => {
      let entry = composers.get(id);
      if (!entry) {
        entry = { name: null, model: 'cursor', createdAt: null, updatedAt: null, paths: new Set(), turns: 0, prompt: null, userText: '', times: [], buckets: new Map() };
        composers.set(id, entry);
      }
      return entry;
    };

    const composerRows = db.prepare("SELECT key, value FROM cursorDiskKV WHERE key LIKE 'composerData:%' AND value IS NOT NULL").all() as { key: string; value: string }[];
    for (const row of composerRows) {
      const id = row.key.slice('composerData:'.length);
      if (!id) continue;
      let data: Record<string, unknown>;
      try { data = JSON.parse(row.value) as Record<string, unknown>; } catch { continue; }
      if (!data || typeof data !== 'object') continue;
      const entry = getComposer(id);
      if (typeof data.name === 'string' && data.name.trim()) entry.name = data.name.trim();
      const createdTs = isoFrom(data.createdAt);
      const updatedTs = isoFrom(data.lastUpdatedAt ?? data.updatedAt);
      if (createdTs) { entry.createdAt = Date.parse(createdTs); entry.times.push(createdTs); }
      if (updatedTs) { entry.updatedAt = Date.parse(updatedTs); entry.times.push(updatedTs); }
      const modelConfig = data.modelConfig as { modelName?: string } | undefined;
      if (modelConfig?.modelName) entry.model = clipModel(modelConfig.modelName, 'cursor');
      collectCandidatePaths(data, entry.paths);
    }

    const bubbleRows = db.prepare("SELECT key, value FROM cursorDiskKV WHERE key LIKE 'bubbleId:%' AND value IS NOT NULL").all() as { key: string; value: string }[];
    for (const row of bubbleRows) {
      const rest = row.key.slice('bubbleId:'.length);
      const sepIdx = rest.indexOf(':');
      if (sepIdx <= 0) continue;
      const composerId = rest.slice(0, sepIdx);
      let data: Record<string, unknown>;
      try { data = JSON.parse(row.value) as Record<string, unknown>; } catch { continue; }
      if (!data || typeof data !== 'object') continue;
      const entry = getComposer(composerId);
      const ts = isoFrom(data.createdAt ?? (data.timingInfo as { clientRpcSendTime?: number } | undefined)?.clientRpcSendTime)
        ?? (entry.updatedAt ? new Date(entry.updatedAt).toISOString() : entry.createdAt ? new Date(entry.createdAt).toISOString() : null);
      if (ts) entry.times.push(ts);
      collectCandidatePaths(data, entry.paths);

      if (data.type === 1) {
        const text = typeof data.text === 'string' ? data.text : typeof data.rawText === 'string' ? data.rawText : null;
        if (text && !isNoise(text)) {
          entry.turns += 1;
          entry.prompt ??= promptOf(text);
          entry.userText = appendFilterText(entry.userText, text);
        }
      } else if (ts) {
        const tokenCount = data.tokenCount as { inputTokens?: number; outputTokens?: number; cacheReadTokens?: number; cacheWriteTokens?: number } | undefined;
        if (tokenCount && typeof tokenCount === 'object') {
          const input = typeof tokenCount.inputTokens === 'number' ? tokenCount.inputTokens : 0;
          const output = typeof tokenCount.outputTokens === 'number' ? tokenCount.outputTokens : 0;
          const cacheRead = typeof tokenCount.cacheReadTokens === 'number' ? tokenCount.cacheReadTokens : 0;
          const cacheWrite = typeof tokenCount.cacheWriteTokens === 'number' ? tokenCount.cacheWriteTokens : 0;
          if (input + output + cacheRead + cacheWrite > 0) {
            const modelInfo = data.modelInfo as { modelName?: string } | undefined;
            const model = clipModel(modelInfo?.modelName ?? data.modelType ?? entry.model, 'cursor');
            add(entry.buckets, model, ts, { input, output, cacheRead, cacheWrite });
          }
        }
      }
    }

    const sessions: SessionAggregate[] = [];
    for (const [id, entry] of composers.entries()) {
      if (entry.buckets.size === 0) continue;
      const range = bounds(entry.times);
      if (!range) continue;
      if (sinceMs > 0 && Date.parse(range.endedAt) < sinceMs) continue;
      const { project, projectPaths } = resolveDominantProject(entry.paths, 'Cursor');
      const prompt = entry.prompt ?? (entry.name ? promptOf(entry.name) : null);
      const userTextForFilter = entry.userText || entry.name || '';
      sessions.push({
        tool: 'cursor', externalId: clipId(id), parentExternalId: null, project, projectPaths,
        promptSummary: prompt, userTextForFilter, turns: Math.max(entry.turns, prompt ? 1 : 0),
        ...range, buckets: rounded(entry.buckets),
      });
    }
    return sessions;
  } catch {
    return [];
  } finally {
    db.close();
  }
}

// ============================================================
// 4. WorkBuddy (~/.workbuddy/workbuddy.db & ~/.workbuddy-ai/workbuddy.db)
// ============================================================

export function discoverWorkBuddy(home: string, since: Date): FileGroup[] {
  const candidates = [
    join(home, '.workbuddy/workbuddy.db'),
    join(home, '.workbuddy-ai/workbuddy.db'),
    join(home, 'AppData/Roaming/WorkBuddy/workbuddy.db'),
  ];
  const result: FileGroup[] = [];
  for (const file of candidates) {
    if (!existsSync(file)) continue;
    const { mtimeMs, signature } = signatureWithWal([file]);
    if (mtimeMs < since.getTime()) continue;
    result.push({
      key: `workbuddy:${file}`,
      tool: 'workbuddy',
      files: [file],
      signature,
    });
  }
  return result;
}

export function parseWorkBuddyGroup(group: FileGroup, since?: Date): SessionAggregate[] {
  const file = group.files[0];
  if (!file) return [];
  const db = openSqliteReadOnly(file);
  if (!db) return [];
  const sinceMs = since?.getTime() ?? 0;
  try {
    const tables = new Set(
      (db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]).map(row => row.name),
    );
    if (!tables.has('sessions') || !tables.has('session_usage')) return [];
    const sessionCols = new Set(
      (db.prepare("PRAGMA table_info('sessions')").all() as { name: string }[]).map(row => row.name),
    );
    const modelCol = sessionCols.has('model') ? 's.model' : 'NULL AS model';
    const lastActCol = sessionCols.has('last_activity_at') ? 's.last_activity_at' : 's.updated_at AS last_activity_at';
    const rows = db.prepare(`
      SELECT s.id, s.cwd, s.title, s.custom_title, ${modelCol}, s.created_at, s.updated_at, ${lastActCol},
             u.used, u.updated_at AS usage_updated_at, u.credit_json
        FROM sessions s
        JOIN session_usage u ON u.session_id = s.id
       WHERE u.used > 0 AND u.updated_at >= ?
    `).all(sinceMs) as {
      id: string; cwd: string | null; title: string | null; custom_title: string | null; model: string | null;
      created_at: number | null; updated_at: number | null; last_activity_at: number | null;
      used: number; usage_updated_at: number; credit_json: string | null;
    }[];

    const sessions: SessionAggregate[] = [];
    for (const row of rows) {
      const times = [row.created_at, row.updated_at, row.last_activity_at, row.usage_updated_at]
        .map(isoFrom).filter((v): v is string => Boolean(v));
      const range = bounds(times);
      const bucketTs = isoFrom(row.usage_updated_at) ?? range?.endedAt;
      if (!range || !bucketTs || !Number.isFinite(row.used) || row.used <= 0) continue;
      let turns = 1;
      if (row.credit_json) {
        try {
          const parsed = JSON.parse(row.credit_json) as Record<string, unknown>;
          if (parsed && typeof parsed === 'object') turns = Math.max(1, Object.keys(parsed).length);
        } catch { /* 保留默认轮次 */ }
      }
      const rawTitle = (row.custom_title || row.title || '').trim();
      const prompt = rawTitle ? promptOf(rawTitle) : null;
      const buckets = new Map<string, Counts>();
      add(buckets, clipModel(row.model, 'workbuddy'), bucketTs, { input: Math.round(row.used), output: 0, cacheRead: 0, cacheWrite: 0 });
      const projectPaths = row.cwd && isAbsolute(row.cwd) ? [row.cwd] : [];
      sessions.push({
        tool: 'workbuddy',
        externalId: clipId(row.id),
        parentExternalId: null,
        project: row.cwd ? projectOf(row.cwd) : 'WorkBuddy',
        projectPaths,
        promptSummary: prompt,
        userTextForFilter: rawTitle,
        turns,
        ...range,
        buckets: rounded(buckets),
      });
    }
    return sessions;
  } catch {
    return [];
  } finally {
    db.close();
  }
}

// ============================================================
// 5. OpenCode (~/.local/share/opencode/storage/{session,message})
// ============================================================

export function discoverOpenCode(home: string, since: Date): FileGroup[] {
  const roots = [
    join(home, '.local/share/opencode/storage'),
    join(home, '.opencode/storage'),
    join(home, 'AppData/Local/opencode/storage'),
  ];
  const result: FileGroup[] = [];
  for (const storage of roots) {
    const sessionRoot = join(storage, 'session');
    if (!existsSync(sessionRoot)) continue;
    const messageRoot = join(storage, 'message');
    for (const sessionFile of walkMatching(sessionRoot, name => name.endsWith('.json'), [], 3)) {
      const sessionId = basename(sessionFile, '.json');
      const msgDir = join(messageRoot, sessionId);
      const msgFiles = existsSync(msgDir) ? walkMatching(msgDir, name => name.endsWith('.json'), [], 1) : [];
      const files = [sessionFile, ...msgFiles].sort();
      if (!files.some(file => (safeStat(file)?.mtimeMs ?? 0) >= since.getTime())) continue;
      result.push({
        key: `opencode:${sessionId}`,
        tool: 'opencode',
        files,
        signature: signatureOfFiles(files),
      });
    }
  }
  return result.sort((a, b) => a.key.localeCompare(b.key));
}

export function parseOpenCodeGroup(group: FileGroup, issue: () => void = () => {}): SessionAggregate | null {
  const sessionFile = group.files.find(file => file.includes('/session/') || file.includes('\\session\\'));
  const sessionMeta = sessionFile ? readJsonSafe<Record<string, unknown>>(sessionFile) : null;
  if (sessionFile && !sessionMeta) issue();
  const externalId = clipId(typeof sessionMeta?.id === 'string' ? sessionMeta.id : group.key.slice('opencode:'.length));
  const parentExternalId = typeof sessionMeta?.parentID === 'string' && sessionMeta.parentID ? clipId(sessionMeta.parentID) : null;
  const directory = typeof sessionMeta?.directory === 'string' && isAbsolute(sessionMeta.directory) ? sessionMeta.directory : null;
  const title = typeof sessionMeta?.title === 'string' ? sessionMeta.title.trim() : '';

  const times: string[] = [];
  const metaTime = sessionMeta?.time as { created?: number; updated?: number } | undefined;
  for (const t of [metaTime?.created, metaTime?.updated]) {
    const ts = isoFrom(t);
    if (ts) times.push(ts);
  }
  const buckets = new Map<string, Counts>();
  let turns = 0;

  for (const file of group.files) {
    if (file === sessionFile) continue;
    const msg = readJsonSafe<Record<string, unknown>>(file);
    if (!msg) { issue(); continue; }
    const msgTime = msg.time as { created?: number; completed?: number } | undefined;
    const ts = isoFrom(msgTime?.completed ?? msgTime?.created ?? metaTime?.updated ?? metaTime?.created);
    if (ts) times.push(ts);
    if (msg.role === 'user') turns += 1;
    if (msg.role === 'assistant' && ts) {
      const counts = extractUsageNumbers(msg.tokens as Record<string, unknown> | undefined);
      if (counts) add(buckets, clipModel(msg.modelID ?? msg.model, 'opencode'), ts, counts);
    }
  }
  const range = bounds(times);
  if (!range || buckets.size === 0) return null;
  const prompt = title ? promptOf(title) : null;
  return {
    tool: 'opencode', externalId, parentExternalId,
    project: directory ? projectOf(directory) : 'OpenCode',
    projectPaths: directory ? [directory] : [],
    promptSummary: prompt, userTextForFilter: title,
    turns: Math.max(turns, prompt ? 1 : 0), ...range, buckets: rounded(buckets),
  };
}

// ============================================================
// 6. Cline (~/.cline/data/tasks & IDE globalStorage/saoudrizwan.claude-dev)
// ============================================================

function discoverClineFamily(home: string, since: Date, tool: 'cline' | 'roo_code'): FileGroup[] {
  const extId = tool === 'cline' ? 'saoudrizwan.claude-dev' : 'rooveterinaryinc.roo-cline';
  const taskRoots = [
    join(home, tool === 'cline' ? '.cline/data/tasks' : '.roo/data/tasks'),
    ...['Code', 'Cursor', 'Windsurf', 'Trae'].flatMap(ide => [
      join(home, 'Library/Application Support', ide, 'User/globalStorage', extId, 'tasks'),
      join(home, '.config', ide, 'User/globalStorage', extId, 'tasks'),
      join(home, 'AppData/Roaming', ide, 'User/globalStorage', extId, 'tasks'),
    ]),
  ];
  const result: FileGroup[] = [];
  const seen = new Set<string>();
  for (const root of taskRoots) {
    if (!existsSync(root)) continue;
    let dirs;
    try { dirs = readdirSync(root, { withFileTypes: true }); } catch { continue; }
    for (const entry of dirs) {
      if (!entry.isDirectory()) continue;
      const taskDir = join(root, entry.name);
      const uiFile = join(taskDir, 'ui_messages.json');
      if (!existsSync(uiFile)) continue;
      const metaFile = join(taskDir, 'task_metadata.json');
      const files = [uiFile, ...(existsSync(metaFile) ? [metaFile] : [])];
      if (!files.some(file => (safeStat(file)?.mtimeMs ?? 0) >= since.getTime())) continue;
      const key = `${tool}:${entry.name}`;
      if (seen.has(key)) continue;
      seen.add(key);
      result.push({ key, tool, files, signature: signatureOfFiles(files) });
    }
  }
  return result.sort((a, b) => a.key.localeCompare(b.key));
}

export function discoverCline(home: string, since: Date): FileGroup[] {
  return discoverClineFamily(home, since, 'cline');
}

export function discoverRooCode(home: string, since: Date): FileGroup[] {
  return discoverClineFamily(home, since, 'roo_code');
}

export function parseClineGroup(group: FileGroup, issue: () => void = () => {}): SessionAggregate | null {
  const tool = group.tool === 'roo_code' ? 'roo_code' : 'cline';
  const uiFile = group.files.find(file => basename(file) === 'ui_messages.json');
  if (!uiFile) return null;
  const messages = readJsonSafe<unknown[]>(uiFile);
  if (!Array.isArray(messages)) { issue(); return null; }
  const metaFile = group.files.find(file => basename(file) === 'task_metadata.json');
  const meta = metaFile ? readJsonSafe<Record<string, unknown>>(metaFile) : null;
  const defaultModel = clipModel((meta?.model_usage as { model_id?: string }[] | undefined)?.[0]?.model_id ?? meta?.model, tool);

  const buckets = new Map<string, Counts>();
  const times: string[] = [];
  const rawPaths = new Set<string>();
  let prompt: string | null = null;
  let userTextForFilter = '';
  let turns = 0;

  for (const item of messages) {
    if (!item || typeof item !== 'object') continue;
    const msg = item as Record<string, unknown>;
    const ts = isoFrom(msg.ts ?? msg.timestamp);
    if (ts) times.push(ts);
    if (msg.say === 'task' && typeof msg.text === 'string' && !isNoise(msg.text)) {
      turns += 1;
      prompt ??= promptOf(msg.text);
      userTextForFilter = appendFilterText(userTextForFilter, msg.text);
    }
    if (msg.say === 'api_req_started' && typeof msg.text === 'string' && ts) {
      let req: Record<string, unknown>;
      try { req = JSON.parse(msg.text) as Record<string, unknown>; } catch { continue; }
      if (typeof req.request === 'string') {
        const match = /<task>\s*([\s\S]*?)\s*<\/task>/i.exec(req.request);
        const taskText = match?.[1]?.trim();
        if (taskText && !isNoise(taskText)) {
          if (turns === 0) turns = 1;
          prompt ??= promptOf(taskText);
          userTextForFilter = appendFilterText(userTextForFilter, taskText);
        }
        const cwdMatch = /Current Working Directory \(([^)]+)\)/i.exec(req.request);
        if (cwdMatch?.[1] && isAbsolute(cwdMatch[1])) rawPaths.add(cwdMatch[1]);
      }
      const counts = extractUsageNumbers(req);
      if (counts) add(buckets, clipModel(req.model ?? req.modelId, defaultModel), ts, counts);
    }
  }
  const range = bounds(times);
  if (!range || buckets.size === 0) return null;
  const { project, projectPaths } = resolveDominantProject(rawPaths, tool === 'roo_code' ? 'Roo Code' : 'Cline');
  return {
    tool, externalId: clipId(group.key.slice(`${tool}:`.length)), parentExternalId: null,
    project, projectPaths, promptSummary: prompt, userTextForFilter, turns, ...range, buckets: rounded(buckets),
  };
}

// ============================================================
// 7. Qwen Code (~/.qwen/projects/<cwd>/chats/*.jsonl & ~/.qwen/tmp/<proj>/chats/*.json)
// ============================================================

export function discoverQwenCode(home: string, since: Date): FileGroup[] {
  const result: FileGroup[] = [];
  const roots = [join(home, '.qwen/projects'), join(home, '.qwen/tmp')];
  for (const root of roots) {
    if (!existsSync(root)) continue;
    for (const file of walkMatching(root, name => /\.(json|jsonl)$/.test(name), [], 4)) {
      if (!file.includes('/chats/') && !file.includes('\\chats\\')) continue;
      const st = safeStat(file);
      if (!st || st.mtimeMs < since.getTime()) continue;
      const stem = basename(file).replace(/\.(json|jsonl)$/, '');
      result.push({
        key: `qwen_code:${stem}`,
        tool: 'qwen_code',
        files: [file],
        signature: signatureOfFiles([file]),
      });
    }
  }
  return result.sort((a, b) => a.key.localeCompare(b.key));
}

export async function parseQwenCodeGroup(group: FileGroup, issue: () => void = () => {}): Promise<SessionAggregate | null> {
  const file = group.files[0];
  if (!file) return null;
  const externalId = clipId(group.key.slice('qwen_code:'.length));
  const buckets = new Map<string, Counts>();
  const times: string[] = [];
  const rawPaths = new Set<string>();
  const projectRoot = readProjectRootFile(dirname(dirname(file)));
  if (projectRoot) rawPaths.add(projectRoot);
  let prompt: string | null = null;
  let userTextForFilter = '';
  let turns = 0;

  if (file.endsWith('.json')) {
    const data = readJsonSafe<Record<string, unknown>>(file);
    if (!data) { issue(); return null; }
    const messages = Array.isArray(data.messages) ? data.messages : [];
    for (const item of messages) {
      if (!item || typeof item !== 'object') continue;
      const row = item as Record<string, unknown>;
      const ts = isoFrom(row.timestamp ?? data.lastUpdated ?? data.startTime);
      if (ts) times.push(ts);
      const role = String(row.type ?? row.role ?? '');
      if (role === 'user') {
        const text = textOf(row.content);
        if (text && !isNoise(text)) {
          turns += 1;
          prompt ??= promptOf(text);
          userTextForFilter = appendFilterText(userTextForFilter, text);
        }
      } else if (ts) {
        const counts = extractUsageNumbers((row.tokens ?? row.usageMetadata ?? row.usage) as Record<string, unknown> | undefined);
        if (counts) add(buckets, clipModel(row.model, 'qwen-coder'), ts, counts);
      }
    }
  } else {
    await eachRow(file, row => {
      const ts = isoFrom(row.timestamp);
      if (ts) times.push(ts);
      if (typeof row.cwd === 'string' && isAbsolute(row.cwd)) rawPaths.add(row.cwd);
      const role = String(row.type ?? row.role ?? '');
      const message = row.message as { content?: unknown; model?: string; usage?: Record<string, unknown> } | undefined;
      if (role === 'user') {
        const text = textOf(message?.content ?? row.content);
        if (text && !isNoise(text)) {
          turns += 1;
          prompt ??= promptOf(text);
          userTextForFilter = appendFilterText(userTextForFilter, text);
        }
      } else if (ts) {
        const counts = extractUsageNumbers((row.usage ?? message?.usage ?? row.usageMetadata ?? row.tokens) as Record<string, unknown> | undefined);
        if (counts) add(buckets, clipModel(row.model ?? message?.model, 'qwen-coder'), ts, counts);
      }
    }, issue);
  }
  const range = bounds(times);
  if (!range || buckets.size === 0) return null;
  const { project, projectPaths } = resolveDominantProject(rawPaths, 'Qwen Code');
  return {
    tool: 'qwen_code', externalId, parentExternalId: null, project, projectPaths,
    promptSummary: prompt, userTextForFilter, turns, ...range, buckets: rounded(buckets),
  };
}

// ============================================================
// 8. Kimi Code (~/.kimi-code/sessions & ~/.kimi/sessions)
// ============================================================

export function discoverKimiCode(home: string, since: Date): FileGroup[] {
  const roots = [join(home, '.kimi-code/sessions'), join(home, '.kimi/sessions')];
  const result: FileGroup[] = [];
  for (const root of roots) {
    if (!existsSync(root)) continue;
    for (const file of walkMatching(root, name => name === 'wire.jsonl' || name === 'context.jsonl', [], 5)) {
      const st = safeStat(file);
      if (!st || st.mtimeMs < since.getTime()) continue;
      // 向上查找 session_* 目录的 state.json
      let cursor = dirname(file);
      let stateFile: string | null = null;
      for (let i = 0; i < 3 && cursor.startsWith(root); i++) {
        const candidate = join(cursor, 'state.json');
        if (existsSync(candidate)) { stateFile = candidate; break; }
        cursor = dirname(cursor);
      }
      const sessionId = basename(stateFile ? dirname(stateFile) : dirname(file)).replace(/^session_/, '');
      const files = stateFile ? [file, stateFile].sort() : [file];
      result.push({
        key: `kimi_code:${sessionId}`,
        tool: 'kimi_code',
        files,
        signature: signatureOfFiles(files),
      });
    }
  }
  return result.sort((a, b) => a.key.localeCompare(b.key));
}

export async function parseKimiCodeGroup(group: FileGroup, issue: () => void = () => {}): Promise<SessionAggregate | null> {
  const stateFile = group.files.find(file => basename(file) === 'state.json');
  const state = stateFile ? readJsonSafe<Record<string, unknown>>(stateFile) : null;
  const externalId = clipId(typeof state?.id === 'string' && state.id ? state.id : group.key.slice('kimi_code:'.length));
  const defaultModel = clipModel(state?.model, 'kimi');
  const rawPaths = new Set<string>();
  const stateCwd = state?.work_dir ?? state?.cwd ?? state?.directory;
  if (typeof stateCwd === 'string' && isAbsolute(stateCwd)) rawPaths.add(stateCwd);
  const title = typeof state?.title === 'string' ? state.title.trim() : '';

  const buckets = new Map<string, Counts>();
  const times: string[] = [];
  let prompt: string | null = title ? promptOf(title) : null;
  let userTextForFilter = title;
  let turns = 0;

  for (const file of group.files) {
    if (file === stateFile) continue;
    await eachRow(file, row => {
      const ts = isoFrom(row.timestamp ?? row.created_at ?? (row.payload as { timestamp?: unknown } | undefined)?.timestamp);
      if (ts) times.push(ts);
      const role = String(row.type ?? row.role ?? (row.payload as { type?: string } | undefined)?.type ?? '');
      if (role === 'user' || role === 'user_input' || role === 'TurnBegin') {
        const payload = row.payload as { content?: unknown; user_input?: unknown } | undefined;
        const text = textOf(row.content ?? payload?.content ?? payload?.user_input);
        if (text && !isNoise(text)) {
          turns += 1;
          prompt ??= promptOf(text);
          userTextForFilter = appendFilterText(userTextForFilter, text);
        }
      }
      if (ts) {
        const payload = row.payload as { usage?: Record<string, unknown>; token_usage?: Record<string, unknown>; model?: string } | undefined;
        const usage = (row.usage ?? row.token_usage ?? payload?.usage ?? payload?.token_usage) as Record<string, unknown> | undefined;
        const counts = extractUsageNumbers(usage);
        if (counts) add(buckets, clipModel(row.model ?? payload?.model, defaultModel), ts, counts);
      }
    }, issue);
  }
  const range = bounds(times);
  if (!range || buckets.size === 0) return null;
  const { project, projectPaths } = resolveDominantProject(rawPaths, 'Kimi Code');
  return {
    tool: 'kimi_code', externalId, parentExternalId: null, project, projectPaths,
    promptSummary: prompt, userTextForFilter, turns: Math.max(turns, prompt ? 1 : 0),
    ...range, buckets: rounded(buckets),
  };
}

// ============================================================
// 9. Windsurf (~/.codeium/windsurf & Windsurf/User/globalStorage/state.vscdb)
// ============================================================

export function discoverWindsurf(home: string, since: Date): FileGroup[] {
  const result: FileGroup[] = [];
  const dbs = [
    join(home, 'Library/Application Support/Windsurf/User/globalStorage/state.vscdb'),
    join(home, '.config/Windsurf/User/globalStorage/state.vscdb'),
    join(home, 'AppData/Roaming/Windsurf/User/globalStorage/state.vscdb'),
  ];
  for (const file of dbs) {
    if (!existsSync(file)) continue;
    const { mtimeMs, signature } = signatureWithWal([file]);
    if (mtimeMs < since.getTime()) continue;
    result.push({ key: `windsurf:db:${file}`, tool: 'windsurf', files: [file], signature });
  }
  const cascadeDir = join(home, '.codeium/windsurf/cascade');
  for (const file of walkMatching(cascadeDir, name => /\.(json|jsonl)$/.test(name), [], 2)) {
    const st = safeStat(file);
    if (!st || st.mtimeMs < since.getTime()) continue;
    result.push({ key: `windsurf:${basename(file).replace(/\.(json|jsonl)$/, '')}`, tool: 'windsurf', files: [file], signature: signatureOfFiles([file]) });
  }
  return result.sort((a, b) => a.key.localeCompare(b.key));
}

// ============================================================
// 10. Trae (Trae/User/globalStorage/state.vscdb & ~/.trae)
// ============================================================

export function discoverTrae(home: string, since: Date): FileGroup[] {
  const result: FileGroup[] = [];
  const dbs = [
    join(home, 'Library/Application Support/Trae/User/globalStorage/state.vscdb'),
    join(home, '.config/Trae/User/globalStorage/state.vscdb'),
    join(home, 'AppData/Roaming/Trae/User/globalStorage/state.vscdb'),
  ];
  for (const file of dbs) {
    if (!existsSync(file)) continue;
    const { mtimeMs, signature } = signatureWithWal([file]);
    if (mtimeMs < since.getTime()) continue;
    result.push({ key: `trae:db:${file}`, tool: 'trae', files: [file], signature });
  }
  const sessionsDir = join(home, '.trae/sessions');
  for (const file of walkMatching(sessionsDir, name => /\.(json|jsonl)$/.test(name), [], 3)) {
    const st = safeStat(file);
    if (!st || st.mtimeMs < since.getTime()) continue;
    result.push({ key: `trae:${basename(file).replace(/\.(json|jsonl)$/, '')}`, tool: 'trae', files: [file], signature: signatureOfFiles([file]) });
  }
  return result.sort((a, b) => a.key.localeCompare(b.key));
}

function parseVscdbItemTableSessions(group: FileGroup, tool: string, defaultLabel: string, since?: Date): SessionAggregate[] {
  const file = group.files[0];
  if (!file) return [];
  const db = openSqliteReadOnly(file);
  if (!db) return [];
  const sinceMs = since?.getTime() ?? 0;
  try {
    const hasTable = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='ItemTable'").get();
    if (!hasTable) return [];
    const rows = db.prepare(
      "SELECT key, value FROM ItemTable WHERE (key LIKE '%session%' OR key LIKE '%chat%' OR key LIKE '%cascade%' OR key LIKE '%usage%') AND value LIKE '%token%' LIMIT 200",
    ).all() as { key: string; value: string }[];
    const sessions: SessionAggregate[] = [];
    for (const row of rows) {
      let data: unknown;
      try { data = JSON.parse(row.value); } catch { continue; }
      const list = Array.isArray(data) ? data : (typeof data === 'object' && data !== null && Array.isArray((data as { sessions?: unknown[] }).sessions))
        ? (data as { sessions: unknown[] }).sessions : [data];
      for (const item of list) {
        if (!item || typeof item !== 'object') continue;
        const parsed = parseGenericJsonObject(item as Record<string, unknown>, tool, `${row.key.slice(0, 40)}`, defaultLabel, sinceMs);
        if (parsed) sessions.push(parsed);
      }
    }
    return sessions;
  } catch {
    return [];
  } finally {
    db.close();
  }
}

// ============================================================
// 11. GitHub Copilot (VS Code chatSessions + ~/.copilot/session-state)
// ============================================================

export function discoverGithubCopilot(home: string, since: Date): FileGroup[] {
  const result: FileGroup[] = [];
  const wsRoots = [
    join(home, 'Library/Application Support/Code/User/workspaceStorage'),
    join(home, '.config/Code/User/workspaceStorage'),
    join(home, 'AppData/Roaming/Code/User/workspaceStorage'),
  ];
  for (const root of wsRoots) {
    if (!existsSync(root)) continue;
    let dirs;
    try { dirs = readdirSync(root, { withFileTypes: true }); } catch { continue; }
    for (const entry of dirs) {
      if (!entry.isDirectory()) continue;
      const wsDir = join(root, entry.name);
      const chatDir = join(wsDir, 'chatSessions');
      if (!existsSync(chatDir)) continue;
      const wsMeta = join(wsDir, 'workspace.json');
      for (const file of walkMatching(chatDir, name => name.endsWith('.json'), [], 1)) {
        const st = safeStat(file);
        if (!st || st.mtimeMs < since.getTime()) continue;
        const files = existsSync(wsMeta) ? [file, wsMeta] : [file];
        result.push({
          key: `github_copilot:${basename(file, '.json')}`,
          tool: 'github_copilot',
          files,
          signature: signatureOfFiles(files),
        });
      }
    }
  }
  const copilotCli = join(home, '.copilot/session-state');
  for (const file of walkMatching(copilotCli, name => /\.(jsonl|json)$/.test(name), [], 3)) {
    const st = safeStat(file);
    if (!st || st.mtimeMs < since.getTime()) continue;
    result.push({
      key: `github_copilot:cli:${basename(file).replace(/\.(jsonl|json)$/, '')}`,
      tool: 'github_copilot',
      files: [file],
      signature: signatureOfFiles([file]),
    });
  }
  return result.sort((a, b) => a.key.localeCompare(b.key));
}

export async function parseGithubCopilotGroup(group: FileGroup, issue: () => void = () => {}): Promise<SessionAggregate | null> {
  const mainFile = group.files.find(file => !file.endsWith('workspace.json'));
  if (!mainFile) return null;
  if (mainFile.endsWith('.jsonl')) return parseGenericJsonlFile(mainFile, 'github_copilot', group.key.slice('github_copilot:'.length), 'GitHub Copilot', issue);

  const data = readJsonSafe<Record<string, unknown>>(mainFile);
  if (!data) { issue(); return null; }
  const wsFile = group.files.find(file => file.endsWith('workspace.json'));
  const ws = wsFile ? readJsonSafe<{ folder?: string }>(wsFile) : null;
  const rawPaths = new Set<string>();
  if (typeof ws?.folder === 'string' && ws.folder.startsWith('file://')) {
    try { rawPaths.add(decodeURIComponent(new URL(ws.folder).pathname)); } catch { /* 忽略 */ }
  }
  const externalId = clipId(typeof data.sessionId === 'string' && data.sessionId ? data.sessionId : group.key.slice('github_copilot:'.length));
  const buckets = new Map<string, Counts>();
  const times: string[] = [];
  for (const t of [data.creationDate, data.lastMessageDate]) {
    const ts = isoFrom(t);
    if (ts) times.push(ts);
  }
  let prompt: string | null = null;
  let userTextForFilter = '';
  let turns = 0;

  const requests = Array.isArray(data.requests) ? data.requests : [];
  for (const item of requests) {
    if (!item || typeof item !== 'object') continue;
    const req = item as Record<string, unknown>;
    const ts = isoFrom(req.timestamp ?? data.lastMessageDate ?? data.creationDate);
    if (ts) times.push(ts);
    const msg = req.message as { text?: string } | undefined;
    if (typeof msg?.text === 'string' && !isNoise(msg.text)) {
      turns += 1;
      prompt ??= promptOf(msg.text);
      userTextForFilter = appendFilterText(userTextForFilter, msg.text);
    }
    if (ts) {
      const resultObj = req.result as { metadata?: { usage?: Record<string, unknown> }; usage?: Record<string, unknown> } | undefined;
      const usage = resultObj?.metadata?.usage ?? resultObj?.usage ?? (req.usage as Record<string, unknown> | undefined);
      const counts = extractUsageNumbers(usage);
      if (counts) {
        add(buckets, clipModel(req.modelId, 'copilot'), ts, counts);
      } else {
        const respText = JSON.stringify(req.response ?? '');
        const reqLen = (msg?.text?.length ?? 0);
        if (reqLen > 0 || respText.length > 4) {
          add(buckets, clipModel(req.modelId, 'copilot'), ts, {
            input: Math.max(1, Math.round(reqLen / 3)),
            output: Math.max(1, Math.round(respText.length / 4)),
            cacheRead: 0,
            cacheWrite: 0,
          });
        }
      }
    }
  }
  const range = bounds(times);
  if (!range || buckets.size === 0) return null;
  const { project, projectPaths } = resolveDominantProject(rawPaths, 'GitHub Copilot');
  return {
    tool: 'github_copilot', externalId, parentExternalId: null, project, projectPaths,
    promptSummary: prompt, userTextForFilter, turns, ...range, buckets: rounded(buckets),
  };
}

// ============================================================
// 12. Goose (Block: ~/.local/share/goose/sessions/sessions.db & *.jsonl)
// ============================================================

export function discoverGoose(home: string, since: Date): FileGroup[] {
  const roots = [
    join(home, '.local/share/goose/sessions'),
    join(home, 'AppData/Roaming/Block/goose/data/sessions'),
  ];
  const result: FileGroup[] = [];
  for (const dir of roots) {
    if (!existsSync(dir)) continue;
    const dbFile = join(dir, 'sessions.db');
    if (existsSync(dbFile)) {
      const { mtimeMs, signature } = signatureWithWal([dbFile]);
      if (mtimeMs >= since.getTime()) {
        result.push({ key: `goose:db:${dbFile}`, tool: 'goose', files: [dbFile], signature });
      }
    }
    for (const file of walkMatching(dir, name => name.endsWith('.jsonl'), [], 1)) {
      const st = safeStat(file);
      if (!st || st.mtimeMs < since.getTime()) continue;
      result.push({ key: `goose:${basename(file, '.jsonl')}`, tool: 'goose', files: [file], signature: signatureOfFiles([file]) });
    }
  }
  return result.sort((a, b) => a.key.localeCompare(b.key));
}

export async function parseGooseGroup(group: FileGroup, issue: () => void = () => {}, since?: Date): Promise<SessionAggregate[]> {
  const file = group.files[0];
  if (!file) return [];
  if (file.endsWith('.jsonl')) {
    const parsed = await parseGenericJsonlFile(file, 'goose', group.key.slice('goose:'.length), 'Goose', issue);
    return parsed ? [parsed] : [];
  }
  const db = openSqliteReadOnly(file);
  if (!db) return [];
  const sinceMs = since?.getTime() ?? 0;
  try {
    const hasSessions = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='sessions'").get();
    if (!hasSessions) return [];
    const rows = db.prepare(
      'SELECT id, name, description, working_dir, created_at, updated_at, total_tokens, input_tokens, output_tokens FROM sessions',
    ).all() as {
      id: string; name: string | null; description: string | null; working_dir: string | null;
      created_at: string | number | null; updated_at: string | number | null;
      total_tokens: number | null; input_tokens: number | null; output_tokens: number | null;
    }[];
    const sessions: SessionAggregate[] = [];
    for (const row of rows) {
      const times = [row.created_at, row.updated_at].map(isoFrom).filter((v): v is string => Boolean(v));
      const range = bounds(times);
      if (!range) continue;
      if (sinceMs > 0 && Date.parse(range.endedAt) < sinceMs) continue;
      const input = Math.max(0, Number(row.input_tokens ?? 0));
      const output = Math.max(0, Number(row.output_tokens ?? 0));
      const total = Math.max(0, Number(row.total_tokens ?? 0));
      const effInput = input > 0 || output > 0 ? input : total;
      if (effInput + output <= 0) continue;
      const buckets = new Map<string, Counts>();
      add(buckets, 'goose', range.endedAt, { input: effInput, output, cacheRead: 0, cacheWrite: 0 });
      const title = (row.name || row.description || '').trim();
      const cwd = row.working_dir && isAbsolute(row.working_dir) ? row.working_dir : null;
      sessions.push({
        tool: 'goose', externalId: clipId(row.id), parentExternalId: null,
        project: cwd ? projectOf(cwd) : 'Goose',
        projectPaths: cwd ? [cwd] : [],
        promptSummary: title ? promptOf(title) : null,
        userTextForFilter: title,
        turns: 1,
        ...range,
        buckets: rounded(buckets),
      });
    }
    return sessions;
  } catch {
    return [];
  } finally {
    db.close();
  }
}

// ============================================================
// 13. Augment Code (~/.augment/sessions/*.json)
// ============================================================

export function discoverAugment(home: string, since: Date): FileGroup[] {
  const dir = join(home, '.augment/sessions');
  const result: FileGroup[] = [];
  for (const file of walkMatching(dir, name => name.endsWith('.json'), [], 2)) {
    const st = safeStat(file);
    if (!st || st.mtimeMs < since.getTime()) continue;
    result.push({ key: `augment:${basename(file, '.json')}`, tool: 'augment', files: [file], signature: signatureOfFiles([file]) });
  }
  return result.sort((a, b) => a.key.localeCompare(b.key));
}

export function parseAugmentGroup(group: FileGroup, issue: () => void = () => {}): SessionAggregate | null {
  const file = group.files[0];
  if (!file) return null;
  const data = readJsonSafe<Record<string, unknown>>(file);
  if (!data) { issue(); return null; }
  const externalId = clipId(typeof data.sessionId === 'string' && data.sessionId ? data.sessionId : group.key.slice('augment:'.length));
  const buckets = new Map<string, Counts>();
  const times: string[] = [];
  const rawPaths = new Set<string>();
  collectCandidatePaths(data.agentState, rawPaths);
  for (const t of [data.created, data.modified]) {
    const ts = isoFrom(t);
    if (ts) times.push(ts);
  }
  let prompt: string | null = null;
  let userTextForFilter = '';
  let turns = 0;
  const history = Array.isArray(data.chatHistory) ? data.chatHistory : [];
  for (const entry of history) {
    if (!entry || typeof entry !== 'object') continue;
    const item = entry as Record<string, unknown>;
    const exchange = (item.exchange ?? item) as Record<string, unknown>;
    const ts = isoFrom(item.timestamp ?? exchange.timestamp ?? data.modified ?? data.created);
    if (ts) times.push(ts);
    const reqText = typeof exchange.request_message === 'string' ? exchange.request_message
      : typeof item.userMessage === 'string' ? item.userMessage : null;
    if (reqText && !isNoise(reqText)) {
      turns += 1;
      prompt ??= promptOf(reqText);
      userTextForFilter = appendFilterText(userTextForFilter, reqText);
    }
    const respText = typeof exchange.response_text === 'string' ? exchange.response_text
      : typeof item.assistantMessage === 'string' ? item.assistantMessage : '';
    if (ts) {
      const usage = (exchange.usage ?? item.usage ?? item.tokens) as Record<string, unknown> | undefined;
      const counts = extractUsageNumbers(usage);
      const model = clipModel(exchange.model ?? item.model, 'augment');
      if (counts) add(buckets, model, ts, counts);
      else if ((reqText?.length ?? 0) > 0 || respText.length > 0) {
        add(buckets, model, ts, {
          input: Math.max(1, Math.round((reqText?.length ?? 0) / 3)),
          output: Math.max(1, Math.round(respText.length / 3)),
          cacheRead: 0, cacheWrite: 0,
        });
      }
    }
  }
  const range = bounds(times);
  if (!range || buckets.size === 0) return null;
  const { project, projectPaths } = resolveDominantProject(rawPaths, 'Augment Code');
  return {
    tool: 'augment', externalId, parentExternalId: null, project, projectPaths,
    promptSummary: prompt, userTextForFilter, turns, ...range, buckets: rounded(buckets),
  };
}

// ============================================================
// 14. Aider (~/.aider.analytics.jsonl & ~/.aider/analytics.jsonl)
// ============================================================

export function discoverAider(home: string, since: Date): FileGroup[] {
  const candidates = [join(home, '.aider.analytics.jsonl'), join(home, '.aider/analytics.jsonl')];
  const result: FileGroup[] = [];
  for (const file of candidates) {
    const st = safeStat(file);
    if (!st || st.mtimeMs < since.getTime()) continue;
    result.push({ key: `aider:${file}`, tool: 'aider', files: [file], signature: signatureOfFiles([file]) });
  }
  return result;
}

export async function parseAiderGroup(group: FileGroup, issue: () => void = () => {}, since?: Date): Promise<SessionAggregate[]> {
  const file = group.files[0];
  if (!file) return [];
  const sinceMs = since?.getTime() ?? 0;
  const byDay = new Map<string, { times: string[]; buckets: Map<string, Counts>; turns: number; prompt: string | null; userText: string }>();
  await eachRow(file, row => {
    const ts = isoFrom(row.time ?? row.timestamp);
    if (!ts) return;
    if (sinceMs > 0 && Date.parse(ts) < sinceMs) return;
    const props = (row.properties ?? row) as Record<string, unknown>;
    const counts = extractUsageNumbers(props);
    if (!counts) return;
    const day = ts.slice(0, 10);
    let entry = byDay.get(day);
    if (!entry) {
      entry = { times: [], buckets: new Map(), turns: 0, prompt: null, userText: '' };
      byDay.set(day, entry);
    }
    entry.times.push(ts);
    entry.turns += 1;
    add(entry.buckets, clipModel(props.main_model ?? props.model, 'aider'), ts, counts);
  }, issue);

  const sessions: SessionAggregate[] = [];
  for (const [day, entry] of byDay.entries()) {
    const range = bounds(entry.times);
    if (!range || entry.buckets.size === 0) continue;
    sessions.push({
      tool: 'aider', externalId: clipId(`aider-${day}`), parentExternalId: null,
      project: 'Aider', projectPaths: [], promptSummary: entry.prompt, userTextForFilter: entry.userText,
      turns: entry.turns, ...range, buckets: rounded(entry.buckets),
    });
  }
  return sessions;
}

// ============================================================
// 15. Continue (~/.continue/sessions/*.json & ~/.continue/dev_data/**/*.jsonl)
// ============================================================

export function discoverContinueDev(home: string, since: Date): FileGroup[] {
  const result: FileGroup[] = [];
  for (const dir of [join(home, '.continue/sessions'), join(home, '.continue/dev_data')]) {
    for (const file of walkMatching(dir, name => /\.(json|jsonl)$/.test(name) && name !== 'sessions.json', [], 3)) {
      const st = safeStat(file);
      if (!st || st.mtimeMs < since.getTime()) continue;
      result.push({
        key: `continue_dev:${basename(file).replace(/\.(json|jsonl)$/, '')}`,
        tool: 'continue_dev',
        files: [file],
        signature: signatureOfFiles([file]),
      });
    }
  }
  return result.sort((a, b) => a.key.localeCompare(b.key));
}

// ============================================================
// 16. Amp (Sourcegraph: ~/.local/share/amp/threads & ~/.amp/threads)
// ============================================================

export function discoverAmp(home: string, since: Date): FileGroup[] {
  const result: FileGroup[] = [];
  for (const dir of [join(home, '.local/share/amp/threads'), join(home, '.amp/threads')]) {
    for (const file of walkMatching(dir, name => /\.(json|jsonl)$/.test(name), [], 2)) {
      const st = safeStat(file);
      if (!st || st.mtimeMs < since.getTime()) continue;
      result.push({
        key: `amp:${basename(file).replace(/\.(json|jsonl)$/, '')}`,
        tool: 'amp',
        files: [file],
        signature: signatureOfFiles([file]),
      });
    }
  }
  return result.sort((a, b) => a.key.localeCompare(b.key));
}

// ============================================================
// 17. Cherry Studio (国内全模型桌面工作台)
// ============================================================

export function discoverCherryStudio(home: string, since: Date): FileGroup[] {
  const roots = [
    join(home, 'Library/Application Support/CherryStudio/Data/sessions'),
    join(home, 'Library/Application Support/CherryStudio/Data/logs'),
    join(home, '.cherrystudio/sessions'),
    join(home, '.cherrystudio/logs'),
    join(home, 'AppData/Roaming/CherryStudio/Data/sessions'),
  ];
  const result: FileGroup[] = [];
  for (const dir of roots) {
    for (const file of walkMatching(dir, name => /\.(json|jsonl)$/.test(name), [], 3)) {
      const st = safeStat(file);
      if (!st || st.mtimeMs < since.getTime()) continue;
      result.push({
        key: `cherry_studio:${basename(file).replace(/\.(json|jsonl)$/, '')}`,
        tool: 'cherry_studio',
        files: [file],
        signature: signatureOfFiles([file]),
      });
    }
  }
  return result.sort((a, b) => a.key.localeCompare(b.key));
}

// ============================================================
// 通用可配置解析器（供 Continue / Amp / Cherry Studio 及管理员新增自定义 AI 工具复用）
// ============================================================

function parseGenericJsonObject(
  data: Record<string, unknown>,
  tool: string,
  fallbackId: string,
  fallbackProject: string,
  sinceMs = 0,
): SessionAggregate | null {
  const externalId = clipId(String(data.sessionId ?? data.id ?? data.threadId ?? fallbackId));
  const buckets = new Map<string, Counts>();
  const times: string[] = [];
  const rawPaths = new Set<string>();
  collectCandidatePaths(data, rawPaths);
  for (const field of ['createdAt', 'updatedAt', 'timestamp', 'startTime', 'lastUpdated', 'created', 'modified']) {
    const ts = isoFrom(data[field]);
    if (ts) times.push(ts);
  }
  const title = typeof data.title === 'string' ? data.title.trim() : typeof data.name === 'string' ? data.name.trim() : '';
  let prompt: string | null = title ? promptOf(title) : null;
  let userTextForFilter = title;
  let turns = 0;
  const defaultModel = clipModel(data.model ?? data.modelId ?? data.modelID, tool);

  const list = (Array.isArray(data.messages) ? data.messages
    : Array.isArray(data.history) ? data.history
      : Array.isArray(data.turns) ? data.turns : []) as unknown[];
  const fallbackTs = times.at(-1) ?? null;

  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const row = item as Record<string, unknown>;
    const msg = (typeof row.message === 'object' && row.message !== null ? row.message : row) as Record<string, unknown>;
    const ts = isoFrom(row.timestamp ?? msg.timestamp ?? row.createdAt ?? row.created_at) ?? fallbackTs;
    if (ts) times.push(ts);
    const role = String(row.role ?? msg.role ?? row.type ?? '');
    if (role === 'user') {
      const text = textOf(msg.content ?? row.content);
      if (text && !isNoise(text)) {
        turns += 1;
        prompt ??= promptOf(text);
        userTextForFilter = appendFilterText(userTextForFilter, text);
      }
    } else if (ts) {
      const usage = (row.usage ?? msg.usage ?? row.tokens ?? msg.tokens ?? row.usageMetadata ?? row.tokenUsage) as Record<string, unknown> | undefined;
      const counts = extractUsageNumbers(usage);
      if (counts) add(buckets, clipModel(row.model ?? msg.model ?? row.modelId, defaultModel), ts, counts);
    }
  }
  if (buckets.size === 0 && fallbackTs) {
    const topUsage = (data.usage ?? data.tokens ?? data.tokenUsage ?? data.usageLedger) as Record<string, unknown> | undefined;
    const counts = extractUsageNumbers(topUsage);
    if (counts) add(buckets, defaultModel, fallbackTs, counts);
  }
  const range = bounds(times);
  if (!range || buckets.size === 0) return null;
  if (sinceMs > 0 && Date.parse(range.endedAt) < sinceMs) return null;
  const { project, projectPaths } = resolveDominantProject(rawPaths, fallbackProject);
  return {
    tool, externalId, parentExternalId: null, project, projectPaths,
    promptSummary: prompt, userTextForFilter, turns: Math.max(turns, prompt ? 1 : 0),
    ...range, buckets: rounded(buckets),
  };
}

async function parseGenericJsonlFile(
  file: string,
  tool: string,
  fallbackId: string,
  fallbackProject: string,
  issue: () => void,
): Promise<SessionAggregate | null> {
  const buckets = new Map<string, Counts>();
  const times: string[] = [];
  const rawPaths = new Set<string>();
  let externalId = clipId(fallbackId);
  let prompt: string | null = null;
  let userTextForFilter = '';
  let turns = 0;
  let defaultModel = tool;
  await eachRow(file, row => {
    if (typeof row.sessionId === 'string' && row.sessionId) externalId = clipId(row.sessionId);
    if (typeof row.cwd === 'string' && isAbsolute(row.cwd)) rawPaths.add(row.cwd);
    if (typeof row.model === 'string' && row.model.trim()) defaultModel = clipModel(row.model, defaultModel);
    const ts = isoFrom(row.timestamp ?? row.created_at ?? row.createdAt ?? row.time);
    if (ts) times.push(ts);
    const role = String(row.role ?? row.type ?? '');
    const msg = (typeof row.message === 'object' && row.message !== null ? row.message : null) as Record<string, unknown> | null;
    if (role === 'user' || role === 'USER_INPUT') {
      const text = textOf(msg?.content ?? row.content);
      if (text && !isNoise(text)) {
        turns += 1;
        prompt ??= promptOf(text);
        userTextForFilter = appendFilterText(userTextForFilter, text);
      }
    }
    if (ts) {
      const usage = (row.usage ?? msg?.usage ?? row.tokens ?? msg?.tokens ?? row.usageMetadata ?? row.token_usage ?? row) as Record<string, unknown>;
      const counts = extractUsageNumbers(usage);
      if (counts) add(buckets, clipModel(row.model ?? msg?.model, defaultModel), ts, counts);
    }
  }, issue);
  const range = bounds(times);
  if (!range || buckets.size === 0) return null;
  const { project, projectPaths } = resolveDominantProject(rawPaths, fallbackProject);
  return {
    tool, externalId, parentExternalId: null, project, projectPaths,
    promptSummary: prompt, userTextForFilter, turns: Math.max(turns, prompt ? 1 : 0),
    ...range, buckets: rounded(buckets),
  };
}

function resolveSafeHomeTarget(home: string, rawPath: string): string | null {
  if (!isSafeHomeLogPath(rawPath)) return null;
  const rel = rawPath.startsWith('~/') ? rawPath.slice(2) : rawPath;
  let canonicalHome = home;
  try { canonicalHome = realpathSync.native(home); } catch { /* 保持原主目录 */ }
  const candidate = resolve(canonicalHome, rel);
  const checkWithin = (target: string) => {
    const diff = relative(canonicalHome, target);
    return Boolean(diff) && diff !== '..' && !diff.startsWith(`..${sep}`) && !isAbsolute(diff);
  };
  if (!checkWithin(candidate)) return null;
  if (existsSync(candidate)) {
    try {
      const real = realpathSync.native(candidate);
      if (!checkWithin(real)) return null;
      return real;
    } catch { return null; }
  }
  return candidate;
}

export function discoverCustomWorkbench(home: string, custom: SyncedCustomWorkbench, since: Date): FileGroup[] {
  const result: FileGroup[] = [];
  const exts = new Set(custom.fileExtensions.map(e => e.toLowerCase()));
  const seen = new Set<string>();
  for (const rawPath of custom.logPaths) {
    const target = resolveSafeHomeTarget(home, rawPath);
    if (!target || !existsSync(target)) continue;
    const st = safeStat(target);
    if (!st) continue;
    if (st.isFile()) {
      if (custom.preset === 'sqlite_generic') {
        const { mtimeMs, signature } = signatureWithWal([target]);
        if (mtimeMs < since.getTime()) continue;
        const key = `${custom.key}:db:${target}`;
        if (seen.has(key)) continue;
        seen.add(key);
        result.push({ key, tool: custom.key, files: [target], signature, custom });
      } else if (st.mtimeMs >= since.getTime()) {
        const key = `${custom.key}:${basename(target, extname(target))}`;
        if (seen.has(key)) continue;
        seen.add(key);
        result.push({ key, tool: custom.key, files: [target], signature: signatureOfFiles([target]), custom });
      }
    } else if (st.isDirectory()) {
      const files = walkMatching(target, name => exts.has(extname(name).toLowerCase()), [], 4);
      for (const file of files) {
        const fst = safeStat(file);
        if (!fst || fst.mtimeMs < since.getTime()) continue;
        const key = `${custom.key}:${basename(file, extname(file))}`;
        if (seen.has(key)) continue;
        seen.add(key);
        result.push({ key, tool: custom.key, files: [file], signature: signatureOfFiles([file]), custom });
      }
    }
  }
  return result.sort((a, b) => a.key.localeCompare(b.key));
}

export async function parseCustomWorkbenchGroup(group: FileGroup, issue: () => void = () => {}, since?: Date): Promise<SessionAggregate[]> {
  const custom = group.custom;
  const file = group.files[0];
  if (!custom || !file) return [];
  if (custom.preset === 'sqlite_generic') {
    const db = openSqliteReadOnly(file);
    if (!db) return [];
    const sinceMs = since?.getTime() ?? 0;
    try {
      const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]).map(r => r.name);
      if (tables.includes('sessions')) {
        const cols = new Set((db.prepare("PRAGMA table_info('sessions')").all() as { name: string }[]).map(c => c.name));
        if (cols.has('id') && (cols.has('total_tokens') || cols.has('input_tokens'))) {
          const rows = db.prepare('SELECT * FROM sessions LIMIT 500').all() as Record<string, unknown>[];
          const sessions: SessionAggregate[] = [];
          for (const row of rows) {
            const parsed = parseGenericJsonObject(row, custom.key, String(row.id ?? 'session'), custom.name, sinceMs);
            if (parsed) sessions.push(parsed);
          }
          return sessions;
        }
      }
      return parseVscdbItemTableSessions(group, custom.key, custom.name, since);
    } catch {
      return [];
    } finally {
      db.close();
    }
  }
  const stem = basename(file, extname(file));
  if (file.endsWith('.json') || custom.preset === 'json_chat') {
    const data = readJsonSafe<Record<string, unknown>>(file);
    if (!data) { issue(); return []; }
    const parsed = parseGenericJsonObject(data, custom.key, stem, custom.name, since?.getTime() ?? 0);
    return parsed ? [parsed] : [];
  }
  const parsed = await parseGenericJsonlFile(file, custom.key, stem, custom.name, issue);
  return parsed ? [parsed] : [];
}

// ============================================================
// 统一入口：发现与解析所有扩展客户端与自定义工作台
// ============================================================

export function discoverExtendedProviders(home: string, since: Date, customWorkbenches: readonly SyncedCustomWorkbench[] = []): FileGroup[] {
  return [
    ...discoverAntigravity(home, since),
    ...discoverGeminiCli(home, since),
    ...discoverCursor(home, since),
    ...discoverWorkBuddy(home, since),
    ...discoverOpenCode(home, since),
    ...discoverCline(home, since),
    ...discoverRooCode(home, since),
    ...discoverQwenCode(home, since),
    ...discoverKimiCode(home, since),
    ...discoverWindsurf(home, since),
    ...discoverTrae(home, since),
    ...discoverGithubCopilot(home, since),
    ...discoverGoose(home, since),
    ...discoverAugment(home, since),
    ...discoverAider(home, since),
    ...discoverContinueDev(home, since),
    ...discoverAmp(home, since),
    ...discoverCherryStudio(home, since),
    ...customWorkbenches.flatMap(custom => discoverCustomWorkbench(home, custom, since)),
  ];
}

export function discoverForBuiltinTool(home: string, tool: string, since: Date): FileGroup[] {
  switch (tool) {
    case 'antigravity': return discoverAntigravity(home, since);
    case 'gemini_cli': return discoverGeminiCli(home, since);
    case 'cursor': return discoverCursor(home, since);
    case 'workbuddy': return discoverWorkBuddy(home, since);
    case 'opencode': return discoverOpenCode(home, since);
    case 'cline': return discoverCline(home, since);
    case 'roo_code': return discoverRooCode(home, since);
    case 'qwen_code': return discoverQwenCode(home, since);
    case 'kimi_code': return discoverKimiCode(home, since);
    case 'windsurf': return discoverWindsurf(home, since);
    case 'trae': return discoverTrae(home, since);
    case 'github_copilot': return discoverGithubCopilot(home, since);
    case 'goose': return discoverGoose(home, since);
    case 'augment': return discoverAugment(home, since);
    case 'aider': return discoverAider(home, since);
    case 'continue_dev': return discoverContinueDev(home, since);
    case 'amp': return discoverAmp(home, since);
    case 'cherry_studio': return discoverCherryStudio(home, since);
    default: return [];
  }
}

export async function parseExtendedProvider(group: FileGroup, issue: () => void = () => {}, since?: Date): Promise<SessionAggregate[]> {
  if (group.custom) return parseCustomWorkbenchGroup(group, issue, since);
  const single = async (promise: Promise<SessionAggregate | null> | SessionAggregate | null) => {
    const value = await promise;
    return value ? [value] : [];
  };
  switch (group.tool) {
    case 'antigravity': return single(parseAntigravityGroup(group, issue));
    case 'gemini_cli': return single(parseGeminiCliGroup(group, issue));
    case 'cursor': return parseCursorGroup(group, since);
    case 'workbuddy': return parseWorkBuddyGroup(group, since);
    case 'opencode': return single(parseOpenCodeGroup(group, issue));
    case 'cline':
    case 'roo_code': return single(parseClineGroup(group, issue));
    case 'qwen_code': return single(parseQwenCodeGroup(group, issue));
    case 'kimi_code': return single(parseKimiCodeGroup(group, issue));
    case 'windsurf': {
      const f = group.files[0];
      if (f?.endsWith('.vscdb')) return parseVscdbItemTableSessions(group, 'windsurf', 'Windsurf', since);
      if (f?.endsWith('.jsonl')) return single(parseGenericJsonlFile(f, 'windsurf', group.key.slice('windsurf:'.length), 'Windsurf', issue));
      const data = f ? readJsonSafe<Record<string, unknown>>(f) : null;
      return single(data ? parseGenericJsonObject(data, 'windsurf', group.key.slice('windsurf:'.length), 'Windsurf', since?.getTime() ?? 0) : null);
    }
    case 'trae': {
      const f = group.files[0];
      if (f?.endsWith('.vscdb')) return parseVscdbItemTableSessions(group, 'trae', 'Trae', since);
      if (f?.endsWith('.jsonl')) return single(parseGenericJsonlFile(f, 'trae', group.key.slice('trae:'.length), 'Trae', issue));
      const data = f ? readJsonSafe<Record<string, unknown>>(f) : null;
      return single(data ? parseGenericJsonObject(data, 'trae', group.key.slice('trae:'.length), 'Trae', since?.getTime() ?? 0) : null);
    }
    case 'github_copilot': return single(parseGithubCopilotGroup(group, issue));
    case 'goose': return parseGooseGroup(group, issue, since);
    case 'augment': return single(parseAugmentGroup(group, issue));
    case 'aider': return parseAiderGroup(group, issue, since);
    case 'continue_dev':
    case 'amp':
    case 'cherry_studio': {
      const f = group.files[0];
      if (!f) return [];
      const fallbackLabel = group.tool === 'continue_dev' ? 'Continue' : group.tool === 'amp' ? 'Amp' : 'Cherry Studio';
      const stem = group.key.slice(`${group.tool}:`.length);
      if (f.endsWith('.jsonl')) return single(parseGenericJsonlFile(f, group.tool, stem, fallbackLabel, issue));
      const data = readJsonSafe<Record<string, unknown>>(f);
      if (!data) { issue(); return []; }
      return single(parseGenericJsonObject(data, group.tool, stem, fallbackLabel, since?.getTime() ?? 0));
    }
    default: return [];
  }
}
