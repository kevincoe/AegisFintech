import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    port: 5173,
    proxy: {
      '/api': {
        // Dev-tooling seam (ADR-010 §4): the host default keeps `npm run
        // dev:web` working untouched; the compose `dev` profile overrides it
        // to the in-network API service name. Not app runtime config — the
        // production SPA uses relative fetch() behind the nginx proxy.
        target: process.env.API_PROXY_TARGET ?? 'http://localhost:3333',
        changeOrigin: true,
      },
    },
  },
});
