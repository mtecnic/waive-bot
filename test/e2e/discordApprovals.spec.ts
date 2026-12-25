import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { parseDiscordApprovalCustomId } from '../../src/shared/discordApprovals';
import { MOCK_DISCORD_APPLICATION_ID, MOCK_DISCORD_TOKEN, startMockDiscord } from '../fixtures/mockDiscord';
import type { BotMessage, MockDiscord, MockUser } from '../fixtures/mockDiscord';
import { closeCurrent, launch, onClose } from './harness';
import { answerApprovalInline, auditLines, auditOnce, HOST_TAP_ENV, openPlace, profileText, readSettings, readWorkspaceFile, send, sentToHost, settingsReachedHost, toolCard, turnOver, waitForPicker } from './helpers';
import { grantMail, hasTools, launchWithMail, sendLatestDraft, signIn, startMailWorld, waitForMail, widen } from './mailWorld';

/**
 * Answering a waiting request from the owner's own direct messages on Discord, in the built app: the page, the
 * main process and the agent host as they run, a scripted model, and the stand-in Discord service on this
 * computer. Nothing here has met the real Discord.
 */

test.afterEach(closeCurrent);

const OWNER: MockUser = { id: '400000000000000001', username: 'sam', global_name: 'Sam' };
const OWNER_DM = '500000000000000001';
const FILE_BODY = 'SECRET-FILE-BODY-77 stays on this computer';
const write = (path: string, content: string) => ({ name: 'write_file', args: { path, content } });

const latest = (message: BotMessage): string => message.edits.at(-1) ?? message.content;
/** The message with buttons the bot sent last. */
const asked = (mock: MockDiscord, nth: number): Promise<BotMessage> =>
  mock.waitFor(() => mock.messagesIn(OWNER_DM).filter((message) => message.sentButtons !== undefined)[nth], 20_000, `approval message ${nth + 1} in the owner's direct messages`);
const approvalRows = (dir: string): Record<string, unknown>[] => auditLines(dir).filter((line) => line['kind'] === 'approval');
/** A row of the activity log that is expected: waited for, then returned. */
const rowOnce = async (dir: string, status: string, kinds: string[] = ['approval']): Promise<Record<string, unknown> | undefined> => {
  const is = (line: Record<string, unknown>): boolean => kinds.includes(String(line['kind'])) && line['status'] === status;
  return (await auditOnce(dir, (lines) => lines.some(is), `a row "${status}"`)).find(is);
};

async function connect(page: Page, mock: MockDiscord): Promise<void> {
  await waitForPicker(page, 'mock/mock-model');
  expect(((await page.evaluate(`window.waivebot.discord.connect(${JSON.stringify(MOCK_DISCORD_TOKEN)})`)) as { state: string }).state).toBe('online');
  await mock.waitForConnected();
}

