import { expect, test } from '@playwright/test';
import { ADMIN_ME } from './fixtures/api.mjs';

test('lists AI workbenches, creates a custom workbench, and runs local log probe on /workbenches', async ({ page }) => {
  let customItems = [];
  await page.context().addCookies([{ name: 'boss_csrf', value: 'wb-csrf', url: 'http://127.0.0.1:5199' }]);
  await page.route('**/api/**', async route => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    const method = req.method();
    const reply = (status, body) => route.fulfill({ status, contentType: 'application/json', body: body === undefined ? '' : JSON.stringify(body) });
    if (method !== 'GET' && req.headers()['x-csrf-token'] !== 'wb-csrf') return reply(403, { error: 'CSRF_INVALID' });
    if (path === '/api/me') return reply(200, { ...ADMIN_ME, permissions: [...ADMIN_ME.permissions, 'boss.sources.manage'] });
    if (path === '/api/workbenches' && method === 'GET') {
      return reply(200, {
        canTestLocal: true,
        pipeline: [
          { step: '01', title: '本机只读探测', summary: '扫描用户目录日志', detail: '不读取源码与凭据' },
        ],
        items: [
          {
            key: 'codex',
            name: 'Codex',
            vendor: 'OpenAI',
            region: 'global',
            category: 'cli',
            color: '#10a37f',
            protocol: 'jsonl',
            tokenFidelity: 'exact',
            models: ['gpt-5'],
            pathHint: '~/.codex/sessions',
            logPaths: ['~/.codex/sessions'],
            docsUrl: 'https://developers.openai.com/codex',
            changelogUrl: 'https://github.com/openai/codex/releases',
            updateMechanism: '按 JSONL 事件流自适应解析',
            connectivityPrinciple: '扫描会话事件并按整点桶汇总',
            builtin: true,
            enabled: true,
            orgStats: { sessions30d: 12, tokens30d: 340000, lastActivityAt: '2026-12-12T08:00:00Z' },
          },
          ...customItems,
        ],
      });
    }
    if (path === '/api/workbenches' && method === 'POST') {
      const body = req.postDataJSON();
      const created = {
        ...body,
        protocol: 'jsonl',
        tokenFidelity: 'exact',
        pathHint: body.logPaths[0],
        builtin: false,
        orgStats: { sessions30d: 0, tokens30d: 0, lastActivityAt: null },
      };
      customItems = [created];
      return reply(201, created);
    }
    if (path === '/api/workbenches/codex/test' && method === 'POST') {
      return reply(200, {
        key: 'codex',
        name: 'Codex',
        status: 'ok',
        matchedPaths: ['~/.codex/sessions/2026/12/12/s1.jsonl'],
        discoveredGroups: 1,
        parsedSessions: 3,
        usageRows: 4,
        totalTokens: 25600,
        parseErrors: 0,
        models: ['gpt-5'],
        projects: ['boss-ai'],
        latestActivityAt: '2026-12-12T08:00:00Z',
        elapsedMs: 9,
        message: '成功读取 3 个本地会话',
      });
    }
    return reply(404, { error: 'NOT_FOUND' });
  });

  await page.goto('/workbenches');
  await expect(page.getByText('Codex', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '测试日志获取' }).first().click();
  await expect(page.getByText('成功读取 3 个本地会话')).toBeVisible();

  await page.getByRole('button', { name: '+ 新增 AI 工具' }).click();
  await page.getByPlaceholder(/kiro_ide/).fill('kiro_ide');
  await page.getByPlaceholder(/AWS Kiro/).fill('AWS Kiro');
  await page.getByPlaceholder(/内部研发平台/).fill('AWS');
  await page.getByRole('button', { name: '保存并启用' }).click();
  await expect(page.getByText('AWS Kiro', { exact: true })).toBeVisible();
});

