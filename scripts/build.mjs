import { execFileSync } from 'node:child_process';
import { cpSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** 编译 API 与 worker 到 dist，并带上迁移 SQL（loadMigrations 按相对路径读取）。 */
const root = fileURLToPath(new URL('../', import.meta.url));
const output = join(root, 'dist');
rmSync(output, { recursive: true, force: true });
execFileSync(process.execPath, [join(root, 'node_modules/typescript/bin/tsc'), '-p', join(root, 'tsconfig.build.json')], { stdio: 'inherit' });
cpSync(join(root, 'packages/database/migrations'), join(output, 'packages/database/migrations'), { recursive: true });
cpSync(join(root, 'apps/collector/skills/boss-collector'), join(output, 'skills/boss-collector'), { recursive: true });
execFileSync(process.execPath, [join(root, 'scripts/build-report-cli.mjs')], { stdio: 'inherit' });
cpSync(join(root, 'skills/boss-report'), join(output, 'skills/boss-report'), { recursive: true });
execFileSync(process.execPath, [join(root, 'scripts/build-admin-cli.mjs')], { stdio: 'inherit' });
cpSync(join(root, 'skills/boss-admin'), join(output, 'skills/boss-admin'), { recursive: true });
execFileSync(process.execPath, [join(root, 'scripts/build-collector.mjs')], { stdio: 'inherit' });
process.stdout.write('Built dist/\n');
