import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import type { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chromium, expect as browserExpect } from '@playwright/test';
import { createServer } from 'vite';
import { AuthService } from '../../../packages/authn/src/auth-service.js';
import { startTestDatabase, type TestDatabase } from '../../../packages/database/tests/postgres.js';
import type { Actor } from '../../../packages/authz/src/index.js';
import type { OkrSnapshot } from '../../../packages/contracts/src/okr.js';
import { MemberService } from '../../../packages/iam/src/members.js';
import { readOkrDirectory } from '../../../packages/iam/src/okr-directory.js';
import { readOkrWork } from '../../../packages/work/src/okr-work.js';
import { OkrService } from '../../../packages/okr/src/service.js';
import { createApplication } from '../src/application.js';
import { Browser } from './browser.js';
let db: TestDatabase, app: INestApplication, base: string, org: string, department: string, bossId: string, staffId: string, objectiveId: string, krId: string, projectId: string, taskId: string, workId: string;
const password = randomBytes(24).toString('base64url');
const boss = new Browser(() => base), staff = new Browser(() => base), admin = new Browser(() => base);
const state = async (): Promise<OkrSnapshot> => (await boss.request('GET', '/api/okr/state?period=2026%20Q4')).body;
beforeAll(async () => {
    db = await startTestDatabase();
    const auth = new AuthService(db.auth), members = new MemberService(db.runtime, auth);
    org = (await db.owner.query<{
        id: string;
    }>("INSERT INTO boss.orgs(name) VALUES('猎看科技验收') RETURNING id")).rows[0]!.id;
    department = (await db.owner.query<{
        id: string;
    }>("INSERT INTO boss.departments(org_id,name) VALUES($1,'运营部') RETURNING id", [org])).rows[0]!.id;
    for (const name of ['boss', 'staff', 'admin']) {
        const id = (await db.owner.query<{
            id: string;
        }>("INSERT INTO boss.members(org_id,kind,name,email,department_id) VALUES($1,'human',$2,$3,$4) RETURNING id", [org, name, `${name}@okr.example`, department])).rows[0]!.id;
        if (name === 'boss')
            bossId = id;
        if (name === 'staff')
            staffId = id;
        if (name !== 'staff')
            await db.owner.query("INSERT INTO boss.grants(org_id,member_id,role_code,scope_kind) VALUES($1,$2,$3,'org')", [org, id, name === 'boss' ? 'boss' : 'system_admin']);
        await auth.setPassword({ orgId: org, memberId: id, email: `${name}@okr.example` }, password);
    }
    const okr = new OkrService(db.runtime, { directory: readOkrDirectory, work: readOkrWork }, () => new Date('2026-11-14T04:00:00Z'));
    const actor: Actor = { orgId: org, memberId: bossId, departmentId: department, grants: [{ role: 'boss', scope: { kind: 'org' } }] };
    objectiveId = (await okr.createObjective(actor, { requestId: randomUUID(), title: 'HTTP 验收目标', level: 'company', departmentId: null, ownerId: bossId, period: '2026 Q4', firstKeyResult: { title: '实际交付', ownerId: bossId, mode: 'up', unit: '份', baseline: 0, target: 10 } })).id;
    krId = (await okr.read(actor, {})).keyResults.find(k => k.objectiveId === objectiveId)!.id;
    projectId = (await okr.createProject(actor, { requestId: randomUUID(), title: 'HTTP 验收项目', krId, departmentId: department, ownerId: bossId, memberIds: [staffId], startDate: '2026-11-01', endDate: '2026-11-30' })).id;
    taskId = (await okr.createTask(actor, { requestId: randomUUID(), title: 'HTTP 验收任务', projectId, assigneeId: staffId, kind: 'task', startDate: '2026-11-02', endDate: '2026-11-20' })).id;
    workId = (await db.owner.query<{
        id: string;
    }>(`INSERT INTO boss.tasks(org_id,member_id,local_date,group_key,title,project,status,origin,started_at,ended_at) VALUES($1,$2,'2026-11-14',$3,'真实工作验收','验收','done','edited',now(),now()) RETURNING id`, [org, bossId, randomUUID()])).rows[0]!.id;
    app = await createApplication({ probes: { database: async () => 'ok', redis: async () => 'ok', worker: async () => 'ok' }, auth, members, cookieSecure: false, okr });
    await app.listen(0, '127.0.0.1');
    base = `http://127.0.0.1:${(app.getHttpServer().address() as {
        port: number;
    }).port}`;
    for (const [browser, name] of [[boss, 'boss'], [staff, 'staff'], [admin, 'admin']] as const)
        expect((await browser.login(`${name}@okr.example`, password)).status).toBe(200);
});
afterAll(async () => { await app?.close(); await db?.close(); });
describe('real OKR HTTP boundary', () => {
    it('authenticates every route and validates CSRF before mutations', async () => {
        const anonymous = new Browser(() => base);
        const routes = [['GET', '/api/okr/state'], ['POST', '/api/okr/objectives'], ['PATCH', `/api/okr/objectives/${objectiveId}`], ['POST', `/api/okr/objectives/${objectiveId}/key-results`], ['PATCH', `/api/okr/key-results/${krId}`], ['POST', `/api/okr/key-results/${krId}/check-ins`], ['POST', '/api/okr/projects'], ['PATCH', `/api/okr/projects/${projectId}`], ['PUT', `/api/okr/projects/${projectId}/members`], ['POST', '/api/okr/tasks'], ['PATCH', `/api/okr/tasks/${taskId}`], ['PUT', `/api/okr/tasks/${taskId}/dependencies`], ['GET', `/api/okr/tasks/${taskId}/work-candidates`], ['POST', `/api/okr/tasks/${taskId}/work-links`], ['DELETE', `/api/okr/tasks/${taskId}/work-links/${workId}`]];
        for (const [method, path] of routes) {
            expect((await anonymous.request(method!, path!, method === 'GET' ? undefined : {})).status).toBe(401);
            if (method !== 'GET')
                expect((await boss.request(method!, path!, {}, { csrf: false })).status).toBe(403);
        }
        expect((await boss.request('GET', '/api/okr/state')).headers.get('cache-control')).toBe('no-store');
        expect((await boss.request('GET', '/api/okr/state?orgId=' + org)).status).toBe(422);
        expect((await admin.request('GET', '/api/okr/state')).body.projects).toEqual([]);
        expect((await admin.request('PATCH', `/api/okr/tasks/${taskId}`, { version: 1, progress: 5 })).status).toBe(404);
    });
    it('persists all module mutations, returns authoritative versions and enforces current membership', async () => {
        const objective = await boss.request('POST', '/api/okr/objectives', { requestId: randomUUID(), title: '新建正式目标', level: 'company', departmentId: null, ownerId: bossId, period: '2026 Q4' });
        expect(objective.status).toBe(201);
        const result = await boss.request('POST', `/api/okr/objectives/${objective.body.id}/key-results`, { requestId: randomUUID(), title: '新建关键结果', ownerId: bossId, mode: 'up', unit: '项', baseline: 0, target: 12 });
        expect(result.status).toBe(201);
        expect((await boss.request('PATCH', `/api/okr/objectives/${objective.body.id}`, { version: 1, status: 'active', title: '正式目标生效', health: 'normal' })).status).toBe(200);
        expect((await boss.request('PATCH', `/api/okr/key-results/${result.body.id}`, { version: 1, title: '调整关键结果', target: 15 })).status).toBe(200);
        expect((await boss.request('POST', `/api/okr/key-results/${result.body.id}/check-ins`, { version: 2, current: 6, localDate: '2026-11-14' })).status).toBe(200);
        expect((await state()).keyResults.find(k => k.id === result.body.id)?.progress).toBe(40);
        expect((await boss.request('PUT', `/api/okr/tasks/${taskId}/dependencies`, { version: 1, dependencyIds: [], extra: true })).status).toBe(422);
        expect((await boss.request('PUT', `/api/okr/tasks/${taskId}/dependencies`, { version: 1, dependencyIds: [] })).status).toBe(200);
        expect((await staff.request('PATCH', `/api/okr/tasks/${taskId}`, { version: 2, progress: 50, status: 'doing', note: '员工真实更新' })).status).toBe(200);
        expect((await boss.request('PATCH', `/api/okr/tasks/${taskId}`, { version: 2, progress: 80 })).status).toBe(409);
        const candidate = await boss.request('GET', `/api/okr/tasks/${taskId}/work-candidates?q=真实工作`);
        expect(candidate.body.map((w: {
            id: string;
        }) => w.id)).toContain(workId);
        expect((await boss.request('POST', `/api/okr/tasks/${taskId}/work-links`, { version: 3, workTaskId: workId })).status).toBe(200);
        expect((await state()).workLinks.find(link => link.taskId === taskId)?.work.id).toBe(workId);
        expect((await boss.request('DELETE', `/api/okr/tasks/${taskId}/work-links/${workId}`, { version: 4 })).status).toBe(200);
        const created = await boss.request('POST', '/api/okr/projects', { requestId: randomUUID(), title: '新建正式项目', krId: result.body.id, departmentId: department, ownerId: bossId, memberIds: [staffId], startDate: '2026-11-01', endDate: '2026-11-30' });
        expect(created.status).toBe(201);
        expect((await boss.request('PATCH', `/api/okr/projects/${created.body.id}`, { version: 1, status: 'active' })).status).toBe(200);
        expect((await boss.request('PUT', `/api/okr/projects/${created.body.id}/members`, { version: 2, memberIds: [bossId, staffId] })).status).toBe(200);
        expect((await boss.request('POST', '/api/okr/tasks', { requestId: randomUUID(), title: '新建正式任务', projectId: created.body.id, assigneeId: staffId, kind: 'task', startDate: '2026-11-02', endDate: '2026-11-20' })).status).toBe(201);
        await db.owner.query('DELETE FROM boss.okr_project_members WHERE project_id=$1 AND member_id=$2', [created.body.id, staffId]);
        const hidden = (await staff.request('GET', '/api/okr/state')).body;
        expect(hidden.projects.some((p: {
            id: string;
        }) => p.id === created.body.id)).toBe(false);
    });
    it('uses Edge with PostgreSQL and real API for the complete OKR, project, task and gantt flow', async () => {
        const web = await createServer({ configFile: resolve('apps/web/vite.config.ts'), server: { port: 0, proxy: { '^/(api|v1|readyz|healthz)(/|$)': { target: base } } } });
        let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
        try {
            await web.listen();
            const url = `http://127.0.0.1:${(web.httpServer!.address() as {
                port: number;
            }).port}`;
            browser = await chromium.launch({ channel: 'msedge', headless: true });
            const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
            await page.goto(url + '/okr');
            await page.getByLabel('账号').fill('boss@okr.example');
            await page.getByLabel('密码').fill(password);
            await page.getByRole('button', { name: '登录', exact: true }).click();
            await browserExpect(page.getByRole('heading', { name: '公司目标', exact: true })).toBeVisible();
            await page.getByRole('button', { name: '创建目标', exact: true }).click();
            await page.getByLabel('目标标题', { exact: true }).fill('真实页面目标');
            await page.getByLabel('首个关键结果', { exact: true }).fill('真实交付六份');
            await page.getByLabel('目标值', { exact: true }).fill('6');
            await page.getByRole('button', { name: '创建目标', exact: true }).last().click();
            await page.getByRole('link', { name: '真实页面目标', exact: true }).click();
            await browserExpect(page).toHaveURL(/\/okr\/objectives\/[0-9a-f-]+(?:\?|$)/);
            await browserExpect(page.getByRole('navigation', { name: '当前位置' })).toBeVisible();
            await browserExpect(page.getByRole('heading', { level: 2, name: '真实页面目标', exact: true })).toBeVisible();
            await page.getByRole('button', { name: '更新结果', exact: true }).click();
            await page.getByLabel('当前值', { exact: true }).fill('3');
            await page.getByRole('button', { name: '保存更新', exact: true }).click();
            await browserExpect(page.getByRole('progressbar', { name: 'KR 结果达成度' })).toHaveAttribute('aria-valuenow', '50');
            await page.getByRole('button', { name: '创建项目', exact: true }).click();
            await page.getByLabel('项目名称', { exact: true }).fill('真实页面项目');
            await page.getByLabel('归属团队', { exact: true }).selectOption(department);
            await page.getByLabel('计划开始日', { exact: true }).fill('2026-11-02');
            await page.getByLabel('计划结束日', { exact: true }).fill('2026-11-27');
            await page.getByRole('button', { name: '创建项目', exact: true }).last().click();
            await page.getByRole('button', { name: '关联项目', exact: true }).click();
            await page.getByRole('link', { name: '真实页面项目', exact: true }).click();
            await browserExpect(page.getByRole('heading', { level: 2, name: '真实页面项目', exact: true })).toBeVisible();
            await page.getByRole('button', { name: '创建任务', exact: true }).click();
            await page.getByLabel('任务标题', { exact: true }).fill('真实页面任务');
            await page.getByLabel('计划结束日', { exact: true }).fill('2026-11-20');
            await page.getByRole('button', { name: '创建任务', exact: true }).last().click();
            await page.getByRole('link', { name: '真实页面任务', exact: true }).click();
            await browserExpect(page.getByRole('heading', { level: 2, name: '真实页面任务', exact: true })).toBeVisible();
            await page.getByRole('button', { name: '更新进度', exact: true }).click();
            await page.getByRole('spinbutton', { name: '任务达成度', exact: true }).fill('75');
            await page.getByRole('button', { name: '保存进度', exact: true }).click();
            await browserExpect(page.getByRole('progressbar', { name: '任务达成度' })).toHaveAttribute('aria-valuenow', '75');
            await page.getByRole('link', { name: '真实页面项目', exact: true }).click();
            await browserExpect(page.getByRole('heading', { level: 2, name: '真实页面项目', exact: true })).toBeVisible();
            await page.getByRole('button', { name: '甘特图', exact: true }).click();
            await browserExpect(page.locator('.gt-task')).toContainText('真实页面任务');
            await browserExpect(page.locator('.gt-task')).toContainText('75%');
            await page.reload();
            await browserExpect(page.locator('.gt-task')).toContainText('75%');
            const authoritative = await state(), goal = authoritative.objectives.find(o => o.title === '真实页面目标')!;
            expect(goal.progress).toBe(50);
            expect(authoritative.projects.find(p => p.title === '真实页面项目')?.progress).toBe(75);
            mkdirSync('.local/okr-real', { recursive: true });
            await page.screenshot({ path: '.local/okr-real/gantt-desktop.png', fullPage: true });
            const mobile = await browser.newPage({ viewport: { width: 390, height: 844 } });
            await mobile.context().addCookies(await page.context().cookies());
            await mobile.goto(url + '/key-tasks');
            await browserExpect(mobile.getByRole('link', { name: '真实页面任务', exact: true })).toBeVisible();
            expect(await mobile.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
            await mobile.screenshot({ path: '.local/okr-real/tasks-mobile.png', fullPage: true });
        }
        finally {
            await browser?.close();
            await web.close();
        }
    }, 60000);
});
