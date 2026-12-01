import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['scripts/tests/deployment.test.mjs', 'scripts/tests/deployment.integration.test.mjs','scripts/tests/release.integration.test.mjs'],
    maxWorkers: 1,
    fileParallelism: false,
    testTimeout: 300_000,
    coverage: {
      provider: 'v8',
      include: ['scripts/deployment.mjs'],
      reportsDirectory: 'coverage/deployment',
      reporter: ['text', 'json-summary'],
      thresholds: { lines: 85 },
    },
  },
});
