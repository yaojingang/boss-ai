import { appendFileSync, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { emptyToolCounts } from '../../../packages/contracts/src/collector.js';
import { Collector } from '../src/collector.js';
import { FileTokenStore } from '../src/token-store.js';

let source: string;
let configDir: string;
const line = (row: unknown) => `${JSON.stringify(row)}\n`;

function writeCodex(name: string, id: string, total: number, cwd = '/Users/me/boss-ai') {
  const day = join(source, '.codex/sessions/2026/11/09');
  mkdirSync(day, { recursive: true });
  writeFileSync(join(day, `${name}.jsonl`), [
    line({ type: 'session_meta', timestamp: '2026-11-09T01:00:00Z', payload: { id, cwd, source: 'vscode' } }),
    line({ type: 'response_item', timestamp: '2026-11-09T01:00:01Z', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '做 W2' }] } }),
    line({ type: 'event_msg', timestamp: '2026-11-09T01:05:00Z', payload: { type: 'token_count', info: { total_token_usage: { total_tokens: total }, last_token_usage: { total_tokens: total, input_tokens: total, cached_input_tokens: 0, output_tokens: 0 } } } }),
  ].join(''));
}

interface Request { path: string; body: { sessions?: unknown[]; usage?: unknown[] }; auth: string | null }

function fakeServer(respond: (request: Request) => { status: number; body?: unknown; headers?: Record<string, string> } | undefined = () => undefined) {
  const requests: Request[] = [];
  const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
    const request = { path: new URL(url).pathname, body: JSON.parse(String(init.body)), auth: new Headers(init.headers).get('authorization') };
    if (request.path !== '/v1/devices/status') requests.push(request);
    const custom = respond(request);
    if (custom) return new Response(JSON.stringify(custom.body ?? {}), { status: custom.status, headers: custom.headers ?? {} });
    if (request.path === '/v1/devices/pair') return Response.json({ deviceId: 'device-1', token: 't'.repeat(43), member: { name: 'Acme 管理员' }, org: { name: 'Acme 团队' } }, { status: 201 });
    if (request.path === '/v1/devices/status') return Response.json({ uploadPrompts: true });
    const items: unknown[] = request.body.sessions ?? request.body.usage ?? [];
    return Response.json({ results: items.map((_, index) => ({ index, status: 'accepted' })) });
  });
  return { requests, fetchMock };
}

function collector(fetchMock: typeof fetch, now = new Date('2026-11-09T08:00:00Z')) {
  return new Collector({ configDir, sourceHome: source, tokens: new FileTokenStore(configDir), fetch: fetchMock, now: () => now, sleep: async () => {}, platform: 'darwin' });
}

beforeEach(() => {
  source = mkdtempSync(join(tmpdir(), 'boss-source-'));
  configDir = mkdtempSync(join(tmpdir(), 'boss-config-'));
  writeCodex('rollout-a', 'thread-a', 1000);
});

describe('pairing', () => {
  it('stores the server and device in config and the token separately with owner-only permissions', async () => {
    const server = fakeServer();
    const result = await collector(server.fetchMock as unknown as typeof fetch).pair({ code: 'k7f2-9qxd', server: 'http://127.0.0.1:18600', name: '我的 MacBook' });
    expect(result).toEqual({ member: 'Acme 管理员', org: 'Acme 团队' });
    expect(server.requests[0]!.body).toEqual({ code: 'k7f2-9qxd', name: '我的 MacBook', platform: 'darwin' });
    const config = JSON.parse(readFileSync(join(configDir, 'config.json'), 'utf8'));
    expect(config).toEqual({ server: 'http://127.0.0.1:18600', deviceId: 'device-1', deviceName: '我的 MacBook', member: 'Acme 管理员', org: 'Acme 团队', uploadPrompts: true });
    expect(JSON.stringify(config)).not.toContain('ttttt');
    expect(statSync(join(configDir, 'token')).mode & 0o777).toBe(0o600);
  });

  it('refuses plain HTTP to a non-loopback server', async () => {
    const server = fakeServer();
    await expect(collector(server.fetchMock as unknown as typeof fetch).pair({ code: 'AAAA-BBBB', server: 'http://boss.example.com', name: 'x' })).rejects.toThrow(/HTTPS/);
  });
});

