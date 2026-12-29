import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { PoolClient } from 'pg';
import { digestToken } from '../../authn/src/tokens.js';
import { isSuperAdmin, type Actor } from '../../authz/src/index.js';
import { buildAdminUrl } from '../../contracts/src/site.js';
import {
  commitWebReleaseSchema, prepareWebReleaseSchema, promoteWebReleaseSchema, pruneWebReleasesSchema,
  rollbackWebReleaseSchema, SHA256_RE, WEB_RELEASE_NO_RE,
  type CommitWebReleaseInput, type PrepareWebReleaseResult, type PreviewTokenResult, type PruneWebReleasesResult,
  type WebManifestFile, type WebReleaseDetailView, type WebReleaseDiffEntry, type WebReleaseDiffView,
  type WebReleaseManifest, type WebReleasesListView, type WebReleaseStatus, type WebReleaseStatusView, type WebReleaseView,
} from '../../contracts/src/web-releases.js';
import { withOrgTransaction, type ConnectionPool } from '../../database/src/transactions.js';
import { LATEST_SCHEMA_VERSION } from '../../database/src/version.js';
import { isUuid } from '../../ingest/src/scope.js';
import { MemoryDeviceAuthStore, type DeviceAuthStore } from './admin-cli.js';
import { fail } from './errors.js';
import type { SiteSettingsService } from './site-settings.js';
import {
  computeManifestSha256, extractValidatedWebArchive, MAX_ARCHIVE_FILES, MAX_CHUNK_BYTES, MAX_SINGLE_FILE_BYTES,
  MAX_UNCOMPRESSED_BYTES, scanWebDirectoryManifest, validateIndexHtmlSecurity, validateWebRelativePath,
} from './web-archive.js';

export type { WebReleaseView, WebReleasesListView };

interface CurrentPointer {
  readonly orgId?: string;
  readonly releaseId: string | null;
  readonly releaseNo?: string | null;
  readonly sha256?: string;
  readonly reason?: string;
  readonly updatedAt: string;
}

interface UploadSessionRecord {
  readonly uploadId: string;
  readonly orgId: string;
  readonly memberId: string;
  readonly manifest: WebReleaseManifest;
  readonly manifestSha256: string;
  readonly missingSizes: Record<string, number>;
  readonly note: string;
  readonly gitCommit: string;
  readonly gitBranch: string;
  readonly affectedPages: readonly string[];
  readonly totalBytes: number;
  readonly createdAt: number;
}

interface PreviewRecord {
  readonly orgId: string;
  readonly memberId: string;
  readonly releaseId: string;
  readonly releaseNo: string;
}

interface WebReleaseRow {
  id: string;
  release_no: string;
  status: WebReleaseStatus;
  sha256: string;
  file_count: number;
  total_bytes: number;
  note: string;
  git_commit: string;
  git_branch: string;
  affected_pages: string[];
  manifest: WebReleaseManifest;
  active: boolean;
  published_by: string | null;
  publisher_name: string | null;
  promoted_by: string | null;
  promoter_name: string | null;
  promoted_at: Date | null;
  pruned_at: Date | null;
  created_at: Date;
}

export interface ResolvedWebHtml {
  readonly html: string;
  readonly releaseId: string;
  readonly releaseNo: string;
  readonly sha256: string;
}

export interface WebReleaseServiceOptions {
  readonly store?: DeviceAuthStore;
  readonly site?: Pick<SiteSettingsService, 'getAdminPath'>;
  readonly webDistDir?: string | null;
  readonly serverAppVersion?: string;
  readonly serverRevision?: string;
  readonly now?: () => Date;
  readonly gcGraceMs?: number;
}

const UPLOAD_TTL_SECONDS = 900;
const PREVIEW_TTL_SECONDS = 900;
const STAGED_RETENTION_MS = 24 * 3600_000;
const DEFAULT_GC_GRACE_MS = 3600_000;
const MAX_CHUNKS_PER_FILE = Math.ceil(MAX_SINGLE_FILE_BYTES / MAX_CHUNK_BYTES);
const UPLOAD_ID_RE = /^[A-Za-z0-9_-]{16,96}$/;

const SELECT_RELEASE_COLUMNS = `
  r.id, r.release_no, r.status, r.sha256, r.file_count, r.total_bytes, r.note,
  r.git_commit, r.git_branch, r.affected_pages, r.manifest, r.active,
  r.published_by, pm.name AS publisher_name,
  r.promoted_by, prm.name AS promoter_name,
  r.promoted_at, r.pruned_at, r.created_at`;

const SELECT_RELEASE_FROM = `
  FROM boss.web_releases r
  LEFT JOIN boss.members pm ON pm.org_id = r.org_id AND pm.id = r.published_by
  LEFT JOIN boss.members prm ON prm.org_id = r.org_id AND prm.id = r.promoted_by`;

function writeAtomicFile(path: string, content: Buffer): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o755 });
  const tmp = `${path}.${randomBytes(6).toString('hex')}.tmp`;
  writeFileSync(tmp, content, { mode: 0o644, flag: 'wx' });
  renameSync(tmp, path);
}

function writeAtomicJson(path: string, data: unknown): void {
  writeAtomicFile(path, Buffer.from(JSON.stringify(data, null, 2) + '\n', 'utf8'));
}

function generateReleaseNo(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  const ymd = `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}`;
  const hms = `${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}`;
  return `WEB-${ymd}-${hms}-${randomBytes(2).toString('hex')}`;
}

function toView(row: WebReleaseRow): WebReleaseView {
  return {
    id: row.id,
    releaseNo: row.release_no,
    status: row.status,
    sha256: row.sha256,
    fileCount: row.file_count,
    totalBytes: row.total_bytes,
    note: row.note,
    gitCommit: row.git_commit ?? '',
    gitBranch: row.git_branch ?? '',
    affectedPages: row.affected_pages ?? [],
    active: row.active,
    publishedBy: row.published_by ? { id: row.published_by, name: row.publisher_name ?? '已删除成员' } : null,
    promotedBy: row.promoted_by ? { id: row.promoted_by, name: row.promoter_name ?? '已删除成员' } : null,
    promotedAt: row.promoted_at?.toISOString() ?? null,
    createdAt: row.created_at.toISOString(),
  };
}

function toDetailView(row: WebReleaseRow): WebReleaseDetailView {
  const manifest = row.manifest && Array.isArray(row.manifest.files) ? row.manifest : { files: [] };
  return { ...toView(row), manifest };
}

