import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseTelegramApprovalData } from '../../src/shared/telegramDm';
import { MOCK_DISCORD_APPLICATION_ID, MOCK_DISCORD_TOKEN, startMockDiscord } from '../fixtures/mockDiscord';
import type { MockDiscord } from '../fixtures/mockDiscord';
import { MOCK_TELEGRAM_BOT_ID, MOCK_TELEGRAM_TOKEN, startMockTelegram } from '../fixtures/mockTelegram';
import type { MockTelegram, TelegramBotMessage } from '../fixtures/mockTelegram';
import { closeApp, closeCurrent, launch, onClose } from './harness';
import { auditLines, auditOnce, HOST_TAP_ENV, openPlace, profileText, readSettings, readWorkspaceFile, send, sentToHost, settingsReachedHost, toolCard, turnOver, waitForPicker } from './helpers';

/**
 * What reaches the owner in their own private chat with their bot on Telegram: approval requests with buttons that
 * answer, results of scheduled tasks and reminders. In the built app, with the page, the main process and the agent
 * host as they run, a scripted model, and the stand-in services on this computer. Nothing here has met the real Telegram.
 */

test.afterEach(closeCurrent);

const OWNER = { id: 5550002, first_name: 'Sam', username: 'sam' };
const STRANGER = { id: 5550003, first_name: 'Mallory' };
const ON_DISCORD = { id: '400000000000000001', username: 'sam', global_name: 'Sam' };
const DISCORD_DM = '500000000000000001';
const FILE_BODY = 'SECRET-FILE-BODY-77 stays on this computer';
const LABELS = ['Approve', 'Always', 'Auto for this task', 'Decline'];
const write = (path: string, content: string) => ({ name: 'write_file', args: { path, content } });
const mentions = (text: string) => (body: unknown): boolean => JSON.stringify((body as { messages: unknown }).messages).includes(text);
const labels = (message: TelegramBotMessage): string[] => (message.keyboard ?? []).flat().map(({ text }) => text);

const person = (over: Record<string, unknown> = {}): Record<string, unknown> => ({ userId: String(OWNER.id), name: 'Sam', approvedAt: '2026-01-01T00:00:00.000Z', ...over });
const discord = { applicationId: MOCK_DISCORD_APPLICATION_ID, allowedUserIds: [ON_DISCORD.id], allowedUserNames: { [ON_DISCORD.id]: 'Sam' }, ownerUserId: ON_DISCORD.id };
const overrides = (mock: MockTelegram) => ({ telegramApiBase: mock.apiBase, gatewayPollMs: 50, schedulerTickMs: 200 });
const resultRows = (dir: string): string[] => auditLines(dir).filter((line) => line['action'] === 'send-result').map((line) => `${String(line['status'])}: ${String(line['detail'])}`);

const asked = (mock: MockTelegram, nth: number): Promise<TelegramBotMessage> =>
  mock.waitFor(() => mock.messagesIn(OWNER.id).filter((message) => message.sentButtons !== undefined)[nth], 20_000, `approval message ${nth + 1} in the owner's chat`);

async function online(page: Page): Promise<void> {
  await expect.poll(() => page.evaluate(`window.waivebot.gateway.status().then((all) => all.find((s) => s.platform === 'telegram')?.state)`), { timeout: 20_000 }).toBe('online');
}

async function connect(page: Page): Promise<void> {
  await waitForPicker(page, 'mock/mock-model');
  await page.getByTestId('nav-gateway').click();
  await page.getByTestId('gateway-open-telegram').click();
  await page.getByTestId('gateway-token-telegram').fill(MOCK_TELEGRAM_TOKEN);
  await page.getByTestId('gateway-connect-telegram').click();
  await expect(page.getByTestId('gateway-connected-telegram')).toContainText('Shop Helper', { timeout: 15_000 });
  await online(page);
}

