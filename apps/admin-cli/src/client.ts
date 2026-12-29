import type { AdminCliScope } from '../../../packages/contracts/src/admin-cli.js';
import { buildAdminUrl } from '../../../packages/contracts/src/site.js';
import type {
  PrepareWebReleaseResult, PreviewTokenResult, PruneWebReleasesResult,
  WebReleaseDetailView, WebReleaseDiffView, WebReleasesListView, WebReleaseStatusView, WebReleaseView,
} from '../../../packages/contracts/src/web-releases.js';
import { scanWebDirectoryManifest } from '../../../packages/iam/src/web-archive.js';
import { validateServerUrl } from './store.js';

export class AdminCliHttpError extends Error {
  constructor(readonly status: number, readonly code: string, readonly exitCode: number) {
    super(code);
  }
}

function exitCodeFor(status: number): number {
  if (status === 401 || status === 403) return 3;
  if (status === 404 || status === 409) return 4;
  if (status === 400 || status === 422) return 2;
  return 1;
}

export interface DeployWebCasOptions {
  readonly promote: boolean;
  readonly note?: string;
  readonly gitCommit?: string;
  readonly gitBranch?: string;
  readonly affectedPages?: readonly string[];
  readonly idempotencyKey?: string;
  readonly localSchemaVersion?: string;
  readonly allowSchemaSkew?: boolean;
  readonly adminPath?: string;
}

export interface DeployWebCasResult {
  readonly release: WebReleaseView;
  readonly preview?: PreviewTokenResult;
  readonly liveReleaseHeader?: string | null;
  readonly uploadStats: {
    readonly fileCount: number;
    readonly totalBytes: number;
    readonly uploadedBlobs: number;
    readonly reusedBlobs: number;
    readonly uploadedBytes: number;
  };
}

function schemaNumericPrefix(version: string): number {
  const m = /^(\d{4})/.exec(version);
  return m ? Number(m[1]) : 0;
}

/** 管理员 CLI HTTP 客户端：固定服务端地址、拒绝重定向、统一状态码与退出码映射。 */
export class AdminCliClient {
  readonly server: string;

  constructor(
    server: string,
    private readonly token: string | null = null,
    private readonly transport: typeof fetch = fetch,
  ) {
    this.server = validateServerUrl(server);
  }

  async request<T = unknown>(method: string, path: string, body?: unknown): Promise<T> {
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (this.token) headers.Authorization = `Bearer ${this.token}`;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    let response: Response;
    try {
      response = await this.transport(`${this.server}${path}`, {
        method,
        headers,
        body: body === undefined ? null : JSON.stringify(body),
        redirect: 'error',
        signal: AbortSignal.timeout(20_000),
      });
    } catch {
      throw new AdminCliHttpError(0, 'BOSS_ADMIN_CONNECTION_FAILED', 1);
    }
    if (response.status === 204) return undefined as T;
    let payload: unknown = null;
    try {
      payload = await response.json();
    } catch {
      // 非 JSON 响应按状态码报错
    }
    if (!response.ok) {
      const code = (payload && typeof payload === 'object' && 'error' in payload && typeof (payload as { error: unknown }).error === 'string')
        ? (payload as { error: string }).error
        : `HTTP_${response.status}`;
      throw new AdminCliHttpError(response.status, code, exitCodeFor(response.status));
    }
    return payload as T;
  }

  async uploadBinary<T = unknown>(
    path: string,
    data: Buffer,
    extraHeaders: Record<string, string> = {},
    options: { method?: 'POST' | 'PUT'; contentType?: string } = {},
  ): Promise<T> {
    const headers: Record<string, string> = {
      Accept: 'application/json',
      'Content-Type': options.contentType ?? 'application/gzip',
      ...extraHeaders,
    };
    if (this.token) headers.Authorization = `Bearer ${this.token}`;
    let response: Response;
    try {
      response = await this.transport(`${this.server}${path}`, {
        method: options.method ?? 'POST',
        headers,
        body: new Uint8Array(data),
        redirect: 'error',
        signal: AbortSignal.timeout(60_000),
      });
    } catch {
      throw new AdminCliHttpError(0, 'BOSS_ADMIN_CONNECTION_FAILED', 1);
    }
    let payload: unknown = null;
    try { payload = await response.json(); } catch { /* ignore */ }
    if (!response.ok) {
      const code = (payload && typeof payload === 'object' && 'error' in payload && typeof (payload as { error: unknown }).error === 'string')
        ? (payload as { error: string }).error
        : `HTTP_${response.status}`;
      throw new AdminCliHttpError(response.status, code, exitCodeFor(response.status));
    }
    return payload as T;
  }