function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

function blobPathOf(liveDir: string, sha256: string): string {
  return join(liveDir, 'blobs', sha256.slice(0, 2), sha256);
}

function listFilesRecursively(dir: string, prefix = ''): string[] {
  if (!existsSync(dir)) return [];
  const results: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const stat = lstatSync(full);
    const rel = prefix ? `${prefix}/${entry}` : entry;
    if (stat.isDirectory()) results.push(...listFilesRecursively(full, rel));
    else if (stat.isFile()) results.push(rel);
  }
  return results;
}

/** 前端页面远程热发布服务：超级管理员专属 + CAS 增量分片上传 + 超管在线预览 + 原子切流/回滚 + 引用计数 GC。 */
export class WebReleaseService {
  private readonly store: DeviceAuthStore;
  private readonly site: Pick<SiteSettingsService, 'getAdminPath'> | null;
  private readonly webDistDir: string | null;
  private readonly serverAppVersion: string;
  private readonly serverRevision: string;
  private readonly now: () => Date;
  private readonly gcGraceMs: number;
  private htmlCache: { mtimeMs: number; size: number; resolved: ResolvedWebHtml | null } | null = null;

  constructor(
    private readonly pool: ConnectionPool,
    private readonly liveDir: string | null,
    options: WebReleaseServiceOptions = {},
  ) {
    this.store = options.store ?? new MemoryDeviceAuthStore();
    this.site = options.site ?? null;
    this.webDistDir = options.webDistDir ?? null;
    this.serverAppVersion = options.serverAppVersion ?? '0.1.0';
    this.serverRevision = options.serverRevision ?? 'local';
    this.now = options.now ?? (() => new Date());
    this.gcGraceMs = options.gcGraceMs ?? DEFAULT_GC_GRACE_MS;
  }

  private assertEnabled(): string {
    if (!this.liveDir) throw fail('INTEGRATION_NOT_CONFIGURED');
    return this.liveDir;
  }

  private assertAdmin(actor: Actor): void {
    if (!isSuperAdmin(actor)) throw fail('FORBIDDEN');
  }

  private readPointer(): CurrentPointer | null {
    if (!this.liveDir) return null;
    const pointerPath = join(this.liveDir, 'current.json');
    if (!existsSync(pointerPath)) return null;
    try {
      return JSON.parse(readFileSync(pointerPath, 'utf8')) as CurrentPointer;
    } catch {
      return null;
    }
  }

  private assertSingleOrgPointer(actor: Actor): void {
    const pointer = this.readPointer();
    if (pointer?.orgId && pointer.orgId !== actor.orgId) throw fail('FORBIDDEN');
  }

  /** 读取当前激活的前端覆盖版（基于 current.json mtime+size 轻缓存）；未启用或内置基线时返回 null。 */
  resolveCurrentHtml(): ResolvedWebHtml | null {
    if (!this.liveDir) return null;
    const pointerPath = join(this.liveDir, 'current.json');
    if (!existsSync(pointerPath)) {
      this.htmlCache = null;
      return null;
    }
    try {
      const stat = statSync(pointerPath);
      if (this.htmlCache && this.htmlCache.mtimeMs === stat.mtimeMs && this.htmlCache.size === stat.size) {
        return this.htmlCache.resolved;
      }
      const pointer = JSON.parse(readFileSync(pointerPath, 'utf8')) as CurrentPointer;
      if (!pointer.releaseId || !isUuid(pointer.releaseId)) {
        this.htmlCache = { mtimeMs: stat.mtimeMs, size: stat.size, resolved: null };
        return null;
      }
      const indexFile = join(this.liveDir, 'releases', pointer.releaseId, 'index.html');
      if (!existsSync(indexFile)) {
        this.htmlCache = { mtimeMs: stat.mtimeMs, size: stat.size, resolved: null };
        return null;
      }
      const resolved: ResolvedWebHtml = {
        html: readFileSync(indexFile, 'utf8'),
        releaseId: pointer.releaseId,
        releaseNo: pointer.releaseNo ?? `WEB-LEGACY-${pointer.releaseId.replace(/-/g, '').slice(0, 8)}`,
        sha256: pointer.sha256 ?? '',
      };
      this.htmlCache = { mtimeMs: stat.mtimeMs, size: stat.size, resolved };
      return resolved;
    } catch {
      return null;
    }
  }

  /** 兼容旧调用方：仅返回当前覆盖版 index.html 字符串。 */
  resolveCurrentIndexHtml(): string | null {
    return this.resolveCurrentHtml()?.html ?? null;
  }

  /** 解析指定发布目录内的静态文件（如根目录 favicon.ico / manifest.json），防止路径穿越。 */
  resolveLiveRootFile(relPath: string): Buffer | null {
    if (!this.liveDir) return null;
    const current = this.resolveCurrentHtml();
    if (!current) return null;
    let safe: string;
    try { safe = validateWebRelativePath(relPath); } catch { return null; }
    if (safe.includes('/') || safe === 'index.html') return null;
    const filePath = join(this.liveDir, 'releases', current.releaseId, safe);
    return existsSync(filePath) && lstatSync(filePath).isFile() ? readFileSync(filePath) : null;
  }

  private async readSchemaVersion(client: PoolClient): Promise<string> {
    const row = (await client.query<{ id: string }>('SELECT id FROM boss_meta.applied_migrations() ORDER BY id DESC LIMIT 1')).rows[0];
    return row?.id ?? LATEST_SCHEMA_VERSION;
  }

  private async findReleaseByRef(client: PoolClient, ref: string): Promise<WebReleaseRow | null> {
    if (isUuid(ref)) {
      return (await client.query<WebReleaseRow>(`SELECT ${SELECT_RELEASE_COLUMNS} ${SELECT_RELEASE_FROM} WHERE r.id = $1`, [ref])).rows[0] ?? null;
    }
    if (WEB_RELEASE_NO_RE.test(ref)) {
      return (await client.query<WebReleaseRow>(`SELECT ${SELECT_RELEASE_COLUMNS} ${SELECT_RELEASE_FROM} WHERE r.release_no = $1`, [ref])).rows[0] ?? null;
    }
    return null;
  }

