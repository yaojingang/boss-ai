import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

interface Running {
  readonly instance: string;
  readonly pid: number | null;
  readonly intervalMs: number;
  readonly startedAt: number;
  readonly stopRequested: boolean;
}
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
const alive = (pid: number) => {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
};

export function parseInterval(input: string): number {
  const match = /^(\d+)(m|h)$/.exec(input);
  const interval = match ? Number(match[1]) * (match[2] === 'h' ? 3_600_000 : 60_000) : 0;
  if (!Number.isSafeInteger(interval) || interval < 60_000 || interval > 86_400_000) throw new Error('同步间隔应为 1m 到 24h，例如 15m');
  return interval;
}

/** 只通过带实例标识的本机控制文件停止任务，不向记录中的 PID 发送终止信号。 */
export class AutomationState {
  readonly logFile: string;
  private readonly file: string;
  constructor(directory: string) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    this.file = join(directory, 'automation.json');
    this.logFile = join(directory, 'automation.log');
  }

  private stopFile(instance: string) {
    return `${this.file}.stop.${createHash('sha256').update(instance).digest('hex')}`;
  }

  private read(): Running | null {
    if (!existsSync(this.file)) return null;
    try {
      const value = JSON.parse(readFileSync(this.file, 'utf8')) as Running;
      if (!value || typeof value.instance !== 'string' || !value.instance || !Number.isFinite(value.startedAt)
        || !(value.pid === null || Number.isSafeInteger(value.pid) && value.pid > 0)
        || !Number.isSafeInteger(value.intervalMs) || value.intervalMs < 60_000 || value.intervalMs > 86_400_000
        || typeof value.stopRequested !== 'boolean') throw new Error();
      return { ...value, stopRequested: value.stopRequested || existsSync(this.stopFile(value.instance)) };
    } catch { throw new Error('自动采集状态无效，请检查本机 automation.json'); }
  }

  private write(value: Running) {
    const temporary = `${this.file}.${process.pid}.tmp`;
    writeFileSync(temporary, JSON.stringify(value), { mode: 0o600 });
    renameSync(temporary, this.file);
  }

  status(): Running | null {
    const value = this.read();
    return value && (value.pid ? alive(value.pid) : Date.now() - value.startedAt < 30_000) ? value : null;
  }

  reserve(intervalMs: number): string {
    const recovery = `${this.file}.recovery`;
    let guard: number;
    try { guard = openSync(recovery, 'wx', 0o600); }
    catch { throw new Error('自动采集启动中，请稍后重试；状态异常时请检查本机 automation.json.recovery'); }
    try { return this.reserveUnlocked(intervalMs); }
    finally { closeSync(guard); unlinkSync(recovery); }
  }

  private reserveUnlocked(intervalMs: number): string {
    const previous = this.read();
    if (previous && (previous.pid ? alive(previous.pid) : Date.now() - previous.startedAt < 30_000)) throw new Error('自动采集已在运行，请先运行 stop');
    if (previous) this.release(previous.instance);
    const instance = randomUUID();
    try {
      writeFileSync(this.file, JSON.stringify({ instance, pid: null, intervalMs, startedAt: Date.now(), stopRequested: false }), { mode: 0o600, flag: 'wx' });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('自动采集已在运行，请先运行 stop');
      throw error;
    }
    return instance;
  }

  attach(instance: string, pid: number) {
    const value = this.read();
    if (!value || value.instance !== instance) throw new Error('自动采集实例已失效');
    this.write({ ...value, pid });
  }
  stop() {
    const value = this.status();
    if (value) {
      // 独立的实例标记不会被启动进程基于旧快照的 PID 回写覆盖。
      writeFileSync(this.stopFile(value.instance), '', { mode: 0o600 });
    }
    return Boolean(value);
  }
  continue(instance: string) {
    const value = this.read();
    return value?.instance === instance && !value.stopRequested;
  }
  release(instance: string) {
    if (this.read()?.instance === instance) unlinkSync(this.file);
    const marker = this.stopFile(instance);
    if (existsSync(marker)) unlinkSync(marker);
  }
  log(message: string) {
    // 限制本机日志体积；只写计数与固定错误摘要。
    if (existsSync(this.logFile) && statSync(this.logFile).size > 1_048_576) {
      renameSync(this.logFile, `${this.logFile}.previous`);
    }
    appendFileSync(this.logFile, `${new Date().toISOString()} ${message}\n`, { mode: 0o600 });
  }
  logs() { return existsSync(this.logFile) ? readFileSync(this.logFile, 'utf8').split('\n').slice(-51).join('\n') : '尚无自动采集日志\n'; }
}

export async function runAutomaticSync(
  state: AutomationState, instance: string, sync: () => Promise<unknown>, pause?: (ms: number) => Promise<void>,
): Promise<void> {
  const interval = state.status()?.intervalMs;
  if (!interval) throw new Error('自动采集实例已失效');
  const wait = pause ?? (async (ms: number) => {
    const until = Date.now() + ms;
    while (state.continue(instance) && Date.now() < until) await sleep(Math.min(500, until - Date.now()));
  });
  try {
    while (state.continue(instance)) {
      try {
        const result = await sync() as { sessions?: number; usageRows?: number; rejected?: number } | undefined;
        state.log(`会话 ${result?.sessions ?? 0}，用量 ${result?.usageRows ?? 0}，拒绝 ${result?.rejected ?? 0}`);
      } catch { state.log('同步失败，请运行 sync 查看原因'); }
      if (state.continue(instance)) await wait(interval);
    }
  } finally { state.release(instance); }
}
