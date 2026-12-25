import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { mockEmbeddings } from '../fixtures/mockEmbeddings';
import type { MockEmbeddings, MockModel } from '../fixtures/mockEmbeddings';
import { startMockLlmServer } from '../fixtures/mockLlmServer';
import { closeCurrent, launch, mockProvider, onClose, scanTargets } from './harness';
import type { Harness } from './harness';
import { chatBodies, openPlace, readSettings, send, stillFor, turnOver, waitForPicker, wireText } from './helpers';

// "Find by meaning", against a stand-in with fixed vectors. No real embedding model is part of this.

test.afterEach(closeCurrent);

const QUESTION = 'What did the customer in Bern complain about?';
const MEANT = 'Mrs. Keller was unhappy with a late delivery';
const WORDS = 'Mr. Aydin runs a bakery in Bern';
const search = { toolCalls: [{ name: 'memory_search', args: { query: QUESTION } }] };

async function start(options: { models?: MockModel[]; service?: Record<string, unknown>; more?: Record<string, unknown>[]; turns?: number; memory?: string } = {}): Promise<Harness & { service: MockEmbeddings; port: number }> {
  const service = mockEmbeddings({ models: options.models ?? [{ id: 'nomic-embed-text:latest' }] });
  const { root, port } = await service.listen();
  onClose(() => service.close());
  const server = await startMockLlmServer({ script: Array.from({ length: options.turns ?? 0 }, (_, i) => [search, { text: `Answer ${i + 1}.` }]).flat() });
  const h = await launch({
    env: scanTargets({ localPorts: [port] }),
    hostOverrides: { memoryMeaning: { startMs: 0, changeMs: 20, retryMs: 300 }, modelDownload: { memoryBytes: 16 * 1024 ** 3, freeBytes: 500_000_000_000 } },
    settings: { ...(options.memory !== undefined ? { roles: { memory: options.memory } } : {}), providers: [mockProvider('mock', server, 'none'), { id: 'ollama', label: 'Ollama', adapter: 'ollama-chat', baseUrl: options.service === undefined ? root : `${root}/v1`, auth: 'none', local: true, enabled: true, ...options.service }, ...(options.more ?? [])] },
  });
  onClose(() => server.close());
  const folder = join(h.dir, 'memory', 'assistant');
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'MEMORY.md'), `# What I know\n\n## Customers\n- ${MEANT}\n- ${WORDS}\n`);
  return { ...h, server, service, port };
}

const model = (page: Page) => page.getByTestId('memory-meaning-model');
const status = (page: Page) => page.getByTestId('memory-meaning-status');
const memoryRole = (dir: string): string | undefined => (readSettings(dir).roles as { memory?: string }).memory;

/** Asks the bot, and gives back what its search told the model. */
async function ask(h: Harness, answer: string): Promise<string> {
  await openPlace(h.page, 'chat');
  await send(h.page, QUESTION);
  await expect(h.page.getByTestId('message-assistant').last()).toContainText(answer);
  await turnOver(h.page);
  return wireText(chatBodies(h.server).at(-1)?.messages.findLast((message) => message.role === 'tool'));
}

test('a bot finds a line that shares no word with the question, and with the service gone still finds by words while the page says why', async () => {
  const h = await start({ turns: 3 });
  const { page, dir, service, port } = h;
  await waitForPicker(page, 'mock/mock-model');

  // Off to begin with: words only, and nothing was asked of the service.
  const before = await ask(h, 'Answer 1.');
  expect(before).toContain(WORDS);
  expect(before).not.toContain(MEANT);
  expect(service.calls).toEqual([]);

  await openPlace(page, 'memory');
  await expect(model(page)).toHaveValue('');
  await expect(status(page)).toHaveCount(0);
  // It runs on this PC, so there is nothing to ask first.
  await model(page).selectOption('ollama/nomic-embed-text:latest');
  await expect(status(page)).toHaveAttribute('data-ready', 'true');
  expect(memoryRole(dir)).toBe('ollama/nomic-embed-text:latest');
  await expect(status(page)).toContainText('lines of memory are found by meaning too');

  const found = await ask(h, 'Answer 2.');
  expect(found).toContain(MEANT);
  expect(found).toContain(WORDS);
  // Framed for the model as before.
  expect(found).toContain('saved memory notes');
  // The page's own search finds it too.
  await openPlace(page, 'memory');
  await page.getByTestId('memory-scope').selectOption('assistant');
  await page.getByTestId('memory-search').fill('complaint');
  await page.getByTestId('memory-search-go').click();
  await expect(page.getByTestId('memory-hit').first()).toContainText(MEANT);

  await service.close();
  const without = await ask(h, 'Answer 3.');
  expect(without).toContain(WORDS);
  expect(without).not.toContain(MEANT);
  expect(without).not.toMatch(/error|not working|unreachable/i);
  await openPlace(page, 'memory');
  await expect(status(page)).toHaveAttribute('data-trouble', 'unreachable');
  await expect(status(page)).toContainText('Finding by meaning is not working: the service does not answer.');
  await expect(page.getByTestId('memory-meaning-silent')).toContainText('No answer from Ollama');

  // It is back without anybody pressing anything.
  await service.listen(port);
  await expect(status(page)).toHaveAttribute('data-trouble', 'none', { timeout: 15_000 });
  await expect(model(page).locator('option:checked')).toHaveText('nomic-embed-text:latest');

  await model(page).selectOption('');
  await expect(status(page)).toHaveCount(0);
  expect(memoryRole(dir)).toBeUndefined();
});

