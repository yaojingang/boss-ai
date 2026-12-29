import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    maxWorkers: 2,
    include: ['apps/*/tests/**/*.test.ts', 'packages/*/tests/**/*.test.ts', 'scripts/tests/**/*.test.mjs'],
    exclude: ['**/*.integration.test.ts', '**/*.integration.test.mjs', 'apps/web/**', '**/node_modules/**'],
    coverage: {
      provider: 'v8',
      include: ['apps/*/src/**/*.ts', 'packages/*/src/**/*.ts'],
      // 进程入口不计入；依赖 PostgreSQL / Redis 的代码在集成门禁中单独统计。
      exclude: ['packages/integrations/src/liekan/{service,oidc}.ts', 'apps/web/**', 'apps/api/src/main.ts', 'apps/api/src/worker.ts', 'apps/api/src/database-migrate.ts', 'apps/api/src/auth-bootstrap.ts', 'apps/collector/src/cli.ts', 'apps/collector/src/token-store.ts', 'apps/admin-cli/src/cli.ts', 'apps/api/src/http/rate-limit.ts', 'packages/authn/src/devices.ts', 'packages/authn/src/api-keys.ts', 'packages/ingest/src/{devices,ingest,local-sync,usage,scope,sources,git-webhooks,system-usage,workbenches}.ts', 'packages/analytics/src/**', 'packages/pricing/src/**', 'packages/demo/src/**', 'packages/ingest/src/costs.ts', 'packages/okr/src/{service,query}.ts', 'packages/work/src/okr-work.ts', 'packages/work/src/task-query.ts', 'packages/work/src/task-statistics.ts', 'packages/work/src/costs.ts', 'packages/work/src/evidence.ts', 'packages/work/src/reassessments.ts', 'packages/work/src/pipeline.ts', 'packages/work/src/digests.ts', 'packages/work/src/digest-actions.ts', 'packages/work/src/digest-cards.ts', 'packages/work/src/scheduler.ts', 'packages/work/src/model.ts', 'packages/work/src/value-models.ts', 'apps/api/src/readiness.ts', 'apps/api/src/system-worker.ts', 'apps/api/src/application.ts', 'apps/api/src/http/**', 'packages/database/src/**', 'packages/authn/src/auth-service.ts', 'packages/iam/src/{admin-cli,bootstrap,errors,identities,members,okr-directory,personal-access,site-settings,web-releases}.ts', 'packages/push/src/service.ts', 'packages/push/src/rules.ts', 'packages/push/src/member-digests.ts', 'packages/push/src/feishu-card-callbacks.ts', 'packages/push/src/weekly-review.ts', 'apps/report/src/cli.ts', 'packages/authn/src/personal-tokens.ts', 'packages/authn/src/admin-cli-tokens.ts', 'packages/skills/src/service.ts', 'packages/work/src/reports.ts'],
      reportsDirectory: 'coverage/unit',
      reporter: ['text', 'json-summary'],
      thresholds: { lines: 85, 'packages/okr/src/**': { lines: 90 }, 'packages/push/src/feishu-callback-protocol.ts': { lines: 90 }, 'packages/ingest/src/git-protocol.ts': { lines: 90 }, 'packages/iam/src/web-archive.ts': { lines: 90 }, 'packages/contracts/src/**': { lines: 90 }, 'packages/authz/src/**': { lines: 90 }, 'packages/authn/src/**': { lines: 90 } },
    },
  },
});