async function connectDiscord(page: Page, mock: MockDiscord): Promise<void> {
  await page.evaluate(`window.waivebot.discord.connect(${JSON.stringify(MOCK_DISCORD_TOKEN)})`);
  await mock.waitForConnected();
}

test('the owner switches it on under Telegram, a bot asks, a stranger’s press answers nothing, Approve runs the action, and the same request on Discord then has no buttons', async () => {
  const mock = await startMockTelegram();
  const other = await startMockDiscord();
  onClose(() => mock.stop());
  onClose(() => other.stop());
  const { app, page, server, dir, workspaceDir } = await launch({
    settings: { integrations: { telegram: { botUserId: String(MOCK_TELEGRAM_BOT_ID), senders: [person()] }, discord: { ...discord, approvalsInDm: true } } },
    env: { ...HOST_TAP_ENV, WAIVEBOT_TEST_DISCORD_API: other.apiBase },
    hostOverrides: overrides(mock),
    server: { script: [{ toolCalls: [write('note.txt', FILE_BODY)] }] },
  });
  await connect(page);
  await connectDiscord(page, other);

  // Off to begin with, and it says what it needs. Discord's switch is on, and is another one.
  const block = page.getByTestId('gateway-telegram-approvals-in-dm');
  await expect(block).toHaveAttribute('data-on', 'false');
  await expect(page.getByTestId('gateway-telegram-approvals-in-dm-needs-owner')).toContainText('This is me');
  await page.getByTestId(`gateway-sender-owner-telegram-${OWNER.id}`).click();
  const toggle = page.getByTestId('gateway-telegram-approvals-in-dm-switch');
  await expect(toggle).not.toBeChecked();
  await expect(page.getByTestId('gateway-telegram-approvals-in-dm-who')).toContainText('Off. Nothing is sent.');
  await toggle.check();
  await expect(block).toHaveAttribute('data-on', 'true');
  await expect(page.getByTestId('gateway-telegram-approvals-in-dm-who')).toContainText('Requests go to Sam');
  await settingsReachedHost(page, `(s) => s.integrations.telegram.approvalsInDm === true && s.integrations.telegram.ownerUserId === '${OWNER.id}'`);
  expect((readSettings(dir).integrations as { telegram: { approvalsInDm: boolean } }).telegram.approvalsInDm).toBe(true);
  expect(mock.messages).toEqual([]);

  // The bot asks: the card in the chat, one message on Telegram and one on Discord.
  await openPlace(page, 'chat');
  await send(page, 'write the note');
  const card = toolCard(page, 'write_file').first();
  await expect(card).toHaveAttribute('data-tool-status', 'waiting');
  const message = await asked(mock, 0);
  const there = await other.waitFor(() => other.messagesIn(DISCORD_DM)[0], 20_000, 'the same request on Discord');
  expect(message.text).toContain('Assistant wants to write a file.');
  expect(message.text).toContain('note.txt');
  expect(message.text).not.toContain('SECRET-FILE-BODY-77');
  expect(labels(message)).toEqual(LABELS);
  expect(there.buttons.map(({ label }) => label)).toEqual(LABELS);

  // Somebody else presses, as far as Telegram would ever let them: nothing happens and they are told nothing of it.
  const data = message.sentButtons?.[0]?.data ?? '';
  const strange = mock.emitPress({ from: STRANGER, messageId: message.messageId, data, chat: { id: OWNER.id, type: 'private' } });
  await expect.poll(() => mock.pressAnswers.map(({ id }) => id)).toEqual([strange]);
  // Typing the word is conversation: the bot answers it, and the request waits as before.
  mock.emitDm(OWNER, 'approve');
  await mock.waitFor(() => mock.messagesIn(OWNER.id).some(({ text }) => text.startsWith('You said: approve')), 20_000, 'the chat reply to the typed word');
  expect(((await page.evaluate('window.waivebot.approvals.list()')) as unknown[]).length).toBe(1);
  expect(readWorkspaceFile(workspaceDir, 'note.txt')).toBeNull();

  const press = mock.press(message, 'Approve', OWNER);
  await expect.poll(() => readWorkspaceFile(workspaceDir, 'note.txt'), { timeout: 20_000 }).toBe(FILE_BODY);
  await expect(card.getByTestId('approval-outcome')).toHaveText('You allowed this once. Answered from Telegram.');
  await turnOver(page);
  await expect(page.getByTestId('approvals-badge')).toHaveCount(0);
  await expect.poll(() => message.text).toContain('Approved.');
  expect(message.keyboard).toBeUndefined();
  // The phone's waiting circle is taken away, with nothing to read: the message says it.
  expect(mock.pressAnswers.at(-1)).toEqual({ id: press, alert: false });
  await expect.poll(() => there.edits.at(-1)).toContain('Answered on Telegram');
  expect(there.buttons).toEqual([]);
  const rows = await auditOnce(dir, (lines) => lines.some((line) => line['status'] === 'allowed-once'), 'a row "allowed-once"');
  expect(String(rows.find((line) => line['status'] === 'allowed-once')?.['detail'])).toMatch(/^approval ap-[0-9a-f-]{36}; answered from Telegram$/);

  // The single-use code was in the buttons and nowhere the app keeps, shows or sends anything else; nor is the token.
  const code = parseTelegramApprovalData(data)?.code ?? '';
  expect(code).toMatch(/^[A-Za-z0-9_-]{32}$/);
  for (const needle of [code, MOCK_TELEGRAM_TOKEN]) {
    expect(profileText(dir)).not.toContain(needle);
    expect(JSON.stringify(server.requests)).not.toContain(needle);
    expect(await page.content()).not.toContain(needle);
    expect(JSON.stringify([mock.messages.map(({ text, edits }) => [text, edits]), other.messages])).not.toContain(needle);
  }
  // The control for the searches above: the code did travel to the agent host, which had to post the buttons. The token did not.
  expect(await sentToHost(app, [code, MOCK_TELEGRAM_TOKEN])).toEqual([code]);
});

