import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { isSafeHomeLogPath } from '../../../packages/contracts/src/workbenches.js';
import { Collector } from '../src/collector.js';
import { discoverAll } from '../src/discover.js';
import { parseGroup } from '../src/parse.js';
import { FileTokenStore } from '../src/token-store.js';

const jsonl = (rows: unknown[]) => rows.map(row => JSON.stringify(row)).join('\n') + '\n';

describe('Top 10 AI workbench providers', () => {
  it('discovers and parses Antigravity, Gemini CLI, Cursor, WorkBuddy, OpenCode, Cline, Qwen Code, and Kimi Code', async () => {
    const home = mkdtempSync(join(tmpdir(), 'boss-top10-'));
    const since = new Date('2026-12-01T00:00:00Z');
    const until = new Date('2026-12-13T12:00:00Z');

    // 1. Antigravity（真实格式：<USER_REQUEST> 包装 + args 内带双引号字符串路径）
    const agDir = join(home, '.gemini/antigravity/brain/conv-ag-1/.system_generated/logs');
    mkdirSync(agDir, { recursive: true });
    writeFileSync(join(agDir, 'transcript.jsonl'), jsonl([
      { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-12T10:00:00Z', content: '<USER_REQUEST>\n排查 boss-ai 刷新问题\n</USER_REQUEST>\n<ADDITIONAL_METADATA>...</ADDITIONAL_METADATA>' },
      {
        step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-12-12T10:01:00Z',
        model: 'gemini-4-neon-high', input_tokens: 1200, cache_read_tokens: 4000, output_tokens: 300,
        tool_calls: [{ name: 'read_file', args: { Path: JSON.stringify(join(home, 'projects/boss-ai/apps/web/src/digest.tsx')) } }],
      },
    ]));
    mkdirSync(join(home, 'projects/boss-ai/.git'), { recursive: true });

    // 2. Gemini CLI
    const gemDir = join(home, '.gemini/tmp/my-app/chats');
    mkdirSync(gemDir, { recursive: true });
    writeFileSync(join(home, '.gemini/tmp/my-app/.project_root'), join(home, 'projects/boss-ai'));
    writeFileSync(join(gemDir, 'session-2026-12-12.json'), JSON.stringify({
      sessionId: 'gem-1',
      startTime: '2026-12-12T11:00:00Z',
      lastUpdated: '2026-12-12T11:05:00Z',
      messages: [
        { type: 'user', timestamp: '2026-12-12T11:00:00Z', content: '生成 SQL 迁移' },
        { type: 'gemini', timestamp: '2026-12-12T11:02:00Z', model: 'gemini-2.5-pro', tokens: { input: 2000, cached: 500, output: 250, thoughts: 50 } },
      ],
    }));

    // 3. Cursor (SQLite state.vscdb)
    const cursorDir = join(home, 'Library/Application Support/Cursor/User/globalStorage');
    mkdirSync(cursorDir, { recursive: true });
    const cursorDb = new DatabaseSync(join(cursorDir, 'state.vscdb'));
    cursorDb.exec('CREATE TABLE cursorDiskKV (key TEXT PRIMARY KEY, value TEXT)');
    const cursorAt = Date.parse('2026-12-12T12:15:00Z');
    cursorDb.prepare('INSERT INTO cursorDiskKV (key, value) VALUES (?, ?)').run(
      'composerData:comp-1',
      JSON.stringify({ createdAt: cursorAt, lastUpdatedAt: cursorAt + 60_000, name: '优化图表性能', modelConfig: { modelName: 'claude-3.7-sonnet' } }),
    );
    cursorDb.prepare('INSERT INTO cursorDiskKV (key, value) VALUES (?, ?)').run(
      'bubbleId:comp-1:b1',
      JSON.stringify({ type: 1, text: '优化图表性能', createdAt: cursorAt }),
    );
    cursorDb.prepare('INSERT INTO cursorDiskKV (key, value) VALUES (?, ?)').run(
      'bubbleId:comp-1:b2',
      JSON.stringify({ type: 2, createdAt: cursorAt + 30_000, tokenCount: { inputTokens: 1500, outputTokens: 400 }, modelInfo: { modelName: 'claude-3.7-sonnet' } }),
    );
    cursorDb.close();

    // 4. WorkBuddy (SQLite workbuddy.db)
    const wbDir = join(home, '.workbuddy');
    mkdirSync(wbDir, { recursive: true });
    const wbDb = new DatabaseSync(join(wbDir, 'workbuddy.db'));
    wbDb.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY, cwd TEXT, title TEXT, custom_title TEXT, model TEXT, created_at INTEGER, updated_at INTEGER, last_activity_at INTEGER);
      CREATE TABLE session_usage (session_id TEXT PRIMARY KEY, used INTEGER, size INTEGER, updated_at INTEGER, credit_json TEXT);
    `);
    const wbStart = Date.parse('2026-12-12T13:10:00Z');
    const wbEnd = Date.parse('2026-12-12T13:25:00Z');
    wbDb.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
      'wb-sess-1', join(home, 'projects/boss-ai'), '整理周报', null, 'deepseek-v4.1-flash', wbStart, wbEnd, wbEnd,
    );
    wbDb.prepare('INSERT INTO session_usage VALUES (?, ?, ?, ?, ?)').run(
      'wb-sess-1', 32000, 300000, wbEnd, JSON.stringify({ t1: 1.2, t2: 0.8 }),
    );
    wbDb.close();

    // 5. OpenCode
    const ocSessDir = join(home, '.local/share/opencode/storage/session/proj-1');
    const ocMsgDir = join(home, '.local/share/opencode/storage/message/ses_oc_1');
    mkdirSync(ocSessDir, { recursive: true });
    mkdirSync(ocMsgDir, { recursive: true });
    const ocAt = Date.parse('2026-12-12T14:05:00Z');
    writeFileSync(join(ocSessDir, 'ses_oc_1.json'), JSON.stringify({
      id: 'ses_oc_1', directory: join(home, 'projects/boss-ai'), title: '重构采集器', time: { created: ocAt, updated: ocAt + 120_000 },
    }));
    writeFileSync(join(ocMsgDir, 'msg_1.json'), JSON.stringify({
      id: 'msg_1', sessionID: 'ses_oc_1', role: 'user', time: { created: ocAt },
    }));
    writeFileSync(join(ocMsgDir, 'msg_2.json'), JSON.stringify({
      id: 'msg_2', sessionID: 'ses_oc_1', role: 'assistant', modelID: 'gemini-3-pro-preview',
      tokens: { input: 5000, output: 300, reasoning: 200, cache: { read: 1000, write: 100 } },
      time: { created: ocAt + 10_000, completed: ocAt + 40_000 },
    }));

    // 6. Cline / Roo Code
    const clineDir = join(home, '.cline/data/tasks/1797100000000');
    mkdirSync(clineDir, { recursive: true });
    const clineAt = Date.parse('2026-12-12T15:20:00Z');
    writeFileSync(join(clineDir, 'ui_messages.json'), JSON.stringify([
      {
        ts: clineAt, type: 'say', say: 'api_req_started',
        text: JSON.stringify({
          request: '<task>\n修复页面样式\n</task>',
          tokensIn: 1800, tokensOut: 350, cacheReads: 600, cacheWrites: 200, model: 'claude-sonnet-4',
        }),
      },
    ]));

    // 7. Qwen Code
    const qwenDir = join(home, '.qwen/projects/-Users-me-boss-ai/chats');
    mkdirSync(qwenDir, { recursive: true });
    writeFileSync(join(qwenDir, 'qwen-sess-1.jsonl'), jsonl([
      { type: 'user', cwd: join(home, 'projects/boss-ai'), timestamp: '2026-12-12T16:10:00Z', message: { content: '写单测' } },
      { type: 'assistant', cwd: join(home, 'projects/boss-ai'), timestamp: '2026-12-12T16:11:00Z', model: 'qwen3-coder-plus', usage: { input_tokens: 900, output_tokens: 210, cache_read_input_tokens: 300 } },
    ]));

    // 8. Kimi Code
    const kimiDir = join(home, '.kimi-code/sessions/wd_boss-ai_abc/session_kimi-1/agents/main');
    mkdirSync(kimiDir, { recursive: true });
    writeFileSync(join(home, '.kimi-code/sessions/wd_boss-ai_abc/session_kimi-1/state.json'), JSON.stringify({
      id: 'kimi-1', work_dir: join(home, 'projects/boss-ai'), title: '分析接口性能', model: 'kimi-k2-thinking',
    }));
    writeFileSync(join(kimiDir, 'wire.jsonl'), jsonl([
      { type: 'user', timestamp: '2026-12-12T17:00:00Z', content: '分析接口性能' },
      { type: 'assistant', timestamp: '2026-12-12T17:02:00Z', model: 'kimi-k2-thinking', usage: { prompt_tokens: 2400, completion_tokens: 500, cached_tokens: 800 } },
    ]));

    const groups = discoverAll(home, since, until);
    const toolsFound = new Set(groups.map(g => g.tool));
    expect(toolsFound).toEqual(new Set([
      'antigravity', 'gemini_cli', 'cursor', 'workbuddy', 'opencode', 'cline', 'qwen_code', 'kimi_code',
    ]));

    const sessions = [];
    let issues = 0;
    for (const group of groups) {
      const parsed = await parseGroup(group, () => { issues += 1; }, since);
      sessions.push(...parsed);
    }
    expect(issues).toBe(0);

    const byTool = Object.fromEntries(sessions.map(session => [session.tool, session]));
    expect(byTool.antigravity).toMatchObject({ externalId: 'conv-ag-1', project: 'boss-ai', turns: 1, promptSummary: '排查 boss-ai 刷新问题' });
    expect([...byTool.antigravity!.buckets.entries()]).toEqual([
      ['gemini-4-neon-high|2026-12-12T10:00:00.000Z', { input: 1200, output: 300, cacheRead: 4000, cacheWrite: 0 }],
    ]);

    expect(byTool.gemini_cli).toMatchObject({ externalId: 'gem-1', project: 'boss-ai', turns: 1, promptSummary: '生成 SQL 迁移' });
    expect([...byTool.gemini_cli!.buckets.entries()]).toEqual([
      ['gemini-2.5-pro|2026-12-12T11:00:00.000Z', { input: 1500, output: 300, cacheRead: 500, cacheWrite: 0 }],
    ]);

    expect(byTool.cursor).toMatchObject({ externalId: 'comp-1', promptSummary: '优化图表性能', turns: 1 });
    expect([...byTool.cursor!.buckets.entries()]).toEqual([
      ['claude-3.7-sonnet|2026-12-12T12:00:00.000Z', { input: 1500, output: 400, cacheRead: 0, cacheWrite: 0 }],
    ]);

    expect(byTool.workbuddy).toMatchObject({ externalId: 'wb-sess-1', project: 'boss-ai', promptSummary: '整理周报', turns: 2 });
    expect([...byTool.workbuddy!.buckets.entries()]).toEqual([
      ['deepseek-v4.1-flash|2026-12-12T13:00:00.000Z', { input: 32000, output: 0, cacheRead: 0, cacheWrite: 0 }],
    ]);

    expect(byTool.opencode).toMatchObject({ externalId: 'ses_oc_1', project: 'boss-ai', promptSummary: '重构采集器', turns: 1 });
    expect([...byTool.opencode!.buckets.entries()]).toEqual([
      ['gemini-3-pro-preview|2026-12-12T14:00:00.000Z', { input: 5000, output: 500, cacheRead: 1000, cacheWrite: 100 }],
    ]);

    expect(byTool.cline).toMatchObject({ externalId: '1797100000000', promptSummary: '修复页面样式', turns: 1 });
    expect([...byTool.cline!.buckets.entries()]).toEqual([
      ['claude-sonnet-4|2026-12-12T15:00:00.000Z', { input: 1800, output: 350, cacheRead: 600, cacheWrite: 200 }],
    ]);

    expect(byTool.qwen_code).toMatchObject({ externalId: 'qwen-sess-1', project: 'boss-ai', promptSummary: '写单测', turns: 1 });
    expect([...byTool.qwen_code!.buckets.entries()]).toEqual([
      ['qwen3-coder-plus|2026-12-12T16:00:00.000Z', { input: 900, output: 210, cacheRead: 300, cacheWrite: 0 }],
    ]);

    expect(byTool.kimi_code).toMatchObject({ externalId: 'kimi-1', project: 'boss-ai', promptSummary: '分析接口性能', turns: 1 });
    expect([...byTool.kimi_code!.buckets.entries()]).toEqual([
      ['kimi-k2-thinking|2026-12-12T17:00:00.000Z', { input: 1600, output: 500, cacheRead: 800, cacheWrite: 0 }],
    ]);
  });

  it('discovers and parses the remaining Top 20 workbenches plus custom workbenches and blocks unsafe paths', async () => {
    const home = mkdtempSync(join(tmpdir(), 'boss-top20-'));
    const configDir = mkdtempSync(join(tmpdir(), 'boss-top20-cfg-'));
    const since = new Date('2026-12-01T00:00:00Z');
    const until = new Date('2026-12-13T12:00:00Z');
    const projectDir = join(home, 'projects/boss-ai');
    mkdirSync(join(projectDir, '.git'), { recursive: true });

    // Roo Code
    const rooDir = join(home, '.roo/data/tasks/1797100000111');
    mkdirSync(rooDir, { recursive: true });
    writeFileSync(join(rooDir, 'ui_messages.json'), JSON.stringify([
      { ts: Date.parse('2026-12-12T08:00:00Z'), say: 'api_req_started', text: JSON.stringify({ request: '<task>写迁移</task>', tokensIn: 700, tokensOut: 120, model: 'claude-sonnet-4' }) },
    ]));

    // Windsurf cascade json
    const wsDir = join(home, '.codeium/windsurf/cascade');
    mkdirSync(wsDir, { recursive: true });
    writeFileSync(join(wsDir, 'wf-1.json'), JSON.stringify({
      id: 'wf-1', createdAt: '2026-12-12T09:00:00Z', model: 'swe-1',
      messages: [{ role: 'user', content: '重构组件' }, { role: 'assistant', timestamp: '2026-12-12T09:05:00Z', usage: { input_tokens: 1100, output_tokens: 240 } }],
    }));

    // Trae sessions json
    const traeDir = join(home, '.trae/sessions');
    mkdirSync(traeDir, { recursive: true });
    writeFileSync(join(traeDir, 'trae-1.json'), JSON.stringify({
      id: 'trae-1', createdAt: '2026-12-12T09:30:00Z', model: 'doubao-1.5-pro',
      messages: [{ role: 'user', content: '联调接口' }, { role: 'assistant', timestamp: '2026-12-12T09:35:00Z', usage: { prompt_tokens: 900, completion_tokens: 180 } }],
    }));

    // GitHub Copilot (VS Code chatSessions)
    const copDir = join(home, 'Library/Application Support/Code/User/workspaceStorage/ws1/chatSessions');
    mkdirSync(copDir, { recursive: true });
    writeFileSync(join(home, 'Library/Application Support/Code/User/workspaceStorage/ws1/workspace.json'), JSON.stringify({ folder: `file://${projectDir}` }));
    writeFileSync(join(copDir, 'cop-1.json'), JSON.stringify({
      sessionId: 'cop-1', creationDate: Date.parse('2026-12-12T10:00:00Z'), lastMessageDate: Date.parse('2026-12-12T10:10:00Z'),
      requests: [{ timestamp: Date.parse('2026-12-12T10:05:00Z'), modelId: 'gpt-4.1', message: { text: '优化 SQL' }, result: { metadata: { usage: { prompt_tokens: 600, completion_tokens: 150 } } } }],
    }));

    // Goose SQLite
    const gooseDir = join(home, '.local/share/goose/sessions');
    mkdirSync(gooseDir, { recursive: true });
    const gooseDb = new DatabaseSync(join(gooseDir, 'sessions.db'));
    gooseDb.exec('CREATE TABLE sessions (id TEXT, name TEXT, description TEXT, working_dir TEXT, created_at TEXT, updated_at TEXT, total_tokens INTEGER, input_tokens INTEGER, output_tokens INTEGER)');
    gooseDb.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      'goose-1', '重构服务', null, projectDir, '2026-12-12T11:00:00Z', '2026-12-12T11:20:00Z', 2400, 2000, 400,
    );
    gooseDb.close();

    // Augment
    const augDir = join(home, '.augment/sessions');
    mkdirSync(augDir, { recursive: true });
    writeFileSync(join(augDir, 'aug-1.json'), JSON.stringify({
      sessionId: 'aug-1', created: '2026-12-12T12:00:00Z', modified: '2026-12-12T12:15:00Z',
      chatHistory: [{ timestamp: '2026-12-12T12:05:00Z', exchange: { request_message: '生成测试', response_text: '已完成测试代码', usage: { input_tokens: 800, output_tokens: 220 }, model: 'claude-sonnet-4' } }],
    }));

    // Aider
    writeFileSync(join(home, '.aider.analytics.jsonl'), jsonl([
      { time: Date.parse('2026-12-12T13:05:00Z'), event: 'message_send', properties: { main_model: 'deepseek/deepseek-chat', prompt_tokens: 1500, completion_tokens: 300 } },
    ]));

    // Continue
    const contDir = join(home, '.continue/sessions');
    mkdirSync(contDir, { recursive: true });
    writeFileSync(join(contDir, 'cont-1.json'), JSON.stringify({
      sessionId: 'cont-1', title: '补齐文档', timestamp: '2026-12-12T14:00:00Z', model: 'qwen-max',
      history: [{ message: { role: 'user', content: '补齐文档' } }, { message: { role: 'assistant', usage: { input_tokens: 500, output_tokens: 140 } }, timestamp: '2026-12-12T14:05:00Z' }],
    }));

    // Amp
    const ampDir = join(home, '.local/share/amp/threads');
    mkdirSync(ampDir, { recursive: true });
    writeFileSync(join(ampDir, 'amp-1.json'), JSON.stringify({
      id: 'amp-1', title: '排查权限', createdAt: '2026-12-12T15:00:00Z', model: 'claude-opus-4',
      messages: [{ role: 'user', content: '排查权限' }, { role: 'assistant', timestamp: '2026-12-12T15:05:00Z', usage: { input_tokens: 950, output_tokens: 260 } }],
    }));

    // Cherry Studio
    const csDir = join(home, '.cherrystudio/sessions');
    mkdirSync(csDir, { recursive: true });
    writeFileSync(join(csDir, 'cs-1.json'), JSON.stringify({
      id: 'cs-1', title: '调研竞品方案', updatedAt: '2026-12-12T16:00:00Z', model: 'deepseek-r1',
      messages: [{ role: 'user', content: '调研竞品方案' }, { role: 'assistant', timestamp: '2026-12-12T16:05:00Z', usage: { prompt_tokens: 1200, completion_tokens: 450 } }],
    }));

    // Custom AI tool (e.g. AWS Kiro)
    const kiroDir = join(home, '.kiro/sessions');
    mkdirSync(kiroDir, { recursive: true });
    writeFileSync(join(kiroDir, 'kiro-1.jsonl'), jsonl([
      { role: 'user', cwd: projectDir, timestamp: '2026-12-12T17:00:00Z', content: '生成架构设计' },
      { role: 'assistant', cwd: projectDir, timestamp: '2026-12-12T17:05:00Z', model: 'claude-sonnet-4', usage: { input_tokens: 1300, output_tokens: 320 } },
    ]));

    const custom = { key: 'kiro_ide', name: 'AWS Kiro', preset: 'jsonl_generic' as const, logPaths: ['~/.kiro/sessions'], fileExtensions: ['.jsonl'] };
    const groups = discoverAll(home, since, until, [custom]);
    expect(new Set(groups.map(g => g.tool))).toEqual(new Set([
      'roo_code', 'windsurf', 'trae', 'github_copilot', 'goose', 'augment', 'aider', 'continue_dev', 'amp', 'cherry_studio', 'kiro_ide',
    ]));

    const sessions = [];
    for (const group of groups) sessions.push(...await parseGroup(group, () => {}, since));
    expect(new Set(sessions.map(s => s.tool))).toEqual(new Set([
      'roo_code', 'windsurf', 'trae', 'github_copilot', 'goose', 'augment', 'aider', 'continue_dev', 'amp', 'cherry_studio', 'kiro_ide',
    ]));

    // Live read-only probe via Collector
    const collector = new Collector({ configDir, sourceHome: home, tokens: new FileTokenStore(configDir), now: () => until });
    const probe = await collector.probeWorkbench({ key: 'kiro_ide', name: 'AWS Kiro', builtin: false, custom });
    expect(probe.status).toBe('ok');
    expect(probe.parsedSessions).toBe(1);
    expect(probe.totalTokens).toBe(1620);
    expect(probe.models).toEqual(['claude-sonnet-4']);

    // Safe path guardrails
    expect(isSafeHomeLogPath('~/.kiro/sessions')).toBe(true);
    expect(isSafeHomeLogPath('~/.ssh/id_rsa')).toBe(false);
    expect(isSafeHomeLogPath('~/../etc/passwd')).toBe(false);
    expect(isSafeHomeLogPath('/etc/passwd')).toBe(false);
  });
});
