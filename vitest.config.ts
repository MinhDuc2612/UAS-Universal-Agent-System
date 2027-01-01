import { defineConfig } from 'vitest/config';

// Not on Windows: a company server with one engine per org needs Linux or a Mac, and voices need a Mac.
const windows = process.platform === 'win32';
const notOnWindows = ['tenant-engines', 'chat-sounds'].map((n) => `tests/integration/${n}.test.ts`);

export default defineConfig({
  test: {
    include: ['tests/**/*.test.{ts,tsx}', 'src/**/*.test.ts'],
    exclude: ['node_modules/**', 'dist/**', 'reference/**', 'dashboard/**', ...(windows ? notOnWindows : [])],
    testTimeout: 60_000, // git and new programs start slowly on Windows and on a busy computer
    setupFiles: ['tests/setup-home.ts'],
    coverage: {
      provider: 'v8',
      include: ['src/**/*.{ts,tsx}'],
      exclude: ['src/**/*.test.ts', 'src/types/**'],
      reporter: ['text', 'json', 'html'],
    },
  },
});
