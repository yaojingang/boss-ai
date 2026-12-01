import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { ItemResult, SessionItem, UsageItem } from '../../../packages/contracts/src/collector.js';
import { discoverClaude, discoverCodex, type FileGroup } from './discover.js';
import { parseClaudeGroup, parseCodexFile, summarize, toUploads, type SessionAggregate } from './parse.js';
import type { TokenStore } from './token-store.js';
import { ProjectSettings, matchesProjects, type ProjectSelection } from './projects.js';

export interface CollectorConfig {
  readonly server: string;
  readonly deviceId: string;
  readonly deviceName: string;
  readonly member: string;
  readonly org: string;
  readonly uploadPrompts: boolean;
}

interface SyncState {
  lastSyncAt?: string;
  lastError?: string | null;
  parseErrors?: number;
  orgUploadPrompts?: boolean;
  selectionKey?: string;
  groups: Record<string, string>;
}

interface PendingSession {
  readonly signature: string;
  readonly createdAt: string;
  readonly session: SessionItem;
  readonly usage: UsageItem[];
  readonly projectPaths: readonly string[];
}
interface PendingUploads {
  readonly deviceId: string;
  readonly selection: string;
  readonly entries: Record<string, PendingSession>;
}

export interface CollectorOptions {
  readonly configDir: string;
  /** 日志所在的用户目录（默认当前用户主目录）。 */
  readonly sourceHome: string;
  readonly tokens: TokenStore;
  readonly fetch?: typeof fetch;
  readonly now?: () => Date;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly platform?: string;
}

export interface SyncResult {
  readonly sessions: number;
  readonly usageRows: number;
  readonly rejected: number;
  readonly reasons: readonly string[];
  readonly parseErrors?: number;
}

const FIRST_SYNC_DAYS = 30;
const SESSION_BATCH = 500;
const USAGE_BATCH = 2000;
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);

export class Collector {
  private readonly fetch: typeof fetch;
  private readonly now: () => Date;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly projectSettings: ProjectSettings;

  constructor(private readonly options: CollectorOptions) {
    mkdirSync(options.configDir, { recursive: true, mode: 0o700 });
    this.fetch = options.fetch ?? globalThis.fetch;
    this.now = options.now ?? (() => new Date());
    this.sleep = options.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
    this.projectSettings = new ProjectSettings(options.configDir);
  }

  // ---- 配置与状态 ----

  private file(name: string) {
    return join(this.options.configDir, name);
  }

  private readJson<T>(name: string, fallback: T): T {
    return existsSync(this.file(name)) ? (JSON.parse(readFileSync(this.file(name), 'utf8')) as T) : fallback;
  }

