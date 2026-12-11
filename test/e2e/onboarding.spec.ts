import { expect, test } from '@playwright/test';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { startMockLlmServer } from '../fixtures/mockLlmServer';
import { closeApp, closeCurrent, launch, onClose, scanTargets, TEST_KEY } from './harness';
import {
  assistantText,
  chatRequests,
  choice,
  countInput,
  dropFiles,
  guideStep,
  readSettings,
  recordExternalLinks,
  recordGuideSteps,
  send,
} from './helpers';

test.afterEach(closeCurrent);

const HELLO_REPLY = /^You said: .+/;
const HEALTH_ROWS = ['health-reachable', 'health-speed', 'health-context', 'health-tools'];

interface SavedOnboarding {
  status: string;
  completed: string[];
  goal?: string;
}

function onboardingOf(dir: string): SavedOnboarding {
  return readSettings(dir).onboarding as SavedOnboarding;
}

test('a model running on this PC: a real reply in at most three clicks and no typing', async () => {
  const { page, server } = await launch({
    fresh: true,
    server: { callsEchoTool: true },
    env: (s) => scanTargets({ localPorts: [s.port] }),
  });
  const input = await countInput(page);
  await expect(page.getByTestId('guide')).toBeVisible();

  // Found without being asked to look.
  await expect(choice(page, 'use-model')).toContainText('mock-model');
  await input.tap(choice(page, 'use-model'));

  // The check runs in view and every row gets an answer.
  await expect(page.getByTestId('guide-health-result')).toBeVisible();
  for (const row of HEALTH_ROWS) {
    await expect(page.getByTestId(row)).toBeVisible();
    await expect(page.getByTestId(row)).not.toHaveAttribute('data-status', 'checking');
  }
  await expect(page.getByTestId('health-problem')).toHaveCount(0);

  const steps = await recordGuideSteps(page);
  await input.tap(choice(page, 'say-hello'));
  await expect(assistantText(page, 0)).toHaveText(HELLO_REPLY);
  await expect(page.getByTestId('message-user')).toHaveCount(1);
  // The next question waited for the reply instead of appearing on top of it.
  await expect(page.getByTestId('guide-goals')).toBeVisible();
  expect(await steps()).toEqual(['handoff', 'answering', 'goals']);

  expect(input.taps()).toBeLessThanOrEqual(3);
  // The page's own count agrees: nothing was clicked or typed behind the test's back.
  expect(await input.seen()).toEqual({ clicks: input.taps(), keys: 0 });
  test.info().annotations.push({ type: 'clicks to first reply', description: String(input.taps()) });
  console.log(`clicks to first reply: ${String(input.taps())}`);

  // The reply came from the model server, and the guide's own words never went to it.
  // The last request is the chat turn itself (the health check came before it); it is an ordinary agent request.
  const last = chatRequests(server).at(-1)?.body as { messages: { role: string; content: string }[]; tools?: unknown[] };
  expect(last.messages.filter((m) => m.role === 'user')).toHaveLength(1);
  expect(Array.isArray(last.tools)).toBe(true);
  const sent = JSON.stringify(last.messages);
  for (const guideWords of ['guide', 'You can start chatting now', 'Say hello', 'What would you like', 'Use a different model', 'Finish setting up']) {
    expect(sent).not.toContain(guideWords);
  }
});

test('skipping the guide with a model on this PC leaves a chat that simply works', async () => {
  const { page, server } = await launch({ fresh: true, env: (s) => scanTargets({ localPorts: [s.port] }) });
  await expect(page.getByTestId('guide')).toBeVisible();
  await page.getByTestId('guide-skip').click();
  await expect(page.getByTestId('guide')).toHaveCount(0);
  // Nothing was chosen in the guide, so the model is picked the ordinary way: in Settings.
  await page.getByTestId('open-settings').click();
  await page.getByTestId('provider-url').fill(`${server.url}/v1`);
  await page.getByTestId('add-provider-button').click();
  await expect(page.locator('[data-testid="provider-row"]').first()).toContainText('models available');
  await page.getByTestId('close-settings').click();
  await page.getByTestId('model-picker').selectOption({ index: 1 });
  await send(page, 'hello after skipping');
  await expect(assistantText(page, 0)).toHaveText('You said: hello after skipping');
  await expect(page.getByTestId('send-button')).toBeVisible();
});

