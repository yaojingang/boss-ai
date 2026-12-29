import { createHash, timingSafeEqual } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { extname, join, posix } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import type { WebManifestFile, WebReleaseManifest } from '../../contracts/src/web-releases.js';

export const MAX_ARCHIVE_BYTES = 10 * 1024 * 1024;
export const MAX_UNCOMPRESSED_BYTES = 30 * 1024 * 1024;
export const MAX_SINGLE_FILE_BYTES = 5 * 1024 * 1024;
export const MAX_CHUNK_BYTES = 512 * 1024;
export const MAX_ARCHIVE_FILES = 500;

const ALLOWED_EXTENSIONS = new Set([
  '.html', '.js', '.css', '.svg', '.png', '.webp', '.woff2', '.json', '.txt', '.ico',
]);

export interface PackedWebArchive {
  readonly archive: Buffer;
  readonly sha256: string;
  readonly fileCount: number;
  readonly totalBytes: number;
}

export interface ValidatedWebArchive {
  readonly files: ReadonlyMap<string, Buffer>;
  readonly sha256: string;
  readonly fileCount: number;
  readonly totalBytes: number;
}

export interface ScannedWebDirectory {
  readonly manifest: WebReleaseManifest;
  readonly files: ReadonlyMap<string, Buffer>;
  readonly sha256: string;
  readonly fileCount: number;
  readonly totalBytes: number;
}

