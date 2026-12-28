import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { holdsAnyProgram } from '../../src/shared/sandbox';
import type { RunnerCapabilities } from '../../src/shared/sandbox';
import { shopConnectorFor, startMockApi } from '../fixtures/mockApi';
import { startMockWeb } from '../fixtures/mockWeb';
import { closeCurrent, launch, onClose } from './harness';
import { answerApproval, assistantText, auditLines, openPlace, readSettings, readWorkspaceFile, send, settingsReachedHost, toolCard, transcriptRecords, turnOver, waitForPicker } from './helpers';

/**
 * The five levels a bot can be set to, each shown end to end: one thing it
 * now runs without asking and one thing it still asks about. Then the rule
 * on risky combinations, which stays on at every level; the owner's "I
 * accept this risk" at Full auto; a settings file written before the levels
 * existed; and the pages where a level is chosen.
 */

test.afterEach(closeCurrent);

const PAGE = (n: number): string => `<html><head><title>Prices</title></head><body><main><h1>Price list ${n}</h1><p>Widgets cost 4 euros. They are sold in boxes of ten and shipped within two days of an order.</p></main></body></html>`;
const SITE = 'shop.example.test';

/** A bot that reads the web and writes files, and holds nothing private: the rule on risky combinations does not hold it. */
const WEB_BOT = { tools: ['write_file', 'delete_file', 'web_fetch'], memoryScope: 'none', network: { mode: 'unrestricted' } };

/** How each request of one class of action was answered, in order: 'asked', 'allowed-by-rule', 'allowed-once', 'denied-by-policy'... */
function answers(dir: string, action: string): string[] {
  return auditLines(dir)
    .filter((line) => line.kind === 'approval' && line.action === action)
    .map((line) => String(line.status));
}

function toolResults(dir: string): { name: string; ok: boolean; status: string }[] {
  return transcriptRecords(dir).filter((record) => record.kind === 'tool') as unknown as { name: string; ok: boolean; status: string }[];
}

async function done(page: Page, index: number, text: string): Promise<void> {
  await expect(assistantText(page, index)).toContainText(text, { timeout: 30_000 });
  await turnOver(page, 30_000);
}

async function openBot(page: Page, botId: string): Promise<void> {
  await page.getByTestId('nav-bots').click();
  await expect(page.getByTestId('bots-view')).toBeVisible();
  await page.locator(`[data-testid="bot-row"][data-bot-id="${botId}"]`).click();
  await expect(page.locator(`[data-testid="bot-editor"][data-bot-id="${botId}"]`)).toBeVisible();
}

async function saveBot(page: Page): Promise<void> {
  await page.getByTestId('bot-save').click();
  await expect(page.getByTestId('bot-note')).toContainText('Saved.');
}

async function webSite(): Promise<Awaited<ReturnType<typeof startMockWeb>>> {
  const web = await startMockWeb();
  onClose(() => web.close());
  for (const n of [1, 2, 3, 4, 5, 6]) web.route(`/prices-${n}`, { body: PAGE(n) });
  return web;
}
const fetchStep = (n: number): { toolCalls: { name: string; args: unknown }[] } => ({ toolCalls: [{ name: 'web_fetch', args: { url: `http://${SITE}/prices-${n}` } }] });

test('Read only: reading runs, and nothing else is allowed or asked about', async () => {
  const { page, dir, workspaceDir } = await launch({
    bot: { preset: 'locked' },
    server: {
      script: [{ toolCalls: [{ name: 'read_file', args: { path: 'notes.txt' } }] }, { toolCalls: [{ name: 'write_file', args: { path: 'new.txt', content: 'changed' } }] }, { text: 'I could only read.' }],
    },
  });
  writeFileSync(join(workspaceDir, 'notes.txt'), 'the notes\n');
  await waitForPicker(page, 'mock/mock-model');
  await expect(page.getByTestId('chat-permission-mode')).toHaveValue('locked');
  // A chat cannot loosen a read-only bot, so the picker offers nothing.
  await expect(page.getByTestId('chat-permission-mode')).toBeDisabled();
  await send(page, 'Read the notes and write a new file');
  await done(page, 0, 'I could only read.');

  expect(toolResults(dir).map((result) => [result.name, result.ok])).toEqual([['read_file', true], ['write_file', false]]);
  expect(readWorkspaceFile(workspaceDir, 'new.txt')).toBeNull();
  expect(answers(dir, 'write')).toEqual(['denied-by-policy']);
  await expect(page.getByTestId('approvals-badge')).toHaveCount(0);
});