test('the owner asks in their own chat: the bot waits for the button there and then replies; a press made while the app was closed answers nothing when it comes back', async () => {
  const mock = await startMockTelegram();
  onClose(() => mock.stop());
  const tools = { policy: { tier: 'act', tools: ['read_file', 'write_file'] } };
  const { page, workspaceDir } = await launch({
    // The owner gave themselves tools on Telegram, and said yes to a bot that reads messages, keeps notes and answers outside.
    bot: { allowRiskyCombination: true },
    settings: { integrations: { telegram: { botUserId: String(MOCK_TELEGRAM_BOT_ID), senders: [person(tools)], ownerUserId: String(OWNER.id), approvalsInDm: true, allowTools: true } } },
    hostOverrides: overrides(mock),
    server: { script: [{ toolCalls: [write('from-chat.txt', FILE_BODY)] }, { text: 'I wrote the note you asked for.' }, { toolCalls: [write('late.txt', FILE_BODY)] }] },
  });
  await connect(page);
  // Connecting kept what the owner had set.
  await expect(page.getByTestId('gateway-telegram-approvals-in-dm')).toHaveAttribute('data-on', 'true');

  mock.emitDm(OWNER, 'please write the note');
  const message = await asked(mock, 0);
  expect(message.text.split('\n').slice(0, 2)).toEqual(['Assistant wants to write a file.', 'Asked in your own direct messages with it on Telegram.']);
  expect(labels(message)).toEqual(LABELS);
  await expect(page.getByTestId('approvals-badge')).toHaveText('1');
  expect(((await page.evaluate('window.waivebot.approvals.list()')) as { state: string; sessionId: string }[]).map(({ state, sessionId }) => [state, sessionId])).toEqual([['pending', `telegram-${OWNER.id}`]]);
  expect(readWorkspaceFile(workspaceDir, 'from-chat.txt')).toBeNull();
  expect(mock.typing).toContain(OWNER.id);
  mock.press(message, 'Approve', OWNER);
  await expect.poll(() => readWorkspaceFile(workspaceDir, 'from-chat.txt'), { timeout: 20_000 }).toBe(FILE_BODY);
  await mock.waitFor(() => mock.messagesIn(OWNER.id).some(({ text }) => text === 'I wrote the note you asked for.'), 20_000, 'the reply in the chat');

  // The next one waits when the app is closed. The owner presses then; Telegram keeps the press.
  mock.emitDm(OWNER, 'and one more');
  const late = await asked(mock, 1);
  const kept = await closeApp();
  const press = mock.emitPress({ from: OWNER, messageId: late.messageId, data: late.sentButtons?.[0]?.data ?? '' });
  const again = await launch({ reuse: kept, hostOverrides: overrides(mock) });
  await waitForPicker(again.page, 'mock/mock-model');
  await online(again.page);
  await expect.poll(() => mock.pressAnswers.map(({ id }) => id), { timeout: 20_000 }).toContain(press);
  expect(readWorkspaceFile(workspaceDir, 'late.txt')).toBeNull();
  expect(((await again.page.evaluate('window.waivebot.approvals.grants()')) as unknown[])).toEqual([]);
  // What was asked ended with the app; the message has no buttons any more.
  await expect.poll(() => late.keyboard).toBeUndefined();
  expect(auditLines(kept.dir).filter((line) => line['kind'] === 'approval' && String(line['status']).startsWith('allowed'))).toHaveLength(1);
});