  async status(actor: Actor): Promise<WebReleaseStatusView> {
    this.assertAdmin(actor);
    const adminPath = this.site ? await this.site.getAdminPath() : '/';
    const resolved = this.resolveCurrentHtml();
    return withOrgTransaction(this.pool, actor, async ({ client }) => {
      const schemaVersion = await this.readSchemaVersion(client);
      const activeRow = resolved
        ? (await client.query<WebReleaseRow>(`SELECT ${SELECT_RELEASE_COLUMNS} ${SELECT_RELEASE_FROM} WHERE r.id = $1`, [resolved.releaseId])).rows[0] ?? null
        : null;
      return {
        enabled: Boolean(this.liveDir),
        effectiveSource: resolved ? 'live' : 'builtin',
        activeReleaseId: resolved?.releaseId ?? null,
        activeReleaseNo: activeRow?.release_no ?? resolved?.releaseNo ?? null,
        activeSha256: activeRow?.sha256 ?? resolved?.sha256 ?? null,
        activeGitCommit: activeRow?.git_commit ?? null,
        activeNote: activeRow?.note ?? null,
        adminPath,
        serverAppVersion: this.serverAppVersion,
        serverRevision: this.serverRevision,
        schemaVersion,
      };
    }, { isolationLevel: 'read committed', readOnly: true });
  }

  async list(actor: Actor, limit = 30): Promise<WebReleasesListView> {
    this.assertAdmin(actor);
    const safeLimit = Math.min(Math.max(1, Math.trunc(limit)), 100);
    const resolved = this.resolveCurrentHtml();
    const rows = await withOrgTransaction(this.pool, actor, async ({ client }) => (await client.query<WebReleaseRow>(
      `SELECT ${SELECT_RELEASE_COLUMNS} ${SELECT_RELEASE_FROM}
        ORDER BY r.created_at DESC, r.id DESC LIMIT $1`,
      [safeLimit],
    )).rows, { isolationLevel: 'read committed', readOnly: true });
    const items = rows.map(toView);
    return {
      enabled: Boolean(this.liveDir),
      effectiveSource: resolved ? 'live' : 'builtin',
      activeReleaseId: resolved?.releaseId ?? null,
      activeReleaseNo: resolved?.releaseNo ?? null,
      items,
    };
  }

  async inspect(actor: Actor, ref: string): Promise<WebReleaseDetailView> {
    this.assertAdmin(actor);
    const row = await withOrgTransaction(this.pool, actor, ({ client }) => this.findReleaseByRef(client, ref), { isolationLevel: 'read committed', readOnly: true });
    if (!row) throw fail('NOT_FOUND');
    return toDetailView(row);
  }

  async diff(actor: Actor, fromRef: string, toRef: string): Promise<WebReleaseDiffView> {
    this.assertAdmin(actor);
    const loadManifest = async (client: PoolClient, ref: string): Promise<{ label: string; files: Map<string, WebManifestFile> }> => {
      if (ref === 'builtin') {
        if (!this.webDistDir || !existsSync(this.webDistDir)) throw fail('NOT_FOUND');
        const scanned = scanWebDirectoryManifest(this.webDistDir);
        return { label: 'builtin', files: new Map(scanned.manifest.files.map(file => [file.path, file])) };
      }
      const row = await this.findReleaseByRef(client, ref);
      if (!row) throw fail('NOT_FOUND');
      const files = Array.isArray(row.manifest?.files) ? row.manifest.files : [];
      return { label: row.release_no, files: new Map(files.map(file => [file.path, file])) };
    };

    return withOrgTransaction(this.pool, actor, async ({ client }) => {
      const fromData = await loadManifest(client, fromRef);
      const toData = await loadManifest(client, toRef);
      const allPaths = [...new Set([...fromData.files.keys(), ...toData.files.keys()])].sort();
      const entries: WebReleaseDiffEntry[] = [];
      let addedCount = 0;
      let modifiedCount = 0;
      let removedCount = 0;
      let unchangedCount = 0;
      let deltaBytes = 0;
      for (const path of allPaths) {
        const before = fromData.files.get(path);
        const after = toData.files.get(path);
        if (!before && after) {
          addedCount += 1;
          deltaBytes += after.size;
          entries.push({ path, change: 'added', fromSize: null, toSize: after.size, fromSha256: null, toSha256: after.sha256 });
        } else if (before && !after) {
          removedCount += 1;
          deltaBytes -= before.size;
          entries.push({ path, change: 'removed', fromSize: before.size, toSize: null, fromSha256: before.sha256, toSha256: null });
        } else if (before && after) {
          if (before.sha256 === after.sha256) {
            unchangedCount += 1;
          } else {
            modifiedCount += 1;
            deltaBytes += after.size - before.size;
            entries.push({ path, change: 'modified', fromSize: before.size, toSize: after.size, fromSha256: before.sha256, toSha256: after.sha256 });
          }
        }
      }
      return {
        from: fromData.label,
        to: toData.label,
        addedCount,
        modifiedCount,
        removedCount,
        unchangedCount,
        deltaBytes,
        entries,
      };
    }, { isolationLevel: 'read committed', readOnly: true });
  }

