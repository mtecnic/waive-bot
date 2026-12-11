import { expect, test } from '@playwright/test';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { startMockLlamaCpp } from '../fixtures/mockRuntimes';
import { closeApp, closeCurrent, launch, onClose, scanTargets } from './harness';
import { chatBodies, readSettings, send, transcriptRecords, turnOver, waitForPicker, wireText } from './helpers';
import type { WireBody } from './helpers';

/**
 * The way of working for a small model on this computer (P-331, P-332,
 * P-336, P-337, P-339, P-340), the prompt that holds still (P-266) and the
 * readiness line (P-044). The "model" is the scripted stand-in server: these
 * tests show what the app sends and does, not how a real small model copes.
 */

test.afterEach(closeCurrent);

const systemOf = (sent: WireBody | undefined): string => (sent?.messages ?? []).filter((message) => message.role === 'system').map((message) => wireText(message)).join('\n');
/** The mock counts a token as four characters; so does this. */
const roughTokens = (sent: unknown): number => Math.ceil(JSON.stringify(sent).length / 4);
const thinkingOf = (sent: WireBody | undefined): unknown => ((sent as Record<string, unknown> | undefined)?.['chat_template_kwargs'] as { enable_thinking?: boolean } | undefined)?.enable_thinking;

test('a model on this computer with a 16,384-token window: a short prompt and at most twelve tools, one call at a time, thinking left on only for the first step and after a failed call, a call with a missing comma mended and counted (and still counted after a restart), and no request larger than the window', async () => {
  const WINDOW = 16_384;
  const launchOptions = {
    provider: { compat: { supportsThinkingKwargs: true } },
    server: {
      countsPrompt: true,
      models: [{ id: 'mock-model', contextLength: WINDOW }],
      script: [
        // Arguments as a small model writes them on a bad day: valid but for one missing comma.
        { toolCalls: [{ name: 'read_file', args: '{"path": "notes.txt" "from_line": 1}' }] },
        { toolCalls: [{ name: 'read_file', args: { path: 'a.txt' } }, { name: 'read_file', args: { path: 'b.txt' } }] },
        { toolCalls: [{ name: 'read_file', args: { path: 'missing.txt' } }] },
        { toolCalls: [{ name: 'list_files', args: {} }] },
        { toolCalls: [{ name: 'read_file', args: { path: 'big.txt' } }] },
        { text: 'All read.' },
      ],
    },
  };
  const { page, server, dir, workspaceDir } = await launch(launchOptions);
  for (const name of ['notes.txt', 'a.txt', 'b.txt']) writeFileSync(join(workspaceDir, name), `content of ${name}\n`);
  writeFileSync(join(workspaceDir, 'big.txt'), Array.from({ length: 4000 }, (_, i) => `line ${String(i)}: ${'lorem ipsum dolor sit amet '.repeat(3)}`).join('\n'));
  await waitForPicker(page, 'mock/mock-model');
  await send(page, 'Read the notes and the two files.');
  await expect(page.getByTestId('message-assistant').last()).toContainText('All read.', { timeout: 30_000 });
  await turnOver(page, 30_000);

  const sent = chatBodies(server);
  expect(sent).toHaveLength(6);
  for (const request of sent) {
    // Short instructions and a short, fixed list of tools, the same in every request.
    expect(systemOf(request).length).toBeLessThan(4000);
    expect((request.tools ?? []).length).toBeLessThanOrEqual(12);
    expect((request.tools ?? []).map((tool) => tool.function.name)).toEqual((sent[0]?.tools ?? []).map((tool) => tool.function.name));
    // Nothing the app sent could overflow what the server said it can read.
    expect(roughTokens(request)).toBeLessThan(WINDOW);
  }
  expect((sent[0]?.tools ?? []).map((tool) => tool.function.name).slice(0, 2)).toEqual(['read_file', 'list_files']);
  // Thinking: untouched on the opening step and on the step after a call failed; switched off for routine steps.
  expect(sent.map((request) => thinkingOf(request))).toEqual([undefined, false, false, undefined, false, false]);

  const results = transcriptRecords(dir).filter((record) => record.kind === 'tool') as unknown as { name: string; ok: boolean; modelText: string; at: string }[];
  expect(results.map((result) => [result.name, result.ok])).toEqual([['read_file', true], ['read_file', true], ['read_file', true], ['read_file', false], ['list_files', true], ['read_file', true]]);
  // The mended call ran with what was meant.
  expect(results[0]!.modelText).toContain('content of notes.txt');
  // Two calls in one reply ran in the order written, a.txt before b.txt.
  expect(results[1]!.modelText).toContain('a.txt');
  expect(results[2]!.modelText).toContain('b.txt');
  // A big file is cut to what a small window can hold, and says so.
  expect(results[5]!.modelText.length).toBeLessThan(12_000);
  expect(results[5]!.modelText).toContain('line 0:');
  expect(results[5]!.modelText).not.toContain('line 3999:');

  const counts = (): Promise<{ model: string; calls: number; jsonRepairs: number }[]> => page.evaluate('window.waivebot.insights.repairCounts()') as Promise<{ model: string; calls: number; jsonRepairs: number }[]>;
  expect(await counts()).toMatchObject([{ model: 'mock/mock-model', calls: 6, jsonRepairs: 1 }]);

  // After a restart the count is still there, and Settings shows it.
  const kept = await closeApp();
  const again = await launch({ ...launchOptions, reuse: kept });
  await waitForPicker(again.page, 'mock/mock-model');
  await again.page.getByTestId('open-settings').click();
  const row = again.page.getByTestId('insights-repair-row-mock/mock-model');
  await row.scrollIntoViewIfNeeded();
  await expect(row).toContainText('6');
  await expect(row).toContainText('1');
  // "Automatic" is the choice, and it is what selected this way of working.
  await expect(again.page.getByTestId('insights-local-profile')).toBeVisible();
});