test('a bot asks, the owner switches approvals on for their own direct messages, presses Approve there, and the action runs', async () => {
  const mock = await startMockDiscord();
  onClose(() => mock.stop());
  const { app, page, server, dir, workspaceDir } = await launch({
    settings: { integrations: { discord: { applicationId: MOCK_DISCORD_APPLICATION_ID, allowedUserIds: [OWNER.id], allowedUserNames: { [OWNER.id]: 'Sam' } } } },
    env: { ...HOST_TAP_ENV, WAIVEBOT_TEST_DISCORD_API: mock.apiBase },
    // Only the first answer is scripted; every later one is the stand-in model's plain "You said: …".
    server: { script: [{ toolCalls: [write('note.txt', FILE_BODY)] }] },
  });
  await connect(page, mock);

  // Off to begin with, and it says what it needs: somebody marked as the owner.
  await page.getByTestId('nav-gateway').click();
  const block = page.getByTestId('gateway-approvals-in-dm');
  await expect(block).toHaveAttribute('data-on', 'false');
  await expect(page.getByTestId('gateway-approvals-in-dm-needs-owner')).toContainText('This is me');
  await expect(page.getByTestId('gateway-approvals-in-dm-switch')).toHaveCount(0);
  await page.getByTestId(`gateway-sender-owner-discord-${OWNER.id}`).click();
  const toggle = page.getByTestId('gateway-approvals-in-dm-switch');
  await expect(toggle).not.toBeChecked();
  await expect(page.getByTestId('gateway-approvals-in-dm-who')).toContainText('Off. Nothing is sent.');
  await toggle.check();
  await expect(block).toHaveAttribute('data-on', 'true');
  await expect(page.getByTestId('gateway-approvals-in-dm-who')).toContainText('Requests go to Sam');
  await settingsReachedHost(page, `(s) => s.integrations.discord.approvalsInDm === true && s.integrations.discord.ownerUserId === '${OWNER.id}'`);
  expect((readSettings(dir).integrations as { discord: { approvalsInDm: boolean } }).discord.approvalsInDm).toBe(true);
  // Switching it on sent nothing: there is nothing to answer yet.
  expect(mock.messages).toEqual([]);

  // The bot asks. The card waits in the chat as always, and the same request arrives as one direct message.
  await openPlace(page, 'chat');
  await send(page, 'write the note');
  const card = toolCard(page, 'write_file').first();
  await expect(card).toHaveAttribute('data-tool-status', 'waiting');
  const message = await asked(mock, 0);
  expect(message.channelId).toBe(OWNER_DM);
  expect(message.content).toContain('**Assistant** wants to write a file.');
  expect(message.content).toContain('note.txt');
  expect(message.content).not.toContain('SECRET-FILE-BODY-77');
  expect(message.buttons.map((button) => button.label)).toEqual(['Approve', 'Always', 'Auto for this task', 'Decline']);
  expect(mock.messages).toHaveLength(1);
  expect(readWorkspaceFile(workspaceDir, 'note.txt')).toBeNull();

  // Typing the word is conversation: the bot answers it, and the request waits as before.
  mock.emitDm(OWNER, 'approve', OWNER_DM);
  await mock.waitFor(() => mock.messagesIn(OWNER_DM).some((m) => latest(m).startsWith('You said: approve')), 20_000, 'the chat reply to the typed word');
  expect(((await page.evaluate('window.waivebot.approvals.list()')) as unknown[]).length).toBe(1);
  expect(readWorkspaceFile(workspaceDir, 'note.txt')).toBeNull();
  expect(approvalRows(dir).map((line) => line['status'])).toEqual(['asked']);

  // The button.
  const press = mock.pressButton(message, 'Approve', OWNER);
  await expect.poll(() => readWorkspaceFile(workspaceDir, 'note.txt'), { timeout: 20_000 }).toBe(FILE_BODY);
  await expect(card).toHaveAttribute('data-tool-status', 'done');
  // The chat says how the request ended under its call, as it does for an answer given in the window, and where.
  await expect(card.getByTestId('approval-outcome')).toHaveText('You allowed this once. Answered from Discord.');
  await turnOver(page);
  await expect(page.getByTestId('approvals-badge')).toHaveCount(0);
  // Acknowledged as Discord asks for a button (a deferred update), then the message says what happened and has no buttons left.
  await expect.poll(() => latest(message)).toContain('**Approved.**');
  expect(message.buttons).toEqual([]);
  expect(mock.interactionCallbacks.filter((callback) => callback.interactionId === press.id).map((callback) => callback.type)).toEqual([6]);
  // The record: asked, then allowed once, and it says where the answer was given.
  const allowed = await rowOnce(dir, 'allowed-once');
  expect(String(allowed?.['detail'])).toMatch(/^approval ap-[0-9a-f-]{36}; answered from Discord$/);

  // The single-use code was in the buttons and nowhere the app keeps, shows or sends anything else.
  const code = parseDiscordApprovalCustomId(message.sentButtons?.[0]?.customId ?? '')?.code ?? '';
  expect(code).toMatch(/^[A-Za-z0-9_-]{32}$/);
  // Every file of the profile but the vault: the activity log, the conversations, the traces, the inbox, the settings.
  expect(profileText(dir)).not.toContain(code);
  // Every request the model received, the Discord conversation's included.
  expect(server.requests.length).toBeGreaterThan(2);
  expect(JSON.stringify(server.requests)).not.toContain(code);
  // The page, and what its bridge answers about approvals and activity.
  expect(await page.content()).not.toContain(code);
  expect(JSON.stringify(await page.evaluate('Promise.all([window.waivebot.approvals.list(), window.waivebot.approvals.grants(), window.waivebot.audit.list({ limit: 200 })])'))).not.toContain(code);
  // Nothing the bot said on Discord repeats it.
  for (const said of mock.messages) expect([said.content, ...said.edits].join('\n')).not.toContain(code);
  // The control for the searches above: it did travel to the agent host, which had to post the buttons.
  expect(await sentToHost(app, [code])).toEqual([code]);
});

