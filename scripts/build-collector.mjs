import { execFileSync } from 'node:child_process';
import { chmodSync, cpSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const collector = join(root, 'apps/collector');
rmSync(join(collector, 'dist'), { recursive: true, force: true });
execFileSync(process.execPath, [join(root, 'node_modules/typescript/bin/tsc'), '-p', join(collector, 'tsconfig.build.json')], { stdio: 'inherit' });
cpSync(join(collector, 'skills'), join(collector, 'dist/apps/collector/skills'), { recursive: true });
cpSync(join(root, 'LICENSE'), join(collector, 'LICENSE'));
cpSync(join(root, 'NOTICE'), join(collector, 'NOTICE'));
chmodSync(join(collector, 'dist/apps/collector/src/cli.js'), 0o755);
process.stdout.write('Built collector CLI and Skill\n');