test('nothing on this PC: "Look on my network" shows progress, finds a server and gets a reply', async () => {
  const second = await startMockLlmServer();
  onClose(() => second.close());
  const { page, dir } = await launch({
    fresh: true,
    env: scanTargets({ localPorts: [], scanPorts: [second.port] }),
  });
  await expect(page.getByTestId('guide-nothing-found')).toBeVisible();
  const steps = await recordGuideSteps(page);
  await page.evaluate(`(() => {
    window.__progress = [];
    window.waivebot.providers.onScanProgress((p) => window.__progress.push(p));
  })()`);

  await choice(page, 'scan-network').click();
  await expect(choice(page, 'use-model')).toContainText('mock-model');
  expect(await steps()).toContain('scanning');
  const progress = (await page.evaluate('window.__progress')) as { phase: string; found: number; total: number }[];
  expect(progress.length).toBeGreaterThan(0);
  expect(progress.at(-1)).toMatchObject({ phase: 'done', found: 1 });

  await choice(page, 'use-model').click();
  await choice(page, 'say-hello').click();
  await expect(assistantText(page, 0)).toHaveText(HELLO_REPLY);
  expect(chatRequests(second).length).toBeGreaterThan(0);

  // Remembered for the next launch, as an address and nothing else.
  await expect.poll(() => existsSync(join(dir, 'scan-cache.json'))).toBe(true);
  const providers = readSettings(dir).providers as { baseUrl: string }[];
  expect(providers.map((p) => p.baseUrl)).toEqual([`${second.url}/v1`]);
});

test('a server found by an earlier network look is offered at once on the next launch', async () => {
  const second = await startMockLlmServer();
  onClose(() => second.close());
  const env = scanTargets({ localPorts: [], scanPorts: [second.port] });
  const first = await launch({ fresh: true, env });
  await expect(first.page.getByTestId('guide-nothing-found')).toBeVisible();
  await choice(first.page, 'scan-network').click();
  await expect(choice(first.page, 'use-model')).toBeVisible();
  await expect.poll(() => existsSync(join(first.dir, 'scan-cache.json'))).toBe(true);

  // Nothing was chosen, so the second launch is still a first run; it must not need the scan again.
  const { page } = await launch({ fresh: true, env, reuse: await closeApp() });
  await expect(choice(page, 'use-model')).toContainText('mock-model');
  await expect(page.getByTestId('guide-nothing-found')).toHaveCount(0);
});

test('online provider: the key page opens in the browser, one pasted key is tested, and the reply uses it', async () => {
  const { app, page, server, dir } = await launch({
    fresh: true,
    env: (s) => ({
      ...scanTargets({ localPorts: [] }),
      WAIVEBOT_TEST_PROVIDER_URLS: JSON.stringify({ 'https://api.openai.com/v1': `${s.url}/v1` }),
    }),
  });
  const opened = await recordExternalLinks(app);
  await expect(page.getByTestId('guide-nothing-found')).toBeVisible();

  await choice(page, 'online').click();
  await choice(page, 'provider-openai').click();
  await choice(page, 'open-key-page').click();
  await expect.poll(opened).toEqual(['https://platform.openai.com/api-keys']);

  // One paste, from the real clipboard: no button is needed after it.
  await app.evaluate(({ clipboard }, key) => clipboard.writeText(key), TEST_KEY);
  await page.getByTestId('guide-key-input').focus();
  await page.keyboard.press('Control+V');

  // The key was accepted, the first model chosen and checked.
  await expect(page.getByTestId('guide-handoff')).toBeVisible();
  await expect(page.getByTestId('guide-key-error')).toHaveCount(0);
  const listing = server.requests.find((r) => r.method === 'GET' && r.path.endsWith('/models'));
  expect(listing?.headers.authorization).toBe(`Bearer ${TEST_KEY}`);
  const saved = readSettings(dir);
  expect((saved.roles as { main: string }).main).toBe('openai/mock-model');
  // The settings still name the real service; only the test redirect points at the mock.
  expect((saved.providers as { baseUrl: string }[])[0]?.baseUrl).toBe('https://api.openai.com/v1');
  expect(JSON.stringify(saved)).not.toContain(TEST_KEY);

  await choice(page, 'say-hello').click();
  await expect(assistantText(page, 0)).toHaveText(HELLO_REPLY);
  const chat = chatRequests(server).at(-1);
  expect(chat?.headers.authorization).toBe(`Bearer ${TEST_KEY}`);
  expect(await page.content()).not.toContain(TEST_KEY);
});

