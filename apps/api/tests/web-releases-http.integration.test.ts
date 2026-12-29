import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AdminCliTokenCredentials } from '../../../packages/authn/src/admin-cli-tokens.js';
import { AuthService } from '../../../packages/authn/src/auth-service.js';
import { startTestDatabase, type TestDatabase } from '../../../packages/database/tests/postgres.js';
import { AdminCliService, MemoryDeviceAuthStore } from '../../../packages/iam/src/admin-cli.js';
import { MemberService } from '../../../packages/iam/src/members.js';
import { SiteSettingsService } from '../../../packages/iam/src/site-settings.js';
import { packWebDirectory, scanWebDirectoryManifest } from '../../../packages/iam/src/web-archive.js';
import { WebReleaseService } from '../../../packages/iam/src/web-releases.js';
import { createApplication } from '../src/application.js';

let database: TestDatabase;
let app: INestApplication;
let base: string;
let builtinDir: string;
let liveDir: string;
let deployToken: string;
let readToken: string;

const tempDirs: string[] = [];
function makeWebDist(marker: string, assetName: string, assetBody: string, extraAssets: Record<string, string> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), 'boss-web-pack-'));
  tempDirs.push(dir);
  mkdirSync(join(dir, 'assets'), { recursive: true });
  writeFileSync(join(dir, 'index.html'), `<!doctype html><html><head><title>${marker}</title><script type="module" src="/assets/${assetName}"></script></head><body><div id="root">${marker}</div></body></html>`);
  writeFileSync(join(dir, 'assets', assetName), assetBody);
  for (const [name, body] of Object.entries(extraAssets)) {
    writeFileSync(join(dir, 'assets', name), body);
  }
  return dir;
}

async function loginBrowser(email: string, password: string): Promise<string> {
  const res = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  expect(res.status).toBe(200);
  return res.headers.getSetCookie().map(line => line.split(';')[0]!).join('; ');
}

beforeAll(async () => {
  database = await startTestDatabase();
  builtinDir = makeWebDist('BUILTIN-V0', 'base-000.js', 'console.log("v0");');
  liveDir = mkdtempSync(join(tmpdir(), 'boss-web-live-'));
  tempDirs.push(liveDir);

  const auth = new AuthService(database.auth);
  const cliCreds = new AdminCliTokenCredentials(database.auth);
  const members = new MemberService(database.runtime, auth, cliCreds);
  const site = new SiteSettingsService(database.runtime);
  const sharedStore = new MemoryDeviceAuthStore();
  const adminCli = new AdminCliService(database.runtime, cliCreds, sharedStore);
  const webReleases = new WebReleaseService(database.runtime, liveDir, {
    store: sharedStore,
    site,
    webDistDir: builtinDir,
    serverAppVersion: '0.1.0-test',
    serverRevision: 'rev-test',
    gcGraceMs: 0,
  });

  const orgId = (await database.owner.query<{ id: string }>("INSERT INTO boss.orgs (name) VALUES ('Acme 团队') RETURNING id")).rows[0]!.id;
  const adminId = (await database.owner.query<{ id: string }>("INSERT INTO boss.members (org_id, kind, name, email) VALUES ($1, 'human', 'Acme 管理员', 'admin@example.com') RETURNING id", [orgId])).rows[0]!.id;
  const staffId = (await database.owner.query<{ id: string }>("INSERT INTO boss.members (org_id, kind, name, email) VALUES ($1, 'human', '普通成员', 'staff@example.com') RETURNING id", [orgId])).rows[0]!.id;
  await database.owner.query("INSERT INTO boss.grants (org_id, member_id, role_code, scope_kind) VALUES ($1, $2, 'system_admin', 'org')", [orgId, adminId]);
  await auth.setPassword({ orgId, memberId: adminId, email: 'admin@example.com' }, 'admin password 1');
  await auth.setPassword({ orgId, memberId: staffId, email: 'staff@example.com' }, 'staff password 1');

  const future = new Date(Date.now() + 86_400_000).toISOString();
  deployToken = (await cliCreds.issue(orgId, adminId, 'Deploy CLI', ['admin:data:read', 'admin:deploy', 'admin:site:write'], future)).token;
  readToken = (await cliCreds.issue(orgId, adminId, 'Read CLI', ['admin:data:read'], future)).token;

  app = await createApplication({
    probes: { database: async () => 'ok', redis: async () => 'ok', worker: async () => 'ok' },
    auth, members, site, adminCli, webReleases, webDistDir: builtinDir, cookieSecure: false,
  });
  await app.listen(0, '127.0.0.1');
  base = `http://127.0.0.1:${(app.getHttpServer().address() as { port: number }).port}`;
});

