import { expect, test } from '@playwright/test';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { startMockLlmServer } from '../fixtures/mockLlmServer';
import { closeCurrent, launch, TEST_KEY } from './harness';
import { SLOW_MACHINE } from '../fixtures/waits';
import { assistantText, BRIDGE_MEMBERS, chatRequests, killHost, openPlace, send, stillFor, turnOver, waitForNewHost, waitForPicker } from './helpers';

test.afterEach(closeCurrent);

test('window opens and the model picker lists the mock model', async () => {
  const { page } = await launch();
  await expect(page.getByTestId('chat-input')).toBeVisible();
  const picker = page.getByTestId('model-picker');
  await expect(picker.locator('option[value="mock/mock-model"]')).toHaveText('mock-model');
  await expect(picker.locator('option[value="mock/mock-small"]')).toHaveCount(1);
  await expect(picker).toHaveValue('mock/mock-model');
});

test('a sent message streams in incrementally and a transcript is written', async () => {
  const { page, server, dir } = await launch();
  await waitForPicker(page, 'mock/mock-model');
  server.setScenario({ name: 'slow', delayMs: 300 });

  await send(page, 'hello');
  await expect(page.getByTestId('message-user')).toHaveText('hello');

  // Sample the reply while it grows; the mock sends "You ", "said: ", "hello" 300 ms apart.
  const lengths = new Set<number>();
  const text = assistantText(page, 0);
  const deadline = Date.now() + 15_000;
  let latest = '';
  while (Date.now() < deadline) {
    latest = (await text.count()) > 0 ? ((await text.textContent()) ?? '') : '';
    if (latest.length > 0) lengths.add(latest.length);
    if (latest === 'You said: hello') break;
    await page.waitForTimeout(40);
  }
  expect(latest).toBe('You said: hello');
  const partial = [...lengths].filter((n) => n < 'You said: hello'.length);
  expect(partial.length, `observed lengths ${[...lengths].join(',')}`).toBeGreaterThanOrEqual(2);

  await expect(page.getByTestId('send-button')).toBeVisible();
  await expect(page.getByTestId('chat-error')).toHaveCount(0);

  // (f) transcript on disk
  const sessions = join(dir, 'sessions');
  await expect.poll(() => (existsSync(sessions) ? readdirSync(sessions).filter((f) => f.endsWith('.jsonl')).length : 0)).toBe(1);
  const file = join(sessions, readdirSync(sessions).filter((f) => f.endsWith('.jsonl'))[0]!);
  await expect
    .poll(() => readFileSync(file, 'utf8').trim().split('\n').length)
    .toBe(3);
  const records = readFileSync(file, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as { kind: string; content: string; outcome?: string });
  expect(records.map((r) => r.kind)).toEqual(['user', 'assistant', 'turn-end']);
  expect(records[2]!.outcome).toBe('done');
  expect(records[0]!.content).toBe('hello');
  expect(records[1]!.content).toBe('You said: hello');
});

test('P-301: from another view the run badge says work is going on, opens its chat and stops it', async () => {
  const { page, server } = await launch();
  await waitForPicker(page, 'mock/mock-model');
  server.setScenario({ name: 'slow', delayMs: 400, text: Array.from({ length: 60 }, (_, n) => `w${String(n)}`).join(' ') });

  // Nothing runs: the badge takes no room.
  await expect(page.getByTestId('run-badge')).toHaveCount(0);
  await send(page, 'hello');
  await expect(assistantText(page, 0)).toContainText('w0');

  // On another page the badge is there, with both buttons.
  await openPlace(page, 'memory');
  const badge = page.getByTestId('run-badge');
  await expect(badge).toBeVisible();
  await expect(badge).toContainText('Running in');
  await expect(badge).toHaveAttribute('data-run-kind', 'chat');
  await expect(badge.getByTestId('run-open')).toBeEnabled();
  await expect(badge.getByTestId('run-stop')).toBeEnabled();

  // Open lands on that conversation, still running.
  await badge.getByTestId('run-open').click();
  await expect(page.getByTestId('chat-input')).toBeVisible();
  await expect(page.getByTestId('message-user')).toHaveText('hello');
  await expect(page.getByTestId('stop-button')).toBeVisible();

  // Stop, pressed from another page, ends the run: the badge goes and the server sees the disconnect.
  await openPlace(page, 'memory');
  await page.getByTestId('run-badge').getByTestId('run-stop').click();
  await expect(page.getByTestId('run-badge')).toHaveCount(0);
  await expect.poll(() => chatRequests(server)[0]?.clientDisconnected).toBe(true);
  expect(chatRequests(server)[0]!.completed).toBe(false);
  await openPlace(page, 'chat');
  await turnOver(page);
});

