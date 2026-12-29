import { execFile, execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AutomationState } from '../src/automation.js';

const execFileAsync = promisify(execFile);

const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
let root: string;
let configDir: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'boss-cli-')); configDir = join(root, 'config'); });
afterEach(async () => {
  const state = new AutomationState(configDir);
  state.stop();
  for (let index = 0; index < 50 && state.status(); index++) await new Promise(resolve => setTimeout(resolve, 100));
  rmSync(root, { recursive: true, force: true });
});
const run = (...args: string[]) => execFileSync(process.execPath, ['--import', 'tsx', cli, ...args], {
  env: { ...process.env, BOSS_COLLECTOR_HOME: configDir, BOSS_COLLECTOR_SOURCE_HOME: root, BOSS_COLLECTOR_TOKEN_STORE: 'file' },
  encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 10_000,
});

describe('collector commands', () => {
  it('rejects unexpected arguments before they can expand or clear project selection', () => {
    const project = join(root, 'Project'); mkdirSync(project);
    run('projects', 'add', project);
    const before = readFileSync(join(configDir, 'projects.json'), 'utf8');
    for (const args of [['projects', 'all', 'unexpected'], ['projects', 'clear', 'unexpected'], ['projects', 'all', '--since', '2026-11-01'], ['scan', '--since', '2026-02-31'], ['sycn']]) {
      expect(() => run(...args)).toThrow();
      expect(readFileSync(join(configDir, 'projects.json'), 'utf8')).toBe(before);
    }
  });
  it('provides project commands and previews an empty selection without pairing', () => {
    const project = join(root, 'Work Project'); mkdirSync(project);
    expect(run('--help')).toContain('projects add|remove');
    expect(run('projects', 'add', project)).toContain('指定项目');
    expect(run('projects', 'list')).toContain('Work Project');
    expect(run('scan')).toContain('会话 0');
    expect(run('projects', 'remove', project)).toContain('空清单');
    expect(run('projects', 'all')).toContain('全部项目');
    expect(run('projects', 'clear')).toContain('空清单');
    expect(run('status')).toContain('尚未配对');
    expect(run('stop')).toContain('未运行');
    expect(run('logs')).toContain('尚无');
    expect(() => run('projects', 'add')).toThrow();
    expect(() => run('start')).toThrow();
    expect(() => run('skill', 'install', 'unknown')).toThrow();
  });

  it('starts a detached worker, records a sync and stops it through its control file', async () => {
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, 'config.json'), JSON.stringify({ server: 'http://127.0.0.1:1', deviceId: 'test', deviceName: 'test', member: 'test', org: 'test', uploadPrompts: false }));
    writeFileSync(join(configDir, 'token'), 't'.repeat(43), { mode: 0o600 });
    expect(() => run('start')).toThrow();
    run('projects', 'clear');
    expect(run('start', '--every', '1m', '--session')).toContain('已启动');
    expect(run('status')).toContain('运行中');
    expect(() => run('start')).toThrow();
    const state = new AutomationState(configDir);
    for (let index = 0; index < 50 && !existsSync(state.logFile); index++) await new Promise(resolve => setTimeout(resolve, 100));
    expect(readFileSync(state.logFile, 'utf8')).toContain('会话 0');
    expect(run('stop')).toContain('已请求停止');
    for (let index = 0; index < 50 && state.status(); index++) await new Promise(resolve => setTimeout(resolve, 100));
    expect(state.status()).toBeNull();
  }, 15_000);

  it('discovers local projects as JSON and completes non-interactive one-shot setup', async () => {
    const workDir = join(root, 'boss-demo');
    mkdirSync(workDir, { recursive: true });
    const day = new Date().toISOString().slice(0, 10).split('-');
    const logDir = join(root, '.codex/sessions', ...day);
    mkdirSync(logDir, { recursive: true });
    const nowIso = new Date(Math.floor(Date.now() / 3_600_000) * 3_600_000).toISOString();
    writeFileSync(join(logDir, 'setup-session.jsonl'), [
      { type: 'session_meta', timestamp: nowIso, payload: { id: 'setup-1', cwd: workDir } },
      { type: 'response_item', timestamp: nowIso, payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '测试一键安装' }] } },
      { type: 'event_msg', timestamp: nowIso, payload: { type: 'token_count', info: { total_token_usage: { total_tokens: 120 }, last_token_usage: { total_tokens: 120, input_tokens: 120 } } } },
    ].map(row => JSON.stringify(row)).join('\n'));

    const discovered = JSON.parse(run('discover', '--json')) as { projects: { displayName: string; path: string; sessionCount: number }[] };
    expect(discovered.projects).toHaveLength(1);
    expect(discovered.projects[0]).toMatchObject({ displayName: 'boss-demo', sessionCount: 1 });

    const requests: string[] = [];
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', chunk => chunks.push(chunk as Buffer));
      req.on('end', () => {
        requests.push(req.url ?? '');
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        res.setHeader('Content-Type', 'application/json');
        if (req.url === '/v1/devices/pair') {
          res.statusCode = 201;
          res.end(JSON.stringify({ deviceId: 'dev-1', token: 't'.repeat(43), member: { name: '测试成员' }, org: { name: 'Acme' } }));
        } else if (req.url === '/v1/devices/status') {
          res.end(JSON.stringify({ uploadPrompts: true, devicePolicy: { version: 1, mode: 'selected', enabledProjectKeys: [], excludeKeywords: [], mixedProjectRules: [], globalIncludeKeywords: [] } }));
        } else {
          const items = body.sessions ?? body.usage ?? [];
          res.end(JSON.stringify({ results: items.map((_: unknown, index: number) => ({ index, status: 'accepted' })) }));
        }
      });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    try {
      // 回归：传入不存在目录时必须在消耗一次性配对码之前报错退出
      await expect(execFileAsync(process.execPath, ['--import', 'tsx', cli, 'setup', 'AAAA-BBBB', '--server', `http://127.0.0.1:${port}`, '--projects', join(root, 'missing-dir'), '--no-hook', '--session', '--yes'], {
        env: { ...process.env, BOSS_COLLECTOR_HOME: configDir, BOSS_COLLECTOR_SOURCE_HOME: root, BOSS_COLLECTOR_TOKEN_STORE: 'file' },
        encoding: 'utf8', timeout: 10_000,
      })).rejects.toThrow();
      expect(requests).toHaveLength(0);

      const { stdout: out } = await execFileAsync(process.execPath, ['--import', 'tsx', cli, 'setup', 'AAAA-BBBB', '--server', `http://127.0.0.1:${port}`, '--projects', workDir, '--no-hook', '--session', '--yes'], {
        env: { ...process.env, BOSS_COLLECTOR_HOME: configDir, BOSS_COLLECTOR_SOURCE_HOME: root, BOSS_COLLECTOR_TOKEN_STORE: 'file' },
        encoding: 'utf8', timeout: 10_000,
      });
      expect(out).toContain('1/5 已绑定');
      expect(out).toContain('5/5 首轮同步完成');
      expect(requests).toContain('/v1/devices/pair');
      expect(requests).toContain('/v1/devices/status');
      expect(run('status')).toContain('运行中');
      expect(run('stop')).toContain('已请求停止');
    } finally {
      server.close();
    }
  }, 15_000);
});