describe('stale sync lock recovery', () => {
  it('allows one sync when another process tries to recover the same abandoned lock', async () => {
    const server = fakeServer();
    const subject = collector(server.fetchMock as unknown as typeof fetch);
    await subject.pair({ code: 'AAAA-BBBB', server: 'http://127.0.0.1:18600', name: 'x' });
    writeFileSync(join(configDir, 'sync.lock'), JSON.stringify({ pid: 2147483647, instance: 'abandoned' }));
    let competing: Promise<unknown> | undefined;
    let entered = false;
    const probe = vi.spyOn(process, 'kill').mockImplementation(() => {
      if (!entered) {
        entered = true;
        competing = subject.sync();
        void competing.catch(() => {});
      }
      throw Object.assign(new Error('dead process'), { code: 'ESRCH' });
    });
    try {
      const first = subject.sync();
      const results = await Promise.allSettled([first, competing!]);
      expect(entered).toBe(true);
      expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
      expect(server.requests.filter(request => request.path === '/v1/sessions')).toHaveLength(1);
    } finally { probe.mockRestore(); }
  });
});

describe('sync', () => {
  it('preserves pending uploads when adding a project after the original logs have disappeared', async () => {
    const first = join(source,'first'), second = join(source,'second'); mkdirSync(first); mkdirSync(second);
    writeCodex('allowed','allowed',10,first);
    let offline = true;
    const server = fakeServer(request=>request.path!=='/v1/devices/pair' && offline ? {status:503} : undefined);
    const subject = collector(server.fetchMock as unknown as typeof fetch);
    subject.addProject(first);
    await subject.pair({code:'AAAA-BBBB',server:'http://127.0.0.1:18600',name:'x'});
    await expect(subject.sync()).rejects.toThrow();
    rmSync(join(source,'.codex'),{recursive:true});
    subject.addProject(second); offline=false;
    expect((await subject.sync()).sessions).toBe(1);
    expect(JSON.stringify(server.requests)).not.toContain(first);
  });

  it('keeps uploads pending when acknowledgements are incomplete and never prints response text', async () => {
    let malformed = true;
    const server = fakeServer(request=>request.path==='/v1/sessions' && malformed ? {status:200,body:{results:[]}} : undefined);
    const subject=collector(server.fetchMock as unknown as typeof fetch);
    await subject.pair({code:'AAAA-BBBB',server:'http://127.0.0.1:18600',name:'x'});
    await expect(subject.sync()).rejects.toThrow(/响应不完整/);
    expect(subject.status()).toMatchObject({pendingSessions:1});
    rmSync(join(source,'.codex'),{recursive:true}); malformed=false;
    expect((await subject.sync()).usageRows).toBe(1);
  });

  it('reads organization privacy before sending summaries and reports parser diagnostics without log text', async () => {
    const server = fakeServer(request => request.path === '/v1/devices/status' ? { status: 200, body: { uploadPrompts: false } } : undefined);
    const subject = collector(server.fetchMock as unknown as typeof fetch);
    await subject.pair({ code: 'AAAA-BBBB', server: 'http://127.0.0.1:18600', name: 'x' });
    await subject.sync();
    expect(server.requests[1]!.body.sessions![0]).not.toHaveProperty('promptSummary');
    writeFileSync(join(source, '.codex/sessions/2026/11/09/rollout-a.jsonl'), '{"future_format":"secret log data"}\n');
    await subject.sync();
    const reports = server.fetchMock.mock.calls.filter(call => String(call[0]).endsWith('/v1/devices/status')).map(call => JSON.parse(String(call[1]?.body)));
    expect(reports.at(-1)).toMatchObject({ parseErrors: 1, pendingSessions: 0 });
    expect(JSON.stringify(reports)).not.toContain('secret log data');
    expect(JSON.stringify(reports)).not.toContain(source);
  });
  it('durably retries offline uploads after the source logs are removed', async () => {
    let offline = true;
    const server = fakeServer(request => request.path !== '/v1/devices/pair' && offline ? { status: 503 } : undefined);
    const subject = collector(server.fetchMock as unknown as typeof fetch);
    await subject.pair({ code: 'AAAA-BBBB', server: 'http://127.0.0.1:18600', name: 'x' });
    await expect(subject.sync()).rejects.toThrow(/上传失败/);
    expect(subject.status()).toMatchObject({ pendingSessions: 1, pendingUsageRows: 1, lastError: '上传失败（503）' });
    const queued = readFileSync(join(configDir, 'pending.json'), 'utf8');
    expect(queued).not.toContain('Bearer');
    expect(queued).not.toContain(source);
    expect(statSync(join(configDir, 'pending.json')).mode & 0o777).toBe(0o600);
    rmSync(join(source, '.codex'), { recursive: true });
    offline = false;
    const fresh = collector(server.fetchMock as unknown as typeof fetch);
    expect(await fresh.sync()).toMatchObject({ sessions: 1, usageRows: 1, rejected: 0 });
    expect(server.requests.at(-2)!.body.sessions).toEqual([expect.objectContaining({ externalId: 'thread-a' })]);
    expect(fresh.status()).toMatchObject({ pendingSessions: 0, pendingUsageRows: 0, lastError: null });
  });

  it('expires offline uploads after seven days and respects changed project and privacy settings', async () => {
    let offline = true;
    const server = fakeServer(request => request.path !== '/v1/devices/pair' && offline ? { status: 503 } : undefined);
    const subject = collector(server.fetchMock as unknown as typeof fetch);
    await subject.pair({ code: 'AAAA-BBBB', server: 'http://127.0.0.1:18600', name: 'x' });
    await expect(subject.sync()).rejects.toThrow();
    rmSync(join(source, '.codex'), { recursive: true });
    offline = false;
    const expired = collector(server.fetchMock as unknown as typeof fetch, new Date('2026-11-17T08:00:00Z'));
    expect((await expired.sync()).sessions).toBe(0);
    expect(expired.status()).toMatchObject({ pendingSessions: 0 });
    writeCodex('rollout-a', 'thread-a', 1000);
    offline = true;
    await expect(subject.sync({ full: true })).rejects.toThrow();
    subject.setUploadPrompts(false);
    rmSync(join(source, '.codex'), { recursive: true });
    offline = false;
    await subject.sync();
    expect(server.requests.at(-2)!.body.sessions![0]).not.toHaveProperty('promptSummary');
    writeCodex('rollout-a', 'thread-a', 1000);
    offline = true;
    await expect(subject.sync({ full: true })).rejects.toThrow();
    subject.clearProjects();
    offline = false;
    expect((await subject.sync()).sessions).toBe(0);
  });

  it('reports malformed logs without committing their signature as a successful sync', async () => {
    const path = join(source, '.codex/sessions/2026/11/09/rollout-a.jsonl');
    writeFileSync(path, '{invalid}\n');
    const server = fakeServer();
    const subject = collector(server.fetchMock as unknown as typeof fetch);
    await subject.pair({ code: 'AAAA-BBBB', server: 'http://127.0.0.1:18600', name: 'x' });
    await subject.sync();
    expect(subject.status()).toMatchObject({ parseErrors: 1 });
    expect(JSON.parse(readFileSync(join(configDir, 'state.json'), 'utf8')).groups).toEqual({});
    writeCodex('rollout-a', 'thread-a', 1000);
    expect((await subject.sync()).sessions).toBe(1);
    expect(subject.status()).toMatchObject({ parseErrors: 0 });
  });

  it('discovers long-running sessions updated outside the recent date directories', async () => {
    const old = join(source, '.codex/sessions/2026/09/01');
    mkdirSync(old, { recursive: true });
    writeFileSync(join(old, 'long.jsonl'), readFileSync(join(source, '.codex/sessions/2026/11/09/rollout-a.jsonl'), 'utf8').replaceAll('thread-a', 'long-thread'));
    const server = fakeServer();
    const subject = collector(server.fetchMock as unknown as typeof fetch);
    await subject.pair({ code: 'AAAA-BBBB', server: 'http://127.0.0.1:18600', name: 'x' });
    expect((await subject.sync()).sessions).toBe(2);
    appendFileSync(join(old, 'long.jsonl'), line({ type: 'event_msg', timestamp: '2026-11-09T03:00:00Z', payload: { type: 'token_count', info: { total_token_usage: { total_tokens: 1100 }, last_token_usage: { input_tokens: 100, total_tokens: 100 } } } }));
    expect((await subject.sync()).usageRows).toBe(2);
  });
  it('recovers only locks belonging to a process that no longer exists', async () => {
    const server = fakeServer();
    const subject = collector(server.fetchMock as unknown as typeof fetch);
    await subject.pair({ code: 'AAAA-BBBB', server: 'http://127.0.0.1:18600', name: 'x' });
    writeFileSync(join(configDir, 'sync.lock'), JSON.stringify({ pid: 2147483647, instance: 'abandoned' }));
    expect((await subject.sync()).sessions).toBe(1);
    writeFileSync(join(configDir, 'sync.lock'), '{invalid');
    await expect(subject.sync()).rejects.toThrow(/锁文件/);
  });
  it('does not allow a manual sync to race with a running automatic sync', async () => {
    const server = fakeServer();
    let release!: () => void;
    let started!: () => void;
    const uploading = new Promise<void>(resolve => { started = resolve; });
    const blocked = new Promise<void>(resolve => { release = resolve; });
    let held = false;
    const fetchMock: typeof fetch = async (input, init) => {
      if (String(input).endsWith('/v1/sessions') && !held) { held = true; started(); await blocked; }
      return server.fetchMock(String(input), init!);
    };
    const subject = collector(fetchMock);
    await subject.pair({ code: 'AAAA-BBBB', server: 'http://127.0.0.1:18600', name: 'x' });
    const first = subject.sync();
    await uploading;
    try { await expect(collector(fetchMock).sync()).rejects.toThrow(/同步.*运行/); }
    finally { release(); await first; }
    expect((await subject.sync()).sessions).toBe(0);
  });
  it('uploads sessions before usage with the device token, then only changed sessions next time', async () => {
    const server = fakeServer();
    const subject = collector(server.fetchMock as unknown as typeof fetch);
    await subject.pair({ code: 'AAAA-BBBB', server: 'http://127.0.0.1:18600', name: 'x' });
    const first = await subject.sync();
    expect(first).toMatchObject({ sessions: 1, usageRows: 1, rejected: 0 });
    expect(server.requests.slice(1).map(request => request.path)).toEqual(['/v1/sessions', '/v1/usage']);
    expect(server.requests[1]!.auth).toBe(`Bearer ${'t'.repeat(43)}`);
    expect(server.requests[1]!.body.sessions![0]).toMatchObject({ externalId: 'thread-a', promptSummary: '做 W2' });

    expect((await subject.sync()).sessions).toBe(0);
    writeCodex('rollout-b', 'thread-b', 50);
    const third = await subject.sync();
    expect(third.sessions).toBe(1);
    expect(server.requests.at(-2)!.body.sessions!.map(item => (item as { externalId: string }).externalId)).toEqual(['thread-b']);
  });

  it('keeps sessions with rejected rows for the next run', async () => {
    let reject = true;
    const server = fakeServer(request => (request.path === '/v1/usage' && reject
      ? { status: 200, body: { results: [{ index: 0, status: 'rejected', reason: 'UNKNOWN_SESSION' }] } } : undefined));
    const subject = collector(server.fetchMock as unknown as typeof fetch);
    await subject.pair({ code: 'AAAA-BBBB', server: 'http://127.0.0.1:18600', name: 'x' });
    expect((await subject.sync()).rejected).toBe(1);
    expect(subject.status()).toMatchObject({pendingSessions:1,lastError:'部分数据被拒，请运行 sync 查看原因'});
    reject = false;
    expect((await subject.sync()).sessions).toBe(1);
    expect(subject.status()).toMatchObject({pendingSessions:0,lastError:null});
  });

  it('waits and retries when the server rate-limits', async () => {
    let limited = 1;
    const server = fakeServer(request => (request.path === '/v1/sessions' && limited-- > 0 ? { status: 429, headers: { 'Retry-After': '2' } } : undefined));
    const sleep = vi.fn(async () => {});
    const subject = new Collector({ configDir, sourceHome: source, tokens: new FileTokenStore(configDir), fetch: server.fetchMock as unknown as typeof fetch, now: () => new Date('2026-11-09T08:00:00Z'), sleep, platform: 'darwin' });
    await subject.pair({ code: 'AAAA-BBBB', server: 'http://127.0.0.1:18600', name: 'x' });
    expect((await subject.sync()).sessions).toBe(1);
    expect(sleep).toHaveBeenCalledWith(2000);
  });

  it('asks to pair again when the token is revoked', async () => {
    const server = fakeServer(request => (request.path === '/v1/sessions' ? { status: 401, body: { error: 'UNAUTHENTICATED' } } : undefined));
    const subject = collector(server.fetchMock as unknown as typeof fetch);
    await subject.pair({ code: 'AAAA-BBBB', server: 'http://127.0.0.1:18600', name: 'x' });
    await expect(subject.sync()).rejects.toThrow(/重新配对/);
  });

  it('drops prompt summaries when the employee turns them off', async () => {
    const server = fakeServer();
    const subject = collector(server.fetchMock as unknown as typeof fetch);
    await subject.pair({ code: 'AAAA-BBBB', server: 'http://127.0.0.1:18600', name: 'x' });
    subject.setUploadPrompts(false);
    await subject.sync();
    expect(server.requests[1]!.body.sessions![0]).not.toHaveProperty('promptSummary');
  });

  it('reparses a session whose log grew', async () => {
    const server = fakeServer();
    const subject = collector(server.fetchMock as unknown as typeof fetch);
    await subject.pair({ code: 'AAAA-BBBB', server: 'http://127.0.0.1:18600', name: 'x' });
    await subject.sync();
    appendFileSync(join(source, '.codex/sessions/2026/11/09/rollout-a.jsonl'),
      line({ type: 'event_msg', timestamp: '2026-11-09T02:05:00Z', payload: { type: 'token_count', info: { total_token_usage: { total_tokens: 1500 }, last_token_usage: { total_tokens: 500, input_tokens: 500, cached_input_tokens: 0, output_tokens: 0 } } } }));
    const next = await subject.sync();
    expect(next).toMatchObject({ sessions: 1, usageRows: 2 });
  });
});

