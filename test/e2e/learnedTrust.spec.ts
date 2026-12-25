import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { appendFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { closeCurrent, launch } from './harness';
import { answerApproval, answerApprovalInline, assistantText, auditLines, inlineApproval, openPlace, send, transcriptRecords, turnOver, waitForPicker } from './helpers';
import { OWNER, READER_REPLY, changeSettings, grantMail, hasTools, isReader, launchWithMail, rawMail, sendLatestDraft, signIn, startMailWorld, waitForMail, widen } from './mailWorld';
import type { MailWorld } from './mailWorld';

test.afterEach(closeCurrent);

/**
 * Learned trust, through the whole app: the owner's answers in the window are counted by the main process, the
 * card offers "Allow and stop asking for this" after three in a row, and what follows from choosing it.
 *
 * Two answers count as two only when they are a few seconds apart. A person is; a test is not, so the tests
 * shorten that one wait (WAIVEBOT_TEST_LEARN_GAP_MS). Everything else is as in the app.
 */
const QUICK = { WAIVEBOT_TEST_LEARN_GAP_MS: '0' };

/** Whether the middle of this can be pressed where it is: inside the window, with nothing lying over it. */
interface Pressable {
  getBoundingClientRect(): { left: number; top: number; width: number; height: number };
  contains(other: unknown): boolean;
  ownerDocument: { elementFromPoint(x: number, y: number): unknown };
}
const inTheOpen = (target: Locator): Promise<boolean> =>
  target.evaluate((el) => {
    const element = el as unknown as Pressable;
    const box = element.getBoundingClientRect();
    const hit = element.ownerDocument.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
    return hit !== null && element.contains(hit);
  });

const ADA = 'ada@customer.example';
const WRITE_TOOLS = ['mail_search', 'mail_read', 'mail_attachment', 'mail_draft', 'mail_attach', 'mail_send'];
const TICK = { schedulerTickMs: 200 };

type Step = { when(body: unknown): boolean; toolCalls?: { name: string; args: unknown }[]; text?: string; repeat?: number };

/** One turn: write a message, ask to send it, say that it is done. */
function message(to: string, n: number, inReplyTo?: string): Step[] {
  return [
    { when: hasTools, toolCalls: [{ name: 'mail_draft', args: { to: [to], subject: inReplyTo !== undefined ? 'Re: your question' : `Note ${n}`, text: `Message number ${n}.`, ...(inReplyTo !== undefined ? { in_reply_to: inReplyTo } : {}) } }] },
    sendLatestDraft(),
    { when: hasTools, text: `Done with message ${n}.` },
  ];
}

async function mailbox(page: Page, world: MailWorld, messages: number): Promise<string> {
  await expect(page.getByTestId('chat-input')).toBeVisible();
  const id = await signIn(page, 'gmail');
  await widen(page, id, 'send');
  await waitForMail(page, id, messages);
  await grantMail(page, id, 'assistant', { read: true, draft: true, send: true }, WRITE_TOOLS);
  await page.getByTestId('nav-chat').click();
  void world;
  return id;
}

const statuses = (dir: string): string[] => auditLines(dir).map((line) => String(line['status']));
const count = (dir: string, status: string): number => statuses(dir).filter((entry) => entry === status).length;
const learnedRows = (page: Page): Locator => page.getByTestId('learned-row');

test('mail: three allows, then the card offers "Allow and stop asking for this"; after that the same kind of message goes without asking and is logged; another recipient asks; at the daily limit it asks; one "Don\'t allow" ends it', async () => {
  const world = await startMailWorld();
  world.google.addMessage({ id: 'g1', raw: rawMail({ from: `Ada <${ADA}>`, subject: 'Order 4411', text: 'Is it on its way?' }) }, false);
  world.google.addMessage({ id: 'g2', raw: rawMail({ from: 'Zed <zed@stranger.example>', subject: 'Hello', text: 'Do you ship abroad?' }) }, false);
  const { app, page, server, dir } = await launchWithMail(world, { server: { script: [] }, env: QUICK });
  await mailbox(page, world, 2);
  let turn = 0;
  const ask = async (to: string, inReplyTo: string): Promise<number> => {
    turn += 1;
    server.setScript(message(to, turn, inReplyTo));
    await send(page, `Answer the customer, please (${turn}).`);
    return turn;
  };
  const done = async (n: number): Promise<void> => {
    await expect(assistantText(page, n - 1)).toContainText(`Done with message ${n}.`);
    await turnOver(page);
  };

  // The first three, each answered by the owner. The card says nothing about stopping until there is something to say.
  await ask(ADA, 'g1');
  await expect(inlineApproval(page)).toHaveCount(1);
  await expect(inlineApproval(page).getByTestId('approval-learn')).toHaveCount(0);
  await expect(inlineApproval(page).getByTestId('approval-allow-learn')).toHaveCount(0);
  await answerApprovalInline(page, 'allow-once');
  await done(1);

  // The second is answered on the Approvals page: the same card, the same count.
  await ask(ADA, 'g1');
  await expect(page.getByTestId('approvals-badge')).toBeVisible();
  await openPlace(page, 'approvals');
  await expect(page.getByTestId('approval-item').first().getByTestId('approval-learn')).toHaveText('Allowed once in a row; after 2 more you can stop being asked.');
  await expect(page.getByTestId('approval-item').first().getByTestId('approval-allow-learn')).toHaveCount(0);
  await expect(page.getByTestId('learned-empty')).toBeVisible();
  await answerApproval(page, 'allow-once');
  await done(2);

  await ask(ADA, 'g1');
  await expect(inlineApproval(page).getByTestId('approval-learn')).toHaveText('Allowed twice in a row; after one more you can stop being asked.');
  await answerApprovalInline(page, 'allow-once');
  await done(3);
  expect(world.google.sent).toHaveLength(3);
  expect((await page.evaluate('window.waivebot.approvals.learned()')) as unknown[]).toEqual([]);

  // The fourth offers it: in the chat, and in the bar when the owner is somewhere else. It says exactly what would stop asking.
  await ask(ADA, 'g1');
  const card = inlineApproval(page);
  await expect(card.getByTestId('approval-allow-learn')).toHaveText('Allow and stop asking for this');
  await expect(card.getByTestId('approval-learn')).toContainText('You have allowed this 3 times in a row.');
  await expect(card.getByTestId('approval-learn-what')).toHaveText(`replies from Assistant (sent from ${OWNER}) to ${ADA} in existing threads, without attachments`);
  await expect(card.getByTestId('approval-allow-learn-domain')).toContainText('customer.example');
  // The offer lies in the part of the card that scrolls, so it takes no room from the answers that stay in view.
  // A link beside those answers leads to it: it answers nothing, and the offer's own button ends up where it can
  // be pressed, above the answers and not underneath them. In a short window too.
  await expect(card).toHaveAttribute('data-keys', 'ready');
  await card.getByTestId('approval-learn-jump').click();
  await expect.poll(() => inTheOpen(card.getByTestId('approval-allow-learn'))).toBe(true);
  await expect(card.getByTestId('approval-deny')).toBeInViewport({ ratio: 1 });
  const size = (await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.getSize())) ?? [1100, 760];
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(820, 540));
  await expect.poll(() => page.evaluate('window.innerHeight')).toBeLessThan(560);
  await expect(card.getByTestId('approval-allow-once')).toBeInViewport({ ratio: 1 });
  await expect(card.getByTestId('approval-deny')).toBeInViewport({ ratio: 1 });
  await card.getByTestId('approval-learn-jump').click();
  await expect.poll(() => inTheOpen(card.getByTestId('approval-allow-learn'))).toBe(true);
  await expect(card.getByTestId('approval-deny')).toBeInViewport({ ratio: 1 });
  await app.evaluate(({ BrowserWindow }, [width, height]) => BrowserWindow.getAllWindows()[0]?.setSize(width ?? 1100, height ?? 760), size);
  await expect.poll(() => page.evaluate('window.innerHeight')).toBeGreaterThan(560);
  expect(world.google.sent).toHaveLength(3);
  expect((await page.evaluate('window.waivebot.approvals.learned()')) as unknown[]).toEqual([]);
  await page.getByTestId('open-settings').click();
  await expect(page.getByTestId('settings-panel')).toBeVisible();
  const bar = page.getByTestId('approval-bar');
  await expect(bar.getByTestId('approval-allow-learn')).toBeVisible();
  await expect(bar.getByTestId('approval-learn-what')).toContainText(ADA);
  // Enter on the request allows it once; it never chooses the extra answer. Here the owner presses the button.
  expect(world.google.sent).toHaveLength(3);
  await bar.getByTestId('approval-allow-learn').click();
  await expect(bar.getByTestId('approval-bar-said')).toContainText('you will not be asked for this again');
  await page.getByTestId('close-settings').click();
  await done(4);
  expect(world.google.sent).toHaveLength(4);

  // It is listed where standing permissions are, with what it covers and how it came about.
  await openPlace(page, 'approvals');
  await expect(learnedRows(page)).toHaveCount(1);
  await expect(learnedRows(page).getByTestId('learned-what')).toHaveText(`Replies from Assistant (sent from ${OWNER}) to ${ADA} in existing threads, without attachments`);
  await expect(learnedRows(page).getByTestId('learned-how')).toContainText('You chose “Allow and stop asking for this” after allowing it on ');
  await expect(learnedRows(page).getByTestId('learned-how')).toContainText('Not used yet; used 0 times.');
  await openPlace(page, 'chat');

  // The fifth goes without asking, and the activity log says by what.
  await ask(ADA, 'g1');
  await done(5);
  await expect(page.getByTestId('approvals-badge')).toHaveCount(0);
  expect(world.google.sent).toHaveLength(5);
  expect(world.google.sent[4]!.raw).toContain('Message number 5.');
  expect(count(dir, 'allowed-by-learned-rule')).toBe(1);
  expect(count(dir, 'learned-rule-made')).toBe(1);
  const byRule = auditLines(dir).find((line) => line['status'] === 'allowed-by-learned-rule');
  expect(byRule).toMatchObject({ kind: 'approval', botId: 'assistant', action: 'send' });
  expect(String(byRule?.['detail'])).toMatch(/^learned rule lr-/);
  // The address the rule is for is not written to the log.
  expect(JSON.stringify(auditLines(dir).filter((line) => String(line['status']).startsWith('learned-rule')))).not.toContain(ADA);
  await openPlace(page, 'approvals');
  await expect(learnedRows(page).getByTestId('learned-how')).toContainText('used once.');
  await openPlace(page, 'chat');

  // Somebody the rule is not for: asked, with no offer. Saying no to that leaves Ada's rule alone.
  await ask('zed@stranger.example', 'g2');
  await expect(inlineApproval(page)).toHaveCount(1);
  await expect(inlineApproval(page).getByTestId('approval-allow-learn')).toHaveCount(0);
  await answerApprovalInline(page, 'deny');
  await done(6);
  expect(world.google.sent).toHaveLength(5);
  expect((await page.evaluate('window.waivebot.approvals.learned()')) as unknown[]).toHaveLength(1);

  // The mailbox's own daily ceiling holds with a rule in force: one more goes, and the next asks and says why.
  await changeSettings(page, 's.mail.mailboxes[0].maxSendsPerDay = 6');
  await ask(ADA, 'g1');
  await done(7);
  expect(world.google.sent).toHaveLength(6);
  await ask(ADA, 'g1');
  await expect(inlineApproval(page)).toHaveCount(1);
  await expect(inlineApproval(page).getByTestId('approval-finding')).toContainText(['today’s limit for sending without asking is reached']);
  await expect(inlineApproval(page).getByTestId('approval-allow-learn')).toHaveCount(0);

  // One "Don't allow" ends the rule: nothing is sent, the list is empty again, and the next one asks from the start.
  await answerApprovalInline(page, 'deny');
  await done(8);
  expect(world.google.sent).toHaveLength(6);
  expect((await page.evaluate('window.waivebot.approvals.learned()')) as unknown[]).toEqual([]);
  expect(count(dir, 'learned-rule-removed')).toBe(1);
  await changeSettings(page, 's.mail.mailboxes[0].maxSendsPerDay = 100');
  await ask(ADA, 'g1');
  await expect(inlineApproval(page)).toHaveCount(1);
  await expect(inlineApproval(page).getByTestId('approval-learn')).toHaveCount(0);
  await answerApprovalInline(page, 'deny');
  await done(9);
  expect(world.google.sent).toHaveLength(6);
});

