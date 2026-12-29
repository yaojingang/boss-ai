import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vite';
import { matchAdminPath, normalizeAdminPath } from '../../packages/contracts/src/site.js';

const root = fileURLToPath(new URL('./', import.meta.url));
const api = process.env.BOSS_WEB_API_URL ?? 'http://127.0.0.1:18600';
const upstream = new URL(api);
if (upstream.protocol !== 'http:' || !['127.0.0.1', '[::1]', 'localhost'].includes(upstream.hostname) || upstream.username || upstream.password) {
  throw new Error('BOSS_WEB_API_URL must be a credential-free loopback HTTP origin');
}
const normalizedAdminPath = normalizeAdminPath(process.env.BOSS_ADMIN_PATH ?? '/');
if (!normalizedAdminPath) throw new Error('Invalid BOSS_ADMIN_PATH');
const adminPath: string = normalizedAdminPath;

function adminPathPlugin(): Plugin {
  return {
    name: 'boss-admin-path',
    transformIndexHtml(html) {
      const tag = `<meta name="boss-admin-path" content="${adminPath}">`;
      return html.includes('name="boss-admin-path"') ? html : html.replace('</head>', `  ${tag}\n</head>`);
    },
    configureServer(server) {
      if (adminPath === '/') return;
      server.middlewares.use((req, res, next) => {
        const url = (req.url ?? '/').split('?')[0]!;
        if (url.startsWith('/@') || url.startsWith('/src/') || url.startsWith('/node_modules/') || /^\/(api|v1|hooks|readyz|healthz|assets|downloads|help)(\/|$)/.test(url)) return next();
        if (matchAdminPath(url, adminPath)) {
          req.url = '/index.html';
          return next();
        }
        res.statusCode = 404;
        res.end('Not Found');
      });
    },
  };
}

export default defineConfig({
  root,
  base: '/',
  publicDir: false,
  plugins: [react(), adminPathPlugin()],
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