  /** Step 1 (CAS): 清单握手与增量去重预检。 */
  async prepare(actor: Actor, rawInput: unknown): Promise<PrepareWebReleaseResult> {
    this.assertAdmin(actor);
    const liveDir = this.assertEnabled();
    this.assertSingleOrgPointer(actor);
    const parsed = prepareWebReleaseSchema.safeParse(rawInput);
    if (!parsed.success) throw fail('VALIDATION', parsed.error.issues.map(i => ({ path: i.path.join('.'), message: i.message })));

    const seenPaths = new Set<string>();
    const normalizedFiles: WebManifestFile[] = [];
    let totalBytes = 0;
    for (const file of parsed.data.manifest.files) {
      let safePath: string;
      try { safePath = validateWebRelativePath(file.path); } catch (error) {
        throw fail('ARCHIVE_INVALID', { reason: error instanceof Error ? error.message : 'ARCHIVE_PATH_INVALID', path: file.path });
      }
      if (seenPaths.has(safePath)) throw fail('ARCHIVE_INVALID', { reason: 'ARCHIVE_DUPLICATE_ENTRY', path: safePath });
      if (file.size > MAX_SINGLE_FILE_BYTES) throw fail('ARCHIVE_INVALID', { reason: 'ARCHIVE_FILE_TOO_LARGE', path: safePath });
      seenPaths.add(safePath);
      totalBytes += file.size;
      if (normalizedFiles.length + 1 > MAX_ARCHIVE_FILES || totalBytes > MAX_UNCOMPRESSED_BYTES) {
        throw fail('ARCHIVE_INVALID', { reason: 'ARCHIVE_LIMIT_EXCEEDED' });
      }
      normalizedFiles.push({ path: safePath, sha256: file.sha256.toLowerCase(), size: file.size });
    }
    if (!seenPaths.has('index.html')) throw fail('ARCHIVE_INVALID', { reason: 'ARCHIVE_MISSING_INDEX' });
    if (![...seenPaths].some(path => path.startsWith('assets/'))) throw fail('ARCHIVE_INVALID', { reason: 'ARCHIVE_MISSING_ASSETS' });

    normalizedFiles.sort((a, b) => a.path.localeCompare(b.path));
    const assetsDir = join(liveDir, 'assets');
    const missingSizes: Record<string, number> = {};
    const missingShas: string[] = [];
    const seenShas = new Set<string>();
    let reusedCount = 0;
    let missingBytes = 0;

    for (const file of normalizedFiles) {
      // 若共享 assets 目录已存在同名文件，提前校验内容哈希冲突
      if (file.path.startsWith('assets/')) {
        const targetAsset = join(assetsDir, file.path.slice('assets/'.length));
        if (existsSync(targetAsset)) {
          const existingContent = readFileSync(targetAsset);
          if (sha256Hex(existingContent) !== file.sha256) throw fail('WEB_ASSET_CONFLICT', { path: file.path });
          // 若旧版热更已有该 asset 但尚未写入 blobs 池，顺手回填 CAS 池实现秒级复用
          const bp = blobPathOf(liveDir, file.sha256);
          if (!existsSync(bp)) writeAtomicFile(bp, existingContent);
        }
      }
      if (seenShas.has(file.sha256)) {
        if (!(file.sha256 in missingSizes)) reusedCount += 1;
        continue;
      }
      seenShas.add(file.sha256);
      const bp = blobPathOf(liveDir, file.sha256);
      if (existsSync(bp) && statSync(bp).size === file.size) {
        reusedCount += 1;
      } else {
        missingShas.push(file.sha256);
        missingSizes[file.sha256] = file.size;
        missingBytes += file.size;
      }
    }

    const uploadId = randomBytes(24).toString('base64url');
    const manifestSha256 = computeManifestSha256(normalizedFiles);
    const session: UploadSessionRecord = {
      uploadId,
      orgId: actor.orgId,
      memberId: actor.memberId,
      manifest: { files: normalizedFiles },
      manifestSha256,
      missingSizes,
      note: parsed.data.note.trim().slice(0, 200),
      gitCommit: parsed.data.gitCommit,
      gitBranch: parsed.data.gitBranch,
      affectedPages: [...new Set(parsed.data.affectedPages)],
      totalBytes,
      createdAt: this.now().getTime(),
    };
    await this.store.put(`boss:web:upload:${uploadId}`, JSON.stringify(session), UPLOAD_TTL_SECONDS);
    const schemaVersion = await withOrgTransaction(this.pool, actor, ({ client }) => this.readSchemaVersion(client), { isolationLevel: 'read committed', readOnly: true });

    return {
      uploadId,
      expiresIn: UPLOAD_TTL_SECONDS,
      missingShas,
      reusedCount,
      missingBytes,
      totalBytes,
      fileCount: normalizedFiles.length,
      maxChunkBytes: MAX_CHUNK_BYTES,
      schemaVersion,
    };
  }

  /** Step 2 (CAS): 绑定 uploadId 白名单的 ≤512KB 分片/单文件上传与 SHA-256 核验。 */
  async uploadBlob(
    actor: Actor,
    uploadId: string,
    sha256: string,
    data: Buffer,
    chunk?: { readonly index: number; readonly count: number },
  ): Promise<{ sha256: string; complete: boolean; size?: number }> {
    this.assertAdmin(actor);
    const liveDir = this.assertEnabled();
    if (!UPLOAD_ID_RE.test(uploadId)) throw fail('VALIDATION');
    const normalizedSha = sha256.trim().toLowerCase();
    if (!SHA256_RE.test(normalizedSha)) throw fail('VALIDATION');
    if (!Buffer.isBuffer(data) || data.length > MAX_CHUNK_BYTES) throw fail('VALIDATION');

    const raw = await this.store.get(`boss:web:upload:${uploadId}`);
    if (!raw) throw fail('WEB_UPLOAD_EXPIRED');
    const session = JSON.parse(raw) as UploadSessionRecord;
    if (session.orgId !== actor.orgId || session.memberId !== actor.memberId) throw fail('FORBIDDEN');
    if (!(normalizedSha in session.missingSizes)) throw fail('VALIDATION', { reason: 'BLOB_NOT_EXPECTED' });
    const expectedSize = session.missingSizes[normalizedSha]!;

    const chunkIndex = chunk?.index ?? 0;
    const chunkCount = chunk?.count ?? 1;
    if (!Number.isInteger(chunkIndex) || !Number.isInteger(chunkCount) || chunkCount < 1 || chunkCount > MAX_CHUNKS_PER_FILE || chunkIndex < 0 || chunkIndex >= chunkCount) {
      throw fail('VALIDATION', { reason: 'INVALID_CHUNK_PARAMS' });
    }

    const targetBlob = blobPathOf(liveDir, normalizedSha);
    if (chunkCount === 1) {
      if (data.length !== expectedSize || sha256Hex(data) !== normalizedSha) {
        throw fail('WEB_BLOB_MISMATCH', { sha256: normalizedSha });
      }
      if (!existsSync(targetBlob)) writeAtomicFile(targetBlob, data);
      return { sha256: normalizedSha, complete: true, size: expectedSize };
    }

    const partsDir = join(liveDir, 'uploads', uploadId, normalizedSha);
    mkdirSync(partsDir, { recursive: true, mode: 0o755 });
    writeAtomicFile(join(partsDir, `part-${chunkIndex}`), data);

    const parts: Buffer[] = [];
    let accumulated = 0;
    for (let i = 0; i < chunkCount; i += 1) {
      const partFile = join(partsDir, `part-${i}`);
      if (!existsSync(partFile)) return { sha256: normalizedSha, complete: false };
      const buf = readFileSync(partFile);
      accumulated += buf.length;
      if (accumulated > MAX_SINGLE_FILE_BYTES) {
        rmSync(partsDir, { recursive: true, force: true });
        throw fail('WEB_BLOB_MISMATCH', { sha256: normalizedSha });
      }
      parts.push(buf);
    }

    const assembled = Buffer.concat(parts);
    rmSync(partsDir, { recursive: true, force: true });
    if (assembled.length !== expectedSize || sha256Hex(assembled) !== normalizedSha) {
      throw fail('WEB_BLOB_MISMATCH', { sha256: normalizedSha });
    }
    if (!existsSync(targetBlob)) writeAtomicFile(targetBlob, assembled);
    return { sha256: normalizedSha, complete: true, size: expectedSize };
  }