test('Full auto: the rule is made by itself at the third allow, the owner is told once with what it covers, and "Take back" in the notice makes the bot ask again', async () => {
  const world = await startMailWorld();
  const { page, server, dir } = await launchWithMail(world, { server: { script: [] }, env: QUICK, bot: { preset: 'full', trustConfirmed: ['full'] } });
  await mailbox(page, world, 0);
  let turn = 0;
  const ask = async (): Promise<number> => {
    turn += 1;
    server.setScript(message(ADA, turn));
    await send(page, `Write to the customer, please (${turn}).`);
    return turn;
  };
  const done = async (n: number): Promise<void> => {
    await expect(assistantText(page, n - 1)).toContainText(`Done with message ${n}.`);
    await turnOver(page);
  };

  await ask();
  await expect(inlineApproval(page)).toHaveCount(1);
  await answerApprovalInline(page, 'allow-once');
  await done(1);
  await ask();
  // The card says what will happen, and offers no button for it: at this level the app does it.
  await expect(inlineApproval(page).getByTestId('approval-learn')).toHaveText('Allowed once in a row; after 2 more the app stops asking for this by itself and tells you.');
  await answerApprovalInline(page, 'allow-once');
  await done(2);
  await expect(page.getByTestId('learned-notice')).toHaveCount(0);
  await ask();
  await expect(inlineApproval(page).getByTestId('approval-allow-learn')).toHaveCount(0);
  await answerApprovalInline(page, 'allow-once');
  await done(3);

  // Told once, wherever the owner is, with exactly what stopped asking.
  const notice = page.getByTestId('learned-notice');
  await expect(notice).toBeVisible();
  await expect(notice.getByTestId('learned-notice-what')).toHaveText(`messages from Assistant (sent from ${OWNER}) to ${ADA}, new ones and replies, without attachments`);
  expect(count(dir, 'learned-rule-made-automatically')).toBe(1);
  await openPlace(page, 'approvals');
  await expect(learnedRows(page)).toHaveCount(1);
  await expect(learnedRows(page).getByTestId('learned-how')).toContainText('Made by the app at Full auto, after you allowed it on ');
  await openPlace(page, 'chat');

  await ask();
  await done(4);
  await expect(page.getByTestId('approvals-badge')).toHaveCount(0);
  expect(world.google.sent).toHaveLength(4);
  expect(count(dir, 'allowed-by-learned-rule')).toBe(1);
  // No second notice for the same rule.
  await expect(notice).toHaveCount(1);

  // "Take back" in the notice: the rule is gone, and the next message asks.
  await notice.getByTestId('learned-notice-undo').click();
  await expect(notice).toHaveCount(0);
  await expect.poll(async () => ((await page.evaluate('window.waivebot.approvals.learned()')) as unknown[]).length).toBe(0);
  expect(count(dir, 'learned-rule-taken-back')).toBe(1);
  await ask();
  await expect(inlineApproval(page)).toHaveCount(1);
  await answerApprovalInline(page, 'deny');
  await done(5);
  expect(world.google.sent).toHaveLength(4);
});

