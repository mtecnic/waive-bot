import { defineConfig } from 'vitest/config';

/**
 * The scripted evaluation runs: whole tasks against a scripted model, graded
 * on what was done and how. Kept apart from the unit tests because a run is
 * slower and writes a results file (test/evals/results.jsonl).
 */
export default defineConfig({
  test: {
    environment: 'node',
    include: ['test/evals/**/*.eval.ts'],
    testTimeout: 120_000,
    hookTimeout: 60_000,
    watch: false,
  },
});
