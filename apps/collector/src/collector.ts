import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type {
  DevicePolicy, DevicePolicyPayload, DiscoveredProject, ItemResult, SessionItem, SyncedCustomWorkbench, UsageItem,
} from '../../../packages/contracts/src/collector.js';
import type { CollectorSessionSnippet, CollectorSummarizerHint, SessionSummaryItem } from '../../../packages/contracts/src/llm-settings.js';
import {
  DEFAULT_DEVICE_POLICY, matchesAnyKeyword, normalizeDevicePolicy, syncedCustomWorkbenchSchema, TOOLS,
} from '../../../packages/contracts/src/collector.js';
import type { WorkbenchTestResult } from '../../../packages/contracts/src/workbenches.js';
import { discoverAll, discoverSingleWorkbench, type FileGroup } from './discover.js';
import { parseGroup, summarize, toUploads, type SessionAggregate } from './parse.js';
import { buildSessionSnippet, snippetHash, summarizeSessionLocally, type SessionSummaryPayload } from './summarize.js';
import type { TokenStore } from './token-store.js';
import {
  canonical, evaluateSessionFilter, projectKeyOf, ProjectSettings, resolveProjectRoot, safeDisplayName,
  type ProjectSelection,
} from './projects.js';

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
  lastHeartbeatAt?: string;
  lastDiscoveryAt?: string;
  lastError?: string | null;
  parseErrors?: number;
  orgUploadPrompts?: boolean;
  orgSummarizerRevision?: string;
  selectionKey?: string;
  groups: Record<string, string>;
}

interface CachedSummary {
  readonly hash: string;
  readonly taskSummary: string;
  readonly taskStatus: 'done' | 'doing';
  readonly nextSteps: readonly string[];
  readonly summarySource: 'collector_llm' | 'collector_rule';
  readonly updatedAt: string;
}

type SummaryCache = Record<string, CachedSummary>;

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

export interface LocalDiscoveredProject extends DiscoveredProject {
  readonly path: string;
}

export interface FilterStats {
  readonly totalScanned: number;
  readonly accepted: number;
  readonly skippedByProject: number;
  readonly skippedByExcludeKeyword: number;
  readonly skippedByIncludeKeyword: number;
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
  readonly collectorVersion?: string;
}

export interface SyncResult {
  readonly sessions: number;
  readonly usageRows: number;
  readonly rejected: number;
  readonly reasons: readonly string[];
  readonly parseErrors?: number;
  readonly policyVersion?: number;
  readonly heartbeatSent?: boolean;
}

interface StatusResponse {
  readonly uploadPrompts: boolean;
  readonly devicePolicy?: DevicePolicy;
  readonly customWorkbenches?: SyncedCustomWorkbench[];
  readonly summarizer?: CollectorSummarizerHint;
}

const FIRST_SYNC_DAYS = 30;
const HEARTBEAT_EVERY_MS = 30 * 60_000;
const DISCOVERY_EVERY_MS = 30 * 60_000;
const SESSION_BATCH = 500;
const USAGE_BATCH = 2000;
const SUMMARIZE_BATCH = 10;
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);

function stripSessionSummaries(session: SessionItem): SessionItem {
  const next = { ...session };
  delete next.promptSummary;
  delete next.taskSummary;
  delete next.taskStatus;
  delete next.nextSteps;
  delete next.summarySource;
  return next;
}

function loadCollectorVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version?: string };
    return pkg.version ?? '0.1.0';
  } catch {
    return '0.1.0';
  }
}

export const COLLECTOR_VERSION = loadCollectorVersion();

export class Collector {
  private readonly fetch: typeof fetch;
  private readonly now: () => Date;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly projectSettings: ProjectSettings;
  private readonly version: string;