  // ---- Auth & Device Flow ----
  startDeviceAuth(deviceName: string, scopes: readonly AdminCliScope[]) {
    return this.request<{ deviceCode: string; userCode: string; expiresIn: number }>('POST', '/api/admin-cli/device/start', { deviceName, scopes });
  }
  pollDeviceAuth(deviceCode: string) {
    return this.request<{ status: 'pending' } | { status: 'approved'; id: string; token: string; prefix: string; scopes: readonly AdminCliScope[]; expiresAt: string | null }>('POST', '/api/admin-cli/device/poll', { deviceCode });
  }
  me() { return this.request<Record<string, unknown>>('GET', '/api/me'); }
  changeOwnPassword(currentPassword: string, newPassword: string) {
    return this.request<void>('PUT', '/api/auth/password', { currentPassword, newPassword });
  }
  listCliTokens(cursor?: string) {
    return this.request<Record<string, unknown>>('GET', `/api/admin-cli/tokens${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`);
  }
  revokeCliToken(id: string) { return this.request<void>('DELETE', `/api/admin-cli/tokens/${encodeURIComponent(id)}`); }

  // ---- Users, Departments & Grants ----
  listUsers(params: { q?: string; limit?: number; cursor?: string } = {}) {
    const query = new URLSearchParams();
    if (params.q) query.set('q', params.q);
    if (params.limit) query.set('limit', String(params.limit));
    if (params.cursor) query.set('cursor', params.cursor);
    const suffix = query.toString() ? `?${query}` : '';
    return this.request<Record<string, unknown>>('GET', `/api/members${suffix}`);
  }
  createUser(body: Record<string, unknown>) { return this.request<Record<string, unknown>>('POST', '/api/members', body); }
  updateUser(id: string, body: Record<string, unknown>) { return this.request<Record<string, unknown>>('PATCH', `/api/members/${encodeURIComponent(id)}`, body); }
  resetUserPassword(id: string, password: string) { return this.request<void>('PUT', `/api/members/${encodeURIComponent(id)}/password`, { password }); }
  deleteUser(id: string) { return this.request<void>('DELETE', `/api/members/${encodeURIComponent(id)}`); }

  listGrants(memberId: string) { return this.request<unknown[]>('GET', `/api/members/${encodeURIComponent(memberId)}/grants`); }
  addGrant(memberId: string, body: { role: string; departmentId?: string }) { return this.request<Record<string, unknown>>('POST', `/api/members/${encodeURIComponent(memberId)}/grants`, body); }
  revokeGrant(grantId: string) { return this.request<void>('DELETE', `/api/grants/${encodeURIComponent(grantId)}`); }

  listDepartments() { return this.request<unknown[]>('GET', '/api/departments'); }
  createDepartment(name: string, parentId?: string) { return this.request<Record<string, unknown>>('POST', '/api/departments', parentId ? { name, parentId } : { name }); }
  deleteDepartment(id: string) { return this.request<void>('DELETE', `/api/departments/${encodeURIComponent(id)}`); }

