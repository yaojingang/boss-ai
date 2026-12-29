import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:net';
import https from 'node:https';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Deployment } from './deployment.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const run = (file, args, options = {}) => {
  try { return execFileSync(file, args, { cwd: root, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], maxBuffer: 32 * 1024 * 1024, ...options }); }
  catch { throw new Error('Local acceptance command failed: ' + file + ' ' + (args[0] ?? '')); }
};
const sleep = ms => new Promise(done => setTimeout(done, ms));
const freePort = () => new Promise((done, reject) => { const server = createServer(); server.on('error', reject); server.listen(0, '127.0.0.1', () => { const port = server.address().port; server.close(() => done(port)); }); });

export async function runDeploymentAcceptance({ image } = {}) {
  assert.equal(process.versions.node.split('.')[0], '24', 'Deployment acceptance requires Node.js 24');
  const endpoint = JSON.parse(run('docker', ['context', 'inspect']))[0].Endpoints.docker.Host;
  assert.ok(/^(unix:|npipe:|tcp:\/\/(127\.0\.0\.1|localhost):)/.test(endpoint), 'Acceptance requires a local Docker daemon');
  const started = Date.now(); const id = Date.now() + '-' + randomBytes(3).toString('hex');
  const directory = join(root, '.local/dev', 'd1-' + id); mkdirSync(directory, { recursive: true, mode: 0o700 });
  const cert = join(directory, 'certificate.pem'); const key = join(directory, 'private-key.pem');
  run('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '2', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1']); chmodSync(key, 0o600);
  image ??= 'boss-ai:d1-test-' + id;
  if (!arguments[0]?.image) run('docker', ['build', '--tag', image, '.']);
  const httpPort = await freePort(); const port = await freePort(); const publicUrl = 'https://127.0.0.1:' + port;
  process.stdout.write('[D1] Acceptance workspace: ' + directory + '\n');
  const stack = join(directory, 'stack'); const deploy = new Deployment(stack, { log: value => process.stdout.write('[D1] ' + value + '\n') });
  deploy.initialize({ publicUrl, bind: '127.0.0.1', httpPort, certificate: cert, key, email: 'owner@example.test', org: 'Acme local acceptance', name: 'Owner' });
  const candidate = 'boss-ai:d1-candidate-' + id;
  run('docker', ['build', '--tag', candidate, '-'], { input: 'FROM ' + image + '\nLABEL org.opencontainers.image.revision=d1-candidate-' + id + '\n' });
  const request = (path, { method = 'GET', body, auth, bearer } = {}) => new Promise((done, reject) => {
    const data = body === undefined ? null : JSON.stringify(body);
    const req = https.request(publicUrl + path, { method, ca: readFileSync(cert), agent: false, timeout: 15_000, headers: {
      ...(data ? { 'content-type': 'application/json' } : {}), ...(bearer ? { authorization: 'Bearer ' + bearer } : {}), ...(auth ? { cookie: auth.cookie, 'x-csrf-token': auth.csrf, origin: publicUrl } : {}),
    } }, res => {
      const chunks = []; res.on('data', chunk => chunks.push(chunk)); res.on('end', () => { const bytes = Buffer.concat(chunks); let json; try { json = JSON.parse(bytes.toString()); } catch { /* 安装包和网页保留字节。 */ } done({ status: res.statusCode, headers: res.headers, bytes, json }); });
    });
    req.on('error', reject); req.on('timeout', () => req.destroy(new Error('Local HTTPS request timed out'))); req.end(data);
  });
  const login = async (email, password) => {
    const response = await request('/api/auth/login', { method: 'POST', body: { email, password } });
    assert.equal(response.status, 200, 'HTTPS sign-in failed');
    const cookies = response.headers['set-cookie']; assert.ok(cookies?.length === 2 && cookies.every(value => value.includes('Secure')), 'Secure cookies required');
    const values = cookies.map(value => value.split(';')[0]);
    return { cookie: values.join('; '), csrf: values.find(value => value.startsWith('__Host-boss_csrf=')).split('=')[1], profile: response.json };
  };
  const report = { https: false, members: 0, memberSetupMs: [], collectorUpgradePreservesPairing: false, nativeMacAutostart: false, edgeDownload: false, switchAndRollback: false, restore: null };
  const profiles = []; let browser; let nativeProfile;
  try {
    process.stdout.write('[D1] Starting isolated production stack\n'); await deploy.up(image);
    assert.equal((await request('/readyz')).status, 200);
    assert.equal((await request('/api/me')).status, 401);
    assert.equal((await request('/v1/sessions', { method: 'POST', body: { sessions: [] } })).status, 401);
    assert.equal((await request('/.env')).status, 403);
    assert.equal((await request('/help/index.html')).status,200);
    assert.equal((await request('/help/missing.html')).status,404);
    const ready = await request('/readyz'); assert.equal(ready.headers['x-boss-slot'], 'blue'); assert.ok(ready.headers['strict-transport-security']);
    const adminPassword = readFileSync(join(stack, 'bootstrap-password'), 'utf8');
    const owner = await login('owner@example.test', adminPassword);
    assert.equal((await request('/api/auth/login', { method: 'POST', body: { email: 'admin', password: 'admin' } })).status, 401);
    const staffPassword = randomBytes(18).toString('base64url');
    const created = await request('/api/members', { method: 'POST', auth: owner, body: { kind: 'human', name: 'Staff', email: 'staff@example.test', password: staffPassword } });
    assert.equal(created.status, 201, 'Member creation failed');
    const staff = await login('staff@example.test', staffPassword);
    const models = await request('/api/value-models', { auth: owner });
    assert.equal(models.status, 200); assert.equal(models.json.active.version, 'v1');
    const modelInput = { baseVersion: 'v1', weights: models.json.active.weights, gradeBands: models.json.active.gradeBands, focusProjects: ['Acme'] };
    assert.equal((await request('/api/value-models', { method: 'POST', auth: staff, body: modelInput })).status, 403);
    const published = await request('/api/value-models', { method: 'POST', auth: owner, body: modelInput });
    assert.equal(published.status, 201); assert.equal(published.json.version, 'v2');
    assert.equal((await request('/api/value-models/v1/activate', { method: 'POST', auth: owner, body: { baseVersion: 'v2' } })).status, 200);
    const reassessments = await request('/api/value-models/reassessments', { auth: owner });
    assert.equal(reassessments.status, 200); assert.equal(reassessments.json.modelAvailable, false); assert.deepEqual(reassessments.json.runs, []);
    assert.equal((await request('/api/value-models/reassessments', { auth: staff })).status, 403);
    const range = { from: reassessments.json.today, to: reassessments.json.today, baseVersion: 'v1' };
    assert.equal((await request('/api/value-models/reassessments', { method: 'POST', auth: staff, body: range })).status, 403);
    assert.equal((await request('/api/value-models/reassessments', { method: 'POST', auth: owner, body: range })).status, 409);
    assert.deepEqual((await request('/api/value-models/reassessments', { auth: owner })).json.runs, []);
    report.unconfiguredReassessment = true;
    const priceView=await request('/api/price-books',{auth:owner});assert.equal(priceView.status,200);assert.deepEqual(priceView.json.versions,[]);
    const priceInput={baseVersion:0,effectiveFrom:priceView.json.today,items:[{modelPattern:'*',input:1000,output:2000,cacheRead:100,cacheWrite:500}]};
    assert.equal((await request('/api/price-books',{method:'POST',auth:staff,body:priceInput})).status,403);
    assert.equal((await request('/api/price-books',{method:'POST',auth:owner,body:priceInput})).json.version,1);
    assert.equal((await request('/api/price-books',{method:'POST',auth:owner,body:priceInput})).status,409);
    report.priceVersion=true;
    assert.equal((await request('/api/collector?memberId=' + owner.profile.member.id, { auth: staff })).status, 404);
    const manifest = (await request('/downloads/manifest.json')).json;
    assert.ok(manifest?.file && manifest?.sha256, 'Missing distribution manifest');
    const packageResponse = await request('/downloads/' + manifest.file);
    assert.equal(createHash('sha256').update(packageResponse.bytes).digest('hex'), manifest.sha256);
    const collectorArchive=join(directory,'collector.tgz');writeFileSync(collectorArchive,packageResponse.bytes);
    const packageFiles=run('tar',['-tzf',collectorArchive]);
    for(const file of ['package/LICENSE','package/NOTICE','package/README.md'])assert.ok(packageFiles.includes(file),'Missing collector attribution file');
    report.https = true;
    for (const [index, auth] of [owner, staff].entries()) {
      const home = join(directory, 'member-' + index); const config = join(home, 'config'); const selected = join(home, 'Project'); mkdirSync(selected, { recursive: true });
      const env = { ...process.env, HOME: home, BOSS_COLLECTOR_HOME: config, BOSS_COLLECTOR_SOURCE_HOME: home, BOSS_COLLECTOR_TOKEN_STORE: 'file', NODE_EXTRA_CA_CERTS: cert, npm_config_cache: join(directory, 'npm-cache') };
      const install = join(home, 'installed');
      const startedMember = Date.now();
      run('npm', ['install', '--prefix', install, '--ignore-scripts', '--no-audit', '--no-fund', publicUrl + '/downloads/' + manifest.file], { env });
      const cli = join(install, 'node_modules/@boss-ai/collector/dist/apps/collector/src/cli.js');
      const command = (...args) => run(process.execPath, [cli, ...args], { env });
      const pairing = await request('/api/devices/pairing-codes', { method: 'POST', auth });
      assert.equal(pairing.status, 201);
      command('pair', pairing.json.code, '--server', publicUrl); command('projects', 'add', selected);
      const day = join(home, '.codex/sessions', new Date().toISOString().slice(0, 10).replaceAll('-', '/')); mkdirSync(day, { recursive: true });
      const timestamp = new Date().toISOString(); const count = (index + 1) * 1000;
      writeFileSync(join(day, 'session.jsonl'), [
        { type: 'session_meta', timestamp, payload: { id: 'd1-session-' + index, cwd: selected, source: 'vscode' } },
        { type: 'response_item', timestamp, payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Local acceptance work' }] } },
        { type: 'event_msg', timestamp, payload: { type: 'token_count', info: { total_token_usage: { total_tokens: count, input_tokens: count, output_tokens: 0, cached_input_tokens: 0 }, last_token_usage: { total_tokens: count, input_tokens: count, output_tokens: 0, cached_input_tokens: 0 } } } },
      ].map(value => JSON.stringify(value)).join('\n') + '\n');
      assert.match(command('sync'), /已上传会话 1/);
      assert.ok(Date.now() - startedMember < 600_000, 'Member setup exceeded ten minutes');
      report.memberSetupMs.push(Date.now() - startedMember);
      const beforeConfig = readFileSync(join(config, 'config.json')); const beforeToken = readFileSync(join(config, 'token'));
      run('npm', ['install', '--prefix', install, '--ignore-scripts', '--no-audit', '--no-fund', publicUrl + '/downloads/' + manifest.file], { env });
      assert.ok(readFileSync(join(config, 'config.json')).equals(beforeConfig) && readFileSync(join(config, 'token')).equals(beforeToken), 'Upgrade changed pairing');
      command('skill', 'install', 'codex'); command('skill', 'install', 'claude');
      assert.ok(existsSync(join(home, '.agents/skills/boss-collector/SKILL.md')));
      profiles.push({ home, config, command, env });
    }
    const dashboard = (await request('/api/dashboard?days=7', { auth: owner })).json;
    assert.equal(dashboard.members.filter(member => member.totals.total > 0).length, 2);
    assert.equal(dashboard.price.sample,false);
    assert.equal(dashboard.totals.total, 3000); report.members = 2; report.collectorUpgradePreservesPairing = true;
    const businessSource=await request('/api/sources',{method:'POST',auth:owner,body:{kind:'system',name:'Acme usage'}});assert.equal(businessSource.status,201);
    const businessKey=await request('/api/sources/'+businessSource.json.id+'/keys',{method:'POST',auth:owner,body:{scopes:['usage:write'],allowedMemberIds:[owner.profile.member.id]}});assert.equal(businessKey.status,201);
    const businessInput={usage:[{member:'owner@example.test',externalId:'deployment-call-1',project:'Acme API',model:'model-a',occurredAt:new Date().toISOString(),input:1000,output:0}]};
    const business=await request('/v1/usage',{method:'POST',bearer:businessKey.json.token,body:businessInput});assert.equal(business.status,200);assert.equal(business.json.results[0].status,'accepted');
    assert.equal((await request('/v1/usage',{method:'POST',bearer:businessKey.json.token,body:businessInput})).json.results[0].status,'duplicate');
    const businessUsage=await request('/api/usage?days=7&tool=api',{auth:owner});assert.equal(businessUsage.json.totals.total,1000);assert.equal(businessUsage.json.totals.cost,1);report.systemUsage=true;

    assert.equal((await request('/v1/sessions', { method: 'POST', body: { content: 'x'.repeat(2 * 1024 * 1024) } })).status, 413, 'HTTPS proxy must enforce the upload limit');
    const limited = await Promise.all(Array.from({ length: 6 }, () => request('/v1/devices/pair', { method: 'POST', body: {} })));
    const rejected = limited.find(response => response.status === 429);
    assert.ok(rejected?.headers['retry-after'] && rejected.headers['strict-transport-security'], 'Proxy rate limits must report retry timing over HTTPS');
    if (process.platform === 'darwin') {
      nativeProfile = profiles[0]; nativeProfile.command('projects', 'clear'); nativeProfile.command('start', '--every', '1m');
      let logged = false;
      for (let attempt = 0; attempt < 200; attempt++) { if (existsSync(join(nativeProfile.config, 'automation.log')) && readFileSync(join(nativeProfile.config, 'automation.log'), 'utf8').includes('会话 0')) { logged = true; break; } await sleep(100); }
      assert.ok(logged, 'LaunchAgent did not execute the installed collector');
      assert.match(nativeProfile.command('status'), /登录后自启：已启用/);
      nativeProfile.command('stop');
      assert.ok(!existsSync(join(nativeProfile.config, 'autostart.json')), 'LaunchAgent registration remained after stop');
      report.nativeMacAutostart = true;
    }
    const { chromium } = await import('@playwright/test');
    browser = await chromium.launch({ channel: 'msedge', headless: true });
    const context = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1440, height: 1000 }, acceptDownloads: true });
    const page = await context.newPage(); await page.goto(publicUrl);
    try { await page.getByLabel('账号').fill('owner@example.test'); await page.getByLabel('密码').fill(adminPassword); await page.getByRole('button', { name: '登录', exact: true }).click(); }
    catch { throw new Error('Edge HTTPS sign-in failed'); }
    try { await page.getByRole('button', { name: '刷新数据', exact: true }).click(); await page.getByRole('status').filter({ hasText: '数据已刷新' }).waitFor({ timeout: 5000 }); }
    catch { throw new Error('Edge remote dashboard refresh failed'); }
    await page.getByRole('navigation', { name: '主导航' }).getByRole('link', { name: '本机采集', exact: true }).click();
    const downloadEvent = page.waitForEvent('download'); await page.getByRole('link', { name: '下载安装包' }).click(); const download = await downloadEvent;
    const downloaded = await download.path(); assert.equal(createHash('sha256').update(readFileSync(downloaded)).digest('hex'), manifest.sha256);
    await page.setViewportSize({ width: 375, height: 812 });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'Collector page overflows mobile viewport');
    report.edgeDownload = true; await browser.close(); browser = null;
    const databaseContainer = deploy.compose(['ps', '-q', 'postgres']);
    process.stdout.write('[D1] Switching to candidate and rolling back\n');
    await deploy.up(candidate); assert.equal((await request('/readyz')).headers['x-boss-slot'], 'green');
    await deploy.rollback(); assert.equal((await request('/readyz')).headers['x-boss-slot'], 'blue');
    assert.equal(deploy.compose(['ps', '-q', 'postgres']), databaseContainer, 'Persistent database was replaced');
    assert.equal((await request('/api/dashboard?days=7', { auth: owner })).json.totals.total, 4000);
    report.switchAndRollback = true;
    process.stdout.write('[D1] Creating and restoring a full database backup\n');
    await deploy.backup(); const backups = readdirSync(join(stack, 'backups')).filter(name => name.endsWith('.dump')).sort();
    assert.ok(backups.length > 0);
    report.restore = await deploy.restoreCheck(join(stack, 'backups', backups.at(-1)));
    assert.equal(report.restore.members, 2); assert.ok(report.restore.usageRows >= 2 && report.restore.migrations === readdirSync(join(root, 'packages/database/migrations')).filter(name => name.endsWith('.sql')).length);
    const roles = JSON.parse(deploy.compose(['exec', '-T', 'postgres', 'psql', '-U', 'boss_migration_owner', '-d', 'boss', '-At', '-c', "SELECT json_agg(json_build_object('name',rolname,'superuser',rolsuper,'bypass',rolbypassrls)) FROM pg_roles WHERE rolname IN ('boss_api','boss_auth_api')"]));
    assert.ok(roles.length === 2 && roles.every(role => !role.superuser && !role.bypass), 'Unsafe runtime database role');
    report.milliseconds = Date.now() - started;
    writeFileSync(join(directory, 'acceptance.json'), JSON.stringify(report, null, 2) + '\n');
    process.stdout.write('[D1] Acceptance passed: ' + JSON.stringify(report) + '\n');
    return report;
  } finally {
    if (browser) await browser.close();
    if (nativeProfile) { try { nativeProfile.command('stop'); } catch { /* 主验收错误仍需清理本次任务。 */ } }
    try { deploy.compose(['down', '--volumes', '--remove-orphans', '--timeout', '5'], deploy.state(), image, 'blue'); }
    finally { run('docker', ['image', 'rm', candidate]); }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { await runDeploymentAcceptance({ image: process.env.BOSS_D1_TEST_IMAGE }); }
  catch (error) { process.stderr.write('D1 acceptance failed: ' + (error instanceof Error ? error.message : 'unknown error') + '\n'); process.exitCode = 1; }
}
