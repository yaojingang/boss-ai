import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { AdminCliScope } from '../../../packages/contracts/src/admin-cli.js';
import { normalizeAdminPath } from '../../../packages/contracts/src/site.js';

export interface AdminCredentials {
  readonly server: string;
  readonly adminPath?: string;
  readonly tokenId?: string;
  readonly token: string;
  readonly prefix: string;
  readonly scopes: readonly AdminCliScope[];
  readonly expiresAt: string | null;
  readonly storage?: 'keychain' | 'file';
}

interface StoredCredentialMetadata {
  readonly server: string;
  readonly adminPath?: string;
  readonly tokenId?: string;
  readonly token?: string;
  readonly prefix: string;
  readonly scopes: readonly AdminCliScope[];
  readonly expiresAt: string | null;
  readonly storage?: 'keychain' | 'file';
}

export interface KeychainBackend {
  available(): boolean;
  set(account: string, secret: string): void;
  get(account: string): string | null;
  remove(account: string): void;
}

export interface PageSourceMapping {
  readonly title: string;
  readonly route: string;
  readonly sourceFiles: readonly string[];
  readonly componentTests: readonly string[];
  readonly e2eSpec: string;
}

/** BOSS AI 15 个业务页面源码、组件测试与 Edge 用例映射（供 web verify --pages 与 Skill 精准定位）。 */
export const PAGE_SOURCE_MAP: Readonly<Record<string, PageSourceMapping>> = {
  overview: { title: '团队总览', route: '/overview', sourceFiles: ['apps/web/src/overview.tsx'], componentTests: ['apps/web/tests/shell.test.tsx'], e2eSpec: 'tests/web/shell.spec.mjs' },
  dashboard: { title: '数据看板', route: '/dashboard', sourceFiles: ['apps/web/src/dashboard.tsx', 'apps/web/src/dashboard-data.ts', 'apps/web/src/dashboard-insights.ts', 'apps/web/src/dashboard-okr.tsx', 'apps/web/src/dashboard.css'], componentTests: ['apps/web/tests/dashboard.test.tsx'], e2eSpec: 'tests/web/dashboard.spec.mjs' },
  digest: { title: '员工日报', route: '/digest', sourceFiles: ['apps/web/src/digest.tsx', 'apps/web/src/sync-refresh.tsx', 'apps/web/src/digest-sync-modal.tsx', 'apps/web/src/digest-sync.css'], componentTests: ['apps/web/tests/digest.test.tsx'], e2eSpec: 'tests/web/digest.spec.mjs' },
  usage: { title: 'Token 用量', route: '/usage', sourceFiles: ['apps/web/src/usage.tsx', 'apps/web/src/stack-bars.tsx'], componentTests: ['apps/web/tests/usage.test.tsx'], e2eSpec: 'tests/web/usage.spec.mjs' },
  tasks: { title: '任务与价值', route: '/tasks', sourceFiles: ['apps/web/src/tasks.tsx', 'apps/web/src/task-table.tsx', 'apps/web/src/review-history.tsx'], componentTests: ['apps/web/tests/tasks.test.tsx', 'apps/web/tests/task-evidence.test.tsx', 'apps/web/tests/review-history.test.tsx'], e2eSpec: 'tests/web/tasks.spec.mjs' },
  okr: { title: 'OKR 管理', route: '/okr', sourceFiles: ['apps/web/src/okr.tsx', 'apps/web/src/okr-forms.tsx', 'apps/web/src/okr-shared.tsx', 'apps/web/src/okr-gantt.tsx', 'apps/web/src/okr.css'], componentTests: ['apps/web/tests/okr.test.tsx', 'apps/web/tests/okr-forms.test.tsx', 'apps/web/tests/okr-conflicts.test.tsx'], e2eSpec: 'tests/web/okr.spec.mjs' },
  projects: { title: '关键项目', route: '/projects', sourceFiles: ['apps/web/src/okr.tsx', 'apps/web/src/okr-gantt.tsx', 'apps/web/src/okr.css'], componentTests: ['apps/web/tests/okr.test.tsx', 'apps/web/tests/okr-gantt.test.tsx'], e2eSpec: 'tests/web/okr.spec.mjs' },
  'key-tasks': { title: '关键任务', route: '/key-tasks', sourceFiles: ['apps/web/src/okr.tsx', 'apps/web/src/okr-forms.tsx', 'apps/web/src/okr.css'], componentTests: ['apps/web/tests/okr.test.tsx', 'apps/web/tests/okr-forms.test.tsx'], e2eSpec: 'tests/web/okr.spec.mjs' },
  systems: { title: '系统接入', route: '/systems', sourceFiles: ['apps/web/src/systems.tsx', 'apps/web/src/systems.css', 'apps/web/src/git-source.tsx', 'apps/web/src/liekan.tsx'], componentTests: ['apps/web/tests/systems.test.tsx', 'apps/web/tests/git-source.test.tsx', 'apps/web/tests/liekan.test.tsx'], e2eSpec: 'tests/web/systems.spec.mjs' },
  skills: { title: 'Skill 接入', route: '/skills', sourceFiles: ['apps/web/src/skills.tsx'], componentTests: ['apps/web/tests/skills.test.tsx'], e2eSpec: 'tests/web/skills.spec.mjs' },
  collectors: { title: 'AI 工作台采集', route: '/collectors', sourceFiles: ['apps/web/src/collector.tsx'], componentTests: ['apps/web/tests/collector.test.tsx'], e2eSpec: 'tests/web/collector.spec.mjs' },
  workbenches: { title: 'AI 工作台', route: '/workbenches', sourceFiles: ['apps/web/src/workbenches.tsx'], componentTests: ['apps/web/tests/workbenches.test.tsx'], e2eSpec: 'tests/web/workbenches.spec.mjs' },
  push: { title: '推送与总结', route: '/push', sourceFiles: ['apps/web/src/push.tsx'], componentTests: ['apps/web/tests/push.test.tsx'], e2eSpec: 'tests/web/push.spec.mjs' },
  model: { title: '价值模型', route: '/model', sourceFiles: ['apps/web/src/value-models.tsx', 'apps/web/src/price-books.tsx', 'apps/web/src/reassessments.tsx'], componentTests: ['apps/web/tests/value-models.test.tsx', 'apps/web/tests/price-books.test.tsx', 'apps/web/tests/reassessments.test.tsx'], e2eSpec: 'tests/web/model.spec.mjs' },
  members: { title: '成员与权限', route: '/members', sourceFiles: ['apps/web/src/members.tsx'], componentTests: ['apps/web/tests/members.test.tsx'], e2eSpec: 'tests/web/members.spec.mjs' },
};