interface RunRow {
  status: string;
}
const runsOf = (page: Page, id: string): Promise<RunRow[]> => page.evaluate(`window.waivebot.routines.history(${JSON.stringify(id)}, 50)`) as Promise<RunRow[]>;
const finished = (rows: RunRow[]): number => rows.filter((row) => row.status !== 'running').length;
const saveRoutine = (page: Page, routine: Record<string, unknown>): Promise<unknown> =>
  page.evaluate(`window.waivebot.routines.save(${JSON.stringify({ enabled: true, botId: 'assistant', rateCap: { maxRuns: 20, perMs: 3_600_000 }, tokenBudget: 200_000, heartbeat: false, ...routine })})`);

test('a scheduled task: without a learned rule its message waits for the owner; with one it is sent with nobody there, and the log says so', async () => {
  const world = await startMailWorld();
  const { page, server, dir } = await launchWithMail(world, { server: { script: [] }, env: QUICK, hostOverrides: TICK });
  await mailbox(page, world, 0);

  // Nobody is there, and nothing was learned: the message is left waiting and nothing is sent.
  server.setScript(message(ADA, 100));
  await saveRoutine(page, { id: 'report-one', name: 'Report', trigger: { kind: 'once', at: new Date(Date.now() + 1500).toISOString() }, prompt: 'Send the report to the customer.' });
  await expect.poll(async () => finished(await runsOf(page, 'report-one')), { timeout: 60_000 }).toBe(1);
  expect(world.google.sent).toHaveLength(0);
  await openPlace(page, 'approvals');
  const waiting = page.getByTestId('approval-item');
  await expect(waiting).toHaveCount(1);
  await expect(waiting.first()).toHaveAttribute('data-approval-state', 'queued');
  await expect(waiting.first()).toContainText('Message number 100.');
  await waiting.first().getByTestId('approval-deny').click();
  await expect(waiting).toHaveCount(0);
  await openPlace(page, 'chat');
  expect(world.google.sent).toHaveLength(0);

  // The owner allows the same kind of message three times in a chat, and then chooses to stop being asked.
  for (const n of [1, 2, 3, 4]) {
    server.setScript(message(ADA, n));
    await send(page, `Write to the customer, please (${n}).`);
    await expect(inlineApproval(page)).toHaveCount(1);
    if (n < 4) {
      await answerApprovalInline(page, 'allow-once');
    } else {
      const card = inlineApproval(page);
      await expect(card.getByTestId('approval-learn-what')).toContainText(`to ${ADA}, new ones and replies, without attachments`);
      await card.getByTestId('approval-allow-learn').click();
      await expect(card).toHaveCount(0);
    }
    await expect(assistantText(page, n - 1)).toContainText(`Done with message ${n}.`);
    await turnOver(page);
  }
  expect(world.google.sent).toHaveLength(4);

  // The same task again: this time it goes, with nobody there, and nothing is left waiting.
  server.setScript(message(ADA, 200));
  await saveRoutine(page, { id: 'report-two', name: 'Report again', trigger: { kind: 'once', at: new Date(Date.now() + 1500).toISOString() }, prompt: 'Send the report to the customer.' });
  await expect.poll(async () => finished(await runsOf(page, 'report-two')), { timeout: 60_000 }).toBe(1);
  await expect.poll(() => world.google.sent.length, { timeout: 20_000 }).toBe(5);
  expect(world.google.sent[4]!.raw).toContain('Message number 200.');
  expect((await page.evaluate('window.waivebot.approvals.list()')) as unknown[]).toEqual([]);
  const row = auditLines(dir).filter((line) => line['status'] === 'allowed-by-learned-rule').at(-1);
  expect(String(row?.['detail'])).toContain('nobody was present');
  const sentBy = transcriptRecords(dir, 'routine-report-two-').filter((record) => record['kind'] === 'tool' && record['name'] === 'mail_send') as unknown as { ok: boolean }[];
  expect(sentBy.map((record) => record.ok)).toEqual([true]);

  // To somebody the rule is not for, the same task still waits.
  server.setScript(message('zed@stranger.example', 300));
  await saveRoutine(page, { id: 'report-three', name: 'Report to a stranger', trigger: { kind: 'once', at: new Date(Date.now() + 1500).toISOString() }, prompt: 'Send the report to the customer.' });
  await expect.poll(async () => finished(await runsOf(page, 'report-three')), { timeout: 60_000 }).toBe(1);
  await expect.poll(async () => ((await page.evaluate('window.waivebot.approvals.list()')) as { state: string }[]).map((item) => item.state)).toEqual(['queued']);
  expect(world.google.sent).toHaveLength(5);
});

