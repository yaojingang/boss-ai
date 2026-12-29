import { mkdtempSync, mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { emptyToolCounts } from '../../../packages/contracts/src/collector.js';
import { discoverClaude, discoverCodex } from '../src/discover.js';
import { parseClaudeGroup, parseCodexFile, projectOf, summarize, toUploads } from '../src/parse.js';

it('keeps Windows project paths local and uploads only the directory name', () => {
  expect(projectOf('C:\\Users\\me\\Work Projects\\Acme')).toBe('Acme');
});

let home: string;
const lines = (rows: unknown[]) => rows.map(row => JSON.stringify(row)).join('\n') + '\n';

beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), 'boss-collector-'));
  // Claude Code：主会话文件 + 子 Agent 文件，同一条消息在流式日志里出现两次
  const project = join(home, '.claude/projects/-Users-me-AI-Coding-boss-ai');
  mkdirSync(join(project, 'sess-1/subagents'), { recursive: true });
  const assistant = (id: string, at: string, usage: Record<string, number>, extra = {}) =>
    ({ type: 'assistant', sessionId: 'sess-1', cwd: '/Users/me/AI Coding/boss-ai', timestamp: at, requestId: `req-${id}`, message: { id, model: 'claude-opus-5', usage }, ...extra });
  writeFileSync(join(project, 'sess-1.jsonl'), lines([
    { type: 'user', sessionId: 'sess-1', cwd: '/Users/me/AI Coding/boss-ai', timestamp: '2026-11-09T01:59:00Z', message: { content: '<command-name>/clear</command-name>' } },
    { type: 'user', sessionId: 'sess-1', cwd: '/Users/me/AI Coding/boss-ai', timestamp: '2026-11-09T02:00:00Z', message: { content: '帮我做后端方案，密钥 '+'sk-'+'abcdefghijklmnopqrstuvwx' } },
    assistant('m1', '2026-11-09T02:01:00Z', { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 1000, cache_creation_input_tokens: 200 }),
    assistant('m1', '2026-11-09T02:01:01Z', { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 1000, cache_creation_input_tokens: 200 }),
    { type: 'user', sessionId: 'sess-1', timestamp: '2026-11-09T02:02:00Z', message: { content: [{ type: 'tool_result', content: 'ok' }] } },
    { type: 'user', sessionId: 'sess-1', timestamp: '2026-11-09T03:10:00Z', message: { content: [{ type: 'text', text: '继续' }] } },
    assistant('m2', '2026-11-09T03:11:00Z', { input_tokens: 20, output_tokens: 7, cache_read_input_tokens: 3000, cache_creation_input_tokens: 0 }),
    'not json',
  ]).replace('"not json"', '{truncated'));
  writeFileSync(join(project, 'sess-1/subagents/agent-a.jsonl'), lines([
    { type: 'user', isSidechain: true, sessionId: 'sess-1', timestamp: '2026-11-09T03:20:00Z', message: { content: '子任务指令' } },
    assistant('m3', '2026-11-09T03:21:00Z', { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 500, cache_creation_input_tokens: 0 }, { isSidechain: true }),
  ]));
  utimesSync(join(project, 'sess-1.jsonl'), new Date('2026-11-09T03:15:00Z'), new Date('2026-11-09T03:15:00Z'));
  utimesSync(join(project, 'sess-1/subagents/agent-a.jsonl'), new Date('2026-11-09T03:21:00Z'), new Date('2026-11-09T03:21:00Z'));

  // Codex：父会话（附件 + 指令）与子 Agent 线程；较早的会话是 .jsonl.zst
  const day = join(home, '.codex/sessions/2026/11/09');
  mkdirSync(day, { recursive: true });
  const tokenCount = (at: string, total: number, last: Record<string, number>) =>
    ({ type: 'event_msg', timestamp: at, payload: { type: 'token_count', info: { total_token_usage: { total_tokens: total }, last_token_usage: last } } });
  writeFileSync(join(day, 'rollout-2026-11-09T09-00-00-thread-p.jsonl'), lines([
    { type: 'session_meta', timestamp: '2026-11-09T01:00:00Z', payload: { id: 'thread-p', cwd: '/Users/me/AI Coding/explore-the-geo-system', source: 'vscode' } },
    { type: 'turn_context', timestamp: '2026-11-09T01:00:01Z', payload: { model: 'gpt-6.1-sol' } },
    { type: 'response_item', timestamp: '2026-11-09T01:00:02Z', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context>cwd</environment_context>' }] } },
    { type: 'response_item', timestamp: '2026-11-09T01:00:03Z', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '# Files mentioned by the user:\n## 方案.md: /Users/me/Documents/方案.md\n## My request:\n整理采集方案' }] } },
    tokenCount('2026-11-09T01:05:00Z', 1100, { total_tokens: 1100, input_tokens: 1000, cached_input_tokens: 800, output_tokens: 100 }),
    tokenCount('2026-11-09T01:05:00Z', 1100, { total_tokens: 1100, input_tokens: 1000, cached_input_tokens: 800, output_tokens: 100 }),
    tokenCount('2026-11-09T02:30:00Z', 1650, { total_tokens: 550, input_tokens: 500, cached_input_tokens: 400, output_tokens: 50 }),
  ]));
  // 子 Agent 线程会带上父会话的历史，其中包括父会话的 session_meta 与用户指令
  writeFileSync(join(day, 'rollout-2026-11-09T09-10-00-thread-c.jsonl.zst'), zstdCompressSync(Buffer.from(lines([
    { type: 'session_meta', timestamp: '2026-11-09T01:10:00Z', payload: { id: 'thread-c', cwd: '/Users/me/AI Coding/explore-the-geo-system', source: { subagent: { thread_spawn: { parent_thread_id: 'thread-p' } } } } },
    { type: 'session_meta', timestamp: '2026-11-09T01:00:00Z', payload: { id: 'thread-p', cwd: '/Users/me/AI Coding/explore-the-geo-system', source: 'vscode' } },
    { type: 'response_item', timestamp: '2026-11-09T01:00:03Z', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '整理采集方案' }] } },
    tokenCount('2026-11-09T01:12:00Z', 200, { total_tokens: 200, input_tokens: 150, cached_input_tokens: 100, output_tokens: 50 }),
  ]))));
});