  // ---- Data, Audit, Devices, Sources, Skills & Site ----
  overview() { return this.request<Record<string, unknown>>('GET', '/api/overview'); }
  dashboard(days: 7 | 14 | 30 = 7) { return this.request<Record<string, unknown>>('GET', `/api/dashboard?days=${days}`); }
  usageSummary(days: 7 | 30 = 7, tool?: string) {
    return this.request<Record<string, unknown>>('GET', `/api/usage?days=${days}${tool ? `&tool=${encodeURIComponent(tool)}` : ''}`);
  }
  usageSessions(days: 7 | 30 = 7, limit = 30, tool?: string) {
    const query = new URLSearchParams({ days: String(days), limit: String(limit) });
    if (tool) query.set('tool', tool);
    return this.request<Record<string, unknown>>('GET', `/api/usage/sessions?${query}`);
  }
  tasks(params: { days?: 7 | 30; grade?: string; member?: string } = {}) {
    const query = new URLSearchParams({ days: String(params.days ?? 7) });
    if (params.grade) query.set('grade', params.grade);
    if (params.member) query.set('member', params.member);
    return this.request<Record<string, unknown>>('GET', `/api/tasks?${query}`);
  }
  reviewTask(taskId: string, body: Record<string, unknown>) {
    return this.request<void>('PUT', `/api/tasks/${encodeURIComponent(taskId)}/review`, body);
  }
  taskReviews(taskId: string) {
    return this.request<Record<string, unknown>>('GET', `/api/tasks/${encodeURIComponent(taskId)}/reviews`);
  }
  digest(params: { date?: string; member?: string } = {}) {
    const query = new URLSearchParams();
    if (params.date) query.set('date', params.date);
    if (params.member) query.set('member', params.member);
    const suffix = query.toString() ? `?${query}` : '';
    return this.request<Record<string, unknown>>('GET', `/api/digests${suffix}`);
  }
  generateDigest(body: { date: string; memberId?: string }) {
    return this.request<Record<string, unknown>>('POST', '/api/digests/generate', body);
  }
  confirmDigest(body: { date: string; memberId?: string }) {
    return this.request<void>('POST', '/api/digests/confirm', body);
  }
  okr(period?: string) {
    return this.request<Record<string, unknown>>('GET', `/api/okr/state${period ? `?period=${encodeURIComponent(period)}` : ''}`);
  }
  createOkrObjective(body: Record<string, unknown>) { return this.request<Record<string, unknown>>('POST', '/api/okr/objectives', body); }
  updateOkrObjective(id: string, body: Record<string, unknown>) { return this.request<Record<string, unknown>>('PATCH', `/api/okr/objectives/${encodeURIComponent(id)}`, body); }
  createOkrKeyResult(objectiveId: string, body: Record<string, unknown>) { return this.request<Record<string, unknown>>('POST', `/api/okr/objectives/${encodeURIComponent(objectiveId)}/key-results`, body); }
  updateOkrKeyResult(id: string, body: Record<string, unknown>) { return this.request<Record<string, unknown>>('PATCH', `/api/okr/key-results/${encodeURIComponent(id)}`, body); }
  checkInOkrKeyResult(id: string, body: Record<string, unknown>) { return this.request<Record<string, unknown>>('POST', `/api/okr/key-results/${encodeURIComponent(id)}/check-ins`, body); }
  createOkrProject(body: Record<string, unknown>) { return this.request<Record<string, unknown>>('POST', '/api/okr/projects', body); }
  updateOkrProject(id: string, body: Record<string, unknown>) { return this.request<Record<string, unknown>>('PATCH', `/api/okr/projects/${encodeURIComponent(id)}`, body); }
  createOkrTask(body: Record<string, unknown>) { return this.request<Record<string, unknown>>('POST', '/api/okr/tasks', body); }
  updateOkrTask(id: string, body: Record<string, unknown>) { return this.request<Record<string, unknown>>('PATCH', `/api/okr/tasks/${encodeURIComponent(id)}`, body); }

  auditEvents(params: { action?: string; actor?: string; limit?: number; cursor?: string } = {}) {
    const query = new URLSearchParams();
    if (params.action) query.set('action', params.action);
    if (params.actor) query.set('actorMemberId', params.actor);
    if (params.limit) query.set('limit', String(params.limit));
    if (params.cursor) query.set('cursor', params.cursor);
    const suffix = query.toString() ? `?${query}` : '';
    return this.request<Record<string, unknown>>('GET', `/api/audit-events${suffix}`);
  }

