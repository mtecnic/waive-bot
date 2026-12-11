import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fixtureBytes, makeZip, sha256Hex, startMockDownloads } from '../fixtures/mockRuntimeDownloads';
import { closeApp, closeCurrent, launch, onClose } from './harness';
import { assistantText, readSettings, send, turnOver, waitForPicker } from './helpers';
import { makeTempDir, pidsWithCommandLine, removeTempDir, WINDOWS } from '../fixtures/platform';

/**
 * The model runner the app starts itself (S1, D5, P-341). The "runner" is a
 * small stand-in program that answers the routes the app reads and loads no
 * model; the "download site" is a server on this computer. No real
 * llama.cpp build, model file or download was involved, and nothing here
 * says how a real model performs.
 */

test.afterEach(closeCurrent);

const STAND_IN = join(__dirname, '..', 'fixtures', 'mockLlamaBinary.mjs');

interface RunnerStatus {
  state: string;
  restarts: number;
  perSlotContext?: number;
  loadedContext?: number;
  error?: string;
  progress?: { what: string; receivedBytes: number; totalBytes?: number };
}
const statusOf = (page: Page): Promise<RunnerStatus> => page.evaluate('window.waivebot.runtime.status()') as Promise<RunnerStatus>;

/** Process ids of every stand-in runner on this machine whose command line names this file. */
const runnerPids = (marker: string): number[] => pidsWithCommandLine(marker);

test('the runner: chosen files, Start reaches "ready" with the window read back from it, a provider appears and a reply streams from it; a crash is restarted, three in a row end in one plain sentence; quitting leaves no runner behind', async () => {
  // Looking for the runner's process takes a second or two each time on Windows (see pidsWithCommandLine).
  test.setTimeout(WINDOWS ? 300_000 : 150_000);
  const { page, dir } = await launch({ env: { WAIVEBOT_TEST_PICK_FILE: STAND_IN }, hostOverrides: { managedRuntime: { nodeBinary: true } } });
  await waitForPicker(page, 'mock/mock-model');
  await page.getByTestId('open-settings').click();
  const panel = page.getByTestId('settings-runtime');
  await panel.scrollIntoViewIfNeeded();
  // Honest about what this version cannot do, before anything is chosen.
  await expect(panel.getByTestId('runtime-untested-note')).toBeVisible();
  await expect(panel.getByTestId('runtime-download-off-note')).toBeVisible();
  await panel.getByTestId('runtime-pick-binary').click();
  await expect(panel.getByTestId('runtime-binary-name')).toContainText('mockLlamaBinary.mjs');
  await panel.getByTestId('runtime-pick-model').click();
  await expect(panel.getByTestId('runtime-model-name')).toContainText('mockLlamaBinary.mjs');
  await panel.getByTestId('runtime-start').click();
  await expect.poll(async () => (await statusOf(page)).state, { timeout: 30_000 }).toBe('ready');
  const ready = await statusOf(page);
  // Not the number that was asked for: the number the runner says each conversation really gets.
  expect(ready.perSlotContext).toBe(16_384);
  await expect(panel.getByTestId('runtime-status')).toContainText('16,384');

  // The app's own provider entry: this computer only, no key, with the measured window.
  // "ready" is announced a moment before the entry is written to the settings file: wait for it.
  const managed = (): { id: string; baseUrl: string; managed?: boolean; auth: string; contextOverrides?: Record<string, number> } | undefined =>
    (readSettings(dir) as { providers: { id: string; baseUrl: string; managed?: boolean; auth: string; contextOverrides?: Record<string, number> }[] }).providers.find((entry) => entry.id === 'managed-llama');
  await expect.poll(() => managed() !== undefined, { timeout: 10_000 }).toBe(true);
  const provider = managed();
  expect(provider).toMatchObject({ managed: true, auth: 'none' });
  expect(provider?.baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/v1$/);
  expect(Object.values(provider?.contextOverrides ?? {})).toEqual([16_384]);
  await page.getByTestId('close-settings').click();
  const option = page.getByTestId('model-picker').locator('option[value^="managed-llama/"]');
  await expect(option).toHaveCount(1);
  const managedModel = (await option.getAttribute('value')) ?? '';
  await page.getByTestId('model-picker').selectOption(managedModel);
  // The choice is saved before it counts (the picker shows what is saved): wait for it, as a person's next keystroke would.
  await expect(page.getByTestId('model-picker')).toHaveValue(managedModel);
  await send(page, 'Hello');
  await expect(assistantText(page, 0)).toContainText('Hello from the stand-in runner.', { timeout: 30_000 });
  await turnOver(page);

  // The runner dies. It is started again without anybody asking.
  const first = runnerPids(STAND_IN);
  expect(first).toHaveLength(1);
  process.kill(first[0]!, 'SIGKILL');
  await expect.poll(async () => { const s = await statusOf(page); return s.state === 'ready' && s.restarts >= 1; }, { timeout: 30_000 }).toBe(true);
  expect(runnerPids(STAND_IN)[0]).not.toBe(first[0]);

  // It keeps dying. After three tries in a row the app stops trying and says so, once, with what to do next.
  await expect
    .poll(
      async () => {
        const now = await statusOf(page);
        if (now.state === 'ready') for (const pid of runnerPids(STAND_IN)) process.kill(pid, 'SIGKILL');
        return now.state;
      },
      { timeout: WINDOWS ? 200_000 : 90_000, intervals: [300] },
    )
    .toBe('failed');
  const failed = await statusOf(page);
  expect(failed.restarts).toBeGreaterThanOrEqual(3);
  expect(failed.error ?? '').toMatch(/\. .+/);
  expect(failed.error ?? '').not.toMatch(/SIGKILL|exit code|errno|stack/i);
  await page.getByTestId('open-settings').click();
  await expect(panel.getByTestId('runtime-error')).toHaveText(failed.error ?? '');
  // Its provider entry went with it: no chat can be sent to an address nothing listens on.
  await expect.poll(() => (readSettings(dir) as { providers: { id: string }[] }).providers.some((entry) => entry.id === 'managed-llama'), { timeout: 10_000 }).toBe(false);
  expect(runnerPids(STAND_IN)).toEqual([]);

  // Started again by the owner, then the app is closed: nothing of the runner is left running.
  await panel.getByTestId('runtime-start').click();
  await expect.poll(async () => (await statusOf(page)).state, { timeout: 30_000 }).toBe('ready');
  expect(runnerPids(STAND_IN)).toHaveLength(1);
  const kept = await closeApp();
  await expect.poll(() => runnerPids(STAND_IN), { timeout: 20_000 }).toEqual([]);
  // What it printed went to its own log file, never to the page.
  expect(existsSync(join(kept.dir, 'runtime', 'logs', 'runner.log'))).toBe(true);
  await launch({ reuse: kept });
});