test('Ask for everything: reading runs without asking, and a file change asks', async () => {
  const { page, dir, workspaceDir } = await launch({
    server: {
      script: [{ toolCalls: [{ name: 'read_file', args: { path: 'notes.txt' } }] }, { toolCalls: [{ name: 'write_file', args: { path: 'new.txt', content: 'changed' } }] }, { text: 'Read and written.' }],
    },
  });
  writeFileSync(join(workspaceDir, 'notes.txt'), 'the notes\n');
  await waitForPicker(page, 'mock/mock-model');
  await expect(page.getByTestId('chat-permission-mode')).toHaveValue('ask');
  await send(page, 'Read the notes and write a new file');

  await expect(page.getByTestId('approvals-badge')).toHaveText('1', { timeout: 30_000 });
  expect(readWorkspaceFile(workspaceDir, 'new.txt')).toBeNull();
  await answerApproval(page, 'allow-once');
  await done(page, 0, 'Read and written.');
  expect(readWorkspaceFile(workspaceDir, 'new.txt')).toBe('changed');
  expect(answers(dir, 'write')).toEqual(['asked', 'allowed-once']);
});

test('Auto inside its folder, from a settings file written before the levels existed: files change and go to Recently deleted without asking, and the web still asks', async () => {
  const web = await webSite();
  const { page, dir, workspaceDir } = await launch({
    hostOverrides: { ssrfTestHosts: { [SITE]: web.address } },
    bot: { ...WEB_BOT, preset: 'auto' },
    server: {
      script: [
        { toolCalls: [{ name: 'write_file', args: { path: 'report.txt', content: 'the report' } }] },
        { toolCalls: [{ name: 'delete_file', args: { path: 'old.txt' } }] },
        fetchStep(1),
        { text: 'Tidied up, and looked at the prices.' },
      ],
    },
  });
  // The file as an earlier build wrote it: the level by its old name, and none of the fields the levels added.
  const stored = (readSettings(dir).bots as Record<string, unknown>[])[0] ?? {};
  expect(stored.preset).toBe('auto');
  expect('acceptsGateRisk' in stored || 'trustConfirmed' in stored).toBe(false);
  writeFileSync(join(workspaceDir, 'old.txt'), 'no longer needed\n');
  await waitForPicker(page, 'mock/mock-model');
  // It reads as the level that took its place, under that level's name.
  await expect(page.getByTestId('chat-permission-mode')).toHaveValue('auto');
  await expect(page.getByTestId('chat-permission-mode').locator('option:checked')).toHaveText('Auto inside its folder');
  await send(page, 'Tidy up and look at the prices');

  // The one thing that waits is the page from the internet.
  await expect(page.getByTestId('approvals-badge')).toHaveText('1', { timeout: 30_000 });
  expect(readWorkspaceFile(workspaceDir, 'report.txt')).toBe('the report');
  expect(existsSync(join(workspaceDir, 'old.txt'))).toBe(false);
  expect(web.requests).toHaveLength(0);
  await openPlace(page, 'approvals');
  await expect(page.getByTestId('approval-item').first()).toContainText(SITE);
  await openPlace(page, 'chat');
  await answerApproval(page, 'allow-once');
  await done(page, 0, 'Tidied up, and looked at the prices.');
  expect(web.requests).toHaveLength(1);

  expect(answers(dir, 'write')).toEqual(['allowed-by-rule']);
  expect(answers(dir, 'delete')).toEqual(['allowed-by-rule']);
  expect(answers(dir, 'network')).toEqual(['asked', 'allowed-once']);
  // What was deleted went to Recently deleted, where the owner can get it back.
  const deleted = (await page.evaluate('window.waivebot.files.recentlyDeleted("assistant")')) as { originalPath?: string; path?: string }[];
  expect(JSON.stringify(deleted)).toContain('old.txt');
});

test('Auto inside its folder: a command held in the protective container with no warning sign runs without asking; one with a warning sign asks', async () => {
  const { page, dir, server } = await launch({
    hostOverrides: { forceRunner: 'linux-namespaces' },
    bot: { preset: 'auto' },
    server: { script: [] },
  });
  await waitForPicker(page, 'mock/mock-model');
  const caps = (await page.evaluate('window.waivebot.exec.status()')) as { kind: string; available: boolean; fsWriteConfined: boolean };
  // Needs the Linux container; where it cannot be made every command asks, which the next test shows.
  test.skip(caps.kind !== 'linux-namespaces' || !caps.available || !caps.fsWriteConfined, 'the Linux namespace runner is not available on this machine');

  server.setScript([{ toolCalls: [{ name: 'run_command', args: { command: 'ls' } }] }, { toolCalls: [{ name: 'run_command', args: { command: 'rm -rf build' } }] }, { text: 'Listed the folder.' }]);
  await send(page, 'List the folder, then clear the build folder');
  await expect(page.getByTestId('approvals-badge')).toHaveText('1', { timeout: 30_000 });
  // The listing has already run; the delete by command waits, with its warning said on the card.
  await expect(toolCard(page, 'run_command').first()).toHaveAttribute('data-tool-status', 'done');
  await openPlace(page, 'approvals');
  await expect(page.getByTestId('approval-item').first().getByTestId('approval-payload')).toContainText('rm -rf build');
  await expect(page.getByTestId('approval-item').first().getByTestId('approval-finding').first()).toContainText('This deletes things');
  await openPlace(page, 'chat');
  await answerApproval(page, 'deny');
  await done(page, 0, 'Listed the folder.');
  expect(answers(dir, 'shell')).toEqual(['allowed-by-rule', 'asked', 'denied-by-user']);
});