afterAll(() => {
  // 临时目录由系统清理
});

describe('Claude Code', () => {
  it('groups the main file with its subagent files and de-duplicates streamed messages', async () => {
    const groups = discoverClaude(home, new Date('2026-11-01T00:00:00Z'));
    expect(groups.map(group => [group.key, group.files.length])).toEqual([['claude_code:sess-1', 2]]);
    const session = await parseClaudeGroup(groups[0]!);
    expect(session).toMatchObject({
      tool: 'claude_code', externalId: 'sess-1', project: 'boss-ai', turns: 2,
      promptSummary: '帮我做后端方案，密钥 [已脱敏]', startedAt: '2026-11-09T01:59:00.000Z', endedAt: '2026-11-09T03:21:00.000Z',
    });
    expect([...session!.buckets.entries()]).toEqual([
      ['claude-opus-5|2026-11-09T02:00:00.000Z', { input: 10, output: 5, cacheRead: 1000, cacheWrite: 200 }],
      ['claude-opus-5|2026-11-09T03:00:00.000Z', { input: 21, output: 8, cacheRead: 3500, cacheWrite: 0 }],
    ]);
  });

  it('skips files older than the window', () => {
    expect(discoverClaude(home, new Date('2026-11-10T00:00:00Z'))).toEqual([]);
  });
});

