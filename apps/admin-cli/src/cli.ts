#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { ADMIN_CLI_SCOPES, type AdminCliScope } from '../../../packages/contracts/src/admin-cli.js';
import { buildAdminUrl } from '../../../packages/contracts/src/site.js';
import { LATEST_SCHEMA_VERSION } from '../../../packages/database/src/version.js';
import { packWebDirectory, scanWebDirectoryManifest } from '../../../packages/iam/src/web-archive.js';
import { AdminCliClient, AdminCliHttpError } from './client.js';
import {
  buildSshDeployArgs, checkStorageStatus, clearCredentials, defaultAdminHome, detectGitMetadata,
  findProjectRoot, loadCredentials, normalizeOkrPeriod, PAGE_SOURCE_MAP, parsePasswordLines,
  parseServerAndAdminPath, saveCredentials, validateImageRef, validateProfileName,
} from './store.js';

const HELP = `boss-admin：BOSS AI 超级管理员授权与页面迭代 CLI

  全局选项：
    --profile <name>         切换环境配置（默认 default，支持多环境如 prod / staging）
    --project-root <dir>     指定 BOSS AI 仓库目录（默认自动向上定位）
    --json                   以标准 JSON 格式输出（自动化与 Skill 推荐）

  认证与本人密码（仅限超级管理员；明文密码仅允许 --password-stdin 输入）：
    boss-admin auth login --server <地址[/后台路径]> [--admin-path <路径>] [--name <设备名>] [--scopes <逗号分隔>]
    boss-admin auth status | whoami | storage-check
    boss-admin auth logout [--local-only]
    boss-admin auth tokens list | revoke <id>
    boss-admin auth passwd --password-stdin    (stdin 两行：第 1 行原密码，第 2 行新密码)

  前端页面在线迭代、预览与热发布（CAS 增量，零停机）：
    boss-admin web status
    boss-admin web verify [--pages <slug,...>] [--e2e] [--skip-build]
    boss-admin web deploy [--preview|--prod] [--skip-build] [--dir <dist>] [--note <说明>] [--pages <slug,...>] [--git-commit <sha>] [--request-id <id>] [--allow-schema-skew] [--dry-run]
    boss-admin web preview <releaseNo|releaseId>
    boss-admin web promote <releaseNo|releaseId> [--request-id <id>] [--dry-run]
    boss-admin web releases [--limit 30]
    boss-admin web inspect <releaseNo|releaseId>
    boss-admin web diff <from> <to>
    boss-admin web rollback [releaseNo|releaseId|builtin] [--request-id <id>] [--dry-run]
    boss-admin web prune [--keep 10] [--dry-run]

  用户、角色、部门、全量后台运营管理与审计：
    boss-admin users list|create|update|reset-password|delete ...
    boss-admin grants list|add|revoke ...
    boss-admin departments list|create|delete ...
    boss-admin overview|usage|tasks|digests|okr|audit ...
    boss-admin workbenches list|create|update|test|delete ...
    boss-admin devices list|pair-code|privacy|policy|remove ...
    boss-admin sources list|create|keys|issue-key|revoke-key|artifacts|claim-artifact|liekan-status|liekan-reconcile|liekan-pull ...
    boss-admin skills list|register|runs|tokens|create-token|revoke-token ...
    boss-admin push status|rule|budget|test|retry|feishu-sync ...
    boss-admin model list|create|activate|prices|create-price-book|reassessments|reassess ...
    boss-admin site status | set-admin-path <路径> [--dry-run]
    boss-admin release build|deploy|status|rollback|backup|restore-check ...`;

const print = (value: unknown, asJson: boolean) => {
  process.stdout.write((asJson || typeof value !== 'string' ? JSON.stringify(value, null, 2) : value) + '\n');
};

function parsePositiveInt(raw: string, flag: string): number {
  if (!/^[1-9]\d*$/.test(raw.trim())) throw new AdminCliHttpError(400, `${flag} 必须为正整数`, 2);
  const value = Number(raw.trim());
  if (!Number.isSafeInteger(value) || value <= 0) throw new AdminCliHttpError(400, `${flag} 必须为正整数`, 2);
  return value;
}

function parseAllowedDays<T extends number>(raw: string | undefined, allowed: readonly T[], fallback: T): T {
  if (raw === undefined) return fallback;
  const parsed = parsePositiveInt(raw, '--days');
  if (!allowed.includes(parsed as T)) throw new AdminCliHttpError(400, `--days 仅支持 ${allowed.join('|')}`, 2);
  return parsed as T;
}

function readPasswordStdinLines(): string[] {
  return parsePasswordLines(readFileSync(0, 'utf8'));
}

function parsePagesList(raw: string | undefined): string[] {
  if (!raw) return [];
  const items = raw.split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
  for (const slug of items) {
    if (!(slug in PAGE_SOURCE_MAP)) {
      throw new AdminCliHttpError(400, `未知页面标识：${slug}（可选：${Object.keys(PAGE_SOURCE_MAP).join(',')}）`, 2);
    }
  }
  return [...new Set(items)];
}

function readJsonFileOption(filePath: string | undefined, label = '--file'): Record<string, unknown> {
  if (!filePath) throw new AdminCliHttpError(400, `需要 ${label} <JSON文件路径>`, 2);
  let text: string;
  try {
    text = readFileSync(resolve(filePath), 'utf8');
  } catch {
    throw new AdminCliHttpError(400, `无法读取文件：${filePath}`, 2);
  }
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('not object');
    }
    return parsed as Record<string, unknown>;
  } catch {
    throw new AdminCliHttpError(400, `${filePath} 不是有效的 JSON 对象`, 2);
  }
}

function parseBoolOption(raw: string | undefined, flagName: string): boolean | undefined {
  if (raw === undefined) return undefined;
  const v = raw.trim().toLowerCase();
  if (v === 'true' || v === 'on' || v === '1') return true;
  if (v === 'false' || v === 'off' || v === '0') return false;
  throw new AdminCliHttpError(400, `${flagName} 仅支持 true|false`, 2);
}