test('a result goes to the places ticked on the form, Telegram and Discord each by itself; reminders have a switch for each as well; the messages hold the words, the log does not', async () => {
  const mock = await startMockTelegram();
  const other = await startMockDiscord();
  onClose(() => mock.stop());
  onClose(() => other.stop());
  const { page, dir } = await launch({
    settings: { integrations: { telegram: { botUserId: String(MOCK_TELEGRAM_BOT_ID), senders: [person()], ownerUserId: String(OWNER.id) }, discord } },
    env: { WAIVEBOT_TEST_DISCORD_API: other.apiBase },
    hostOverrides: overrides(mock),
    server: { script: [{ when: mentions('Add up the orders'), text: 'Three orders came in, 240 euros in all.\n/start see [the list](https://shop.example/orders?today=1)' }, { when: mentions('Add up the orders'), text: 'A second briefing.' }] },
  });
  await waitForPicker(page, 'mock/mock-model');

  // Before anything is connected neither can be ticked, and each says what is missing.
  await openPlace(page, 'routines');
  await page.getByTestId('routine-new').click();
  await page.getByTestId('routine-name').fill('Morning briefing');
  await page.getByTestId('routine-prompt').fill('Add up the orders of today and tell me the total.');
  await expect(page.getByTestId('routine-send-telegram')).toBeDisabled();
  await expect(page.getByTestId('routine-send-telegram-needs')).toContainText('Telegram is not connected');
  await expect(page.getByTestId('routine-send-telegram-leaves')).toContainText('goes through Telegram, and Telegram keeps it');
  await page.getByTestId('routine-send-telegram-open-messaging').click();
  await connect(page);
  await connectDiscord(page, other);
  await openPlace(page, 'routines');
  // What was typed is still there, and "Approval requests" is off and not needed.
  await expect(page.getByTestId('routine-name')).toHaveValue('Morning briefing');
  await expect(page.getByTestId('routine-send-telegram-who')).toContainText('It goes to Sam');
  await expect(page.getByTestId('routine-send-app')).toBeChecked();
  await page.getByTestId('routine-send-telegram').check();
  await expect(page.getByTestId('routine-send-app')).not.toBeChecked();
  await expect(page.getByTestId('routine-send-discord')).not.toBeChecked();
  await page.getByTestId('routine-save').click();
  const row = page.getByTestId('routine-row').filter({ hasText: 'Morning briefing' });
  await expect(row.getByTestId('routine-sends')).toHaveText(/result also sent to your Telegram$/);

  await row.getByTestId('routine-run-now').click();
  const message = await mock.waitFor(() => mock.messages[0], 20_000, 'the result in the chat');
  expect(message.chatId).toBe(OWNER.id);
  expect(message.sentButtons).toBeUndefined();
  expect(message.text).toContain('Result of a scheduled task\nTask: Morning briefing\nBot: Assistant, ');
  const quote = message.entities?.find(({ type }) => type === 'blockquote');
  expect(message.text.slice(quote?.offset, (quote?.offset ?? 0) + (quote?.length ?? 0)).replaceAll('\u200b', '')).toBe('Three orders came in, 240 euros in all.\n/ start see the list (https://shop.example/orders?today=1)');
  expect(mock.calls('sendMessage').at(-1)?.body['link_preview_options']).toEqual({ is_disabled: true });
  await auditOnce(dir, (lines) => lines.some((line) => line['status'] === 'result-sent'), 'a row for the result');

  // Discord as well, on the same form; both are kept, each in its own file.
  await row.getByTestId('routine-edit').click();
  await expect(page.getByTestId('routine-send-telegram')).toBeChecked();
  await page.getByTestId('routine-send-discord').check();
  await page.getByTestId('routine-save').click();
  await expect(row.getByTestId('routine-sends')).toHaveText(/result also sent to your Discord and your Telegram$/);
  await row.getByTestId('routine-run-now').click();
  await mock.waitFor(() => mock.messages.length === 2, 20_000, 'the second result on Telegram');
  await other.waitFor(() => other.messages.length === 1, 20_000, 'the second result on Discord');
  expect(other.messages[0]?.content).toContain('A second briefing.');
  const places = (file: string): string[] => (JSON.parse(readFileSync(join(dir, 'results', file), 'utf8')) as { choices: { places: object }[] }).choices.flatMap((choice) => Object.keys(choice.places));
  expect([places('state.json'), places('telegram.json')]).toEqual([['discord-dm'], ['telegram-dm']]);

  // Reminders: a switch for each place, both off.
  await page.getByTestId('reminder-new').click();
  await expect(page.getByTestId('reminders-to-discord')).not.toBeChecked();
  // The box shows what the main process has kept, a moment after the click.
  await page.getByTestId('reminders-to-telegram').click();
  await expect(page.getByTestId('reminders-to-telegram')).toBeChecked();
  await expect(page.getByTestId('reminders-to-discord')).not.toBeChecked();
  await page.evaluate(
    `window.waivebot.routines.save(${JSON.stringify({ id: 'mine', botId: 'assistant', name: 'Call the dentist.', enabled: true, trigger: { kind: 'once', at: new Date(Date.now() + 700).toISOString() }, prompt: 'Call the dentist.', remind: 'owner', rateCap: { maxRuns: 6, perMs: 3_600_000 }, tokenBudget: 200_000, heartbeat: false })})`,
  );
  const reminder = await mock.waitFor(() => mock.messages[2], 20_000, 'the reminder in the chat');
  expect(reminder.text.replaceAll('\u200b', '')).toMatch(/^Reminder for .*\nYou wrote:\nCall the dentist\.$/);
  await expect(page.getByTestId('reminder-text')).toHaveText('Call the dentist.');
  await auditOnce(dir, (lines) => lines.filter((line) => line['status'] === 'result-sent').length === 4, 'a row for each message');
  expect(other.messages).toHaveLength(1);
  expect(JSON.stringify(resultRows(dir))).not.toMatch(/dentist|orders|briefing/i);
  expect(resultRows(dir).filter((line) => line.startsWith('result-sent: reminder'))).toHaveLength(1);

  await openPlace(page, 'activity');
  await expect(page.getByText('The result of the task “Morning briefing” was sent to your chat with your bot on Telegram').first()).toBeVisible();
  await expect(page.getByText('The reminder “Call the dentist.” was sent to your chat with your bot on Telegram').first()).toBeVisible();
});
