import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['test/unit/**/*.test.ts'],
    testTimeout: 10_000,
    hookTimeout: 10_000,
    // Explicit so `vitest` without `run` cannot hang a CI job in watch mode.
    watch: false,
  },
});
