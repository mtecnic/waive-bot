import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { startMockOllama } from '../fixtures/mockRuntimes';
import type { MockOllamaRuntime, MockPullCall } from '../fixtures/mockRuntimes';
import { closeApp, closeCurrent, launch, onClose, scanTargets } from './harness';
import type { LaunchOptions } from './harness';
import { assistantText, auditLines, chatBodies, choice, guideStep, openPlace, readSettings, recordExternalLinks, stillFor } from './helpers';
import type { WireBody } from './helpers';

// "Download a model for me", against a stand-in for Ollama. No real Ollama and no real model is part of this:
// what the stand-in answers is what Ollama's own pages say it answers.

test.afterEach(closeCurrent);

const GB = 1_000_000_000;
const PC_16 = 16 * 1024 ** 3;
const TAG = 'qwen3.5:9b';

interface World {
  ollama: MockOllamaRuntime;
  pulls: MockPullCall[];
}

/** An Ollama that runs and has no model (or `models`). Each request to download one is kept for the test to answer. */
async function start(
  opts: { models?: string[]; memoryBytes?: number; freeBytes?: number } = {},
  launchOptions: LaunchOptions = { fresh: true },
): Promise<World & Awaited<ReturnType<typeof launch>>> {
  const pulls: MockPullCall[] = [];
  let ollama: MockOllamaRuntime | undefined;
  const app = await launch({
    server: { callsEchoTool: true },
    ...launchOptions,
    hostOverrides: { modelDownload: { memoryBytes: opts.memoryBytes ?? PC_16, freeBytes: opts.freeBytes ?? 500 * GB } },
    env: async (s) => {
      ollama = await startMockOllama({ models: opts.models ?? [], chatUpstream: s.url, defaultContext: 4096, onPull: (call) => pulls.push(call) });
      return scanTargets({ localPorts: [ollama.port] });
    },
  });
  onClose(() => ollama?.close());
  return { ...app, ollama: ollama!, pulls };
}

const offer = (page: Page, id: string) => page.getByTestId(`model-offer-${id}`);
const card = (page: Page) => page.getByTestId('model-download');

test('first run with an empty Ollama: one press downloads a model that fits, it is chosen and checked, its window is made larger, and it answers', async () => {
  const { page, dir, server, ollama, pulls } = await start();
  await expect(guideStep(page, 'nothing-found')).toBeVisible();

  // What fits a PC with 16 GB, largest first, each marked; what does not is counted and not offered.
  await expect(page.locator('[data-testid^="model-offer-"]')).toContainText(['Gemma 4 (12B)', 'Qwen 3.5 (9B)', 'Qwen 3.5 (4B)']);
  await expect(offer(page, 'qwen3.5-9b')).toContainText('fits this PC');
  await expect(offer(page, 'qwen3.5-9b')).toContainText('6.6 GB to download');
  await expect(page.getByTestId('model-download-larger')).toContainText('3 larger models');
  await expect(page.getByTestId('model-download-untested')).toContainText('24 December 2026');
  await expect(page.getByTestId('model-download-untested')).toContainText('not tried any of these models');
  // Ollama is here, so nobody is sent to its download page.
  await expect(choice(page, 'get-model')).toHaveCount(0);
  // The step is taller than the window and opens at its first line, with the best offer in sight.
  await expect(page.getByTestId('guide-nothing-found')).toBeInViewport();
  await expect(offer(page, 'gemma4-12b')).toBeInViewport();
  // Nothing starts without a press: a download that began by itself would be with the stand-in by now.
  await stillFor(page, 500);
  expect(pulls).toHaveLength(0);

  await offer(page, 'qwen3.5-9b').click();
  await expect.poll(() => pulls.length).toBe(1);
  // The name from the list and nothing else; above all not the switch that turns Ollama's own checks off.
  expect(pulls[0]!.body).toEqual({ model: TAG, stream: true });
  await expect(card(page)).toHaveAttribute('data-state', 'running');
  const progress = page.getByTestId('model-download-progress');
  await expect(progress).toHaveAttribute('data-phase', 'starting');
  pulls[0]!.line({ status: 'pulling manifest' });
  pulls[0]!.part(1, 3.3 * GB, 6.6 * GB);
  await expect(progress).toHaveAttribute('data-phase', 'downloading');
  await expect(page.getByTestId('model-download-words')).toHaveText('3.3 GB of about 6.6 GB (50%)');

  // It goes on when the owner looks at something else, and is shown there in one line.
  await expect(page.getByTestId('model-download-bar')).toHaveCount(0);
  await openPlace(page, 'activity');
  await expect(page.getByTestId('model-download-bar')).toBeVisible();
  pulls[0]!.part(1, 6.6 * GB, 6.6 * GB);
  pulls[0]!.line({ status: 'verifying sha256 digest' });
  await expect(page.getByTestId('model-download-bar').getByTestId('model-download-progress')).toHaveAttribute('data-phase', 'checking');
  await openPlace(page, 'chat');
  await expect(card(page)).toHaveAttribute('data-state', 'running');

  // There: taken without another question, and checked like any model the look finds.
  pulls[0]!.success();
  await expect(page.getByTestId('guide-health-result')).toBeVisible({ timeout: 30_000 });
  expect((readSettings(dir).roles as { main?: string }).main).toBe(`ollama/${TAG}`);
  // Ollama gave it 4,096, which it can say only once the model has answered. The check says so and has the fix.
  await expect(page.getByTestId('health-context')).toHaveAttribute('data-status', /fail|warn|problem/);
  await page.getByTestId('health-fix-context').click();
  await expect.poll(() => ollama.installed().length, { timeout: 30_000 }).toBe(2);
  const create = ollama.posts.find((post) => post.path === '/api/create')!.body as { model: string; from: string; parameters: { num_ctx: number } };
  expect(create).toMatchObject({ from: TAG, parameters: { num_ctx: 32_768 } });
  await expect.poll(() => (readSettings(dir).roles as { main?: string }).main, { timeout: 20_000 }).toBe(`ollama/${create.model}`);
  await expect(page.getByTestId('health-reachable')).toHaveAttribute('data-status', /ok|pass|good/, { timeout: 30_000 });

  await choice(page, 'say-hello').click();
  await expect(assistantText(page, 0)).toBeVisible();
  expect((chatBodies(server).at(-1) as WireBody).model).toBe(create.model);
  // One download, asked for once, and on record as what the owner did.
  expect(pulls).toHaveLength(1);
  await expect(page.getByTestId('model-download-bar')).toHaveCount(0);
  await expect.poll(() => auditLines(dir).filter((line) => line.action === 'model-download').map((line) => [line.status, line.resource])).toEqual([
    ['started', TAG],
    ['done', TAG],
  ]);
});

