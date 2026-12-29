import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { Collector } from '../src/collector.js';
import { discoverClaude, discoverCodex } from '../src/discover.js';
import { parseClaudeGroup, parseCodexFile } from '../src/parse.js';
import { buildSessionSnippet, summarizeSessionLocally } from '../src/summarize.js';
import { FileTokenStore } from '../src/token-store.js';

const line = (row: unknown) => `${JSON.stringify(row)}\n`;

describe('collector per-session summarization', () => {
  it('extracts redacted userMessages and assistantConclusion from Claude Code & Codex logs without code blocks or paths', async () => {
    const home = mkdtempSync(join(tmpdir(), 'boss-sum-parse-'));
    const claudeDir = join(home, '.claude/projects/-Users-me-boss-ai');
    mkdirSync(claudeDir, { recursive: true });
    writeFileSync(join(claudeDir, 'sess-c1.jsonl'), [
      line({ type: 'user', sessionId: 'sess-c1', cwd: '/Users/me/boss-ai', timestamp: '2026-12-14T01:00:00Z', message: { content: '以这个为例，我觉得可以在阅读器的右侧增加一个侧栏。然后把目录放进去。' } }),
      line({
        type: 'assistant', sessionId: 'sess-c1', cwd: '/Users/me/boss-ai', timestamp: '2026-12-14T01:05:00Z', requestId: 'r1',
        message: {
          id: 'a1', model: 'claude-sonnet-4',
          content: [{ type: 'text', text: '已在 /Users/me/boss-ai/src/reader.tsx 新增阅读器右侧目录侧栏。\n```ts\nconst secret = 1;\n```\n下一步：补充移动端折叠适配。' }],
          usage: { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 0, cache_write_input_tokens: 0 },
        },
      }),
    ].join(''));

    const codexDir = join(home, '.codex/sessions/2026/12/14');
    mkdirSync(codexDir, { recursive: true });
    writeFileSync(join(codexDir, 'rollout-1.jsonl'), [
      line({ type: 'session_meta', timestamp: '2026-12-14T02:00:00Z', payload: { id: 'codex-1', cwd: '/Users/me/boss-ai', source: 'vscode' } }),
      line({ type: 'response_item', timestamp: '2026-12-14T02:00:05Z', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '给BOSS AI增加管理员的后台和密码以及用户管理。这样的话团队成员都能自己登录。' }] } }),
      line({ type: 'response_item', timestamp: '2026-12-14T02:04:00Z', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '已完成管理员后台登录密码设置和成员管理功能，全部测试通过。' }] } }),
      line({ type: 'event_msg', timestamp: '2026-12-14T02:05:00Z', payload: { type: 'token_count', info: { total_token_usage: { total_tokens: 500 }, last_token_usage: { total_tokens: 500, input_tokens: 400, cached_input_tokens: 0, output_tokens: 100 } } } }),
    ].join(''));

    const claudeSession = await parseClaudeGroup(discoverClaude(home, new Date('2026-12-13T00:00:00Z'))[0]!);
    expect(claudeSession?.userMessages).toEqual(['以这个为例，我觉得可以在阅读器的右侧增加一个侧栏。然后把目录放进去。']);
    expect(claudeSession?.assistantConclusion).toContain('reader.tsx');
    expect(claudeSession?.assistantConclusion).not.toContain('/Users/me/boss-ai');
    expect(claudeSession?.assistantConclusion).not.toContain('const secret = 1');

    const codexSession = await parseCodexFile(discoverCodex(home, new Date('2026-12-13T00:00:00Z'), new Date('2026-12-14T12:00:00Z'))[0]!);
    expect(codexSession?.assistantConclusion).toBe('已完成管理员后台登录密码设置和成员管理功能，全部测试通过。');

    const snippet = buildSessionSnippet(claudeSession!);
    expect(snippet.externalId).toBe('sess-c1');
    expect(snippet.assistantConclusion).toContain('新增阅读器右侧目录侧栏');
  });

  it('produces clean sentence-level rule fallback summaries without cutting mid-phrase or repeating filler', () => {
    const now = new Date('2026-12-14T05:00:00Z');
    const doneResult = summarizeSessionLocally({
      tool: 'codex',
      externalId: 's1',
      parentExternalId: null,
      project: 'boss-ai',
      projectPaths: ['/Users/me/boss-ai'],
      promptSummary: '你把这个解决一下吧。我已经在宝塔面板，Chrome浏览器的宝塔后台卡住了',
      userMessages: ['你把这个解决一下吧。我已经在宝塔面板，Chrome浏览器的宝塔后台卡住了'],
      assistantConclusion: '已排查并修复宝塔面板 Nginx 反向代理配置与静态资源缓存问题。',
      userTextForFilter: '',
      turns: 3,
      startedAt: '2026-12-14T01:00:00Z',
      endedAt: '2026-12-14T01:20:00Z',
      buckets: new Map(),
    }, now);
    expect(doneResult.summarySource).toBe('collector_rule');
    expect(doneResult.taskSummary).toContain('修复宝塔面板');
    expect(doneResult.taskSummary).not.toContain('你把这个解决一下吧');
    expect(doneResult.taskStatus).toBe('done');

    const doingResult = summarizeSessionLocally({
      tool: 'claude_code',
      externalId: 's2',
      parentExternalId: null,
      project: 'assets',
      projectPaths: ['/Users/me/assets'],
      promptSummary: '以这个为例，我觉得可以在阅读器的右侧增加一个侧栏。然后把目录放进去',
      userMessages: ['以这个为例，我觉得可以在阅读器的右侧增加一个侧栏。然后把目录放进去'],
      assistantConclusion: '已搭建阅读器右侧目录侧栏原型。下一步：补齐移动端折叠适配。',
      userTextForFilter: '',
      turns: 2,
      startedAt: '2026-12-14T04:10:00Z',
      endedAt: '2026-12-14T04:50:00Z',
      buckets: new Map(),
    }, now);
    expect(doingResult.taskStatus).toBe('doing');
    expect(doingResult.nextSteps).toContain('补齐移动端折叠适配');
  });

  it('calls team summarizer endpoint, caches results across syncs, refreshes when model revision changes, and honors privacy toggle', async () => {
    const source = mkdtempSync(join(tmpdir(), 'boss-sum-src-'));
    const configDir = mkdtempSync(join(tmpdir(), 'boss-sum-cfg-'));
    const day = join(source, '.codex/sessions/2026/12/14');
    mkdirSync(day, { recursive: true });
    writeFileSync(join(day, 'rollout-x.jsonl'), [
      line({ type: 'session_meta', timestamp: '2026-12-14T01:00:00Z', payload: { id: 'thread-x', cwd: '/Users/me/boss-ai', source: 'vscode' } }),
      line({ type: 'response_item', timestamp: '2026-12-14T01:00:05Z', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '给BOSS AI增加管理员的后台和密码以及用户管理。这样的话' }] } }),
      line({ type: 'response_item', timestamp: '2026-12-14T01:10:00Z', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '已完成管理员后台密码配置与用户管理页面。' }] } }),
      line({ type: 'event_msg', timestamp: '2026-12-14T01:12:00Z', payload: { type: 'token_count', info: { total_token_usage: { total_tokens: 800 }, last_token_usage: { total_tokens: 800, input_tokens: 700, cached_input_tokens: 0, output_tokens: 100 } } } }),
    ].join(''));

    let revision = 'rev-1';
    let uploadPrompts = true;
    const summarizeCalls: unknown[] = [];
    const uploadedSessions: Record<string, unknown>[] = [];

    const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
      const path = new URL(url).pathname;
      const body = JSON.parse(String(init.body));
      if (path === '/v1/devices/pair') {
        return Response.json({ deviceId: 'dev-1', token: 't'.repeat(43), member: { name: '张三' }, org: { name: '测试团队' } }, { status: 201 });
      }
      if (path === '/v1/devices/status') {
        return Response.json({ uploadPrompts, summarizer: { enabled: true, revision } });
      }
      if (path === '/v1/collector/summarize-sessions') {
        summarizeCalls.push(body);
        return Response.json({
          enabled: true,
          summaries: [{
            externalId: 'thread-x',
            summary: revision === 'rev-1' ? '新增管理员后台密码与用户管理功能' : '完成管理员后台与用户管理升级',
            status: 'done',
            next: ['验证多角色登录权限'],
          }],
        });
      }
      if (path === '/v1/sessions') {
        uploadedSessions.push(...(body.sessions as Record<string, unknown>[]));
        return Response.json({ results: (body.sessions as unknown[]).map((_, index) => ({ index, status: 'accepted' })) });
      }
      return Response.json({ results: (body.usage as unknown[]).map((_, index) => ({ index, status: 'accepted' })) });
    });

    const subject = new Collector({
      configDir, sourceHome: source, tokens: new FileTokenStore(configDir),
      fetch: fetchMock as unknown as typeof fetch, now: () => new Date('2026-12-14T08:00:00Z'), sleep: async () => {}, platform: 'darwin',
    });
    await subject.pair({ code: 'AAAA-BBBB', server: 'http://127.0.0.1:18600', name: 'Mac' });

    await subject.sync();
    expect(summarizeCalls).toHaveLength(1);
    expect(uploadedSessions[0]).toMatchObject({
      externalId: 'thread-x',
      taskSummary: '新增管理员后台密码与用户管理功能',
      taskStatus: 'done',
      nextSteps: ['验证多角色登录权限'],
      summarySource: 'collector_llm',
    });
    // Cache file exists locally
    const cache = JSON.parse(readFileSync(join(configDir, 'summaries.json'), 'utf8')) as Record<string, unknown>;
    expect(Object.keys(cache)).toContain('codex:thread-x');

    // Second sync with unchanged logs and revision hits cache / no new summarize call
    await subject.sync();
    expect(summarizeCalls).toHaveLength(1);

    // Model revision change triggers re-summarization and re-upload
    revision = 'rev-2';
    await subject.sync({ forceHeartbeat: true });
    expect(summarizeCalls).toHaveLength(2);
    expect(uploadedSessions.at(-1)).toMatchObject({
      externalId: 'thread-x',
      taskSummary: '完成管理员后台与用户管理升级',
      summarySource: 'collector_llm',
    });

    // When org disables uploadPrompts, never sends summaries or calls summarize endpoint
    uploadPrompts = false;
    revision = 'rev-3';
    await subject.sync({ forceHeartbeat: true });
    expect(summarizeCalls).toHaveLength(2);
    expect(uploadedSessions.at(-1)).not.toHaveProperty('taskSummary');
    expect(uploadedSessions.at(-1)).not.toHaveProperty('promptSummary');
    expect(uploadedSessions.at(-1)).not.toHaveProperty('nextSteps');
  });
});