  /** Step 3 (CAS): 持锁核验完整闭包并提交不可变版本（默认 staged 预览态，promote=true 时原子切流）。 */
  async commit(actor: Actor, rawInput: unknown): Promise<WebReleaseView> {
    this.assertAdmin(actor);
    const liveDir = this.assertEnabled();
    this.assertSingleOrgPointer(actor);
    const parsed = commitWebReleaseSchema.safeParse(rawInput);
    if (!parsed.success) throw fail('VALIDATION', parsed.error.issues.map(i => ({ path: i.path.join('.'), message: i.message })));
    const input: CommitWebReleaseInput = parsed.data;

    const raw = await this.store.get(`boss:web:upload:${input.uploadId}`);
    // uploadId 由服务端 192-bit 随机生成且 1:1 绑定不可变清单，因此始终可计算稳定的请求载荷摘要（即使 uploadId 已被消费）。
    const idempotencyDigest = sha256Hex(JSON.stringify({ uploadId: input.uploadId, promote: input.promote }));

    return withOrgTransaction(this.pool, actor, async ({ client }) => {
      await client.query("SELECT pg_advisory_xact_lock(hashtext('boss:web_releases'))");

      if (input.idempotencyKey) {
        const existing = (await client.query<WebReleaseRow & { idempotency_digest: string | null }>(
          `SELECT ${SELECT_RELEASE_COLUMNS}, r.idempotency_digest ${SELECT_RELEASE_FROM} WHERE r.idempotency_key = $1`,
          [input.idempotencyKey],
        )).rows[0];
        if (existing) {
          if (existing.idempotency_digest !== idempotencyDigest) {
            throw fail('IDEMPOTENCY_CONFLICT');
          }
          return toView(existing);
        }
      }

      if (!raw) throw fail('WEB_UPLOAD_EXPIRED');
      const session = JSON.parse(raw) as UploadSessionRecord;
      if (session.orgId !== actor.orgId || session.memberId !== actor.memberId) throw fail('FORBIDDEN');

      const files = new Map<string, Buffer>();
      for (const entry of session.manifest.files) {
        const bp = blobPathOf(liveDir, entry.sha256);
        if (!existsSync(bp)) throw fail('WEB_BLOB_MISMATCH', { missing: entry.sha256, path: entry.path });
        const buf = readFileSync(bp);
        if (buf.length !== entry.size || sha256Hex(buf) !== entry.sha256) {
          throw fail('WEB_BLOB_MISMATCH', { sha256: entry.sha256, path: entry.path });
        }
        files.set(entry.path, buf);
      }

      const indexHtml = files.get('index.html');
      if (!indexHtml || indexHtml.length === 0) throw fail('ARCHIVE_INVALID', { reason: 'ARCHIVE_MISSING_INDEX' });
      try {
        validateIndexHtmlSecurity(indexHtml.toString('utf8'), new Set(files.keys()));
      } catch (error) {
        throw fail('ARCHIVE_INVALID', { reason: error instanceof Error ? error.message : 'ARCHIVE_INVALID' });
      }

      const releaseId = randomUUID();
      const now = this.now();
      const releaseNo = generateReleaseNo(now);
      const result = await this.materializeRelease(client, actor, liveDir, {
        releaseId,
        releaseNo,
        sha256: session.manifestSha256,
        files,
        manifest: session.manifest,
        totalBytes: session.totalBytes,
        note: session.note,
        gitCommit: session.gitCommit,
        gitBranch: session.gitBranch,
        affectedPages: session.affectedPages,
        promote: input.promote,
        idempotencyKey: input.idempotencyKey ?? null,
        idempotencyDigest: idempotencyDigest,
      });

      await this.store.take(`boss:web:upload:${input.uploadId}`);
      const uploadTmpDir = join(liveDir, 'uploads', input.uploadId);
      if (existsSync(uploadTmpDir)) rmSync(uploadTmpDir, { recursive: true, force: true });
      return result;
    });
  }

  /** 兼容保留：旧版单包 .tar.gz 直发接口（直接切流上线）。 */
  async publish(actor: Actor, archive: Buffer, expectedSha256: string, rawNote = ''): Promise<WebReleaseView> {
    this.assertAdmin(actor);
    const liveDir = this.assertEnabled();
    this.assertSingleOrgPointer(actor);
    const note = rawNote.trim().slice(0, 200);
    let validated;
    try {
      validated = extractValidatedWebArchive(archive, expectedSha256);
    } catch (error) {
      throw fail('ARCHIVE_INVALID', { reason: error instanceof Error ? error.message : 'ARCHIVE_INVALID' });
    }

    const manifestFiles: WebManifestFile[] = [...validated.files.entries()]
      .map(([path, content]) => ({ path, sha256: sha256Hex(content), size: content.length }))
      .sort((a, b) => a.path.localeCompare(b.path));
    const releaseId = randomUUID();
    const releaseNo = generateReleaseNo(this.now());

    return withOrgTransaction(this.pool, actor, async ({ client }) => {
      await client.query("SELECT pg_advisory_xact_lock(hashtext('boss:web_releases'))");
      // 顺手将文件写入 CAS blobs 池，后续增量发布可直接复用
      for (const entry of manifestFiles) {
        const bp = blobPathOf(liveDir, entry.sha256);
        if (!existsSync(bp)) writeAtomicFile(bp, validated.files.get(entry.path)!);
      }
      return this.materializeRelease(client, actor, liveDir, {
        releaseId,
        releaseNo,
        sha256: validated.sha256,
        files: validated.files,
        manifest: { files: manifestFiles },
        totalBytes: validated.totalBytes,
        note,
        gitCommit: '',
        gitBranch: '',
        affectedPages: [],
        promote: true,
        idempotencyKey: null,
        idempotencyDigest: null,
      });
    });
  }

