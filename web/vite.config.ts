import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// API on the same origin in prod (Caddy proxies /v1 to the backend); dev proxies to the local API.
export default defineConfig({
  plugins: [react()],
  server: { proxy: { '/v1': process.env.API_URL ?? 'http://127.0.0.1:8787' } },
  build: { target: 'es2022', sourcemap: false, chunkSizeWarningLimit: 4000 },
  define: { global: 'globalThis' },
});
