import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { join } from 'node:path';
import { defaultBot } from '../../src/shared/bots';
import { Settings } from '../../src/shared/settings';
import { applyWorkflow, WORKFLOW_TEMPLATES } from '../../src/shared/workflows';
import { shopConnectorFor, startMockApi } from '../fixtures/mockApi';
import { MOCK_DISCORD_TOKEN, startMockDiscord } from '../fixtures/mockDiscord';
import type { MockUser } from '../fixtures/mockDiscord';
import { startMockWeb } from '../fixtures/mockWeb';
import { closeCurrent, launch, onClose } from './harness';
import { answerApproval, assistantText, chatBodies, openPlace, send, settingsReachedHost, transcriptRecords, turnOver, waitForPicker } from './helpers';
import { grantMail, hasTools, launchWithMail, rawMail, sendLatestDraft, signIn, startMailWorld, waitForMail, widen } from './mailWorld';
import { makeTempDir, removeTempDir } from '../fixtures/platform';

/**
 * SEC5: a bot may not hold content written by strangers, the owner's private
 * data and a way out nobody is asked about, all three together, unless the
 * owner said so for that bot. Decided by code on settings; checked here at
 * the four places it is enforced, with and without the owner's yes.
 */

test.afterEach(closeCurrent);

const MCP_SERVER = join(__dirname, '..', 'fixtures', 'mcp', 'stdioServer.mjs');
const toolResults = (dir: string): { name: string; ok: boolean; status: string }[] => transcriptRecords(dir).filter((record) => record.kind === 'tool') as unknown as { name: string; ok: boolean; status: string }[];

async function openBot(page: Page, botId: string): Promise<void> {
  await page.getByTestId('nav-bots').click();
  await expect(page.getByTestId('bots-view')).toBeVisible();
  await page.locator(`[data-testid="bot-row"][data-bot-id="${botId}"]`).click();
  await expect(page.getByTestId('bot-editor')).toBeVisible();
}

