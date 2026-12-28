import { existsSync, mkdirSync, mkdtempSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setBotFolders } from '../../src/agent-host/sandbox/botFolders';
import { createHostWindowsContainer } from '../../src/agent-host/sandbox/runner';
import { realTmpDir, removeTempDir, WINDOWS, WINDOWS_HELPER } from '../fixtures/platform';

/**
 * Windows only: the command container is checked for real ONCE, here, before the first test, and every start of
 * the app during the run uses that result.
 *
 * Why. The app remembers the result of its container check in its profile folder and uses it at the next start.
 * Every end-to-end test starts the app on a new, empty profile, so without this each of them would be a "first
 * start on this PC" and wait for a check of its own (ten seconds and more on a hosted runner, per test). The
 * tests still run their commands in the real container, with the real helper; they just do not each pay for
 * proving again what was proved a minute ago on the same machine.
 *
 * How. The check is run with the same code the app runs, into a file in a temporary folder, and the file's path
 * is put into WAIVEBOT_TEST_CONTAINER_CHECK, which every launch in harness.ts passes on with the rest of the
 * environment. The app (never a packaged one: main/testOverrides.ts) then reads its remembered result from that
 * file and believes it without checking again. If the check says the container cannot be used on this machine,
 * that is what the app is told too, and the tests see an app that asks before every command.
 *
 * Everything the check said, with how long each step took, is printed, so a slow or failed check can be read
 * from the log of the run.
 */
export default async function globalSetup(): Promise<(() => void) | undefined> {
  if (!WINDOWS) return undefined;
  if (!existsSync(WINDOWS_HELPER)) {
    console.log(`[e2e set-up] the command container's helper is not built (${WINDOWS_HELPER}): the app will run commands without the container. Run \`npm run build:helper\` to test with it.`);
    return undefined;
  }
  const dir = mkdtempSync(join(realTmpDir(), 'waivebot-e2e-container-'));
  const dataDir = join(dir, 'data');
  mkdirSync(dataDir, { recursive: true });
  const file = join(dir, 'check.json');
  const lines: string[] = [];
  const started = Date.now();
  // No app version: the app leaves its own out as well when it is handed this file (agent-host/index.ts), so
  // that the result made here fits it.
  // No bots yet. Without this word the look for a PowerShell starts none.
  setBotFolders(() => Promise.resolve([]));
  const container = createHostWindowsContainer({
    helperPath: WINDOWS_HELPER,
    dataDir,
    homeDir: homedir(),
    rememberedFile: file,
    log: (message, err) => void lines.push(err === undefined ? message : `${message}: ${err instanceof Error ? err.message : String(err)}`),
  });
  const capabilities = await container.checked();
  console.log(`[e2e set-up] the command container was checked once for the whole run (${String(Date.now() - started)} ms):\n${lines.map((line) => `  ${line}`).join('\n')}`);
  console.log(`[e2e set-up] result: ${JSON.stringify({ ...capabilities, note: undefined })}`);
  if (existsSync(file)) {
    process.env['WAIVEBOT_TEST_CONTAINER_CHECK'] = file;
  } else {
    console.log('[e2e set-up] WARNING: the check could not be run to its end, so there is no result to share: every test will wait for a check of its own and may time out.');
  }
  return () => {
    removeTempDir(dir);
  };
}
