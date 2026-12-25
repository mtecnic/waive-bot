import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { MOCK_DISCORD_APPLICATION_ID, MOCK_DISCORD_TOKEN, startMockDiscord } from '../fixtures/mockDiscord';
import type { MockUser } from '../fixtures/mockDiscord';
import { closeApp, closeCurrent, launch, onClose } from './harness';
import { answerApprovalInline, auditOnce, chatRequests, openPlace, send, turnOver, waitForPicker } from './helpers';

/**
 * Reminders in the built app: set in a chat or on the form, shown in the bar when they are due, and sent to the
 * owner's own direct messages if they switched that on. The Discord service is the stand-in on this computer.
 */

test.afterEach(closeCurrent);

const OWNER: MockUser = { id: '400000000000000001', username: 'sam', global_name: 'Sam' };
const OWNER_DM = '500000000000000001';
const TICK = { schedulerTickMs: 200 };
const mentions = (text: string) => (body: unknown): boolean => JSON.stringify((body as { messages: unknown }).messages).includes(text);

/** A reminder of the owner's own that is due in a moment, saved the way the form saves one. */
const soon = (page: Page, id: string, text: string): Promise<unknown> =>
  page.evaluate(
    `window.waivebot.routines.save(${JSON.stringify({ id, botId: 'assistant', name: text, enabled: true, trigger: { kind: 'once', at: new Date(Date.now() + 700).toISOString() }, prompt: text, remind: 'owner', rateCap: { maxRuns: 6, perMs: 3_600_000 }, tokenBudget: 200_000, heartbeat: false })})`,
  );

test('a bot sets a reminder in a chat; when it is due the bar shows it with no model asked, and it waits through a restart until it is dealt with', async () => {
  const { page, server } = await launch({
    hostOverrides: TICK,
    server: { script: [{ when: mentions('remind me'), toolCalls: [{ name: 'remind_me', args: { text: 'Call Ada about the invoice.', in_minutes: 600 } }] }, { text: 'I will remind you in ten hours.' }] },
  });
  await waitForPicker(page, 'mock/mock-model');
  await send(page, 'Please remind me in ten hours to call Ada about the invoice.');
  await expect(page.getByTestId('approval-payload').first()).toContainText('Call Ada about the invoice.');
  await expect(page.getByTestId('approval-payload').first()).toContainText('600 minutes after your answer');
  await answerApprovalInline(page, 'allow-once');
  await turnOver(page);

  await openPlace(page, 'routines');
  const row = page.getByTestId('routine-row');
  await expect(row).toContainText('only reminds you, set by Assistant');
  const asked = chatRequests(server).length;
  await row.getByTestId('routine-run-now').click();
  const bar = page.getByTestId('reminder-bar');
  await expect(bar.getByTestId('reminder-text')).toHaveText('Call Ada about the invoice.');
  await expect(bar.getByTestId('reminder-when')).toContainText('Set by Assistant, in its own words');
  await expect(row.getByTestId('routine-last')).toContainText('Shown to you');

  // One the owner set, by its own time. The bar has both, on every page.
  await soon(page, 'mine', 'Take the bins out.');
  await expect(bar.getByTestId('reminder-due')).toHaveCount(2);
  await openPlace(page, 'memory');
  await expect(bar).toBeVisible();
  // No model was asked for either of them, and no other notice says the same again.
  expect(chatRequests(server).length).toBe(asked);
  await expect(page.getByTestId('routine-notices')).toHaveCount(0);

  const kept = await closeApp();
  const again = await launch({ reuse: kept, hostOverrides: TICK });
  await waitForPicker(again.page, 'mock/mock-model');
  const after = again.page.getByTestId('reminder-bar');
  await expect(after.getByTestId('reminder-due')).toHaveCount(2);
  await after.getByTestId('reminder-due').filter({ hasText: 'bins' }).getByTestId('reminder-done').click();
  await expect(after.getByTestId('reminder-due')).toHaveCount(1);
  // "Again in an hour": gone from the bar, and in the list as one that is still to come.
  await after.getByTestId('reminder-later').selectOption({ label: 'in an hour' });
  await expect(after).toHaveCount(0);
  await openPlace(again.page, 'routines');
  await expect(again.page.getByTestId('routine-row').filter({ hasText: 'Call Ada about the invoice.' })).toHaveCount(2);
});

