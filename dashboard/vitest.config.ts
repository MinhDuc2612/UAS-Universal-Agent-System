import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';

export default defineConfig({
  resolve: { alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) } },
  plugins: [react()],
  define: {
    // The API client reads VITE_UAS_API_BASE at module load; pin it for tests.
    'import.meta.env.VITE_UAS_API_BASE': JSON.stringify(''),
  },
  test: {
    environment: 'jsdom',
    globals: true,
    setupFiles: ['./src/test/setup.ts'],
    testTimeout: 30_000, // a busy computer
    include: ['src/**/*.test.{ts,tsx}'],
  },
});
