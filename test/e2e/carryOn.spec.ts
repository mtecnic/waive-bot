import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { closeCurrent, launch } from './harness';
import type { LaunchOptions } from './harness';
import type { MockStep } from '../fixtures/mockLlmServer';
import { answerApproval, auditLines, auditOnce, chatBodies, openPlace, readSettings, send, settingsReachedHost, stillFor, turnOver, waitForPicker } from './helpers';

/**
 * Carrying on by itself when a background job comes back: a bot hands a job out, nobody is talking to it when
 * the result arrives, and it goes on with what the owner had asked for. Every "bot" here is the mock model
 * answering from a script. The rules one by one are in test/unit/fleet/carryOn*.test.ts.
 */

test.afterEach(closeCurrent);

const CLERK = { id: 'clerk', name: 'Clerk', tools: ['read_file', 'list_files'] };
const TASK = 'Sort the invoices in the folder by month and list what is missing.';
const CARRIED_ON = 'A background job came back, so Assistant carried on by itself.';

const fromClerk = (body: unknown): boolean => JSON.stringify(body).includes('handed you this task to do in the background');
/** A request of the turn the app starts: it holds the app's fixed instruction. */
const byItself = (body: unknown): boolean => JSON.stringify(body).includes('the app has started this turn so that you can carry on');
const ownersTurn = (body: unknown): boolean => !fromClerk(body) && !byItself(body);

/** The clerk's answer starts only after `clerkMs`, so that the owner has left the chat by then. */
function story(options: { clerkMs: number; more: MockStep[]; settings?: Record<string, unknown> }): LaunchOptions {
  return {
    bot: { tools: ['read_file', 'hand_off', 'check_tasks'], delegateTo: ['clerk'] },
    moreBots: [CLERK],
    ...(options.settings !== undefined ? { settings: options.settings } : {}),
    hostOverrides: { carryOn: { gatherMs: 100, gatherMaxMs: 500, startMs: 100, typingMs: 500 } },
    server: {
      script: [
        { when: ownersTurn, toolCalls: [{ name: 'hand_off', args: { to: 'clerk', title: 'Sort the invoices', task: TASK } }] },
        { when: fromClerk, text: 'March is missing.', delayMs: options.clerkMs },
        { when: ownersTurn, text: 'I have asked the clerk.' },
        ...options.more,
      ],
    },
  };
}

async function askForIt(page: Page): Promise<void> {
  await waitForPicker(page, 'mock/mock-model');
  await send(page, 'Have the invoices sorted, then tell me what to ask the supplier for');
  await answerApproval(page, 'allow-once');
  await expect(page.getByTestId('message-assistant').last()).toContainText('I have asked the clerk.', { timeout: 20_000 });
  await turnOver(page);
}

test('a bot that handed a job out carries on by itself when it comes back, while the owner is on another page', async () => {
  const { page, server, dir } = await launch(story({ clerkMs: 400, more: [{ when: byItself, text: 'March is missing: ask the supplier for the March invoice.' }] }));
  await askForIt(page);
  await openPlace(page, 'routines');
  // The clerk answers slowly, so this is given longer than an ordinary line of the log.
  await expect.poll(() => auditLines(dir).some((line) => line.action === 'carry-on.end' && line.status === 'done'), { message: 'the turn the app started is over', timeout: 30_000 }).toBe(true);

  await openPlace(page, 'chat');
  const chat = page.getByTestId('chat-drop');
  await expect(chat.getByTestId('message-assistant').last()).toContainText('ask the supplier for the March invoice');
  // Said in the app's voice, before the bot's words: nobody asked for this just now, and which job it was.
  const text = await chat.innerText();
  const said = text.indexOf(CARRIED_ON);
  expect(said).toBeGreaterThan(text.indexOf('I have asked the clerk.'));
  expect(text.indexOf('Sort the invoices', said)).toBeGreaterThan(said);
  expect(text.indexOf('ask the supplier for the March invoice')).toBeGreaterThan(text.indexOf('Sort the invoices', said));
  // The owner wrote once. Nothing waits any more, neither here nor on the Team page.
  await expect(page.getByTestId('message-user')).toHaveCount(1);
  await expect(page.locator('[data-testid^="chat-inbox-card-"]')).toHaveCount(0);
  await page.getByTestId('nav-fleet').click();
  await expect(page.locator('[data-testid^="fleet-inbox-item-"]')).toHaveCount(0);
  expect(chatBodies(server).filter(byItself)).toHaveLength(1);
  // The record says so in words.
  await openPlace(page, 'activity');
  await expect(page.getByTestId('activity-view')).toContainText('Assistant carried on by itself in a conversation, because a background job had come back.');
});

