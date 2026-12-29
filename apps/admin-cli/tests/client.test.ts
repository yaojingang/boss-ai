import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AdminCliClient, AdminCliHttpError } from '../src/client.js';
import {
  buildSshDeployArgs, checkStorageStatus, clearCredentials, findProjectRoot, loadCredentials,
  normalizeOkrPeriod, PAGE_SOURCE_MAP, parsePasswordLines, parseServerAndAdminPath, saveCredentials,
  shellQuote, validateImageRef, validateProfileName, validateServerUrl,
} from '../src/store.js';

const dirs: string[] = [];
const tempDir = () => { const d = mkdtempSync(join(tmpdir(), 'boss-admin-test-')); dirs.push(d); return d; };
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

const VALID_TOKEN = 'boss_adm_' + 'A'.repeat(43);

describe('boss-admin credential store', () => {
  it('validates HTTPS or loopback HTTP origins and rejects insecure URLs', () => {
    expect(validateServerUrl('https://boss.example.com')).toBe('https://boss.example.com');
    expect(validateServerUrl('http://127.0.0.1:5198')).toBe('http://127.0.0.1:5198');
    for (const bad of ['http://boss.example.com', 'https://user:pw@boss.example.com', 'https://boss.example.com/sub', 'not-a-url']) {
      expect(() => validateServerUrl(bad)).toThrow(/BOSS_ADMIN_SERVER_INVALID/);
    }
  });

  it('saves, loads and clears 0600 credentials and enforces private token-file permissions', () => {
    const dir = tempDir();
    expect(() => loadCredentials(dir, {})).toThrow(/BOSS_ADMIN_NOT_LOGGED_IN/);
    saveCredentials(dir, { server: 'https://boss.example.com', token: VALID_TOKEN, prefix: 'boss_adm_AAAA', scopes: ['admin:self'], expiresAt: null });
    expect(loadCredentials(dir, {})).toMatchObject({ server: 'https://boss.example.com', token: VALID_TOKEN, stored: { expiresAt: null } });

    const tokenFile = join(dir, 'token');
    writeFileSync(tokenFile, `${VALID_TOKEN}\n`, { mode: 0o644 });
    chmodSync(tokenFile, 0o644);
    expect(() => loadCredentials(dir, {}, { tokenFile })).toThrow(/BOSS_ADMIN_TOKEN_FILE_INSECURE/);
    chmodSync(tokenFile, 0o600);
    expect(loadCredentials(dir, { BOSS_ADMIN_SERVER: 'http://127.0.0.1:5198' }, { tokenFile })).toEqual({ server: 'http://127.0.0.1:5198', token: VALID_TOKEN });

    clearCredentials(dir);
    expect(() => loadCredentials(dir, {})).toThrow(/BOSS_ADMIN_NOT_LOGGED_IN/);
  });

  it('supports named profiles, OS keychain backend injection, storage check, and project root discovery', () => {
    const dir = tempDir();
    expect(validateProfileName('prod')).toBe('prod');
    expect(() => validateProfileName('../evil')).toThrow(/BOSS_ADMIN_PROFILE_INVALID/);

    const vault = new Map<string, string>();
    const fakeKeychain = {
      available: () => true,
      set: (account: string, secret: string) => { vault.set(account, secret); },
      get: (account: string) => vault.get(account) ?? null,
      remove: (account: string) => { vault.delete(account); },
    };
    saveCredentials(dir, {
      server: 'https://staging.example.com',
      token: VALID_TOKEN,
      prefix: 'boss_adm_AAAA',
      scopes: ['admin:deploy'],
      expiresAt: '2027-01-01T00:00:00Z',
    }, { profile: 'staging', keychain: fakeKeychain });

    expect(vault.get('staging:https://staging.example.com')).toBe(VALID_TOKEN);
    const loaded = loadCredentials(dir, {}, { profile: 'staging', keychain: fakeKeychain });
    expect(loaded).toMatchObject({ server: 'https://staging.example.com', token: VALID_TOKEN });
    expect(checkStorageStatus(dir, {}, fakeKeychain)).toMatchObject({ backend: 'keychain', keychainAvailable: true });
    clearCredentials(dir, { profile: 'staging', keychain: fakeKeychain });
    expect(vault.size).toBe(0);

    expect(findProjectRoot(process.cwd())).toBe(process.cwd());
    expect(Object.keys(PAGE_SOURCE_MAP)).toHaveLength(15);
    expect(PAGE_SOURCE_MAP.workbenches?.route).toBe('/workbenches');
    for (const [, mapping] of Object.entries(PAGE_SOURCE_MAP)) {
      for (const file of [...mapping.sourceFiles, ...mapping.componentTests, mapping.e2eSpec]) {
        expect(existsSync(join(process.cwd(), file)), `missing mapped file: ${file}`).toBe(true);
      }
    }
  });
});

