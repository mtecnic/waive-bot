import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { MOCK_DISCORD_APPLICATION_ID, MOCK_DISCORD_TOKEN, startMockDiscord } from '../fixtures/mockDiscord';
import type { MockDiscord, MockUser } from '../fixtures/mockDiscord';
import { closeApp, closeCurrent, launch, onClose } from './harness';
import { answerApprovalInline, auditLines, auditOnce, openPlace, send, turnOver, waitForPicker } from './helpers';

/**
 * "Send me the result" of a scheduled task, in the built app: the page, the main process and the agent host as they
 * run, a scripted model, and the stand-in Discord service on this computer. Nothing here has met the real Discord.
 */

test.afterEach(closeCurrent);

const OWNER: MockUser = { id: '400000000000000001', username: 'sam', global_name: 'Sam' };
const OWNER_DM = '500000000000000001';
const TICK = { schedulerTickMs: 200 };
const mentions = (text: string) => (body: unknown): boolean => JSON.stringify((body as { messages: unknown }).messages).includes(text);

const state = (page: Page): Promise<string> => page.evaluate('window.waivebot.discord.status().then((s) => s.state)') as Promise<string>;
const ended = (page: Page, id: string): Promise<string[]> =>
  page.evaluate(`window.waivebot.routines.history(${JSON.stringify(id)}, 50).then((runs) => runs.map((run) => run.status).filter((status) => status !== 'running'))`) as Promise<string[]>;
const resultRows = (dir: string): string[] => auditLines(dir).filter((line) => line['action'] === 'send-result').map((line) => `${String(line['status'])}: ${String(line['detail'])}`);

async function connect(page: Page, mock: MockDiscord): Promise<void> {
  expect(((await page.evaluate(`window.waivebot.discord.connect(${JSON.stringify(MOCK_DISCORD_TOKEN)})`)) as { state: string }).state).toBe('online');
  await mock.waitForConnected();
}