test('the app answers first: the Discord message says so and its buttons answer nothing; a Decline from Discord then refuses the next request', async () => {
  const mock = await startMockDiscord();
  onClose(() => mock.stop());
  const { page, dir, workspaceDir } = await launch({
    settings: { integrations: { discord: { applicationId: MOCK_DISCORD_APPLICATION_ID, allowedUserIds: [OWNER.id], allowedUserNames: { [OWNER.id]: 'Sam' }, ownerUserId: OWNER.id, approvalsInDm: true } } },
    env: { WAIVEBOT_TEST_DISCORD_API: mock.apiBase },
    server: { script: [{ toolCalls: [write('a.txt', 'A')] }, { text: 'First task done.' }, { toolCalls: [write('b.txt', 'B')] }, { text: 'Second task done.' }] },
  });
  await connect(page, mock);
  // Connecting kept what the owner had set.
  expect((readSettings(dir).integrations as { discord: { approvalsInDm: boolean; ownerUserId: string } }).discord).toMatchObject({ approvalsInDm: true, ownerUserId: OWNER.id });

  await send(page, 'first task');
  const first = await asked(mock, 0);
  expect(first.buttons).toHaveLength(4);
  // Answered where the owner is: in the chat.
  await answerApprovalInline(page, 'allow-once');
  await expect.poll(() => readWorkspaceFile(workspaceDir, 'a.txt')).toBe('A');
  await expect.poll(() => latest(first)).toContain('**Answered in the app.**');
  expect(first.buttons).toEqual([]);
  await turnOver(page);
  // An answer given here says nothing of Discord.
  await expect(toolCard(page, 'write_file').first().getByTestId('approval-outcome')).toHaveText('You allowed this once.');

  // An old button of that message, pressed by the owner themselves: nothing is allowed a second time.
  mock.emitButton({ channelId: OWNER_DM, user: OWNER, messageId: first.id, customId: first.sentButtons?.find((button) => button.label === 'Always')?.customId ?? '' });
  await rowOnce(dir, 'discord-answer-refused');
  expect(approvalRows(dir).filter((line) => line['status'] === 'discord-answer-refused')).toHaveLength(1);
  expect(approvalRows(dir).filter((line) => String(line['status']).startsWith('allowed')).map((line) => line['detail'])).toEqual([expect.not.stringContaining('Discord')]);
  expect((await page.evaluate('window.waivebot.approvals.grants()')) as unknown[]).toEqual([]);

  // The next request is declined on Discord: the write is not done, the bot is told no, and the page shows it.
  await send(page, 'second task');
  const second = await asked(mock, 1);
  const card = toolCard(page, 'write_file').nth(1);
  await expect(card).toHaveAttribute('data-tool-status', 'waiting');
  mock.pressButton(second, 'Decline', OWNER);
  await expect.poll(() => latest(second)).toContain('**Declined.**');
  expect(second.buttons).toEqual([]);
  await expect(card.getByTestId('tool-summary')).toHaveText('Not done: you said no');
  await turnOver(page);
  expect(readWorkspaceFile(workspaceDir, 'b.txt')).toBeNull();
  await expect(page.getByTestId('approvals-badge')).toHaveCount(0);
  const denied = await rowOnce(dir, 'denied-by-user');
  expect(String(denied?.['detail'])).toContain('answered from Discord');
});