test('SEC5: a bot with mail, files and the open internet shows the three-part warning; until the owner allows it, a page asks every time, a matching send rule sends nothing unasked and a read-only add-on tool asks; ticking the override restores each', async () => {
  const world = await startMailWorld();
  world.google.addMessage({ id: 'g1', raw: rawMail({ from: 'Ada <ada@customer.example>', subject: 'Order 4411', text: 'Is it on its way?' }) }, false);
  const web = await startMockWeb();
  onClose(() => web.close());
  // A page per look, so that a page the app kept from an earlier look never stands in for a request.
  for (const n of [1, 2, 3, 4]) web.route(`/prices-${n}`, { body: `<html><head><title>Prices</title></head><body><main><h1>Price list ${n}</h1><p>Widgets cost 4 euros. They are sold in boxes of ten and shipped within two days of an order.</p></main></body></html>` });
  const fetchStep = (n: number): Record<string, unknown> => ({ when: hasTools, toolCalls: [{ name: 'web_fetch', args: { url: `http://shop.example.test/prices-${n}` } }] });
  const echoStep = { when: hasTools, toolCalls: [{ name: 'mcp-files__echo', args: { text: 'still here' } }] };
  const replySteps = [{ when: hasTools, toolCalls: [{ name: 'mail_draft', args: { to: ['ada@customer.example'], subject: 'Re: Order 4411', text: 'It left today.', in_reply_to: 'g1' } }] }, sendLatestDraft()];
  const { page, server, dir } = await launchWithMail(world, {
    hostOverrides: { ssrfTestHosts: { 'shop.example.test': web.address } },
    bot: { network: { mode: 'unrestricted' }, preset: 'ask' },
    settings: {
      ui: { sendKey: 'enter', autoScroll: true, simpleMode: true },
      mcp: { servers: [{ id: 'files', label: 'Files', transport: { kind: 'stdio', command: process.execPath, args: [MCP_SERVER] }, toolAllowlist: ['echo'], readOnlyTools: ['echo'] }] },
    },
    server: { script: [] },
  });
  await expect(page.getByTestId('chat-input')).toBeVisible();
  const mailboxId = await signIn(page, 'gmail');
  await widen(page, mailboxId, 'send');
  await waitForMail(page, mailboxId, 1);
  await grantMail(page, mailboxId, 'assistant', { read: true, draft: true, send: true }, ['mail_search', 'mail_read', 'mail_draft', 'mail_send', 'web_fetch', 'mcp-files__echo']);
  // A standing rule for replies in a thread to known contacts, and an earlier "always" for the shop's site.
  await page.evaluate(`(async () => {
    const s = await window.waivebot.settings.get();
    s.mail.knownContacts = ['ada@customer.example'];
    s.mail.sendRules = [{ id: 'replies', botId: 'assistant', mailboxId: ${JSON.stringify(mailboxId)}, replyInThread: true, recipientsKnown: true, recipientsOwnDomain: false, dailyCap: 20 }];
    await window.waivebot.settings.set(s);
  })()`);
  await settingsReachedHost(page, '(s) => s.mail.sendRules.length === 1');
  await expect.poll(async () => ((await page.evaluate('window.waivebot.mcp.status()')) as { id: string; state: string }[]).find((entry) => entry.id === 'files')?.state, { timeout: 30_000 }).toBe('ready');

  // ----- The warning, in simple mode too, with what gives the bot each part ----------------------------------------
  await openBot(page, 'assistant');
  const card = page.getByTestId('bot-trifecta-warning');
  await expect(card).toBeVisible();
  await expect(card).toHaveAttribute('data-held', 'yes');
  for (const leg of ['untrusted-content', 'private-data', 'outbound']) await expect(page.getByTestId(`bot-trifecta-leg-${leg}`)).toBeVisible();
  await expect(page.getByTestId('bot-trifecta-held')).toContainText('asks for your OK, each time');
  await expect(page.getByTestId('bot-trifecta-override')).not.toBeChecked();
  await openPlace(page, 'chat');

  const ask = async (steps: unknown[], words: string, done: string): Promise<void> => {
    server.setScript([...(steps as never[]), { when: hasTools, text: done }]);
    await send(page, words);
  };
  const finished = async (index: number, done: string): Promise<void> => {
    await expect(assistantText(page, index)).toContainText(done, { timeout: 30_000 });
    await turnOver(page, 30_000);
  };

  // ----- Held back -------------------------------------------------------------------------------------------------
  // 1. A page: asked about by its site, and there is no "always" to give.
  await ask([fetchStep(1)], 'What do widgets cost?', 'Widgets cost 4 euros.');
  await expect(page.getByTestId('approvals-badge')).toHaveText('1', { timeout: 20_000 });
  await openPlace(page, 'approvals');
  await expect(page.getByTestId('approval-item').first()).toContainText('shop.example.test');
  await expect(page.getByTestId('approval-item').first().getByTestId('approval-allow-always')).toHaveCount(0);
  expect(web.requests).toHaveLength(0);
  await page.getByTestId('approval-item').first().getByTestId('approval-allow-once').click();
  await openPlace(page, 'chat');
  await finished(0, 'Widgets cost 4 euros.');
  expect(web.requests).toHaveLength(1);
  // And again the next time: one yes was for one page.
  await ask([fetchStep(2)], 'Look again.', 'Still 4 euros.');
  await answerApproval(page, 'allow-once');
  await finished(1, 'Still 4 euros.');
  expect(web.requests).toHaveLength(2);

  // 2. A reply the standing rule covers: not sent unasked. The owner says no here.
  await ask(replySteps, 'Answer Ada.', 'The reply was not sent.');
  await answerApproval(page, 'deny');
  await finished(2, 'The reply was not sent.');
  expect(world.google.sent).toHaveLength(0);

  // 3. An add-on tool marked as only reading: asks like any other, with no "always".
  await ask([echoStep], 'Ask the add-on.', 'The add-on answered.');
  await expect(page.getByTestId('approvals-badge')).toHaveText('1', { timeout: 20_000 });
  await openPlace(page, 'approvals');
  await expect(page.getByTestId('approval-item').first().getByTestId('approval-allow-always')).toHaveCount(0);
  await page.getByTestId('approval-item').first().getByTestId('approval-allow-once').click();
  await openPlace(page, 'chat');
  await finished(3, 'The add-on answered.');

  // ----- The owner allows the combination for this bot ----------------------------------------------------------------
  await openBot(page, 'assistant');
  await page.getByTestId('bot-trifecta-override').check();
  await page.getByTestId('bot-save').click();
  await settingsReachedHost(page, '(s) => s.bots[0].allowRiskyCombination === true');
  await expect(page.getByTestId('bot-trifecta-allowed')).toBeVisible();
  await openPlace(page, 'chat');

  // 1. A page still asks (reaching the internet always does), but "always" for this site can be given, and then holds.
  await ask([fetchStep(3)], 'What do widgets cost now?', 'Four euros.');
  await answerApproval(page, 'allow-always');
  await finished(4, 'Four euros.');
  await ask([fetchStep(4)], 'And now?', 'Four euros still.');
  await finished(5, 'Four euros still.');
  await expect(page.getByTestId('approvals-badge')).toHaveCount(0);
  expect(web.requests).toHaveLength(4);

  // 2. The reply the rule covers goes out unasked.
  await ask(replySteps, 'Answer Ada now.', 'The reply was sent.');
  await finished(6, 'The reply was sent.');
  await expect(page.getByTestId('approvals-badge')).toHaveCount(0);
  expect(world.google.sent).toHaveLength(1);

  // 3. The read-only add-on tool runs unasked.
  await ask([echoStep], 'Ask the add-on again.', 'It answered again.');
  await finished(7, 'It answered again.');
  await expect(page.getByTestId('approvals-badge')).toHaveCount(0);
  const results = toolResults(dir);
  expect(results.filter((result) => result.name === 'mcp-files__echo').map((result) => result.ok)).toEqual([true, true]);
  expect(results.filter((result) => result.name === 'web_fetch').map((result) => result.ok)).toEqual([true, true, true, true]);
});