afterAll(async () => {
  await app?.close();
  await database?.close();
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

describe('remote CLI web releases and atomic rollback', () => {
  it('enforces deploy scope, validates checksum/asset conflicts, serves live HTML immediately, and rolls back cleanly', async () => {
    const v1 = packWebDirectory(makeWebDist('LIVE-V1', 'app-v1.js', 'console.log("v1");'));
    const v2 = packWebDirectory(makeWebDist('LIVE-V2', 'app-v2.js', 'console.log("v2");'));
    const conflict = packWebDirectory(makeWebDist('CONFLICT', 'app-v1.js', 'console.log("tampered");'));

    // Before publish: serves builtin HTML
    expect(await (await fetch(`${base}/overview`)).text()).toContain('BUILTIN-V0');

    // Read-only CLI token cannot deploy
    const forbidden = await fetch(`${base}/api/admin/web-releases`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${readToken}`, 'Content-Type': 'application/gzip', 'X-Boss-Release-Sha256': v1.sha256 },
      body: new Uint8Array(v1.archive),
    });
    expect(forbidden.status).toBe(403);

    // Wrong checksum rejected
    const badHash = await fetch(`${base}/api/admin/web-releases`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${deployToken}`, 'Content-Type': 'application/gzip', 'X-Boss-Release-Sha256': '0'.repeat(64) },
      body: new Uint8Array(v1.archive),
    });
    expect(badHash.status).toBe(422);

    // Publish V1
    const pub1 = await fetch(`${base}/api/admin/web-releases`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${deployToken}`, 'Content-Type': 'application/gzip', 'X-Boss-Release-Sha256': v1.sha256, 'X-Boss-Release-Note': encodeURIComponent('发布 V1') },
      body: new Uint8Array(v1.archive),
    });
    expect(pub1.status).toBe(201);
    const rel1 = await pub1.json() as { id: string; publishedBy: { id: string; name: string } };
    expect(rel1.publishedBy.name).toBe('Acme 管理员');
    expect(existsSync(join(liveDir, 'assets', 'app-v1.js'))).toBe(true);
    expect(readFileSync(join(liveDir, 'assets', 'app-v1.js'), 'utf8')).toBe('console.log("v1");');
    expect(await (await fetch(`${base}/overview`)).text()).toContain('LIVE-V1');

    // Same asset filename with different bytes is rejected with 409
    const conflictRes = await fetch(`${base}/api/admin/web-releases`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${deployToken}`, 'Content-Type': 'application/gzip', 'X-Boss-Release-Sha256': conflict.sha256 },
      body: new Uint8Array(conflict.archive),
    });
    expect(conflictRes.status).toBe(409);

    // Publish V2 and V3 concurrently: advisory lock must serialize without 500/23505 or split-brain
    const v3 = packWebDirectory(makeWebDist('LIVE-V3', 'app-v3.js', 'console.log("v3");'));
    const [pub2, pub3] = await Promise.all([
      fetch(`${base}/api/admin/web-releases`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${deployToken}`, 'Content-Type': 'application/gzip', 'X-Boss-Release-Sha256': v2.sha256 },
        body: new Uint8Array(v2.archive),
      }),
      fetch(`${base}/api/admin/web-releases`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${deployToken}`, 'Content-Type': 'application/gzip', 'X-Boss-Release-Sha256': v3.sha256 },
        body: new Uint8Array(v3.archive),
      }),
    ]);
    expect(pub2.status).toBe(201);
    expect(pub3.status).toBe(201);
    const listedBeforeRb = await (await fetch(`${base}/api/admin/web-releases`, { headers: { Authorization: `Bearer ${readToken}` } })).json() as { activeReleaseId: string; items: { id: string }[] };
    const pointer = JSON.parse(readFileSync(join(liveDir, 'current.json'), 'utf8')) as { releaseId: string };
    expect(pointer.releaseId).toBe(listedBeforeRb.activeReleaseId);

    await fetch(`${base}/api/site/admin-path`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${deployToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ adminPath: '/portal-live' }),
    });
    const customHtml = await (await fetch(`${base}/portal-live/overview`)).text();
    expect(customHtml).toContain('<meta name="boss-admin-path" content="/portal-live">');

    // Repeated rollback moves strictly backwards (newest -> middle -> V1 -> 404, never rolling forward!)
    const rb1 = await fetch(`${base}/api/admin/web-releases/rollback`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${deployToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(rb1.status).toBe(200);
    const rb1Body = await rb1.json() as { activeReleaseId: string };
    expect(rb1Body.activeReleaseId).toBe(listedBeforeRb.items[1]!.id);

    const rb2 = await fetch(`${base}/api/admin/web-releases/rollback`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${deployToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(rb2.status).toBe(200);
    expect(await rb2.json()).toMatchObject({ activeReleaseId: rel1.id });
    expect(await (await fetch(`${base}/portal-live/overview`)).text()).toContain('LIVE-V1');

    // Already at oldest release: rollback without ID returns 404 instead of rolling forward
    const rb3 = await fetch(`${base}/api/admin/web-releases/rollback`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${deployToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(rb3.status).toBe(404);

    // Rollback to image builtin
    const rbBuiltin = await fetch(`${base}/api/admin/web-releases/rollback`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${deployToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ releaseId: 'builtin' }),
    });
    expect(rbBuiltin.status).toBe(200);
    expect(await rbBuiltin.json()).toEqual({ activeReleaseId: null, activeReleaseNo: null });
    const builtinRes = await fetch(`${base}/portal-live/overview`);
    expect(builtinRes.headers.get('x-boss-web-release')).toBe('builtin');
    expect(await builtinRes.text()).toContain('BUILTIN-V0');

    // List releases + verify audit trail
    const listRes = await fetch(`${base}/api/admin/web-releases`, { headers: { Authorization: `Bearer ${readToken}` } });
    expect(listRes.status).toBe(200);
    const listed = await listRes.json() as { enabled: boolean; effectiveSource: string; items: unknown[] };
    expect(listed.enabled).toBe(true);
    expect(listed.effectiveSource).toBe('builtin');
    expect(listed.items).toHaveLength(3);
  });

  it('supports CAS chunked incremental upload, super-admin preview isolation, promote, inspect/diff, idempotency, and reference-counted GC', async () => {
    // Reset adminPath to '/' for clean preview route checks
    await fetch(`${base}/api/site/admin-path`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${deployToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ adminPath: '/' }),
    });

    const largeVendor = '/*vendor*/' + 'x'.repeat(600 * 1024); // > 512KB triggers multi-chunk upload!
    const casDist1 = makeWebDist('CAS-PREVIEW-1', 'page-c1.js', 'console.log("c1");', { 'vendor-shared.js': largeVendor });
    const scanned1 = scanWebDirectoryManifest(casDist1);

    // Non-super-admin browser session cannot access web-releases status
    const staffCookie = await loginBrowser('staff@example.com', 'staff password 1');
    const adminCookie = await loginBrowser('admin@example.com', 'admin password 1');
    expect((await fetch(`${base}/api/admin/web-releases/status`, { headers: { Cookie: staffCookie } })).status).toBe(403);

    // Step 1: Prepare
    const prep1Res = await fetch(`${base}/api/admin/web-releases/prepare`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${deployToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        manifest: scanned1.manifest,
        note: 'CAS 预览版 1',
        gitCommit: 'abcdef123456',
        gitBranch: 'main',
        affectedPages: ['dashboard', 'overview'],
      }),
    });
    expect(prep1Res.status).toBe(200);
    const prep1 = await prep1Res.json() as { uploadId: string; missingShas: string[]; maxChunkBytes: number; schemaVersion: string };
    expect(prep1.missingShas).toHaveLength(3);
    expect(prep1.schemaVersion).toBe('0033_task_monthly_indexes');

    // Step 2: Upload missing blobs (split >512KB into chunks)
    const shaToContent = new Map<string, Buffer>();
    for (const f of scanned1.manifest.files) shaToContent.set(f.sha256, scanned1.files.get(f.path)!);
    for (const sha of prep1.missingShas) {
      const buf = shaToContent.get(sha)!;
      const chunkCount = Math.max(1, Math.ceil(buf.length / prep1.maxChunkBytes));
      for (let i = 0; i < chunkCount; i += 1) {
        const slice = buf.subarray(i * prep1.maxChunkBytes, (i + 1) * prep1.maxChunkBytes);
        const query = chunkCount > 1 ? `?chunk=${i}&chunks=${chunkCount}` : '';
        const up = await fetch(`${base}/api/admin/web-releases/uploads/${prep1.uploadId}/blobs/${sha}${query}`, {
          method: 'PUT',
          headers: { Authorization: `Bearer ${deployToken}`, 'Content-Type': 'application/octet-stream' },
          body: new Uint8Array(slice),
        });
        expect(up.status).toBe(200);
      }
    }

    // Step 3: Commit in staged (preview) mode with idempotency key
    const commitKey = 'req-cas-commit-0001';
    const commit1Res = await fetch(`${base}/api/admin/web-releases/commit`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${deployToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ uploadId: prep1.uploadId, promote: false, idempotencyKey: commitKey }),
    });
    expect(commit1Res.status).toBe(201);
    const staged1 = await commit1Res.json() as { id: string; releaseNo: string; status: string; active: boolean; affectedPages: string[] };
    expect(staged1.status).toBe('staged');
    expect(staged1.active).toBe(false);
    expect(staged1.releaseNo).toMatch(/^WEB-/);
    expect(staged1.affectedPages).toEqual(['dashboard', 'overview']);

    // Idempotent retry returns same release; mismatched payload (different promote or uploadId) returns 409 IDEMPOTENCY_CONFLICT
    const commitRetry = await fetch(`${base}/api/admin/web-releases/commit`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${deployToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ uploadId: prep1.uploadId, promote: false, idempotencyKey: commitKey }),
    });
    expect(commitRetry.status).toBe(201);
    expect((await commitRetry.json() as { id: string }).id).toBe(staged1.id);

    const commitConflict = await fetch(`${base}/api/admin/web-releases/commit`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${deployToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ uploadId: prep1.uploadId, promote: true, idempotencyKey: commitKey }),
    });
    expect(commitConflict.status).toBe(409);
    expect(await commitConflict.json()).toEqual({ error: 'IDEMPOTENCY_CONFLICT' });

    // Malformed uploadId rejected upfront (prevents path/key injection)
    const badUploadId = await fetch(`${base}/api/admin/web-releases/uploads/bad..id/blobs/${'a'.repeat(64)}`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${deployToken}`, 'Content-Type': 'application/octet-stream' },
      body: new Uint8Array(Buffer.from('x')),
    });
    expect(badUploadId.status).toBe(422);

    // Open redirect guard: protocol-relative //evil.example must never leak into Location header
    const openRedirectTry = await fetch(`${base}//evil.example/?__boss_web_preview=off`, { redirect: 'manual' });
    expect(openRedirectTry.status).toBe(302);
    expect(openRedirectTry.headers.get('location')).toBe('/');

    // Public users still see builtin (not staged!)
    const publicBefore = await fetch(`${base}/overview`);
    expect(publicBefore.headers.get('x-boss-web-release')).toBe('builtin');
    expect(await publicBefore.text()).toContain('BUILTIN-V0');

    // Super-admin preview token activates ONLY for that super-admin session
    const prevTokRes = await fetch(`${base}/api/admin/web-releases/${staged1.releaseNo}/preview-token`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${deployToken}` },
    });
    expect(prevTokRes.status).toBe(200);
    const prevTok = await prevTokRes.json() as { token: string; previewPath: string };
    expect(prevTok.previewPath).toContain('__boss_web_preview=');

    // Staff attempting to use copied preview URL does NOT get preview HTML
    const staffTry = await fetch(`${base}${prevTok.previewPath}`, { headers: { Cookie: staffCookie }, redirect: 'manual' });
    expect(staffTry.status).toBe(302);
    const staffPreviewCookie = staffTry.headers.getSetCookie().map(l => l.split(';')[0]!).join('; ');
    const staffPage = await fetch(`${base}/overview`, { headers: { Cookie: `${staffCookie}; ${staffPreviewCookie}` } });
    expect(staffPage.headers.get('x-boss-web-preview')).toBeNull();
    expect(await staffPage.text()).toContain('BUILTIN-V0');

    // Super-admin opening preview URL gets preview cookie and sees staged HTML
    const adminEnter = await fetch(`${base}${prevTok.previewPath}`, { headers: { Cookie: adminCookie }, redirect: 'manual' });
    expect(adminEnter.status).toBe(302);
    const previewCookie = adminEnter.headers.getSetCookie().find(l => l.startsWith('boss_web_preview='))!.split(';')[0]!;
    const adminPreviewPage = await fetch(`${base}/overview`, { headers: { Cookie: `${adminCookie}; ${previewCookie}` } });
    expect(adminPreviewPage.headers.get('x-boss-web-preview')).toBe('true');
    expect(adminPreviewPage.headers.get('x-boss-web-release')).toBe(staged1.releaseNo);
    expect(await adminPreviewPage.text()).toContain('CAS-PREVIEW-1');

    // Promote staged release to production
    const promoteRes = await fetch(`${base}/api/admin/web-releases/${staged1.releaseNo}/promote`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${deployToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(promoteRes.status).toBe(200);
    const promoted = await promoteRes.json() as { status: string; active: boolean; releaseNo: string };
    expect(promoted.status).toBe('active');
    expect(promoted.active).toBe(true);
    const liveAfterPromote = await fetch(`${base}/overview`);
    expect(liveAfterPromote.headers.get('x-boss-web-release')).toBe(staged1.releaseNo);
    expect(await liveAfterPromote.text()).toContain('CAS-PREVIEW-1');

    // Second CAS release reuses the 600KB vendor blob (zero re-upload of vendor!)
    const casDist2 = makeWebDist('CAS-LIVE-2', 'page-c2.js', 'console.log("c2");', { 'vendor-shared.js': largeVendor });
    const scanned2 = scanWebDirectoryManifest(casDist2);
    const prep2Res = await fetch(`${base}/api/admin/web-releases/prepare`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${deployToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ manifest: scanned2.manifest, note: 'CAS 正式版 2', affectedPages: ['okr'] }),
    });
    const prep2 = await prep2Res.json() as { uploadId: string; missingShas: string[]; reusedCount: number };
    expect(prep2.reusedCount).toBe(1);
    expect(prep2.missingShas).toHaveLength(2);
    for (const sha of prep2.missingShas) {
      const file = scanned2.manifest.files.find(f => f.sha256 === sha)!;
      const up = await fetch(`${base}/api/admin/web-releases/uploads/${prep2.uploadId}/blobs/${sha}`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${deployToken}`, 'Content-Type': 'application/octet-stream' },
        body: new Uint8Array(scanned2.files.get(file.path)!),
      });
      expect(up.status).toBe(200);
    }
    const commit2Res = await fetch(`${base}/api/admin/web-releases/commit`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${deployToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ uploadId: prep2.uploadId, promote: true }),
    });
    expect(commit2Res.status).toBe(201);
    const live2 = await commit2Res.json() as { releaseNo: string; active: boolean };
    expect(live2.active).toBe(true);

    // Status, Inspect, and Diff (including builtin diff)
    const statusRes = await fetch(`${base}/api/admin/web-releases/status`, { headers: { Authorization: `Bearer ${readToken}` } });
    expect(statusRes.status).toBe(200);
    expect(await statusRes.json()).toMatchObject({ effectiveSource: 'live', activeReleaseNo: live2.releaseNo, schemaVersion: '0033_task_monthly_indexes' });

    const inspectRes = await fetch(`${base}/api/admin/web-releases/${live2.releaseNo}`, { headers: { Authorization: `Bearer ${readToken}` } });
    expect(inspectRes.status).toBe(200);
    expect((await inspectRes.json() as { manifest: { files: unknown[] } }).manifest.files).toHaveLength(3);

    const diffRes = await fetch(`${base}/api/admin/web-releases/diff?from=${staged1.releaseNo}&to=${live2.releaseNo}`, { headers: { Authorization: `Bearer ${readToken}` } });
    expect(diffRes.status).toBe(200);
    expect(await diffRes.json()).toMatchObject({ addedCount: 1, modifiedCount: 1, removedCount: 1, unchangedCount: 1 });

    // Prune keeping latest 3 releases: keeps active + latest 3, prunes older releases, preserves shared vendor asset, and cleans orphan uploads/
    const orphanUploadDir = join(liveDir, 'uploads', 'abandoned-upload-session');
    mkdirSync(orphanUploadDir, { recursive: true });
    writeFileSync(join(orphanUploadDir, 'part-0'), 'stale-chunk');
    const pruneRes = await fetch(`${base}/api/admin/web-releases/prune`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${deployToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ keep: 3, dryRun: false }),
    });
    expect(pruneRes.status).toBe(200);
    const pruned = await pruneRes.json() as { removedReleaseNos: string[] };
    expect(pruned.removedReleaseNos.length).toBeGreaterThanOrEqual(2);
    expect(existsSync(join(liveDir, 'assets', 'vendor-shared.js'))).toBe(true);
    expect(existsSync(orphanUploadDir)).toBe(false);

    // Rollback by human-readable releaseNo
    const rbByNo = await fetch(`${base}/api/admin/web-releases/rollback`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${deployToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ releaseId: staged1.releaseNo }),
    });
    expect(rbByNo.status).toBe(200);
    expect(await rbByNo.json()).toMatchObject({ activeReleaseNo: staged1.releaseNo });
  });
});
