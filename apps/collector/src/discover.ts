import { existsSync, readdirSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { SyncedCustomWorkbench } from '../../../packages/contracts/src/collector.js';
import { discoverCustomWorkbench, discoverExtendedProviders, discoverForBuiltinTool } from './providers.js';

export interface FileGroup {
  /** 稳定键：工具 + 会话文件名，用于增量判断。 */
  readonly key: string;
  readonly tool: string;
  readonly files: readonly string[];
  /** 文件大小与修改时间组成的签名，变化后重新解析整组。 */
  readonly signature: string;
  readonly custom?: SyncedCustomWorkbench | undefined;
}

const signatureOf = (files: readonly string[]) =>
  files.map(file => {
    const stat = statSync(file);
    return `${file}:${stat.size}:${Math.floor(stat.mtimeMs)}`;
  }).join('|');

function walk(directory: string, found: string[] = []): string[] {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) walk(path, found);
    else if (entry.name.endsWith('.jsonl')) found.push(path);
  }
  return found;
}

/**
 * Claude Code：~/.claude/projects/<项目>/<会话>.jsonl 与 <会话>/subagents/*.jsonl 属于同一会话，必须整组解析，
 * 否则同一小时的用量会被后上传的文件覆盖。任一文件在窗口内修改过，整组纳入。
 */
export function discoverClaude(home: string, since: Date): FileGroup[] {
  const root = join(home, '.claude/projects');
  if (!existsSync(root)) return [];
  const groups = new Map<string, string[]>();
  for (const project of readdirSync(root, { withFileTypes: true })) {
    if (!project.isDirectory()) continue;
    const projectDir = join(root, project.name);
    for (const file of walk(projectDir)) {
      const relative = file.slice(projectDir.length + 1).split(/[\\/]/);
      const session = relative.length === 1 ? basename(relative[0]!, '.jsonl') : relative[0]!;
      groups.set(session, [...(groups.get(session) ?? []), file]);
    }
  }
  return [...groups.entries()]
    .filter(([, files]) => files.some(file => statSync(file).mtimeMs >= since.getTime()))
    .map(([session, files]) => {
      const sorted = [...files].sort();
      return { key: `claude_code:${session}`, tool: 'claude_code' as const, files: sorted, signature: signatureOf(sorted) };
    })
    .sort((a, b) => a.key.localeCompare(b.key));
}

/**
 * Codex：~/.codex/sessions/YYYY/MM/DD/*.jsonl(.zst)，一个文件一个会话。目录按本地日期命名，
 * 按文件修改时间发现长会话；会话继续写入时仍保留最初的日期目录。
 */
export function discoverCodex(home: string, since: Date, until: Date = new Date()): FileGroup[] {
  const root = join(home, '.codex/sessions');
  const result: FileGroup[] = [];
  if (!existsSync(root)) return result;
  const last = until.toISOString().slice(0, 10);
  for (const year of readdirSync(root, { withFileTypes: true }).filter(entry => entry.isDirectory() && /^\d{4}$/.test(entry.name))) {
    for (const month of readdirSync(join(root, year.name), { withFileTypes: true }).filter(entry => entry.isDirectory() && /^\d{2}$/.test(entry.name))) {
      for (const day of readdirSync(join(root, year.name, month.name), { withFileTypes: true }).filter(entry => entry.isDirectory() && /^\d{2}$/.test(entry.name))) {
        if (`${year.name}-${month.name}-${day.name}` > last && Date.parse(`${year.name}-${month.name}-${day.name}`) > until.getTime() + 86_400_000) continue;
        const directory = join(root, year.name, month.name, day.name);
        for (const entry of readdirSync(directory, { withFileTypes: true }).filter(entry => entry.isFile() && /\.jsonl(\.zst)?$/.test(entry.name))) {
          const name = entry.name;
          const file = join(directory, name);
          if (statSync(file).mtimeMs < since.getTime()) continue;
          result.push({ key: `codex:${name.replace(/\.jsonl(\.zst)?$/, '')}`, tool: 'codex', files: [file], signature: signatureOf([file]) });
        }
      }
    }
  }
  return result.sort((a, b) => a.key.localeCompare(b.key));
}

/** 扫描本机支持的全部 Top 20 AI 工作台与管理员新增自定义工作台会话日志。 */
export function discoverAll(
  home: string,
  since: Date,
  until: Date = new Date(),
  customWorkbenches: readonly SyncedCustomWorkbench[] = [],
): FileGroup[] {
  return [
    ...discoverClaude(home, since),
    ...discoverCodex(home, since, until),
    ...discoverExtendedProviders(home, since, customWorkbenches),
  ];
}

/** 仅扫描单个指定工作台（供管理员后台“测试日志获取”只读探测使用）。 */
export function discoverSingleWorkbench(
  home: string,
  target: { readonly key: string; readonly builtin: boolean; readonly custom?: SyncedCustomWorkbench | undefined },
  since: Date,
  until: Date = new Date(),
): FileGroup[] {
  if (!target.builtin && target.custom) return discoverCustomWorkbench(home, target.custom, since);
  if (target.key === 'claude_code') return discoverClaude(home, since);
  if (target.key === 'codex') return discoverCodex(home, since, until);
  return discoverForBuiltinTool(home, target.key, since);
}
