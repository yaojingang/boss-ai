import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  DEFAULT_DEVICE_POLICY, devicePolicyPayloadSchema, matchesAnyKeyword, normalizeDevicePolicy,
  type DevicePolicyPayload,
} from '../../../packages/contracts/src/collector.js';

export interface ProjectSelection {
  readonly mode: 'all' | 'selected';
  readonly directories: readonly string[];
  readonly configured: boolean;
}

export interface LocalPolicyState {
  readonly version: number;
  readonly policy: DevicePolicyPayload;
  readonly pendingLocalOverride: boolean;
}

export type FilterDecision =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly reason: 'project' | 'excluded_keyword' | 'missing_include_keyword' };

const absolute = (input: string) => {
  if (!input) throw new Error('请提供项目目录');
  return resolve(input === '~' ? homedir() : input.startsWith('~/') ? join(homedir(), input.slice(2)) : input);
};
export const canonical = (input: string) => realpathSync.native(input);

export function projectKeyOf(canonicalPath: string): string {
  return createHash('sha256').update(canonicalPath).digest('hex').slice(0, 16);
}

const SENSITIVE_PARENTS = new Set(['users', 'home', 'documents', 'desktop', 'var', 'tmp', 'private', 'opt', 'volumes']);

/** 脱敏展示名：只留目录名；仅当本机存在同名项目时补一级安全父目录名，绝不暴露用户名与盘符。 */
export function safeDisplayName(canonicalPath: string, disambiguate: boolean, currentUser?: string): string {
  const parts = canonicalPath.split(/[\\/]/).filter(part => Boolean(part) && !/^[A-Za-z]:$/.test(part));
  const base = parts.at(-1);
  if (!base) return '未知项目';
  const labeledBase = base === 'AI Coding' ? 'AI Coding（根目录）' : base;
  if (!disambiguate || parts.length < 2) return labeledBase;
  const parent = parts.at(-2)!;
  const username = (currentUser ?? (() => { try { return userInfo().username; } catch { return ''; } })()).toLowerCase();
  const lower = parent.toLowerCase();
  if (SENSITIVE_PARENTS.has(lower) || (username && lower === username)) return labeledBase;
  return `${parent} / ${labeledBase}`;
}

/** 从子目录向上寻找最近的 .git 根目录（作为归并候选项目根目录）；找不到则返回原规范路径。 */
export function resolveProjectRoot(inputPath: string): string {
  let current: string;
  try { current = canonical(inputPath); } catch { return inputPath; }
  const home = (() => { try { return canonical(homedir()); } catch { return homedir(); } })();
  let cursor = current;
  while (cursor && cursor !== home && dirname(cursor) !== cursor) {
    if (existsSync(join(cursor, '.git'))) return cursor;
    cursor = dirname(cursor);
  }
  return current;
}

/** 目录清单只留在当前操作系统用户的配置中，不进入服务端或上传报文。 */
export class ProjectSettings {
  private readonly file: string;
  private readonly mapFile: string;
  private readonly policyFile: string;
  constructor(private readonly directory: string) {
    this.file = join(directory, 'projects.json');
    this.mapFile = join(directory, 'project-map.json');
    this.policyFile = join(directory, 'policy.json');
  }