  constructor(private readonly options: CollectorOptions) {
    mkdirSync(options.configDir, { recursive: true, mode: 0o700 });
    this.fetch = options.fetch ?? globalThis.fetch;
    this.now = options.now ?? (() => new Date());
    this.sleep = options.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
    this.projectSettings = new ProjectSettings(options.configDir);
    this.version = options.collectorVersion ?? COLLECTOR_VERSION;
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
  policyState() { return this.projectSettings.readPolicyState(); }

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
    const policy = this.projectSettings.readPolicyState();
    return {
      paired: true as const, server: config.server, device: config.deviceName, member: config.member, org: config.org,
      collectorVersion: this.version,
      uploadPrompts: config.uploadPrompts && state.orgUploadPrompts !== false,
      lastSyncAt: state.lastSyncAt ?? null, lastHeartbeatAt: state.lastHeartbeatAt ?? null,
      trackedSessions: Object.keys(state.groups).length,
      projectSelection: this.projects(),
      policyVersion: policy.version,
      excludeKeywordsCount: policy.policy.excludeKeywords.length,
      mixedRulesCount: policy.policy.mixedProjectRules.length,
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
    // 重配新设备时重置云端策略版本（保留本机已有 projects.json 目录清单），避免旧设备版本号阻断同步。
    this.projectSettings.writePolicyState({ version: 0, policy: DEFAULT_DEVICE_POLICY, pendingLocalOverride: false });
    return { member: body.member!.name, org: body.org!.name };
  }

  // ---- 扫描与本地项目探测 ----

  private readCustomWorkbenches(): SyncedCustomWorkbench[] {
    const raw = this.readJson<unknown>('custom-workbenches.json', []);
    if (!Array.isArray(raw)) return [];
    return raw.flatMap(item => {
      const parsed = syncedCustomWorkbenchSchema.safeParse(item);
      return parsed.success ? [parsed.data] : [];
    });
  }

  private writeCustomWorkbenches(items: readonly SyncedCustomWorkbench[]): boolean {
    const clean = items.flatMap(item => {
      const parsed = syncedCustomWorkbenchSchema.safeParse(item);
      return parsed.success ? [parsed.data] : [];
    });
    const current = this.readCustomWorkbenches();
    if (JSON.stringify(current) === JSON.stringify(clean)) return false;
    this.writeJson('custom-workbenches.json', clean);
    return true;
  }

  private discoverFiles(since: Date): FileGroup[] {
    return discoverAll(this.options.sourceHome, since, this.now(), this.readCustomWorkbenches());
  }

  /** 只读测试单个 AI 工作台的本机日志发现与解析能力，不修改同步状态也不上传数据。 */
  async probeWorkbench(target: { readonly key: string; readonly name: string; readonly builtin: boolean; readonly custom?: SyncedCustomWorkbench | undefined }): Promise<WorkbenchTestResult> {
    const started = Date.now();
    const since = new Date(this.now().getTime() - FIRST_SYNC_DAYS * 86_400_000);
    const groups = discoverSingleWorkbench(this.options.sourceHome, target, since, this.now());
    const matchedPaths = [...new Set(groups.flatMap(group => group.files.map(file =>
      file.startsWith(this.options.sourceHome) ? `~${file.slice(this.options.sourceHome.length)}` : file,
    )))].slice(0, 8);
    const errors = new Set<string>();
    const sessions: SessionAggregate[] = [];
    for (const group of groups) {
      const parsed = await parseGroup(group, () => errors.add(group.key), since);
      sessions.push(...parsed);
    }
    let usageRows = 0;
    let totalTokens = 0;
    const models = new Set<string>();
    const projects = new Set<string>();
    let latestActivityAt: string | null = null;
    for (const session of sessions) {
      projects.add(session.project);
      if (!latestActivityAt || session.endedAt > latestActivityAt) latestActivityAt = session.endedAt;
      for (const [key, counts] of session.buckets.entries()) {
        const sepIdx = key.lastIndexOf('|');
        if (sepIdx > 0) models.add(key.slice(0, sepIdx));
        usageRows += 1;
        totalTokens += counts.input + counts.output + counts.cacheRead + counts.cacheWrite;
      }
    }
    const elapsedMs = Math.max(1, Date.now() - started);
    if (groups.length === 0) {
      return {
        key: target.key, name: target.name, status: 'not_found', matchedPaths: [],
        discoveredGroups: 0, parsedSessions: 0, usageRows: 0, totalTokens: 0, parseErrors: 0,
        models: [], projects: [], latestActivityAt: null, elapsedMs,
        message: '近 30 天未在本机检测到该工作台的日志文件，请确认客户端已安装并有本地会话记录。',
      };
    }
    if (sessions.length === 0) {
      return {
        key: target.key, name: target.name, status: errors.size ? 'error' : 'empty', matchedPaths,
        discoveredGroups: groups.length, parsedSessions: 0, usageRows: 0, totalTokens: 0, parseErrors: errors.size,
        models: [], projects: [], latestActivityAt: null, elapsedMs,
        message: errors.size
          ? `检测到 ${groups.length} 组日志，但出现 ${errors.size} 处解析异常，建议核对官方日志格式或路径配置。`
          : `已命中 ${groups.length} 组日志文件，但近 30 天内无含 Token 用量的有效会话。`,
      };
    }
    return {
      key: target.key, name: target.name, status: 'ok', matchedPaths,
      discoveredGroups: groups.length, parsedSessions: sessions.length, usageRows, totalTokens, parseErrors: errors.size,
      models: [...models].slice(0, 12), projects: [...projects].slice(0, 10), latestActivityAt, elapsedMs,
      message: `日志联通正常：命中 ${groups.length} 组文件，成功解析 ${sessions.length} 个会话、${usageRows} 条小时用量（解析异常 ${errors.size} 处）。`,
    };
  }

  private discover(since: Date, selection: ProjectSelection, policy: DevicePolicyPayload): FileGroup[] {
    if (policy.mode === 'selected' && selection.mode === 'selected' && !selection.directories.length && !policy.mixedProjectRules.length) return [];
    return this.discoverFiles(since);
  }

  /** 只读探测本机近 30 天出现过的项目目录；完整路径仅留在本地 project-map.json，上报时只含目录名与哈希键。 */
  async discoverProjects({ since }: { since?: Date } = {}): Promise<LocalDiscoveredProject[]> {
    const window = since ?? new Date(this.now().getTime() - FIRST_SYNC_DAYS * 86_400_000);
    const groups = this.discoverFiles(window);
    const stats = new Map<string, { sessionCount: number; lastActivityAt: string | null }>();
    for (const group of groups) {
      const sessions = await parseGroup(group, () => {}, window);
      for (const session of sessions) {
        if (!session.projectPaths.length) continue;
        const roots = new Set<string>();
        for (const rawPath of session.projectPaths) {
          const root = resolveProjectRoot(rawPath);
          if (root) roots.add(root);
        }
        for (const root of roots) {
          const current = stats.get(root) ?? { sessionCount: 0, lastActivityAt: null };
          const lastActivityAt = !current.lastActivityAt || session.endedAt > current.lastActivityAt ? session.endedAt : current.lastActivityAt;
          stats.set(root, { sessionCount: current.sessionCount + 1, lastActivityAt });
        }
      }
    }
    // 合并当前已显式配置的目录，确保在网页端也能看见并开关
    for (const dir of this.projects().directories) {
      let actual = dir;
      try { actual = canonical(dir); } catch { /* 保留原路径 */ }
      if (!stats.has(actual)) stats.set(actual, { sessionCount: 0, lastActivityAt: null });
    }
    const paths = [...stats.keys()];
    this.projectSettings.rememberPaths(paths);
    const baseCounts = new Map<string, number>();
    for (const path of paths) {
      const base = safeDisplayName(path, false);
      baseCounts.set(base, (baseCounts.get(base) ?? 0) + 1);
    }
    return paths
      .map(path => {
        const entry = stats.get(path)!;
        const base = safeDisplayName(path, false);
        return {
          projectKey: projectKeyOf(path),
          displayName: safeDisplayName(path, (baseCounts.get(base) ?? 0) > 1),
          path,
          sessionCount: entry.sessionCount,
          lastActivityAt: entry.lastActivityAt,
        };
      })
      .sort((a, b) => b.sessionCount - a.sessionCount || (b.lastActivityAt ?? '').localeCompare(a.lastActivityAt ?? '') || a.displayName.localeCompare(b.displayName))
      .slice(0, 200);
  }

  private async parse(
    groups: readonly FileGroup[],
    selection: ProjectSelection,
    policy: DevicePolicyPayload,
    keyMap: Readonly<Record<string, string>>,
    errors = new Set<string>(),
    since?: Date,
  ): Promise<{ accepted: { group: FileGroup; session: SessionAggregate }[]; stats: FilterStats }> {
    const accepted: { group: FileGroup; session: SessionAggregate }[] = [];
    let totalScanned = 0;
    let skippedByProject = 0;
    let skippedByExcludeKeyword = 0;
    let skippedByIncludeKeyword = 0;
    for (const group of groups) {
      const issue = () => errors.add(group.key);
      const sessions = await parseGroup(group, issue, since);
      for (const session of sessions) {
        totalScanned += 1;
        const decision = evaluateSessionFilter(
          { projectPaths: session.projectPaths, userText: session.userTextForFilter },
          selection,
          policy,
          keyMap,
        );
        if (decision.allowed) accepted.push({ group, session });
        else if (decision.reason === 'excluded_keyword') skippedByExcludeKeyword += 1;
        else if (decision.reason === 'missing_include_keyword') skippedByIncludeKeyword += 1;
        else skippedByProject += 1;
      }
    }
    return {
      accepted,
      stats: { totalScanned, accepted: accepted.length, skippedByProject, skippedByExcludeKeyword, skippedByIncludeKeyword },
    };
  }

  /** 本地预览：解析但不上传，列出将要上传的内容样例及三层筛选统计。 */
  async scan({ since }: { since?: Date } = {}) {
    const selection = this.projects();
    const policy = this.projectSettings.readPolicyState().policy;
    const keyMap = this.projectSettings.readProjectMap();
    const errors = new Set<string>();
    const window = since ?? new Date(this.now().getTime() - FIRST_SYNC_DAYS * 86_400_000);
    const { accepted, stats } = await this.parse(
      this.discover(window, selection, policy),
      selection, policy, keyMap, errors, window,
    );
    const sessions = accepted.map(item => item.session);
    const uploadPrompts = this.config()?.uploadPrompts !== false && this.readJson<SyncState>('state.json', { groups: {} }).orgUploadPrompts !== false;
    return {
      summary: summarize(sessions),
      filterStats: stats,
      parseErrors: errors.size,
      samples: sessions.slice(0, 5).map(session => ({ tool: session.tool, project: session.project, promptSummary: uploadPrompts ? session.promptSummary : null })),
    };
  }

  // ---- 同步 ----

  async sync({
    since, full = false, authorize, syncIntervalMinutes, forceHeartbeat = false,
  }: {
    since?: Date; full?: boolean; authorize?: (config: CollectorConfig, token: string) => Promise<void>;
    syncIntervalMinutes?: number | null; forceHeartbeat?: boolean;
  } = {}): Promise<SyncResult> {
    const release = this.acquireSync();
    try {
      return await this.syncUnlocked({
        ...(since ? { since } : {}), full, ...(authorize ? { authorize } : {}),
        ...(syncIntervalMinutes !== undefined ? { syncIntervalMinutes } : {}), forceHeartbeat,
      });
    } finally { release(); }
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

  private selectionKeyOf(selection: ProjectSelection, policy: DevicePolicyPayload, uploadPrompts: boolean, summarizerRevision = 'none'): string {
    return JSON.stringify({
      mode: selection.mode,
      directories: selection.directories,
      prompts: uploadPrompts,
      summarizerRevision,
      policy: normalizeDevicePolicy(policy),
      tools: TOOLS,
      customWorkbenches: this.readCustomWorkbenches(),
      parserVersion: 4,
    });
  }

  private readSummaryCache(): SummaryCache {
    const raw = this.readJson<SummaryCache>('summaries.json', {});
    const cutoff = this.now().getTime() - 30 * 86_400_000;
    const pruned: SummaryCache = {};
    for (const [key, entry] of Object.entries(raw)) {
      if (entry && typeof entry.hash === 'string' && typeof entry.taskSummary === 'string' && Date.parse(entry.updatedAt) > cutoff) {
        pruned[key] = entry;
      }
    }
    return pruned;
  }

  private async summarizeParsedSessions(
    config: CollectorConfig,
    token: string,
    parsed: readonly { group: FileGroup; session: SessionAggregate }[],
    summarizer: CollectorSummarizerHint,
    allowPrompts: boolean,
  ): Promise<Map<string, SessionSummaryPayload>> {
    const results = new Map<string, SessionSummaryPayload>();
    if (!allowPrompts || !parsed.length) return results;

    const cache = this.readSummaryCache();
    let cacheDirty = false;
    const pendingLlm: { key: string; hash: string; snippet: CollectorSessionSnippet; session: SessionAggregate }[] = [];

    for (const { session } of parsed) {
      if (session.parentExternalId) continue;
      const key = `${session.tool}:${session.externalId}`;
      const snippet = buildSessionSnippet(session);
      const hash = snippetHash(snippet, summarizer.enabled ? summarizer.revision : 'rule-v1');
      const cached = cache[key];
      if (cached && cached.hash === hash && (!summarizer.enabled || cached.summarySource === 'collector_llm')) {
        results.set(key, {
          taskSummary: cached.taskSummary,
          taskStatus: cached.taskStatus,
          nextSteps: cached.nextSteps,
          summarySource: cached.summarySource,
        });
        continue;
      }
      if (summarizer.enabled) {
        pendingLlm.push({ key, hash, snippet, session });
      } else {
        const local = summarizeSessionLocally(session, this.now());
        results.set(key, local);
        cache[key] = { hash, ...local, updatedAt: this.now().toISOString() };
        cacheDirty = true;
      }
    }

    if (summarizer.enabled && pendingLlm.length > 0) {
      for (let i = 0; i < pendingLlm.length; i += SUMMARIZE_BATCH) {
        const chunk = pendingLlm.slice(i, i + SUMMARIZE_BATCH);
        const byExternalId = new Map<string, SessionSummaryItem>();
        try {
          const response = await this.request<{ enabled?: boolean; summaries?: SessionSummaryItem[] }>(
            config, token, '/v1/collector/summarize-sessions',
            { sessions: chunk.map(item => item.snippet) },
            1,
          );
          if (response?.enabled && Array.isArray(response.summaries)) {
            for (const item of response.summaries) {
              if (item && typeof item.externalId === 'string' && typeof item.summary === 'string' && item.summary.trim()) {
                byExternalId.set(item.externalId, item);
              }
            }
          }
        } catch {
          // 团队模型暂时不可用或超时时降级为本机规则一句话总结，不阻塞用量上传
        }
        for (const item of chunk) {
          const llm = byExternalId.get(item.session.externalId);
          if (llm) {
            const payload: SessionSummaryPayload = {
              taskSummary: llm.summary.trim(),
              taskStatus: llm.status === 'doing' ? 'doing' : 'done',
              nextSteps: Array.isArray(llm.next) ? llm.next.filter(Boolean).slice(0, 3) : [],
              summarySource: 'collector_llm',
            };
            results.set(item.key, payload);
            cache[item.key] = { hash: item.hash, ...payload, updatedAt: this.now().toISOString() };
            cacheDirty = true;
          } else {
            results.set(item.key, summarizeSessionLocally(item.session, this.now()));
          }
        }
      }
    }

    if (cacheDirty) this.writeJson('summaries.json', cache);
    return results;
  }

  private applyRemotePolicy(remote: DevicePolicy, keyMap: Readonly<Record<string, string>>): boolean {
    const current = this.projectSettings.readPolicyState();
    const normalized = normalizeDevicePolicy(remote);
    if (remote.version === 0) {
      // 服务端尚未配置过策略时，保留本机现有目录配置，不清空用户本地设置
      this.projectSettings.writePolicyState({ version: 0, policy: current.policy, pendingLocalOverride: current.pendingLocalOverride });
      return false;
    }
    const changed = remote.version !== current.version
      || JSON.stringify(normalized) !== JSON.stringify(current.policy);
    if (normalized.mode === 'all') {
      this.projectSettings.replace('all', []);
    } else if (normalized.mode === 'selected') {
      const mapped = normalized.enabledProjectKeys
        .map(key => keyMap[key])
        .filter((path): path is string => Boolean(path));
      this.projectSettings.replace('selected', mapped);
    }
    this.projectSettings.writePolicyState({ version: remote.version, policy: normalized, pendingLocalOverride: false });
    return changed;
  }

  private async syncUnlocked({
    since, full, authorize, syncIntervalMinutes, forceHeartbeat,
  }: {
    since?: Date; full: boolean; authorize?: (config: CollectorConfig, token: string) => Promise<void>;
    syncIntervalMinutes?: number | null; forceHeartbeat: boolean;
  }): Promise<SyncResult> {
    const config = this.requireConfig();
    const token = this.options.tokens.load();
    if (!token) throw new Error('设备令牌缺失，请重新配对');
    if (authorize) await authorize(config, token);

    let selection = this.projects();
    let policyState = this.projectSettings.readPolicyState();
    let keyMap = this.projectSettings.readProjectMap();
    let state: SyncState = full ? { groups: {} } : this.readJson<SyncState>('state.json', { groups: {} });
    const nowMs = this.now().getTime();
    const needsDiscovery = !state.lastDiscoveryAt || nowMs - Date.parse(state.lastDiscoveryAt) >= DISCOVERY_EVERY_MS || policyState.pendingLocalOverride;
    let discoveredForStatus: DiscoveredProject[] | undefined;
    if (needsDiscovery) {
      const found = await this.discoverProjects();
      discoveredForStatus = found.map(({ projectKey, displayName, sessionCount, lastActivityAt }) => ({ projectKey, displayName, sessionCount, lastActivityAt }));
      keyMap = this.projectSettings.readProjectMap();
    }

    let activeSummarizer: CollectorSummarizerHint = {
      enabled: Boolean(state.orgSummarizerRevision && state.orgSummarizerRevision !== 'none'),
      revision: state.orgSummarizerRevision ?? 'none',
    };

    const collectIntoPending = async (
      activeSelection: ProjectSelection,
      activePolicy: DevicePolicyPayload,
      activeKeyMap: Readonly<Record<string, string>>,
      summarizerHint: CollectorSummarizerHint,
      allowRemotePrompts: boolean,
    ) => {
      const effectivePrompts = config.uploadPrompts && allowRemotePrompts;
      const selectionKey = this.selectionKeyOf(activeSelection, activePolicy, effectivePrompts, summarizerHint.enabled ? summarizerHint.revision : 'none');
      const selectionChanged = state.selectionKey !== selectionKey;
      if (selectionChanged) state = { ...state, groups: {}, selectionKey };
      const window = since ?? (state.lastSyncAt && !state.parseErrors && !selectionChanged
        ? new Date(Date.parse(state.lastSyncAt) - 86_400_000)
        : new Date(this.now().getTime() - FIRST_SYNC_DAYS * 86_400_000));
      const changed = this.discover(window, activeSelection, activePolicy).filter(group => state.groups[group.key] !== group.signature);
      const parseErrors = new Set<string>();
      const { accepted: parsed } = await this.parse(changed, activeSelection, activePolicy, activeKeyMap, parseErrors, window);
      const selectionHash = createHash('sha256').update(selectionKey).digest('hex');
      const previous = this.readJson<PendingUploads | null>('pending.json', null);
      const entries: Record<string, PendingSession> = {};
      if (previous?.deviceId === config.deviceId) {
        for (const [key, entry] of Object.entries(previous.entries)) {
          if (Date.parse(entry.createdAt) <= this.now().getTime() - 7 * 86_400_000) continue;
          const summaryText = entry.session.promptSummary ?? '';
          if (activePolicy.excludeKeywords.length > 0 && summaryText && matchesAnyKeyword(summaryText, activePolicy.excludeKeywords)) continue;
          // 策略未变且因关闭摘要导致 promptSummary 为空时，保留原离线队列中已通过完整正文筛选的合法记录。
          const unchangedNoSummary = previous.selection === selectionHash && !summaryText
            && (activePolicy.mode === 'keywords' || activePolicy.mixedProjectRules.length > 0);
          const decision = unchangedNoSummary
            ? { allowed: true as const }
            : entry.projectPaths
              ? evaluateSessionFilter({ projectPaths: entry.projectPaths, userText: summaryText }, activeSelection, activePolicy, activeKeyMap)
              : previous.selection === selectionHash ? { allowed: true as const } : { allowed: false as const, reason: 'project' as const };
          if (!decision.allowed) continue;
          entries[key] = { ...entry, session: effectivePrompts ? entry.session : stripSessionSummaries(entry.session) };
        }
      }
      const localSummaries = new Map<string, SessionSummaryPayload>();
      if (effectivePrompts) {
        const cache = this.readSummaryCache();
        for (const { session } of parsed) {
          if (session.parentExternalId) continue;
          const key = `${session.tool}:${session.externalId}`;
          const snippet = buildSessionSnippet(session);
          const hash = snippetHash(snippet, summarizerHint.enabled ? summarizerHint.revision : 'rule-v1');
          const cached = cache[key];
          if (cached && cached.hash === hash && (!summarizerHint.enabled || cached.summarySource === 'collector_llm')) {
            localSummaries.set(key, {
              taskSummary: cached.taskSummary,
              taskStatus: cached.taskStatus,
              nextSteps: cached.nextSteps,
              summarySource: cached.summarySource,
            });
          } else {
            localSummaries.set(key, summarizeSessionLocally(session, this.now()));
          }
        }
      }
      for (const { group, session } of parsed) {
        const upload = toUploads([session], { uploadPrompts: effectivePrompts, summaries: localSummaries });
        const entryKey = `${session.tool}:${session.externalId}`;
        entries[entryKey] = {
          signature: createHash('sha256').update(group.signature).digest('hex'),
          createdAt: this.now().toISOString(),
          session: upload.sessions[0]!,
          usage: upload.usage,
          projectPaths: session.projectPaths,
        };
      }
      const savePending = () => this.writeJson('pending.json', { deviceId: config.deviceId, selection: selectionHash, entries });
      savePending();
      return { changed, parsed, parseErrors, entries, savePending };
    };

    let stage = await collectIntoPending(selection, policyState.policy, keyMap, activeSummarizer, state.orgUploadPrompts !== false);
    const buildUploads = () => {
      const queued = Object.values(stage.entries);
      return { sessions: queued.map(entry => entry.session), usage: queued.flatMap(entry => entry.usage) };
    };
    let uploads = buildUploads();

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

    let heartbeatSent = false;
    try {
      const changedDiagnostics = stage.parseErrors.size > 0 || Boolean(state.parseErrors) || Boolean(state.lastError);
      const heartbeatDue = forceHeartbeat || policyState.pendingLocalOverride || !state.lastHeartbeatAt || nowMs - Date.parse(state.lastHeartbeatAt) >= HEARTBEAT_EVERY_MS;
      let reportError: 'upload_failed' | 'rejected' | null = state.lastError ? 'upload_failed' : null;
      const shouldPushLocalOverride = () => {
        if (policyState.pendingLocalOverride) return true;
        if (policyState.version === 0 && selection.configured) return true;
        return false;
      };
      const buildLocalOverride = () => {
        const enabledProjectKeys = selection.mode === 'selected'
          ? selection.directories.map(dir => {
              let actual = dir;
              try { actual = canonical(dir); } catch { /* 保留 */ }
              return projectKeyOf(actual);
            })
          : [];
        return {
          baseVersion: policyState.version,
          mode: selection.mode === 'all' ? 'all' as const : policyState.policy.mode === 'keywords' ? 'keywords' as const : 'selected' as const,
          enabledProjectKeys,
          excludeKeywords: policyState.policy.excludeKeywords,
          mixedProjectRules: policyState.policy.mixedProjectRules,
          globalIncludeKeywords: policyState.policy.globalIncludeKeywords,
        };
      };

      const reportStatus = async (includeOverride: boolean, bestEffort = false) => {
        const remaining = Object.values(stage.entries);
        const body: Record<string, unknown> = {
          pendingSessions: remaining.length,
          pendingUsageRows: remaining.reduce((sum, entry) => sum + entry.usage.length, 0),
          parseErrors: stage.parseErrors.size,
          lastError: reportError,
          collectorVersion: this.version,
          policySyncedVersion: this.projectSettings.readPolicyState().version,
          ...(syncIntervalMinutes !== undefined ? { syncIntervalMinutes } : {}),
          ...(discoveredForStatus ? { discoveredProjects: discoveredForStatus } : {}),
          ...(includeOverride && shouldPushLocalOverride() ? { localPolicyOverride: buildLocalOverride() } : {}),
        };
        const response = await this.request<StatusResponse>(config, token, '/v1/devices/status', body, bestEffort ? 0 : 3);
        if (!response || typeof response.uploadPrompts !== 'boolean') throw new Error('采集状态响应无效');
        heartbeatSent = true;
        state = {
          ...state,
          orgUploadPrompts: response.uploadPrompts,
          lastHeartbeatAt: this.now().toISOString(),
          ...(discoveredForStatus ? { lastDiscoveryAt: this.now().toISOString() } : {}),
        };
        discoveredForStatus = undefined;
        return response;
      };

      let policyChanged = false;
      const previousOrgUploadPrompts = state.orgUploadPrompts !== false;
      const requiredStatus = uploads.sessions.length > 0 || changedDiagnostics || forceHeartbeat;
      const needStatus = requiredStatus || heartbeatDue;
      if (needStatus) {
        let statusResponse: StatusResponse | null = null;
        if (requiredStatus) {
          statusResponse = await reportStatus(true, false);
        } else {
          try { statusResponse = await reportStatus(true, true); }
          catch { /* 仅保活心跳且无待上传会话时，离线不视为同步失败 */ }
        }
        let customChanged = false;
        if (Array.isArray(statusResponse?.customWorkbenches)) {
          customChanged = this.writeCustomWorkbenches(statusResponse.customWorkbenches);
        }
        const remoteSummarizer: CollectorSummarizerHint = statusResponse?.summarizer
          ? { enabled: Boolean(statusResponse.summarizer.enabled), revision: statusResponse.summarizer.revision || 'none' }
          : { enabled: false, revision: 'none' };
        const remoteRevision = remoteSummarizer.enabled ? remoteSummarizer.revision : 'none';
        const summarizerChanged = remoteRevision !== (state.orgSummarizerRevision ?? 'none');
        const remoteUploadPrompts = statusResponse ? statusResponse.uploadPrompts : previousOrgUploadPrompts;
        const privacyChanged = Boolean(statusResponse && statusResponse.uploadPrompts !== previousOrgUploadPrompts);
        activeSummarizer = remoteSummarizer;
        state = { ...state, orgSummarizerRevision: remoteRevision };

        if (statusResponse?.devicePolicy) {
          policyChanged = this.applyRemotePolicy(statusResponse.devicePolicy, keyMap);
          policyState = this.projectSettings.readPolicyState();
          selection = this.projects();
        }
        if (policyChanged || customChanged || summarizerChanged || privacyChanged) {
          // 远端策略、模型版本、隐私开关或自定义工具更新后，立即重验队列并按新配置重扫
          stage = await collectIntoPending(selection, policyState.policy, keyMap, activeSummarizer, remoteUploadPrompts);
          uploads = buildUploads();
        }
        if (config.uploadPrompts && remoteUploadPrompts && activeSummarizer.enabled && stage.parsed.length > 0) {
          const llmSummaries = await this.summarizeParsedSessions(config, token, stage.parsed, activeSummarizer, true);
          for (const { session } of stage.parsed) {
            const entryKey = `${session.tool}:${session.externalId}`;
            const entry = stage.entries[entryKey];
            const summary = llmSummaries.get(entryKey);
            if (!entry || !summary) continue;
            stage.entries[entryKey] = {
              ...entry,
              session: {
                ...entry.session,
                taskSummary: summary.taskSummary,
                taskStatus: summary.taskStatus,
                ...(summary.nextSteps.length ? { nextSteps: [...summary.nextSteps] } : {}),
                summarySource: summary.summarySource,
              },
            };
          }
          uploads = buildUploads();
          stage.savePending();
        }
        if (statusResponse && !statusResponse.uploadPrompts) {
          for (const [key, entry] of Object.entries(stage.entries)) {
            stage.entries[key] = { ...entry, session: stripSessionSummaries(entry.session) };
          }
          uploads = buildUploads();
          stage.savePending();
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
      for (const [key, entry] of Object.entries(stage.entries)) if (!failedSessions.has(entry.session.externalId)) delete stage.entries[key];
      stage.savePending();
      reportError = rejected ? 'rejected' : null;
      if (uploads.sessions.length || changedDiagnostics || policyChanged) await reportStatus(false);
    } catch (failure) {
      this.writeJson('state.json', { ...state, lastError: (failure as Error).message, parseErrors: stage.parseErrors.size });
      throw failure;
    }
    // 解析失败或被拒的会话不记签名，下轮重试；单文件多会话组只要任一会话被拒即整体不记签名。
    const failedGroups = new Set<string>();
    for (const { group, session } of stage.parsed) {
      if (failedSessions.has(session.externalId)) failedGroups.add(group.key);
    }
    for (const group of stage.changed) {
      if (!stage.parseErrors.has(group.key) && !failedGroups.has(group.key)) state.groups[group.key] = group.signature;
    }
    stage.savePending();
    this.writeJson('state.json', {
      ...state,
      lastSyncAt: this.now().toISOString(),
      lastError: rejected ? '部分数据被拒，请运行 sync 查看原因' : null,
      parseErrors: stage.parseErrors.size,
    });
    return {
      sessions: uploads.sessions.length, usageRows: uploads.usage.length, rejected,
      reasons: [...new Set(reasons)], parseErrors: stage.parseErrors.size,
      policyVersion: policyState.version, heartbeatSent,
    };
  }

  /** 429 按 Retry-After 等待，网络错误与 5xx 指数退避，最多 4 次。 */
  private async request<T>(config: CollectorConfig, token: string, path: string, body: unknown, maxRetries = 3): Promise<T> {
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
      if (attempt >= maxRetries) throw new Error(response ? `上传失败（${response.status}）` : '无法连接 BOSS AI 服务器');
      const retryAfter = Number(response?.headers.get('retry-after'));
      await this.sleep(response?.status === 429 && retryAfter > 0 ? retryAfter * 1000 : 1000 * 2 ** attempt);
    }
  }

  private async post(config: CollectorConfig, token: string, path: string, body: { sessions?: readonly SessionItem[]; usage?: readonly UsageItem[] }): Promise<ItemResult[]> {
    const response = await this.request<{ results: ItemResult[] }>(config, token, path, body);
    const count = (body.sessions ?? body.usage ?? []).length;
    if (!response || !Array.isArray(response.results) || response.results.length !== count
      || response.results.some(item => !item || !Number.isInteger(item.index) || item.index < 0 || item.index >= count || !['accepted', 'rejected'].includes(item.status))
      || new Set(response.results.map(item => item.index)).size !== count) throw new Error('上传响应不完整，已保留待上传数据');
    return response.results;
  }
}