describe('boss-admin HTTP client', () => {
  it('sends bearer authorization, maps HTTP errors to deterministic exit codes, and supports admin operations', async () => {
    const calls: { url: string; method: string; auth: string | null }[] = [];
    const transport: typeof fetch = async (input, init) => {
      const headers = new Headers(init?.headers);
      calls.push({ url: String(input), method: init?.method ?? 'GET', auth: headers.get('Authorization') });
      const url = String(input);
      if (url.endsWith('/api/members/m-1') && init?.method === 'DELETE') return new Response(null, { status: 204 });
      if (url.endsWith('/api/site/admin-path')) return new Response(JSON.stringify({ adminPath: '/console', locked: false }), { status: 200 });
      if (url.endsWith('/api/admin/web-releases') && init?.method === 'POST') return new Response(JSON.stringify({ id: 'rel-1' }), { status: 201 });
      if (url.endsWith('/api/audit-events?limit=10')) return new Response(JSON.stringify({ items: [], nextCursor: null }), { status: 200 });
      if (url.endsWith('/api/members') && init?.method === 'POST') return new Response(JSON.stringify({ error: 'INSUFFICIENT_SCOPE' }), { status: 403 });
      if (url.endsWith('/api/departments/d-1') && init?.method === 'DELETE') return new Response(JSON.stringify({ error: 'DEPARTMENT_IN_USE' }), { status: 409 });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    const client = new AdminCliClient('https://boss.example.com', VALID_TOKEN, transport);
    expect(await client.setAdminPath('/console')).toEqual({ adminPath: '/console', locked: false });
    expect(await client.deleteUser('m-1')).toBeUndefined();
    expect(await client.auditEvents({ limit: 10 })).toEqual({ items: [], nextCursor: null });
    expect(await client.deployWebRelease(Buffer.from('gz'), 'abc', 'note')).toEqual({ id: 'rel-1' });
    expect(await client.usageSessions(7, 20, 'codex')).toEqual({ ok: true });
    await expect(client.createUser({ name: 'x' })).rejects.toMatchObject({ status: 403, code: 'INSUFFICIENT_SCOPE', exitCode: 3 } satisfies Partial<AdminCliHttpError>);
    await expect(client.deleteDepartment('d-1')).rejects.toMatchObject({ status: 409, code: 'DEPARTMENT_IN_USE', exitCode: 4 } satisfies Partial<AdminCliHttpError>);
    expect(calls.every(c => c.auth === `Bearer ${VALID_TOKEN}`)).toBe(true);
    expect(calls.some(c => c.url.endsWith('/api/usage/sessions?days=7&limit=20&tool=codex'))).toBe(true);
  });

  it('hardens SSH args against option/shell injection and preserves password spaces', () => {
    expect(parseServerAndAdminPath('https://boss.example.com/ops-console')).toEqual({ server: 'https://boss.example.com', adminPath: '/ops-console' });
    expect(parseServerAndAdminPath('https://boss.example.com', '/console')).toEqual({ server: 'https://boss.example.com', adminPath: '/console' });
    expect(() => parseServerAndAdminPath('https://boss.example.com/api/evil')).toThrow(/BOSS_ADMIN_PATH_INVALID/);

    expect(shellQuote("a'b")).toBe("'a'\\''b'");
    expect(validateImageRef('boss-ai:0.2.0')).toBe('boss-ai:0.2.0');
    expect(() => validateImageRef('boss-ai:0.2.0;id')).toThrow(/BOSS_ADMIN_IMAGE_INVALID/);
    expect(() => validateImageRef('boss-ai')).toThrow(/BOSS_ADMIN_IMAGE_INVALID/);

    const sshArgs = buildSshDeployArgs({
      target: 'ssh://deploy@prod.example.com:2222/srv/boss-prod',
      repoDir: '/opt/boss-ai',
      deploySub: 'up',
      image: 'boss-ai:0.2.0',
    });
    expect(sshArgs).toEqual([
      '-p', '2222', '--', 'deploy@prod.example.com',
      "cd '/opt/boss-ai' && 'npm' 'run' 'deploy' '--' 'up' '--directory' '/srv/boss-prod' '--image' 'boss-ai:0.2.0'",
    ]);
    const fullRemoteArgs = buildSshDeployArgs({
      target: 'ssh://deploy@prod.example.com/srv/boss-prod',
      repoDir: '/opt/boss-ai',
      deploySub: 'up',
      image: 'boss-ai:0.2.1',
      gitPull: true,
      remoteBuild: true,
    });
    expect(fullRemoteArgs).toEqual([
      '--', 'deploy@prod.example.com',
      "cd '/opt/boss-ai' && 'git' 'pull' '--ff-only' && 'npm' 'run' 'deploy' '--' 'build' '--image' 'boss-ai:0.2.1' && 'npm' 'run' 'deploy' '--' 'up' '--directory' '/srv/boss-prod' '--image' 'boss-ai:0.2.1'",
    ]);
    // Local SSH option injection & remote command injection are rejected
    expect(() => buildSshDeployArgs({ target: 'ssh://-oProxyCommand=id/srv/boss', repoDir: '/opt/boss-ai', deploySub: 'status' })).toThrow(/BOSS_ADMIN_SSH_HOST_INVALID/);
    expect(() => buildSshDeployArgs({ target: 'ssh://deploy@prod/srv/boss;id', repoDir: '/opt/boss-ai', deploySub: 'status' })).toThrow(/BOSS_ADMIN_SSH_DIR_INVALID/);
    expect(() => buildSshDeployArgs({ target: 'ssh://deploy@prod/srv/boss', repoDir: '/opt/boss;id', deploySub: 'status' })).toThrow(/BOSS_ADMIN_SSH_REPO_INVALID/);
    expect(() => buildSshDeployArgs({ target: 'ssh://deploy@prod/srv/../etc', repoDir: '/opt/boss-ai', deploySub: 'status' })).toThrow(/BOSS_ADMIN_SSH_DIR_INVALID/);

    // Preserves leading/trailing spaces and blank first lines in passwords
    expect(parsePasswordLines('  pass with spaces  \n  new pass  \n')).toEqual(['  pass with spaces  ', '  new pass  ']);
    expect(parsePasswordLines('\nsecond-line\n')).toEqual(['', 'second-line']);
    expect(normalizeOkrPeriod('2026-Q2')).toBe('2026 Q2');
    expect(normalizeOkrPeriod('2026 Q3')).toBe('2026 Q3');
  });

  it('orchestrates CAS chunked upload, schema-skew guard, preview token, and promote via AdminCliClient', async () => {
    const dist = tempDir();
    const { mkdirSync } = await import('node:fs');
    mkdirSync(join(dist, 'assets'), { recursive: true });
    writeFileSync(join(dist, 'index.html'), '<!doctype html><html><head><script src="/assets/app-1.js"></script></head><body><div id="root"></div></body></html>');
    writeFileSync(join(dist, 'assets/app-1.js'), 'x'.repeat(20));

    const calls: string[] = [];
    const transport: typeof fetch = async (input, init) => {
      const url = String(input);
      calls.push(`${init?.method ?? 'GET'} ${new URL(url).pathname}${new URL(url).search}`);
      if (url.endsWith('/api/admin/web-releases/prepare')) {
        const body = JSON.parse(String(init?.body)) as { manifest: { files: { sha256: string }[] } };
        return new Response(JSON.stringify({
          uploadId: 'upl_1234567890abcdef',
          expiresIn: 900,
          missingShas: body.manifest.files.map(f => f.sha256),
          reusedCount: 0,
          missingBytes: 100,
          totalBytes: 100,
          fileCount: 2,
          maxChunkBytes: 10, // force multi-chunk splitting!
          schemaVersion: '0026_web_releases_v2',
        }), { status: 200 });
      }
      if (url.includes('/api/admin/web-releases/uploads/')) {
        return new Response(JSON.stringify({ complete: true }), { status: 200 });
      }
      if (url.endsWith('/api/admin/web-releases/commit')) {
        return new Response(JSON.stringify({ id: 'rel-uuid', releaseNo: 'WEB-20261212-160000-1234', status: 'staged', active: false }), { status: 201 });
      }
      if (url.endsWith('/preview-token')) {
        return new Response(JSON.stringify({ releaseId: 'rel-uuid', releaseNo: 'WEB-20261212-160000-1234', token: 'tok', previewPath: '/?__boss_web_preview=tok', expiresIn: 900 }), { status: 200 });
      }
      if (url.endsWith('/promote')) {
        return new Response(JSON.stringify({ id: 'rel-uuid', releaseNo: 'WEB-20261212-160000-1234', status: 'active', active: true }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    const client = new AdminCliClient('https://boss.example.com', VALID_TOKEN, transport);
    const deployed = await client.deployWebCas(dist, {
      promote: false,
      note: '测试预览',
      localSchemaVersion: '0026_web_releases_v2',
    });
    expect(deployed.release.releaseNo).toBe('WEB-20261212-160000-1234');
    expect(deployed.preview?.previewPath).toContain('__boss_web_preview=');
    expect(calls.some(c => c.includes('?chunk=0&chunks='))).toBe(true);

    // Schema skew blocks by default when local repo has newer migration than server
    await expect(client.deployWebCas(dist, {
      promote: false,
      localSchemaVersion: '0027_future_feature',
    })).rejects.toMatchObject({ code: 'BOSS_ADMIN_SCHEMA_SKEW' });

    const promoted = await client.promoteWebRelease('WEB-20261212-160000-1234', 'req-12345678');
    expect(promoted.active).toBe(true);
  });

  it('covers full admin parity operations across workbenches, push, value models, sources, skills, devices, tasks, digests, and OKR', async () => {
    const seen: string[] = [];
    const transport: typeof fetch = async (input, init) => {
      const u = new URL(String(input));
      seen.push(`${init?.method ?? 'GET'} ${u.pathname}${u.search}`);
      if (init?.method === 'DELETE' || init?.method === 'PUT' && u.pathname.startsWith('/api/push/')) {
        return new Response(null, { status: 204 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };
    const client = new AdminCliClient('https://boss.example.com', VALID_TOKEN, transport);
    await client.workbenches();
    await client.createWorkbench({ key: 'kiro_ide', name: 'Kiro', vendor: 'AWS', logPaths: ['~/.kiro/logs'] });
    await client.updateWorkbench('kiro_ide', { enabled: false });
    await client.testWorkbench('kiro_ide');
    await client.deleteWorkbench('kiro_ide');

    await client.pushView();
    await client.updatePushRule('daily_digest', { enabled: true, time: '18:30' });
    await client.setPushBudget(5000);
    await client.sendPushTest();
    await client.retryPushOutbox('00000000-0000-4000-8000-000000000001');
    await client.syncFeishuMembers();

    await client.valueModels();
    await client.createValueModel({ name: 'v2' });
    await client.activateValueModel('2', 1);
    await client.priceBooks();
    await client.createPriceBook({ effectiveFrom: '2026-12-01', items: [] });
    await client.reassessments();
    await client.createReassessment({ from: '2026-12-01', to: '2026-12-07' });

    await client.createSource({ kind: 'system', name: 'CRM' });
    await client.issueSourceKey('src-1', { name: 'crm-key', scopes: ['events:write'] });
    await client.sourceArtifacts('src-git', { unclaimed: true });
    await client.claimSourceArtifact('src-git', 'art-1', 'mem-1');
    await client.liekanStatus();
    await client.liekanReconciliation('2026-12-12');
    await client.liekanPull('2026-12-12');

    await client.registerSkill('src-1', { name: 'ops-bot' });
    await client.skillRuns('sk-1');
    await client.personalTokens();
    await client.createPersonalToken({ name: 'agent-tok' });
    await client.revokePersonalToken('pt-1');

    await client.createPairingCode();
    await client.setCollectorPrivacy(false);
    await client.updateDevicePolicy('dev-1', { expectedVersion: 0, mode: 'all' });

    await client.reviewTask('task-1', { grade: 'A', score: 92, reason: '高价值交付' });
    await client.taskReviews('task-1');
    await client.generateDigest({ date: '2026-12-12' });
    await client.confirmDigest({ date: '2026-12-12' });
    await client.createOkrObjective({ period: '2026 Q4', title: '线上稳定运行' });

    expect(seen).toEqual(expect.arrayContaining([
      'GET /api/workbenches',
      'POST /api/workbenches',
      'PATCH /api/workbenches/kiro_ide',
      'POST /api/workbenches/kiro_ide/test',
      'DELETE /api/workbenches/kiro_ide',
      'GET /api/push',
      'PUT /api/push/rules/daily_digest',
      'PUT /api/push/budget',
      'POST /api/push/test',
      'POST /api/push/feishu/sync',
      'GET /api/value-models',
      'POST /api/value-models/2/activate',
      'GET /api/price-books',
      'POST /api/value-models/reassessments',
      'POST /api/sources',
      'POST /api/sources/src-1/keys',
      'GET /api/sources/src-git/artifacts?unclaimed=true',
      'POST /api/integrations/liekan/pull',
      'POST /api/skills',
      'POST /api/personal-tokens',
      'POST /api/devices/pairing-codes',
      'PATCH /api/collector/privacy',
      'PATCH /api/devices/dev-1/policy',
      'PUT /api/tasks/task-1/review',
      'POST /api/digests/generate',
      'POST /api/okr/objectives',
    ]));
  });
});