describe('dry run and status', () => {
  it('previews the effective prompt-upload setting', async () => {
    const server = fakeServer();
    const subject = collector(server.fetchMock as unknown as typeof fetch);
    await subject.pair({ code: 'AAAA-BBBB', server: 'http://127.0.0.1:18600', name: 'x' });
    subject.setUploadPrompts(false);
    expect((await subject.scan()).samples[0]?.promptSummary).toBeNull();
  });
  it('previews without sending anything', async () => {
    const server = fakeServer();
    const preview = await collector(server.fetchMock as unknown as typeof fetch).scan();
    expect(preview.summary).toEqual({ sessions: 1, usageRows: 1, tokens: { ...emptyToolCounts(), codex: 1000 } });
    expect(preview.samples[0]).toEqual({ tool: 'codex', project: 'boss-ai', promptSummary: '做 W2' });
    expect(server.requests).toEqual([]);
  });

  it('reports pairing and last sync', async () => {
    const server = fakeServer();
    const subject = collector(server.fetchMock as unknown as typeof fetch);
    expect(subject.status()).toEqual({ paired: false });
    await subject.pair({ code: 'AAAA-BBBB', server: 'http://127.0.0.1:18600', name: 'x' });
    await subject.sync();
    expect(subject.status()).toMatchObject({ paired: true, server: 'http://127.0.0.1:18600', member: 'Acme 管理员', lastSyncAt: '2026-11-09T08:00:00.000Z', trackedSessions: 1 });
  });
});

