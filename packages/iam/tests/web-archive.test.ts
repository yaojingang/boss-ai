import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { extractValidatedWebArchive, packWebDirectory, scanWebDirectoryManifest } from '../src/web-archive.js';

const dirs: string[] = [];
const tempDir = () => { const d = mkdtempSync(join(tmpdir(), 'boss-web-arc-')); dirs.push(d); return d; };
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

function craftRawTar(name: string, typeFlag: string, content = Buffer.from('ok')): Buffer {
  const header = Buffer.alloc(512, 0);
  header.write(name, 0, 100, 'utf8');
  header.write('0000644\0', 100, 8, 'ascii');
  header.write(`${content.length.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii');
  header.fill(0x20, 148, 156);
  header.write(typeFlag, 156, 1, 'ascii');
  header.write('ustar\0', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');
  let sum = 0;
  for (let i = 0; i < 512; i += 1) sum += header[i]!;
  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
  const pad = content.length % 512 === 0 ? Buffer.alloc(0) : Buffer.alloc(512 - (content.length % 512), 0);
  return gzipSync(Buffer.concat([header, content, pad, Buffer.alloc(1024, 0)]));
}

describe('web archive packer & security validator', () => {
  it('packs and validates a clean frontend dist directory', () => {
    const dir = tempDir();
    mkdirSync(join(dir, 'assets'), { recursive: true });
    writeFileSync(join(dir, 'index.html'), '<!doctype html><head></head><body>ok</body>');
    writeFileSync(join(dir, 'assets/app-123.js'), 'console.log(1);');
    const packed = packWebDirectory(dir);
    const extracted = extractValidatedWebArchive(packed.archive, packed.sha256);
    expect(extracted.fileCount).toBe(2);
    expect(extracted.files.get('index.html')?.toString('utf8')).toContain('ok');
    expect(extracted.files.get('assets/app-123.js')?.toString('utf8')).toBe('console.log(1);');
  });

  it('rejects symlinks, traversal paths, forbidden extensions, checksum tampering, and missing index/assets', () => {
    const dir = tempDir();
    mkdirSync(join(dir, 'assets'), { recursive: true });
    writeFileSync(join(dir, 'index.html'), '<html></html>');
    symlinkSync('/etc/passwd', join(dir, 'assets/link.js'));
    expect(() => packWebDirectory(dir)).toThrow(/SYMLINK/);

    for (const [name, flag] of [['../evil.js', '0'], ['/etc/passwd', '0'], ['assets/shell.sh', '0'], ['assets/link.js', '2']] as const) {
      const gz = craftRawTar(name, flag);
      const hash = createHash('sha256').update(gz).digest('hex');
      expect(() => extractValidatedWebArchive(gz, hash)).toThrow();
    }

    const validDir = tempDir();
    mkdirSync(join(validDir, 'assets'), { recursive: true });
    writeFileSync(join(validDir, 'index.html'), '<html><head></head></html>');
    writeFileSync(join(validDir, 'assets/a.js'), '1');
    const packed = packWebDirectory(validDir);
    expect(() => extractValidatedWebArchive(packed.archive, '0'.repeat(64))).toThrow(/CHECKSUM_MISMATCH/);

    const noHead = tempDir();
    mkdirSync(join(noHead, 'assets'), { recursive: true });
    writeFileSync(join(noHead, 'index.html'), '<html><body>no head</body></html>');
    writeFileSync(join(noHead, 'assets/a.js'), '1');
    const packedNoHead = packWebDirectory(noHead);
    expect(() => extractValidatedWebArchive(packedNoHead.archive, packedNoHead.sha256)).toThrow(/MISSING_HEAD/);

    const noAssets = tempDir();
    writeFileSync(join(noAssets, 'index.html'), '<html><head></head></html>');
    const packedNoAssets = packWebDirectory(noAssets);
    expect(() => extractValidatedWebArchive(packedNoAssets.archive, packedNoAssets.sha256)).toThrow(/MISSING_ASSETS/);
  });

  it('enforces Vite asset closure and blocks external script or stylesheet injection', () => {
    const good = tempDir();
    mkdirSync(join(good, 'assets'), { recursive: true });
    writeFileSync(join(good, 'index.html'), '<!doctype html><html><head><link rel="stylesheet" href="/assets/app-1.css"><script type="module" src="/assets/app-1.js"></script></head><body><div id="root"></div></body></html>');
    writeFileSync(join(good, 'assets/app-1.js'), 'console.log("ok");');
    writeFileSync(join(good, 'assets/app-1.css'), 'body{color:black;}');
    const scanned = scanWebDirectoryManifest(good);
    expect(scanned.manifest.files).toHaveLength(3);

    const brokenRef = tempDir();
    mkdirSync(join(brokenRef, 'assets'), { recursive: true });
    writeFileSync(join(brokenRef, 'index.html'), '<!doctype html><html><head><script type="module" src="/assets/missing-999.js"></script></head><body><div id="root"></div></body></html>');
    writeFileSync(join(brokenRef, 'assets/app-1.js'), 'console.log("ok");');
    expect(() => scanWebDirectoryManifest(brokenRef)).toThrow(/MISSING_REFERENCED_ASSET/);

    const externalScript = tempDir();
    mkdirSync(join(externalScript, 'assets'), { recursive: true });
    writeFileSync(join(externalScript, 'index.html'), '<!doctype html><html><head><script src="https://evil.example/pwn.js"></script></head><body><div id="root"></div></body></html>');
    writeFileSync(join(externalScript, 'assets/app-1.js'), 'console.log("ok");');
    expect(() => scanWebDirectoryManifest(externalScript)).toThrow(/EXTERNAL_RESOURCE_FORBIDDEN/);

    const externalBase = tempDir();
    mkdirSync(join(externalBase, 'assets'), { recursive: true });
    writeFileSync(join(externalBase, 'index.html'), '<!doctype html><html><head><base href="https://evil.example/"><script src="/assets/app-1.js"></script></head><body><div id="root"></div></body></html>');
    writeFileSync(join(externalBase, 'assets/app-1.js'), 'console.log("ok");');
    expect(() => scanWebDirectoryManifest(externalBase)).toThrow(/EXTERNAL_RESOURCE_FORBIDDEN/);

    // Excludes top-level help/ directory (served separately by Nginx) when scanning dist
    mkdirSync(join(good, 'help'), { recursive: true });
    writeFileSync(join(good, 'help/index.html'), '<html>guide</html>');
    expect(scanWebDirectoryManifest(good).manifest.files.some(f => f.path.startsWith('help/'))).toBe(false);
  });
});
