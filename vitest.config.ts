import { defineConfig } from 'vitest/config';
import { TEST_LIMIT_MS, WAIT } from './test/fixtures/waits';

// The limits are for failures, not delays, and they are longer on a slow machine (a hosted runner, or Windows
// anywhere) and nowhere else: see test/fixtures/waits.ts. On the hosted Windows runner tests that take one or
// two seconds at a desk have taken five to seven, against the ten every machine used to get; a test that hangs
// still fails there, at thirty. A wait inside a test (`expect.poll`, and `vi.waitFor` with WAIT) is always
// shorter than the test's own limit, so what fails is the wait, which says what it was waiting for.
export default defineConfig({
  test: {
    environment: 'node',
    include: ['test/unit/**/*.test.ts'],
    setupFiles: ['test/fixtures/noBots.ts'],
    testTimeout: TEST_LIMIT_MS,
    hookTimeout: TEST_LIMIT_MS,
    // `expect.poll` gives up after one second unless told otherwise.
    expect: { poll: { timeout: WAIT.timeout, interval: WAIT.interval } },
    // Explicit so `vitest` without `run` cannot hang a CI job in watch mode.
    watch: false,
  },
});