test('when a task starts or ends while another page is open, nothing on that page moves', async () => {
  const { app, page, server } = await launch();
  await waitForPicker(page, 'mock/mock-model');
  // The strip above the page is there from the first task on.
  await send(page, 'hello');
  await turnOver(page);
  await expect(page.getByTestId('meters-bar')).toBeVisible();
  server.setScenario({ name: 'slow', delayMs: 250, text: 'one two three four five six seven eight' });
  const tab = page.getByTestId('mail-tab-messages');
  const badge = page.getByTestId('run-badge');
  const startAndOpenMail = async (): Promise<void> => {
    await openPlace(page, 'chat');
    await send(page, 'A longer question, so that the line about the running task has a long name to show beside what it is using');
    await page.getByTestId('nav-mail').click();
    await expect(badge).toBeVisible();
  };

  await page.getByTestId('nav-mail').click();
  const idle = await tab.boundingBox();
  await startAndOpenMail();
  expect(await tab.boundingBox()).toEqual(idle);
  await expect(badge).toHaveCount(0);
  expect(await tab.boundingBox()).toEqual(idle);

  // In a narrow window the running task has a row of its own. When the task ends the row stays, until another page is opened.
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(820, 700));
  await expect.poll(() => page.evaluate('window.innerWidth')).toBeLessThan(840);
  const narrowIdle = await tab.boundingBox();
  await startAndOpenMail();
  const narrow = await tab.boundingBox();
  expect(narrow!.y).toBeGreaterThan(narrowIdle!.y);
  await expect(badge).toHaveCount(0);
  expect(await tab.boundingBox()).toEqual(narrow);
  await openPlace(page, 'memory');
  await page.getByTestId('nav-mail').click();
  expect(await tab.boundingBox()).toEqual(narrowIdle);
});

test('Stop ends a slow stream and the server sees the disconnect', async () => {
  const { page, server } = await launch();
  await waitForPicker(page, 'mock/mock-model');
  server.setScenario({ name: 'slow', delayMs: 250, text: 'one two three four five six seven eight nine ten eleven twelve' });

  await send(page, 'hello');
  await expect(assistantText(page, 0)).toContainText('one');
  await page.getByTestId('stop-button').click();

  await expect(page.getByTestId('send-button')).toBeVisible();
  await expect(page.getByTestId('stop-button')).toHaveCount(0);
  await expect(page.getByTestId('message-assistant')).toContainText('Stopped.');
  await expect.poll(() => chatRequests(server)[0]?.clientDisconnected).toBe(true);
  expect(chatRequests(server)[0]!.completed).toBe(false);

  const stopped = (await assistantText(page, 0).textContent()) ?? '';
  expect(stopped).not.toContain('twelve');
  // The composer works again afterwards.
  server.setScenario('text');
  await send(page, 'again');
  await expect(assistantText(page, 1)).toHaveText('You said: again');
});

