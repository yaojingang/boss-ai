import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, openSync, closeSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * 分档门禁（沿用猎看 GEO）：
 * - quick：每次提交前；lint、类型、单元、组件、真实 PostgreSQL 集成、构建，以及命令行点名的 Edge 用例。
 * - daily：quick 的全部阶段 + 除隔离清单外的全部 Edge 用例；隔离到期即失败。
 * - verify：推送／部署前；全部阶段与全部 Edge 用例。
 * daily 与 verify 整机同时只运行一个，锁被占用时等待。
 */
const root = fileURLToPath(new URL('../', import.meta.url));
const npx = ['npx', '--no-install'];

const BASE = [
  ['lint', [...npx, 'eslint', 'apps', 'packages', 'scripts', '--max-warnings=0']],
  ['typecheck', ['npm', 'run', 'typecheck']],
  ['unit', [...npx, 'vitest', 'run', '--config', 'vitest.config.ts', '--coverage']],
  ['web', [...npx, 'vitest', 'run', '--config', 'vitest.web.config.ts', '--coverage']],
  ['integration', [...npx, 'vitest', 'run', '--config', 'vitest.integration.config.ts', '--coverage']],
  ['build', ['npm', 'run', 'build']],
];

const today = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' });
const specs = () => readdirSync(join(root, 'tests/web')).filter(name => name.endsWith('.spec.mjs')).sort().map(name => `tests/web/${name}`);

function quarantine() {
  const entries = JSON.parse(readFileSync(join(root, 'tests/web/quarantine.json'), 'utf8'));
  for (const entry of entries) {
    if (!entry.file || !entry.owner || !entry.reason || !entry.until) throw new Error(`Quarantine entry needs file, owner, reason and until: ${JSON.stringify(entry)}`);
    if (entry.until < today()) throw new Error(`Quarantine expired on ${entry.until}: ${entry.file}`);
  }
  return entries;
}

export function planFor(group, args = []) {
  if (group === 'quick') {
    const named = args.filter(arg => arg.startsWith('tests/web/'));
    return named.length ? [...BASE, ['edge', [...npx, 'playwright', 'test', ...named]]] : BASE;
  }
  if (group === 'daily') {
    const skipped = new Set(quarantine().map(entry => entry.file));
    const run = specs().filter(spec => !skipped.has(spec));
    return run.length ? [...BASE, ['edge', [...npx, 'playwright', 'test', ...run]]] : BASE;
  }
  if (group === 'verify') return [...BASE, ['edge', [...npx, 'playwright', 'test']]];
  throw new Error(`Unknown group: ${group}`);
}

export function lockPath(directory = root) {
  if (readdirSync(directory).includes('.git')) {
    const common = execFileSync('git', ['rev-parse', '--git-common-dir'], { cwd: directory, encoding: 'utf8' }).trim();
    return join(resolve(directory, common), 'boss-verify.lock');
  }
  const local = join(directory, '.local', 'verification');
  mkdirSync(local, { recursive: true });
  return join(local, 'boss-verify.lock');
}

const alive = pid => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function acquireLock(path, group) {
  for (let announced = false; ; announced = true) {
    try {
      const fd = openSync(path, 'wx', 0o600);
      writeFileSync(fd, JSON.stringify({ pid: process.pid, group, cwd: root, started: new Date().toISOString() }));
      closeSync(fd);
      return () => {
        try { unlinkSync(path); } catch { /* 已被清理 */ }
      };
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      let owner = null;
      try { owner = JSON.parse(readFileSync(path, 'utf8')); } catch { /* 正在写入 */ }
      if (owner && !alive(owner.pid)) {
        try { unlinkSync(path); } catch { /* 竞争清理 */ }
        continue;
      }
      if (!announced) process.stdout.write(`[verify] waiting for ${owner?.group ?? 'another'} gate (pid ${owner?.pid ?? '?'})\n`);
      await new Promise(done => setTimeout(done, 5000));
    }
  }
}

function runStage([name, command]) {
  return new Promise(done => {
    const started = Date.now();
    process.stdout.write(`[verify] ${name}: ${command.join(' ')}\n`);
    const child = spawn(command[0], command.slice(1), { cwd: root, stdio: 'inherit', env: process.env });
    child.on('close', code => done({ name, status: code === 0 ? 'passed' : 'failed', ms: Date.now() - started }));
    child.on('error', () => done({ name, status: 'failed', ms: Date.now() - started }));
  });
}

async function main(group, args) {
  const plan = planFor(group, args);
  const release = group === 'quick' ? () => {} : await acquireLock(lockPath(), group);
  const directory = join(root, '.local', 'verification', `${group}-${Date.now()}`);
  const results = [];
  try {
    for (const stage of plan) {
      const result = await runStage(stage);
      results.push(result);
      if (result.status !== 'passed') break;
    }
  } finally {
    release();
  }
  const status = results.length === plan.length && results.every(result => result.status === 'passed') ? 'passed' : 'failed';
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, 'summary.json'), JSON.stringify({ group, status, results, finishedAt: new Date().toISOString() }, null, 2));
  process.stdout.write(`[verify] ${group} ${status}; ${results.map(r => `${r.name} ${r.status} ${r.ms}ms`).join(', ')}\n`);
  if (status !== 'passed') process.exitCode = 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await main(process.argv[2], process.argv.slice(3));
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}