  devices(memberId?: string) {
    return this.request<Record<string, unknown>>('GET', `/api/collector${memberId ? `?memberId=${encodeURIComponent(memberId)}` : ''}`);
  }
  createPairingCode() { return this.request<Record<string, unknown>>('POST', '/api/devices/pairing-codes'); }
  setCollectorPrivacy(uploadPrompts: boolean) { return this.request<void>('PATCH', '/api/collector/privacy', { uploadPrompts }); }
  updateDevicePolicy(id: string, body: Record<string, unknown>) { return this.request<Record<string, unknown>>('PATCH', `/api/devices/${encodeURIComponent(id)}/policy`, body); }
  removeDevice(id: string) { return this.request<void>('DELETE', `/api/devices/${encodeURIComponent(id)}`); }

  workbenches() { return this.request<Record<string, unknown>>('GET', '/api/workbenches'); }
  createWorkbench(body: Record<string, unknown>) { return this.request<Record<string, unknown>>('POST', '/api/workbenches', body); }
  updateWorkbench(key: string, body: Record<string, unknown>) { return this.request<Record<string, unknown>>('PATCH', `/api/workbenches/${encodeURIComponent(key)}`, body); }
  testWorkbench(key: string) { return this.request<Record<string, unknown>>('POST', `/api/workbenches/${encodeURIComponent(key)}/test`); }
  deleteWorkbench(key: string) { return this.request<void>('DELETE', `/api/workbenches/${encodeURIComponent(key)}`); }

  pushView() { return this.request<Record<string, unknown>>('GET', '/api/push'); }
  updatePushRule(kind: string, body: { enabled?: boolean; time?: string }) { return this.request<void>('PUT', `/api/push/rules/${encodeURIComponent(kind)}`, body); }
  setPushBudget(limit: number | null) { return this.request<void>('PUT', '/api/push/budget', { limit }); }
  sendPushTest() { return this.request<Record<string, unknown>>('POST', '/api/push/test'); }
  retryPushOutbox(id: string) { return this.request<Record<string, unknown>>('POST', `/api/push/outbox/${encodeURIComponent(id)}/retry`); }
  syncFeishuMembers() { return this.request<Record<string, unknown>>('POST', '/api/push/feishu/sync'); }

  valueModels() { return this.request<Record<string, unknown>>('GET', '/api/value-models'); }
  createValueModel(body: Record<string, unknown>) { return this.request<Record<string, unknown>>('POST', '/api/value-models', body); }
  activateValueModel(version: string, baseVersion: number) { return this.request<Record<string, unknown>>('POST', `/api/value-models/${encodeURIComponent(version)}/activate`, { baseVersion }); }
  priceBooks() { return this.request<Record<string, unknown>>('GET', '/api/price-books'); }
  createPriceBook(body: Record<string, unknown>) { return this.request<Record<string, unknown>>('POST', '/api/price-books', body); }
  reassessments() { return this.request<Record<string, unknown>>('GET', '/api/value-models/reassessments'); }
  createReassessment(body: Record<string, unknown>) { return this.request<Record<string, unknown>>('POST', '/api/value-models/reassessments', body); }

  sources() { return this.request<Record<string, unknown>>('GET', '/api/sources'); }
  createSource(body: Record<string, unknown>) { return this.request<Record<string, unknown>>('POST', '/api/sources', body); }
  sourceKeys(sourceId: string) { return this.request<Record<string, unknown>>('GET', `/api/sources/${encodeURIComponent(sourceId)}/keys`); }
  issueSourceKey(sourceId: string, body: Record<string, unknown>) { return this.request<Record<string, unknown>>('POST', `/api/sources/${encodeURIComponent(sourceId)}/keys`, body); }
  revokeKey(keyId: string) { return this.request<void>('DELETE', `/api/keys/${encodeURIComponent(keyId)}`); }
  sourceArtifacts(sourceId: string, params: { unclaimed?: boolean; limit?: number } = {}) {
    const query = new URLSearchParams();
    if (params.unclaimed !== undefined) query.set('unclaimed', String(params.unclaimed));
    if (params.limit !== undefined) query.set('limit', String(params.limit));
    const suffix = query.toString() ? `?${query}` : '';
    return this.request<Record<string, unknown>>('GET', `/api/sources/${encodeURIComponent(sourceId)}/artifacts${suffix}`);
  }
  claimSourceArtifact(sourceId: string, artifactId: string, memberId: string) {
    return this.request<void>('POST', `/api/sources/${encodeURIComponent(sourceId)}/artifacts/${encodeURIComponent(artifactId)}/claim`, { memberId });
  }
  liekanStatus() { return this.request<Record<string, unknown>>('GET', '/api/integrations/liekan'); }
  liekanReconciliation(date: string, limit = 50) {
    return this.request<Record<string, unknown>>('GET', `/api/integrations/liekan/reconciliation?date=${encodeURIComponent(date)}&limit=${limit}`);
  }
  liekanPull(date?: string) {
    return this.request<Record<string, unknown>>('POST', '/api/integrations/liekan/pull', date ? { date } : {});
  }

