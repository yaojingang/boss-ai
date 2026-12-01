import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AutomationState } from '../src/automation.js';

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
});
