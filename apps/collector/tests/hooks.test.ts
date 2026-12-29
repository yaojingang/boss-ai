import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { claimHookTrigger, HOOK_MARKER, installClaudeHook, uninstallClaudeHook } from '../src/hooks.js';

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'boss-hooks-')); });
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('claude code non-blocking hooks', () => {
  it('installs Stop and SessionEnd hooks idempotently while preserving existing settings', () => {
    const claudeDir = join(root, '.claude');
    mkdirSync(claudeDir, { recursive: true });
    const file = join(claudeDir, 'settings.json');
    writeFileSync(file, JSON.stringify({
      env: { KEEP_ME: '1' },
      hooks: {
        PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'my-guard' }] }],
        Stop: [{ hooks: [{ type: 'command', command: 'echo user-stop' }] }],
      },
    }, null, 2));

    const first = installClaudeHook(root);
    expect(first.updated).toBe(true);
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    expect(parsed.env).toEqual({ KEEP_ME: '1' });
    expect(parsed.hooks.PreToolUse).toHaveLength(1);
    expect(parsed.hooks.Stop).toHaveLength(2);
    expect(parsed.hooks.SessionEnd).toHaveLength(1);
    expect(JSON.stringify(parsed.hooks.Stop)).toContain('echo user-stop');
    expect(JSON.stringify(parsed.hooks.Stop)).toContain(HOOK_MARKER);

    // 重复安装保持幂等
    const second = installClaudeHook(root);
    expect(second.updated).toBe(false);

    // 卸载仅移除 BOSS AI 条目，用户条目保留
    const removed = uninstallClaudeHook(root);
    expect(removed.removed).toBe(true);
    const after = JSON.parse(readFileSync(file, 'utf8'));
    expect(after.env).toEqual({ KEEP_ME: '1' });
    expect(after.hooks.Stop).toEqual([{ hooks: [{ type: 'command', command: 'echo user-stop' }] }]);
    expect(after.hooks.SessionEnd).toBeUndefined();
  });

  it('refuses to overwrite malformed settings.json', () => {
    const claudeDir = join(root, '.claude');
    mkdirSync(claudeDir, { recursive: true });
    const file = join(claudeDir, 'settings.json');
    writeFileSync(file, '{invalid json');
    expect(() => installClaudeHook(root)).toThrow(/JSON/);
    expect(readFileSync(file, 'utf8')).toBe('{invalid json');
  });

  it('throttles repeated hook triggers within the cooldown window', () => {
    const configDir = join(root, 'config');
    expect(claimHookTrigger(configDir, 100_000, 60_000)).toBe(true);
    expect(claimHookTrigger(configDir, 130_000, 60_000)).toBe(false);
    expect(claimHookTrigger(configDir, 160_000, 60_000)).toBe(true);
  });
});
