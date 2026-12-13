// Vite: React plugin, dev server on PORT (default 5173), production build to dist/.
// API_PROXY_TARGET overrides the local API default; /api paths are forwarded unchanged (dev only).
import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';

const configuredApiTarget = process.env.API_PROXY_TARGET ?? loadEnv(process.env.NODE_ENV ?? 'development', process.cwd(), '').API_PROXY_TARGET;
const configuredTarget = configuredApiTarget?.trim() || 'http://127.0.0.1:3000';
const apiTarget = configuredTarget.replace(/\/api\/?$/, '');

export default defineConfig({
  plugins: [react()],
  server: {
    port: Number(process.env.PORT ?? 5173),
    proxy: { '/api': { target: apiTarget, changeOrigin: true } },
  },
  build: { outDir: 'dist', sourcemap: true }
});
