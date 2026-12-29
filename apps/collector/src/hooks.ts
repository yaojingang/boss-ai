import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export const HOOK_MARKER = 'boss-collector hook-trigger';
const HOOK_EVENTS = ['Stop', 'SessionEnd'] as const;

interface HookCommand {
  type?: string;
  command?: string;
  [key: string]: unknown;
}
interface HookMatcher {
  matcher?: string;
  hooks?: HookCommand[];
  [key: string]: unknown;
}

const isBossHookCommand = (item: unknown): boolean =>
  Boolean(item && typeof item === 'object' && typeof (item as HookCommand).command === 'string' && (item as HookCommand).command!.includes(HOOK_MARKER));

function writeAtomicJson(file: string, value: unknown) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  chmodSync(temp, 0o600);
  renameSync(temp, file);
}

function readSettingsObject(file: string): Record<string, unknown> {
  if (!existsSync(file)) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    throw new Error(`无法解析 ${file}，为保护现有配置已跳过 Hook 安装，请检查 JSON 格式`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${file} 顶层必须是 JSON 对象，已跳过 Hook 安装`);
  }
  return parsed as Record<string, unknown>;
}

/** 幂等安装 Claude Code 非阻塞同步 Hook（Stop / SessionEnd），保留用户已有全部配置。 */
export function installClaudeHook(home: string, command = HOOK_MARKER): { file: string; updated: boolean } {
  const file = join(home, '.claude', 'settings.json');
  const root = readSettingsObject(file);
  const existingHooks = (root.hooks && typeof root.hooks === 'object' && !Array.isArray(root.hooks)
    ? { ...(root.hooks as Record<string, unknown>) }
    : {}) as Record<string, unknown>;
  const desiredEntry: HookMatcher = { hooks: [{ type: 'command', command }] };
  let updated = false;

  for (const eventName of HOOK_EVENTS) {
    const rawList = existingHooks[eventName];
    const list: HookMatcher[] = Array.isArray(rawList) ? rawList.map(entry => (entry && typeof entry === 'object' ? { ...(entry as HookMatcher) } : {})) : [];
    const cleaned = list
      .map(group => {
        if (!Array.isArray(group.hooks)) return group;
        const kept = group.hooks.filter(item => !isBossHookCommand(item));
        return kept.length ? { ...group, hooks: kept } : null;
      })
      .filter((group): group is HookMatcher => group !== null);
    const alreadyExact = list.some(group => Array.isArray(group.hooks) && group.hooks.length === 1 && group.hooks[0]?.type === 'command' && group.hooks[0]?.command === command)
      && list.length === cleaned.length + 1;
    if (!alreadyExact) {
      existingHooks[eventName] = [...cleaned, desiredEntry];
      updated = true;
    }
  }

  if (updated || !existsSync(file)) {
    writeAtomicJson(file, { ...root, hooks: existingHooks });
  }
  return { file, updated };
}

/** 干净移除 Claude Code 中由 BOSS AI 注入的 Hook 条目，保留其他配置。 */
export function uninstallClaudeHook(home: string): { file: string; removed: boolean } {
  const file = join(home, '.claude', 'settings.json');
  if (!existsSync(file)) return { file, removed: false };
  const root = readSettingsObject(file);
  if (!root.hooks || typeof root.hooks !== 'object' || Array.isArray(root.hooks)) return { file, removed: false };
  const hooks = { ...(root.hooks as Record<string, unknown>) };
  let removed = false;

  for (const eventName of HOOK_EVENTS) {
    const rawList = hooks[eventName];
    if (!Array.isArray(rawList)) continue;
    const next: HookMatcher[] = [];
    for (const rawGroup of rawList) {
      if (!rawGroup || typeof rawGroup !== 'object') { next.push(rawGroup as HookMatcher); continue; }
      const group = rawGroup as HookMatcher;
      if (!Array.isArray(group.hooks)) { next.push(group); continue; }
      const kept = group.hooks.filter(item => !isBossHookCommand(item));
      if (kept.length !== group.hooks.length) removed = true;
      if (kept.length > 0) next.push({ ...group, hooks: kept });
    }
    if (next.length > 0) hooks[eventName] = next;
    else delete hooks[eventName];
  }

  if (removed) {
    const nextRoot = { ...root };
    if (Object.keys(hooks).length > 0) nextRoot.hooks = hooks;
    else delete nextRoot.hooks;
    writeAtomicJson(file, nextRoot);
  }
  return { file, removed };
}

/** Hook 触发节流：距上次触发不足冷却窗口（默认 60 秒）时直接跳过，避免高频触发风暴。 */
export function claimHookTrigger(configDir: string, nowMs = Date.now(), cooldownMs = 60_000): boolean {
  const file = join(configDir, 'hook-last-run.json');
  if (existsSync(file)) {
    try {
      const data = JSON.parse(readFileSync(file, 'utf8')) as { at?: unknown };
      if (typeof data.at === 'number' && Number.isFinite(data.at) && nowMs - data.at < cooldownMs) return false;
    } catch { /* 损坏则重写 */ }
  }
  writeAtomicJson(file, { at: nowMs });
  return true;
}