test('after the runner\'s model is made the everyday model, the app still works the next time it is opened: the runner starts by itself, and a stopped runner is said in plain words with a button that starts it', async () => {
  test.setTimeout(120_000);
  const hostOverrides = { managedRuntime: { nodeBinary: true } };
  const first = await launch({ env: { WAIVEBOT_TEST_PICK_FILE: STAND_IN }, hostOverrides });
  await waitForPicker(first.page, 'mock/mock-model');
  await first.page.getByTestId('open-settings').click();
  const panel = first.page.getByTestId('settings-runtime');
  await panel.scrollIntoViewIfNeeded();
  await panel.getByTestId('runtime-pick-binary').click();
  await panel.getByTestId('runtime-pick-model').click();
  await panel.getByTestId('runtime-start').click();
  await expect.poll(async () => (await statusOf(first.page)).state, { timeout: 30_000 }).toBe('ready');
  // "ready" is announced a moment before the runner's provider entry is written to the settings file: wait for the entry.
  const managedModelId = (): string | undefined => {
    const provider = (readSettings(first.dir) as { providers: { id: string; contextOverrides?: Record<string, number> }[] }).providers.find((entry) => entry.id === 'managed-llama');
    return Object.keys(provider?.contextOverrides ?? {})[0];
  };
  await expect.poll(managedModelId, { timeout: 10_000 }).toBeTruthy();
  const managedModel = `managed-llama/${managedModelId() ?? ''}`;
  // The everyday model is the runner's; "start it when waivebot starts" is left as it was: not ticked.
  await first.page.evaluate(`(async () => { const s = await window.waivebot.settings.get(); return window.waivebot.settings.set({ ...s, roles: { ...s.roles, main: ${JSON.stringify(managedModel)} } }); })()`);
  const saved = readSettings(first.dir) as { roles: { main?: string }; runtime: { autoStart: boolean } };
  expect(saved.roles.main).toBe(managedModel);
  expect(saved.runtime.autoStart).toBe(false);
  const kept = await closeApp();
  await expect.poll(() => runnerPids(STAND_IN), { timeout: 20_000 }).toEqual([]);

  // Opened again: nobody presses Start, and a message is answered by the runner's model.
  const { page } = await launch({ reuse: kept, hostOverrides });
  await expect.poll(async () => (await statusOf(page)).state, { timeout: 30_000 }).toBe('ready');
  await expect(page.getByTestId('model-picker').locator(`option[value="${managedModel}"]`)).toHaveCount(1);
  await expect(page.getByTestId('model-picker')).toHaveValue(managedModel);
  await send(page, 'Hello again');
  await expect(assistantText(page, 0)).toContainText('Hello from the stand-in runner.', { timeout: 30_000 });
  await turnOver(page);

  // The owner stops the runner. The next message says what is wrong in the page's own words, with the button that fixes it.
  await page.evaluate('window.waivebot.runtime.stop()');
  await expect.poll(async () => (await statusOf(page)).state, { timeout: 20_000 }).toBe('stopped');
  await send(page, 'Are you there?');
  const error = page.getByTestId('chat-error').last();
  await expect(error).toContainText('The built-in model runner is not running', { timeout: 20_000 });
  await expect(error).toContainText('press Start');
  await expect(error).not.toContainText('managed-llama');
  await expect(error).not.toContainText('provider');
  await turnOver(page);
  await error.getByTestId('chat-error-start-runner').click();
  await expect(error.getByTestId('chat-error-runner')).toContainText('It is running now', { timeout: 30_000 });
  await send(page, 'And now?');
  await expect(page.getByTestId('message-assistant').last()).toContainText('Hello from the stand-in runner.', { timeout: 30_000 });
  await turnOver(page);
});

