import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** 随产品分发的 Skill，安装到员工选择的本机 AI 工作台。 */
export function installCollectorSkill(tool: 'codex' | 'claude', home = homedir()): string {
  const content = readFileSync(new URL('../skills/boss-collector/SKILL.md', import.meta.url), 'utf8');
  const directory = join(home, tool === 'codex' ? '.agents' : '.claude', 'skills/boss-collector');
  mkdirSync(directory, { recursive: true });
  const file = join(directory, 'SKILL.md');
  if (existsSync(file)) {
    if (readFileSync(file, 'utf8') !== content) throw new Error('已有同名 Skill，请备份后再安装');
    return file;
  }
  writeFileSync(file, content, { flag: 'wx' });
  return file;
}