  private writeAtomic(target: string, value: unknown) {
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    const temporary = `${target}.${process.pid}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    chmodSync(temporary, 0o600);
    renameSync(temporary, target);
  }

  read(): ProjectSelection {
    if (!existsSync(this.file)) return { mode: 'all', directories: [], configured: false };
    try {
      const value = JSON.parse(readFileSync(this.file, 'utf8')) as Partial<ProjectSelection>;
      if (!value || !['all', 'selected'].includes(String(value.mode)) || !Array.isArray(value.directories)
        || value.directories.some(path => typeof path !== 'string' || !isAbsolute(path))
        || (value.mode === 'all' && value.directories.length > 0)) throw new Error();
      return { mode: value.mode!, directories: value.directories, configured: true };
    } catch { throw new Error('项目目录配置无效，请用 projects clear 重新设置'); }
  }

  private write(mode: ProjectSelection['mode'], directories: readonly string[]) {
    this.writeAtomic(this.file, { mode, directories });
    return this.read();
  }

  replace(mode: ProjectSelection['mode'], directories: readonly string[]): ProjectSelection {
    const clean = mode === 'all' ? [] : [...new Set(directories.filter(path => isAbsolute(path)))].sort();
    return this.write(mode, clean);
  }

  add(input: string): ProjectSelection {
    let path: string;
    try {
      path = canonical(absolute(input));
      if (!statSync(path).isDirectory()) throw new Error();
    } catch { throw new Error('请选择存在且可读取的项目目录'); }
    const previous = this.read();
    const directories = previous.mode === 'selected' ? previous.directories : [];
    const next = this.write('selected', [...new Set([...directories, path])].sort());
    this.rememberPaths([path]);
    this.markLocalOverride();
    return next;
  }

  remove(input: string): ProjectSelection {
    const path = absolute(input);
    let target = path;
    for (let ancestor = path; ; ancestor = dirname(ancestor)) {
      try { target = resolve(canonical(ancestor), relative(ancestor, path)); break; }
      catch { if (dirname(ancestor) === ancestor) break; }
    }
    const next = this.write('selected', this.read().directories.filter(item => item !== path && item !== target));
    this.markLocalOverride();
    return next;
  }
  clear() {
    const next = this.write('selected', []);
    this.markLocalOverride();
    return next;
  }
  all() {
    const next = this.write('all', []);
    this.markLocalOverride();
    return next;
  }

  readProjectMap(): Record<string, string> {
    if (!existsSync(this.mapFile)) return {};
    try {
      const raw = JSON.parse(readFileSync(this.mapFile, 'utf8')) as Record<string, unknown>;
      const clean: Record<string, string> = {};
      for (const [key, value] of Object.entries(raw)) {
        if (/^[a-f0-9]{16}$/.test(key) && typeof value === 'string' && isAbsolute(value)) clean[key] = value;
      }
      return clean;
    } catch { return {}; }
  }

  rememberPaths(paths: readonly string[]): Record<string, string> {
    const map = this.readProjectMap();
    let changed = false;
    for (const raw of paths) {
      let actual = raw;
      try { actual = canonical(raw); } catch { if (!isAbsolute(raw)) continue; }
      const key = projectKeyOf(actual);
      if (map[key] !== actual) {
        map[key] = actual;
        changed = true;
      }
    }
    if (changed) this.writeAtomic(this.mapFile, map);
    return map;
  }

  readPolicyState(): LocalPolicyState {
    if (!existsSync(this.policyFile)) {
      return { version: 0, policy: DEFAULT_DEVICE_POLICY, pendingLocalOverride: false };
    }
    try {
      const raw = JSON.parse(readFileSync(this.policyFile, 'utf8')) as { version?: unknown; policy?: unknown; pendingLocalOverride?: unknown };
      const parsed = devicePolicyPayloadSchema.safeParse(raw.policy);
      return {
        version: typeof raw.version === 'number' && Number.isInteger(raw.version) && raw.version >= 0 ? raw.version : 0,
        policy: parsed.success ? normalizeDevicePolicy(parsed.data) : DEFAULT_DEVICE_POLICY,
        pendingLocalOverride: Boolean(raw.pendingLocalOverride),
      };
    } catch {
      return { version: 0, policy: DEFAULT_DEVICE_POLICY, pendingLocalOverride: false };
    }
  }

  writePolicyState(state: LocalPolicyState) {
    this.writeAtomic(this.policyFile, {
      version: state.version,
      policy: normalizeDevicePolicy(state.policy),
      pendingLocalOverride: state.pendingLocalOverride,
    });
  }

  private markLocalOverride() {
    if (!existsSync(this.policyFile)) return;
    const current = this.readPolicyState();
    const selection = this.read();
    const enabledKeys = selection.mode === 'selected'
      ? selection.directories.map(dir => projectKeyOf(dir))
      : [];
    this.writePolicyState({
      version: current.version,
      policy: {
        ...current.policy,
        mode: selection.mode === 'all' ? 'all' : current.policy.mode === 'keywords' ? 'keywords' : 'selected',
        enabledProjectKeys: enabledKeys,
      },
      pendingLocalOverride: true,
    });
  }
}

function isWithinDirectories(paths: readonly string[], directories: readonly string[]): boolean {
  if (!paths.length || !directories.length) return false;
  return paths.every(path => {
    if (!isAbsolute(path)) return false;
    let actual: string;
    try { actual = canonical(path); } catch { return false; }
    return directories.some(root => {
      const within = relative(root, actual);
      return !within || (within !== '..' && !within.startsWith(`..${sep}`) && !isAbsolute(within));
    });
  });
}

/** 精确匹配目录边界；跨项目会话须所有工作目录均在清单内，符号链接按真实目标判断。 */
export function matchesProjects(paths: readonly string[], selection: ProjectSelection): boolean {
  if (selection.mode === 'all') return true;
  return isWithinDirectories(paths, selection.directories);
}

/** 三层本机筛选：1. 排除词黑名单优先拦截；2. 工作目录白名单放行；3. 混杂目录或全局工作词模式按包含词筛选。 */
export function evaluateSessionFilter(
  session: { readonly projectPaths: readonly string[]; readonly userText: string },
  selection: ProjectSelection,
  policy: DevicePolicyPayload,
  keyMap: Readonly<Record<string, string>>,
): FilterDecision {
  if (policy.excludeKeywords.length > 0 && matchesAnyKeyword(session.userText, policy.excludeKeywords)) {
    return { allowed: false, reason: 'excluded_keyword' };
  }
  if (policy.mode === 'keywords') {
    if (policy.globalIncludeKeywords.length > 0 && matchesAnyKeyword(session.userText, policy.globalIncludeKeywords)) {
      return { allowed: true };
    }
    return { allowed: false, reason: 'missing_include_keyword' };
  }
  if (matchesProjects(session.projectPaths, selection)) {
    return { allowed: true };
  }
  for (const rule of policy.mixedProjectRules) {
    const root = keyMap[rule.projectKey];
    if (!root || !rule.includeKeywords.length) continue;
    if (isWithinDirectories(session.projectPaths, [root])) {
      return matchesAnyKeyword(session.userText, rule.includeKeywords)
        ? { allowed: true }
        : { allowed: false, reason: 'missing_include_keyword' };
    }
  }
  return { allowed: false, reason: 'project' };
}