test('Auto inside its folder: where nothing contains a command, every command still asks', async () => {
  const { page, dir } = await launch({
    hostOverrides: { forceRunner: 'restricted-process' },
    bot: { preset: 'auto' },
    server: { script: [{ toolCalls: [{ name: 'run_command', args: { command: 'ls' } }] }, { text: 'Not listed.' }] },
  });
  await waitForPicker(page, 'mock/mock-model');
  await send(page, 'List the folder');
  await answerApproval(page, 'deny');
  await done(page, 0, 'Not listed.');
  expect(answers(dir, 'shell')).toEqual(['asked', 'denied-by-user']);
});

test('Trusted: a page from the internet is read without asking, and a change through a connection still asks', async () => {
  const web = await webSite();
  const api = await startMockApi();
  onClose(() => api.close());
  const { page, dir } = await launch({
    hostOverrides: { ssrfTestHosts: { [SITE]: web.address } },
    bot: { ...WEB_BOT, preset: 'trusted' },
    // A second bot for the shop: it reads nothing written by strangers, so nothing holds it back either.
    moreBots: [{ id: 'clerk', name: 'Clerk', preset: 'trusted', tools: ['shop__create_order'], memoryScope: 'none' }],
    settings: { connectors: [{ ...shopConnectorFor(api), auth: { type: 'none' } }] },
    server: {
      script: [fetchStep(1), { text: 'Widgets cost 4 euros.' }, { toolCalls: [{ name: 'shop__create_order', args: { body: { item: 'Pine chair', quantity: 2 } } }] }, { text: 'Ordered two chairs.' }],
    },
  });
  await waitForPicker(page, 'mock/mock-model');
  await expect(page.getByTestId('chat-permission-mode')).toHaveValue('trusted');
  await send(page, 'What do widgets cost?');
  await done(page, 0, 'Widgets cost 4 euros.');
  expect(web.requests).toHaveLength(1);
  expect(answers(dir, 'network')).toEqual(['allowed-by-rule']);
  await expect(page.getByTestId('approvals-badge')).toHaveCount(0);

  await page.getByTestId('new-chat').click();
  await page.getByTestId('bot-picker').selectOption('clerk');
  await expect(page.getByTestId('chat-permission-mode')).toHaveValue('trusted');
  const before = api.orders.length;
  await send(page, 'Order two pine chairs');
  await expect(page.getByTestId('approvals-badge')).toHaveText('1', { timeout: 30_000 });
  expect(api.orders).toHaveLength(before);
  await answerApproval(page, 'allow-once');
  await done(page, 0, 'Ordered two chairs.');
  expect(api.orders).toHaveLength(before + 1);
  expect(answers(dir, 'connector-write')).toEqual(['asked', 'allowed-once']);
});

test('Full auto: a change through a connection runs without asking, and a command with a warning sign still asks', async () => {
  const api = await startMockApi();
  onClose(() => api.close());
  const { page, dir } = await launch({
    bot: { preset: 'full', tools: ['shop__create_order', 'run_command'], memoryScope: 'none' },
    settings: { connectors: [{ ...shopConnectorFor(api), auth: { type: 'none' } }] },
    server: {
      script: [
        { toolCalls: [{ name: 'shop__create_order', args: { body: { item: 'Pine chair', quantity: 2 } } }] },
        { toolCalls: [{ name: 'run_command', args: { command: 'rm -rf build' } }] },
        { text: 'Ordered two chairs; the build folder was left alone.' },
      ],
    },
  });
  await waitForPicker(page, 'mock/mock-model');
  await expect(page.getByTestId('chat-permission-mode')).toHaveValue('full');
  await expect(page.getByTestId('chat-permission-mode').locator('option:checked')).toHaveText('Full auto');
  const before = api.orders.length;
  await send(page, 'Order two pine chairs and clear the build folder');

  await expect(page.getByTestId('approvals-badge')).toHaveText('1', { timeout: 30_000 });
  // The order is already placed: nobody was asked about it.
  expect(api.orders).toHaveLength(before + 1);
  await openPlace(page, 'approvals');
  await expect(page.getByTestId('approval-item').first().getByTestId('approval-payload')).toContainText('rm -rf build');
  await openPlace(page, 'chat');
  await answerApproval(page, 'deny');
  await done(page, 0, 'Ordered two chairs; the build folder was left alone.');
  expect(answers(dir, 'connector-write')).toEqual(['allowed-by-rule']);
  expect(answers(dir, 'shell')).toEqual(['asked', 'denied-by-user']);
});

