import { defineConfig } from '@playwright/test';

// A hosted CI runner is slower than a developer machine, and a Windows one slower again: starting Electron
// alone can take several seconds there. The limits are doubled on CI and nowhere else, so a slow test still
// shows up as slow where it is written. No display server is set up here: on Linux the caller wraps the run
// in xvfb-run (see .github/workflows/ci.yml); Windows and macOS need none.
const ci = !!process.env.CI;
const scale = ci ? 2 : 1;

export default defineConfig({
  testDir: 'test/e2e',
  outputDir: 'test-results',
  // Windows: checks the command container once for the whole run (see the file). Does nothing elsewhere.
  globalSetup: './test/e2e/globalSetup.ts',
  // Each test launches its own Electron instance; parallel instances would
  // contend for the display and for loopback ports used by the mock server.
  workers: 1,
  fullyParallel: false,
  timeout: 60_000 * scale,
  expect: { timeout: 5_000 * scale },
  retries: 0,
  // On CI the HTML report is kept so a failure can be read from the uploaded artifact.
  reporter: ci ? [['list'], ['html', { open: 'never', outputFolder: 'playwright-report' }]] : 'list',
  forbidOnly: ci,
  use: {
    trace: 'off',
  },
});
