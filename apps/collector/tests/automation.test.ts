import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AutomationState, parseInterval, runAutomaticSync } from '../src/automation.js';

const recovery = vi.hoisted(() => ({ beforeUnlink: null as (() => void) | null }));
vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return { ...fs, unlinkSync: (...args: Parameters<typeof fs.unlinkSync>) => {
    recovery.beforeUnlink?.();
    return fs.unlinkSync(...args);
  } };
});

const directories: string[] = [];
const directory = () => { const path = mkdtempSync(join(tmpdir(), 'boss-auto-')); directories.push(path); return path; };
afterEach(() => { vi.useRealTimers(); for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true }); });

describe('automatic collection', () => {
  it('keeps one reservation when two starters recover the same abandoned instance', () => {
    const path = directory();
    const state = new AutomationState(path);
    writeFileSync(join(path, 'automation.json'), JSON.stringify({ instance: 'old', pid: 2147483647, intervalMs: 60_000, startedAt: 0, stopRequested: false }));
    const claims: string[] = [];
    let entered = false;
    recovery.beforeUnlink = () => {
      if (!entered) {
        entered = true;
        try { claims.push(state.reserve(60_000)); } catch { /* 竞争者应被拒绝。 */ }
      }
    };
    try {
      claims.push(state.reserve(60_000));
      expect(entered).toBe(true);
      expect(claims).toHaveLength(1);
      expect(state.status()?.instance).toBe(claims[0]);
    } finally { recovery.beforeUnlink = null; }
  });
  it('preserves a stop request when a startup metadata write races with it', () => {
    const path = directory();
    const state = new AutomationState(path);
    const instance = state.reserve(60_000);
    const starting = readFileSync(join(path, 'automation.json'), 'utf8');
    state.stop();
    // 模拟启动进程基于旧快照回写 PID，停止请求仍必须有效。
    writeFileSync(join(path, 'automation.json'), starting);
    expect(state.continue(instance)).toBe(false);
    expect(state.status()).toMatchObject({ stopRequested: true });
    state.release(instance);
    expect(state.status()).toBeNull();
  });
  it('handles idle, invalid, and abandoned process state without stopping unrelated processes', () => {
    const path = directory();
    const state = new AutomationState(path);
    expect(state.status()).toBeNull();
    expect(state.stop()).toBe(false);
    expect(state.logs()).toContain('尚无');
    expect(() => state.attach('missing', process.pid)).toThrow(/失效/);
    writeFileSync(join(path, 'automation.json'), '{broken');
    expect(() => state.status()).toThrow(/状态无效/);
    writeFileSync(join(path, 'automation.json'), JSON.stringify({ instance: 'old', pid: 2147483647, intervalMs: 60_000, startedAt: 0, stopRequested: false }));
    expect(state.status()).toBeNull();
    const instance = state.reserve(60_000);
    expect(state.status()).toMatchObject({ instance });
    state.release(instance);
  });

  it('rotates bounded logs without including any provider response', () => {
    const state = new AutomationState(directory());
    writeFileSync(state.logFile, 'x'.repeat(1_048_577));
    state.log('计数');
    expect(readFileSync(`${state.logFile}.previous`, 'utf8')).toHaveLength(1_048_577);
    expect(state.logs()).toContain('计数');
  });
  it('accepts bounded minute/hour intervals', () => {
    expect(parseInterval('15m')).toBe(900_000);
    expect(parseInterval('2h')).toBe(7_200_000);
    for (const value of ['0m', '1s', '25h', '15', '-1m', 'NaNm']) expect(() => parseInterval(value)).toThrow(/间隔/);
  });

  it('runs immediately, waits between syncs, and continues after failures', async () => {
    const state = new AutomationState(directory());
    const instance = state.reserve(60_000);
    state.attach(instance, process.pid);
    const sync = vi.fn().mockRejectedValueOnce(new Error('secret value')).mockResolvedValue({ sessions: 2, usageRows: 3, rejected: 0 });
    let waits = 0;
    await runAutomaticSync(state, instance, sync, async () => { if (++waits === 2) state.stop(); });
    expect(sync).toHaveBeenCalledTimes(2);
    const logs = readFileSync(state.logFile, 'utf8');
    expect(logs).toContain('同步失败');
    expect(logs).toContain('会话 2');
    expect(logs).not.toContain('secret value');
    expect(state.status()).toBeNull();
  });

  it('rejects a duplicate start and sends stop only to the owned instance', () => {
    const state = new AutomationState(directory());
    const instance = state.reserve(60_000);
    state.attach(instance, process.pid);
    expect(() => state.reserve(60_000)).toThrow(/运行/);
    state.release('wrong-instance');
    expect(state.status()).toMatchObject({ pid: process.pid, stopRequested: false });
    state.stop();
    expect(state.status()).toMatchObject({ stopRequested: true });
    expect(state.continue(instance)).toBe(false);
    state.release(instance);
    expect(state.status()).toBeNull();
  });

  it('waits for a sync to finish before running another and stops before the next cycle', async () => {
    vi.useFakeTimers();
    const state = new AutomationState(directory());
    const instance = state.reserve(60_000);
    state.attach(instance, process.pid);
    let release!: () => void;
    const sync = vi.fn(() => new Promise<void>(resolve => { release = resolve; }));
    const run = runAutomaticSync(state, instance, sync);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(sync).toHaveBeenCalledTimes(1);
    state.stop();
    release();
    await run;
    expect(state.status()).toBeNull();
    expect(sync).toHaveBeenCalledTimes(1);
  });
});