test('the page has no Node access and the bridge exposes no port or ipcRenderer', async () => {
  const { page } = await launch();
  await expect(page.getByTestId('chat-input')).toBeVisible();
  expect(await page.evaluate('typeof window.require')).toBe('undefined');
  expect(await page.evaluate('typeof window.process')).toBe('undefined');
  expect(await page.evaluate('typeof window.module')).toBe('undefined');
  expect(await page.evaluate('typeof window.waivebot')).toBe('object');

  const shape = (await page.evaluate(`(() => {
    const out = {};
    const walk = (obj, prefix, depth) => {
      for (const key of Object.keys(obj)) {
        const value = obj[key];
        const path = prefix + key;
        const isPort = typeof MessagePort !== 'undefined' && value instanceof MessagePort;
        out[path] = isPort ? 'MessagePort' : typeof value;
        if (value !== null && typeof value === 'object' && depth < 4) walk(value, path + '.', depth + 1);
      }
    };
    walk(window.waivebot, '', 0);
    return out;
  })()`)) as Record<string, string>;

  // The list of members is kept in one place (helpers.ts); a method added to the bridge is added there on purpose.
  const documented = Object.entries(BRIDGE_MEMBERS).flatMap(([group, members]) => [group, ...members.map((m) => `${group}.${m}`)]);
  expect(Object.keys(shape).sort()).toEqual(documented.sort());
  for (const [path, type] of Object.entries(shape)) {
    expect(type, path).toBe(path.includes('.') ? 'function' : 'object');
    // No handle on the transport itself. ("exportTo" is a word, not a port.)
    expect(path).not.toMatch(/[Ii]pc|[Ii]nvoke|[Mm]essage[Pp]ort|(^|\.)port|Port$/);
  }
  expect(await page.evaluate('typeof window.ipcRenderer')).toBe('undefined');
  expect(await page.evaluate('typeof window.electron')).toBe('undefined');
});

test('a keyed provider fails without a key, works once one is saved, and the key never comes back', async () => {
  const { page, server, dir } = await launch({ keyed: true });
  await waitForPicker(page, 'mock/mock-model');

  await send(page, 'hello');
  const error = page.getByTestId('chat-error');
  await expect(error).toBeVisible();
  await expect(error).toHaveAttribute('data-error-kind', 'auth');
  await expect(error).toContainText('Add or check the API key in Settings');
  await expect(error).toContainText('No API key is saved for Keyed');
  await expect(page.getByTestId('send-button')).toBeVisible();
  expect(chatRequests(server)).toHaveLength(0);

  await page.getByTestId('open-settings').click();
  const row = page.locator('[data-testid="provider-row"][data-provider-id="keyed"]');
  await expect(row.getByTestId('key-status')).toHaveText('No key saved');
  await row.getByLabel('API key', { exact: true }).fill(TEST_KEY);
  await row.getByRole('button', { name: 'Save key' }).click();
  await expect(row.getByTestId('key-status')).toHaveText('Key saved');
  await expect(row.getByLabel('API key', { exact: true })).toHaveValue('');
  await page.getByTestId('close-settings').click();
  await expect(page.getByTestId('settings-panel')).toHaveCount(0);

  // Saving the key reloads the provider's model list, with the key attached.
  await waitForPicker(page, 'keyed/mock-model');

  await send(page, 'second');
  // The message that failed for want of a key was never answered, so it reaches the model together with the new one.
  await expect(assistantText(page, 1)).toHaveText(/^You said: hello\s*second$/);
  const chats = chatRequests(server);
  expect(chats).toHaveLength(1);
  expect(chats[0]!.headers['authorization']).toBe(`Bearer ${TEST_KEY}`);

  // Nothing reachable from the page hands the key back.
  const dump = (await page.evaluate(`(async () => {
    const w = window.waivebot;
    const results = {
      settings: await w.settings.get(),
      available: await w.vault.available(),
      has: await w.vault.hasSecret('keyed'),
      set: await w.vault.setSecret('mock', 'throwaway-value'),
      del: await w.vault.deleteSecret('mock'),
      models: await w.providers.listModels('keyed'),
      detect: await w.providers.detect(),
    };
    return JSON.stringify({ results, html: document.documentElement.outerHTML, vaultKeys: Object.keys(w.vault) });
  })()`)) as string;
  expect(dump).not.toContain(TEST_KEY);
  const parsed = JSON.parse(dump) as { results: { has: boolean }; vaultKeys: string[] };
  expect(parsed.results.has).toBe(true);
  // onChanged tells the page that a key was saved or removed, by the name it is kept under; it hands nothing back.
  expect(parsed.vaultKeys.sort()).toEqual(['available', 'deleteSecret', 'hasSecret', 'onChanged', 'setSecret']);
  expect(readFileSync(join(dir, 'settings.json'), 'utf8')).not.toContain(TEST_KEY);
  for (const name of readdirSync(join(dir, 'sessions'))) {
    expect(readFileSync(join(dir, 'sessions', name), 'utf8')).not.toContain(TEST_KEY);
  }
});