test('Full auto: a script and a delete by command run without asking where the container holds any program, and an install and the whole folder still ask', async () => {
  const win = process.platform === 'win32';
  const commands = win ? ['node make.js', 'Remove-Item old.txt', 'npm install', 'Remove-Item * -Recurse'] : ['node make.js', 'rm old.txt', 'npm install', 'rm -rf *'];
  const { page, dir, workspaceDir } = await launch({
    bot: { preset: 'full', tools: ['run_command'], memoryScope: 'none' },
    server: { script: [...commands.map((command) => ({ toolCalls: [{ name: 'run_command', args: { command } }] })), { text: 'That is all.' }] },
  });
  writeFileSync(join(workspaceDir, 'make.js'), "require('fs').writeFileSync('made.txt', 'by the script');\n");
  writeFileSync(join(workspaceDir, 'old.txt'), 'no longer needed\n');
  await waitForPicker(page, 'mock/mock-model');
  const caps = (await page.evaluate('window.waivebot.exec.status()')) as RunnerCapabilities;
  test.skip(!caps.available, `commands cannot be run on this machine (${caps.kind}): ${caps.note}`);
  // Only the Windows container counts. Everywhere else this test says the opposite: all four ask, at this level too.
  const held = holdsAnyProgram(caps);
  console.log(`[trustLevels.spec] scripts and deletes by command at Full auto on this machine: ${held ? 'run without asking' : 'ask'} (${JSON.stringify(caps)})`);
  // The CI machine must show the first of the two.
  if (win && process.env['CI']) expect(held, caps.note).toBe(true);
  await send(page, 'Make the file, clear up and install what is missing');

  for (const command of held ? commands.slice(2) : commands) {
    await expect(page.getByTestId('approvals-badge')).toHaveText('1', { timeout: 60_000 });
    await openPlace(page, 'approvals');
    const item = page.getByTestId('approval-item').filter({ hasText: command });
    await expect(item.getByTestId('approval-payload')).toContainText(command);
    await expect(item.getByTestId('approval-every-level')).toContainText('No level lets a command like this run without asking you');
    if (held) {
      expect(readWorkspaceFile(workspaceDir, 'made.txt')).toBe('by the script');
      expect(existsSync(join(workspaceDir, 'old.txt'))).toBe(false);
    }
    await openPlace(page, 'chat');
    await answerApproval(page, 'deny');
    await expect(page.getByTestId('approval-item').filter({ hasText: command })).toHaveCount(0);
  }
  await done(page, 0, 'That is all.');
  const no = ['asked', 'denied-by-user'];
  expect(answers(dir, 'shell')).toEqual(held ? ['allowed-by-rule', 'allowed-by-rule', ...no, ...no] : [...no, ...no, ...no, ...no]);
  expect(existsSync(join(workspaceDir, 'make.js'))).toBe(true);
  expect(existsSync(join(workspaceDir, 'old.txt'))).toBe(!held);
});

test('the safety rule stays on at Trusted: a bot with mail and the web is still asked about every page, the card says why, and what stays on this PC runs', async () => {
  const web = await webSite();
  const { page, dir, workspaceDir } = await launch({
    hostOverrides: { ssrfTestHosts: { [SITE]: web.address } },
    bot: { preset: 'trusted', network: { mode: 'unrestricted' }, memoryScope: 'none', tools: ['write_file', 'web_fetch', 'mail_search', 'mail_read'] },
    settings: {
      mail: {
        mailboxes: [{ id: 'office', label: 'Office', provider: 'gmail', address: 'owner@shop.example', features: { organise: false, send: false, calendar: false }, grants: [{ botId: 'assistant', read: true, draft: false, organise: false, send: false, calendar: 'none' }] }],
      },
    },
    server: {
      script: [{ toolCalls: [{ name: 'write_file', args: { path: 'plan.txt', content: 'look up the prices' } }] }, fetchStep(1), { text: 'Widgets cost 4 euros.' }, fetchStep(2), { text: 'Still 4 euros.' }],
    },
  });
  await waitForPicker(page, 'mock/mock-model');
  await expect(page.getByTestId('chat-permission-mode')).toHaveValue('trusted');
  await send(page, 'Note the plan, then look up what widgets cost');

  await expect(page.getByTestId('approvals-badge')).toHaveText('1', { timeout: 30_000 });
  // The level is in force for what stays here: the file was written without anybody being asked.
  expect(readWorkspaceFile(workspaceDir, 'plan.txt')).toBe('look up the prices');
  expect(web.requests).toHaveLength(0);
  await openPlace(page, 'approvals');
  const item = page.getByTestId('approval-item').first();
  await expect(item).toContainText(SITE);
  // Why it asks, in plain words, and with no "always" to give.
  await expect(item.getByTestId('approval-why')).toContainText('reads things written by strangers, can see your private information and has a way to send things out');
  await expect(item.getByTestId('approval-why')).toContainText('whatever level the bot is set to');
  await expect(item.getByTestId('approval-allow-always')).toHaveCount(0);
  await item.getByTestId('approval-allow-once').click();
  await openPlace(page, 'chat');
  await done(page, 0, 'Widgets cost 4 euros.');
  expect(web.requests).toHaveLength(1);

  // One yes was for one page: the next one asks again.
  await send(page, 'Look again');
  await answerApproval(page, 'allow-once');
  await done(page, 1, 'Still 4 euros.');
  expect(web.requests).toHaveLength(2);
  expect(answers(dir, 'write')).toEqual(['allowed-by-rule']);
  expect(answers(dir, 'network')).toEqual(['asked', 'allowed-once', 'asked', 'allowed-once']);

  // The bot's page says what the level does not get while the bot is held back, and offers no box for it at Trusted.
  await openBot(page, 'assistant');
  await expect(page.getByTestId('bot-trifecta-warning')).toHaveAttribute('data-held', 'yes');
  await expect(page.getByTestId('bot-trifecta-held')).toContainText('"Trusted" and "Full auto" give it nothing more than "Auto inside its folder"');
  await expect(page.getByTestId('bot-gate-risk')).toHaveCount(0);
});