describe('Codex', () => {
  it('turns cumulative token counts into hourly deltas and keeps only the user request from attachments', async () => {
    const files = discoverCodex(home, new Date('2026-11-09T00:00:00Z'), new Date('2026-11-09T12:00:00Z'));
    expect(files.map(file => file.key)).toEqual(['codex:rollout-2026-11-09T09-00-00-thread-p', 'codex:rollout-2026-11-09T09-10-00-thread-c']);
    const parent = await parseCodexFile(files[0]!);
    expect(parent).toMatchObject({ externalId: 'thread-p', project: 'explore-the-geo-system', promptSummary: '整理采集方案', turns: 1 });
    expect([...parent!.buckets.entries()]).toEqual([
      ['gpt-6.1-sol|2026-11-09T01:00:00.000Z', { input: 200, output: 100, cacheRead: 800, cacheWrite: 0 }],
      ['gpt-6.1-sol|2026-11-09T02:00:00.000Z', { input: 100, output: 50, cacheRead: 400, cacheWrite: 0 }],
    ]);
  });

  it('includes today’s folder whatever the time of day the window starts', () => {
    const files = discoverCodex(home, new Date('2026-11-08T16:00:00Z'), new Date('2026-11-09T10:00:00Z'));
    expect(files).toHaveLength(2);
  });

  it('reads compressed child threads and records the parent thread', async () => {
    const files = discoverCodex(home, new Date('2026-11-09T00:00:00Z'), new Date('2026-11-09T12:00:00Z'));
    const child = await parseCodexFile(files[1]!);
    expect(child).toMatchObject({ externalId: 'thread-c', parentExternalId: 'thread-p', promptSummary: null, turns: 0 });
  });

  it('does not split JSONL records on Unicode line or paragraph separators', async () => {
    const unicodeHome = mkdtempSync(join(tmpdir(), 'boss-collector-unicode-'));
    const dir = join(unicodeHome, '.codex/sessions/2026/12/06');
    mkdirSync(dir, { recursive: true });
    const file = join(dir, 'rollout-2026-12-06T11-28-33-thread-u.jsonl');
    const rows = [
      { type: 'session_meta', timestamp: '2026-12-06T03:28:33Z', payload: { id: 'thread-u', cwd: '/Users/me/AI Coding/boss-ai', source: 'vscode' } },
      { type: 'turn_context', timestamp: '2026-12-06T03:28:34Z', payload: { model: 'gpt-6.2-sol' } },
      { type: 'response_item', timestamp: '2026-12-06T03:28:35Z', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '对比香港\u2028和新加坡\u2029公司税制' }] } },
      { type: 'event_msg', timestamp: '2026-12-06T03:29:00Z', payload: { type: 'token_count', info: { total_token_usage: { total_tokens: 500 }, last_token_usage: { total_tokens: 500, input_tokens: 400, cached_input_tokens: 300, output_tokens: 100 } } } },
    ];
    // 使用 CRLF 且末行不带换行符，同时确保字符串内保留原始 U+2028 / U+2029
    writeFileSync(file, rows.map(row => JSON.stringify(row)).join('\r\n'), 'utf8');
    const [group] = discoverCodex(unicodeHome, new Date('2026-12-01T00:00:00Z'), new Date('2026-12-12T00:00:00Z'));
    let issues = 0;
    const session = await parseCodexFile(group!, () => { issues += 1; });
    expect(issues).toBe(0);
    expect(session).toMatchObject({ externalId: 'thread-u', project: 'boss-ai', turns: 1 });
    expect([...session!.buckets.entries()]).toEqual([
      ['gpt-6.2-sol|2026-12-06T03:00:00.000Z', { input: 100, output: 100, cacheRead: 300, cacheWrite: 0 }],
    ]);
  });
});

describe('uploads', () => {
  it('converts aggregates into session and usage items and can drop prompt summaries', async () => {
    const [group] = discoverClaude(home, new Date('2026-11-01T00:00:00Z'));
    const session = (await parseClaudeGroup(group!))!;
    const uploads = toUploads([session], { uploadPrompts: false });
    expect(uploads.sessions[0]).not.toHaveProperty('promptSummary');
    expect(uploads.usage).toEqual([
      { tool: 'claude_code', sessionExternalId: 'sess-1', model: 'claude-opus-5', bucketStart: '2026-11-09T02:00:00.000Z', input: 10, output: 5, cacheRead: 1000, cacheWrite: 200 },
      { tool: 'claude_code', sessionExternalId: 'sess-1', model: 'claude-opus-5', bucketStart: '2026-11-09T03:00:00.000Z', input: 21, output: 8, cacheRead: 3500, cacheWrite: 0 },
    ]);
    expect(toUploads([session], { uploadPrompts: true }).sessions[0]).toHaveProperty('promptSummary', '帮我做后端方案，密钥 [已脱敏]');
    expect(summarize([session])).toEqual({ sessions: 1, usageRows: 2, tokens: { ...emptyToolCounts(), claude_code: 4744 } });
  });
});