  private async materializeRelease(
    client: PoolClient,
    actor: Actor,
    liveDir: string,
    params: {
      releaseId: string;
      releaseNo: string;
      sha256: string;
      files: ReadonlyMap<string, Buffer>;
      manifest: WebReleaseManifest;
      totalBytes: number;
      note: string;
      gitCommit: string;
      gitBranch: string;
      affectedPages: readonly string[];
      promote: boolean;
      idempotencyKey: string | null;
      idempotencyDigest: string | null;
    },
  ): Promise<WebReleaseView> {
    const releasesDir = join(liveDir, 'releases');
    const assetsDir = join(liveDir, 'assets');
    const stagingDir = join(releasesDir, `.staging-${randomBytes(6).toString('hex')}`);
    const releaseDir = join(releasesDir, params.releaseId);
    const writtenAssets: string[] = [];

    mkdirSync(stagingDir, { recursive: true, mode: 0o755 });
    mkdirSync(assetsDir, { recursive: true, mode: 0o755 });
    try {
      for (const [relPath, content] of params.files) {
        if (relPath.startsWith('assets/')) {
          const targetAsset = join(assetsDir, relPath.slice('assets/'.length));
          if (existsSync(targetAsset) && !readFileSync(targetAsset).equals(content)) {
            throw fail('WEB_ASSET_CONFLICT', { path: relPath });
          }
        }
        const dest = join(stagingDir, relPath);
        mkdirSync(dirname(dest), { recursive: true, mode: 0o755 });
        writeFileSync(dest, content, { mode: 0o644 });
      }
      // 即使处于 staged 预览态也写入内容哈希命名的共享 assets，保证超管预览时 chunk 立即 200 且零影响现网。
      for (const [relPath, content] of params.files) {
        if (!relPath.startsWith('assets/')) continue;
        const targetAsset = join(assetsDir, relPath.slice('assets/'.length));
        if (!existsSync(targetAsset)) {
          writeAtomicFile(targetAsset, content);
          writtenAssets.push(targetAsset);
        }
      }
      renameSync(stagingDir, releaseDir);

      const status: WebReleaseStatus = params.promote ? 'active' : 'staged';
      if (params.promote) {
        await client.query("UPDATE boss.web_releases SET active = false, status = 'archived' WHERE active = true");
      }
      const inserted = (await client.query<{ created_at: Date; promoted_at: Date | null }>(
        `INSERT INTO boss.web_releases
          (id, org_id, release_no, status, sha256, file_count, total_bytes, note, git_commit, git_branch, affected_pages, manifest, active, published_by, promoted_by, promoted_at, idempotency_key, idempotency_digest)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::text[], $12::jsonb, $13, $14, $15, CASE WHEN $13 THEN now() ELSE NULL END, $16, $17)
         RETURNING created_at, promoted_at`,
        [
          params.releaseId, actor.orgId, params.releaseNo, status, params.sha256,
          params.files.size, params.totalBytes, params.note, params.gitCommit, params.gitBranch,
          [...params.affectedPages], JSON.stringify(params.manifest), params.promote,
          actor.memberId, params.promote ? actor.memberId : null,
          params.idempotencyKey, params.idempotencyDigest,
        ],
      )).rows[0]!;
      const publisher = (await client.query<{ name: string }>('SELECT name FROM boss.members WHERE id = $1', [actor.memberId])).rows[0];
      await client.query(
        'INSERT INTO boss.audit_events (org_id, actor_member_id, action, target_kind, target_id, detail) VALUES ($1, $2, $3, $4, $5, $6)',
        [
          actor.orgId, actor.memberId, params.promote ? 'web_release.published' : 'web_release.staged', 'web_release', params.releaseId,
          JSON.stringify({ releaseNo: params.releaseNo, sha256: params.sha256, fileCount: params.files.size, totalBytes: params.totalBytes, note: params.note, gitCommit: params.gitCommit, affectedPages: params.affectedPages }),
        ],
      );

      if (params.promote) {
        writeAtomicJson(join(liveDir, 'current.json'), {
          orgId: actor.orgId,
          releaseId: params.releaseId,
          releaseNo: params.releaseNo,
          sha256: params.sha256,
          updatedAt: inserted.created_at.toISOString(),
        } satisfies CurrentPointer);
        this.htmlCache = null;
      }

      const actorRef = { id: actor.memberId, name: publisher?.name ?? '' };
      return {
        id: params.releaseId,
        releaseNo: params.releaseNo,
        status,
        sha256: params.sha256,
        fileCount: params.files.size,
        totalBytes: params.totalBytes,
        note: params.note,
        gitCommit: params.gitCommit,
        gitBranch: params.gitBranch,
        affectedPages: params.affectedPages,
        active: params.promote,
        publishedBy: actorRef,
        promotedBy: params.promote ? actorRef : null,
        promotedAt: inserted.promoted_at?.toISOString() ?? null,
        createdAt: inserted.created_at.toISOString(),
      };
    } catch (error) {
      if (existsSync(stagingDir)) rmSync(stagingDir, { recursive: true, force: true });
      if (existsSync(releaseDir)) rmSync(releaseDir, { recursive: true, force: true });
      for (const asset of writtenAssets) {
        if (existsSync(asset)) rmSync(asset, { force: true });
      }
      throw error;
    }
  }

  /** 签发绑定当前超级管理员的 15 分钟 Redis 预览令牌。 */
  async createPreviewToken(actor: Actor, ref: string): Promise<PreviewTokenResult> {
    this.assertAdmin(actor);
    const liveDir = this.assertEnabled();
    const adminPath = this.site ? await this.site.getAdminPath() : '/';
    const row = await withOrgTransaction(this.pool, actor, async ({ client }) => {
      const found = await this.findReleaseByRef(client, ref);
      if (!found || found.pruned_at) return null;
      await client.query(
        "INSERT INTO boss.audit_events (org_id, actor_member_id, action, target_kind, target_id, detail) VALUES ($1, $2, 'web_release.previewed', 'web_release', $3, $4)",
        [actor.orgId, actor.memberId, found.id, JSON.stringify({ releaseNo: found.release_no })],
      );
      return found;
    });
    if (!row) throw fail('NOT_FOUND');
    const indexFile = join(liveDir, 'releases', row.id, 'index.html');
    if (!existsSync(indexFile)) throw fail('WEB_RELEASE_INVALID_STATE');

    const token = randomBytes(32).toString('base64url');
    const key = `boss:web:preview:${digestToken(token).toString('hex')}`;
    await this.store.put(key, JSON.stringify({
      orgId: actor.orgId,
      memberId: actor.memberId,
      releaseId: row.id,
      releaseNo: row.release_no,
    } satisfies PreviewRecord), PREVIEW_TTL_SECONDS);

    return {
      releaseId: row.id,
      releaseNo: row.release_no,
      token,
      previewPath: buildAdminUrl('', adminPath, `/?__boss_web_preview=${token}`),
      expiresIn: PREVIEW_TTL_SECONDS,
    };
  }

