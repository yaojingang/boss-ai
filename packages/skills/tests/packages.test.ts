import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { buildSkillPackage, parseSkillPackageRequest } from '../src/packages.js';

const dirs: string[] = [];
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'boss-skill-pkg-'));
  dirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** 解析标准 ZIP Local File Headers 并解压验证每个条目的字节内容。 */
function extractZipEntries(zip: Buffer): Map<string, string> {
  const entries = new Map<string, string>();
  let offset = 0;
  while (offset + 4 <= zip.length) {
    const sig = zip.readUInt32LE(offset);
    if (sig === 0x02014b50 || sig === 0x06054b50) break;
    expect(sig).toBe(0x04034b50);
    const method = zip.readUInt16LE(offset + 8);
    const compressedSize = zip.readUInt32LE(offset + 18);
    const nameLen = zip.readUInt16LE(offset + 26);
    const extraLen = zip.readUInt16LE(offset + 28);
    const name = zip.subarray(offset + 30, offset + 30 + nameLen).toString('utf8');
    const dataStart = offset + 30 + nameLen + extraLen;
    const raw = zip.subarray(dataStart, dataStart + compressedSize);
    const content = method === 8 ? inflateRawSync(raw) : raw;
    entries.set(name, content.toString('utf8'));
    offset = dataStart + compressedSize;
  }
  // 校验 End of Central Directory 存在
  expect(zip.readUInt32LE(zip.length - 22)).toBe(0x06054b50);
  return entries;
}

describe('Skill downloadable packages (.zip & .tgz)', () => {
  it('parses allowlisted skill package filenames and rejects traversal or unknown skills', () => {
    expect(parseSkillPackageRequest('boss-collector.zip')).toEqual({ skill: 'boss-collector', format: 'zip', requiresSuperAdmin: false });
    expect(parseSkillPackageRequest('boss-report.tgz')).toEqual({ skill: 'boss-report', format: 'tgz', requiresSuperAdmin: false });
    expect(parseSkillPackageRequest('boss-admin.zip')).toEqual({ skill: 'boss-admin', format: 'zip', requiresSuperAdmin: true });
    for (const bad of ['../secret.zip', 'boss-collector.tar', 'unknown.zip', 'boss-collector.zip/evil', '']) {
      expect(parseSkillPackageRequest(bad)).toBeNull();
    }
  });

  it('builds valid .zip and .tgz archives for employee and admin skills while excluding evals and hidden files', () => {
    const root = tempDir();
    const collectorDir = join(root, 'apps/collector/skills/boss-collector');
    const reportDir = join(root, 'skills/boss-report');
    mkdirSync(collectorDir, { recursive: true });
    mkdirSync(join(reportDir, 'references'), { recursive: true });
    mkdirSync(join(reportDir, 'scripts'), { recursive: true });
    mkdirSync(join(reportDir, 'evals'), { recursive: true });
    writeFileSync(join(collectorDir, 'SKILL.md'), '# boss-collector\n');
    writeFileSync(join(collectorDir, '.DS_Store'), 'junk');
    writeFileSync(join(reportDir, 'SKILL.md'), '# boss-report\n');
    writeFileSync(join(reportDir, 'references/setup.md'), '# setup\n');
    writeFileSync(join(reportDir, 'scripts/boss-report.mjs'), '#!/usr/bin/env node\nconsole.log("ok");\n');
    writeFileSync(join(reportDir, 'evals/trigger-cases.json'), '[]');

    const zipPkg = buildSkillPackage('boss-report', 'zip', { projectRoot: root });
    expect(zipPkg.filename).toBe('boss-report.zip');
    expect(zipPkg.contentType).toBe('application/zip');
    const zipEntries = extractZipEntries(zipPkg.data);
    expect([...zipEntries.keys()].sort()).toEqual([
      'boss-report/SKILL.md',
      'boss-report/references/setup.md',
      'boss-report/scripts/boss-report.mjs',
    ]);
    expect(zipEntries.get('boss-report/SKILL.md')).toBe('# boss-report\n');

    const tgzPkg = buildSkillPackage('boss-collector', 'tgz', { projectRoot: root });
    expect(tgzPkg.filename).toBe('boss-collector.tgz');
    expect(tgzPkg.contentType).toBe('application/gzip');
    const unpackDir = tempDir();
    const archivePath = join(unpackDir, 'boss-collector.tgz');
    writeFileSync(archivePath, tgzPkg.data);
    execFileSync('tar', ['-xzf', archivePath, '-C', unpackDir]);
    expect(readFileSync(join(unpackDir, 'boss-collector/SKILL.md'), 'utf8')).toBe('# boss-collector\n');
    expect(existsSync(join(unpackDir, 'boss-collector/.DS_Store'))).toBe(false);
  });

  it('rejects symlinks inside skill source directories', () => {
    const root = tempDir();
    const collectorDir = join(root, 'apps/collector/skills/boss-collector');
    mkdirSync(collectorDir, { recursive: true });
    writeFileSync(join(collectorDir, 'SKILL.md'), '# collector\n');
    const outside = join(root, 'outside.txt');
    writeFileSync(outside, 'secret');
    symlinkSync(outside, join(collectorDir, 'leak.md'));
    expect(() => buildSkillPackage('boss-collector', 'zip', { projectRoot: root })).toThrow(/SKILL_PACKAGE_SYMLINK/);
  });
});