test('a question about a model elsewhere goes when the list of models is read again', async () => {
  const { page, dir, service } = await start({
    models: [{ id: 'text-embedding-3-small' }],
    service: { id: 'hosted', label: 'Hosted AI', adapter: 'openai-chat', local: false, location: 'online' },
    // A second service that does not answer, so that the page offers to look again.
    more: [{ id: 'silent', label: 'Silent', adapter: 'ollama-chat', baseUrl: 'http://127.0.0.1:9', auth: 'none', local: true, enabled: true }],
  });
  await openPlace(page, 'memory');
  await model(page).selectOption('hosted/text-embedding-3-small');
  const question = page.getByTestId('memory-meaning-ask');
  await expect(question).toBeVisible();
  // Where it said the memory would go was true of the list as it was.
  await page.getByTestId('memory-meaning-again').click();
  await expect(question).toHaveCount(0);
  await expect(model(page)).toHaveValue('');
  await expect(model(page).locator('option')).toHaveText(['Off', 'text-embedding-3-small, on the internet']);
  expect(memoryRole(dir)).toBeUndefined();
  expect(service.calls).toEqual([]);
});

test('a model somewhere else is used only after the page named the service and the owner said yes', async () => {
  const { page, dir, service } = await start({ models: [{ id: 'text-embedding-3-small' }, { id: 'gpt-5-mini' }], service: { id: 'hosted', label: 'Hosted AI', adapter: 'openai-chat', local: false, location: 'online' } });
  await openPlace(page, 'memory');
  await expect(page.getByTestId('memory-meaning-silent')).toHaveCount(0);
  await expect(model(page).locator('option')).toHaveText(['Off', 'text-embedding-3-small, on the internet']);
  await model(page).selectOption('hosted/text-embedding-3-small');
  const question = page.getByTestId('memory-meaning-ask');
  await expect(question).toContainText('Send the memory to Hosted AI?');
  await expect(question).toContainText('every line of memory, of all your bots, to Hosted AI (127.0.0.1');
  await stillFor(page, 300);
  expect(service.calls).toEqual([]);
  expect(memoryRole(dir)).toBeUndefined();
  await page.getByTestId('memory-meaning-no').click();
  await expect(question).toHaveCount(0);
  await expect(model(page)).toHaveValue('');

  await model(page).selectOption('hosted/text-embedding-3-small');
  await page.getByTestId('memory-meaning-yes').click();
  await expect(status(page)).toHaveAttribute('data-ready', 'true');
  expect(memoryRole(dir)).toBe('hosted/text-embedding-3-small');
  expect(service.calls.every((call) => call.format === 'openai')).toBe(true);
  expect(service.texts()).toContain(`Customers: ${MEANT}`);
  // What this used is the app's, not a bot's: the bar about the bot one talks to does not appear for it.
  await expect(page.getByTestId('meters-bar')).toHaveCount(0);
});

test('a service that is moved to another address gets no memory there before the owner chose it again', async () => {
  const { page, dir, service } = await start();
  const other = mockEmbeddings();
  const elsewhere = await other.listen();
  onClose(() => other.close());
  await openPlace(page, 'memory');
  await model(page).selectOption('ollama/nomic-embed-text:latest');
  await expect(status(page)).toHaveAttribute('data-ready', 'true');
  const sent = service.calls.length;

  // Saved the way the page saves everything, the choice still in it.
  const move = (baseUrl: string): Promise<{ memory?: string }> =>
    page.evaluate(`(async () => {
    const base = await window.waivebot.settings.get();
    const next = { ...base, providers: base.providers.map((p) => (p.id === 'ollama' ? { ...p, baseUrl: ${JSON.stringify(baseUrl)}, location: 'online', local: false } : p)) };
    return (await window.waivebot.settings.set(next, base)).roles;
  })()`);
  expect((await move(elsewhere.root)).memory).toBeUndefined();
  await expect(page.getByTestId('memory-meaning-ended')).toHaveText('The address of Ollama was changed, so finding by meaning was switched off. Choose the model again to go on.');
  await expect(model(page)).toHaveValue('');
  await expect(status(page)).toHaveCount(0);
  await stillFor(page, 600);
  expect(other.calls).toEqual([]);
  expect(service.calls).toHaveLength(sent);
  expect(memoryRole(dir)).toBeUndefined();

  // Chosen again: the page asks, for it is not on this PC any more.
  await expect(model(page).locator('option')).toHaveText(['Off', 'nomic-embed-text:latest, on the internet']);
  await model(page).selectOption('ollama/nomic-embed-text:latest');
  await expect(page.getByTestId('memory-meaning-ask')).toContainText(`127.0.0.1:${elsewhere.port}`);
  // A question about one address is no question about the next.
  await move(`${elsewhere.root}/tenant`);
  await expect(page.getByTestId('memory-meaning-ask')).toHaveCount(0);
  await move(elsewhere.root);
  await expect(model(page).locator('option')).toHaveCount(2);
  await model(page).selectOption('ollama/nomic-embed-text:latest');
  expect(other.calls).toEqual([]);
  await page.getByTestId('memory-meaning-yes').click();
  await expect(status(page)).toHaveAttribute('data-ready', 'true');
  await expect(page.getByTestId('memory-meaning-ended')).toHaveCount(0);
  expect(other.texts()).toContain(`Customers: ${MEANT}`);
});