  private writeJson(name: string, value: unknown) {
    const temporary = `${this.file(name)}.${process.pid}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    renameSync(temporary, this.file(name));
  }

  config(): CollectorConfig | null {
    return this.readJson<CollectorConfig | null>('config.json', null);
  }

  projects() { return this.projectSettings.read(); }
  addProject(path: string) { return this.projectSettings.add(path); }
  removeProject(path: string) { return this.projectSettings.remove(path); }
  clearProjects() { return this.projectSettings.clear(); }
  allowAllProjects() { return this.projectSettings.all(); }

  setUploadPrompts(enabled: boolean) {
    const config = this.requireConfig();
    this.writeJson('config.json', { ...config, uploadPrompts: enabled });
  }

  status() {
    const config = this.config();
    if (!config) return { paired: false as const };
    const state = this.readJson<SyncState>('state.json', { groups: {} });
    const pending = this.readJson<PendingUploads | null>('pending.json', null);
    const entries = pending?.deviceId === config.deviceId ? Object.values(pending.entries).filter(entry => Date.parse(entry.createdAt) > this.now().getTime() - 7 * 86_400_000) : [];
    return {
      paired: true as const, server: config.server, device: config.deviceName, member: config.member, org: config.org,
      uploadPrompts: config.uploadPrompts && state.orgUploadPrompts !== false, lastSyncAt: state.lastSyncAt ?? null, trackedSessions: Object.keys(state.groups).length,
      projectSelection: this.projects(),
      pendingSessions: entries.length, pendingUsageRows: entries.reduce((sum, entry) => sum + entry.usage.length, 0),
      lastError: state.lastError ?? null, parseErrors: state.parseErrors ?? 0,
    };
  }

  private requireConfig(): CollectorConfig {
    const config = this.config();
    if (!config) throw new Error('尚未配对：请先在 BOSS AI 网页生成配对码，再运行 boss-collector pair <配对码> --server <地址>');
    return config;
  }

  // ---- 配对 ----

  async pair({ code, server, name }: { code: string; server: string; name: string }): Promise<{ member: string; org: string }> {
    const url = new URL(server);
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOOPBACK.has(url.hostname))) {
      throw new Error('服务器地址必须使用 HTTPS（本机调试可用 http://127.0.0.1）');
    }
    const response = await this.fetch(new URL('/v1/devices/pair', url).toString(), {
      method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, signal: AbortSignal.timeout(30_000),
      body: JSON.stringify({ code, name, platform: this.options.platform ?? process.platform }),
    });
    const body = await response.json() as { deviceId?: string; token?: string; member?: { name: string }; org?: { name: string }; error?: string };
    if (!response.ok || !body.token || !body.deviceId) throw new Error(body.error === 'PAIRING_CODE_INVALID' ? '配对码无效或已过期，请重新生成' : `配对失败（${response.status}）`);
    this.options.tokens.save(body.token);
    this.writeJson('config.json', { server: url.origin, deviceId: body.deviceId, deviceName: name, member: body.member!.name, org: body.org!.name, uploadPrompts: true });
    this.writeJson('state.json', { groups: {} });
    this.writeJson('pending.json', { deviceId: body.deviceId, selection: '', entries: {} });
    return { member: body.member!.name, org: body.org!.name };
  }

  // ---- 扫描 ----

  private discover(since: Date, selection: ProjectSelection): FileGroup[] {
    if (selection.mode === 'selected' && !selection.directories.length) return [];
    return [...discoverClaude(this.options.sourceHome, since), ...discoverCodex(this.options.sourceHome, since, this.now())];
  }

  private async parse(groups: readonly FileGroup[], selection: ProjectSelection, errors = new Set<string>()): Promise<{ group: FileGroup; session: SessionAggregate }[]> {
    const result: { group: FileGroup; session: SessionAggregate }[] = [];
    for (const group of groups) {
      const issue = () => errors.add(group.key);
      const session = group.tool === 'codex' ? await parseCodexFile(group, issue) : await parseClaudeGroup(group, issue);
      if (session && matchesProjects(session.projectPaths, selection)) result.push({ group, session });
    }
    return result;
  }

  /** 本地预览：解析但不上传，列出将要上传的内容样例。 */
  async scan({ since }: { since?: Date } = {}) {
    const selection = this.projects();
    const errors = new Set<string>();
    const parsed = await this.parse(this.discover(since ?? new Date(this.now().getTime() - FIRST_SYNC_DAYS * 86_400_000), selection), selection, errors);
    const sessions = parsed.map(item => item.session);
    const uploadPrompts = this.config()?.uploadPrompts !== false && this.readJson<SyncState>('state.json',{groups:{}}).orgUploadPrompts !== false;
    return {
      summary: summarize(sessions),
      parseErrors: errors.size,
      samples: sessions.slice(0, 5).map(session => ({ tool: session.tool, project: session.project, promptSummary: uploadPrompts ? session.promptSummary : null })),
    };
  }

  // ---- 同步 ----

  async sync({ since, full = false, authorize }: { since?: Date; full?: boolean; authorize?: (config: CollectorConfig, token: string) => Promise<void> } = {}): Promise<SyncResult> {
    const release = this.acquireSync();
    try { return await this.syncUnlocked({ ...(since ? { since } : {}), full, ...(authorize ? { authorize } : {}) }); }
    finally { release(); }
  }

  /** 后台与手动同步共用本机互斥锁，避免重复上传或覆盖增量状态。 */
  private acquireSync(): () => void {
    const file = this.file('sync.lock');
    const instance = randomUUID();
    const busy = () => Object.assign(new Error('另一个同步正在运行，请稍后重试；锁文件异常时请检查本机 sync.lock'), { code: 'COLLECTOR_BUSY' });
    const claim = () => {
      const fd = openSync(file, 'wx', 0o600);
      try { writeFileSync(fd, JSON.stringify({ pid: process.pid, instance })); } finally { closeSync(fd); }
    };
    try { claim(); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const recovery = `${file}.recovery`;
      let guard: number;
      try { guard = openSync(recovery, 'wx', 0o600); } catch { throw busy(); }
      try {
        // 回收者串行检查所有者，避免根据旧快照删除其他进程刚创建的锁。
        let owner: { pid: number };
        try { owner = JSON.parse(readFileSync(file, 'utf8')) as { pid: number }; }
        catch { throw busy(); }
        if (!owner || !Number.isSafeInteger(owner.pid) || owner.pid <= 0) throw busy();
        try { process.kill(owner.pid, 0); throw busy(); }
        catch (failure) {
          if ((failure as NodeJS.ErrnoException).code !== 'ESRCH') throw busy();
        }
        try { unlinkSync(file); claim(); } catch { throw busy(); }
      } finally {
        closeSync(guard);
        unlinkSync(recovery);
      }
    }
    return () => {
      if (existsSync(file) && (JSON.parse(readFileSync(file, 'utf8')) as { instance?: string }).instance === instance) unlinkSync(file);
    };
  }

  private async syncUnlocked({ since, full, authorize }: { since?: Date; full: boolean; authorize?: (config: CollectorConfig, token: string) => Promise<void> }): Promise<SyncResult> {
    const config = this.requireConfig();
    const token = this.options.tokens.load();
    if (!token) throw new Error('设备令牌缺失，请重新配对');
    if (authorize) await authorize(config, token);
    const selection = this.projects();
    const selectionKey = JSON.stringify({ mode: selection.mode, directories: selection.directories, prompts: config.uploadPrompts });
    let state: SyncState = full ? { groups: {} } : this.readJson<SyncState>('state.json', { groups: {} });
    // 清单改变时重新查看近 30 天，新加入的项目不会被旧的增量窗口遗漏。
    if (state.selectionKey !== selectionKey) state = { groups: {}, selectionKey };
    const window = since ?? (state.lastSyncAt && !state.parseErrors ? new Date(Date.parse(state.lastSyncAt) - 86_400_000) : new Date(this.now().getTime() - FIRST_SYNC_DAYS * 86_400_000));
    const changed = this.discover(window, selection).filter(group => state.groups[group.key] !== group.signature);
    const parseErrors = new Set<string>();
    const parsed = await this.parse(changed, selection, parseErrors);
    const selectionHash = createHash('sha256').update(JSON.stringify({ mode: selection.mode, directories: selection.directories })).digest('hex');
    const previous = this.readJson<PendingUploads | null>('pending.json', null);
    const entries: Record<string, PendingSession> = {};
    if (previous?.deviceId === config.deviceId) {
      for (const [key, entry] of Object.entries(previous.entries)) if (Date.parse(entry.createdAt) > this.now().getTime() - 7 * 86_400_000
        && (entry.projectPaths ? matchesProjects(entry.projectPaths, selection) : previous.selection === selectionHash)) {
        const session = { ...entry.session };
        delete session.promptSummary;
        entries[key] = { ...entry, session: config.uploadPrompts ? entry.session : session };
      }
    }
    for (const { group, session } of parsed) {
      const upload = toUploads([session], { uploadPrompts: config.uploadPrompts });
      entries[group.key] = { signature: createHash('sha256').update(group.signature).digest('hex'), createdAt: this.now().toISOString(), session: upload.sessions[0]!, usage: upload.usage, projectPaths: session.projectPaths };
    }
    const savePending = () => this.writeJson('pending.json', { deviceId: config.deviceId, selection: selectionHash, entries });
    // 上传前持久化脱敏后的报文；断网或进程退出后可独立于原日志重试。
    savePending();
    const queued = Object.values(entries);
    const uploads = { sessions: queued.map(entry => entry.session), usage: queued.flatMap(entry => entry.usage) };

    const failedSessions = new Set<string>();
    let rejected = 0;
    const reasons: string[] = [];
    const record = (results: readonly ItemResult[], items: readonly (SessionItem | UsageItem)[]) => {
      for (const result of results.filter(item => item.status === 'rejected')) {
        rejected += 1;
        const item = items[result.index]!;
        failedSessions.add('externalId' in item ? item.externalId : item.sessionExternalId);
        reasons.push(result.reason ?? 'REJECTED');
      }
    };
    try {
      const changedDiagnostics = parseErrors.size > 0 || Boolean(state.parseErrors) || Boolean(state.lastError);
      let reportError: 'upload_failed' | 'rejected' | null = state.lastError ? 'upload_failed' : null;
      const reportStatus = async () => {
        const remaining = Object.values(entries);
        const policy = await this.request<{ uploadPrompts: boolean }>(config, token, '/v1/devices/status', {
          pendingSessions: remaining.length, pendingUsageRows: remaining.reduce((sum, entry) => sum + entry.usage.length, 0),
          parseErrors: parseErrors.size, lastError: reportError,
        });
        if (!policy || typeof policy.uploadPrompts !== 'boolean') throw new Error('采集状态响应无效');
        state = { ...state, orgUploadPrompts: policy.uploadPrompts };
        return policy;
      };
      if (uploads.sessions.length || changedDiagnostics) {
        const policy = await reportStatus();
        if (!policy.uploadPrompts) {
          for (const [key, entry] of Object.entries(entries)) {
            const session = { ...entry.session };
            delete session.promptSummary;
            entries[key] = { ...entry, session };
          }
          uploads.sessions = Object.values(entries).map(entry => entry.session);
          savePending();
        }
      }
      for (let i = 0; i < uploads.sessions.length; i += SESSION_BATCH) {
        const batch = uploads.sessions.slice(i, i + SESSION_BATCH);
        record(await this.post(config, token, '/v1/sessions', { sessions: batch }), batch);
      }
      for (let i = 0; i < uploads.usage.length; i += USAGE_BATCH) {
        const batch = uploads.usage.slice(i, i + USAGE_BATCH);
        record(await this.post(config, token, '/v1/usage', { usage: batch }), batch);
      }
      for (const [key, entry] of Object.entries(entries)) if (!failedSessions.has(entry.session.externalId)) delete entries[key];
      savePending();
      reportError = rejected ? 'rejected' : null;
      if (uploads.sessions.length || changedDiagnostics) await reportStatus();
    } catch (failure) {
      this.writeJson('state.json', { ...state, lastError: (failure as Error).message, parseErrors: parseErrors.size });
      throw failure;
    }
    // 解析失败或被拒的会话不记签名，下轮重试。
    for (const { group, session } of parsed) if (!failedSessions.has(session.externalId) && !parseErrors.has(group.key)) state.groups[group.key] = group.signature;
    for (const group of changed) if (!parseErrors.has(group.key) && !parsed.some(item => item.group.key === group.key)) state.groups[group.key] = group.signature;
    savePending();
    this.writeJson('state.json', { ...state, lastSyncAt: this.now().toISOString(), lastError: rejected ? '部分数据被拒，请运行 sync 查看原因' : null, parseErrors: parseErrors.size });
    return { sessions: uploads.sessions.length, usageRows: uploads.usage.length, rejected, reasons: [...new Set(reasons)], parseErrors: parseErrors.size };
  }

  /** 429 按 Retry-After 等待，网络错误与 5xx 指数退避，最多 4 次。 */
  private async request<T>(config: CollectorConfig, token: string, path: string, body: unknown): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      let response: Response | null = null;
      try {
        response = await this.fetch(new URL(path, config.server).toString(), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(30_000),
        });
      } catch {
        response = null;
      }
      if (response?.ok) {
        try { return await response.json() as T; }
        catch { throw new Error('服务器响应无效，已保留待上传数据'); }
      }
      if (response?.status === 401) throw new Error('设备令牌已失效或设备已被移除，请重新配对');
      if (response && response.status < 500 && response.status !== 429) throw new Error(`上传被拒绝（${response.status}）`);
      if (attempt >= 3) throw new Error(response ? `上传失败（${response.status}）` : '无法连接 BOSS AI 服务器');
      const retryAfter = Number(response?.headers.get('retry-after'));
      await this.sleep(response?.status === 429 && retryAfter > 0 ? retryAfter * 1000 : 1000 * 2 ** attempt);
    }
  }

  private async post(config: CollectorConfig, token: string, path: string, body: { sessions?: readonly SessionItem[]; usage?: readonly UsageItem[] }): Promise<ItemResult[]> {
    const response = await this.request<{ results: ItemResult[] }>(config, token, path, body);
    const count = (body.sessions ?? body.usage ?? []).length;
    if (!response || !Array.isArray(response.results) || response.results.length !== count
      || response.results.some(item => !item || !Number.isInteger(item.index) || item.index < 0 || item.index >= count || !['accepted', 'rejected'].includes(item.status))
      || new Set(response.results.map(item=>item.index)).size !== count) throw new Error('上传响应不完整，已保留待上传数据');
    return response.results;
  }
}