test('typing a first message instead of tapping "Say hello" moves setup on just the same', async () => {
  const { page, dir } = await launch({ fresh: true, env: (s) => scanTargets({ localPorts: [s.port] }) });
  await choice(page, 'use-model').click();
  await expect(guideStep(page, 'handoff')).toBeVisible();
  // While the guide is on screen the header carries no "Finish setting up" button to nowhere.
  await expect(page.getByTestId('setup-pill')).toHaveCount(0);

  await send(page, 'What are your opening hours?');
  await expect(assistantText(page, 0)).toHaveText(HELLO_REPLY);
  await expect(page.getByTestId('guide-goals')).toBeVisible();
  await expect(choice(page, 'say-hello')).toHaveCount(0);
  await expect.poll(() => onboardingOf(dir).completed).toContain('hello');

  // Picking Discord and backing out forgets that goal, so the next launch does not reopen the Discord steps.
  await choice(page, 'goal-discord').click();
  await expect(page.getByTestId('discord-step-create')).toBeVisible();
  await expect.poll(() => onboardingOf(dir).goal).toBe('discord');
  await choice(page, 'back-to-goals').click();
  await expect(page.getByTestId('guide-goals')).toBeVisible();
  await expect.poll(() => onboardingOf(dir).goal).toBeUndefined();
});

test('nobody is left at a dead end: with no model anywhere, the guide offers a free one', async () => {
  const { app, page } = await launch({ fresh: true, env: scanTargets({ localPorts: [] }) });
  const opened = await recordExternalLinks(app);
  await expect(page.getByTestId('guide-nothing-found')).toBeVisible();
  await choice(page, 'get-model').click();
  await expect.poll(opened).toEqual(['https://ollama.com/download']);
  await expect(page.getByTestId('guide-get-model-next')).toContainText('Look again');
  await expect(choice(page, 'restart')).toBeVisible();
});

test('skipping leaves a working app with a reminder that resumes setup', async () => {
  const { page, dir } = await launch({ fresh: true, env: scanTargets({ localPorts: [] }) });
  await page.getByTestId('guide-skip').click();
  await expect(page.getByTestId('guide')).toHaveCount(0);
  await expect(page.getByTestId('empty-state')).toBeVisible();

  await page.getByTestId('open-settings').click();
  await expect(page.getByTestId('settings-panel')).toBeVisible();
  await expect(page.getByTestId('settings-discord')).toBeVisible();
  await page.getByTestId('close-settings').click();

  await expect(page.getByTestId('setup-pill')).toBeVisible();
  await expect(page.getByTestId('setup-pill-open')).toHaveText('Finish setting up (3 left)');
  expect(onboardingOf(dir).status).toBe('skipped');

  await page.getByTestId('setup-pill-open').click();
  await expect(page.getByTestId('guide')).toBeVisible();
  await expect(page.getByTestId('guide-nothing-found')).toBeVisible();

  // The empty chat offers the same way back, in plain words.
  await page.getByTestId('guide-skip').click();
  await expect(page.getByTestId('empty-state')).toContainText('needs an AI model');
  await expect(page.getByTestId('model-picker')).toContainText('No model yet');
  await page.getByTestId('empty-finish-setup').click();
  await expect(page.getByTestId('guide-nothing-found')).toBeVisible();
});