test('with the switch off the result waits, as it always did, until the owner writes', async () => {
  const { page, server, dir } = await launch(story({ clerkMs: 400, more: [{ when: ownersTurn, text: 'March is missing.' }] }));
  await waitForPicker(page, 'mock/mock-model');
  // The owner switches it off in Settings, in the words of the switch.
  await page.getByTestId('open-settings').click();
  const box = page.getByLabel('When a background job comes back, carry on without waiting for me');
  await expect(box).toBeChecked();
  // Clicked rather than `uncheck`ed: the box follows the saved setting, a moment later.
  await box.click();
  await expect(box).not.toBeChecked();
  await expect(page.getByTestId('bg-carry-on-hint')).toContainText('The result waits');
  await expect.poll(() => (readSettings(dir)['background'] as { carryOn?: boolean } | undefined)?.carryOn).toBe(false);
  await settingsReachedHost(page, '(settings) => settings.background.carryOn === false');
  await page.getByTestId('close-settings').click();

  await askForIt(page);
  await openPlace(page, 'routines');
  await page.getByTestId('nav-fleet').click();
  await expect(page.locator('[data-testid^="fleet-inbox-item-"]')).toHaveCount(1, { timeout: 20_000 });
  await openPlace(page, 'chat');
  const card = page.locator('[data-testid^="chat-inbox-card-"]');
  await expect(card).toHaveCount(1);
  // A real wait: the model would be asked as soon as the result was in, and nothing later shows that it was not.
  await stillFor(page, 1000);
  expect(chatBodies(server)).toHaveLength(3);
  await expect(card).not.toContainText('by itself');
  await expect(page.getByTestId('chat-drop')).not.toContainText(CARRIED_ON);
  expect(auditLines(dir).filter((line) => String(line.action).startsWith('carry-on'))).toEqual([]);

  await send(page, 'What came back?');
  await expect(page.getByTestId('message-assistant').last()).toContainText('March is missing.', { timeout: 20_000 });
  await turnOver(page);
  await expect(card).toHaveCount(0);
});

test('the owner stays in the chat and writes while the bot carries on: the owner’s message goes first', async () => {
  const { page, server, dir } = await launch(
    story({
      clerkMs: 50,
      more: [
        // Never finishes by itself: it is stopped for the owner.
        { when: (body) => byItself(body) && !JSON.stringify(body).includes('Leave it for today'), text: 'I am writing to the supplier', hang: 'mid-stream' },
        { when: (body) => JSON.stringify(body).includes('Leave it for today'), text: 'All right, tomorrow then.' },
      ],
    }),
  );
  await askForIt(page);
  await expect(page.getByTestId('carry-on-note')).toContainText('your message goes first', { timeout: 20_000 });
  await expect.poll(() => chatBodies(server).filter(byItself).length).toBe(1);
  await send(page, 'Leave it for today');
  await expect(page.getByTestId('message-assistant').last()).toContainText('All right, tomorrow then.', { timeout: 20_000 });
  await turnOver(page);
  await expect(page.getByTestId('carry-on-note')).toHaveCount(0);
  // What the bot had begun is on the page too, in the order it happened, with the reason it stopped.
  const chat = page.getByTestId('chat-drop');
  await expect(chat).toContainText('You wrote, so the bot stopped carrying on by itself and answers you first.');
  const text = await chat.innerText();
  const order = [CARRIED_ON, 'You wrote, so the bot stopped', 'Leave it for today', 'All right, tomorrow then.'].map((part) => text.indexOf(part));
  expect(order).toEqual([...order].sort((a, b) => a - b));
  expect(Math.min(...order)).toBeGreaterThan(-1);
  await auditOnce(dir, (lines) => lines.some((line) => line.action === 'carry-on.end' && line.status === 'stopped'), 'the turn the app started made way');
});
