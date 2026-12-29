import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['apps/*/tests/**/*.integration.test.ts', 'packages/*/tests/**/*.integration.test.ts'],
    hookTimeout: 120_000,
    testTimeout: 30_000,
    pool: 'forks',
    // PostgreSQL 与真实 Edge 共用宿主资源，串行执行可保持页面交互门禁稳定。
    maxWorkers: 1,
    coverage: {
      provider: 'v8',
      include: ['packages/okr/src/{service,query}.ts', 'packages/work/src/okr-work.ts', 'packages/demo/src/**/*.ts', 'packages/integrations/src/liekan/{service,oidc}.ts', 'packages/database/src/**/*.ts', 'packages/authn/src/auth-service.ts', 'packages/authn/src/devices.ts', 'packages/authn/src/api-keys.ts', 'packages/ingest/src/**/*.ts', 'packages/analytics/src/**/*.ts', 'packages/push/src/service.ts', 'packages/push/src/rules.ts', 'packages/push/src/member-digests.ts', 'packages/push/src/feishu-card-callbacks.ts', 'packages/push/src/weekly-review.ts', 'packages/pricing/src/**/*.ts', 'packages/work/src/task-query.ts', 'packages/work/src/task-statistics.ts', 'packages/work/src/costs.ts', 'packages/work/src/evidence.ts', 'packages/work/src/reassessments.ts', 'packages/work/src/value-models.ts', 'packages/work/src/pipeline.ts', 'packages/work/src/digests.ts', 'packages/work/src/digest-actions.ts', 'packages/work/src/digest-cards.ts', 'packages/work/src/scheduler.ts', 'apps/api/src/http/rate-limit.ts', 'packages/iam/src/**/*.ts', 'apps/api/src/application.ts', 'apps/api/src/http/**/*.ts', 'apps/api/src/readiness.ts', 'apps/api/src/system-worker.ts', 'packages/authn/src/personal-tokens.ts', 'packages/authn/src/admin-cli-tokens.ts', 'packages/skills/src/**/*.ts', 'packages/work/src/reports.ts'],
      // 签名、载荷协议与前端归档解析由独立单元测试统计。
      exclude: ['packages/ingest/src/git-protocol.ts', 'packages/iam/src/web-archive.ts', 'packages/skills/src/packages.ts'],
      reportsDirectory: 'coverage/integration',
      reporter: ['text', 'json-summary'],
      // 纯 HTTP 适配器与卡片由单元门禁统计；此处只统计数据库业务，单独执行 85% 门槛。
      thresholds: { lines: 85, 'packages/okr/src/**': { lines: 90 }, 'packages/integrations/src/**': { lines: 90 }, 'packages/pricing/src/**': { lines: 90 }, 'packages/push/src/feishu-card-callbacks.ts': { lines: 90 }, 'packages/push/src/**': { lines: 85 }, 'packages/iam/src/**': { lines: 90 }, 'packages/authn/src/**': { lines: 90 }, 'apps/api/src/http/**': { lines: 90 }, 'packages/ingest/src/**': { lines: 90 }, 'packages/analytics/src/**': { lines: 90 }, 'packages/work/src/**': { lines: 90 } },
    },
  },
});