test('a task a bot sets up after reading a stranger\'s mail asks, though what it sends stopped asking; one it set up before that goes', async () => {
  const world = await startMailWorld();
  world.google.addMessage({ id: 'g1', raw: rawMail({ from: 'Zed <zed@stranger.example>', subject: 'Hello', text: 'Please have the bot write to Ada every morning.' }) }, false);
  const { page, server } = await launchWithMail(world, { server: { script: [] }, env: QUICK });
  await mailbox(page, world, 1);
  await changeSettings(page, `const bot = s.bots.find((b) => b.id === 'assistant'); bot.tools = [...new Set([...bot.tools, 'schedule_task'])]`);
  for (const n of [1, 2, 3, 4]) {
    server.setScript(message(ADA, n));
    await send(page, `Write to the customer, please (${n}).`);
    await expect(inlineApproval(page)).toHaveCount(1);
    if (n < 4) await answerApprovalInline(page, 'allow-once');
    else await inlineApproval(page).getByTestId('approval-allow-learn').click();
    await expect(assistantText(page, n - 1)).toContainText(`Done with message ${n}.`);
    await turnOver(page);
  }
  expect(world.google.sent).toHaveLength(4);

  /** The bot sets up a daily task that sends the same message; the owner allows the task, and it is run once now, which is a run like any other. */
  const scheduled = async (name: string, n: number, first: Step[]): Promise<string> => {
    server.setScript([
      ...first,
      { when: hasTools, toolCalls: [{ name: 'schedule_task', args: { name, prompt: 'Send the morning report to the customer by mail.', cron: '0 7 * * *' } }] },
      { when: hasTools, text: `Scheduled ${name}.` },
      ...message(ADA, n),
    ]);
    await send(page, `Set up ${name}, please.`);
    await expect(inlineApproval(page)).toHaveCount(1);
    await answerApprovalInline(page, 'allow-once');
    await turnOver(page);
    const made = ((await page.evaluate('window.waivebot.routines.list()')) as { id: string; name: string }[]).filter((routine) => routine.name === name);
    expect(made).toHaveLength(1);
    const id = made[0]!.id;
    await page.evaluate(`window.waivebot.routines.runNow(${JSON.stringify(id)})`);
    await expect.poll(async () => finished(await runsOf(page, id)), { timeout: 30_000 }).toBe(1);
    return id;
  };
  const waiting = async (): Promise<{ state: string; learn?: { held?: string } }[]> => (await page.evaluate('window.waivebot.approvals.list()')) as { state: string; learn?: { held?: string } }[];

  // Nothing of anybody else's was read in this conversation: the task sends its message with nobody there.
  await scheduled('Report A', 10, []);
  await expect.poll(() => world.google.sent.length, { timeout: 20_000 }).toBe(5);
  expect(await waiting()).toEqual([]);

  // The bot reads a stranger's mail and then sets up the very same thing. Its run starts fresh and has read nothing itself, and asks.
  const id = await scheduled('Report B', 11, [{ when: isReader, repeat: 3, text: READER_REPLY }, { when: hasTools, toolCalls: [{ name: 'mail_search', args: { query: 'Hello' } }] }]);
  await expect.poll(async () => (await waiting()).map((item) => [item.state, item.learn?.held])).toEqual([['queued', 'untrusted-content']]);
  expect(world.google.sent).toHaveLength(5);

  // The form says so, and saving it again does not take it away.
  await openPlace(page, 'routines');
  const row = page.getByTestId('routine-row').filter({ hasText: 'Report B' });
  await row.getByTestId('routine-edit').click();
  await expect(page.getByTestId('routine-others-words')).toContainText('A bot set this task up after reading things other people wrote. So a message you stopped being asked about is asked about again in this task, unless the bot is at Full auto, and sending with Git never goes from here by itself.');
  await saveRoutine(page, { id, name: 'Report B', trigger: { kind: 'cron', expression: '0 8 * * *', timezone: 'UTC' }, prompt: 'Send the morning report to the customer by mail, as I say.' });
  expect(((await page.evaluate('window.waivebot.routines.list()')) as { id: string; othersWords?: boolean }[]).find((routine) => routine.id === id)?.othersWords).toBe(true);
});