test('Settings > Detect completes without error when no runtime is listening', async () => {
  const { page } = await launch();
  await page.getByTestId('open-settings').click();
  const panel = page.getByTestId('settings-panel');
  await expect(panel).toBeVisible();
  const button = page.getByTestId('detect-button');
  await expect(button).toHaveText('Detect');
  await button.click();
  await expect(button).toHaveText('Detect');
  await expect(panel.getByText('Detection failed')).toHaveCount(0);
  const state = (await page.evaluate('window.waivebot.providers.detect()')) as unknown[];
  expect(Array.isArray(state)).toBe(true);
  if (state.length === 0) await expect(page.getByTestId('detect-empty')).toBeVisible();
});

test('chat works again after the agent host is killed and restarted', async () => {
  const { app, page, dir } = await launch();
  await waitForPicker(page, 'mock/mock-model');
  await send(page, 'before');
  await expect(assistantText(page, 0)).toHaveText('You said: before');
  // The reply is on screen a moment before the turn is recorded as finished. This test is about a host that dies
  // while idle; one that dies mid-turn is the next test (and tells the model the turn was cut short).
  await turnOver(page);
  await expect
    .poll(() => {
      const sessions = join(dir, 'sessions');
      const file = existsSync(sessions) ? readdirSync(sessions).find((f) => f.endsWith('.state.json')) : undefined;
      return file === undefined ? undefined : (JSON.parse(readFileSync(join(sessions, file), 'utf8')) as { last?: { outcome?: string } }).last?.outcome;
    })
    .toBe('done');

  const before = await killHost(app);
  // The supervisor restarts the host after a short backoff and hands the page a new port.
  await waitForNewHost(app, before);

  await send(page, 'after');
  await expect(assistantText(page, 1)).toHaveText('You said: after');
  await expect(page.getByTestId('chat-error')).toHaveCount(0);
});

test('a reply that is streaming when the agent host dies ends with an error and the composer comes back', async () => {
  const { app, page, server, dir } = await launch();
  await waitForPicker(page, 'mock/mock-model');
  server.setScenario({ name: 'slow', delayMs: 300, text: 'w1 w2 w3 w4 w5 w6 w7 w8 w9 w10 w11 w12 w13 w14 w15 w16' });

  await send(page, 'long one');
  await expect(assistantText(page, 0)).toContainText('w1');
  const before = await killHost(app);

  const error = page.getByTestId('chat-error');
  await expect(error).toBeVisible();
  await expect(error).toContainText('restarted');
  await expect(page.getByTestId('send-button')).toBeVisible();
  await expect(page.getByTestId('stop-button')).toHaveCount(0);
  // The partial text stays, and is not presented as a finished answer.
  expect(await assistantText(page, 0).textContent()).not.toContain('w16');

  // The user's message was on disk before the host died.
  const sessions = join(dir, 'sessions');
  const files = readdirSync(sessions).filter((f) => f.endsWith('.jsonl'));
  expect(files).toHaveLength(1);
  const records = readFileSync(join(sessions, files[0]!), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as { kind: string; content: string });
  expect(records).toHaveLength(1);
  expect(records[0]).toMatchObject({ kind: 'user', content: 'long one' });

  await waitForNewHost(app, before);
  server.setScenario('text');
  await send(page, 'again');
  await expect(assistantText(page, 1)).toContainText('again');
  // The message the dead host never answered is still part of the conversation, and the model is told the turn was cut short.
  const last = chatRequests(server).at(-1)?.body as { messages: { role: string; content: string }[] };
  const users = JSON.stringify(last.messages.filter((m) => m.role === 'user'));
  expect(users).toContain('long one');
  expect(users).toContain('again');
  expect(users).toContain('Interrupted');
});