test('P-340: a model loaded with 8,192 tokens gets the small-window warning with the fix for that kind of server and is not offered for a role; a server that does not say its window asks the owner to type it and calls every figure a guess until they do', async () => {
  // A stand-in llama.cpp server that says it loaded the model with 8,192 tokens.
  const llama = await startMockLlamaCpp({ nCtx: 8192, modelId: 'small-model.gguf' });
  onClose(() => llama.close());
  const small = await launch({
    env: scanTargets({ localPorts: [llama.port] }),
    settings: { providers: [{ id: 'llama', label: 'llama.cpp', adapter: 'openai-chat', baseUrl: `${llama.rootUrl}/v1`, auth: 'none', local: true, compat: {}, enabled: true }], roles: { main: 'llama/small-model.gguf' } },
  });
  await expect(small.page.getByTestId('model-picker').locator('option[value="llama/small-model.gguf"]')).toHaveCount(1);
  const warning = small.page.getByTestId('context-warning');
  await expect(warning).toBeVisible({ timeout: 15_000 });
  await expect(warning).toContainText('8,192');
  // The way to fix it on this kind of server: llama.cpp's own option, not a generic sentence.
  await expect(small.page.getByTestId('context-warning-fix')).toContainText(/--ctx-size|-c 16/);
  await closeCurrent();

  // A server whose model list states the loaded size: the small model is left out of the role lists, with the reason.
  const listed = await launch({ server: { models: [{ id: 'mock-model', contextLength: 8192 }, { id: 'mock-roomy', contextLength: 65_536 }] } });
  await waitForPicker(listed.page, 'mock/mock-model');
  await expect(listed.page.getByTestId('context-warning')).toContainText('8,192');
  await listed.page.getByTestId('open-settings').click();
  // (The role lists sit in a folded part of Settings; the note is there with them.)
  await expect(listed.page.getByTestId('role-too-small')).toContainText('1 model is not listed', { useInnerText: false });
  const options = await listed.page.getByTestId('settings-roles').locator('option').allTextContents();
  expect(options).toContain('mock-roomy');
  // It cannot be chosen for any role. Where it is the choice already made, it is shown as not available.
  expect(options).not.toContain('mock-model');
  expect(options.filter((option) => option.includes('mock-model'))).toEqual(['mock-model (unavailable)']);
  await closeCurrent();

  const unknown = await launch({ server: { models: [{ id: 'mock-model' }] } });
  await waitForPicker(unknown.page, 'mock/mock-model');
  const banner = unknown.page.getByTestId('context-unknown');
  await expect(banner).toBeVisible();
  await expect(banner).toContainText(/guess/i);
  await expect(unknown.page.getByTestId('context-warning')).toHaveCount(0);
  // Not a number: said so, and nothing saved.
  await unknown.page.getByTestId('context-size-input').fill('lots');
  await unknown.page.getByTestId('context-size-save').click();
  await expect(unknown.page.getByTestId('context-size-error')).toBeVisible();
  await unknown.page.getByTestId('context-size-input').fill('32768');
  await unknown.page.getByTestId('context-size-save').click();
  await expect(banner).toHaveCount(0);
  await expect.poll(() => (readSettings(unknown.dir) as { providers: { contextOverrides?: Record<string, number> }[] }).providers[0]?.contextOverrides).toEqual({ 'mock-model': 32_768 });
});