test('the owner writes one on the form and has them sent to their direct messages; the message holds the words, the log does not', async () => {
  const mock = await startMockDiscord();
  onClose(() => mock.stop());
  const { page, dir } = await launch({
    hostOverrides: TICK,
    settings: { integrations: { discord: { applicationId: MOCK_DISCORD_APPLICATION_ID, allowedUserIds: [OWNER.id], allowedUserNames: { [OWNER.id]: 'Sam' }, ownerUserId: OWNER.id } } },
    env: { WAIVEBOT_TEST_DISCORD_API: mock.apiBase },
    server: { script: [] },
  });
  await waitForPicker(page, 'mock/mock-model');
  await openPlace(page, 'routines');
  await page.getByTestId('reminder-new').click();
  // Nothing about bots on this form, and only times to choose from.
  await expect(page.getByTestId('routine-bot')).toHaveCount(0);
  await expect(page.getByTestId('routine-prompt')).toHaveCount(0);
  await expect(page.getByTestId('routine-when-mail')).toHaveCount(0);
  await expect(page.getByTestId('reminders-to-discord')).toBeDisabled();
  await expect(page.getByTestId('reminders-to-discord-needs')).toContainText('Discord is not connected');
  await page.evaluate(`window.waivebot.discord.connect(${JSON.stringify(MOCK_DISCORD_TOKEN)})`);
  await mock.waitForConnected();
  // The box shows what the main process has kept, a moment after the click.
  await page.getByTestId('reminders-to-discord').click();
  await expect(page.getByTestId('reminders-to-discord')).toBeChecked();
  await page.getByTestId('routine-save').click();
  await expect(page.getByTestId('routines-error')).toHaveText('Write what you want to be reminded of.');
  await page.getByTestId('reminder-words').fill('Water the plants.');
  await page.getByTestId('routine-when').selectOption('daily');
  await page.getByTestId('routine-time').fill('07:30');
  await page.getByTestId('routine-save').click();
  await expect(page.getByTestId('routines-notice')).toHaveText('The reminder “Water the plants.” is set.');
  await expect(page.getByTestId('routine-row')).toContainText('Every day at 07:30 · only reminds you');

  await soon(page, 'mine', 'Call the dentist.');
  await mock.waitFor(() => mock.messages.length === 1, 20_000, 'the reminder in the direct messages');
  expect(mock.messages[0]).toMatchObject({ channelId: OWNER_DM, flags: 4, buttons: [], allowedMentions: { parse: [] } });
  expect(mock.messages[0]?.content).toMatch(/^\*\*Reminder\*\* for .*\nYou wrote:\n> Call the dentist\.$/);
  await expect(page.getByTestId('reminder-text')).toHaveText('Call the dentist.');
  const rows = await auditOnce(dir, (lines) => lines.some((line) => line['status'] === 'result-sent'), 'a row for the reminder');
  expect(JSON.stringify(rows)).not.toMatch(/dentist|plants/i);
  await openPlace(page, 'activity');
  await expect(page.getByText('The reminder “Call the dentist.” was sent to your Discord direct messages.').first()).toBeVisible();
});

test('a bot’s reminder stays the bot’s when only its time changes, comes again when it was told and gets a new time, and outlives the bot', async () => {
  const base = { enabled: true, rateCap: { maxRuns: 6, perMs: 3_600_000 }, tokenBudget: 200_000, heartbeat: false };
  const { page } = await launch({
    hostOverrides: TICK,
    server: { script: [] },
    moreBots: [{ id: 'clerk', name: 'Clerk' }],
  });
  await waitForPicker(page, 'mock/mock-model');
  await page.evaluate(
    `window.waivebot.routines.save(${JSON.stringify({ ...base, id: 'pay', botId: 'clerk', name: 'Pay the rent.', trigger: { kind: 'once', at: new Date(Date.now() + 500).toISOString() }, prompt: 'Pay the rent.', remind: 'bot' })})`,
  );
  await page.getByTestId('reminder-done').click();
  await openPlace(page, 'routines');
  const row = page.getByTestId('routine-row');
  await expect(row.getByTestId('routine-enabled')).not.toBeChecked();
  // Told already: switched on as it is, it would never come.
  await row.getByTestId('routine-enabled').click();
  await expect(page.getByTestId('routines-error')).toContainText('press Edit and choose a new time');
  await expect(row.getByTestId('routine-enabled')).not.toBeChecked();

  await row.getByTestId('routine-edit').click();
  await expect(page.getByTestId('reminder-by-bot')).toHaveText('Clerk wrote these words. If you change them, they are yours.');
  await page.getByTestId('routine-once-at').fill('2035-01-02T09:00');
  await page.getByTestId('routine-save').click();
  await expect(page.getByTestId('routines-notice')).toHaveText('The reminder “Pay the rent.” is set.');
  await expect(row.getByTestId('routine-enabled')).toBeChecked();
  await expect(row).toContainText('only reminds you, set by Clerk');

  await openPlace(page, 'bots');
  await page.getByTestId('bot-row').filter({ hasText: 'Clerk' }).click();
  await page.getByTestId('bot-delete').click();
  // No bot is needed to show it, so the question says nothing about it.
  await expect(page.getByTestId('bot-delete-question')).toContainText('Its conversations stay');
  await expect(page.getByTestId('bot-delete-question')).not.toContainText('scheduled task');
  await page.getByTestId('bot-delete-confirm').click();
  await expect(page.getByTestId('bot-note')).toContainText('The bot was deleted.');
  await openPlace(page, 'routines');
  await expect(row).toContainText('only reminds you, set by a bot that was deleted');
  await expect(row.getByTestId('routine-enabled')).toBeChecked();

  await row.getByTestId('routine-edit').click();
  await page.getByTestId('reminder-words').fill('Pay the rent by card.');
  await expect(page.getByTestId('reminder-by-bot')).toHaveCount(0);
  await page.getByTestId('routine-save').click();
  await expect(row).toContainText('Pay the rent by card.');
  await expect(row).not.toContainText('set by');
});