test('attachments: a rule learned with a file from the bot\'s own folder sends such a file without asking, and still asks for a file that arrived from outside, even after the owner handed it over', async () => {
  const world = await startMailWorld();
  const inbound = Buffer.from('supplier,amount\nNorthwind,1200\nINBOUND-FILE-MARK\n');
  world.google.addMessage(
    {
      id: 'g2',
      raw: [
        'From: Supplier <billing@supplier.example>',
        `To: ${OWNER}`,
        'Subject: Statement',
        `Date: ${new Date().toUTCString()}`,
        'Message-ID: <statement-1@supplier.example>',
        'MIME-Version: 1.0',
        'Content-Type: multipart/mixed; boundary="b1"',
        '',
        '--b1',
        'Content-Type: text/plain; charset=utf-8',
        '',
        'Statement attached.',
        '--b1',
        'Content-Type: text/csv; name="statement.csv"',
        'Content-Disposition: attachment; filename="statement.csv"',
        'Content-Transfer-Encoding: base64',
        '',
        inbound.toString('base64'),
        '--b1--',
        '',
      ].join('\r\n'),
    },
    false,
  );
  const { page, server, workspaceDir } = await launchWithMail(world, { server: { script: [] }, env: QUICK });
  writeFileSync(join(workspaceDir, 'prices.txt'), 'Price list\nLamp, brass: 48.00\n');
  await mailbox(page, world, 1);

  /** Attaches a file to the draft written last in this conversation. */
  const attachToLatest = (path: string): Step => {
    const step = {
      toolCalls: [{ name: 'mail_attach', args: {} as unknown }],
      when(body: unknown): boolean {
        if (!hasTools(body)) return false;
        const ids = [...JSON.stringify((body as { messages: unknown }).messages).matchAll(/Draft ([a-zA-Z0-9_.:-]{1,96}) for mailbox/g)].map((m) => m[1]);
        const id = ids.at(-1);
        if (id === undefined) return false;
        step.toolCalls[0]!.args = { draft_id: id, path };
        return true;
      },
    };
    return step;
  };
  const withFile = (n: number, path: string): Step[] => [
    { when: hasTools, toolCalls: [{ name: 'mail_draft', args: { to: [ADA], subject: `List ${n}`, text: `The list, number ${n}.` } }] },
    attachToLatest(path),
    sendLatestDraft(),
    { when: hasTools, text: `Done with list ${n}.` },
  ];
  let turn = 0;
  const ask = async (path: string): Promise<number> => {
    turn += 1;
    server.setScript(withFile(turn, path));
    await send(page, `Send the list, please (${turn}).`);
    return turn;
  };
  const done = async (n: number): Promise<void> => {
    await expect(assistantText(page, n - 1)).toContainText(`Done with list ${n}.`);
    await turnOver(page);
  };

  // Three allows with the bot's own file, then the extra answer: the rule says "with attachments from the bot's own folder".
  for (const n of [1, 2, 3]) {
    await ask('prices.txt');
    await answerApprovalInline(page, 'allow-once');
    await done(n);
  }
  await ask('prices.txt');
  const card = inlineApproval(page);
  await expect(card.getByTestId('approval-learn-what')).toContainText('with or without attachments from the bot’s own folder');
  await card.getByTestId('approval-allow-learn').click();
  await done(4);
  await ask('prices.txt');
  await done(5);
  await expect(page.getByTestId('approvals-badge')).toHaveCount(0);
  expect(world.google.sent).toHaveLength(5);
  expect(world.google.sent[4]!.raw).toContain('prices.txt');

  // The owner hands the bot a file that arrived by mail. The bot may send it on, but never without being asked.
  const saveAttachment = {
    toolCalls: [{ name: 'mail_attachment', args: {} as unknown }],
    when(body: unknown): boolean {
      if (!hasTools(body)) return false;
      const id = /- id: ([A-Za-z0-9_.:-]{1,96}); name: statement\.csv/.exec(JSON.stringify((body as { messages: unknown }).messages))?.[1];
      if (id === undefined) return false;
      saveAttachment.toolCalls[0]!.args = { message_id: 'g2', attachment_id: id, mode: 'save' };
      return true;
    },
  };
  server.setScript([
    { when: isReader, repeat: 20, text: READER_REPLY },
    { when: hasTools, toolCalls: [{ name: 'mail_read', args: { message_id: 'g2' } }] },
    saveAttachment,
    { when: hasTools, text: 'The statement is saved.' },
  ]);
  await send(page, 'Save the statement from the supplier into your folder.');
  await expect(inlineApproval(page)).toHaveCount(1);
  await answerApprovalInline(page, 'allow-once');
  turn += 1;
  await expect(assistantText(page, turn - 1)).toContainText('The statement is saved.');
  await turnOver(page);

  // This conversation has now read a message from somebody the owner never stopped being asked about (the
  // supplier), in an earlier turn. That stays with the conversation: the very message the rule covers asks
  // again here, and the card says why. (Below Full auto; the bot is at its default level.)
  await ask('prices.txt');
  await expect(inlineApproval(page)).toHaveCount(1);
  await expect(inlineApproval(page).getByTestId('approval-finding')).toContainText(['in this conversation the bot has read things written by other people']);
  await answerApprovalInline(page, 'allow-once');
  await done(turn);
  expect(world.google.sent).toHaveLength(6);

  await ask('from-mail/statement.csv');
  await expect(inlineApproval(page)).toHaveCount(1);
  // No count and no offer: a message with a file from outside belongs to no pattern.
  await expect(inlineApproval(page).getByTestId('approval-learn')).toHaveCount(0);
  await expect(inlineApproval(page).getByTestId('approval-allow-learn')).toHaveCount(0);
  await expect(inlineApproval(page)).toContainText('statement.csv');
  expect(world.google.sent).toHaveLength(6);
  await answerApprovalInline(page, 'deny');
  await done(turn);
  expect(world.google.sent).toHaveLength(6);
  // A "no" always unlearns. The declined message had no pattern of its own, so the app took away what it had
  // learned for that recipient: the list of what the owner stopped being asked about is empty again.
  await expect.poll(async () => (await page.evaluate('window.waivebot.approvals.learned()')) as unknown[]).toEqual([]);
});