test('configures team summarization LLM and regenerates unconfirmed digests in 总结模型 tab', async ({ page }) => {
  let settings = {
    enabled: false,
    baseUrl: '',
    model: '',
    hasApiKey: false,
    apiKeyHint: null,
    timeoutMs: 120000,
    dailyCallLimit: 300,
    collectorSummarizeEnabled: true,
    activeSource: 'none',
    envConfigured: false,
    envModel: null,
    quota: { enabled: false, used: 0, limit: 300, remaining: 300 },
    canManage: true,
    updatedAt: null,
  };
  await page.context().addCookies([{ name: 'boss_csrf', value: 'llm-csrf', url: 'http://127.0.0.1:5199' }]);
  await page.route('**/api/**', async route => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    const method = req.method();
    const reply = (status, body) => route.fulfill({ status, contentType: 'application/json', body: body === undefined ? '' : JSON.stringify(body) });
    if (method !== 'GET' && req.headers()['x-csrf-token'] !== 'llm-csrf') return reply(403, { error: 'CSRF_INVALID' });
    if (path === '/api/me') return reply(200, { ...ADMIN_ME, permissions: [...ADMIN_ME.permissions, 'boss.sources.manage', 'boss.model.manage'] });
    if (path === '/api/llm-settings' && method === 'GET') return reply(200, settings);
    if (path === '/api/llm-settings' && method === 'PUT') {
      const body = req.postDataJSON();
      settings = {
        ...settings,
        enabled: body.enabled,
        baseUrl: body.baseUrl,
        model: body.model,
        hasApiKey: Boolean(body.apiKey || settings.hasApiKey),
        apiKeyHint: body.apiKey ? 'sk-••••8888' : settings.apiKeyHint,
        collectorSummarizeEnabled: body.collectorSummarizeEnabled,
        activeSource: body.enabled ? 'org' : 'none',
        quota: { enabled: body.enabled, used: 0, limit: body.dailyCallLimit, remaining: body.dailyCallLimit },
        updatedAt: '2026-12-14T10:00:00Z',
      };
      return reply(200, settings);
    }
    if (path === '/api/llm-settings/test' && method === 'POST') {
      return reply(200, { ok: true, model: 'deepseek-chat', latencyMs: 120, message: '连接成功：模型 deepseek-chat 响应正常（120 ms）' });
    }
    if (path === '/api/digests/regenerate-recent' && method === 'POST') {
      return reply(200, { processed: 2, updated: 2, skipped: 0, failed: 0 });
    }
    return reply(404, { error: 'NOT_FOUND' });
  });

  await page.goto('/workbenches?tab=llm');
  await expect(page.getByRole('tab', { name: '总结模型' })).toHaveAttribute('aria-selected', 'true');
  await page.getByLabel(/启用团队总结模型/).check();
  await page.getByLabel('接口地址（OpenAI 兼容）').fill('https://api.deepseek.com/v1');
  await page.getByLabel('模型标识').fill('deepseek-chat');
  await page.getByLabel('API Key').fill('sk-test-key-8888');
  await page.getByRole('button', { name: '测试连接' }).click();
  await expect(page.getByText(/连接成功：模型 deepseek-chat/)).toBeVisible();
  await page.getByRole('button', { name: '保存配置' }).click();
  await expect(page.getByText('已保存总结模型配置')).toBeVisible();
  await expect(page.getByText('组织配置生效中')).toBeVisible();
  const address = page.getByLabel('接口地址（OpenAI 兼容）');
  await address.fill('https://new.example.org/v1');
  await expect(page.getByText(/更换接口地址后，请重新输入 API Key/)).toBeVisible();
  await expect(page.getByRole('button', { name: '测试连接' })).toBeDisabled();
  await expect(page.getByRole('button', { name: '保存配置' })).toBeDisabled();
  await address.fill('https://api.deepseek.com/v1/');
  await expect(page.getByRole('button', { name: '测试连接' })).toBeEnabled();
  await page.getByRole('button', { name: '重生成近 7 天未确认日报' }).click();
  await expect(page.getByText(/已刷新 2 份未确认日报/)).toBeVisible();
});