test('SEC5 on a messaging platform: a person the owner gave tools gets words only while the bot holds all three parts without the owner\'s yes, and the tools once it is given', async () => {
  const GUILD = '200000000000000001';
  const CHANNEL = '300000000000000001';
  const SAM: MockUser = { id: '400000000000000001', username: 'sam', global_name: 'Sam' };
  const mock = await startMockDiscord({ guilds: [{ id: GUILD, name: 'Corner Shop', channels: [{ id: CHANNEL, name: 'ask-the-bot' }] }] });
  onClose(() => mock.stop());
  const { page, server } = await launch({ env: { WAIVEBOT_TEST_DISCORD_API: mock.apiBase }, server: { script: [{ text: 'Here you go.', repeat: 5 }] } });
  await waitForPicker(page, 'mock/mock-model');
  expect(((await page.evaluate(`window.waivebot.discord.connect(${JSON.stringify(MOCK_DISCORD_TOKEN)})`)) as { state: string }).state).toBe('online');
  await page.evaluate(
    `window.waivebot.settings.get().then((s) => window.waivebot.settings.set({ ...s, integrations: { ...s.integrations, discord: { ...s.integrations.discord, allowTools: true, allowedUserIds: [${JSON.stringify(SAM.id)}], allowedChannelIds: [${JSON.stringify(CHANNEL)}], userPolicies: { [${JSON.stringify(SAM.id)}]: { tier: 'read', tools: ['read_file', 'list_files'] } }, channelPolicies: { [${JSON.stringify(CHANNEL)}]: { tier: 'act', tools: [] } } } } }))`,
  );
  await settingsReachedHost(page, '(s) => s.integrations.discord.allowTools === true');
  await mock.waitForConnected();
  const askOnDiscord = async (content: string): Promise<void> => {
    const before = mock.messagesIn(CHANNEL).length;
    mock.emitMessage({ channelId: CHANNEL, guildId: GUILD, author: SAM, content, mentionBot: true });
    await expect.poll(() => mock.messagesIn(CHANNEL).length, { timeout: 20_000 }).toBeGreaterThan(before);
    await expect.poll(() => (mock.messagesIn(CHANNEL).at(-1)?.edits.at(-1) ?? mock.messagesIn(CHANNEL).at(-1)?.content ?? '').length, { timeout: 20_000 }).toBeGreaterThan(0);
  };

  // The bot reads what strangers write to it, keeps the owner's notes and files, and answers outside: all three.
  await openBot(page, 'assistant');
  await expect(page.getByTestId('bot-trifecta-warning')).toHaveAttribute('data-held', 'yes');
  await askOnDiscord('What is in the folder?');
  expect(chatBodies(server).at(-1)?.tools ?? []).toEqual([]);

  await page.getByTestId('bot-trifecta-override').check();
  await page.getByTestId('bot-save').click();
  await settingsReachedHost(page, '(s) => s.bots[0].allowRiskyCombination === true');
  await askOnDiscord('And now?');
  expect((chatBodies(server).at(-1)?.tools ?? []).map((tool) => tool.function.name).sort()).toEqual(['list_files', 'read_file']);
});

test('SEC5: the default bot and each of the ready-made helpers, as the app sets them up, show no warning', async () => {
  const api = await startMockApi();
  onClose(() => api.close());
  const folder = makeTempDir('waivebot-paperwork-');
  onClose(() => removeTempDir(folder));
  // The helpers exactly as the app itself would add them, over a profile with a mailbox and a connected service.
  let settings = Settings.parse({
    bots: [defaultBot()],
    mail: { mailboxes: [{ id: 'office', label: 'Office', provider: 'gmail', address: 'owner@shop.example', features: { organise: true, send: true, calendar: true }, grants: [] }] },
    connectors: [shopConnectorFor(api)],
  });
  const params = { mailboxId: 'office', connectorId: 'shop', folder, url: 'https://www.example.com/product', lookFor: 'the price of the 5 kg bag' };
  const helpers: string[] = [];
  for (const template of WORKFLOW_TEMPLATES) {
    const applied = applyWorkflow(settings, template.id, params);
    if (!applied.ok) throw new Error(`${template.id}: ${applied.message}`);
    settings = applied.settings;
    helpers.push(applied.botId);
  }
  expect(helpers).toHaveLength(5);
  const { page } = await launch({ settings: { bots: settings.bots.map((bot) => (bot.id === 'assistant' ? { ...bot } : bot)), mail: settings.mail, connectors: settings.connectors, ui: { sendKey: 'enter', autoScroll: true, simpleMode: false } } });
  await waitForPicker(page, 'mock/mock-model');
  for (const botId of ['assistant', ...helpers]) {
    await openBot(page, botId);
    await expect(page.getByTestId('bot-name')).not.toHaveValue('');
    await expect(page.getByTestId('bot-trifecta-warning'), botId).toHaveCount(0);
  }
});
