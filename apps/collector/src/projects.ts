import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

export interface ProjectSelection {
  readonly mode: 'all' | 'selected';
  readonly directories: readonly string[];
  readonly configured: boolean;
}

const absolute = (input: string) => {
  if (!input) throw new Error('请提供项目目录');
  return resolve(input === '~' ? homedir() : input.startsWith('~/') ? join(homedir(), input.slice(2)) : input);
};
const canonical = (input: string) => realpathSync.native(input);

/** 目录清单只留在当前操作系统用户的配置中，不进入服务端或上传报文。 */
export class ProjectSettings {
  private readonly file: string;
  constructor(private readonly directory: string) { this.file = join(directory, 'projects.json'); }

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
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    const temporary = `${this.file}.${process.pid}.tmp`;
    writeFileSync(temporary, `${JSON.stringify({ mode, directories }, null, 2)}\n`, { mode: 0o600 });
    chmodSync(temporary, 0o600);
    renameSync(temporary, this.file);
    return this.read();
  }

  add(input: string): ProjectSelection {
    let path: string;
    try {
      path = canonical(absolute(input));
      if (!statSync(path).isDirectory()) throw new Error();
    } catch { throw new Error('请选择存在且可读取的项目目录'); }
    const previous = this.read();
    const directories = previous.mode === 'selected' ? previous.directories : [];
    return this.write('selected', [...new Set([...directories, path])].sort());
  }

  remove(input: string): ProjectSelection {
    const path = absolute(input);
    let target = path;
    for (let ancestor = path; ; ancestor = dirname(ancestor)) {
      try { target = resolve(canonical(ancestor), relative(ancestor, path)); break; }
      catch { if (dirname(ancestor) === ancestor) break; }
    }
    return this.write('selected', this.read().directories.filter(item => item !== path && item !== target));
  }
  clear() { return this.write('selected', []); }
  all() { return this.write('all', []); }
}

/** 精确匹配目录边界；跨项目会话须所有工作目录均在清单内，符号链接按真实目标判断。 */
export function matchesProjects(paths: readonly string[], selection: ProjectSelection): boolean {
  if (selection.mode === 'all') return true;
  if (!paths.length || !selection.directories.length) return false;
  return paths.every(path => {
    if (!isAbsolute(path)) return false;
    let actual: string;
    try { actual = canonical(path); } catch { return false; }
    return selection.directories.some(root => {
      const within = relative(root, actual);
      return !within || (within !== '..' && !within.startsWith(`..${sep}`) && !isAbsolute(within));
    });
  });
}