export function validateWebRelativePath(rawName: string): string {
  const cleaned = rawName.replace(/^\.\//, '');
  if (!cleaned || cleaned.startsWith('/') || cleaned.includes('\\') || cleaned.includes('\0')) {
    throw new Error('ARCHIVE_PATH_INVALID');
  }
  const normalized = posix.normalize(cleaned);
  if (normalized === '.' || normalized === '..' || normalized.startsWith('../') || normalized.startsWith('/')) {
    throw new Error('ARCHIVE_PATH_TRAVERSAL');
  }
  const segments = normalized.split('/');
  if (segments.some(segment => !segment || segment === '.' || segment === '..' || segment.startsWith('.'))) {
    throw new Error('ARCHIVE_HIDDEN_OR_TRAVERSAL');
  }
  const ext = extname(normalized).toLowerCase();
  if (!ALLOWED_EXTENSIONS.has(ext)) {
    throw new Error('ARCHIVE_EXTENSION_FORBIDDEN');
  }
  return normalized;
}

/** 校验 index.html 结构、禁止外部脚本/样式注入，并核对全部本地 /assets/* 引用闭合。 */
export function validateIndexHtmlSecurity(html: string, availableFiles: ReadonlySet<string>): void {
  if (!html || !/<\/head>/i.test(html)) throw new Error('ARCHIVE_MISSING_HEAD');
  const tagRe = /<(script|link|base)\b([^>]*)>/gi;
  let match: RegExpExecArray | null;
  while ((match = tagRe.exec(html)) !== null) {
    const tag = match[1]!.toLowerCase();
    const attrs = match[2] ?? '';
    const attrName = tag === 'script' ? 'src' : 'href';
    const attrRe = new RegExp(`\\b${attrName}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i');
    const attrMatch = attrRe.exec(attrs);
    if (!attrMatch) continue;
    const rawRef = (attrMatch[1] ?? attrMatch[2] ?? attrMatch[3] ?? '').trim();
    if (!rawRef) continue;
    if (/^(?:https?:)?\/\//i.test(rawRef) || /^data:/i.test(rawRef) || /^javascript:/i.test(rawRef)) {
      throw new Error('ARCHIVE_EXTERNAL_RESOURCE_FORBIDDEN');
    }
    if (tag === 'base') continue;
    const cleanRef = rawRef.split(/[?#]/)[0]!.replace(/^\/+/, '');
    if (cleanRef.startsWith('assets/') && !availableFiles.has(cleanRef)) {
      throw new Error(`ARCHIVE_MISSING_REFERENCED_ASSET:${cleanRef}`);
    }
  }
}

export function computeManifestSha256(files: readonly WebManifestFile[]): string {
  const canonical = [...files]
    .sort((a, b) => a.path.localeCompare(b.path))
    .map(file => `${file.path}\0${file.sha256}\0${file.size}`)
    .join('\n');
  return createHash('sha256').update(canonical).digest('hex');
}

/** 扫描本地前端构建目录并产出确定性 CAS 清单（默认跳过由 Nginx 独立服务的 help 文档目录）。 */
export function scanWebDirectoryManifest(directory: string, options: { readonly excludeTopDirs?: readonly string[] } = {}): ScannedWebDirectory {
  const excluded = new Set(options.excludeTopDirs ?? ['help']);
  const files = new Map<string, Buffer>();
  const manifestFiles: WebManifestFile[] = [];
  let totalBytes = 0;

  const walk = (currentDir: string, prefix: string) => {
    const entries = readdirSync(currentDir).sort();
    for (const entry of entries) {
      if (entry.startsWith('.')) throw new Error('ARCHIVE_HIDDEN_OR_TRAVERSAL');
      const fullPath = join(currentDir, entry);
      const stat = lstatSync(fullPath);
      if (stat.isSymbolicLink()) throw new Error('ARCHIVE_SYMLINK_FORBIDDEN');
      const rel = prefix ? `${prefix}/${entry}` : entry;
      if (stat.isDirectory()) {
        if (!prefix && excluded.has(entry)) continue;
        walk(fullPath, rel);
      } else if (stat.isFile()) {
        const safePath = validateWebRelativePath(rel);
        const content = readFileSync(fullPath);
        if (content.length > MAX_SINGLE_FILE_BYTES) throw new Error('ARCHIVE_FILE_TOO_LARGE');
        totalBytes += content.length;
        if (files.size + 1 > MAX_ARCHIVE_FILES || totalBytes > MAX_UNCOMPRESSED_BYTES) throw new Error('ARCHIVE_LIMIT_EXCEEDED');
        const sha256 = createHash('sha256').update(content).digest('hex');
        files.set(safePath, content);
        manifestFiles.push({ path: safePath, sha256, size: content.length });
      } else {
        throw new Error('ARCHIVE_ENTRY_TYPE_FORBIDDEN');
      }
    }
  };

  walk(directory, '');
  if (files.size === 0) throw new Error('ARCHIVE_EMPTY');
  const indexHtml = files.get('index.html');
  if (!indexHtml || indexHtml.length === 0) throw new Error('ARCHIVE_MISSING_INDEX');
  const fileSet = new Set(files.keys());
  if (![...fileSet].some(key => key.startsWith('assets/'))) throw new Error('ARCHIVE_MISSING_ASSETS');
  validateIndexHtmlSecurity(indexHtml.toString('utf8'), fileSet);

  manifestFiles.sort((a, b) => a.path.localeCompare(b.path));
  return {
    manifest: { files: manifestFiles },
    files,
    sha256: computeManifestSha256(manifestFiles),
    fileCount: manifestFiles.length,
    totalBytes,
  };
}

function createTarHeader(name: string, size: number): Buffer {
  const header = Buffer.alloc(512, 0);
  const nameBytes = Buffer.from(name, 'utf8');
  if (nameBytes.length > 100) {
    const slash = name.lastIndexOf('/');
    if (slash <= 0 || Buffer.byteLength(name.slice(0, slash)) > 155 || Buffer.byteLength(name.slice(slash + 1)) > 100) {
      throw new Error('ARCHIVE_NAME_TOO_LONG');
    }
    header.write(name.slice(slash + 1), 0, 100, 'utf8');
    header.write(name.slice(0, slash), 345, 155, 'utf8');
  } else {
    nameBytes.copy(header, 0);
  }
  header.write('0000644\0', 100, 8, 'ascii');
  header.write('0000000\0', 108, 8, 'ascii');
  header.write('0000000\0', 116, 8, 'ascii');
  header.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii');
  header.write('00000000000\0', 136, 12, 'ascii');
  header.fill(0x20, 148, 156);
  header.write('0', 156, 1, 'ascii');
  header.write('ustar\0', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');
  let checksum = 0;
  for (let i = 0; i < 512; i += 1) checksum += header[i]!;
  header.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
  return header;
}

/** 将本地前端构建目录打包为标准 USTAR .tar.gz，禁止符号链接与隐藏文件。 */
export function packWebDirectory(directory: string): PackedWebArchive {
  const chunks: Buffer[] = [];
  let fileCount = 0;
  let totalBytes = 0;

  const walk = (currentDir: string, prefix: string) => {
    const entries = readdirSync(currentDir).sort();
    for (const entry of entries) {
      if (entry.startsWith('.')) throw new Error('ARCHIVE_HIDDEN_OR_TRAVERSAL');
      const fullPath = join(currentDir, entry);
      const stat = lstatSync(fullPath);
      if (stat.isSymbolicLink()) throw new Error('ARCHIVE_SYMLINK_FORBIDDEN');
      const rel = prefix ? `${prefix}/${entry}` : entry;
      if (stat.isDirectory()) {
        walk(fullPath, rel);
      } else if (stat.isFile()) {
        const safePath = validateWebRelativePath(rel);
        const content = readFileSync(fullPath);
        fileCount += 1;
        totalBytes += content.length;
        if (fileCount > MAX_ARCHIVE_FILES || totalBytes > MAX_UNCOMPRESSED_BYTES) throw new Error('ARCHIVE_LIMIT_EXCEEDED');
        chunks.push(createTarHeader(safePath, content.length));
        chunks.push(content);
        const remainder = content.length % 512;
        if (remainder !== 0) chunks.push(Buffer.alloc(512 - remainder, 0));
      } else {
        throw new Error('ARCHIVE_ENTRY_TYPE_FORBIDDEN');
      }
    }
  };

  walk(directory, '');
  if (fileCount === 0) throw new Error('ARCHIVE_EMPTY');
  chunks.push(Buffer.alloc(1024, 0));
  const archive = gzipSync(Buffer.concat(chunks), { level: 9 });
  if (archive.length > MAX_ARCHIVE_BYTES) throw new Error('ARCHIVE_TOO_LARGE');
  const sha256 = createHash('sha256').update(archive).digest('hex');
  return { archive, sha256, fileCount, totalBytes };
}

function readTarString(buffer: Buffer, offset: number, length: number): string {
  const slice = buffer.subarray(offset, offset + length);
  const zero = slice.indexOf(0);
  return slice.subarray(0, zero >= 0 ? zero : length).toString('utf8');
}

/** 服务端严格校验并解析 .tar.gz 前端发布包：防路径穿越、符号链接、非法后缀、zip 炸弹、外部脚本注入与哈希篡改。 */
export function extractValidatedWebArchive(archive: Buffer, expectedSha256: string): ValidatedWebArchive {
  if (!archive.length || archive.length > MAX_ARCHIVE_BYTES) throw new Error('ARCHIVE_TOO_LARGE');
  if (!/^[a-f0-9]{64}$/.test(expectedSha256)) throw new Error('ARCHIVE_CHECKSUM_INVALID');
  const actualSha256 = createHash('sha256').update(archive).digest('hex');
  if (!timingSafeEqual(Buffer.from(actualSha256), Buffer.from(expectedSha256))) throw new Error('ARCHIVE_CHECKSUM_MISMATCH');

  let tar: Buffer;
  try {
    tar = gunzipSync(archive, { maxOutputLength: MAX_UNCOMPRESSED_BYTES + 2 * 1024 * 1024 });
  } catch {
    throw new Error('ARCHIVE_DECOMPRESS_FAILED');
  }
  if (tar.length < 1024 || tar.length % 512 !== 0) throw new Error('ARCHIVE_TAR_INVALID');

  const files = new Map<string, Buffer>();
  let totalBytes = 0;
  let offset = 0;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    offset += 512;
    if (header.every(byte => byte === 0)) break;

    const storedChecksum = Number.parseInt(readTarString(header, 148, 8).trim(), 8);
    let computedChecksum = 0;
    for (let i = 0; i < 512; i += 1) computedChecksum += (i >= 148 && i < 156) ? 0x20 : header[i]!;
    if (!Number.isFinite(storedChecksum) || storedChecksum !== computedChecksum) throw new Error('ARCHIVE_HEADER_CHECKSUM_INVALID');

    const typeFlag = readTarString(header, 156, 1) || '0';
    const rawName = readTarString(header, 0, 100);
    const rawPrefix = readTarString(header, 345, 155);
    const fullName = rawPrefix ? `${rawPrefix}/${rawName}` : rawName;
    const size = Number.parseInt(readTarString(header, 124, 12).trim() || '0', 8);
    if (!Number.isSafeInteger(size) || size < 0) throw new Error('ARCHIVE_SIZE_INVALID');

    if (typeFlag === '5') continue;
    if (typeFlag !== '0' && typeFlag !== '\0') throw new Error('ARCHIVE_ENTRY_TYPE_FORBIDDEN');

    const safePath = validateWebRelativePath(fullName);
    if (files.has(safePath)) throw new Error('ARCHIVE_DUPLICATE_ENTRY');
    if (offset + size > tar.length) throw new Error('ARCHIVE_TRUNCATED');

    totalBytes += size;
    if (files.size + 1 > MAX_ARCHIVE_FILES || totalBytes > MAX_UNCOMPRESSED_BYTES) throw new Error('ARCHIVE_LIMIT_EXCEEDED');
    files.set(safePath, Buffer.from(tar.subarray(offset, offset + size)));
    offset += Math.ceil(size / 512) * 512;
  }

  const indexHtml = files.get('index.html');
  if (!indexHtml || indexHtml.length === 0) throw new Error('ARCHIVE_MISSING_INDEX');
  const fileSet = new Set(files.keys());
  if (![...fileSet].some(key => key.startsWith('assets/'))) throw new Error('ARCHIVE_MISSING_ASSETS');
  validateIndexHtmlSecurity(indexHtml.toString('utf8'), fileSet);

  return { files, sha256: actualSha256, fileCount: files.size, totalBytes };
}