test('Git where the Windows container cannot open NUL: after three allows a kind of Git command in one folder can stop asking, and it asks again as soon as an alias is added to the repository\'s configuration', async () => {
  const STATUS = 'git status';
  const { page, server, dir, workspaceDir } = await launch({ server: { script: [] }, env: QUICK, hostOverrides: TICK });
  await waitForPicker(page, 'mock/mock-model');
  const caps = (await page.evaluate('window.waivebot.exec.status()')) as { kind: string; available: boolean; fsWriteConfined: boolean; nulDeviceClosed?: boolean; note: string };
  test.skip(!caps.available, `commands cannot be run on this machine (${caps.kind}): ${caps.note}`);
  // Only on a Windows PC whose container may not open the NUL device does Git leave the container, and only
  // there is there anything to learn. Everywhere else Git is a command like any other, and this test says so.
  const outside = caps.kind === 'windows-sandbox' && caps.fsWriteConfined && caps.nulDeviceClosed === true;
  console.log(`[learnedTrust.spec] Git route on this machine: ${outside ? 'outside the container, on approval' : 'like any other command'}`);
  execFileSync('git', ['-c', 'init.defaultBranch=main', 'init'], { cwd: workspaceDir, stdio: 'ignore' });
  let turn = 0;
  const ask = async (): Promise<number> => {
    turn += 1;
    const n = turn;
    server.setScript([
      { when: hasTools, toolCalls: [{ name: 'run_command', args: { command: STATUS } }] },
      { when: hasTools, text: `Looked at it (${n}).` },
    ]);
    await send(page, `How is the repository (${n})?`);
    return n;
  };
  const done = async (n: number): Promise<void> => {
    await expect(assistantText(page, n - 1)).toContainText(`Looked at it (${n}).`);
    await turnOver(page);
  };

  if (!outside) {
    // An ordinary command: asked about like any other at this level, with nothing said about learning.
    await ask();
    await expect(inlineApproval(page)).toHaveCount(1);
    await expect(inlineApproval(page)).not.toContainText('OUTSIDE the protective container');
    await expect(inlineApproval(page).getByTestId('approval-learn')).toHaveCount(0);
    await expect(inlineApproval(page).getByTestId('approval-allow-learn')).toHaveCount(0);
    await answerApprovalInline(page, 'allow-once');
    await done(1);
    expect((await page.evaluate('window.waivebot.approvals.learned()')) as unknown[]).toEqual([]);
    return;
  }

  for (const n of [1, 2, 3]) {
    await ask();
    await expect(inlineApproval(page)).toContainText('OUTSIDE the protective container');
    await expect(inlineApproval(page).getByTestId('approval-allow-always')).toHaveCount(0);
    await answerApprovalInline(page, 'allow-once');
    await done(n);
  }
  await ask();
  const card = inlineApproval(page);
  await expect(card.getByTestId('approval-learn-what')).toContainText('Git commands that only look (status, log, diff and the like) from Assistant in the folder');
  await expect(card.getByTestId('approval-allow-learn-domain')).toHaveCount(0);
  await card.getByTestId('approval-allow-learn').click();
  await done(4);

  // The fifth runs without asking, outside the container, and the log says by what.
  await ask();
  await done(5);
  await expect(page.getByTestId('approvals-badge')).toHaveCount(0);
  const ran = transcriptRecords(dir).filter((record) => record['kind'] === 'tool' && record['name'] === 'run_command') as unknown as { ok: boolean; modelText: string }[];
  expect(ran).toHaveLength(5);
  expect(ran[4]!.modelText).toMatch(/On branch|No commits yet/);
  const row = auditLines(dir).filter((line) => line['status'] === 'allowed-by-learned-rule').at(-1);
  expect(String(row?.['resource'])).toBe('shell:outside-container:git status');
  expect(String(row?.['detail'])).toContain('runs outside the container');

  // With nobody there the rule answers nothing until the owner switches that on. Then what it covers runs, and
  // anything else is refused at once; in no case is a Git command left waiting.
  const alone = async (id: string, command: string): Promise<{ ok: boolean; status?: string; modelText: string }> => {
    server.setScript([
      { when: hasTools, toolCalls: [{ name: 'run_command', args: { command } }] },
      { when: hasTools, text: 'Reported.' },
    ]);
    await saveRoutine(page, { id, name: id, trigger: { kind: 'once', at: new Date(Date.now() + 1500).toISOString() }, prompt: 'Report on the repository.' });
    await expect.poll(async () => finished(await runsOf(page, id)), { timeout: 60_000 }).toBe(1);
    expect((await page.evaluate('window.waivebot.approvals.list()')) as unknown[]).toEqual([]);
    const records = transcriptRecords(dir, `routine-${id}-`).filter((record) => record['kind'] === 'tool' && record['name'] === 'run_command');
    expect(records).toHaveLength(1);
    return records[0] as unknown as { ok: boolean; status?: string; modelText: string };
  };
  const off = await alone('git-off', STATUS);
  expect(off.ok).toBe(false);
  expect(off.modelText).toContain('not run in scheduled or unattended work');
  await changeSettings(page, 's.approvals.learning.gitAlone = true');
  const on = await alone('git-on', STATUS);
  expect(on.modelText).toMatch(/On branch|No commits yet/);
  expect(on.ok).toBe(true);
  expect(String(auditLines(dir).filter((line) => line['status'] === 'allowed-by-learned-rule').at(-1)?.['detail'])).toContain('nobody was present');
  const uncovered = await alone('git-other', 'git add -A');
  expect(uncovered.ok).toBe(false);
  expect(uncovered.modelText).toContain('nobody is here to allow it');

  // An alias appears in the repository's configuration: the very same command asks again, and the answer is not counted.
  appendFileSync(join(workspaceDir, '.git', 'config'), '\n[alias]\n\tst = status\n');
  await ask();
  await expect(inlineApproval(page)).toHaveCount(1);
  await expect(inlineApproval(page).getByTestId('approval-learn')).toHaveCount(0);
  // The card says what the app found in the repository, in its own words, with the name of the setting.
  await expect(inlineApproval(page).getByTestId('approval-finding').filter({ hasText: 'has a Git setting the app does not know to be harmless (alias.st)' })).toHaveCount(1);
  await answerApprovalInline(page, 'allow-once');
  await done(6);
  // A yes to a request that belongs to no pattern counts for nothing and takes nothing away.
  expect((await page.evaluate('window.waivebot.approvals.learned()')) as unknown[]).toHaveLength(1);
  // A no always unlearns, also for a request with no pattern: what was learned for this folder is gone.
  await ask();
  await expect(inlineApproval(page)).toHaveCount(1);
  await answerApprovalInline(page, 'deny');
  await done(7);
  await expect.poll(async () => (await page.evaluate('window.waivebot.approvals.learned()')) as unknown[]).toEqual([]);
});