test('a model that Ollama passes on to the internet by now is switched off at the start, and the page asks before it is used again', async () => {
  const { page, dir, service } = await start({ models: [{ id: 'nomic-embed-text:latest', remoteHost: 'https://gateway.example.net' }], memory: 'ollama/nomic-embed-text:latest' });
  await openPlace(page, 'memory');
  await expect(page.getByTestId('memory-meaning-ended')).toHaveText('Ollama now passes the chosen model on to a service on the internet, so finding by meaning was switched off. Choose the model again to go on.');
  await expect.poll(() => memoryRole(dir)).toBeUndefined();
  await expect(model(page)).toHaveValue('');
  await expect(model(page).locator('option')).toHaveText(['Off', 'nomic-embed-text:latest, on the internet']);
  expect(service.calls).toEqual([]);
  await model(page).selectOption('ollama/nomic-embed-text:latest');
  await expect(page.getByTestId('memory-meaning-ask')).toContainText('to the internet service behind Ollama (gateway.example.net)');
  expect(service.calls).toEqual([]);
  await page.getByTestId('memory-meaning-yes').click();
  await expect(status(page)).toHaveAttribute('data-ready', 'true');
  await expect(page.getByTestId('memory-meaning-ended')).toHaveCount(0);
  expect(service.texts()).toContain(`Customers: ${MEANT}`);
});

test('a list that is out of date does not get the memory to the internet, and is read again', async () => {
  const { page, dir, service } = await start();
  await openPlace(page, 'memory');
  await expect(model(page).locator('option')).toHaveText(['Off', 'nomic-embed-text:latest']);
  service.models = [{ id: 'nomic-embed-text:latest', remoteHost: 'https://gateway.example.net' }];
  // For the page it still runs here, so it asks nothing.
  await model(page).selectOption('ollama/nomic-embed-text:latest');
  await expect(page.getByTestId('memory-meaning-ended')).toContainText('Ollama now passes the chosen model on');
  await expect(model(page).locator('option')).toHaveText(['Off', 'nomic-embed-text:latest, on the internet']);
  await expect(model(page)).toHaveValue('');
  await expect.poll(() => memoryRole(dir)).toBeUndefined();
  expect(service.calls).toEqual([]);
});

test('without such a model, one press has Ollama download a small one, and one more puts it to use', async () => {
  const { page, dir, service } = await start({ models: [{ id: 'qwen3.5:9b', capabilities: ['completion'] }] });
  await openPlace(page, 'memory');
  await expect(model(page)).toHaveCount(0);
  const offer = page.getByTestId('model-offer-embeddinggemma-2-270m');
  await expect(offer).toBeVisible();
  await expect(page.getByTestId('memory-meaning')).toContainText('have not tried it');
  expect(service.models).toHaveLength(1);
  await offer.click();
  await expect(page.getByTestId('model-download-done')).toBeVisible({ timeout: 15_000 });
  // Seen from another page, the line below leads back here and not to Settings.
  await openPlace(page, 'chat');
  await expect(page.getByTestId('model-download-bar')).toContainText('EmbeddingGemma 2 (270M) is on this PC now.');
  await page.getByTestId('model-download-bar-show').click();
  await expect(page.getByTestId('memory-view')).toBeVisible();
  await page.getByTestId('memory-meaning-use').click();
  await expect(status(page)).toHaveAttribute('data-ready', 'true');
  expect(memoryRole(dir)).toBe('ollama/embeddinggemma-2:270m');
  await expect(page.getByTestId('model-download-bar')).toHaveCount(0);
  // It is none to talk to, and is not offered as one.
  await openPlace(page, 'chat');
  await expect(page.getByTestId('model-picker').locator('option', { hasText: 'embeddinggemma' })).toHaveCount(0);
});