test('a download that stops half way says why and goes on with one press; the owner can stop it too', async () => {
  const { page, pulls } = await start();
  await offer(page, 'qwen3.5-4b').click();
  await expect.poll(() => pulls.length).toBe(1);
  pulls[0]!.part(1, 1 * GB, 3.3 * GB);
  await expect(page.getByTestId('model-download-words')).toHaveText(/^1\.0 GB/);
  pulls[0]!.line({ error: 'write /models/blobs/x: no space left on device' });
  pulls[0]!.end();
  await expect(card(page)).toHaveAttribute('data-reason', 'disk-full');
  await expect(page.getByTestId('model-download-ended')).toContainText('The disk is full');
  // What Ollama wrote is not repeated where the app has words of its own.
  await expect(page.locator('body')).not.toContainText('blobs');

  await page.getByTestId('model-download-again').click();
  await expect.poll(() => pulls.length).toBe(2);
  expect(pulls[1]!.model).toBe('qwen3.5:4b');
  pulls[1]!.part(1, 2 * GB, 3.3 * GB);
  await expect(page.getByTestId('model-download-words')).toHaveText(/^2\.0 GB/);
  await page.getByTestId('model-download-stop').click();
  await expect(card(page)).toHaveAttribute('data-state', 'cancelled');
  // Closing the connection is what stops Ollama.
  await pulls[1]!.closed;
  await page.getByTestId('model-download-other').click();
  await expect(offer(page, 'qwen3.5-9b')).toBeVisible();
  // Nothing was chosen on the way.
  expect(await page.evaluate('window.waivebot.settings.get().then((s) => [s.providers.length, s.roles.main ?? null])')).toEqual([0, null]);
});

