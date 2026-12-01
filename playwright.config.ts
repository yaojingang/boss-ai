import { defineConfig } from '@playwright/test';

const port = 5199;

export default defineConfig({
  testDir: './tests/web',
  testMatch: '**/*.spec.mjs',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 60_000,
  globalTimeout: 1_200_000,
  outputDir: 'test-results/web',
  use: {
    baseURL: `http://127.0.0.1:${port}`,
    channel: 'msedge',
    trace: 'off',
    video: 'off',
    screenshot: 'off',
    viewport: { width: 1440, height: 1000 },
    deviceScaleFactor: 1,
    launchOptions: { args: ['--no-proxy-server'] },
  },
  // 独立端口启动前端；接口在用例内拦截，不依赖本机 API。
  webServer: {
    command: `npm run dev --workspace=@boss/web -- --port ${port}`,
    url: `http://127.0.0.1:${port}/overview`,
    reuseExistingServer: false,
    timeout: 60_000,
    env: { BOSS_WEB_PORT: String(port) },
  },
});