test('the owner switches it on in the form, the task runs, and its result arrives in their direct messages; a task a bot made, asking for the same, sends nothing', async () => {
  const mock = await startMockDiscord();
  onClose(() => mock.stop());
  const BRIEFING = 'Three orders came in, 240 euros in all.\n@everyone see [the list](https://shop.example/orders?today=1)';
  const { page, dir } = await launch({
    hostOverrides: TICK,
    // Off on a new bot; the owner has let this one set up tasks.
    bot: { tools: ['schedule_task'] },
    settings: { integrations: { discord: { applicationId: MOCK_DISCORD_APPLICATION_ID, allowedUserIds: [OWNER.id], allowedUserNames: { [OWNER.id]: 'Sam' } } } },
    env: { WAIVEBOT_TEST_DISCORD_API: mock.apiBase },
    server: {
      script: [
        { when: mentions('Add up the orders'), text: BRIEFING },
        { when: mentions('Add up the orders'), text: 'A second briefing.' },
        {
          when: mentions('plan a stock check'),
          toolCalls: [{ name: 'schedule_task', args: { name: 'Stock check', prompt: 'Count the shelves and list what is nearly gone.', cron: '0 7 * * *', timezone: 'UTC', alsoSendTo: ['discord-dm'], sendResult: true } }],
        },
        { when: mentions('Count the shelves'), text: 'STOCK-RESULT-WORDS nothing is short.' },
      ],
    },
  });
  await waitForPicker(page, 'mock/mock-model');

  // The form, before anything is set up: "in the app only", what is missing, and the way to put it right.
  await openPlace(page, 'routines');
  await page.getByTestId('routine-new').click();
  await page.getByTestId('routine-name').fill('Morning briefing');
  await page.getByTestId('routine-prompt').fill('Add up the orders of today and tell me the total.');
  const choice = page.getByTestId('routine-send-discord');
  await expect(page.getByTestId('routine-send-app')).toBeChecked();
  await expect(choice).toBeDisabled();
  await expect(page.getByTestId('routine-send-leaves')).toContainText('goes through Discord, and Discord keeps it');
  await expect(page.getByTestId('routine-send-needs')).toContainText('Discord is not connected');
  await page.getByTestId('routine-send-open-messaging').click();
  await expect(page.getByTestId('gateway-view')).toBeVisible();
  await connect(page, mock);
  // Connected, but nobody is marked as the owner yet.
  await openPlace(page, 'routines');
  await expect(page.getByTestId('routine-send-needs')).toContainText('This is me');
  await expect(choice).toBeDisabled();
  await page.getByTestId('routine-send-open-messaging').click();
  await page.getByTestId(`gateway-sender-owner-discord-${OWNER.id}`).click();
  await openPlace(page, 'routines');
  await expect(page.getByTestId('routine-send-who')).toContainText('It goes to Sam');
  // What was typed is still there. "Approval requests in my direct messages" is off, and is not needed.
  await expect(page.getByTestId('routine-name')).toHaveValue('Morning briefing');
  await choice.check();
  await page.getByTestId('routine-save').click();
  const row = page.getByTestId('routine-row').filter({ hasText: 'Morning briefing' });
  await expect(row.getByTestId('routine-sends')).toContainText('also sent to your Discord');
  expect(((await page.evaluate('window.waivebot.settings.get()')) as { integrations: { discord: { approvalsInDm: boolean } } }).integrations.discord.approvalsInDm).toBe(false);
  expect(mock.messages).toEqual([]);

  // The task runs.
  await row.getByTestId('routine-run-now').click();
  await mock.waitFor(() => mock.messages.length === 1, 20_000, 'the result in the direct messages');
  const [message] = mock.messages;
  expect(message).toMatchObject({ channelId: OWNER_DM, flags: 4, buttons: [], allowedMentions: { parse: [] } });
  expect(message?.content).toContain('**Result of a scheduled task**\nTask: `Morning briefing`\nBot: Assistant, ');
  expect(message?.content).toContain('> Three orders came in, 240 euros in all.');
  expect(message?.content).toContain('the list (<https://shop.example/orders?today=1>)');
  expect(mock.fetchedForPreview).toEqual([]);
  // The log says which task and how long, and nothing of the text.
  const rows = await auditOnce(dir, (lines) => lines.some((line) => line['status'] === 'result-sent'), 'a row for the result');
  const sent = rows.find((line) => line['status'] === 'result-sent');
  expect(String(sent?.['detail'])).toMatch(/^routine [^;]+; \d+ characters in 1 message$/);
  expect(JSON.stringify(rows.filter((line) => line['action'] === 'send-result'))).not.toMatch(/orders|briefing/i);

  // A bot asks for a task whose result is sent. The owner agrees to the task, and gets one that sends nothing.
  await openPlace(page, 'chat');
  await send(page, 'plan a stock check');
  await answerApprovalInline(page, 'allow-once');
  await turnOver(page);
  await openPlace(page, 'routines');
  const made = page.getByTestId('routine-row').filter({ hasText: 'Stock check' });
  await expect(made).toBeVisible();
  await expect(made.getByTestId('routine-sends')).toHaveCount(0);
  const madeId = (await made.getAttribute('data-routine-id')) ?? '';
  await made.getByTestId('routine-run-now').click();
  await expect.poll(() => ended(page, madeId), { timeout: 20_000 }).toEqual(['success']);
  // The control: what ended after it was sent, so had this one been going to be, it would be there by now.
  await row.getByTestId('routine-run-now').click();
  await mock.waitFor(() => mock.messages.some((said) => said.content.includes('A second briefing.')), 20_000, 'the second result');
  expect(mock.messages).toHaveLength(2);
  expect(JSON.stringify(mock.requests)).not.toContain('STOCK-RESULT-WORDS');

  // Read back on the Activity page, in words.
  await openPlace(page, 'activity');
  await expect(page.getByText('The result of the task “Morning briefing” was sent to your Discord direct messages').first()).toBeVisible();
});