  skills() { return this.request<Record<string, unknown>>('GET', '/api/skills'); }
  registerSkill(sourceId: string, manifest: Record<string, unknown>) {
    return this.request<Record<string, unknown>>('POST', '/api/skills', { sourceId, manifest });
  }
  skillRuns(skillId: string) { return this.request<Record<string, unknown>>('GET', `/api/skills/${encodeURIComponent(skillId)}/runs`); }
  personalTokens() { return this.request<Record<string, unknown>>('GET', '/api/personal-tokens'); }
  createPersonalToken(body: Record<string, unknown>) { return this.request<Record<string, unknown>>('POST', '/api/personal-tokens', body); }
  revokePersonalToken(id: string) { return this.request<void>('DELETE', `/api/personal-tokens/${encodeURIComponent(id)}`); }

  siteStatus() { return this.request<{ adminPath: string; locked: boolean }>('GET', '/api/site'); }
  setAdminPath(adminPath: string) { return this.request<{ adminPath: string; locked: boolean }>('PUT', '/api/site/admin-path', { adminPath }); }

  // ---- Web Releases v2 (CAS Incremental + Preview + Promote + Inspect + Diff + Prune) ----
  webStatus() { return this.request<WebReleaseStatusView>('GET', '/api/admin/web-releases/status'); }
  webReleases(limit?: number) {
    return this.request<WebReleasesListView>('GET', `/api/admin/web-releases${limit ? `?limit=${limit}` : ''}`);
  }
  webInspect(ref: string) { return this.request<WebReleaseDetailView>('GET', `/api/admin/web-releases/${encodeURIComponent(ref)}`); }
  webDiff(from: string, to: string) {
    return this.request<WebReleaseDiffView>('GET', `/api/admin/web-releases/diff?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`);
  }
  prepareWebRelease(body: {
    manifest: { files: { path: string; sha256: string; size: number }[] };
    note?: string;
    gitCommit?: string;
    gitBranch?: string;
    affectedPages?: readonly string[];
    idempotencyKey?: string;
  }) {
    return this.request<PrepareWebReleaseResult>('POST', '/api/admin/web-releases/prepare', body);
  }
  uploadWebBlob(uploadId: string, sha256: string, data: Buffer, chunk?: { index: number; count: number }) {
    const query = chunk && chunk.count > 1 ? `?chunk=${chunk.index}&chunks=${chunk.count}` : '';
    return this.uploadBinary<{ sha256: string; complete: boolean }>(
      `/api/admin/web-releases/uploads/${encodeURIComponent(uploadId)}/blobs/${encodeURIComponent(sha256)}${query}`,
      data,
      {},
      { method: 'PUT', contentType: 'application/octet-stream' },
    );
  }
  commitWebRelease(body: { uploadId: string; promote: boolean; idempotencyKey?: string }) {
    return this.request<WebReleaseView>('POST', '/api/admin/web-releases/commit', body);
  }
  createWebPreviewToken(ref: string) {
    return this.request<PreviewTokenResult>('POST', `/api/admin/web-releases/${encodeURIComponent(ref)}/preview-token`);
  }
  promoteWebRelease(ref: string, idempotencyKey?: string) {
    return this.request<WebReleaseView>('POST', `/api/admin/web-releases/${encodeURIComponent(ref)}/promote`, idempotencyKey ? { idempotencyKey } : {});
  }
  rollbackWebRelease(releaseId?: string, idempotencyKey?: string) {
    return this.request<{ activeReleaseId: string | null; activeReleaseNo: string | null }>('POST', '/api/admin/web-releases/rollback', {
      ...(releaseId ? { releaseId } : {}),
      ...(idempotencyKey ? { idempotencyKey } : {}),
    });
  }
  pruneWebReleases(keep = 10, dryRun = false) {
    return this.request<PruneWebReleasesResult>('POST', '/api/admin/web-releases/prune', { keep, dryRun });
  }
  deployWebRelease(archive: Buffer, sha256: string, note = '') {
    return this.uploadBinary<Record<string, unknown>>('/api/admin/web-releases', archive, {
      'X-Boss-Release-Sha256': sha256,
      ...(note ? { 'X-Boss-Release-Note': encodeURIComponent(note) } : {}),
    });
  }

