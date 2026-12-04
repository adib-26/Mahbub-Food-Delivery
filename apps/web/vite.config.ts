import react from '@vitejs/plugin-react';
import { loadEnv } from 'vite';
import { defineConfig } from 'vitest/config';

const envDir = '../..';

export default defineConfig(({ mode }) => {
  // The API reads the same root .env. API_URL is where it listens during development.
  const env = loadEnv(mode, envDir, '');
  // The app calls /api on its own origin and Vite forwards the request to the API, so the
  // session cookie is first-party on whichever host the app is opened (localhost,
  // 127.0.0.1, or a LAN address) and survives full page loads such as the return from Stripe.
  const proxy = { '/api': { target: env.API_URL || 'http://localhost:4000', changeOrigin: true } };
  return {
    plugins: [react()],
    envDir,
    server: { proxy },
    preview: { proxy },
    test: {
      environment: 'happy-dom',
      include: ['src/**/*.test.ts', 'src/**/*.test.tsx'],
    },
  };
});