test('too little free space is said before anything is downloaded, and the owner can go ahead; quitting ends the download, and it does not start again by itself', async () => {
  const { page, pulls, ollama } = await start({ freeBytes: 2 * GB });
  // The list is still there after a look on the network that found nothing.
  await choice(page, 'scan-network').click();
  await expect(guideStep(page, 'scan-none')).toBeVisible();
  await offer(page, 'qwen3.5-9b').click();
  const refused = page.getByTestId('model-download-refused');
  await expect(refused).toHaveAttribute('data-reason', 'low-disk');
  await expect(refused).toContainText('2.0 GB free');
  await expect(refused).toContainText('about 7.1 GB');
  expect(pulls).toHaveLength(0);
  await page.getByTestId('model-download-anyway').click();
  await expect.poll(() => pulls.length).toBe(1);
  await expect(card(page)).toHaveAttribute('data-state', 'running');

  const kept = await closeApp();
  // Closed by the app on its way out: that is what stops Ollama.
  await pulls[0]!.closed;
  const again = await launch({ fresh: true, reuse: kept, env: scanTargets({ localPorts: [ollama.port] }), hostOverrides: { modelDownload: { memoryBytes: PC_16 } } });
  await expect(offer(again.page, 'qwen3.5-9b')).toBeVisible();
  // A download that went on by itself after the start would be with the stand-in by now.
  await stillFor(again.page, 500);
  expect(pulls).toHaveLength(1);
});

test('a PC with too little memory is told so and shown the way to an online model; without Ollama the link stays, and "Look again" leads to the list', async () => {
  const small = await start({ memoryBytes: 8 * 1024 ** 3 });
  await expect(small.page.getByTestId('model-download-none')).toContainText('8 GB of memory');
  await expect(small.page.getByTestId('model-download-none')).toContainText('online');
  await expect(small.page.locator('[data-testid^="model-offer-"]')).toHaveCount(0);
  await expect(choice(small.page, 'online')).toBeVisible();
  await closeCurrent();

  // No Ollama yet: the guide says to install it and come back. It is there on the second look, without a model.
  let ollama = await startMockOllama({ models: [] });
  const { port } = ollama;
  await ollama.close();
  const { app, page } = await launch({ fresh: true, hostOverrides: { modelDownload: { memoryBytes: PC_16 } }, env: scanTargets({ localPorts: [port] }) });
  onClose(() => ollama.close());
  const opened = await recordExternalLinks(app);
  await expect(choice(page, 'get-model')).toContainText('install Ollama');
  await expect(card(page)).toHaveCount(0);
  await choice(page, 'get-model').click();
  await expect.poll(opened).toEqual(['https://ollama.com/download']);
  ollama = await startMockOllama({ models: [], port });
  await choice(page, 'restart').click();
  await expect(offer(page, 'qwen3.5-9b')).toBeVisible();
});

test('Settings: with an Ollama connected another model can be downloaded, and one press makes it the everyday model and checks it', async () => {
  const { page, pulls, dir, ollama } = await start({ models: ['small:1b'] });
  await choice(page, 'use-model').click();
  await expect(page.getByTestId('guide-health-result')).toBeVisible();
  await page.getByTestId('guide-skip').click();

  await page.getByTestId('open-settings').click();
  await page.getByTestId('model-download-open').click();
  await offer(page, 'gemma4-12b').click();
  await expect.poll(() => pulls.length).toBe(1);
  pulls[0]!.part(1, 1 * GB, 7.7 * GB);
  await expect(page.getByTestId('model-download-words')).toHaveText(/^1\.0 GB/);
  // Closed, it goes on below the page; the line leads back.
  await page.getByTestId('close-settings').click();
  await expect(page.getByTestId('model-download-bar')).toBeVisible();
  pulls[0]!.success();
  await expect(page.getByTestId('model-download-bar')).toHaveAttribute('data-state', 'done');
  expect((readSettings(dir).roles as { main?: string }).main).toBe('ollama/small:1b');
  await page.getByTestId('model-download-bar-show').click();

  await page.getByTestId('model-download-use').click();
  await expect.poll(() => (readSettings(dir).roles as { main?: string }).main).toBe('ollama/gemma4:12b');
  // The same check and the same fix as in the guide.
  await page.getByTestId('health-fix-context').click({ timeout: 30_000 });
  await expect.poll(() => (readSettings(dir).roles as { main?: string }).main, { timeout: 30_000 }).toContain('ctx32k');
  expect(ollama.installed()).toContain('gemma4:12b');
  expect((readSettings(dir).providers as unknown[]).length).toBe(1);
  // In use, so nothing is left to say about it below the page.
  await page.getByTestId('close-settings').click();
  await expect(page.getByTestId('settings-panel')).toHaveCount(0);
  await expect(page.getByTestId('model-download-bar')).toHaveCount(0);
  await page.getByTestId('open-settings').click();
  await expect(page.getByTestId('model-download-open')).toBeVisible();
});