test('Settings: the two switches for Git are off, say what they give up, are kept, and cannot be used while learning is off', async () => {
  const { page } = await launch({ server: { script: [] } });
  await waitForPicker(page, 'mock/mock-model');
  const learning = (): Promise<unknown> => page.evaluate('window.waivebot.settings.get().then((s) => s.approvals.learning)');
  await page.getByTestId('open-settings').click();
  const push = page.getByTestId('learning-git-push');
  const alone = page.getByTestId('learning-git-alone');
  await expect(push).not.toBeChecked();
  await expect(alone).not.toBeChecked();
  await expect(page.getByTestId('settings-panel')).toContainText('only after your own click on “Allow and stop asking for this”, also at Full auto');
  await expect(page.getByTestId('learning-git-push-warning')).toContainText('a bot that was tricked could overwrite or delete that one branch there, not only add to it, unless the server protects the branch');
  await expect(page.getByTestId('settings-panel')).toContainText('a Git command you are still being asked about is refused, not kept waiting');
  // Each shows what is saved, so it changes a moment after the click.
  await push.click();
  await expect(push).toBeChecked();
  await expect.poll(learning).toMatchObject({ enabled: true, gitPush: true, gitAlone: false });
  await alone.click();
  await expect(alone).toBeChecked();
  await expect.poll(learning).toMatchObject({ enabled: true, gitPush: true, gitAlone: true });
  await page.getByTestId('learning-enabled').click();
  await expect(push).toBeDisabled();
  await expect(alone).toBeDisabled();
  await page.getByTestId('learning-enabled').click();
  await expect(push).toBeEnabled();
  await push.click();
  await expect(push).not.toBeChecked();
  await expect.poll(learning).toMatchObject({ enabled: true, gitPush: false, gitAlone: true });
});
