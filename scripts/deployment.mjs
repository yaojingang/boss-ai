import { execFileSync } from 'node:child_process';
import { randomBytes, X509Certificate, createPrivateKey, createPublicKey, createHash } from 'node:crypto';
import { chownSync, closeSync, copyFileSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import https from 'node:https';
import { rootCertificates } from 'node:tls';
import { isIP } from 'node:net';

const root = fileURLToPath(new URL('../', import.meta.url));
const POSTGRES = 'postgres:18-alpine@sha256:10a5c69a83035ab5239f5620d708520e8b28f5aa1f2b20143e6024532edadfb5';
const delay = ms => new Promise(done => setTimeout(done, ms));
const secret = () => randomBytes(24).toString('base64url');
const atomic = (path, value, mode = 0o600) => { const temp = path + '.' + randomBytes(6).toString('hex') + '.tmp'; writeFileSync(temp, value, { mode, flag: 'wx' }); renameSync(temp, path); };
const envText = value => Object.entries(value).map(([key, entry]) => key + '=' + entry).join('\n') + '\n';
const parseEnv = path => Object.fromEntries(readFileSync(path, 'utf8').split('\n').filter(line => line && !line.startsWith('#')).map(line => { const at = line.indexOf('='); return [line.slice(0, at), line.slice(at + 1)]; }));

export function validatePublicUrl(value) {
  try { const url = new URL(value); if (url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash && url.pathname === '/') return url.origin; } catch { /* 统一配置错误。 */ }
  throw new Error('BOSS_PUBLIC_URL 必须为 HTTPS 站点地址');
}
export function validateImage(value) {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._/@:-]+$/.test(value) || !value.includes(':')) throw new Error('镜像必须带明确标签或摘要');
  return value;
}
export function renderGateway(state) {
  const url = new URL(validatePublicUrl(state.publicUrl)); const slot = state.active ?? 'blue';
  if (!['blue', 'green'].includes(slot)) throw new Error('发布槽位无效');
  const realIp = state.bind === '127.0.0.1'
    ? '  set_real_ip_from 127.0.0.1;\n  set_real_ip_from 172.16.0.0/12;\n  set_real_ip_from 192.168.0.0/16;\n  real_ip_header X-Real-IP;\n  real_ip_recursive on;\n'
    : '';
  return `# boss-slot ${slot}
server { listen 80; server_name _; return 308 ${url.origin}$request_uri; }
server {
  listen 443 ssl; server_name ${url.hostname};
  ssl_certificate /etc/nginx/tls/fullchain.pem;
  ssl_certificate_key /etc/nginx/tls/privkey.pem;
  ssl_protocols TLSv1.2 TLSv1.3;
  client_max_body_size 2m;
${realIp}  add_header Strict-Transport-Security "max-age=31536000" always;
  add_header X-Boss-Slot ${slot} always;
  resolver 127.0.0.11 valid=5s ipv6=off;
  set $boss_api http://api_${slot}:18600;
  root /srv/public/releases/${slot};
  proxy_set_header Host $host;
  proxy_set_header X-Forwarded-Proto https;
  proxy_set_header X-Forwarded-For $remote_addr;
  proxy_connect_timeout 5s;
  proxy_read_timeout 180s;
  limit_req_status 429;
  error_page 429 = @limited;
  location @limited { add_header Retry-After 60 always; add_header Strict-Transport-Security "max-age=31536000" always; return 429; }
  location = /v1/devices/pair { limit_req zone=pairing burst=3 nodelay; proxy_pass $boss_api; }
  location /v1/ { limit_req zone=collector burst=3 nodelay; proxy_pass $boss_api; }
  location = /api/admin/web-releases { client_max_body_size 20m; proxy_pass $boss_api; }
  location ~ ^/(api|hooks)/ { proxy_pass $boss_api; }
  location ~ ^/(healthz|readyz)$ { proxy_pass $boss_api; }
  location ~ ^/assets/(.+)$ { root /srv/public; try_files /web-live/assets/$1 /assets/$1 =404; add_header Strict-Transport-Security "max-age=31536000" always; add_header X-Boss-Slot ${slot} always; add_header Cache-Control "public, max-age=31536000, immutable" always; }
  location /downloads/ { alias /srv/public/releases/${slot}/downloads/; add_header Cache-Control no-store always; add_header Strict-Transport-Security "max-age=31536000" always; }
  location /help/ { try_files $uri $uri/ =404; }
  location ~ /\\. { deny all; }
  location / { proxy_pass $boss_api; }
}
`;
}

