import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import path from "node:path";

// API on the same origin in prod (Caddy proxies /v1 to the backend); dev proxies to API_URL.
export default defineConfig({
  base: "/",
  plugins: [react(), tailwindcss()],
  resolve: { alias: { "@": path.resolve(__dirname, ".") } },
  server: { proxy: { "/v1": { target: process.env.API_URL ?? "http://127.0.0.1:8787", changeOrigin: true } } },
  preview: { proxy: { "/v1": { target: process.env.API_URL ?? "http://127.0.0.1:8787", changeOrigin: true } } },
  build: { outDir: "dist", target: "es2022", sourcemap: false, chunkSizeWarningLimit: 4000 },
  define: { global: "globalThis" },
});