test('Full auto: "I accept this risk for this bot" stops the asking for that bot only, is written to the activity log, and is taken back by unticking it', async () => {
  const web = await webSite();
  // Files it can read (private), the web (strangers' content and a way out): held back from the start.
  const risky = { preset: 'full', network: { mode: 'unrestricted' }, memoryScope: 'none', tools: ['read_file', 'web_fetch'] };
  const { page, dir, server } = await launch({
    hostOverrides: { ssrfTestHosts: { [SITE]: web.address } },
    bot: risky,
    moreBots: [{ id: 'clerk', name: 'Clerk', ...risky }],
    server: { script: [] },
  });
  await waitForPicker(page, 'mock/mock-model');
  const ask = async (n: number, words: string, answer: string): Promise<void> => {
    server.setScript([fetchStep(n), { text: answer }]);
    await send(page, words);
  };

  // ----- Held back, although the bot is at Full auto ---------------------------------------------------------------
  await ask(1, 'What do widgets cost?', 'Widgets cost 4 euros.');
  await expect(page.getByTestId('approvals-badge')).toHaveText('1', { timeout: 30_000 });
  await openPlace(page, 'approvals');
  await expect(page.getByTestId('approval-item').first().getByTestId('approval-why')).toContainText('whatever level the bot is set to');
  await openPlace(page, 'chat');
  await answerApproval(page, 'allow-once');
  await done(page, 0, 'Widgets cost 4 euros.');
  expect(web.requests).toHaveLength(1);

  // ----- The box exists at Full auto only, with its warning --------------------------------------------------------
  await openBot(page, 'assistant');
  await expect(page.getByTestId('bot-preset')).toHaveValue('full');
  const box = page.getByTestId('bot-gate-risk-accept');
  await expect(box).not.toBeChecked();
  await expect(page.getByTestId('bot-gate-risk')).toContainText('I accept this risk for this bot');
  await expect(page.getByTestId('bot-gate-risk-warning')).toContainText('for this bot only and only while it is set to Full auto');
  await expect(page.getByTestId('bot-gate-risk-warning')).toContainText('Text written by a stranger could then talk it into sending your information somewhere');
  // At any other level there is no such box.
  await page.getByTestId('bot-preset').selectOption('auto');
  await expect(page.getByTestId('bot-gate-risk')).toHaveCount(0);
  await page.getByTestId('bot-preset').selectOption('full');
  await page.getByTestId('bot-level-yes').click();
  await expect(page.getByTestId('bot-preset')).toHaveValue('full');

  await box.check();
  await saveBot(page);
  await settingsReachedHost(page, '(s) => s.bots.find((b) => b.id === "assistant").acceptsGateRisk === true');
  expect((readSettings(dir).bots as { id: string; acceptsGateRisk?: boolean }[]).map((bot) => [bot.id, bot.acceptsGateRisk === true])).toEqual([['assistant', true], ['clerk', false]]);
  await expect.poll(() => auditLines(dir).filter((line) => line.action === 'gate-risk').map((line) => [line.botId, line.status])).toEqual([['assistant', 'accepted']]);
  await expect(page.getByTestId('bot-trifecta-held')).toContainText('What is still held back for this bot');

  // ----- Accepted: this bot is no longer asked ---------------------------------------------------------------------
  await openPlace(page, 'chat');
  await ask(2, 'Look again', 'Still 4 euros.');
  await done(page, 1, 'Still 4 euros.');
  expect(web.requests).toHaveLength(2);
  await expect(page.getByTestId('approvals-badge')).toHaveCount(0);

  // ----- Another bot set up the same way is asked as before --------------------------------------------------------
  await page.getByTestId('new-chat').click();
  await page.getByTestId('bot-picker').selectOption('clerk');
  await ask(3, 'What do widgets cost?', 'The clerk says 4 euros.');
  await answerApproval(page, 'allow-once');
  await done(page, 0, 'The clerk says 4 euros.');
  expect(web.requests).toHaveLength(3);

  // ----- Taken back ------------------------------------------------------------------------------------------------
  await openBot(page, 'assistant');
  await page.getByTestId('bot-gate-risk-accept').uncheck();
  await saveBot(page);
  await settingsReachedHost(page, '(s) => s.bots.find((b) => b.id === "assistant").acceptsGateRisk !== true');
  await expect.poll(() => auditLines(dir).filter((line) => line.action === 'gate-risk').map((line) => [line.botId, line.status])).toEqual([['assistant', 'accepted'], ['assistant', 'withdrawn']]);
  await openPlace(page, 'chat');
  await page.getByTestId('new-chat').click();
  await page.getByTestId('bot-picker').selectOption('assistant');
  await ask(4, 'And now?', 'Asked again, and still 4 euros.');
  await answerApproval(page, 'allow-once');
  await done(page, 0, 'Asked again, and still 4 euros.');
  expect(web.requests).toHaveLength(4);
  expect(answers(dir, 'network')).toEqual(['asked', 'allowed-once', 'allowed-by-rule', 'asked', 'allowed-once', 'asked', 'allowed-once']);
});