export class Deployment {
  constructor(directory, options = {}) {
    this.directory = resolve(directory); this.options = options;
    this.run = options.run ?? ((file, args, env) => {
      try { return execFileSync(file, args, { env: { ...process.env, ...env }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 32 * 1024 * 1024 }); }
      catch { throw new Error(`命令执行失败：${file} ${args[0] ?? ''}；请检查对应服务状态`); }
    });
    this.wait = options.wait ?? delay; this.log = options.log ?? (() => {});
  }
  state() {
    const file = join(this.directory, 'deployment.json');
    if (!existsSync(file)) throw new Error('部署目录尚未初始化');
    const state = JSON.parse(readFileSync(file, 'utf8'));
    if (state.version !== 1 || !/^[a-f0-9]{12}$/.test(state.id) || ![null, 'blue', 'green'].includes(state.active) || ![null, 'blue', 'green'].includes(state.previous)) throw new Error('部署记录无效');
    validatePublicUrl(state.publicUrl);
    for (const image of Object.values(state.images)) validateImage(image);
    return state;
  }
  save(state) { atomic(join(this.directory, 'deployment.json'), JSON.stringify(state, null, 2) + '\n'); }
  async locked(action) {
    const path = join(this.directory, 'deployment.lock'); let fd;
    try { fd = openSync(path, 'wx', 0o600); } catch { throw new Error('部署锁已占用，请检查上次操作后再处理 deployment.lock'); }
    try { writeFileSync(fd, JSON.stringify({ pid: process.pid, started: new Date().toISOString() })); return await action(); }
    finally { closeSync(fd); unlinkSync(path); }
  }
  compose(args, state = this.state(), image, slot) {
    const images = { ...state.images, ...(slot ? { [slot]: image } : {}) };
    const current = image ?? images[state.active] ?? Object.values(images)[0];
    if (!current) throw new Error('尚未指定部署镜像');
    const env = { BOSS_DEPLOY_PROJECT: 'boss-' + state.id, BOSS_DEPLOY_DIR: this.directory,
      BOSS_APP_IMAGE: current, BOSS_BLUE_IMAGE: images.blue ?? current, BOSS_GREEN_IMAGE: images.green ?? current,
      BOSS_BIND_ADDRESS: state.bind, BOSS_HTTP_PORT: String(state.httpPort), BOSS_HTTPS_PORT: new URL(state.publicUrl).port || '443' };
    return this.run('docker', ['compose', '-f', join(root, 'deploy/compose.production.yml'), ...args], env).trim();
  }
  validateEnvironment(state) {
    for (const name of ['api', 'worker']) {
      const env = parseEnv(join(this.directory, name + '.env'));
      if (env.NODE_ENV !== 'production' || env.BOSS_COOKIE_SECURE !== 'true' || env.BOSS_LOCAL_SESSION_PERSISTENCE === 'true' || env.BOSS_PUBLIC_URL !== state.publicUrl) throw new Error('生产安全配置无效：' + name + '.env');
      if (new URL(env.BOSS_DATABASE_URL).username !== 'boss_api' || (name === 'api' && new URL(env.BOSS_AUTH_DATABASE_URL).username !== 'boss_auth_api')) throw new Error('生产数据库必须使用受限运行时账号');
    }
  }
  ensureWebLiveDirs() {
    for (const name of ['web-live', 'web-live/releases', 'web-live/assets']) {
      const dir = join(this.directory, 'public', name);
      mkdirSync(dir, { recursive: true, mode: 0o755 });
      // 容器内 api_blue/api_green 以 USER node (UID 1000) 运行；宿主机以 root 初始化/升级时对齐属主。
      if (typeof process.getuid === 'function' && process.getuid() === 0) chownSync(dir, 1000, 1000);
    }
  }
  initialize(input) {
    const publicUrl = validatePublicUrl(input.publicUrl);
    if (existsSync(this.directory) && readdirSync(this.directory).length) throw new Error('初始化需要空部署目录');
    const cert = new X509Certificate(readFileSync(input.certificate)); const key = createPrivateKey(readFileSync(input.key));
    const url = new URL(publicUrl);
    if (!(isIP(url.hostname) ? cert.checkIP(url.hostname) : cert.checkHost(url.hostname)) || new Date(cert.validTo).getTime() <= Date.now() || !cert.publicKey.export({ type: 'spki', format: 'der' }).equals(createPublicKey(key).export({ type: 'spki', format: 'der' }))) throw new Error('HTTPS 证书、域名或私钥不匹配');
    const adminLogin = String(input.email ?? 'admin').trim() || 'admin';
    if (!/^([^\s@]+@[^\s@]+\.[^\s@]+|[A-Za-z0-9][A-Za-z0-9._-]{2,63})$/.test(adminLogin)) throw new Error('首管理员账号无效');
    const httpPort = Number(input.httpPort ?? 80); const bind = input.bind ?? '0.0.0.0';
    if (!Number.isInteger(httpPort) || httpPort < 1 || httpPort > 65535 || !['0.0.0.0', '127.0.0.1'].includes(bind)) throw new Error('监听地址或端口无效');
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    for (const name of ['tls', 'nginx', 'backups']) mkdirSync(join(this.directory, name), { mode: 0o700 });
    mkdirSync(join(this.directory, 'public/releases'), { recursive: true, mode: 0o755 });
    for (const name of ['downloads', 'assets']) mkdirSync(join(this.directory, 'public', name), { recursive: true, mode: 0o755 });
    this.ensureWebLiveDirs();
    writeFileSync(join(this.directory, 'tls/fullchain.pem'), readFileSync(input.certificate), { mode: 0o600 });
    writeFileSync(join(this.directory, 'tls/privkey.pem'), readFileSync(input.key), { mode: 0o600 });
    const owner = secret(); const api = secret(); const auth = secret(); const redis = secret(); const bootstrap = secret();
    writeFileSync(join(this.directory, 'postgres-password'), owner, { mode: 0o400 });
    writeFileSync(join(this.directory, 'redis-password'), redis, { mode: 0o444 });
    writeFileSync(join(this.directory, 'redis.conf'), `appendonly yes\nrequirepass ${redis}\n`, { mode: 0o444 });
    writeFileSync(join(this.directory, 'bootstrap-password'), bootstrap, { mode: 0o600 });
    const base = { NODE_ENV: 'production', BOSS_API_HOST: '0.0.0.0', BOSS_API_PORT: '18600', BOSS_COOKIE_SECURE: 'true', BOSS_LOCAL_SESSION_PERSISTENCE: 'false', BOSS_PUBLIC_URL: publicUrl, BOSS_DATABASE_URL: `postgres://boss_api:${api}@postgres:5432/boss`, BOSS_REDIS_URL: `redis://:${redis}@redis:6379` };
    writeFileSync(join(this.directory, 'api.env'), envText({ ...base, BOSS_AUTH_DATABASE_URL: `postgres://boss_auth_api:${auth}@postgres:5432/boss`, BOSS_WEB_LIVE_DIR: '/srv/web-live' }), { mode: 0o600 });
    writeFileSync(join(this.directory, 'worker.env'), envText(base), { mode: 0o600 });
    writeFileSync(join(this.directory, 'owner.env'), envText({ NODE_ENV: 'production', BOSS_MIGRATION_DATABASE_URL: `postgres://boss_migration_owner:${owner}@postgres:5432/boss`, BOSS_RUNTIME_DB_PASSWORD: api, BOSS_AUTH_DB_PASSWORD: auth, BOSS_BOOTSTRAP_PASSWORD: bootstrap }), { mode: 0o600 });
    const state = { version: 1, id: randomBytes(6).toString('hex'), publicUrl, bind, httpPort, active: null, previous: null, images: {}, admin: { org: input.org ?? '猎看科技', name: input.name ?? '管理员', email: adminLogin } };
    this.save(state); atomic(join(this.directory, 'nginx/default.conf'), renderGateway(state), 0o644);
    return state;
  }
  extract(image, slot) {
    const name = 'boss-artifacts-' + randomBytes(6).toString('hex');
    const releases = join(this.directory, 'public/releases'); mkdirSync(releases, { recursive: true, mode: 0o755 });
    const staging = join(releases, '.staging-' + randomBytes(8).toString('hex'));
    mkdirSync(join(staging, 'downloads'), { recursive: true, mode: 0o755 });
    this.run('docker', ['create', '--name', name, '--entrypoint', '/bin/true', image]);
    try {
      const regular = path => { if (!lstatSync(path).isFile()) throw new Error('镜像产物必须为普通文件'); };
      const walk = directory => {
        for (const file of readdirSync(directory)) { const path = join(directory, file); const stat = lstatSync(path); if (stat.isSymbolicLink()) throw new Error('镜像产物含符号链接'); if (stat.isDirectory()) walk(path); else regular(path); }
      };
      this.run('docker', ['cp', name + ':/app/apps/web/dist/.', staging]); walk(staging);
      if (!existsSync(join(staging, 'index.html')) || statSync(join(staging, 'index.html')).size === 0) throw new Error('镜像缺少网页构建产物');
      const manifestFile = join(staging, 'downloads/manifest.json');
      this.run('docker', ['cp', name + ':/app/collector-release/manifest.json', manifestFile]); regular(manifestFile);
      const manifest = JSON.parse(readFileSync(manifestFile, 'utf8'));
      if (!/^\d+\.\d+\.\d+$/.test(manifest.version) || manifest.file !== 'boss-ai-collector-' + manifest.version + '.tgz' || !/^[a-f0-9]{64}$/.test(manifest.sha256)) throw new Error('采集器清单无效');
      const archive = join(staging, 'downloads', manifest.file);
      this.run('docker', ['cp', name + ':/app/collector-release/' + manifest.file, archive]); regular(archive);
      if (createHash('sha256').update(readFileSync(archive)).digest('hex') !== manifest.sha256 || statSync(archive).size !== manifest.size) throw new Error('采集器安装包校验失败');
      const copyAssets = (source, target) => {
        mkdirSync(target, { recursive: true, mode: 0o755 });
        for (const file of readdirSync(source)) {
          const from = join(source, file); const to = join(target, file);
          if (lstatSync(from).isDirectory()) copyAssets(from, to);
          else if (existsSync(to)) { if (!readFileSync(from).equals(readFileSync(to))) throw new Error('静态资源文件名冲突'); }
          else copyFileSync(from, to);
        }
      };
      if (existsSync(join(staging, 'assets'))) copyAssets(join(staging, 'assets'), join(this.directory, 'public/assets'));
      const release = join(releases, slot);
      const retired = release + '.retired-' + randomBytes(6).toString('hex');
      if (existsSync(release)) renameSync(release, retired);
      renameSync(staging, release);
      if (existsSync(retired)) rmSync(retired, { recursive: true });
    } finally { try { this.run('docker', ['rm', name]); } finally { if (existsSync(staging)) rmSync(staging, { recursive: true }); } }
  }
  async ready(state, slot, image) {
    for (let index = 0; index < (this.options.readinessAttempts ?? 90); index++) {
      try { this.compose(['exec', '-T', 'api_' + slot, 'node', '-e', "fetch('http://127.0.0.1:18600/readyz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"], state, image, slot); return; }
      catch { await this.wait(1000); }
    }
    throw new Error('候选版本未就绪，保留原版本');
  }
  async gatewayReady(state, slot) {
    if (this.options.probe) return this.options.probe(state.publicUrl, slot);
    for (let index = 0; index < 15; index++) {
      try {
        const ok = await new Promise(resolveProbe => {
          const req = https.get(state.publicUrl + '/readyz', { agent: false, ca: [...rootCertificates, readFileSync(join(this.directory, 'tls/fullchain.pem'))], timeout: 3000 }, res => { res.resume(); resolveProbe(res.statusCode === 200 && res.headers['x-boss-slot'] === slot); });
          req.on('error', () => resolveProbe(false)); req.on('timeout', () => req.destroy());
        });
        if (ok) return;
      } catch { /* 等待新代理进程接管。 */ }
      await this.wait(1000);
    }
    throw new Error('HTTPS 入口未就绪，保留原版本');
  }
  async up(reference) { return this.locked(() => this.switchRelease(reference)); }
  async rollback() {
    return this.locked(async () => {
      const state = this.state();
      if (state.pending) {
        this.compose(['stop', '--timeout', '-1', 'api_' + state.pending.to, 'worker_' + state.pending.to], state, state.pending.image, state.pending.to);
        if (state.active) this.compose(['up', '-d', '--no-deps', 'api_' + state.active, 'worker_' + state.active], state);
        atomic(join(this.directory, 'nginx/default.conf'), renderGateway(state), 0o644);
        try { this.compose(['exec', '-T', 'gateway', 'nginx', '-s', 'reload'], state, state.pending.image); } catch { /* 首次部署未启动入口时无需重载。 */ }
        delete state.pending; this.save(state); return state;
      }
      if (!state.previous || !state.images[state.previous]) throw new Error('没有可回切的版本');
      return this.switchRelease(state.images[state.previous], state.previous);
    });
  }
  async switchRelease(reference, rollbackSlot) {
    validateImage(reference); const before = this.state();
    if (before.pending) throw new Error('存在未完成发布，请先执行 rollback');
    this.validateEnvironment(before);
    const image = this.run('docker', ['image', 'inspect', '--format', '{{.Id}}', reference]).trim();
    if (!/^sha256:[a-f0-9]{64}$/.test(image)) throw new Error('镜像摘要无效');
    if (before.active) {
      const readManifest = target => {
        const text = this.run('docker', ['run', '--rm', '--network', 'none', '--entrypoint', 'node', target, '--input-type=module', '-e',
          "import { MIGRATION_MANIFEST } from './dist/packages/database/src/version.js'; console.log(JSON.stringify(MIGRATION_MANIFEST))"]).trim();
        const manifest = JSON.parse(text);
        if (!Array.isArray(manifest) || manifest.length === 0) throw new Error('镜像迁移清单无效');
        return JSON.stringify(manifest);
      };
      if (readManifest(image) !== readManifest(before.images[before.active])) throw new Error('迁移清单不同，自动蓝绿发布和回切已拒绝；请安排维护发布');
    }
    const slot = rollbackSlot ?? (before.active === 'blue' ? 'green' : 'blue');
    this.save({ ...before, pending: { from: before.active, to: slot, image } });
    const pointerPath = join(this.directory, 'public/web-live/current.json');
    let previousWebLivePointer = null;
    let resetWebLive = false;
    try {
      this.log('Starting persistent database and Redis');
      this.compose(['up', '-d', '--wait', 'postgres', 'redis'], before, image, slot);
      if (!rollbackSlot) {
        this.compose(['run', '--rm', '-T', 'migrate'], before, image, slot);
        this.compose(['run', '--rm', '-T', 'migrate', 'npm', 'run', 'ops', '--', 'runtime:provision'], before, image, slot);
        const count = this.compose(['exec', '-T', 'postgres', 'psql', '-U', 'boss_migration_owner', '-d', 'boss', '-At', '-c', 'SELECT count(*) FROM boss.orgs'], before, image, slot);
        if (count === '0') this.compose(['run', '--rm', '-T', 'migrate', 'npm', 'run', 'ops', '--', 'auth:bootstrap', '--org', before.admin.org, '--name', before.admin.name, '--email', before.admin.email], before, image, slot);
      }
      this.extract(image, slot);
      this.ensureWebLiveDirs();
      this.compose(['up', '-d', '--no-deps', 'api_' + slot], before, image, slot);
      // 旧 Worker 完成当前任务后退出，新 Worker 随后接管同一队列。
      if (before.active) this.compose(['stop', '--timeout', '-1', 'worker_' + before.active], before, image, slot);
      this.compose(['exec', '-T', 'redis', 'sh', '-c', 'REDISCLI_AUTH="$(cat /run/secrets/redis-password)" redis-cli DEL boss:worker:heartbeat'], before, image, slot);
      this.compose(['up', '-d', '--no-deps', 'worker_' + slot], before, image, slot);
      await this.ready(before, slot, image);
      if (!rollbackSlot && existsSync(pointerPath)) {
        const rawPointer = readFileSync(pointerPath, 'utf8');
        try {
          const parsedPointer = JSON.parse(rawPointer);
          if (parsedPointer?.releaseId) {
            previousWebLivePointer = rawPointer;
            atomic(pointerPath, JSON.stringify({ releaseId: null, releaseNo: null, reason: 'fullstack_release', imageRevision: image, updatedAt: new Date().toISOString() }, null, 2) + '\n', 0o644);
            if (typeof process.getuid === 'function' && process.getuid() === 0) chownSync(pointerPath, 1000, 1000);
            resetWebLive = true;
          }
        } catch { /* 无效指针文件忽略 */ }
      }
      const next = { ...before, active: slot, previous: before.active, images: { ...before.images, [slot]: image } };
      atomic(join(this.directory, 'nginx/default.conf'), renderGateway(next), 0o644);
      this.compose(['up', '-d', '--no-deps', 'gateway'], next, image, slot);
      this.compose(['exec', '-T', 'gateway', 'nginx', '-t'], next);
      this.compose(['exec', '-T', 'gateway', 'nginx', '-s', 'reload'], next);
      await this.gatewayReady(next, slot);
      if (resetWebLive) {
        this.compose(['run', '--rm', '-T', 'migrate', 'npm', 'run', 'ops', '--', 'web:clear-active'], next, image, slot);
      }
      for (let index = 0; index < 185; index++) {
        try { this.compose(['exec', '-T', 'gateway', 'sh', '-c', "ps -o args | grep -q '[n]ginx: worker process is shutting down'"], next); }
        catch { break; }
        await this.wait(1000);
      }
      if (before.active) this.compose(['stop', '--timeout', '-1', 'api_' + before.active], next);
      this.compose(['up', '-d', '--no-deps', 'backup'], next);
      this.save(next); this.log('Release ready: ' + slot); return next;
    } catch (error) {
      if (resetWebLive && previousWebLivePointer !== null) {
        try {
          atomic(pointerPath, previousWebLivePointer, 0o644);
          if (typeof process.getuid === 'function' && process.getuid() === 0) chownSync(pointerPath, 1000, 1000);
        } catch { /* 尽力恢复发版前热更指针 */ }
      }
      try { this.compose(['stop', '--timeout', '-1', 'api_' + slot, 'worker_' + slot], before, image, slot); } catch { /* 尽力停止本次候选，保留持久服务。 */ }
      if (before.active) {
        this.compose(['up', '-d', '--no-deps', 'api_' + before.active, 'worker_' + before.active], before);
        atomic(join(this.directory, 'nginx/default.conf'), renderGateway(before), 0o644);
        this.compose(['exec', '-T', 'gateway', 'nginx', '-s', 'reload'], before);
      }
      this.save(before); throw error;
    }
  }
  backup() { return this.locked(async () => this.compose(['run', '--rm', '--no-deps', '-T', 'backup', '--once'])); }
  restoreCheck(file) {
    return this.locked(async () => {
      const path = resolve(file); const backups = resolve(this.directory, 'backups');
      if (dirname(path) !== backups || !/^boss-[a-zA-Z0-9-]+\.dump$/.test(basename(path)) || !statSync(path).isFile()) throw new Error('恢复演练只接受本部署的备份文件');
      const state = this.state(); const name = 'boss-restore-' + state.id + '-' + randomBytes(4).toString('hex'); const volume = name + '-data'; const start = Date.now();
      this.run('docker', ['volume', 'create', volume]);
      try {
        this.run('docker', ['run', '-d', '--name', name, '--network', 'none', '-e', 'POSTGRES_USER=boss_migration_owner', '-e', 'POSTGRES_DB=boss', '-e', 'POSTGRES_PASSWORD_FILE=/run/secrets/postgres-password', '-v', join(this.directory, 'postgres-password') + ':/run/secrets/postgres-password:ro', '-v', volume + ':/var/lib/postgresql', POSTGRES]);
        let ready = false;
        // 初始化阶段的临时 PostgreSQL 只监听 Unix 套接字，正式进程启动后才会接受 TCP 连接。
        for (let index = 0; index < 60; index++) {
          try {
            this.run('docker', ['exec', name, 'pg_isready', '-h', '127.0.0.1', '-U', 'boss_migration_owner', '-d', 'boss']);
            ready = true;
            break;
          } catch { await this.wait(1000); }
        }
        if (!ready) throw new Error('恢复演练数据库未就绪');
        this.run('docker', ['exec', name, 'psql', '-U', 'boss_migration_owner', '-d', 'boss', '-v', 'ON_ERROR_STOP=1', '-c', 'CREATE ROLE boss_runtime NOLOGIN; CREATE ROLE boss_auth_runtime NOLOGIN;']);
        this.run('docker', ['cp', path, name + ':/tmp/restore.dump']);
        this.run('docker', ['exec', name, 'pg_restore', '--exit-on-error', '--no-owner', '-U', 'boss_migration_owner', '-d', 'boss', '/tmp/restore.dump']);
        const counts = this.run('docker', ['exec', name, 'psql', '-U', 'boss_migration_owner', '-d', 'boss', '-At', '-c', "SELECT json_build_object('migrations',(SELECT count(*) FROM boss_meta.schema_migrations),'members',(SELECT count(*) FROM boss.members),'usageRows',(SELECT count(*) FROM boss.usage_daily))"]).trim();
        const report = { ...JSON.parse(counts), milliseconds: Date.now() - start };
        if (report.migrations < 1) throw new Error('恢复数据缺少迁移历史');
        return report;
      } finally {
        try { this.run('docker', ['rm', '-f', name]); } finally { this.run('docker', ['volume', 'rm', volume]); }
      }
    });
  }
}