const KEYCHAIN_SERVICE = 'boss-admin-cli';
const TOKEN_RE = /^boss_adm_[A-Za-z0-9_-]{43}$/;
const PROFILE_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const IMAGE_RE = /^[a-zA-Z0-9][a-zA-Z0-9._/@:-]+$/;
const SSH_HOST_RE = /^(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*|\[[0-9a-fA-F:]+\])$/;
const SSH_USER_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,63}$/;
const SAFE_POSIX_DIR_RE = /^\/[A-Za-z0-9._/@+-]+$/;

export function validateProfileName(input = 'default'): string {
  const trimmed = input.trim().toLowerCase();
  if (!PROFILE_RE.test(trimmed)) throw new Error('BOSS_ADMIN_PROFILE_INVALID');
  return trimmed;
}

export function validateServerUrl(input: string): string {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new Error('BOSS_ADMIN_SERVER_INVALID');
  }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) || url.username || url.password || url.search || url.hash || url.pathname !== '/') {
    throw new Error('BOSS_ADMIN_SERVER_INVALID');
  }
  return url.origin;
}

/** 解析 --server（允许附带自定义管理后台路径，如 https://host/ops）与可选 --admin-path。 */
export function parseServerAndAdminPath(input: string, explicitAdminPath?: string): { server: string; adminPath: string } {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new Error('BOSS_ADMIN_SERVER_INVALID');
  }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) || url.username || url.password || url.search || url.hash) {
    throw new Error('BOSS_ADMIN_SERVER_INVALID');
  }
  const rawPath = explicitAdminPath ?? url.pathname;
  const adminPath = normalizeAdminPath(rawPath);
  if (!adminPath) throw new Error('BOSS_ADMIN_PATH_INVALID');
  return { server: url.origin, adminPath };
}