test('the owner asks in their own direct messages: the bot needs a yes, sends the buttons into that conversation and waits, the button is pressed, the action runs and the reply arrives there', async () => {
  const mock = await startMockDiscord();
  onClose(() => mock.stop());
  const { page, dir, workspaceDir } = await launch({
    // The owner gave themselves tools on Discord, and said yes to a bot that reads messages, keeps notes and answers outside.
    bot: { allowRiskyCombination: true },
    settings: {
      integrations: {
        discord: { applicationId: MOCK_DISCORD_APPLICATION_ID, allowedUserIds: [OWNER.id], allowedUserNames: { [OWNER.id]: 'Sam' }, ownerUserId: OWNER.id, approvalsInDm: true, allowTools: true, userPolicies: { [OWNER.id]: { tier: 'act', tools: ['read_file', 'write_file'] } } },
      },
    },
    env: { WAIVEBOT_TEST_DISCORD_API: mock.apiBase },
    server: { script: [{ toolCalls: [write('from-dm.txt', FILE_BODY)] }, { text: 'I wrote the note you asked for.' }] },
  });
  await connect(page, mock);

  mock.emitDm(OWNER, 'please write the note', OWNER_DM);
  // The request is a waiting one, in the app as well: its card can be answered there too.
  const message = await asked(mock, 0);
  expect(message.channelId).toBe(OWNER_DM);
  expect(message.content.split('\n').slice(0, 2)).toEqual(['**Assistant** wants to write a file.', 'Asked in your own direct messages with it on Discord.']);
  expect(message.content).toContain('from-dm.txt');
  expect(message.content).not.toContain('SECRET-FILE-BODY-77');
  expect(message.buttons.map((button) => button.label)).toEqual(['Approve', 'Always', 'Auto for this task', 'Decline']);
  await expect(page.getByTestId('approvals-badge')).toHaveText('1');
  expect(((await page.evaluate('window.waivebot.approvals.list()')) as { state: string; sessionId: string }[]).map((item) => [item.state, item.sessionId])).toEqual([['pending', `discord-${OWNER_DM}`]]);
  // Nothing is written and nothing is said in words while it waits; the bot shows that it is busy.
  expect(readWorkspaceFile(workspaceDir, 'from-dm.txt')).toBeNull();
  expect(mock.messagesIn(OWNER_DM).filter((m) => m.sentButtons === undefined)).toEqual([]);
  expect(mock.typing).toContain(OWNER_DM);

  // A typed word is not an answer and does not end the wait.
  mock.emitDm(OWNER, 'approve', OWNER_DM);
  mock.pressButton(message, 'Approve', OWNER);
  await expect.poll(() => readWorkspaceFile(workspaceDir, 'from-dm.txt'), { timeout: 20_000 }).toBe(FILE_BODY);
  // The turn carries on with the answer, and its reply arrives in the conversation the owner asked in.
  await mock.waitFor(() => mock.messagesIn(OWNER_DM).some((m) => latest(m) === 'I wrote the note you asked for.'), 20_000, "the bot's reply in the owner's direct messages");
  await expect.poll(() => latest(message)).toContain('**Approved.**');
  expect(message.buttons).toEqual([]);
  await expect(page.getByTestId('approvals-badge')).toHaveCount(0);
  await rowOnce(dir, 'allowed-once');
  const rows = approvalRows(dir);
  expect(rows.filter((line) => String(line['status']).startsWith('allowed')).map((line) => [line['status'], String(line['detail']).endsWith('; answered from Discord')])).toEqual([['allowed-once', true]]);
  // The word typed meanwhile was answered afterwards, as the conversation it is.
  await mock.waitFor(() => mock.messagesIn(OWNER_DM).some((m) => latest(m).startsWith('You said: approve')), 20_000, 'the reply to the typed word');
  expect(approvalRows(dir).filter((line) => String(line['status']).startsWith('allowed'))).toHaveLength(1);
});

