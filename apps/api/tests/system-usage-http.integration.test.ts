import { LiekanService } from '../../../packages/integrations/src/liekan/service.js';
import { EvidenceService } from '../../../packages/work/src/evidence.js';
import { OverviewService } from '../../../packages/analytics/src/overview.js';
import type { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { chromium, expect as edgeExpect } from '@playwright/test';
import { createServer } from 'vite';
import { resolve } from 'node:path';
import { mkdirSync } from 'node:fs';
import { AuthService } from '../../../packages/authn/src/auth-service.js';
import { ApiKeyCredentials } from '../../../packages/authn/src/api-keys.js';
import { MemberService } from '../../../packages/iam/src/members.js';
import { SourceService } from '../../../packages/ingest/src/sources.js';
import { SystemUsageService } from '../../../packages/ingest/src/system-usage.js';
import { UsageService } from '../../../packages/ingest/src/usage.js';
import { IngestService } from '../../../packages/ingest/src/ingest.js';
import { DeviceService } from '../../../packages/ingest/src/devices.js';
import { DeviceCredentials } from '../../../packages/authn/src/devices.js';
import { DashboardService } from '../../../packages/analytics/src/dashboard.js';
import { DigestService } from '../../../packages/work/src/digests.js';
import { DigestPipeline } from '../../../packages/work/src/pipeline.js';
import { lockWorkDate, requestWorkRefresh } from '../../../packages/work/src/reports.js';
import { startTestDatabase, type TestDatabase } from '../../../packages/database/tests/postgres.js';
import { createApplication } from '../src/application.js';
import { MemoryRateLimiter } from '../src/http/rate-limit.js';
import { Browser } from './browser.js';
let db: TestDatabase; let app: INestApplication; let base: string; let staffId: string; let source: string; let key: string;
const now = () => new Date('2026-11-13T08:00:00Z');
const admin = new Browser(() => base); const staff = new Browser(() => base);
const call = (externalId = 'call-1') => ({ member: 'staff@example.test', externalId, project: 'Acme', model: 'model-a', occurredAt: '2026-11-13T01:15:00Z', input: 1_000_000, output: 0 });
async function send(token?: string, body: unknown = { usage: [call()] }) {
  const response = await fetch(base + '/v1/usage', { method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) }, body: JSON.stringify(body) });
  return { status: response.status, headers: response.headers, body: await response.json() };
}
beforeAll(async () => {
  db = await startTestDatabase(); const auth = new AuthService(db.auth); const members = new MemberService(db.runtime, auth);
  const org = (await db.owner.query("INSERT INTO boss.orgs(name) VALUES('Acme API') RETURNING id")).rows[0].id;
  for (const name of ['admin', 'staff']) {
    const id = (await db.owner.query("INSERT INTO boss.members(org_id,kind,name,email) VALUES($1,'human',$2,$3) RETURNING id", [org, name, name + '@example.test'])).rows[0].id;
    await auth.setPassword({ orgId: org, memberId: id, email: name + '@example.test' }, 'fixture password 1');
    if (name === 'staff') staffId = id;
    else await db.owner.query("INSERT INTO boss.grants(org_id,member_id,role_code,scope_kind) VALUES($1,$2,'system_admin','org'),($1,$2,'boss','org')", [org, id]);
  }
  const sources = new SourceService(db.runtime, new ApiKeyCredentials(db.auth)); const pipeline = new DigestPipeline(db.runtime, null, { now });
  app = await createApplication({ auth, members, sources, liekan:new LiekanService(db.runtime,null,sources,new EvidenceService(db.runtime),now), systemUsage: new SystemUsageService(db.runtime, { lock:lockWorkDate, request: requestWorkRefresh }, now), devices: new DeviceService(db.runtime, new DeviceCredentials(db.auth)), ingest: new IngestService(db.runtime), usage: new UsageService(db.runtime, now), overview:new OverviewService(db.runtime,now), dashboard: new DashboardService(db.runtime, now), digests: new DigestService(db.runtime, pipeline, now), cookieSecure: false, limiter: new MemoryRateLimiter(), probes: { database: async () => 'ok', redis: async () => 'ok', worker: async () => 'ok' } });
  await app.listen(0, '127.0.0.1'); base = 'http://127.0.0.1:' + (app.getHttpServer().address() as { port: number }).port;
  await admin.login('admin@example.test', 'fixture password 1'); await staff.login('staff@example.test', 'fixture password 1');
  source = (await admin.request('POST', '/api/sources', { kind: 'system', name: 'Acme calls' })).body.id;
});
afterAll(async () => { await app?.close(); await db?.close(); });
it('issues a usage-only key through protected management and authenticates machine requests', async () => {
  const body = { scopes: ['usage:write'], allowedMemberIds: [staffId] };
  expect((await staff.request('POST', `/api/sources/${source}/keys`, body)).status).toBe(403);
  expect((await admin.request('POST', `/api/sources/${source}/keys`, body, { csrf: false })).status).toBe(403);
  const issued = await admin.request('POST', `/api/sources/${source}/keys`, body); expect(issued.status).toBe(201); key = issued.body.token;
  expect((await send()).status).toBe(401); expect((await send('invalid')).status).toBe(401);
  expect((await new Browser(() => base).request('POST', '/v1/usage', { usage: [call()] })).status).toBe(401);
  expect((await send(key)).body).toEqual({ results: [{ index: 0, status: 'accepted' }] });
  expect((await send(key)).body.results[0].status).toBe('duplicate');
  expect((await staff.request('GET', '/api/usage?days=7&tool=api')).body.totals).toMatchObject({ total: 1_000_000, cost: 1500 });
});
it('enforces scope, batch limits and per-item permission without accepting forged source metadata', async () => {
  const limited = (await admin.request('POST', `/api/sources/${source}/keys`, { scopes: ['events:write'], allowedMemberIds: [staffId] })).body.token;
  expect((await send(limited)).status).toBe(403);
  for (const body of [{ usage: [] }, { usage: Array(501).fill(call()) }, { usage: [call()], orgId: 'forged' }]) expect((await send(key, body)).status).toBe(422);
  const result = await send(key, { usage: [{ ...call('forged'), source: 'forged' }, { ...call('wrong'), member: 'admin@example.test' }, call('second')] });
  expect(result.status).toBe(200); expect(result.body.results.map((row: { status: string }) => row.status)).toEqual(['rejected', 'rejected', 'accepted']);
});
it('keeps device ingestion working and rejects API tool spoofing by devices', async () => {
  const code = (await staff.request('POST', '/api/devices/pairing-codes', {})).body.code;
  const pair = await fetch(base + '/v1/devices/pair', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code, name: 'Fixture', platform: 'darwin' }) });
  const paired = await pair.json();
  const result = await send(paired.token, { usage: [{ tool: 'api', sessionExternalId: 'fake', model: 'model-a', bucketStart: '2026-11-13T01:00:00Z', input: 1, output: 0, cacheRead: 0, cacheWrite: 0 }] });
  expect(result.status).toBe(200); expect(result.body.results[0].status).toBe('rejected');
});
it('shows real usage and permits a usage-only key from Edge at desktop and narrow widths', async () => {
  const web = await createServer({ configFile: resolve('apps/web/vite.config.ts'), server: { port: 0, proxy: { '^/(api|v1|readyz|healthz)(/|$)': { target: base } } } });
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  try {
    await web.listen(); const url = 'http://127.0.0.1:' + (web.httpServer!.address() as { port: number }).port;
    browser = await chromium.launch({ channel: 'msedge' }); const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    page.setDefaultTimeout(5000);
    await page.goto(url + '/systems'); await page.getByLabel('账号').fill('admin@example.test'); await page.getByLabel('密码').fill('fixture password 1'); await page.getByRole('button', { name: '登录', exact: true }).click();
    await page.getByRole('button', { name: '配置 Acme calls' }).click(); await page.getByLabel('接口权限', { exact: false }).fill('usage:write'); await page.getByLabel('staff · staff@example.test').check(); await page.getByRole('button', { name: '生成密钥' }).click();
    await edgeExpect(page.getByLabel('密钥仅显示一次，请立即保存')).toBeVisible(); await page.getByRole('button', { name: '已保存密钥' }).click();
    const section = page.getByRole('heading', { name: '上报 Token 用量', exact: true }).locator('../..'); await edgeExpect(section).toContainText('externalId'); await edgeExpect(section).toContainText('usage:write');
    mkdirSync('.local/system-usage', { recursive: true }); await page.evaluate(()=>window.scrollTo(0,0)); await page.screenshot({ path: '.local/system-usage/systems-desktop.png', fullPage: true });
    const employeePage=await browser.newPage({viewport:{width:1440,height:1000}});employeePage.setDefaultTimeout(5000);await employeePage.goto(url+'/usage');await employeePage.getByLabel('账号').fill('staff@example.test');await employeePage.getByLabel('密码').fill('fixture password 1');await employeePage.getByRole('button',{name:'登录',exact:true}).click();
    await employeePage.getByRole('button', { name: '业务系统', exact: true }).click(); await edgeExpect(employeePage.getByRole('cell', { name: '业务系统', exact: true }).first()).toBeVisible();await employeePage.evaluate(()=>window.scrollTo(0,0));await employeePage.screenshot({path:'.local/system-usage/usage-desktop.png',fullPage:true});
    const mobile = await browser.newPage({ viewport: { width: 320, height: 900 } }); await mobile.context().addCookies(await page.context().cookies());
    for (const path of ['/systems', '/usage', '/dashboard', '/overview', '/digest?member=' + staffId]) { await mobile.goto(url + path); await edgeExpect(mobile.getByRole('heading', { level: 1 })).toBeVisible(); expect(await mobile.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true); }
    await mobile.goto(url + '/systems'); await edgeExpect(mobile.getByRole('button',{name:'配置 Acme calls'})).toBeVisible();await edgeExpect(mobile.getByRole('heading',{name:'上报 Token 用量',exact:true})).toBeVisible(); await mobile.evaluate(()=>window.scrollTo(0,0)); await mobile.screenshot({ path: '.local/system-usage/systems-mobile.png', fullPage: true });
  } finally { await browser?.close(); await web.close(); }
});
it('shares the existing key request quota and rejects revoked keys', async () => {
  const issued = await admin.request('POST', `/api/sources/${source}/keys`, { scopes: ['usage:write','events:write'], allowedMemberIds: [staffId] });
  let result = await send(issued.body.token, { usage: [{ invalid: true }] });
  for (let i = 1; i < 60; i++) { expect(result.status).toBe(200); result = await send(issued.body.token, { usage: [{ invalid: true }] }); }
  expect(result.status).toBe(200);
  for(let i=0;i<60;i++){const event=await fetch(base+'/v1/events',{method:'POST',headers:{'content-type':'application/json',authorization:'Bearer '+issued.body.token,'idempotency-key':'shared-quota-event'},body:JSON.stringify({member:'staff@example.test',occurred_at:'2026-11-13T01:15:00Z',project:'Acme',title:'Actual output',action:'report.created'})});expect(event.status).toBe(200);}
  const throttled = await send(issued.body.token); expect(throttled.status).toBe(429); expect(Number(throttled.headers.get('retry-after'))).toBeGreaterThan(0);
  expect((await admin.request('DELETE', '/api/keys/' + issued.body.id)).status).toBe(204); expect((await send(issued.body.token)).status).toBe(401);
});