test('setup resumes after a restart: no first run again, and the reminder shows what is left', async () => {
  const env = (s: { port: number }) => scanTargets({ localPorts: [s.port] });
  const first = await launch({ fresh: true, env });
  await choice(first.page, 'use-model').click();
  await expect(guideStep(first.page, 'handoff')).toBeVisible();
  await expect.poll(() => onboardingOf(first.dir).completed).toEqual(['model', 'health']);
  const before = onboardingOf(first.dir);
  expect(before.status).toBe('in-progress');

  const { page, dir } = await launch({ fresh: true, env, reuse: await closeApp() });
  // Straight back to where it stopped: no search, no second check.
  await expect(guideStep(page, 'handoff')).toBeVisible();
  await expect(page.getByTestId('guide-detecting')).toHaveCount(0);
  await expect(choice(page, 'use-model')).toHaveCount(0);
  await expect(page.getByTestId('setup-pill')).toHaveCount(0);
  await expect(page.getByTestId('model-picker')).toHaveValue('local/mock-model');
  expect(onboardingOf(dir)).toEqual(before);
});

test('a too-small context is explained with the fix, and the user can still carry on', async () => {
  const { page } = await launch({
    fresh: true,
    server: { models: [{ id: 'mock-model', contextLength: 4096 }], callsEchoTool: true },
    env: (s) => scanTargets({ localPorts: [s.port] }),
  });
  await choice(page, 'use-model').click();

  const problem = page.locator('[data-testid="health-problem"][data-problem-code="context-too-small"]');
  await expect(problem).toBeVisible();
  // Plain words first, and "all set" is not claimed above a warning.
  await expect(problem).toContainText('short memory');
  await expect(problem.getByTestId('health-fix')).toHaveCount(0);
  await expect(page.getByTestId('guide-handoff')).toContainText('You can start chatting now');
  await expect(choice(page, 'pick-another')).toHaveText('Use a different model');
  await page.getByTestId('health-details').click();
  await expect(problem).toContainText('4,096');
  // The fix is the one for this kind of server, not a generic line.
  await expect(problem.getByTestId('health-fix')).toContainText('--max-model-len');
  await expect(page.getByTestId('health-context')).not.toHaveAttribute('data-status', 'ok');

  await choice(page, 'say-hello').click();
  await expect(assistantText(page, 0)).toHaveText(HELLO_REPLY);
});

test('an existing user never sees the guide', async () => {
  const { page, dir } = await launch();
  await expect(page.getByTestId('chat-input')).toBeVisible();
  await expect(page.getByTestId('model-picker')).toHaveValue('mock/mock-model');
  await expect(page.getByTestId('guide')).toHaveCount(0);
  await expect(page.getByTestId('setup-pill')).toHaveCount(0);
  // The upgrade is decided when the old file is read; nothing rewrites it behind the user's back.
  expect(readSettings(dir).onboarding).toBeUndefined();
});