  async verifyLiveReleaseHeader(adminPath = '/'): Promise<string | null> {
    try {
      const target = buildAdminUrl(this.server, adminPath, '/overview');
      const res = await this.transport(target, { method: 'HEAD', redirect: 'manual', signal: AbortSignal.timeout(10_000) });
      return res.headers.get('x-boss-web-release');
    } catch {
      return null;
    }
  }

  /** 端到端 3 步 CAS 增量发布（含本地迁移漂移防护、≤512KB 自动分片、预览令牌或线上版本头校验）。 */
  async deployWebCas(directory: string, options: DeployWebCasOptions): Promise<DeployWebCasResult> {
    const scanned = scanWebDirectoryManifest(directory);
    const prepared = await this.prepareWebRelease({
      manifest: scanned.manifest,
      note: options.note ?? '',
      gitCommit: options.gitCommit ?? '',
      gitBranch: options.gitBranch ?? '',
      affectedPages: options.affectedPages ?? [],
      ...(options.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : {}),
    });

    if (options.localSchemaVersion && !options.allowSchemaSkew) {
      if (schemaNumericPrefix(options.localSchemaVersion) > schemaNumericPrefix(prepared.schemaVersion)) {
        throw new AdminCliHttpError(409, 'BOSS_ADMIN_SCHEMA_SKEW', 4);
      }
    }

    const shaToBuffer = new Map<string, Buffer>();
    for (const file of scanned.manifest.files) {
      shaToBuffer.set(file.sha256, scanned.files.get(file.path)!);
    }

    const chunkSize = Math.max(1, prepared.maxChunkBytes);
    let uploadedBytes = 0;
    for (const sha of prepared.missingShas) {
      const buf = shaToBuffer.get(sha);
      if (!buf) throw new AdminCliHttpError(500, 'BOSS_ADMIN_LOCAL_BLOB_MISSING', 1);
      const count = Math.max(1, Math.ceil(buf.length / chunkSize));
      for (let index = 0; index < count; index += 1) {
        const slice = buf.subarray(index * chunkSize, (index + 1) * chunkSize);
        await this.uploadWebBlob(prepared.uploadId, sha, slice, count > 1 ? { index, count } : undefined);
        uploadedBytes += slice.length;
      }
    }

    const release = await this.commitWebRelease({
      uploadId: prepared.uploadId,
      promote: options.promote,
      ...(options.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : {}),
    });

    const uploadStats = {
      fileCount: scanned.fileCount,
      totalBytes: scanned.totalBytes,
      uploadedBlobs: prepared.missingShas.length,
      reusedBlobs: prepared.reusedCount,
      uploadedBytes,
    };

    if (!options.promote) {
      const preview = await this.createWebPreviewToken(release.releaseNo);
      return { release, preview, uploadStats };
    }

    const liveReleaseHeader = await this.verifyLiveReleaseHeader(options.adminPath ?? '/');
    return { release, liveReleaseHeader, uploadStats };
  }
}
