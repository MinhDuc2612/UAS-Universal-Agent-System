import { defineConfig } from 'vitest/config';

// Not on Windows: a company server with one engine per org needs Linux or a Mac, and in the others a shell
// script plays ComfyUI or Docker.
const windows = process.platform === 'win32';
const notOnWindows = ['tenant-engines', 'chat-pictures', 'chat-sounds', 'picture-models', 'picture-share'].map(
  (n) => `tests/integration/${n}.test.ts`
);

export default defineConfig({
  test: {
    include: ['tests/**/*.test.{ts,tsx}', 'src/**/*.test.ts'],
    exclude: ['node_modules/**', 'dist/**', 'reference/**', 'dashboard/**', ...(windows ? notOnWindows : [])],
    testTimeout: windows ? 20_000 : 5000, // git and new programs start slowly there
    setupFiles: ['tests/setup-home.ts'],
    coverage: {
      provider: 'v8',
      include: ['src/**/*.{ts,tsx}'],
      exclude: ['src/**/*.test.ts', 'src/types/**'],
      reporter: ['text', 'json', 'html'],
    },
  },
});