test('a dropped text file rides along with the next message; other file types get a friendly note', async () => {
  const { page, server } = await launch();
  await expect(page.getByTestId('chat-input')).toBeVisible();

  await dropFiles(page, [{ name: 'order.txt', type: 'text/plain', text: 'Order 4417: twelve blue mugs' }]);
  await expect(page.getByTestId('attachment-chip')).toHaveCount(1);
  await expect(page.getByTestId('attachment-chip')).toContainText('order.txt');

  await dropFiles(page, [{ name: 'photo.png', type: 'image/png', text: 'not really a picture' }]);
  await expect(page.getByTestId('attachment-note')).toContainText(`I can't read "photo.png" yet`);
  await expect(page.getByTestId('attachment-chip')).toHaveCount(1);

  await send(page, 'What was ordered?');
  await expect(assistantText(page, 0)).toBeVisible();
  const body = chatRequests(server).at(-1)?.body as { messages: { role: string; content: string }[] };
  const user = body.messages.filter((m) => m.role === 'user').at(-1)?.content ?? '';
  expect(user).toContain('What was ordered?');
  expect(user).toContain('order.txt');
  expect(user).toContain('Order 4417: twelve blue mugs');
  expect(user).not.toContain('not really a picture');
  await expect(page.getByTestId('attachment-chip')).toHaveCount(0);
  await expect(page.getByTestId('message-attachment')).toContainText('order.txt');
});

test('a page that is not on the list is not opened in the browser', async () => {
  const { app, page } = await launch({ fresh: true, env: scanTargets({ localPorts: [] }) });
  const opened = await recordExternalLinks(app);
  await expect(page.getByTestId('guide')).toBeVisible();
  expect(await page.evaluate(`window.waivebot.app.openExternal('https://example.com')`)).toBe(false);
  expect(await page.evaluate(`window.waivebot.app.openExternal('https://example.com/?next=https://discord.com')`)).toBe(false);
  expect(await opened()).toEqual([]);
});

test('O6: a key the service refuses shows the retry sentence and leaves no provider and no saved key behind', async () => {
  const { app, page, dir } = await launch({
    fresh: true,
    server: { modelsStatus: 401 },
    env: (s) => ({
      ...scanTargets({ localPorts: [] }),
      WAIVEBOT_TEST_PROVIDER_URLS: JSON.stringify({ 'https://api.openai.com/v1': `${s.url}/v1` }),
    }),
  });
  await expect(page.getByTestId('guide-nothing-found')).toBeVisible();
  await choice(page, 'online').click();
  await choice(page, 'provider-openai').click();
  await app.evaluate(({ clipboard }, key) => clipboard.writeText(key), TEST_KEY);
  await page.getByTestId('guide-key-input').focus();
  await page.keyboard.press('Control+V');

  // The owner is told, in a sentence with a next step and no status code, and stays where a new key can be pasted.
  const problem = page.getByTestId('guide-key-error');
  await expect(problem).toBeVisible();
  await expect(problem).not.toContainText('401');
  await expect(page.getByTestId('guide-handoff')).toHaveCount(0);
  await expect(page.getByTestId('guide-key-input')).toBeVisible();

  // Nothing of the failed try is kept: no provider in the settings, no key in the vault, the key nowhere on disk or on the page.
  await expect.poll(() => (readSettings(dir).providers as unknown[]).length).toBe(0);
  expect(await page.evaluate(`window.waivebot.vault.hasSecret('openai')`)).toBe(false);
  expect(JSON.stringify(readSettings(dir))).not.toContain(TEST_KEY);
  expect(await page.content()).not.toContain(TEST_KEY);
});

test('O3: dismissing the reminder hides it for good, across a restart', async () => {
  const env = scanTargets({ localPorts: [] });
  const first = await launch({ fresh: true, env });
  await first.page.getByTestId('guide-skip').click();
  await expect(first.page.getByTestId('setup-pill')).toBeVisible();
  await first.page.getByTestId('setup-pill-dismiss').click();
  await expect(first.page.getByTestId('setup-pill')).toHaveCount(0);
  await expect.poll(() => (onboardingOf(first.dir) as unknown as { checklistDismissed?: boolean }).checklistDismissed).toBe(true);

  const { page } = await launch({ fresh: true, env, reuse: await closeApp() });
  await expect(page.getByTestId('empty-state')).toBeVisible();
  await expect(page.getByTestId('guide')).toHaveCount(0);
  await expect(page.getByTestId('setup-pill')).toHaveCount(0);
});
