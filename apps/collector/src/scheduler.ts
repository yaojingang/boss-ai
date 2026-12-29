import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { userInfo } from 'node:os';
import { parseInterval } from './automation.js';

interface Options {
  readonly platform: string; readonly home: string; readonly directory: string; readonly node: string; readonly cli: string;
  readonly uid?: number; readonly user?: string; readonly execArgs?: readonly string[];
  readonly environment?: Readonly<Record<string, string | undefined>>;
  readonly run?: (file: string, args: readonly string[]) => string;
}
interface Registration { readonly platform: string; readonly intervalMs: number; readonly checksum: string; readonly instance: string; readonly stopping?: boolean }
const escape = (value: string) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
const hash = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const windowsArgument = (value: string) => '"' + value.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/g, '$1$1') + '"';
const systemdArgument = (value: string) => '"' + value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%') + '"';

/** 用户级自启；任务配置只携带本机目录和命令，设备令牌仍由原令牌存储读取。 */
export class NativeScheduler {
  readonly supported: boolean;
  private readonly label: string;
  private readonly serviceName: string;
  private readonly file: string;
  private readonly record: string;
  private readonly run: NonNullable<Options['run']>;
  constructor(private readonly options: Options) {
    this.run = options.run ?? ((file, args) => execFileSync(file, [...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));
    this.label = 'com.liekan.boss-collector.' + hash(resolve(options.directory)).slice(0, 16);
    this.serviceName = `${this.label}.service`;
    if (options.platform === 'darwin') {
      this.supported = true;
      this.file = join(options.home, 'Library/LaunchAgents', this.label + '.plist');
    } else if (options.platform === 'win32') {
      this.supported = true;
      this.file = join(options.directory, 'autostart-task.xml');
    } else if (options.platform === 'linux') {
      this.supported = this.hasSystemdUser();
      this.file = join(options.home, '.config/systemd/user', this.serviceName);
    } else {
      this.supported = false;
      this.file = join(options.directory, 'autostart.disabled');
    }
    this.record = join(options.directory, 'autostart.json');
  }
  private hasSystemdUser(): boolean {
    try {
      this.run('systemctl', ['--user', 'show-environment']);
      return true;
    } catch {
      return false;
    }
  }
  private target() { return `gui/${this.options.uid ?? process.getuid?.() ?? 0}/${this.label}`; }
  private unregister() {
    if (this.options.platform === 'darwin') this.run('launchctl', ['bootout', this.target()]);
    else if (this.options.platform === 'linux') {
      this.run('systemctl', ['--user', 'disable', '--now', this.serviceName]);
      try { this.run('systemctl', ['--user', 'daemon-reload']); } catch { /* 清理即可 */ }
    } else this.run('schtasks.exe', ['/Delete', '/TN', this.label, '/F']);
  }
  private locked<T>(action: () => T): T {
    mkdirSync(this.options.directory, { recursive: true, mode: 0o700 });
    const file = join(this.options.directory, 'autostart.lock'); let fd: number;
    try { fd = openSync(file, 'wx', 0o600); } catch { throw Object.assign(new Error('自动启动正在变更，请稍后重试'), { code: 'SCHEDULER_BUSY' }); }
    try { return action(); } finally { closeSync(fd); unlinkSync(file); }
  }
  private registration(): Registration | null {
    if (!existsSync(this.record)) return null;
    let data: Registration;
    try { data = JSON.parse(readFileSync(this.record, 'utf8')) as Registration; }
    catch { throw new Error('自动启动记录无效，请检查本机 autostart.json'); }
    if (data.platform !== this.options.platform || !Number.isInteger(data.intervalMs) || data.intervalMs < 60_000 || data.intervalMs > 86_400_000) throw new Error('自动启动记录无效，请检查本机 autostart.json');
    if (!existsSync(this.file) || hash(readFileSync(this.file)) !== data.checksum) throw new Error('自动启动文件已修改，请先检查本机任务配置');
    if (typeof data.instance !== 'string' || !data.instance) throw new Error('自动启动记录无效，请检查本机 autostart.json');
    return data;
  }
  private registered() {
    try {
      if (this.options.platform === 'darwin') this.run('launchctl', ['print', this.target()]);
      else if (this.options.platform === 'linux') this.run('systemctl', ['--user', 'is-enabled', this.serviceName]);
      else this.run('schtasks.exe', ['/Query', '/TN', this.label]);
      return true;
    } catch { return false; }
  }
  status(): (Registration & { readonly file: string; readonly enabled: boolean; readonly registered: boolean }) | null {
    const data = this.registration(); if (!data) return null;
    const registered = this.registered();
    return { ...data, file: this.file, enabled: registered && !data.stopping, registered };
  }
  activate<T>(instance: string, action: (intervalMs: number) => T): T {
    return this.locked(() => {
      const current = this.registration();
      if (!current || current.instance !== instance || current.stopping) throw new Error('自动启动许可已失效');
      return action(current.intervalMs);
    });
  }
  requestStop(stop: () => boolean) {
    return this.locked(() => {
      const current = this.registration();
      if (current) {
        const temp = this.record + '.' + randomUUID() + '.tmp';
        writeFileSync(temp, JSON.stringify({ ...current, stopping: true }), { mode: 0o600, flag: 'wx' }); renameSync(temp, this.record);
      }
      return stop();
    });
  }
  install(intervalMs: number) {
    return this.locked(() => this.installUnlocked(intervalMs));
  }
  private installUnlocked(intervalMs: number) {
    if (!this.supported) throw new Error('当前平台支持本次后台运行；原生开机自启支持 macOS、Windows 与启用 systemd 的 Linux');
    parseInterval(`${intervalMs / 60_000}m`);
    if (this.status() || existsSync(this.file)) throw new Error('自动启动已配置，请先运行 stop；已有任务文件会保留');
    if (this.registered()) throw new Error('系统中已有同名任务，请先检查任务归属');
    const environment = this.options.environment ?? {};
    const instance = randomUUID();
    const args = [...this.options.execArgs ?? [], this.options.cli, '_managed', '--directory', this.options.directory, '--registration', instance];
    if (environment.BOSS_COLLECTOR_SOURCE_HOME) args.push('--source-home', environment.BOSS_COLLECTOR_SOURCE_HOME);
    if (environment.BOSS_COLLECTOR_TOKEN_STORE) args.push('--token-store', environment.BOSS_COLLECTOR_TOKEN_STORE);
    const username = this.options.user ?? [process.env.USERDOMAIN, userInfo().username].filter(Boolean).join('\\');
    const text = this.options.platform === 'darwin'
      ? `<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd"><plist version="1.0"><dict><key>Label</key><string>${escape(this.label)}</string><key>ProgramArguments</key><array>${[this.options.node, ...args].map(value => '<string>' + escape(value) + '</string>').join('')}</array><key>EnvironmentVariables</key><dict><key>HOME</key><string>${escape(this.options.home)}</string></dict><key>RunAtLoad</key><true/><key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict><key>ThrottleInterval</key><integer>30</integer><key>StandardOutPath</key><string>${escape(join(this.options.directory, 'scheduler.log'))}</string><key>StandardErrorPath</key><string>${escape(join(this.options.directory, 'scheduler.log'))}</string></dict></plist>`
      : this.options.platform === 'linux'
        ? `[Unit]\nDescription=BOSS AI Collector\nAfter=network-online.target\n\n[Service]\nType=simple\nEnvironment="HOME=${this.options.home.replace(/"/g, '\\"')}"\nExecStart=${[this.options.node, ...args].map(systemdArgument).join(' ')}\nRestart=on-failure\nRestartSec=30\nStandardOutput=append:${join(this.options.directory, 'scheduler.log')}\nStandardError=append:${join(this.options.directory, 'scheduler.log')}\n\n[Install]\nWantedBy=default.target\n`
        : `<?xml version="1.0" encoding="UTF-16"?><Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task"><Triggers><LogonTrigger><Enabled>true</Enabled><UserId>${escape(username)}</UserId></LogonTrigger></Triggers><Principals><Principal id="CurrentUser"><UserId>${escape(username)}</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals><Settings><MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy><DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries><StopIfGoingOnBatteries>false</StopIfGoingOnBatteries><ExecutionTimeLimit>PT0S</ExecutionTimeLimit><StartWhenAvailable>true</StartWhenAvailable></Settings><Actions Context="CurrentUser"><Exec><Command>${escape(this.options.node)}</Command><Arguments>${escape(args.map(windowsArgument).join(' '))}</Arguments></Exec></Actions></Task>`;
    mkdirSync(this.options.directory, { recursive: true, mode: 0o700 });
    if (this.options.platform === 'darwin' || this.options.platform === 'linux') mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
    writeFileSync(join(this.options.directory, 'scheduler.log'), '', { flag: 'a', mode: 0o600 });
    writeFileSync(this.file, this.options.platform === 'win32' ? '\ufeff' + text : text, { flag: 'wx', mode: 0o600, encoding: this.options.platform === 'win32' ? 'utf16le' : 'utf8' });
    let created = false;
    try {
      writeFileSync(this.record, JSON.stringify({ platform: this.options.platform, intervalMs, instance, checksum: hash(readFileSync(this.file)) }), { flag: 'wx', mode: 0o600 });
      if (this.options.platform === 'darwin') {
        this.run('launchctl', ['bootstrap', this.target().split('/').slice(0, 2).join('/'), this.file]);
        created = true;
      } else if (this.options.platform === 'linux') {
        this.run('systemctl', ['--user', 'daemon-reload']);
        this.run('systemctl', ['--user', 'enable', '--now', this.serviceName]);
        created = true;
      } else {
        this.run('schtasks.exe', ['/Create', '/TN', this.label, '/XML', this.file]);
        created = true;
        this.run('schtasks.exe', ['/Run', '/TN', this.label]);
      }
    } catch {
      if (created) { try { this.unregister(); } catch { /* 保留启动许可撤销，迟到任务不会执行采集。 */ } }
      if (existsSync(this.file)) unlinkSync(this.file);
      if (existsSync(this.record)) unlinkSync(this.record);
      throw new Error('自动启动注册失败，请检查当前用户的任务服务');
    }
  }
  remove() {
    return this.locked(() => this.removeUnlocked());
  }
  private removeUnlocked() {
    const status = this.status(); if (!status) return;
    try { this.unregister(); } catch { if (status.registered) throw new Error('自动启动卸载失败，请稍后重试 stop'); }
    unlinkSync(this.file); unlinkSync(this.record);
  }
}