test('a result that ended while Discord could not be reached waits through a restart and is then sent once, whole, in parts', async () => {
  const mock = await startMockDiscord();
  onClose(() => mock.stop());
  const LONG = `${'Every order of the week is packed and paid. '.repeat(120)}THE-LAST-WORDS`;
  const env = { WAIVEBOT_TEST_DISCORD_API: mock.apiBase };
  const first = await launch({
    hostOverrides: TICK,
    settings: { integrations: { discord: { applicationId: MOCK_DISCORD_APPLICATION_ID, allowedUserIds: [OWNER.id], allowedUserNames: { [OWNER.id]: 'Sam' }, ownerUserId: OWNER.id } } },
    env,
    server: { script: [{ when: mentions('Go through the orders'), text: LONG }, { when: mentions('Go through the orders'), text: 'Nothing new since.' }] },
  });
  await waitForPicker(first.page, 'mock/mock-model');
  await connect(first.page, mock);
  // Discord goes away, and lets nobody in again for now.
  mock.closeOnIdentify = 4000;
  mock.rejectResume = true;
  mock.dropGateway();
  await expect.poll(() => state(first.page), { timeout: 20_000 }).not.toBe('online');

  // This one is started by its own time.
  await first.page.evaluate(
    `window.waivebot.routines.save(${JSON.stringify({ id: 'weekly', botId: 'assistant', name: 'Weekly orders', enabled: true, trigger: { kind: 'once', at: new Date(Date.now() + 1000).toISOString() }, prompt: 'Go through the orders of this week and say how each one stands.', rateCap: { maxRuns: 6, perMs: 3_600_000 }, tokenBudget: 200_000, heartbeat: false, alsoSendTo: ['discord-dm'] })})`,
  );
  await expect.poll(() => ended(first.page, 'weekly'), { timeout: 20_000 }).toEqual(['success']);
  const file = join(first.dir, 'results', 'state.json');
  await expect.poll(() => (JSON.parse(readFileSync(file, 'utf8')) as { waiting: unknown[] }).waiting.length, { timeout: 20_000 }).toBe(1);
  expect(mock.messages).toEqual([]);

  let kept = await closeApp();
  mock.closeOnIdentify = null;
  mock.rejectResume = false;
  const second = await launch({ reuse: kept, env, hostOverrides: TICK });
  await waitForPicker(second.page, 'mock/mock-model');
  await mock.waitFor(() => mock.messages.some((said) => said.content.includes('THE-LAST-WORDS')), 30_000, 'the whole result');
  await auditOnce(second.dir, (lines) => lines.some((line) => line['status'] === 'result-sent'), 'a row for the result');
  const parts = mock.messages.length;
  expect(parts).toBeGreaterThan(2);
  for (const said of mock.messages) {
    expect(said).toMatchObject({ channelId: OWNER_DM, flags: 4 });
    expect(said.content.length).toBeLessThanOrEqual(2000);
  }
  expect(resultRows(second.dir)).toEqual(['result-sending-on: routine weekly', `result-sent: routine weekly; ${LONG.length} characters in ${parts} messages`]);
  // Sent, so nothing of it is kept in that file any more.
  expect(readFileSync(file, 'utf8')).not.toContain('Every order of the week');

  // Another restart, and online again: it does not come a second time. The next result is the next message.
  kept = await closeApp();
  const third = await launch({ reuse: kept, env, hostOverrides: TICK });
  await waitForPicker(third.page, 'mock/mock-model');
  await expect.poll(() => state(third.page), { timeout: 20_000 }).toBe('online');
  await openPlace(third.page, 'routines');
  await expect(third.page.getByTestId('routine-sends')).toHaveCount(1);
  await third.page.getByTestId('routine-run-now').click();
  await mock.waitFor(() => mock.messages.some((said) => said.content.includes('Nothing new since.')), 20_000, 'the next result');
  expect(mock.messages).toHaveLength(parts + 1);
});