test('a message sent while the agent host is restarting is delivered once it is back', async () => {
  const { app, page, server } = await launch();
  await waitForPicker(page, 'mock/mock-model');
  await killHost(app);
  // Inside the supervisor's restart backoff: there is no live host yet.
  await page.waitForTimeout(250);
  await send(page, 'during restart');

  await expect(assistantText(page, 0)).toHaveText('You said: during restart', { timeout: 15_000 });
  await expect(page.getByTestId('chat-error')).toHaveCount(0);
  await expect(page.getByTestId('send-button')).toBeVisible();
  expect(chatRequests(server)).toHaveLength(1);
});

test('a provider added with a key shows the key as saved straight away', async () => {
  const { page, server } = await launch();
  await waitForPicker(page, 'mock/mock-model');
  await page.getByTestId('open-settings').click();
  await page.getByTestId('provider-preset').selectOption('openai');
  await page.getByTestId('provider-url').fill(`${server.url}/v1`);
  await page.getByTestId('provider-key').fill(TEST_KEY);
  await page.getByTestId('add-provider-button').click();

  const row = page.locator('[data-testid="provider-row"][data-provider-id="openai"]');
  await expect(row.getByTestId('key-status')).toHaveText('Key saved');
  await expect(row.getByRole('button', { name: 'Remove key' })).toBeVisible();
  await expect(row).toContainText('models available');

  await row.getByRole('button', { name: 'Remove key' }).click();
  await expect(row.getByTestId('key-status')).toHaveText('No key saved');
});

test('a saved key is not sent to an endpoint the provider is repointed at', async () => {
  const { page, server } = await launch({ keyed: true });
  const other = await startMockLlmServer();
  try {
    await waitForPicker(page, 'mock/mock-model');
    await page.evaluate(`window.waivebot.vault.setSecret('keyed', '${TEST_KEY}')`);
    expect(((await page.evaluate(`window.waivebot.providers.listModels('keyed')`)) as unknown[]).length).toBeGreaterThan(0);
    const authorised = server.requests.filter((r) => r.headers['authorization'] === `Bearer ${TEST_KEY}`).length;
    expect(authorised).toBeGreaterThan(0);

    // What script in the page could do: point the provider elsewhere, then ask for its models.
    const result = (await page.evaluate(`(async () => {
      const w = window.waivebot;
      const original = await w.settings.get();
      await w.settings.set({
        ...original,
        providers: original.providers.map((p) => (p.id === 'keyed' ? { ...p, baseUrl: '${other.url}/v1' } : p)),
      });
      let listError = '';
      try {
        await w.providers.listModels('keyed');
      } catch (e) {
        listError = String(e);
      }
      const has = await w.vault.hasSecret('keyed');
      return { listError, has };
    })()`)) as { listError: string; has: boolean };
    expect(result.listError).toContain('No API key is saved');
    expect(result.has).toBe(false);

    await send(page, 'hello');
    await expect(page.getByTestId('chat-error')).toHaveAttribute('data-error-kind', 'auth');
    expect(JSON.stringify(other.requests)).not.toContain(TEST_KEY);
    expect(other.requests.filter((r) => r.method === 'POST')).toHaveLength(0);

    // Pointing it back makes the key usable again without re-entering it.
    await page.evaluate(`(async () => {
      const w = window.waivebot;
      const s = await w.settings.get();
      await w.settings.set({
        ...s,
        providers: s.providers.map((p) => (p.id === 'keyed' ? { ...p, baseUrl: '${server.url}/v1' } : p)),
      });
    })()`);
    expect(await page.evaluate(`window.waivebot.vault.hasSecret('keyed')`)).toBe(true);
    await send(page, 'back');
    await expect(assistantText(page, 1)).toHaveText(/^You said: [\s\S]*back$/);
  } finally {
    await other.close();
  }
});