describe('project allowlist in preview and sync', () => {
  it('uploads only selected projects from both tools and keeps absolute paths local', async () => {
    const selected = join(source, 'work', 'Acme');
    mkdirSync(selected, { recursive: true });
    writeCodex('allowed', 'selected-codex', 25, selected);
    const claude = join(source, '.claude/projects/acme');
    mkdirSync(claude, { recursive: true });
    writeFileSync(join(claude, 'allowed.jsonl'), line({ type: 'assistant', cwd: selected,
      timestamp: '2026-11-09T02:00:00Z', message: { id: 'msg', model: 'claude', usage: { input_tokens: 5 } } }));
    const server = fakeServer();
    const subject = collector(server.fetchMock as unknown as typeof fetch);
    subject.addProject(selected);
    expect((await subject.scan()).summary.sessions).toBe(2);
    await subject.pair({ code: 'AAAA-BBBB', server: 'http://127.0.0.1:18600', name: 'x' });
    expect((await subject.sync()).sessions).toBe(2);
    const requests = server.requests.slice(1);
    expect(requests[0]!.body.sessions).toEqual(expect.arrayContaining([
      expect.objectContaining({ externalId: 'selected-codex', project: 'Acme' }),
      expect.objectContaining({ externalId: 'allowed', project: 'Acme' }),
    ]));
    expect(JSON.stringify(requests)).not.toContain(selected);
    expect(JSON.stringify(requests)).not.toContain('thread-a');
    expect(subject.status()).toMatchObject({ projectSelection: { mode: 'selected' } });
  });

  it('backfills newly allowed projects even after the incremental window has advanced', async () => {
    const first = join(source, 'first');
    const second = join(source, 'second');
    mkdirSync(first); mkdirSync(second);
    writeCodex('first', 'first', 10, first);
    writeCodex('second', 'second', 20, second);
    const server = fakeServer();
    const subject = collector(server.fetchMock as unknown as typeof fetch);
    subject.addProject(first);
    await subject.pair({ code: 'AAAA-BBBB', server: 'http://127.0.0.1:18600', name: 'x' });
    expect((await subject.sync()).sessions).toBe(1);
    expect((await subject.sync()).sessions).toBe(0);
    const later = collector(server.fetchMock as unknown as typeof fetch, new Date('2026-11-15T08:00:00Z'));
    later.addProject(second);
    expect((await later.sync()).sessions).toBe(2);
    later.clearProjects();
    expect((await later.scan()).summary.sessions).toBe(0);
    expect((await later.sync({ full: true })).sessions).toBe(0);
    later.allowAllProjects();
    expect((await later.scan()).summary.sessions).toBe(3);
  });

  it('applies selection changes through another CLI instance on the next automatic sync', async () => {
    const server = fakeServer();
    const subject = collector(server.fetchMock as unknown as typeof fetch);
    await subject.pair({ code: 'AAAA-BBBB', server: 'http://127.0.0.1:18600', name: 'x' });
    expect((await subject.sync()).sessions).toBe(1);
    collector(server.fetchMock as unknown as typeof fetch).clearProjects();
    writeCodex('new', 'new', 50);
    expect((await subject.sync()).sessions).toBe(0);
    expect((await subject.scan()).summary.sessions).toBe(0);
  });

  it('sends periodic keepalive heartbeat with discovered project names and applies remote policy updates immediately', async () => {
    const workA = join(source, 'work-alpha');
    const workB = join(source, 'work-beta');
    mkdirSync(workA, { recursive: true });
    mkdirSync(workB, { recursive: true });
    writeCodex('a1', 'a1', 120, workA);
    writeCodex('b1', 'b1', 150, workB);
    // 给 b2 写入含排除词的用户消息
    const b2File = join(source, '.codex/sessions/2026/11/09/b2.jsonl');
    writeFileSync(b2File, [
      { type: 'session_meta', timestamp: '2026-11-09T10:00:00Z', payload: { id: 'b2', cwd: workB } },
      { type: 'response_item', timestamp: '2026-11-09T10:01:00Z', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '帮我修改一下私人简历' }] } },
      { type: 'event_msg', timestamp: '2026-11-09T10:02:00Z', payload: { type: 'token_count', info: { total_token_usage: { total_tokens: 90 }, last_token_usage: { total_tokens: 90, input_tokens: 90 } } } },
    ].map(row => JSON.stringify(row)).join('\n'));

    let remotePolicy: Record<string, unknown> = { version: 0, mode: 'selected', enabledProjectKeys: [], excludeKeywords: [], mixedProjectRules: [], globalIncludeKeywords: [] };
    const statusBodies: Record<string, unknown>[] = [];
    const server = fakeServer(request => {
      if (request.path === '/v1/devices/status') {
        statusBodies.push(request.body as Record<string, unknown>);
        return { status: 200, body: { uploadPrompts: true, devicePolicy: remotePolicy } };
      }
      return undefined;
    });
    const subject = collector(server.fetchMock as unknown as typeof fetch);
    await subject.pair({ code: 'AAAA-BBBB', server: 'http://127.0.0.1:18600', name: 'x' });
    subject.clearProjects();
    // 即使空清单无会话上传，首次同步也会发送保活心跳并上报脱敏后的候选项目清单（绝不含绝对路径）
    const first = await subject.sync({ syncIntervalMinutes: 15 });
    expect(first).toMatchObject({ sessions: 0, heartbeatSent: true });
    expect(statusBodies.length).toBeGreaterThanOrEqual(1);
    const discovered = statusBodies[0]!.discoveredProjects as { projectKey: string; displayName: string }[];
    expect(discovered.map(item => item.displayName)).toEqual(expect.arrayContaining(['work-alpha', 'work-beta']));
    expect(JSON.stringify(statusBodies[0])).not.toContain(workA);
    expect(JSON.stringify(statusBodies[0])).not.toContain(workB);

    // 网页端勾选 work-beta 并配置排除词 "私人简历"
    const betaKey = discovered.find(item => item.displayName === 'work-beta')!.projectKey;
    remotePolicy = { version: 1, mode: 'selected', enabledProjectKeys: [betaKey], excludeKeywords: ['私人简历'], mixedProjectRules: [], globalIncludeKeywords: [] };
    const second = await subject.sync({ forceHeartbeat: true });
    // 仅上传 b1，b2 被本机排除词拦截，work-alpha 未勾选不上传
    expect(second).toMatchObject({ sessions: 1, policyVersion: 1 });
    const uploadedIds = server.requests.filter(r => r.path === '/v1/sessions')
      .flatMap(r => ((r.body as { sessions: { externalId: string }[] }).sessions).map(s => s.externalId));
    expect(uploadedIds).toEqual(['b1']);
    expect((await subject.scan()).filterStats).toMatchObject({ skippedByExcludeKeyword: 1 });

    // 回归：即使新勾选的策略没有新会话上传，也会立即回传 policySyncedVersion=2，且重配新设备会重置 policy.json 版本为 0
    remotePolicy = { version: 2, mode: 'selected', enabledProjectKeys: [], excludeKeywords: ['私人简历'], mixedProjectRules: [], globalIncludeKeywords: [] };
    statusBodies.length = 0;
    const third = await subject.sync({ forceHeartbeat: true });
    expect(third).toMatchObject({ sessions: 0, policyVersion: 2 });
    expect(statusBodies.at(-1)).toMatchObject({ policySyncedVersion: 2 });

    await subject.pair({ code: 'CCCC-DDDD', server: 'http://127.0.0.1:18600', name: 're-paired' });
    expect(subject.policyState().version).toBe(0);
  });
});