test('a level chosen while a question waits counts for that question and for the rest of the same reply; what always asks goes on asking', async () => {
  const { page, dir, workspaceDir, server } = await launch({
    hostOverrides: { forceRunner: 'restricted-process' },
    bot: { tools: ['write_file', 'run_command'], memoryScope: 'none' },
    server: {
      script: [
        { toolCalls: ['a.txt', 'b.txt', 'c.txt'].map((path) => ({ name: 'write_file', args: { path, content: path } })) },
        { text: 'Wrote three.' },
        { toolCalls: [{ name: 'write_file', args: { path: 'd.txt', content: 'd' } }] },
        { text: 'Did not write d.' },
        { toolCalls: [{ name: 'write_file', args: { path: 'e.txt', content: 'e' } }] },
        { text: 'Wrote e.' },
      ],
    },
  });
  await waitForPicker(page, 'mock/mock-model');
  const asking = page.getByTestId('chat-permission-mode');
  await send(page, 'Write three files');
  await expect(page.getByTestId('approvals-badge')).toBeVisible({ timeout: 30_000 });
  expect(readWorkspaceFile(workspaceDir, 'a.txt')).toBeNull();

  // Picked while the question is on screen: it goes away by itself, and so do the other two of that reply.
  await asking.selectOption('auto');
  await done(page, 0, 'Wrote three.');
  expect(['a.txt', 'b.txt', 'c.txt'].map((path) => readWorkspaceFile(workspaceDir, path))).toEqual(['a.txt', 'b.txt', 'c.txt']);
  await expect(page.getByTestId('approvals-badge')).toHaveCount(0);
  expect(answers(dir, 'write').filter((status) => status === 'allowed-by-rule')).toHaveLength(3);
  expect(answers(dir, 'write').some((status) => status.startsWith('allowed-once'))).toBe(false);

  // The other way round: turned down to "Read only" while a question waits, it is refused.
  await asking.selectOption('ask');
  await send(page, 'Write d');
  await expect(page.getByTestId('approvals-badge')).toHaveText('1', { timeout: 30_000 });
  await asking.selectOption('locked');
  await done(page, 1, 'Did not write d.');
  expect(readWorkspaceFile(workspaceDir, 'd.txt')).toBeNull();

  // Saved on the bot's page while a question waits in a chat that has no level of its own.
  await page.getByTestId('new-chat').click();
  await expect(asking).toHaveValue('ask');
  await send(page, 'Write e');
  await expect(page.getByTestId('approvals-badge')).toHaveText('1', { timeout: 30_000 });
  await openBot(page, 'assistant');
  await expect(page.getByTestId('bot-level-unsaved')).toHaveCount(0);
  await page.getByTestId('bot-preset').selectOption('auto');
  // Until it is saved nothing has changed, and the page says so.
  await expect(page.getByTestId('bot-level-unsaved')).toHaveText('Not saved yet: this level counts once you press Save.');
  await expect(page.getByTestId('approvals-badge')).toHaveText('1');
  await saveBot(page);
  await expect(page.getByTestId('bot-level-unsaved')).toHaveCount(0);
  await openPlace(page, 'chat');
  await done(page, 0, 'Wrote e.');
  expect(readWorkspaceFile(workspaceDir, 'e.txt')).toBe('e');

  // A command nothing contains, with a warning sign: no level lets it run, and the card says that no level will.
  server.setScript([{ toolCalls: [{ name: 'run_command', args: { command: 'rm -rf build' } }] }, { text: 'Not cleared.' }]);
  await send(page, 'Clear the build folder');
  await expect(page.getByTestId('approvals-badge')).toHaveText('1', { timeout: 30_000 });
  await asking.selectOption('full');
  await expect(page.getByTestId('chat-level-unchanged')).toHaveText('Not changed yet: it stays at "Auto inside its folder" until you answer.');
  await page.getByTestId('chat-level-yes').click();
  await expect(asking).toHaveValue('full');
  await expect.poll(() => answers(dir, 'shell').filter((status) => status === 'asked').length).toBe(2);
  await expect(page.getByTestId('approvals-badge')).toHaveText('1');
  await expect(page.getByTestId('approval-every-level').first()).toHaveText('No level lets a command like this run without asking you, \u201cFull auto\u201d included.');
  await answerApproval(page, 'deny');
  await done(page, 1, 'Not cleared.');
  expect(answers(dir, 'shell')).not.toContain('allowed-by-rule');
});