test('a scheduled task of a helper bot, not the bot on Discord, wants to send a mail with nobody at the app: the owner gets it on Discord under the helper\'s name with Approve and Decline only, and Approve sends it', async () => {
  const mock = await startMockDiscord();
  onClose(() => mock.stop());
  const world = await startMailWorld();
  const MAIL_TOOLS = ['mail_search', 'mail_read', 'mail_attachment', 'mail_draft', 'mail_attach', 'mail_send'];
  // Two bots: the default one, which is the one on Discord, and a helper that does the unattended work.
  const { page, server, dir } = await launchWithMail(world, { server: { script: [] }, env: { WAIVEBOT_TEST_DISCORD_API: mock.apiBase }, hostOverrides: { schedulerTickMs: 200 }, moreBots: [{ id: 'helper', name: 'Inbox helper' }] });
  await expect(page.getByTestId('chat-input')).toBeVisible();
  const mailboxId = await signIn(page, 'gmail');
  await widen(page, mailboxId, 'send');
  await waitForMail(page, mailboxId, 0);
  await grantMail(page, mailboxId, 'helper', { read: true, draft: true, send: true }, MAIL_TOOLS);
  await page.getByTestId('nav-chat').click();
  await connect(page, mock);
  // The owner is approved and marked, and then, in a save of its own, switches answering from Discord on.
  const setDiscord = (change: Record<string, unknown>): Promise<unknown> =>
    page.evaluate(`window.waivebot.settings.get().then((s) => window.waivebot.settings.set({ ...s, integrations: { ...s.integrations, discord: { ...s.integrations.discord, ...${JSON.stringify(change)} } } }))`);
  await setDiscord({ allowedUserIds: [OWNER.id], allowedUserNames: { [OWNER.id]: 'Sam' }, ownerUserId: OWNER.id });
  await setDiscord({ approvalsInDm: true });
  await settingsReachedHost(page, `(s) => s.integrations.discord.approvalsInDm === true && s.integrations.discord.ownerUserId === '${OWNER.id}'`);

  // The task runs by itself: it writes a message and asks to send it. Nobody is there, so it is left for later.
  server.setScript([
    { when: hasTools, toolCalls: [{ name: 'mail_draft', args: { to: ['ada@customer.example'], subject: 'Your weekly report', text: 'REPORT-BODY-55: all is well.' } }] },
    sendLatestDraft(),
    { when: hasTools, text: 'The report is ready to go.' },
  ]);
  await page.evaluate(
    `window.waivebot.routines.save(${JSON.stringify({ id: 'report', name: 'Weekly report', enabled: true, botId: 'helper', rateCap: { maxRuns: 20, perMs: 3_600_000 }, tokenBudget: 200_000, heartbeat: false, trigger: { kind: 'once', at: new Date(Date.now() + 1500).toISOString() }, prompt: 'Send the weekly report to the customer.' })})`,
  );
  const message = await mock.waitFor(() => mock.messagesIn(OWNER_DM).find((m) => m.sentButtons !== undefined), 60_000, "the request in the owner's direct messages");
  expect(world.google.sent).toHaveLength(0);
  const lines = message.content.split('\n');
  // The message arrives through the bot on Discord and says whose request it is.
  expect(lines.slice(0, 3)).toEqual(['**Inbox helper** wants to send a mail.', 'Passed on by Assistant, your bot on Discord.', 'Asked by a scheduled or mail-started task.']);
  expect((readSettings(dir).integrations as { discord: { botId?: string } }).discord.botId).toBeUndefined();
  expect(message.content).toContain('ada@customer.example');
  expect(message.content).toContain('Your weekly report');
  expect(message.content).not.toContain('REPORT-BODY-55');
  expect(message.content).toContain('Nobody was there to ask, so nothing was done. "Approve" sends it, as shown in waivebot.');
  expect(message.buttons.map((button) => button.label)).toEqual(['Approve', 'Decline']);
  // The same request waits on the Approvals page, as left for later.
  await expect.poll(async () => ((await page.evaluate('window.waivebot.approvals.list()')) as { state: string }[]).map((item) => item.state)).toEqual(['queued']);

  mock.pressButton(message, 'Approve', OWNER);
  // What "Allow" on the Approvals page does for a message that waited: it goes out, exactly as it was shown there.
  await expect.poll(() => world.google.sent.length, { timeout: 30_000 }).toBe(1);
  expect(world.google.sent[0]!.raw).toContain('REPORT-BODY-55: all is well.');
  // The message's last line is written from what happened: the agent host recorded the send.
  await expect.poll(() => latest(message)).toContain('**Approved: it was sent.**');
  expect(message.buttons).toEqual([]);
  await expect.poll(async () => ((await page.evaluate('window.waivebot.approvals.list()')) as unknown[]).length).toBe(0);
  const allowed = await rowOnce(dir, 'allowed-next-run', ['approval', 'grant']);
  expect(String(allowed?.['detail'])).toContain('answered from Discord');
  // A second press of the old button sends nothing more.
  mock.emitButton({ channelId: OWNER_DM, user: OWNER, messageId: message.id, customId: message.sentButtons?.[0]?.customId ?? '' });
  await rowOnce(dir, 'discord-answer-refused');
  expect(approvalRows(dir).filter((line) => line['status'] === 'discord-answer-refused')).toHaveLength(1);
  expect(world.google.sent).toHaveLength(1);
});