const home = defaultAdminHome();

try {
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      allowPositionals: true,
      options: {
        help: { type: 'boolean', short: 'h' },
        json: { type: 'boolean' },
        'dry-run': { type: 'boolean' },
        'local-only': { type: 'boolean' },
        profile: { type: 'string' },
        'project-root': { type: 'string' },
        server: { type: 'string' },
        'admin-path': { type: 'string' },
        'token-file': { type: 'string' },
        name: { type: 'string' },
        scopes: { type: 'string' },
        kind: { type: 'string' },
        email: { type: 'string' },
        dept: { type: 'string' },
        owner: { type: 'string' },
        status: { type: 'string' },
        role: { type: 'string' },
        confirm: { type: 'string' },
        'password-stdin': { type: 'boolean' },
        q: { type: 'string' },
        limit: { type: 'string' },
        days: { type: 'string' },
        tool: { type: 'string' },
        grade: { type: 'string' },
        date: { type: 'string' },
        member: { type: 'string' },
        period: { type: 'string' },
        action: { type: 'string' },
        actor: { type: 'string' },
        build: { type: 'boolean' },
        'skip-build': { type: 'boolean' },
        preview: { type: 'boolean' },
        prod: { type: 'boolean' },
        'legacy-archive': { type: 'boolean' },
        'allow-schema-skew': { type: 'boolean' },
        e2e: { type: 'boolean' },
        pages: { type: 'string' },
        'git-commit': { type: 'string' },
        'git-branch': { type: 'string' },
        'request-id': { type: 'string' },
        keep: { type: 'string' },
        dir: { type: 'string' },
        note: { type: 'string' },
        tag: { type: 'string' },
        target: { type: 'string' },
        repo: { type: 'string' },
        image: { type: 'string' },
        'git-pull': { type: 'boolean' },
        file: { type: 'string' },
        parent: { type: 'string' },
        enabled: { type: 'string' },
        time: { type: 'string' },
        'upload-prompts': { type: 'string' },
        source: { type: 'string' },
        repository: { type: 'string' },
        project: { type: 'string' },
        members: { type: 'string' },
        unclaimed: { type: 'boolean' },
        score: { type: 'string' },
        reason: { type: 'string' },
        'base-version': { type: 'string' },
        from: { type: 'string' },
        to: { type: 'string' },
        key: { type: 'string' },
        vendor: { type: 'string' },
        region: { type: 'string' },
        category: { type: 'string' },
        preset: { type: 'string' },
        'log-paths': { type: 'string' },
      },
    });
  } catch (error) {
    throw new AdminCliHttpError(400, error instanceof Error ? error.message : 'INVALID_CLI_ARGS', 2);
  }

  const positionals = parsed.positionals;
  const values = parsed.values as Record<string, string | boolean | undefined>;
  const str = (key: string): string | undefined => typeof values[key] === 'string' ? values[key] : undefined;
  const flag = (key: string): boolean => Boolean(values[key]);
  const asJson = flag('json');
  const profile = validateProfileName(str('profile') ?? process.env.BOSS_ADMIN_PROFILE ?? 'default');
  const [group, sub, arg, arg2] = flag('help') ? [] : positionals;

  const authedClient = (): { client: AdminCliClient; tokenId?: string; adminPath: string } => {
    const server = str('server');
    const tokenFile = str('token-file');
    const loaded = loadCredentials(home, process.env, {
      profile,
      ...(server ? { server } : {}),
      ...(tokenFile ? { tokenFile } : {}),
    });
    return {
      client: new AdminCliClient(loaded.server, loaded.token),
      ...(loaded.stored?.tokenId ? { tokenId: loaded.stored.tokenId } : {}),
      adminPath: loaded.stored?.adminPath ?? '/',
    };
  };

  const resolveRoot = (): string => {
    const explicit = str('project-root');
    return explicit ? resolve(explicit) : findProjectRoot(process.cwd());
  };

  if (!group) {
    process.stdout.write(`${HELP}\n`);
  } else if (group === 'auth') {
    if (sub === 'storage-check') {
      print({ profile, ...checkStorageStatus(home, process.env) }, asJson);
    } else if (sub === 'login') {
      const serverArg = str('server');
      if (!serverArg) throw new AdminCliHttpError(400, '需要 --server <地址>', 2);
      const { server, adminPath } = parseServerAndAdminPath(serverArg, str('admin-path'));
      const scopesRaw = str('scopes');
      let scopes: AdminCliScope[];
      if (scopesRaw !== undefined) {
        scopes = scopesRaw.split(',').map(s => s.trim()).filter(Boolean) as AdminCliScope[];
        if (scopes.length === 0) throw new AdminCliHttpError(400, '--scopes 不能为空', 2);
      } else {
        scopes = [...ADMIN_CLI_SCOPES];
      }
      const unauth = new AdminCliClient(server);
      const started = await unauth.startDeviceAuth(str('name') ?? hostname(), scopes);
      const verifyUrl = buildAdminUrl(unauth.server, adminPath, `/cli-auth?code=${started.userCode}`);
      process.stderr.write(`请在已登录超级管理员账号的浏览器中打开：\n  ${verifyUrl}\n核对设备名与权限并确认授权码：${started.userCode}（${Math.floor(started.expiresIn / 60)} 分钟内有效）\n`);
      const deadline = Date.now() + started.expiresIn * 1000;
      let approved: { id: string; token: string; prefix: string; scopes: readonly AdminCliScope[]; expiresAt: string | null } | null = null;
      let intervalMs = 3000;
      while (Date.now() < deadline) {
        await new Promise(resolveWait => setTimeout(resolveWait, intervalMs));
        try {
          const polled = await unauth.pollDeviceAuth(started.deviceCode);
          if (polled.status === 'approved') {
            approved = polled;
            break;
          }
          intervalMs = 3000;
        } catch (error) {
          if (error instanceof AdminCliHttpError && error.status === 429) {
            intervalMs = Math.min(intervalMs * 2, 10_000);
            continue;
          }
          throw error;
        }
      }
      if (!approved) throw new AdminCliHttpError(408, 'DEVICE_AUTH_TIMEOUT', 1);
      saveCredentials(home, {
        server: unauth.server,
        adminPath,
        tokenId: approved.id,
        token: approved.token,
        prefix: approved.prefix,
        scopes: approved.scopes,
        expiresAt: approved.expiresAt,
      }, { profile });
      print({ status: 'authenticated', profile, server: unauth.server, adminPath, tokenId: approved.id, prefix: approved.prefix, scopes: approved.scopes, expiresAt: approved.expiresAt }, asJson);
    } else if (sub === 'status' || sub === 'whoami') {
      const { client } = authedClient();
      const me = await client.me();
      print({ profile, server: client.server, me }, asJson);
    } else if (sub === 'logout') {
      let revokedRemote = false;
      if (!flag('local-only')) {
        try {
          const { client, tokenId } = authedClient();
          if (tokenId) {
            await client.revokeCliToken(tokenId);
            revokedRemote = true;
          }
        } catch (error) {
          if (!(error instanceof AdminCliHttpError && (error.status === 401 || error.status === 404))) {
            // 离线或已失效场景下仍清理本地凭证
          }
        }
      }
      clearCredentials(home, { profile });
      print({ status: 'logged_out', profile, revokedRemote }, asJson);
    } else if (sub === 'tokens') {
      const { client } = authedClient();
      if (arg === 'revoke') {
        const id = positionals[3];
        if (!id) throw new AdminCliHttpError(400, '需要指定令牌 ID', 2);
        await client.revokeCliToken(id);
        print({ revoked: id }, asJson);
      } else if (!arg || arg === 'list') {
        print(await client.listCliTokens(), asJson);
      } else {
        throw new AdminCliHttpError(400, '未知 auth tokens 子命令（支持 list|revoke <id>）', 2);
      }
    } else if (sub === 'passwd') {
      if (!flag('password-stdin')) throw new AdminCliHttpError(400, '请使用 --password-stdin 通过标准输入传入原密码与新密码（两行）', 2);
      const lines = readPasswordStdinLines();
      const [currentPassword, newPassword] = lines;
      if (!currentPassword || !newPassword) throw new AdminCliHttpError(400, '标准输入需包含两行：原密码与新密码', 2);
      await authedClient().client.changeOwnPassword(currentPassword, newPassword);
      print({ status: 'password_changed' }, asJson);
    } else {
      throw new AdminCliHttpError(400, '未知 auth 子命令', 2);
    }
  } else if (group === 'users') {
    if (sub === 'list') {
      const limit = str('limit');
      const parsedLimit = limit !== undefined ? parsePositiveInt(limit, '--limit') : undefined;
      const { client } = authedClient();
      print(await client.listUsers({
        ...(str('q') ? { q: str('q')! } : {}),
        ...(parsedLimit !== undefined ? { limit: parsedLimit } : {}),
      }), asJson);
    } else if (sub === 'create') {
      const name = str('name');
      if (!name) throw new AdminCliHttpError(400, '需要 --name', 2);
      let password: string | undefined;
      if (flag('password-stdin')) {
        password = readPasswordStdinLines()[0];
        if (!password) throw new AdminCliHttpError(400, '使用 --password-stdin 时标准输入不能为空', 2);
      }
      const body: Record<string, unknown> = {
        kind: str('kind') ?? 'human',
        name,
        ...(str('email') ? { email: str('email') } : {}),
        ...(str('dept') ? { departmentId: str('dept') } : {}),
        ...(str('owner') ? { ownerMemberId: str('owner') } : {}),
        ...(password ? { password } : {}),
      };
      print(await authedClient().client.createUser(body), asJson);
    } else if (sub === 'update') {
      if (!arg) throw new AdminCliHttpError(400, '需要成员 ID', 2);
      const dept = str('dept');
      const owner = str('owner');
      const body: Record<string, unknown> = {
        ...(str('name') ? { name: str('name') } : {}),
        ...(dept !== undefined ? { departmentId: dept || null } : {}),
        ...(owner !== undefined ? { ownerMemberId: owner || null } : {}),
        ...(str('status') ? { status: str('status') } : {}),
      };
      if (!Object.keys(body).length) throw new AdminCliHttpError(400, '至少提供一个更新字段（--name/--dept/--owner/--status）', 2);
      print(await authedClient().client.updateUser(arg, body), asJson);
    } else if (sub === 'reset-password') {
      if (!arg || !flag('password-stdin')) throw new AdminCliHttpError(400, '用法：boss-admin users reset-password <id> --password-stdin', 2);
      const password = readPasswordStdinLines()[0];
      if (!password) throw new AdminCliHttpError(400, '标准输入缺少新密码', 2);
      await authedClient().client.resetUserPassword(arg, password);
      print({ status: 'password_reset', memberId: arg }, asJson);
    } else if (sub === 'delete') {
      if (!arg) throw new AdminCliHttpError(400, '需要成员 ID', 2);
      if (flag('dry-run')) {
        print({ dryRun: true, action: 'delete_member', memberId: arg }, asJson);
      } else {
        if (str('confirm') !== arg) throw new AdminCliHttpError(400, '删除成员需要 --confirm <成员ID> 二次确认', 2);
        await authedClient().client.deleteUser(arg);
        print({ deleted: arg }, asJson);
      }
    } else {
      throw new AdminCliHttpError(400, '未知 users 子命令', 2);
    }
  } else if (group === 'grants') {
    const role = str('role');
    if (sub === 'list' && arg) print(await authedClient().client.listGrants(arg), asJson);
    else if (sub === 'add' && arg && role) print(await authedClient().client.addGrant(arg, { role, ...(str('dept') ? { departmentId: str('dept')! } : {}) }), asJson);
    else if (sub === 'revoke' && arg) { await authedClient().client.revokeGrant(arg); print({ revoked: arg }, asJson); }
    else throw new AdminCliHttpError(400, '未知 grants 参数', 2);
  } else if (group === 'departments') {
    const name = str('name');
    if (sub === 'list') print(await authedClient().client.listDepartments(), asJson);
    else if (sub === 'create' && name) print(await authedClient().client.createDepartment(name, str('parent')), asJson);
    else if (sub === 'delete' && arg) {
      if (flag('dry-run')) print({ dryRun: true, action: 'delete_department', departmentId: arg }, asJson);
      else {
        if (str('confirm') !== arg) throw new AdminCliHttpError(400, '删除部门需要 --confirm <部门ID> 二次确认', 2);
        await authedClient().client.deleteDepartment(arg);
        print({ deleted: arg }, asJson);
      }
    } else throw new AdminCliHttpError(400, '未知 departments 参数', 2);
  } else if (group === 'overview') {
    if (sub) throw new AdminCliHttpError(400, 'overview 不接受子命令', 2);
    const days = parseAllowedDays(str('days'), [7, 14, 30] as const, 7);
    const { client } = authedClient();
    const [overview, dashboard] = await Promise.all([client.overview(), client.dashboard(days)]);
    print({ overview, dashboard }, asJson);
  } else if (group === 'usage') {
    const days = parseAllowedDays(str('days'), [7, 30] as const, 7);
    const limit = str('limit');
    if (sub === 'sessions') {
      const parsedLimit = limit !== undefined ? parsePositiveInt(limit, '--limit') : 30;
      print(await authedClient().client.usageSessions(days, parsedLimit, str('tool')), asJson);
    } else if (!sub || sub === 'summary') {
      print(await authedClient().client.usageSummary(days, str('tool')), asJson);
    } else {
      throw new AdminCliHttpError(400, '未知 usage 子命令（支持 summary|sessions）', 2);
    }
  } else if (group === 'tasks') {
    if (sub === 'review') {
      if (!arg) throw new AdminCliHttpError(400, '需要任务 ID', 2);
      const body = str('file')
        ? readJsonFileOption(str('file'))
        : {
            ...(str('grade') ? { grade: str('grade') } : {}),
            ...(str('score') !== undefined ? { score: Number(str('score')) } : {}),
            ...(str('reason') ? { reason: str('reason') } : {}),
          };
      await authedClient().client.reviewTask(arg, body);
      print({ reviewed: arg }, asJson);
    } else if (sub === 'reviews') {
      if (!arg) throw new AdminCliHttpError(400, '需要任务 ID', 2);
      print(await authedClient().client.taskReviews(arg), asJson);
    } else if (!sub || sub === 'list') {
      const days = str('days') !== undefined ? parseAllowedDays(str('days'), [7, 30] as const, 7) : undefined;
      print(await authedClient().client.tasks({
        ...(days ? { days } : {}),
        ...(str('grade') ? { grade: str('grade')! } : {}),
        ...(str('member') ? { member: str('member')! } : {}),
      }), asJson);
    } else {
      throw new AdminCliHttpError(400, '未知 tasks 子命令（支持 list|review <id>|reviews <id>）', 2);
    }
  } else if (group === 'digests') {
    if (sub === 'generate') {
      const date = str('date');
      if (!date) throw new AdminCliHttpError(400, '需要 --date YYYY-MM-DD', 2);
      print(await authedClient().client.generateDigest({ date, ...(str('member') ? { memberId: str('member')! } : {}) }), asJson);
    } else if (sub === 'confirm') {
      const date = str('date');
      if (!date) throw new AdminCliHttpError(400, '需要 --date YYYY-MM-DD', 2);
      await authedClient().client.confirmDigest({ date, ...(str('member') ? { memberId: str('member')! } : {}) });
      print({ confirmed: true, date, ...(str('member') ? { memberId: str('member') } : {}) }, asJson);
    } else if (!sub || sub === 'get') {
      print(await authedClient().client.digest({ ...(str('date') ? { date: str('date')! } : {}), ...(str('member') ? { member: str('member')! } : {}) }), asJson);
    } else {
      throw new AdminCliHttpError(400, '未知 digests 子命令（支持 get|generate|confirm）', 2);
    }
  } else if (group === 'okr') {
    const { client } = authedClient();
    if (!sub || sub === 'list') {
      const period = str('period');
      print(await client.okr(period ? normalizeOkrPeriod(period) : undefined), asJson);
    } else if (sub === 'create-objective') {
      print(await client.createOkrObjective(readJsonFileOption(str('file'))), asJson);
    } else if (sub === 'update-objective' && arg) {
      print(await client.updateOkrObjective(arg, readJsonFileOption(str('file'))), asJson);
    } else if (sub === 'create-kr' && arg) {
      print(await client.createOkrKeyResult(arg, readJsonFileOption(str('file'))), asJson);
    } else if (sub === 'update-kr' && arg) {
      print(await client.updateOkrKeyResult(arg, readJsonFileOption(str('file'))), asJson);
    } else if (sub === 'check-in' && arg) {
      print(await client.checkInOkrKeyResult(arg, readJsonFileOption(str('file'))), asJson);
    } else if (sub === 'create-project') {
      print(await client.createOkrProject(readJsonFileOption(str('file'))), asJson);
    } else if (sub === 'update-project' && arg) {
      print(await client.updateOkrProject(arg, readJsonFileOption(str('file'))), asJson);
    } else if (sub === 'create-task') {
      print(await client.createOkrTask(readJsonFileOption(str('file'))), asJson);
    } else if (sub === 'update-task' && arg) {
      print(await client.updateOkrTask(arg, readJsonFileOption(str('file'))), asJson);
    } else {
      throw new AdminCliHttpError(400, '未知 okr 子命令（支持 list|create-objective|update-objective|create-kr|update-kr|check-in|create-project|update-project|create-task|update-task）', 2);
    }
  } else if (group === 'audit') {
    if (sub && sub !== 'list') throw new AdminCliHttpError(400, '未知 audit 子命令（支持 list）', 2);
    const limit = str('limit');
    const parsedLimit = limit !== undefined ? parsePositiveInt(limit, '--limit') : undefined;
    print(await authedClient().client.auditEvents({
      ...(str('action') ? { action: str('action')! } : {}),
      ...(str('actor') ? { actor: str('actor')! } : {}),
      ...(parsedLimit !== undefined ? { limit: parsedLimit } : {}),
    }), asJson);
  } else if (group === 'devices') {
    if (sub === 'remove') {
      if (!arg) throw new AdminCliHttpError(400, '需要设备 ID', 2);
      await authedClient().client.removeDevice(arg);
      print({ removed: arg }, asJson);
    } else if (sub === 'pair-code') {
      print(await authedClient().client.createPairingCode(), asJson);
    } else if (sub === 'privacy') {
      const uploadPrompts = parseBoolOption(str('upload-prompts'), '--upload-prompts');
      if (uploadPrompts === undefined) throw new AdminCliHttpError(400, '需要 --upload-prompts true|false', 2);
      await authedClient().client.setCollectorPrivacy(uploadPrompts);
      print({ uploadPrompts }, asJson);
    } else if (sub === 'policy') {
      if (!arg) throw new AdminCliHttpError(400, '需要设备 ID', 2);
      print(await authedClient().client.updateDevicePolicy(arg, readJsonFileOption(str('file'))), asJson);
    } else if (!sub || sub === 'list') {
      print(await authedClient().client.devices(str('member')), asJson);
    } else {
      throw new AdminCliHttpError(400, '未知 devices 子命令（支持 list|pair-code|privacy|policy <id>|remove <id>）', 2);
    }
  } else if (group === 'workbenches') {
    const { client } = authedClient();
    if (!sub || sub === 'list') {
      print(await client.workbenches(), asJson);
    } else if (sub === 'create') {
      const body = str('file')
        ? readJsonFileOption(str('file'))
        : {
            key: str('key'),
            name: str('name'),
            vendor: str('vendor'),
            region: str('region') ?? 'global',
            category: str('category') ?? 'cli',
            preset: str('preset') ?? 'jsonl_generic',
            logPaths: (str('log-paths') ?? '').split(',').map(s => s.trim()).filter(Boolean),
            ...(parseBoolOption(str('enabled'), '--enabled') !== undefined ? { enabled: parseBoolOption(str('enabled'), '--enabled') } : {}),
          };
      print(await client.createWorkbench(body), asJson);
    } else if (sub === 'update' && arg) {
      const enabled = parseBoolOption(str('enabled'), '--enabled');
      const body = str('file')
        ? readJsonFileOption(str('file'))
        : {
            ...(str('name') ? { name: str('name') } : {}),
            ...(str('vendor') ? { vendor: str('vendor') } : {}),
            ...(enabled !== undefined ? { enabled } : {}),
            ...(str('log-paths') ? { logPaths: str('log-paths')!.split(',').map(s => s.trim()).filter(Boolean) } : {}),
          };
      if (!Object.keys(body).length) throw new AdminCliHttpError(400, '需要 --file 或更新字段（--enabled/--name/--vendor/--log-paths）', 2);
      print(await client.updateWorkbench(arg, body), asJson);
    } else if (sub === 'test' && arg) {
      print(await client.testWorkbench(arg), asJson);
    } else if (sub === 'delete' && arg) {
      if (flag('dry-run')) print({ dryRun: true, action: 'delete_workbench', key: arg }, asJson);
      else {
        if (str('confirm') !== arg) throw new AdminCliHttpError(400, '删除自定义工作台需要 --confirm <工具key> 二次确认', 2);
        await client.deleteWorkbench(arg);
        print({ deleted: arg }, asJson);
      }
    } else {
      throw new AdminCliHttpError(400, '未知 workbenches 子命令（支持 list|create|update <key>|test <key>|delete <key>）', 2);
    }
  } else if (group === 'push') {
    const { client } = authedClient();
    if (!sub || sub === 'status') {
      print(await client.pushView(), asJson);
    } else if (sub === 'rule' && arg) {
      const enabled = parseBoolOption(str('enabled'), '--enabled');
      const time = str('time');
      if (enabled === undefined && !time) throw new AdminCliHttpError(400, '需要 --enabled true|false 或 --time HH:MM', 2);
      await client.updatePushRule(arg, { ...(enabled !== undefined ? { enabled } : {}), ...(time ? { time } : {}) });
      print({ updatedRule: arg, ...(enabled !== undefined ? { enabled } : {}), ...(time ? { time } : {}) }, asJson);
    } else if (sub === 'budget') {
      const raw = str('limit');
      if (!raw) throw new AdminCliHttpError(400, '需要 --limit <整数分|none>', 2);
      const limit = raw.trim().toLowerCase() === 'none' ? null : parsePositiveInt(raw, '--limit');
      await client.setPushBudget(limit);
      print({ budgetLimitCents: limit }, asJson);
    } else if (sub === 'test') {
      print(await client.sendPushTest(), asJson);
    } else if (sub === 'retry' && arg) {
      print(await client.retryPushOutbox(arg), asJson);
    } else if (sub === 'feishu-sync') {
      print(await client.syncFeishuMembers(), asJson);
    } else {
      throw new AdminCliHttpError(400, '未知 push 子命令（支持 status|rule <kind>|budget|test|retry <id>|feishu-sync）', 2);
    }
  } else if (group === 'model') {
    const { client } = authedClient();
    if (!sub || sub === 'list') {
      print(await client.valueModels(), asJson);
    } else if (sub === 'create') {
      print(await client.createValueModel(readJsonFileOption(str('file'))), asJson);
    } else if (sub === 'activate' && arg) {
      const baseRaw = str('base-version');
      if (!baseRaw) throw new AdminCliHttpError(400, '需要 --base-version <当前激活版本号>', 2);
      print(await client.activateValueModel(arg, parsePositiveInt(baseRaw, '--base-version')), asJson);
    } else if (sub === 'prices') {
      print(await client.priceBooks(), asJson);
    } else if (sub === 'create-price-book') {
      print(await client.createPriceBook(readJsonFileOption(str('file'))), asJson);
    } else if (sub === 'reassessments') {
      print(await client.reassessments(), asJson);
    } else if (sub === 'reassess') {
      const body = str('file')
        ? readJsonFileOption(str('file'))
        : { ...(str('from') ? { from: str('from') } : {}), ...(str('to') ? { to: str('to') } : {}) };
      print(await client.createReassessment(body), asJson);
    } else {
      throw new AdminCliHttpError(400, '未知 model 子命令（支持 list|create|activate <ver>|prices|create-price-book|reassessments|reassess）', 2);
    }
  } else if (group === 'sources') {
    const { client } = authedClient();
    if (sub === 'create') {
      const body = str('file')
        ? readJsonFileOption(str('file'))
        : {
            kind: str('kind') ?? 'system',
            name: str('name'),
            ...(str('repository') ? { repository: str('repository') } : {}),
            ...(str('project') ? { project: str('project') } : {}),
          };
      print(await client.createSource(body), asJson);
    } else if (sub === 'keys') {
      if (!arg) throw new AdminCliHttpError(400, '需要数据源 ID', 2);
      print(await client.sourceKeys(arg), asJson);
    } else if (sub === 'issue-key') {
      if (!arg) throw new AdminCliHttpError(400, '需要数据源 ID', 2);
      const body = str('file')
        ? readJsonFileOption(str('file'))
        : {
            ...(str('name') ? { name: str('name') } : {}),
            scopes: (str('scopes') ?? '').split(',').map(s => s.trim()).filter(Boolean),
            ...(str('members') ? { allowedMemberIds: str('members')!.split(',').map(s => s.trim()).filter(Boolean) } : {}),
          };
      print(await client.issueSourceKey(arg, body), asJson);
    } else if (sub === 'revoke-key') {
      if (!arg) throw new AdminCliHttpError(400, '需要密钥 ID', 2);
      await client.revokeKey(arg);
      print({ revoked: arg }, asJson);
    } else if (sub === 'artifacts') {
      if (!arg) throw new AdminCliHttpError(400, '需要数据源 ID', 2);
      const limit = str('limit') !== undefined ? parsePositiveInt(str('limit')!, '--limit') : undefined;
      print(await client.sourceArtifacts(arg, {
        ...(flag('unclaimed') ? { unclaimed: true } : {}),
        ...(limit !== undefined ? { limit } : {}),
      }), asJson);
    } else if (sub === 'claim-artifact') {
      const memberId = str('member');
      if (!arg || !arg2 || !memberId) throw new AdminCliHttpError(400, '用法：boss-admin sources claim-artifact <sourceId> <artifactId> --member <memberId>', 2);
      await client.claimSourceArtifact(arg, arg2, memberId);
      print({ claimed: arg2, sourceId: arg, memberId }, asJson);
    } else if (sub === 'liekan-status') {
      print(await client.liekanStatus(), asJson);
    } else if (sub === 'liekan-reconcile') {
      const date = str('date');
      if (!date) throw new AdminCliHttpError(400, '需要 --date YYYY-MM-DD', 2);
      const limit = str('limit') !== undefined ? parsePositiveInt(str('limit')!, '--limit') : 50;
      print(await client.liekanReconciliation(date, limit), asJson);
    } else if (sub === 'liekan-pull') {
      print(await client.liekanPull(str('date')), asJson);
    } else if (!sub || sub === 'list') {
      print(await client.sources(), asJson);
    } else {
      throw new AdminCliHttpError(400, '未知 sources 子命令（支持 list|create|keys|issue-key|revoke-key|artifacts|claim-artifact|liekan-status|liekan-reconcile|liekan-pull）', 2);
    }
  } else if (group === 'skills') {
    const { client } = authedClient();
    if (!sub || sub === 'list') {
      print(await client.skills(), asJson);
    } else if (sub === 'register') {
      const sourceId = str('source');
      if (!sourceId) throw new AdminCliHttpError(400, '需要 --source <sourceId>', 2);
      print(await client.registerSkill(sourceId, readJsonFileOption(str('file'))), asJson);
    } else if (sub === 'runs') {
      if (!arg) throw new AdminCliHttpError(400, '需要 Skill ID', 2);
      print(await client.skillRuns(arg), asJson);
    } else if (sub === 'tokens') {
      print(await client.personalTokens(), asJson);
    } else if (sub === 'create-token') {
      const name = str('name');
      if (!name) throw new AdminCliHttpError(400, '需要 --name <令牌名>', 2);
      print(await client.createPersonalToken({ name, ...(str('member') ? { memberId: str('member') } : {}) }), asJson);
    } else if (sub === 'revoke-token') {
      if (!arg) throw new AdminCliHttpError(400, '需要个人令牌 ID', 2);
      await client.revokePersonalToken(arg);
      print({ revoked: arg }, asJson);
    } else {
      throw new AdminCliHttpError(400, '未知 skills 子命令（支持 list|register|runs <id>|tokens|create-token|revoke-token <id>）', 2);
    }
  } else if (group === 'site') {
    if (sub === 'set-admin-path') {
      if (!arg) throw new AdminCliHttpError(400, '需要指定后台路径（如 /ops-console 或 /）', 2);
      if (flag('dry-run')) print({ dryRun: true, action: 'set_admin_path', adminPath: arg }, asJson);
      else print(await authedClient().client.setAdminPath(arg), asJson);
    } else if (!sub || sub === 'status') {
      print(await authedClient().client.siteStatus(), asJson);
    } else {
      throw new AdminCliHttpError(400, '未知 site 子命令（支持 status|set-admin-path <路径>）', 2);
    }
  } else if (group === 'web') {
    if (sub === 'status') {
      print(await authedClient().client.webStatus(), asJson);
    } else if (sub === 'releases') {
      const limit = str('limit');
      print(await authedClient().client.webReleases(limit !== undefined ? parsePositiveInt(limit, '--limit') : undefined), asJson);
    } else if (sub === 'inspect') {
      if (!arg) throw new AdminCliHttpError(400, '需要指定 releaseNo 或 releaseId', 2);
      print(await authedClient().client.webInspect(arg), asJson);
    } else if (sub === 'diff') {
      if (!arg || !arg2) throw new AdminCliHttpError(400, '用法：boss-admin web diff <from> <to>', 2);
      print(await authedClient().client.webDiff(arg, arg2), asJson);
    } else if (sub === 'preview') {
      if (!arg) throw new AdminCliHttpError(400, '需要指定 releaseNo 或 releaseId', 2);
      const { client } = authedClient();
      const preview = await client.createWebPreviewToken(arg);
      print({ ...preview, previewUrl: `${client.server}${preview.previewPath}` }, asJson);
    } else if (sub === 'promote') {
      if (!arg) throw new AdminCliHttpError(400, '需要指定 releaseNo 或 releaseId', 2);
      if (flag('dry-run')) {
        print({ dryRun: true, action: 'web_promote', target: arg, ...(str('request-id') ? { requestId: str('request-id') } : {}) }, asJson);
      } else {
        const { client, adminPath } = authedClient();
        const promoted = await client.promoteWebRelease(arg, str('request-id'));
        const liveAdminPath = await client.webStatus().then(s => s.adminPath).catch(() => adminPath);
        const liveReleaseHeader = await client.verifyLiveReleaseHeader(liveAdminPath);
        print({ ...promoted, liveReleaseHeader }, asJson);
      }
    } else if (sub === 'rollback') {
      if (flag('dry-run')) print({ dryRun: true, action: 'web_rollback', releaseId: arg ?? 'previous' }, asJson);
      else print(await authedClient().client.rollbackWebRelease(arg, str('request-id')), asJson);
    } else if (sub === 'prune') {
      const keep = str('keep') !== undefined ? parsePositiveInt(str('keep')!, '--keep') : 10;
      print(await authedClient().client.pruneWebReleases(keep, flag('dry-run')), asJson);
    } else if (sub === 'verify') {
      const projectRoot = resolveRoot();
      const pages = parsePagesList(str('pages'));
      const componentTests = pages.length > 0
        ? [...new Set(pages.flatMap(slug => PAGE_SOURCE_MAP[slug]!.componentTests))]
        : [];
      const e2eSpecs = pages.length > 0
        ? [...new Set(pages.map(slug => PAGE_SOURCE_MAP[slug]!.e2eSpec))]
        : [];
      const steps: string[] = [];
      execFileSync('npm', ['run', 'typecheck'], { cwd: projectRoot, stdio: asJson ? 'ignore' : 'inherit' });
      steps.push('typecheck');
      if (componentTests.length > 0) {
        execFileSync('npx', ['vitest', 'run', '--config', 'vitest.web.config.ts', ...componentTests], { cwd: projectRoot, stdio: asJson ? 'ignore' : 'inherit' });
      } else {
        execFileSync('npm', ['run', 'test:web'], { cwd: projectRoot, stdio: asJson ? 'ignore' : 'inherit' });
      }
      steps.push('component_tests');
      if (!flag('skip-build')) {
        execFileSync('npm', ['run', 'build', '--workspace=@boss/web'], { cwd: projectRoot, stdio: asJson ? 'ignore' : 'inherit' });
        steps.push('web_build');
      }
      const distDir = resolve(str('dir') ?? join(projectRoot, 'apps', 'web', 'dist'));
      const scanned = scanWebDirectoryManifest(distDir);
      steps.push('closure_and_security_check');
      if (flag('e2e')) {
        const args = ['run', 'test:web:e2e', ...(e2eSpecs.length > 0 ? ['--', ...e2eSpecs] : [])];
        execFileSync('npm', args, { cwd: projectRoot, stdio: asJson ? 'ignore' : 'inherit' });
        steps.push('e2e_tests');
      }
      print({
        status: 'verified',
        projectRoot,
        distDir,
        pages,
        steps,
        fileCount: scanned.fileCount,
        totalBytes: scanned.totalBytes,
        manifestSha256: scanned.sha256,
        localSchemaVersion: LATEST_SCHEMA_VERSION,
      }, asJson);
    } else if (sub === 'deploy') {
      if (flag('preview') && flag('prod')) throw new AdminCliHttpError(400, '--preview 与 --prod 不能同时使用', 2);
      const promote = flag('prod');
      const pages = parsePagesList(str('pages'));
      const explicitDir = str('dir');
      let projectRoot: string | null = null;
      if (!explicitDir || !flag('skip-build')) {
        try { projectRoot = resolveRoot(); } catch { projectRoot = null; }
      }
      const shouldBuild = flag('build') || (!flag('skip-build') && !explicitDir && projectRoot !== null);
      if (shouldBuild) {
        if (!projectRoot) throw new AdminCliHttpError(400, '未找到 BOSS AI 仓库目录，请传 --project-root 或 --dir', 2);
        execFileSync('npm', ['run', 'build', '--workspace=@boss/web'], { cwd: projectRoot, stdio: asJson ? 'ignore' : 'inherit' });
      }
      const distDir = explicitDir ? resolve(explicitDir) : join(projectRoot ?? process.cwd(), 'apps', 'web', 'dist');

      if (flag('legacy-archive')) {
        const packed = packWebDirectory(distDir);
        if (flag('dry-run')) {
          print({ dryRun: true, mode: 'legacy_archive', dir: distDir, sha256: packed.sha256, fileCount: packed.fileCount, totalBytes: packed.totalBytes, archiveBytes: packed.archive.length }, asJson);
        } else {
          print(await authedClient().client.deployWebRelease(packed.archive, packed.sha256, str('note') ?? ''), asJson);
        }
      } else {
        const scanned = scanWebDirectoryManifest(distDir);
        const git = projectRoot ? detectGitMetadata(projectRoot) : { gitCommit: '', gitBranch: '' };
        const gitCommit = str('git-commit') ?? git.gitCommit;
        const gitBranch = str('git-branch') ?? git.gitBranch;
        if (flag('dry-run')) {
          print({
            dryRun: true,
            mode: promote ? 'prod' : 'preview',
            dir: distDir,
            manifestSha256: scanned.sha256,
            fileCount: scanned.fileCount,
            totalBytes: scanned.totalBytes,
            gitCommit,
            gitBranch,
            affectedPages: pages,
            localSchemaVersion: LATEST_SCHEMA_VERSION,
          }, asJson);
        } else {
          const { client, adminPath } = authedClient();
          const liveAdminPath = promote ? await client.webStatus().then(s => s.adminPath).catch(() => adminPath) : adminPath;
          const result = await client.deployWebCas(distDir, {
            promote,
            note: str('note') ?? '',
            gitCommit,
            gitBranch,
            affectedPages: pages,
            ...(str('request-id') ? { idempotencyKey: str('request-id')! } : {}),
            localSchemaVersion: LATEST_SCHEMA_VERSION,
            allowSchemaSkew: flag('allow-schema-skew'),
            adminPath: liveAdminPath,
          });
          print({
            ...result,
            ...(result.preview ? { previewUrl: `${client.server}${result.preview.previewPath}` } : {}),
          }, asJson);
        }
      }
    } else {
      throw new AdminCliHttpError(400, '未知 web 子命令（支持 status|verify|deploy|preview|promote|releases|inspect|diff|rollback|prune）', 2);
    }
  } else if (group === 'release') {
    if (sub === 'build') {
      const tag = str('tag') ?? str('image');
      if (!tag) throw new AdminCliHttpError(400, '需要 --tag <镜像标签>', 2);
      const validTag = validateImageRef(tag);
      const target = str('target');
      if (target?.startsWith('ssh://')) {
        const repoDir = str('repo');
        if (!repoDir) throw new AdminCliHttpError(400, 'SSH 远端构建需要 --repo <远端仓库绝对路径>', 2);
        const sshArgs = buildSshDeployArgs({ target, repoDir, deploySub: 'build', image: validTag, gitPull: flag('git-pull') });
        if (flag('dry-run')) print({ dryRun: true, action: 'release_build_remote', target, repo: repoDir, tag: validTag, gitPull: flag('git-pull'), sshArgs }, asJson);
        else execFileSync('ssh', sshArgs, { stdio: 'inherit' });
      } else if (flag('dry-run')) {
        print({ dryRun: true, action: 'release_build', tag: validTag }, asJson);
      } else {
        execFileSync('npm', ['run', 'deploy', '--', 'build', '--image', validTag], { stdio: 'inherit' });
      }
    } else if (sub === 'deploy' || sub === 'status' || sub === 'rollback' || sub === 'backup' || sub === 'restore-check') {
      const target = str('target');
      if (!target) throw new AdminCliHttpError(400, '需要 --target <本机部署目录|ssh://user@host/目录>', 2);
      const deploySub: 'up' | 'status' | 'rollback' | 'backup' | 'restore-check' = sub === 'deploy' ? 'up' : sub;
      const imageRaw = str('image');
      if (deploySub === 'up' && !imageRaw) throw new AdminCliHttpError(400, 'deploy 需要 --image <镜像标签>', 2);
      if (deploySub === 'restore-check' && !str('file')) throw new AdminCliHttpError(400, 'restore-check 需要 --file <备份文件绝对路径>', 2);
      const image = imageRaw ? validateImageRef(imageRaw) : undefined;
      if (target.startsWith('ssh://')) {
        const repoDir = str('repo');
        if (!repoDir) throw new AdminCliHttpError(400, 'SSH 远端目标需要 --repo <远端仓库绝对路径>', 2);
        const sshArgs = buildSshDeployArgs({
          target,
          repoDir,
          deploySub,
          ...(image ? { image } : {}),
          ...(deploySub === 'up' && flag('git-pull') ? { gitPull: true } : {}),
          ...(deploySub === 'up' && flag('build') ? { remoteBuild: true } : {}),
          ...(str('file') ? { restoreFile: str('file')! } : {}),
        });
        if (flag('dry-run')) {
          print({ dryRun: true, action: `release_${sub}`, target, repo: repoDir, ...(image ? { image } : {}), sshArgs }, asJson);
        } else {
          execFileSync('ssh', sshArgs, { stdio: 'inherit' });
        }
      } else if (flag('dry-run')) {
        print({ dryRun: true, action: `release_${sub}`, target: resolve(target), ...(image ? { image } : {}) }, asJson);
      } else {
        if (deploySub === 'up' && flag('build') && image) {
          execFileSync('npm', ['run', 'deploy', '--', 'build', '--image', image], { stdio: 'inherit' });
        }
        const args = [
          'run', 'deploy', '--', deploySub, '--directory', resolve(target),
          ...(image ? ['--image', image] : []),
          ...(str('file') ? ['--file', resolve(str('file')!)] : []),
        ];
        execFileSync('npm', args, { stdio: 'inherit' });
      }
    } else {
      throw new AdminCliHttpError(400, '未知 release 子命令（支持 build|deploy|status|rollback|backup|restore-check）', 2);
    }
  } else {
    throw new AdminCliHttpError(400, `未知命令：${group}`, 2);
  }
} catch (error) {
  if (error instanceof AdminCliHttpError) {
    process.stderr.write(`${error.code}\n`);
    process.exitCode = error.exitCode;
  } else {
    const message = error instanceof Error ? error.message : 'BOSS_ADMIN_FAILED';
    process.stderr.write(`${message}\n`);
    process.exitCode = message === 'BOSS_ADMIN_NOT_LOGGED_IN'
      ? 3
      : (message.startsWith('BOSS_ADMIN_') && message.endsWith('_INVALID') ? 2 : 1);
  }
}