test('in a group chat the picker counts for the bots that answer in it', async () => {
  const { page, dir, workspaceDir } = await launch({
    moreBots: [{ id: 'clerk', name: 'Clerk', persona: 'You keep the lists.', tools: [] }],
    settings: { groups: [{ id: 'office', name: 'Office', members: ['assistant', 'clerk'], createdAt: '2026-12-01T09:00:00.000Z' }] },
    bot: { tools: ['write_file'], memoryScope: 'none' },
    server: {
      script: [
        { toolCalls: [{ name: 'write_file', args: { path: 'a.txt', content: 'a' } }] },
        { text: 'Wrote a.' },
        { toolCalls: [{ name: 'write_file', args: { path: 'b.txt', content: 'b' } }] },
        { text: 'Did not write b.' },
      ],
    },
  });
  await waitForPicker(page, 'mock/mock-model');
  await page.getByTestId('nav-fleet').click();
  await page.getByTestId('fleet-group-open-office').click();
  await expect(page.getByTestId('chat-group-label')).toContainText('Office');
  const asking = page.getByTestId('chat-permission-mode');
  // Nothing chosen yet: each bot at its own level, which is "Ask for everything" here.
  await send(page, 'Write a');
  await expect(page.getByTestId('approvals-badge')).toHaveText('1', { timeout: 30_000 });
  await asking.selectOption('auto');
  await expect.poll(() => readWorkspaceFile(workspaceDir, 'a.txt'), { timeout: 30_000 }).toBe('a');
  await expect(page.getByTestId('approvals-badge')).toHaveCount(0);
  await done(page, 0, 'Wrote a.');

  await asking.selectOption('locked');
  await send(page, 'Write b');
  await done(page, 1, 'Did not write b.');
  expect(readWorkspaceFile(workspaceDir, 'b.txt')).toBeNull();
  expect(answers(dir, 'write')).toEqual(['asked', 'cancelled', 'allowed-by-rule', 'denied-by-policy']);
});

test('a settings file with a level this build does not know still loads, and the bot is asked about everything', async () => {
  const { page, dir, workspaceDir } = await launch({
    bot: { preset: 'everything' },
    server: { script: [{ toolCalls: [{ name: 'write_file', args: { path: 'new.txt', content: 'changed' } }] }, { text: 'Written.' }] },
  });
  await waitForPicker(page, 'mock/mock-model');
  // The app opened on its usual chat with everything else in the file intact: nothing was set aside.
  await expect(page.getByTestId('chat-permission-mode')).toHaveValue('ask');
  expect(existsSync(join(dir, 'settings.json'))).toBe(true);
  await send(page, 'Write a new file');
  await expect(page.getByTestId('approvals-badge')).toHaveText('1', { timeout: 30_000 });
  expect(readWorkspaceFile(workspaceDir, 'new.txt')).toBeNull();
  await answerApproval(page, 'allow-once');
  await done(page, 0, 'Written.');
  expect(answers(dir, 'write')).toEqual(['asked', 'allowed-once']);
});