test('the page cannot navigate away, open windows or weaken its base URL', async () => {
  const { app, page } = await launch();
  await expect(page.getByTestId('chat-input')).toBeVisible();
  const url = page.url();
  expect(url).toMatch(/^file:.*index\.html$/);

  expect(await page.evaluate(`window.open('https://example.com/') === null`)).toBe(true);
  expect(app.windows()).toHaveLength(1);

  const violated = await page.evaluate(`new Promise((resolve) => {
    document.addEventListener('securitypolicyviolation', (e) => resolve(e.effectiveDirective), { once: true });
    // A limit for a failure, not a delay: the event ends this the moment it fires.
    setTimeout(() => resolve('none'), 10000);
    const base = document.createElement('base');
    base.href = 'https://example.com/';
    document.head.appendChild(base);
  })`);
  expect(violated).toBe('base-uri');

  // Last, and checked from the main process: Playwright keeps waiting for a
  // navigation that the app cancelled, so the page handle is not used after it.
  await page.evaluate(`void (location.href = 'https://example.com/')`).catch(() => undefined);
  // A real wait, for what must NOT happen: long enough for the window to have left its page, if it was going to.
  await new Promise((r) => setTimeout(r, SLOW_MACHINE ? 1000 : 500));
  const state = await app.evaluate(async ({ BrowserWindow }) => {
    const windows = BrowserWindow.getAllWindows();
    const contents = windows[0]?.webContents;
    return {
      count: windows.length,
      url: contents?.getURL(),
      alive: (await contents?.executeJavaScript(`document.querySelector('[data-testid="chat-input"]') !== null`)) as unknown,
    };
  });
  expect(state).toEqual({ count: 1, url, alive: true });
});

test('with the Ctrl+Enter setting, Enter adds a line and Ctrl+Enter sends', async () => {
  const { page } = await launch({ sendKey: 'ctrl-enter' });
  await waitForPicker(page, 'mock/mock-model');
  const input = page.getByTestId('chat-input');
  await input.fill('hello');
  await input.press('Enter');
  // Long enough for the message to have been sent, if Enter was going to send it.
  await stillFor(page, 200);
  await expect(page.getByTestId('message-user')).toHaveCount(0);
  await input.fill('hello');
  await input.press('Control+Enter');
  await expect(page.getByTestId('message-user')).toHaveText('hello');
  await expect(assistantText(page, 0)).toHaveText('You said: hello');
});

test('a reply is shown with its formatting, and nothing a model writes becomes markup or a link the app opens', async () => {
  const reply = ['The notes say hello. **Bold** and a list:', '', '- one', '- two', '', '```js', 'console.log(1)', '```', '', '<img src=x onerror="document.title=\'pwned\'"> [the shop](https://shop.example/orders)'].join('\n');
  const { page } = await launch({ server: { script: [{ text: reply }] } });
  await waitForPicker(page, 'mock/mock-model');
  await send(page, 'What do the notes say?');
  const text = assistantText(page, 0);
  await expect(text).toContainText('The notes say hello.');
  await expect(page.getByTestId('send-button')).toBeVisible();
  await expect(text.locator('strong')).toHaveText('Bold');
  await expect(text.locator('ul > li')).toHaveText(['one', 'two']);
  await expect(text.locator('pre code')).toHaveText('console.log(1)');
  const shown = (await text.textContent()) ?? '';
  expect(shown).not.toContain('**');
  expect(shown).not.toContain('```');
  // The tag is text on the page, not an element, and its handler never ran.
  expect(shown).toContain('<img src=x onerror=');
  await expect(text.locator('img')).toHaveCount(0);
  expect(await page.title()).not.toBe('pwned');
  // A site the app does not link to by itself is shown as its address, not as something to click.
  await expect(text.locator('.md-address')).toHaveText('the shop (https://shop.example/orders)');
  await expect(text.locator('a')).toHaveCount(0);
  await expect(text.locator('button')).toHaveCount(0);

  // The same after the conversation is read back from disk.
  await page.reload();
  await waitForPicker(page, 'mock/mock-model');
  await page.getByTestId('session-open').first().click();
  await expect(assistantText(page, 0).locator('strong')).toHaveText('Bold');
});
