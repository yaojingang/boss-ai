import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const root = fileURLToPath(new URL('./', import.meta.url));
const api = process.env.BOSS_WEB_API_URL ?? 'http://127.0.0.1:18600';
const upstream = new URL(api);
if (upstream.protocol !== 'http:' || !['127.0.0.1', '[::1]', 'localhost'].includes(upstream.hostname) || upstream.username || upstream.password) {
  throw new Error('BOSS_WEB_API_URL must be a credential-free loopback HTTP origin');
}

export default defineConfig({
  root,
  publicDir: false,
  plugins: [react()],
  build: { outDir: 'dist', sourcemap: false },
  server: {
    host: '127.0.0.1',
    port: Number(process.env.BOSS_WEB_PORT ?? 5198),
    strictPort: true,
    proxy: {
      '^/(api|v1|readyz|healthz)(/|$)': { target: upstream.origin, changeOrigin: false },
      '^/hooks(/|$)': { target: upstream.origin, changeOrigin: false },
    },
  },
});