  /** 仅当当前已登录会话为签发该预览令牌的同一超级管理员时，返回候选版本 HTML。 */
  async resolvePreview(token: string, actor: Actor): Promise<ResolvedWebHtml | null> {
    if (!this.liveDir || !token || !isSuperAdmin(actor)) return null;
    const key = `boss:web:preview:${digestToken(token).toString('hex')}`;
    const raw = await this.store.get(key);
    if (!raw) return null;
    try {
      const record = JSON.parse(raw) as PreviewRecord;
      if (record.orgId !== actor.orgId || record.memberId !== actor.memberId || !isUuid(record.releaseId)) return null;
      const indexFile = join(this.liveDir, 'releases', record.releaseId, 'index.html');
      if (!existsSync(indexFile)) return null;
      return {
        html: readFileSync(indexFile, 'utf8'),
        releaseId: record.releaseId,
        releaseNo: record.releaseNo,
        sha256: '',
      };
    } catch {
      return null;
    }
  }

  /** 将已暂存（或历史未清理）版本原子切流为线上正式版。 */
  async promote(actor: Actor, ref: string, rawInput: unknown = {}): Promise<WebReleaseView> {
    this.assertAdmin(actor);
    const liveDir = this.assertEnabled();
    this.assertSingleOrgPointer(actor);
    const parsed = promoteWebReleaseSchema.safeParse(rawInput ?? {});
    if (!parsed.success) throw fail('VALIDATION');

    return withOrgTransaction(this.pool, actor, async ({ client }) => {
      await client.query("SELECT pg_advisory_xact_lock(hashtext('boss:web_releases'))");
      const target = await this.findReleaseByRef(client, ref);
      if (!target || target.pruned_at) throw fail('NOT_FOUND');
      const indexFile = join(liveDir, 'releases', target.id, 'index.html');
      if (!existsSync(indexFile)) throw fail('WEB_RELEASE_INVALID_STATE');
      if (target.active && this.readPointer()?.releaseId === target.id) return toView(target);

      await client.query("UPDATE boss.web_releases SET active = false, status = 'archived' WHERE active = true");
      await client.query(
        "UPDATE boss.web_releases SET active = true, status = 'active', promoted_by = $2, promoted_at = now() WHERE id = $1",
        [target.id, actor.memberId],
      );
      await client.query(
        "INSERT INTO boss.audit_events (org_id, actor_member_id, action, target_kind, target_id, detail) VALUES ($1, $2, 'web_release.promoted', 'web_release', $3, $4)",
        [actor.orgId, actor.memberId, target.id, JSON.stringify({ releaseNo: target.release_no, idempotencyKey: parsed.data.idempotencyKey ?? null })],
      );
      const updated = (await this.findReleaseByRef(client, target.id))!;
      writeAtomicJson(join(liveDir, 'current.json'), {
        orgId: actor.orgId,
        releaseId: updated.id,
        releaseNo: updated.release_no,
        sha256: updated.sha256,
        updatedAt: (updated.promoted_at ?? this.now()).toISOString(),
      } satisfies CurrentPointer);
      this.htmlCache = null;
      return toView(updated);
    });
  }

  /** 秒级回滚至上一已发布版本、指定 releaseNo/UUID，或镜像内置基线 builtin。 */
  async rollback(actor: Actor, requestedRef?: string): Promise<{ activeReleaseId: string | null; activeReleaseNo: string | null }> {
    this.assertAdmin(actor);
    const liveDir = this.assertEnabled();
    this.assertSingleOrgPointer(actor);
    if (requestedRef !== undefined) {
      const checked = rollbackWebReleaseSchema.safeParse({ releaseId: requestedRef });
      if (!checked.success) throw fail('NOT_FOUND');
    }

    return withOrgTransaction(this.pool, actor, async ({ client }) => {
      await client.query("SELECT pg_advisory_xact_lock(hashtext('boss:web_releases'))");
      if (requestedRef === 'builtin') {
        await client.query("UPDATE boss.web_releases SET active = false, status = 'archived' WHERE active = true");
        await client.query(
          "INSERT INTO boss.audit_events (org_id, actor_member_id, action, target_kind, detail) VALUES ($1, $2, 'web_release.rolled_back', 'web_release', $3)",
          [actor.orgId, actor.memberId, JSON.stringify({ target: 'builtin' })],
        );
        writeAtomicJson(join(liveDir, 'current.json'), { orgId: actor.orgId, releaseId: null, releaseNo: null, updatedAt: this.now().toISOString() } satisfies CurrentPointer);
        this.htmlCache = null;
        return { activeReleaseId: null, activeReleaseNo: null };
      }

      let row: { id: string; release_no: string; sha256: string; pruned_at: Date | null } | undefined;
      if (requestedRef) {
        const found = await this.findReleaseByRef(client, requestedRef);
        if (found) row = { id: found.id, release_no: found.release_no, sha256: found.sha256, pruned_at: found.pruned_at };
      } else {
        const current = (await client.query<{ id: string; created_at: Date }>('SELECT id, created_at FROM boss.web_releases WHERE active = true LIMIT 1')).rows[0];
        if (!current) throw fail('NOT_FOUND');
        row = (await client.query<{ id: string; release_no: string; sha256: string; pruned_at: Date | null }>(
          `SELECT id, release_no, sha256, pruned_at FROM boss.web_releases
            WHERE pruned_at IS NULL
              AND status IN ('archived', 'active')
              AND (created_at, id) < ($1::timestamptz, $2::uuid)
            ORDER BY created_at DESC, id DESC LIMIT 1`,
          [current.created_at, current.id],
        )).rows[0];
      }
      if (!row || row.pruned_at) throw fail('NOT_FOUND');
      const indexFile = join(liveDir, 'releases', row.id, 'index.html');
      if (!existsSync(indexFile)) throw fail('NOT_FOUND');
      await client.query("UPDATE boss.web_releases SET active = false, status = 'archived' WHERE active = true");
      await client.query("UPDATE boss.web_releases SET active = true, status = 'active' WHERE id = $1", [row.id]);
      await client.query(
        "INSERT INTO boss.audit_events (org_id, actor_member_id, action, target_kind, target_id, detail) VALUES ($1, $2, 'web_release.rolled_back', 'web_release', $3, $4)",
        [actor.orgId, actor.memberId, row.id, JSON.stringify({ target: row.id, releaseNo: row.release_no })],
      );
      writeAtomicJson(join(liveDir, 'current.json'), {
        orgId: actor.orgId,
        releaseId: row.id,
        releaseNo: row.release_no,
        sha256: row.sha256,
        updatedAt: this.now().toISOString(),
      } satisfies CurrentPointer);
      this.htmlCache = null;
      return { activeReleaseId: row.id, activeReleaseNo: row.release_no };
    });
  }