test('the download path against a stand-in site: progress is shown, both files are checked, and a model whose bytes are not the expected ones is deleted and said to be wrong', async () => {
  const GIB = 1024 ** 3;
  const downloads = await startMockDownloads();
  onClose(() => downloads.close());
  const scratch = makeTempDir('wb-catalogue-');
  onClose(() => removeTempDir(scratch));
  const zip = makeZip({ 'bin/llama-server.mjs': readFileSync(STAND_IN, 'utf8'), 'bin/LICENSE': 'stand-in' });
  const model = fixtureBytes(400_000, 11);
  const tampered = Buffer.from(model);
  tampered[10] = (tampered[10] ?? 0) ^ 1;
  downloads.setFile('/builds/runner.zip', { body: zip });
  // First the wrong bytes, slowly enough to watch.
  downloads.setFile('/models/tiny-q4.gguf', { body: tampered, chunkDelayMs: 40 });
  const cataloguePath = join(scratch, 'catalogue.json');
  writeFileSync(
    cataloguePath,
    JSON.stringify({
      date: '2026-12-01',
      builds: [{ platform: process.platform, arch: process.arch, backend: 'cpu', version: 'b1', path: 'builds/runner.zip', sha256: sha256Hex(zip), bytes: zip.length, binary: 'bin/llama-server.mjs' }],
      models: [
        {
          id: 'tiny',
          label: 'Tiny stand-in',
          note: 'For tests.',
          trainedContext: 32_768,
          quants: [{ quant: 'q4', bytes: model.length, minRamBytes: 1 * GIB }],
          files: [{ quant: 'q4', path: 'models/tiny-q4.gguf', sha256: sha256Hex(model), bytes: model.length }],
        },
      ],
    }),
  );
  const { page, dir } = await launch({ hostOverrides: { managedRuntime: { nodeBinary: true, cataloguePath, downloadBase: downloads.url } } });
  await waitForPicker(page, 'mock/mock-model');
  await page.getByTestId('open-settings').click();
  const panel = page.getByTestId('settings-runtime');
  await panel.scrollIntoViewIfNeeded();
  await expect(panel.getByTestId('runtime-model-tiny')).toContainText('Tiny stand-in');
  await panel.getByTestId('runtime-install-tiny').click();
  await expect(panel.getByTestId('runtime-progress')).toBeVisible({ timeout: 15_000 });
  await expect.poll(async () => (await statusOf(page)).state, { timeout: 60_000 }).toBe('failed');
  const refused = await statusOf(page);
  expect(refused.error).toMatch(/is not the file that was expected, so it was deleted and nothing was installed/);
  await expect(panel.getByTestId('runtime-error')).toContainText('not the file that was expected');
  const models = join(dir, 'runtime', 'models');
  expect(existsSync(models) ? readdirSync(models) : []).toEqual([]);

  // The right bytes: installed, recorded, and the runner starts from what was downloaded.
  downloads.setFile('/models/tiny-q4.gguf', { body: model });
  await panel.getByTestId('runtime-install-tiny').click();
  await expect.poll(async () => (await statusOf(page)).state, { timeout: 60_000 }).toBe('installed');
  expect(readFileSync(join(models, 'tiny-q4.gguf')).equals(model)).toBe(true);
  await panel.getByTestId('runtime-start').click();
  await expect.poll(async () => (await statusOf(page)).state, { timeout: 30_000 }).toBe('ready');
  expect(downloads.requests.every((request) => request.startsWith('GET /builds/') || request.startsWith('GET /models/'))).toBe(true);
});
