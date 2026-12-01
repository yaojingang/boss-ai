import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [react()],
  test: {
    environment: 'jsdom',
    include: ['apps/web/tests/**/*.test.ts', 'apps/web/tests/**/*.test.tsx'],
    setupFiles: ['apps/web/tests/setup.ts'],
    maxWorkers: 2,
    restoreMocks: true,
    unstubGlobals: true,
    coverage: {
      provider: 'v8',
      include: ['apps/web/src/**/*.ts', 'apps/web/src/**/*.tsx'],
      // 浏览器启动入口由 Edge 门禁覆盖。
      exclude: ['apps/web/src/main.tsx'],
      reportsDirectory: 'coverage/web',
      reporter: ['text', 'json-summary'],
      thresholds: { lines: 85 },
    },
  },
});
