import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import './build-collector.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const collector = join(root, 'apps/collector');
const output = join(root, '.local/collector-release');
mkdirSync(output, { recursive: true });
execFileSync('npm', ['pack', collector, '--pack-destination', output, '--ignore-scripts', '--cache', join(root, '.local/npm-cache')], { stdio: 'inherit' });
const { version } = JSON.parse(readFileSync(join(collector, 'package.json'), 'utf8'));
const file = `boss-ai-collector-${version}.tgz`;
const archive = readFileSync(join(output, file));
writeFileSync(join(output, 'manifest.json'), JSON.stringify({ version, file, sha256: createHash('sha256').update(archive).digest('hex'), size: archive.length }) + '\n');
