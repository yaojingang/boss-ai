import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32, deflateRawSync, gzipSync } from 'node:zlib';

export type DistributableSkill = 'boss-collector' | 'boss-report' | 'boss-admin';
export type SkillPackageFormat = 'zip' | 'tgz';

export interface ParsedSkillPackageRequest {
  readonly skill: DistributableSkill;
  readonly format: SkillPackageFormat;
  readonly requiresSuperAdmin: boolean;
}

export interface BuiltSkillPackage {
  readonly skill: DistributableSkill;
  readonly format: SkillPackageFormat;
  readonly filename: string;
  readonly contentType: string;
  readonly data: Buffer;
}

const REQUEST_RE = /^(boss-collector|boss-report|boss-admin)\.(zip|tgz)$/;
const EXCLUDED_DIRS = new Set(['evals', 'node_modules', '.git']);

export function parseSkillPackageRequest(raw: string): ParsedSkillPackageRequest | null {
  const match = REQUEST_RE.exec(raw.trim());
  if (!match) return null;
  const skill = match[1] as DistributableSkill;
  const format = match[2] as SkillPackageFormat;
  return {
    skill,
    format,
    requiresSuperAdmin: skill === 'boss-admin',
  };
}

function resolveSkillDir(skill: DistributableSkill, projectRoot?: string): string {
  const roots = projectRoot
    ? [projectRoot]
    : [fileURLToPath(new URL('../../../', import.meta.url)), process.cwd()];
  for (const base of roots) {
    const candidates = [
      join(base, 'skills', skill),
      join(base, 'apps', 'collector', 'skills', skill),
    ];
    for (const dir of candidates) {
      if (existsSync(join(dir, 'SKILL.md'))) return dir;
    }
  }
  throw new Error(`SKILL_PACKAGE_SOURCE_MISSING:${skill}`);
}

interface ArchiveEntry {
  readonly archivePath: string;
  readonly content: Buffer;
  readonly executable: boolean;
}

function collectEntries(rootDir: string, skill: DistributableSkill): ArchiveEntry[] {
  const entries: ArchiveEntry[] = [];
  const walk = (absDir: string, relPosix: string) => {
    const stat = lstatSync(absDir);
    if (stat.isSymbolicLink()) throw new Error('SKILL_PACKAGE_SYMLINK');
    for (const name of readdirSync(absDir).sort()) {
      if (name.startsWith('.')) continue;
      const fullPath = join(absDir, name);
      const itemStat = lstatSync(fullPath);
      if (itemStat.isSymbolicLink()) throw new Error('SKILL_PACKAGE_SYMLINK');
      const nextRel = relPosix ? posix.join(relPosix, name) : name;
      if (itemStat.isDirectory()) {
        if (EXCLUDED_DIRS.has(name)) continue;
        walk(fullPath, nextRel);
      } else if (itemStat.isFile()) {
        entries.push({
          archivePath: posix.join(skill, nextRel),
          content: readFileSync(fullPath),
          executable: name.endsWith('.mjs') || name.endsWith('.sh'),
        });
      }
    }
  };
  walk(rootDir, '');
  if (entries.length === 0) throw new Error('SKILL_PACKAGE_EMPTY');
  return entries;
}

/** 生成标准 PKZIP (DEFLATE) 归档，macOS/Windows/Linux 原生双击或 unzip 均可直接解压。 */
function buildZip(entries: readonly ArchiveEntry[]): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let localOffset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.archivePath, 'utf8');
    const uncompressed = entry.content;
    const compressed = deflateRawSync(uncompressed, { level: 9 });
    const checksum = crc32(uncompressed) >>> 0;

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4); // version needed: 2.0
    localHeader.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    localHeader.writeUInt16LE(8, 8); // DEFLATE
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0x598d, 12); // fixed DOS date
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(uncompressed.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(0x0314, 4); // Unix + 2.0
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0x0800, 8);
    centralHeader.writeUInt16LE(8, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0x598d, 14);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(compressed.length, 20);
    centralHeader.writeUInt32LE(uncompressed.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    const unixMode = entry.executable ? 0o100755 : 0o100644;
    centralHeader.writeUInt32LE((unixMode << 16) >>> 0, 38);
    centralHeader.writeUInt32LE(localOffset, 42);

    localParts.push(localHeader, nameBuf, compressed);
    centralParts.push(centralHeader, nameBuf);
    localOffset += localHeader.length + nameBuf.length + compressed.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(localOffset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDir, eocd]);
}

function writeOctal(header: Buffer, offset: number, length: number, value: number): void {
  const str = value.toString(8).padStart(length - 1, '0') + '\0';
  header.write(str, offset, length, 'ascii');
}

/** 生成标准 POSIX ustar .tar.gz 归档，供终端一行命令 curl ... | tar -xz -C ~/.agents/skills 直接安装。 */
function buildTgz(entries: readonly ArchiveEntry[]): Buffer {
  const blocks: Buffer[] = [];
  for (const entry of entries) {
    const header = Buffer.alloc(512, 0);
    header.write(entry.archivePath, 0, 100, 'utf8');
    writeOctal(header, 100, 8, entry.executable ? 0o755 : 0o644);
    writeOctal(header, 108, 8, 0);
    writeOctal(header, 116, 8, 0);
    writeOctal(header, 124, 12, entry.content.length);
    writeOctal(header, 136, 12, 1735689600);
    header.fill(0x20, 148, 156); // checksum placeholder spaces
    header.write('0', 156, 1, 'ascii');
    header.write('ustar\0', 257, 6, 'ascii');
    header.write('00', 263, 2, 'ascii');

    let sum = 0;
    for (let i = 0; i < 512; i += 1) sum += header[i]!;
    header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');

    blocks.push(header, entry.content);
    const pad = (512 - (entry.content.length % 512)) % 512;
    if (pad > 0) blocks.push(Buffer.alloc(pad, 0));
  }
  blocks.push(Buffer.alloc(1024, 0));
  return gzipSync(Buffer.concat(blocks), { level: 9 });
}

export function buildSkillPackage(
  skill: DistributableSkill,
  format: SkillPackageFormat,
  options: { projectRoot?: string } = {},
): BuiltSkillPackage {
  const dir = resolveSkillDir(skill, options.projectRoot);
  const entries = collectEntries(dir, skill);
  const data = format === 'zip' ? buildZip(entries) : buildTgz(entries);
  return {
    skill,
    format,
    filename: `${skill}.${format}`,
    contentType: format === 'zip' ? 'application/zip' : 'application/gzip',
    data,
  };
}