export function validateImageRef(value: string): string {
  if (!IMAGE_RE.test(value) || !value.includes(':')) throw new Error('BOSS_ADMIN_IMAGE_INVALID');
  return value;
}

export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function validateSafePosixDir(value: string, code: string): string {
  if (!SAFE_POSIX_DIR_RE.test(value) || value.split('/').includes('..')) throw new Error(code);
  return value;
}

/** 构造防选项注入、防远端 Shell 注入的 OpenSSH 部署命令参数数组（支持远端 git pull、镜像构建与备份恢复演练）。 */
export function buildSshDeployArgs(input: {
  target: string;
  repoDir: string;
  deploySub: 'up' | 'status' | 'rollback' | 'build' | 'backup' | 'restore-check';
  image?: string;
  gitPull?: boolean;
  remoteBuild?: boolean;
  restoreFile?: string;
}): string[] {
  if (input.target.includes('..') || input.target.includes('\\')) throw new Error('BOSS_ADMIN_SSH_DIR_INVALID');
  let parsed: URL;
  try {
    parsed = new URL(input.target);
  } catch {
    throw new Error('BOSS_ADMIN_SSH_TARGET_INVALID');
  }
  if (parsed.protocol !== 'ssh:' || parsed.password || parsed.search || parsed.hash) {
    throw new Error('BOSS_ADMIN_SSH_TARGET_INVALID');
  }
  if (!SSH_HOST_RE.test(parsed.hostname)) throw new Error('BOSS_ADMIN_SSH_HOST_INVALID');
  if (parsed.username && !SSH_USER_RE.test(parsed.username)) throw new Error('BOSS_ADMIN_SSH_USER_INVALID');
  if (parsed.port) {
    const port = Number(parsed.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('BOSS_ADMIN_SSH_PORT_INVALID');
  }
  const remoteDir = validateSafePosixDir(parsed.pathname, 'BOSS_ADMIN_SSH_DIR_INVALID');
  const repoDir = validateSafePosixDir(input.repoDir, 'BOSS_ADMIN_SSH_REPO_INVALID');
  const image = input.image ? validateImageRef(input.image) : undefined;
  const restoreFile = input.restoreFile ? validateSafePosixDir(input.restoreFile, 'BOSS_ADMIN_SSH_FILE_INVALID') : undefined;
  const host = parsed.username ? `${parsed.username}@${parsed.hostname}` : parsed.hostname;

  const commands: string[] = [`cd ${shellQuote(repoDir)}`];
  if (input.gitPull) {
    commands.push(['git', 'pull', '--ff-only'].map(shellQuote).join(' '));
  }
  if (input.deploySub === 'build') {
    if (!image) throw new Error('BOSS_ADMIN_IMAGE_INVALID');
    commands.push(['npm', 'run', 'deploy', '--', 'build', '--image', image].map(shellQuote).join(' '));
  } else {
    if (input.remoteBuild) {
      if (!image) throw new Error('BOSS_ADMIN_IMAGE_INVALID');
      commands.push(['npm', 'run', 'deploy', '--', 'build', '--image', image].map(shellQuote).join(' '));
    }
    const remoteParts = [
      'npm', 'run', 'deploy', '--', input.deploySub, '--directory', remoteDir,
      ...(image ? ['--image', image] : []),
      ...(restoreFile ? ['--file', restoreFile] : []),
    ];
    commands.push(remoteParts.map(shellQuote).join(' '));
  }
  return [
    ...(parsed.port ? ['-p', parsed.port] : []),
    '--',
    host,
    commands.join(' && '),
  ];
}

/** 从标准输入解析密码行：仅剥离换行符，绝不 trim 首尾空格或过滤前导空行，避免静默篡改密码。 */
export function parsePasswordLines(raw: string): string[] {
  const normalized = raw.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  return normalized.endsWith('\n') ? normalized.slice(0, -1).split('\n') : normalized.split('\n');
}

/** 兼容 "2026-Q2" 与 "2026 Q2" 两种 OKR 周期输入格式。 */
export function normalizeOkrPeriod(input: string): string {
  const trimmed = input.trim();
  const hyphen = /^(\d{4})-(Q[1-4])$/i.exec(trimmed);
  if (hyphen) return `${hyphen[1]} ${hyphen[2]!.toUpperCase()}`;
  return trimmed;
}

/** 向上自动定位 BOSS AI 仓库根目录（支持在子目录或全局 Skill 入口直接调用）。 */
export function findProjectRoot(startDir: string = process.cwd()): string {
  let current = resolve(startDir);
  while (true) {
    const pkgPath = join(current, 'package.json');
    const webPkg = join(current, 'apps', 'web', 'package.json');
    if (existsSync(pkgPath) && existsSync(webPkg)) {
      try {
        const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { name?: string };
        if (pkg.name === 'boss-ai') return current;
      } catch { /* ignore */ }
    }
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  throw new Error('BOSS_ADMIN_PROJECT_ROOT_NOT_FOUND');
}

export function detectGitMetadata(projectRoot: string): { gitCommit: string; gitBranch: string } {
  const safeRun = (args: string[]) => {
    try {
      return execFileSync('git', args, { cwd: projectRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    } catch {
      return '';
    }
  };
  return {
    gitCommit: safeRun(['rev-parse', '--short=12', 'HEAD']).replace(/[^a-fA-F0-9]/g, ''),
    gitBranch: safeRun(['rev-parse', '--abbrev-ref', 'HEAD']).slice(0, 120),
  };
}

export function createOsKeychain(env: Readonly<Record<string, string | undefined>> = process.env): KeychainBackend {
  const forceFile = env.BOSS_ADMIN_CREDENTIAL_STORAGE === 'file' || Boolean(env.VITEST);
  if (forceFile) {
    return { available: () => false, set: () => {}, get: () => null, remove: () => {} };
  }
  if (process.platform === 'darwin') {
    return {
      available() {
        try { execFileSync('security', ['default-keychain'], { stdio: 'ignore' }); return true; } catch { return false; }
      },
      set(account, secret) {
        execFileSync('security', ['add-generic-password', '-U', '-s', KEYCHAIN_SERVICE, '-a', account, '-w', secret], { stdio: 'ignore' });
      },
      get(account) {
        try {
          return execFileSync('security', ['find-generic-password', '-s', KEYCHAIN_SERVICE, '-a', account, '-w'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || null;
        } catch {
          return null;
        }
      },
      remove(account) {
        try { execFileSync('security', ['delete-generic-password', '-s', KEYCHAIN_SERVICE, '-a', account], { stdio: 'ignore' }); } catch { /* ignore */ }
      },
    };
  }
  if (process.platform === 'linux') {
    return {
      available() {
        try { execFileSync('which', ['secret-tool'], { stdio: 'ignore' }); return true; } catch { return false; }
      },
      set(account, secret) {
        execFileSync('secret-tool', ['store', '--label=BOSS AI Admin CLI', 'service', KEYCHAIN_SERVICE, 'account', account], { input: secret, stdio: ['pipe', 'ignore', 'ignore'] });
      },
      get(account) {
        try {
          return execFileSync('secret-tool', ['lookup', 'service', KEYCHAIN_SERVICE, 'account', account], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || null;
        } catch {
          return null;
        }
      },
      remove(account) {
        try { execFileSync('secret-tool', ['clear', 'service', KEYCHAIN_SERVICE, 'account', account], { stdio: 'ignore' }); } catch { /* ignore */ }
      },
    };
  }
  return { available: () => false, set: () => {}, get: () => null, remove: () => {} };
}

export function defaultAdminHome(env: Readonly<Record<string, string | undefined>> = process.env): string {
  return env.BOSS_ADMIN_HOME ?? join(homedir(), '.boss-admin');
}

function credentialFileFor(directory: string, profile: string): string {
  return profile === 'default' ? join(directory, 'credentials.json') : join(directory, 'profiles', `${profile}.json`);
}

export function checkStorageStatus(
  directory: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
  keychain: KeychainBackend = createOsKeychain(env),
): { directory: string; keychainAvailable: boolean; backend: 'keychain' | 'file'; platform: string } {
  const keychainAvailable = keychain.available();
  return {
    directory,
    keychainAvailable,
    backend: keychainAvailable ? 'keychain' : 'file',
    platform: process.platform,
  };
}

export function saveCredentials(
  directory: string,
  creds: AdminCredentials,
  options: { profile?: string; keychain?: KeychainBackend; env?: Readonly<Record<string, string | undefined>> } = {},
): string {
  const profile = validateProfileName(options.profile ?? 'default');
  validateServerUrl(creds.server);
  if (!TOKEN_RE.test(creds.token)) throw new Error('BOSS_ADMIN_TOKEN_INVALID');

  const file = credentialFileFor(directory, profile);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });

  const keychain = options.keychain ?? createOsKeychain(options.env ?? process.env);
  const account = `${profile}:${creds.server}`;
  let storedInKeychain = false;
  if (keychain.available()) {
    try {
      keychain.set(account, creds.token);
      storedInKeychain = true;
    } catch {
      storedInKeychain = false;
    }
  }

  const metadata: StoredCredentialMetadata = storedInKeychain
    ? {
        server: creds.server,
        ...(creds.adminPath ? { adminPath: creds.adminPath } : {}),
        ...(creds.tokenId ? { tokenId: creds.tokenId } : {}),
        prefix: creds.prefix,
        scopes: creds.scopes,
        expiresAt: creds.expiresAt,
        storage: 'keychain',
      }
    : { ...creds, storage: 'file' };

  writeFileSync(file, JSON.stringify(metadata, null, 2) + '\n', { mode: 0o600 });
  chmodSync(file, 0o600);
  return file;
}

export function loadCredentials(
  directory: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
  overrides: { server?: string; tokenFile?: string; profile?: string; keychain?: KeychainBackend } = {},
): { server: string; token: string; stored?: AdminCredentials } {
  const tokenFile = overrides.tokenFile ?? env.BOSS_ADMIN_TOKEN_FILE;
  if (tokenFile) {
    if ((statSync(tokenFile).mode & 0o077) !== 0) throw new Error('BOSS_ADMIN_TOKEN_FILE_INSECURE');
    const token = readFileSync(tokenFile, 'utf8').trim();
    if (!TOKEN_RE.test(token)) throw new Error('BOSS_ADMIN_TOKEN_INVALID');
    const server = validateServerUrl(overrides.server ?? env.BOSS_ADMIN_SERVER ?? 'http://127.0.0.1:5198');
    return { server, token };
  }
  const profile = validateProfileName(overrides.profile ?? env.BOSS_ADMIN_PROFILE ?? 'default');
  const file = credentialFileFor(directory, profile);
  if (!existsSync(file)) throw new Error('BOSS_ADMIN_NOT_LOGGED_IN');
  if ((statSync(file).mode & 0o077) !== 0) throw new Error('BOSS_ADMIN_TOKEN_FILE_INSECURE');
  const parsed = JSON.parse(readFileSync(file, 'utf8')) as StoredCredentialMetadata;
  const server = validateServerUrl(overrides.server ?? env.BOSS_ADMIN_SERVER ?? parsed.server);

  let token: string | null = parsed.token ?? null;
  if (parsed.storage === 'keychain' || !token) {
    const keychain = overrides.keychain ?? createOsKeychain(env);
    token = keychain.get(`${profile}:${parsed.server}`);
  }
  if (!token || !TOKEN_RE.test(token)) throw new Error('BOSS_ADMIN_TOKEN_INVALID');
  return { server, token, stored: { ...parsed, token } };
}

export function clearCredentials(
  directory: string,
  options: { profile?: string; keychain?: KeychainBackend; env?: Readonly<Record<string, string | undefined>> } = {},
): void {
  const profile = validateProfileName(options.profile ?? 'default');
  const file = credentialFileFor(directory, profile);
  if (existsSync(file)) {
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as StoredCredentialMetadata;
      if (parsed.storage === 'keychain' && parsed.server) {
        const keychain = options.keychain ?? createOsKeychain(options.env ?? process.env);
        keychain.remove(`${profile}:${parsed.server}`);
      }
    } catch { /* ignore */ }
    rmSync(file, { force: true });
  }
}
