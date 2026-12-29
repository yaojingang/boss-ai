import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { Deployment, validatePublicUrl, validateImage, renderGateway } from '../deployment.mjs';

const folders = [];
const folder = () => { const value = mkdtempSync(join(tmpdir(), 'boss-deploy-')); folders.push(value); return value; };
afterEach(() => { for (const path of folders.splice(0)) rmSync(path, { recursive: true, force: true }); });

describe('production deployment contract', () => {
  it('waits for the final Postgres server before restoring roles and data', async () => {
    const path = folder();
    const dump = join(path, 'backups', 'boss-test.dump');
    mkdirSync(join(path, 'backups'));
    writeFileSync(dump, 'fixture');
    writeFileSync(join(path, 'deployment.json'), JSON.stringify({
      version: 1, id: 'abcdef123456', publicUrl: 'https://boss.example.com', active: 'blue', previous: null, images: {},
    }));
    let ready = false;
    const operations = [];
    const deploy = new Deployment(path, {
      wait: async () => { ready = true; },
      run(_file, args) {
        if (args.includes('pg_isready') && args.includes('127.0.0.1') && !ready) {
          throw new Error('Only the temporary Unix socket is available');
        }
        if (args.includes('psql') || args.includes('pg_restore')) {
          if (!ready) throw new Error('Postgres is still initializing');
          operations.push(args[2]);
          return JSON.stringify({ migrations: 33, members: 2, usageRows: 2 });
        }
        return '';
      },
    });
    await expect(deploy.restoreCheck(dump)).resolves.toMatchObject({ migrations: 33, members: 2, usageRows: 2 });
    expect(operations).toEqual(['psql', 'pg_restore', 'psql']);
  });

  it('rejects different migration manifests before any deployment write', async () => {
    const path = folder(); const calls = [];
    const state = { version: 1, id: 'abcdef123456', publicUrl: 'https://boss.example.com', active: 'blue', previous: null, images: { blue: 'sha256:' + 'a'.repeat(64) }, httpPort: 8080, bind: '127.0.0.1' };
    writeFileSync(join(path, 'deployment.json'), JSON.stringify(state));
    const env = 'NODE_ENV=production\nBOSS_COOKIE_SECURE=true\nBOSS_PUBLIC_URL=https://boss.example.com\nBOSS_DATABASE_URL=postgres://boss_api:fixture@postgres/boss\nBOSS_AUTH_DATABASE_URL=postgres://boss_auth_api:fixture@postgres/boss\n';
    writeFileSync(join(path, 'api.env'), env); writeFileSync(join(path, 'worker.env'), env);
    const deploy = new Deployment(path, { wait: async () => {}, run(file, args) {
      calls.push([file, ...args]);
      if (args[0] === 'image') return 'sha256:' + 'b'.repeat(64);
      if (args[0] === 'run') return args.includes(state.images.blue) ? '[{"id":"0001","checksum":"a"}]' : '[{"id":"0001","checksum":"a"},{"id":"0002","checksum":"b"}]';
      return '';
    } });
    await expect(deploy.up('boss-ai:next')).rejects.toThrow(/迁移清单/);
    expect(calls.some(call => call.includes('compose'))).toBe(false);
    expect(deploy.state().pending).toBeUndefined();
  });
  it('validates HTTPS origins and literal local image references', () => {
    expect(validatePublicUrl('https://boss.example.com:8443')).toBe('https://boss.example.com:8443');
    for (const value of ['http://boss.example.com', 'https://user:secret@boss.example.com', 'https://boss.example.com/path', 'https://boss.example.com/?x=1']) expect(() => validatePublicUrl(value)).toThrow();
    expect(validateImage('boss-ai:release-1')).toBe('boss-ai:release-1');
    for (const value of ['--privileged', 'app; touch /tmp/x', 'app\nother', 'latest']) expect(() => validateImage(value)).toThrow();
  });

  it('renders HTTPS, same-origin API routes, private paths, immutable assets and limits', () => {
    const text = renderGateway({ publicUrl: 'https://boss.example.com:8443', active: 'green' });
    expect(text).toContain('api_green:18600');
    expect(text).toContain('client_max_body_size 2m');
    expect(text).toContain('Strict-Transport-Security');
    expect(text).toContain('limit_req_status 429');
    expect(text).toContain('Cache-Control "public, max-age=31536000, immutable"');
    expect(readFileSync(new URL('../../deploy/nginx.conf', import.meta.url), 'utf8')).toContain('rate=30r/m');
    expect(text).toContain('/downloads/');
    expect(text).not.toContain('runtime.env');
    expect(() => renderGateway({ publicUrl: 'https://boss.example.com', active: 'bad;root' })).toThrow();
  });

  it('refuses unknown directories, concurrent changes and an unavailable rollback', async () => {
    const path = folder();
    const deploy = new Deployment(path, { run() { throw new Error('unexpected command'); } });
    expect(() => deploy.state()).toThrow(/初始化/);
    writeFileSync(join(path, 'deployment.json'), JSON.stringify({ version: 1, id: 'abcdef123456', publicUrl: 'https://boss.example.com', active: null, previous: null, images: {}, httpPort: 8080, bind: '127.0.0.1' }));
    writeFileSync(join(path, 'deployment.lock'), 'occupied');
    await expect(deploy.up('boss-ai:next')).rejects.toThrow(/部署锁/);
    rmSync(join(path, 'deployment.lock'));
    await expect(deploy.rollback()).rejects.toThrow(/回切/);
  });

  it('keeps the current release when candidate readiness fails and resumes its worker', async () => {
    const path = folder(); const calls = [];
    mkdirSync(join(path, 'nginx')); mkdirSync(join(path, 'public/releases'), { recursive: true });
    const state = { version: 1, id: 'abcdef123456', publicUrl: 'https://boss.example.com', active: 'blue', previous: null, images: { blue: 'sha256:' + 'a'.repeat(64) }, httpPort: 8080, bind: '127.0.0.1', admin: { org: 'Acme', name: 'Owner', email: 'owner@example.com' } };
    writeFileSync(join(path, 'deployment.json'), JSON.stringify(state));
    const env = 'NODE_ENV=production\nBOSS_COOKIE_SECURE=true\nBOSS_PUBLIC_URL=https://boss.example.com\nBOSS_DATABASE_URL=postgres://boss_api:fixture@postgres/boss\nBOSS_AUTH_DATABASE_URL=postgres://boss_auth_api:fixture@postgres/boss\n';
    writeFileSync(join(path, 'api.env'), env); writeFileSync(join(path, 'worker.env'), env);
    writeFileSync(join(path, 'nginx/default.conf'), renderGateway(state));
    const deploy = new Deployment(path, { wait: async () => {}, readinessAttempts: 1, run(file, args) {
      calls.push([file, ...args]);
      if (args[0] === 'image') return 'sha256:' + 'b'.repeat(64);
      if (args[0] === 'create') return 'artifact-fixture';
      if (args[0] === 'run') return '[{"id":"0001","checksum":"a"}]';
      if (args[0] === 'cp' && args[1].includes('/apps/web/dist')) { mkdirSync(args[2], { recursive: true }); writeFileSync(join(args[2], 'index.html'), '<html>fixture</html>'); }
      if (args[0] === 'cp' && args[1].endsWith('manifest.json')) writeFileSync(args[2], JSON.stringify({ version: '0.1.0', file: 'boss-ai-collector-0.1.0.tgz', sha256: createHash('sha256').update('fixture').digest('hex'), size: 7 }));
      if (args[0] === 'cp' && args[1].endsWith('.tgz')) writeFileSync(args[2], 'fixture');
      if (args.includes('psql')) return '1';
      if (args.includes('api_green') && args.includes('exec')) throw new Error('not ready');
      return '';
    } });
    await expect(deploy.up('boss-ai:next')).rejects.toThrow(/就绪/);
    expect(deploy.state().active).toBe('blue');
    expect(deploy.state().pending).toBeUndefined();
    expect(readFileSync(join(path, 'nginx/default.conf'), 'utf8')).toContain('api_blue');
    expect(calls.some(call => call.includes('up') && call.includes('worker_blue'))).toBe(true);
    expect(calls.some(call => call.includes('stop') && call.includes('api_blue'))).toBe(false);
  });

  it('resets active web-live pointer on successful blue-green switch and restores it on gateway failure', async () => {
    const setupFixture = (failGateway) => {
      const path = folder(); const calls = [];
      mkdirSync(join(path, 'nginx')); mkdirSync(join(path, 'public/releases'), { recursive: true });
      mkdirSync(join(path, 'public/web-live'), { recursive: true });
      const originalPointer = { releaseId: '11111111-1111-4111-8111-111111111111', releaseNo: 'WEB-20261212-100000-abcd', updatedAt: '2026-12-12T10:00:00.000Z' };
      writeFileSync(join(path, 'public/web-live/current.json'), JSON.stringify(originalPointer));
      const state = { version: 1, id: 'abcdef123456', publicUrl: 'https://boss.example.com', active: 'blue', previous: null, images: { blue: 'sha256:' + 'a'.repeat(64) }, httpPort: 8080, bind: '127.0.0.1', admin: { org: 'Acme', name: 'Owner', email: 'owner@example.com' } };
      writeFileSync(join(path, 'deployment.json'), JSON.stringify(state));
      const env = 'NODE_ENV=production\nBOSS_COOKIE_SECURE=true\nBOSS_PUBLIC_URL=https://boss.example.com\nBOSS_DATABASE_URL=postgres://boss_api:fixture@postgres/boss\nBOSS_AUTH_DATABASE_URL=postgres://boss_auth_api:fixture@postgres/boss\n';
      writeFileSync(join(path, 'api.env'), env); writeFileSync(join(path, 'worker.env'), env);
      writeFileSync(join(path, 'nginx/default.conf'), renderGateway(state));
      const deploy = new Deployment(path, {
        wait: async () => {},
        probe: async () => { if (failGateway) throw new Error('HTTPS 入口未就绪，保留原版本'); },
        run(file, args) {
          calls.push([file, ...args]);
          if (args[0] === 'image') return 'sha256:' + 'b'.repeat(64);
          if (args[0] === 'create') return 'artifact-fixture';
          if (args[0] === 'run') return '[{"id":"0001","checksum":"a"}]';
          if (args[0] === 'cp' && args[1].includes('/apps/web/dist')) { mkdirSync(args[2], { recursive: true }); writeFileSync(join(args[2], 'index.html'), '<html>fixture</html>'); }
          if (args[0] === 'cp' && args[1].endsWith('manifest.json')) writeFileSync(args[2], JSON.stringify({ version: '0.1.0', file: 'boss-ai-collector-0.1.0.tgz', sha256: createHash('sha256').update('fixture').digest('hex'), size: 7 }));
          if (args[0] === 'cp' && args[1].endsWith('.tgz')) writeFileSync(args[2], 'fixture');
          if (args.includes('psql')) return '1';
          if (args.includes('grep')) throw new Error('no shutting down worker');
          return '';
        },
      });
      return { path, calls, deploy, originalPointer };
    };

    const ok = setupFixture(false);
    await ok.deploy.up('boss-ai:next');
    const afterOk = JSON.parse(readFileSync(join(ok.path, 'public/web-live/current.json'), 'utf8'));
    expect(afterOk.releaseId).toBeNull();
    expect(afterOk.reason).toBe('fullstack_release');
    expect(ok.calls.some(call => call.includes('web:clear-active'))).toBe(true);

    const failed = setupFixture(true);
    await expect(failed.deploy.up('boss-ai:next')).rejects.toThrow(/入口未就绪/);
    const afterFail = JSON.parse(readFileSync(join(failed.path, 'public/web-live/current.json'), 'utf8'));
    expect(afterFail.releaseId).toBe(failed.originalPointer.releaseId);
  });
});