test('P-266, P-044: two turns of one conversation send byte-identical instructions although memory changed in between (a new conversation sees the change); each model role says whether its model answers without the owner running a check, and says "cannot be reached" when the server is gone', async () => {
  const { page, server } = await launch({ hostOverrides: { readinessDelayMs: 100 }, server: { script: [{ text: 'First.' }, { text: 'Second.' }, { text: 'Third.' }] } });
  await waitForPicker(page, 'mock/mock-model');
  await send(page, 'First question');
  await turnOver(page);
  // The owner edits what the bot remembers while the conversation is open.
  const wrote = (await page.evaluate(`window.waivebot.memory.write('assistant', 'MEMORY.md', '# Memory\\n\\n- MEMORY-CANARY: the shop moved to Mill Lane.\\n')`)) as { ok: boolean };
  expect(wrote.ok).toBe(true);
  await send(page, 'Second question');
  await turnOver(page);
  const [first, second] = chatBodies(server);
  expect(systemOf(second)).toBe(systemOf(first));
  expect(systemOf(second)).not.toContain('MEMORY-CANARY');
  // A new conversation starts from what is remembered now.
  await page.getByTestId('new-chat').click();
  await send(page, 'Third question');
  await turnOver(page);
  expect(systemOf(chatBodies(server)[2])).toContain('MEMORY-CANARY');

  // Readiness: nobody pressed "check".
  const rows = (): Promise<{ role: string; state: string }[]> => page.evaluate('window.waivebot.insights.readiness()') as Promise<{ role: string; state: string }[]>;
  await expect.poll(async () => (await rows()).map((row) => row.state), { timeout: 15_000 }).toEqual(['ready', 'ready', 'ready', 'ready']);
  await page.getByTestId('open-settings').click();
  const main = page.getByTestId('insights-readiness-main');
  await main.scrollIntoViewIfNeeded();
  await expect(main).toHaveAttribute('data-state', 'ready');

  // The server goes away. The app looks again when the owner changes which model a role uses.
  await server.close();
  await page.evaluate(`window.waivebot.settings.get().then((s) => window.waivebot.settings.set({ ...s, roles: { ...s.roles, fast: 'mock/mock-small' } }))`);
  await expect.poll(async () => (await rows()).find((row) => row.role === 'main')?.state, { timeout: 20_000 }).toBe('unreachable');
  await expect(main).toHaveAttribute('data-state', 'unreachable');
  await expect(main).toContainText(/cannot be reached|did not answer/i);
});