test('the Bots page and the chat offer the five levels with a sentence each, confirm Trusted and Full auto once per bot, and the chat shows its bot\'s level', async () => {
  const { page, dir, workspaceDir } = await launch({
    bot: { tools: ['write_file'], memoryScope: 'none' },
    server: { script: [{ toolCalls: [{ name: 'write_file', args: { path: 'a.txt', content: 'A' } }] }, { text: 'Wrote a.' }, { toolCalls: [{ name: 'write_file', args: { path: 'b.txt', content: 'B' } }] }, { text: 'Wrote b.' }] },
  });
  await waitForPicker(page, 'mock/mock-model');
  const LABELS = ['Read only', 'Ask for everything', 'Auto inside its folder', 'Trusted', 'Full auto'];

  // ----- The Bots page ---------------------------------------------------------------------------------------------
  await openBot(page, 'assistant');
  const level = page.getByTestId('bot-preset');
  await expect(level.locator('option')).toHaveText(LABELS);
  await expect(level).toHaveValue('ask');
  await level.selectOption('auto');
  await expect(page.getByTestId('bot-preset-hint')).toContainText('Without asking, it creates and changes files in its own folder');
  await expect(page.getByTestId('bot-preset-hint')).toContainText('it still asks before it goes online');
  await expect(page.getByTestId('bot-level-confirm')).toHaveCount(0);

  // Trusted is confirmed first; "No" leaves the bot exactly as it was.
  await level.selectOption('trusted');
  await expect(page.getByTestId('bot-level-question')).toContainText('Set Assistant to Trusted?');
  await expect(level).toHaveValue('auto');
  await page.getByTestId('bot-level-no').click();
  await expect(page.getByTestId('bot-level-confirm')).toHaveCount(0);
  await expect(level).toHaveValue('auto');
  await level.selectOption('trusted');
  await page.getByTestId('bot-level-yes').click();
  await expect(level).toHaveValue('trusted');
  await expect(page.getByTestId('bot-preset-hint')).toContainText('it still asks before it sends a message');
  await saveBot(page);
  expect((readSettings(dir).bots as { preset: string; trustConfirmed?: string[] }[])[0]).toMatchObject({ preset: 'trusted', trustConfirmed: ['trusted'] });
  await expect.poll(() => auditLines(dir).filter((line) => line.action === 'trust-level').map((line) => line.detail)).toEqual(['ask -> trusted']);
  // Asked once for this bot: going away from Trusted and back needs no second yes. Full auto is another question.
  await level.selectOption('ask');
  await level.selectOption('trusted');
  await expect(page.getByTestId('bot-level-confirm')).toHaveCount(0);
  await expect(level).toHaveValue('trusted');
  await level.selectOption('full');
  await expect(page.getByTestId('bot-level-question')).toContainText('Set Assistant to Full auto?');
  await page.getByTestId('bot-level-no').click();
  await expect(level).toHaveValue('trusted');
  await expect(page.locator('[data-testid="bot-row"][data-bot-id="assistant"]')).toContainText('Trusted');
  await settingsReachedHost(page, '(s) => s.bots[0].preset === "trusted"');

  // ----- The chat --------------------------------------------------------------------------------------------------
  await openPlace(page, 'chat');
  const asking = page.getByTestId('chat-permission-mode');
  // The picker shows the bot's level, not a level of its own, and carries it whatever is chosen.
  await expect(asking).toHaveValue('trusted');
  await expect(asking).toHaveAttribute('data-bot-level', 'trusted');
  await expect(asking.locator('option')).toHaveText(LABELS);
  for (const option of await asking.locator('option').all()) expect(((await option.getAttribute('title')) ?? '').length).toBeGreaterThan(40);
  await expect(page.getByTestId('chat-level-note')).toHaveCount(0);
  // At Trusted the file is written without anybody being asked.
  await send(page, 'Write a');
  await done(page, 0, 'Wrote a.');
  expect(readWorkspaceFile(workspaceDir, 'a.txt')).toBe('A');
  await expect(page.getByTestId('approvals-badge')).toHaveCount(0);

  // Turned down for this chat alone: the bot's own level is still said, and the next change asks.
  await asking.selectOption('ask');
  await expect(asking).toHaveValue('ask');
  await expect(page.getByTestId('chat-level-note')).toHaveText('For this chat only. Assistant itself is set to "Trusted".');
  await send(page, 'Write b');
  await expect(page.getByTestId('approvals-badge')).toHaveText('1', { timeout: 30_000 });
  expect(readWorkspaceFile(workspaceDir, 'b.txt')).toBeNull();
  await answerApproval(page, 'allow-once');
  await done(page, 1, 'Wrote b.');
  expect(answers(dir, 'write')).toEqual(['allowed-by-rule', 'asked', 'allowed-once']);

  // Full auto from the chat is confirmed the first time for this bot, and remembered with the bot.
  await asking.selectOption('full');
  await expect(page.getByTestId('chat-level-question')).toContainText('Set Assistant to Full auto?');
  await expect(asking).toHaveValue('ask');
  await page.getByTestId('chat-level-no').click();
  await expect(asking).toHaveValue('ask');
  await asking.selectOption('full');
  await page.getByTestId('chat-level-yes').click();
  await expect(asking).toHaveValue('full');
  await expect(page.getByTestId('chat-level-note')).toHaveText('For this chat only. Assistant itself is set to "Trusted".');
  await expect.poll(() => (readSettings(dir).bots as { preset: string; trustConfirmed?: string[] }[])[0]).toMatchObject({ preset: 'trusted', trustConfirmed: ['trusted', 'full'] });
  await asking.selectOption('auto');
  await asking.selectOption('full');
  await expect(page.getByTestId('chat-level-confirm')).toHaveCount(0);
  await expect(asking).toHaveValue('full');
  // Back at the bot's own level, nothing more is said beside the picker.
  await asking.selectOption('trusted');
  await expect(page.getByTestId('chat-level-note')).toHaveCount(0);
});