  /** 基于引用计数的安全垃圾回收：保留活跃版、24h 内暂存版、最近 keep 版，以及 1h 宽限期内的新增 blob/asset。 */
  async prune(actor: Actor, rawInput: unknown = {}): Promise<PruneWebReleasesResult> {
    this.assertAdmin(actor);
    const liveDir = this.assertEnabled();
    this.assertSingleOrgPointer(actor);
    const parsed = pruneWebReleasesSchema.safeParse(rawInput ?? {});
    if (!parsed.success) throw fail('VALIDATION', parsed.error.issues.map(i => ({ path: i.path.join('.'), message: i.message })));
    const { keep, dryRun } = parsed.data;
    const nowMs = this.now().getTime();

    return withOrgTransaction(this.pool, actor, async ({ client }) => {
      await client.query("SELECT pg_advisory_xact_lock(hashtext('boss:web_releases'))");
      const rows = (await client.query<WebReleaseRow>(
        `SELECT ${SELECT_RELEASE_COLUMNS} ${SELECT_RELEASE_FROM} WHERE r.pruned_at IS NULL ORDER BY r.created_at DESC, r.id DESC`,
      )).rows;

      const retainedIds = new Set<string>();
      for (const row of rows.slice(0, keep)) retainedIds.add(row.id);
      for (const row of rows) {
        if (row.active) retainedIds.add(row.id);
        if (row.status === 'staged' && nowMs - row.created_at.getTime() < STAGED_RETENTION_MS) retainedIds.add(row.id);
      }

      const toPrune = rows.filter(row => !retainedIds.has(row.id));
      const retained = rows.filter(row => retainedIds.has(row.id));

      const referencedBlobs = new Set<string>();
      const referencedAssets = new Set<string>();
      for (const row of retained) {
        const files = Array.isArray(row.manifest?.files) ? row.manifest.files : [];
        if (files.length > 0) {
          for (const file of files) {
            referencedBlobs.add(file.sha256);
            if (file.path.startsWith('assets/')) referencedAssets.add(file.path.slice('assets/'.length));
          }
        } else {
          // 兼容 0026 之前的旧版热更记录：扫描其磁盘 assets 目录防止误删
          const legacyAssets = join(liveDir, 'releases', row.id, 'assets');
          for (const rel of listFilesRecursively(legacyAssets)) referencedAssets.add(rel);
        }
      }
      // 保护镜像内置资产不被误删
      if (this.webDistDir && existsSync(join(this.webDistDir, 'assets'))) {
        for (const rel of listFilesRecursively(join(this.webDistDir, 'assets'))) referencedAssets.add(rel);
      }

      let reclaimedBytes = 0;
      const removedReleaseNos = toPrune.map(row => row.release_no);
      for (const row of toPrune) {
        const dir = join(liveDir, 'releases', row.id);
        if (existsSync(dir)) {
          for (const rel of listFilesRecursively(dir)) reclaimedBytes += statSync(join(dir, rel)).size;
          if (!dryRun) rmSync(dir, { recursive: true, force: true });
        }
      }

      let removedBlobCount = 0;
      const blobsDir = join(liveDir, 'blobs');
      for (const rel of listFilesRecursively(blobsDir)) {
        const sha = rel.split('/').at(-1)!;
        const full = join(blobsDir, rel);
        const stat = statSync(full);
        if (referencedBlobs.has(sha) || nowMs - stat.mtimeMs < this.gcGraceMs) continue;
        removedBlobCount += 1;
        reclaimedBytes += stat.size;
        if (!dryRun) rmSync(full, { force: true });
      }

      let removedAssetCount = 0;
      const assetsDir = join(liveDir, 'assets');
      for (const rel of listFilesRecursively(assetsDir)) {
        const full = join(assetsDir, rel);
        const stat = statSync(full);
        if (referencedAssets.has(rel) || nowMs - stat.mtimeMs < this.gcGraceMs) continue;
        removedAssetCount += 1;
        reclaimedBytes += stat.size;
        if (!dryRun) rmSync(full, { force: true });
      }

      // 清理超过宽限期的孤立分片上传临时目录
      const uploadsDir = join(liveDir, 'uploads');
      if (existsSync(uploadsDir)) {
        for (const entry of readdirSync(uploadsDir)) {
          const full = join(uploadsDir, entry);
          const stat = lstatSync(full);
          if (nowMs - stat.mtimeMs < this.gcGraceMs) continue;
          if (stat.isDirectory()) {
            for (const rel of listFilesRecursively(full)) reclaimedBytes += statSync(join(full, rel)).size;
          } else {
            reclaimedBytes += stat.size;
          }
          if (!dryRun) rmSync(full, { recursive: true, force: true });
        }
      }

      if (!dryRun) {
        if (toPrune.length > 0) {
          await client.query('UPDATE boss.web_releases SET pruned_at = now() WHERE id = ANY($1::uuid[])', [toPrune.map(row => row.id)]);
        }
        await client.query(
          "INSERT INTO boss.audit_events (org_id, actor_member_id, action, target_kind, detail) VALUES ($1, $2, 'web_release.pruned', 'web_release', $3)",
          [actor.orgId, actor.memberId, JSON.stringify({ keep, removedReleaseNos, removedBlobCount, removedAssetCount, reclaimedBytes })],
        );
      }

      return { dryRun, keep, removedReleaseNos, removedBlobCount, removedAssetCount, reclaimedBytes };
    });
  }
}
