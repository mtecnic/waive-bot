import { defineConfig } from 'vitest/config';

/**
 * The scorecard: the evaluation jobs with a real model (test/evals/scorecard.run.ts).
 * Started by `npm run scorecard`, never by CI. One job at a time, as the model
 * server on an ordinary PC does one thing at a time, and no limit of its own:
 * every turn has one (ten minutes unless told otherwise).
 */
export default defineConfig({
  test: {
    environment: 'node',
    include: ['test/evals/scorecard.run.ts'],
    testTimeout: 0,
    hookTimeout: 0,
    fileParallelism: false,
    disableConsoleIntercept: true,
    watch: false,
  },
});
