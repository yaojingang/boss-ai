import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { NativeScheduler } from '../src/scheduler.js';

const directories: string[] = [];
const directory = () => { const value = mkdtempSync(join(tmpdir(), 'boss-scheduler-')); directories.push(value); return value; };
afterEach(() => { for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true }); });

describe('native collector scheduler', () => {
  it('preserves an existing system task when registration loses a race', () => {
    const home = directory(); const calls: string[] = [];
    const scheduler = new NativeScheduler({ platform: 'darwin', home, directory: join(home, 'config'), node: '/node', cli: '/cli', uid: 501,
      run(_file, args) { calls.push(args[0]!); throw new Error('Task exists'); } });
    expect(() => scheduler.install(60_000)).toThrow();
    expect(calls).not.toContain('bootout');
  });
  it('registers a per-user LaunchAgent with literal arguments and only local configuration', () => {
    const home = directory(); const calls: { file: string; args: readonly string[] }[] = []; let registered = false;
    const scheduler = new NativeScheduler({
      platform: 'darwin', home, directory: join(home, 'config'), node: '/node path/node', cli: '/app & path/cli.js', uid: 501,
      run(file, args) { calls.push({ file, args }); if (args[0] === 'print' || args[0] === '/Query') { if (!registered) throw new Error('not loaded'); } else if (args[0] === 'bootstrap' || args[0] === '/Create') registered = true; else if (args[0] === 'bootout' || args[0] === '/Delete') registered = false; return ''; }, environment: { BOSS_COLLECTOR_TOKEN_STORE: 'file' },
    });
    scheduler.install(900_000);
    const status = scheduler.status();
    expect(status).toMatchObject({ intervalMs: 900_000, platform: 'darwin' });
    const xml = readFileSync(status!.file, 'utf8');
    expect(xml).toContain('RunAtLoad'); expect(xml).toContain('_managed');
    expect(xml).toContain('/app &amp; path/cli.js');
    expect(xml).not.toMatch(/password|secret|token_value|BOSS_LLM/i);
    expect(calls.some(call => call.file === 'launchctl' && call.args[0] === 'bootstrap')).toBe(true);
    const instance = status!.instance;
    expect(scheduler.activate(instance, interval => interval)).toBe(900_000);
    scheduler.requestStop(() => false);
    expect(() => scheduler.activate(instance, () => { throw new Error('late collector started'); })).toThrow(/许可已失效/);
    expect(scheduler.status()?.enabled).toBe(false);
    scheduler.remove();
    expect(existsSync(status!.file)).toBe(false);
    expect(calls.some(call => call.args[0] === 'bootout')).toBe(true);
    expect(scheduler.status()).toBeNull();
  });

  it('creates an interactive, least-privilege Windows logon task without a shell', () => {
    const home = directory(); const calls: { file: string; args: readonly string[] }[] = []; let registered = false;
    const scheduler = new NativeScheduler({
      platform: 'win32', home, directory: join(home, 'config'), node: 'C:\\Node Path\\node.exe', cli: 'C:\\AI & Tools\\cli.js', user: 'ACME\\Staff',
      run(file, args) { calls.push({ file, args }); if (args[0] === 'print' || args[0] === '/Query') { if (!registered) throw new Error('not loaded'); } else if (args[0] === 'bootstrap' || args[0] === '/Create') registered = true; else if (args[0] === 'bootout' || args[0] === '/Delete') registered = false; return ''; },
    });
    scheduler.install(60_000);
    const status = scheduler.status()!; const xml = readFileSync(status.file, 'utf16le');
    expect(xml).toContain('<LogonTrigger>');
    expect(xml).toContain('<LogonType>InteractiveToken</LogonType>');
    expect(xml).toContain('<RunLevel>LeastPrivilege</RunLevel>');
    expect(xml).toContain('<MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>');
    expect(xml).toContain('AI &amp; Tools');
    expect(calls.some(call => call.file === 'schtasks.exe' && call.args.includes('/XML'))).toBe(true);
    expect(calls.some(call => call.args.includes('/Run'))).toBe(true);
    expect(calls.every(call => call.file !== 'cmd.exe')).toBe(true);
    scheduler.remove(); expect(scheduler.status()).toBeNull();
  });

  it('preserves existing registration files and cleans a failed registration', () => {
    const home = directory();
    const options = { platform: 'darwin' as const, home, directory: join(home, 'config'), node: '/node', cli: '/cli', uid: 501 };
    const scheduler = new NativeScheduler({ ...options, run() { throw new Error('fixture service unavailable'); } });
    expect(() => scheduler.install(60_000)).toThrow(/注册/);
    expect(scheduler.status()).toBeNull();
    let loaded = false;
    const working = new NativeScheduler({ ...options, run(_file, args) { if (args[0] === 'print' && !loaded) throw new Error('not loaded'); if (args[0] === 'bootstrap') loaded = true; return ''; } });
    working.install(60_000);
    const file = working.status()!.file;
    writeFileSync(file, 'user-owned content');
    expect(() => working.remove()).toThrow(/已修改/);
    expect(readFileSync(file, 'utf8')).toBe('user-owned content');
  });

  it('leaves unsupported platforms on session-only synchronization', () => {
    const home = directory();
    const scheduler = new NativeScheduler({ platform: 'linux', home, directory: join(home, 'config'), node: '/node', cli: '/cli' });
    expect(scheduler.supported).toBe(false);
    expect(() => scheduler.install(60_000)).toThrow(/平台/);
    expect(scheduler.status()).toBeNull();
  });

  it('registers and removes a Linux systemd --user service when systemd user bus is available', () => {
    const home = directory();
    const calls: { file: string; args: readonly string[] }[] = [];
    let enabled = false;
    const scheduler = new NativeScheduler({
      platform: 'linux', home, directory: join(home, 'config'), node: '/usr/bin/node', cli: '/opt/boss/cli.js',
      run(file, args) {
        calls.push({ file, args });
        if (args[1] === 'show-environment') return 'HOME=/home/dev';
        if (args[1] === 'is-enabled') { if (!enabled) throw new Error('disabled'); return 'enabled'; }
        if (args[1] === 'enable') enabled = true;
        if (args[1] === 'disable') enabled = false;
        return '';
      },
    });
    expect(scheduler.supported).toBe(true);
    scheduler.install(900_000);
    const status = scheduler.status()!;
    expect(status).toMatchObject({ platform: 'linux', enabled: true, intervalMs: 900_000 });
    const unit = readFileSync(status.file, 'utf8');
    expect(unit).toContain('Restart=on-failure');
    expect(unit).toContain('_managed');
    expect(calls.some(call => call.file === 'systemctl' && call.args.includes('enable'))).toBe(true);
    scheduler.remove();
    expect(existsSync(status.file)).toBe(false);
    expect(scheduler.status()).toBeNull();
  });
});
