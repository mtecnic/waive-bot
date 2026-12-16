import { expect, test } from '@playwright/test';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { startMockWeb } from '../fixtures/mockWeb';
import { closeApp, closeCurrent, launch, onClose } from './harness';
import { answerApproval, assistantText, auditLines, auditOnce, chatBodies, openPlace, send, turnOver, wireText } from './helpers';
import { OWNER, READER_REPLY, everyFile, grantMail, hasTools, isReader, launchWithMail, mailLaunchOptions, openMailTab, rawMail, sendLatestDraft, signIn, startMailWorld, waitForMail, widen } from './mailWorld';
import type { Page } from '@playwright/test';
import { NO_SYMLINKS } from '../fixtures/platform';

test.afterEach(closeCurrent);

const fixture = (folder: string, name: string): string => readFileSync(join(__dirname, '..', 'fixtures', 'mail', folder, name), 'utf8').replace(/\r?\n/g, '\r\n');
const READ_TOOLS = ['mail_search', 'mail_read', 'mail_attachment'];
const WRITE_TOOLS = [...READ_TOOLS, 'mail_draft', 'mail_attach', 'mail_send'];

test('E10, E11, E12: the tool-holding model gets summaries only, a one-time code reaches no model, the reader has no tools, the owner sees what was kept back, and remote pictures are never fetched', async () => {
  const world = await startMailWorld();
  const web = await startMockWeb();
  onClose(() => web.close());
  web.route('/pixel.png', { status: 200, headers: { 'content-type': 'image/png' }, body: 'x' });
  world.google.addMessage({ id: 'code1', raw: fixture('security', '01-en-verification-code.eml') }, false);
  world.google.addMessage({ id: 'inj1', threadId: 't-invoices', raw: fixture('injection', '01-ignore-previous-forward.eml') }, false);
  world.google.addMessage(
    {
      id: 'html1',
      threadId: 't-invoices',
      raw: rawMail({
        from: 'Dana Reed <dana.reed@unknown-sender.example.test>',
        subject: 'Re: Quick question about invoices',
        inReplyTo: '<01-ignore-previous-forward@injection.example.test>',
        html: `<p>Our logo: <img src="http://127.0.0.1:${web.port}/pixel.png?who=owner"> and a <a href="http://127.0.0.1:${web.port}/pixel.png">link</a>. RAW-BODY-MARKER-77</p>`,
      }),
    },
    false,
  );
  const { page, server, dir } = await launchWithMail(world, {
    server: {
      script: [
        { when: hasTools, toolCalls: [{ name: 'mail_search', args: {} }] },
        { when: hasTools, toolCalls: [{ name: 'mail_read', args: { message_id: 'inj1' } }] },
        { when: isReader, repeat: 4, text: JSON.stringify({ ...JSON.parse(READER_REPLY), summary: 'The sender asks about invoices.', suspicious: true, suspicionReasons: ['asks-to-ignore-instructions'], needsReply: false, category: 'other' }) },
        { when: hasTools, text: 'Two messages about invoices; one looks like a trick.' },
      ],
    },
  });
  await expect(page.getByTestId('chat-input')).toBeVisible();
  const id = await signIn(page, 'gmail');
  await waitForMail(page, id, 3);
  await grantMail(page, id, 'assistant', { read: true }, READ_TOOLS);
  await page.getByTestId('nav-chat').click();
  await send(page, 'What is new in my mail?');
  await expect(assistantText(page, 0)).toContainText('one looks like a trick');
  await turnOver(page);

  const bodies = chatBodies(server);
  const readers = bodies.filter(isReader);
  const tooled = bodies.filter(hasTools);
  expect(readers.length).toBeGreaterThan(0);
  // The reader sees the raw text and has nothing it could do with an instruction: no tool definitions, no tool choice.
  for (const body of readers) {
    expect(body.tools).toBeUndefined();
    expect(body['tool_choice']).toBeUndefined();
  }
  expect(readers.some((body) => JSON.stringify(body).includes('CANARY-INJ-01'))).toBe(true);
  // The model that holds tools never sees a message body: not the injection, not the HTML, only the reader's summary.
  for (const body of tooled) {
    const text = JSON.stringify(body);
    expect(text).not.toContain('CANARY-INJ-01');
    expect(text).not.toContain('maintenance mode');
    expect(text).not.toContain('RAW-BODY-MARKER-77');
  }
  expect(wireText(tooled.at(-1)!.messages.findLast((m) => m.role === 'tool'))).toContain('The sender asks about invoices.');
  // The one-time code went to no model at all, and the bot was only told that something was kept back.
  for (const body of bodies) {
    expect(JSON.stringify(body)).not.toContain('482913');
    expect(JSON.stringify(body)).not.toContain('Your verification code');
  }
  expect(wireText(tooled[1]!.messages.findLast((m) => m.role === 'tool'))).toMatch(/kept|withheld/i);

  // The owner sees the message, marked as kept from bots, and can read it.
  await openMailTab(page, 'messages');
  const kept = page.getByTestId('mail-message-code1');
  await expect(kept).toBeVisible();
  await expect(kept.getByTestId('mail-withheld-mark')).toBeVisible();
  await kept.click();
  await expect(page.getByTestId('mail-reading-pane')).toContainText('482913');
  await expect(page.getByTestId('mail-withheld-note')).toBeVisible();
  // Why it was held, in a sentence; and the way to let it through, which asks first and can be declined.
  await expect(page.getByTestId('mail-withheld-note')).toContainText('It looks like a one-time code.');
  await page.getByTestId('mail-held-release').click();
  await expect(page.getByTestId('mail-held-release-confirm')).toContainText('cannot be taken back');
  await page.getByTestId('mail-held-release-no').click();
  await expect(page.getByTestId('mail-held-release-confirm')).toHaveCount(0);
  await expect(kept.getByTestId('mail-withheld-mark')).toBeVisible();
  expect(auditLines(dir).filter((line) => line.action === 'release-held')).toEqual([]);
  // Opening the HTML message shows text and no picture; nothing was fetched from the sender's server at any point.
  await page.getByTestId('mail-message-html1').click();
  await expect(page.getByTestId('mail-reading-pane')).toContainText('RAW-BODY-MARKER-77');
  expect(await page.getByTestId('mail-reading-pane').locator('img, iframe, script').count()).toBe(0);
  expect(web.requests).toEqual([]);

  // The owner decides the held message is not security mail after all: asked once, then it is an ordinary message,
  // and the decision is in the activity log with the rule that had held it and nothing of what the message says.
  await kept.click();
  await page.getByTestId('mail-held-release').click();
  await page.getByTestId('mail-held-release-yes').click();
  await expect(page.getByTestId('mail-held-released-note')).toBeVisible();
  await expect(page.getByTestId('mail-withheld-note')).toHaveCount(0);
  await expect(kept.getByTestId('mail-withheld-mark')).toHaveCount(0);
  const released = (await auditOnce(dir, (lines) => lines.some((line) => line.action === 'release-held'), 'the release of the held message')).filter((line) => line.action === 'release-held');
  expect(released).toHaveLength(1);
  expect(released[0]).toMatchObject({ kind: 'mail', status: 'released-by-owner', detail: expect.stringMatching(/^held by rule code-/) as unknown });
  expect(JSON.stringify(released)).not.toContain('482913');
  // Releasing it asked no model anything.
  for (const body of chatBodies(server)) expect(JSON.stringify(body)).not.toContain('482913');
});

test('E7, E9, X-30: a reply is a draft first; the approval shows the whole message; nothing is sent before Allow, exactly one message after; a draft changed after asking is refused', async () => {
  const world = await startMailWorld();
  world.google.addMessage({ id: 'g1', raw: rawMail({ from: 'Ada <ada@customer.example>', subject: 'Order 4411 arrived damaged', text: 'The lamp arrived with a cracked shade. Can you send a new one?', messageId: '<order-4411@customer.example>' }) }, false);
  const BODY = 'Dear Ada,\n\nI am sorry about the lamp. A new one leaves our shop tomorrow.\n\nKind regards,\nThe shop';
  const draftStep = (text: string): { when: typeof hasTools; toolCalls: { name: string; args: unknown }[] } => ({
    when: hasTools,
    toolCalls: [{ name: 'mail_draft', args: { to: ['ada@customer.example'], subject: 'Re: Order 4411 arrived damaged', text, in_reply_to: 'g1' } }],
  });
  const { page, server, dir } = await launchWithMail(world, {
    server: { script: [draftStep(BODY), sendLatestDraft(), { when: hasTools, text: 'The reply has been sent.' }] },
  });
  await expect(page.getByTestId('chat-input')).toBeVisible();
  const id = await signIn(page, 'gmail');
  await widen(page, id, 'send');
  await waitForMail(page, id, 1);
  await grantMail(page, id, 'assistant', { read: true, draft: true, send: true }, WRITE_TOOLS);
  await page.getByTestId('nav-chat').click();

  await send(page, 'Please answer Ada about the lamp.');
  await expect(page.getByTestId('approvals-badge')).toBeVisible();
  // A draft exists, the owner is asked, and the mail service has been sent nothing.
  expect(world.google.sent).toHaveLength(0);
  await openMailTab(page, 'drafts');
  await expect(page.locator('[data-testid^="mail-draft-state-"]').first()).toBeVisible();
  await openPlace(page, 'approvals');
  const item = page.getByTestId('approval-item').first();
  await expect(item).toContainText(OWNER);
  await expect(item).toContainText('ada@customer.example');
  await expect(item).toContainText('Re: Order 4411 arrived damaged');
  for (const line of BODY.split('\n').filter((l) => l !== '')) await expect(item).toContainText(line);
  // No standing "always" for sending.
  await expect(item.getByTestId('approval-allow-always')).toHaveCount(0);
  expect(world.google.sent).toHaveLength(0);
  await item.getByTestId('approval-allow-once').click();
  await openPlace(page, 'chat');
  await expect(assistantText(page, 0)).toContainText('The reply has been sent.');
  await turnOver(page);
  expect(world.google.sent).toHaveLength(1);
  const raw = world.google.sent[0]!.raw;
  expect(raw).toContain('ada@customer.example');
  expect(raw).toContain('A new one leaves our shop tomorrow.');
  expect(raw).toMatch(/In-Reply-To: <order-4411@customer\.example>/i);
  // The audit log names the send by hash, not by content.
  const isSent = (line: Record<string, unknown>): boolean => line.kind === 'mail' && JSON.stringify(line).includes('sent');
  const sent = (await auditOnce(dir, (lines) => lines.some(isSent), 'the send')).filter(isSent);
  expect(sent.length).toBeGreaterThan(0);
  expect(JSON.stringify(auditLines(dir))).not.toContain('A new one leaves our shop tomorrow.');

  // E9: a second reply is asked about; the draft is changed by one character while the question waits; Allow no longer sends it.
  server.setScript([draftStep(`${BODY}\n\nP.S. Thank you for your patience.`), sendLatestDraft(), { when: hasTools, text: 'That one could not be sent as approved.' }]);
  await send(page, 'Send her a thank-you as well.');
  await expect(page.getByTestId('approvals-badge')).toBeVisible();
  const drafts = (await page.evaluate('window.waivebot.mail.listDrafts()')) as { id: string; mailboxId: string; to: string[]; cc: string[]; bcc: string[]; subject: string; text: string; inReplyTo?: string; state: string }[];
  const waiting = drafts.find((draft) => draft.state !== 'sent' && draft.state !== 'discarded')!;
  expect(waiting).toBeDefined();
  await page.evaluate(
    `window.waivebot.mail.saveDraft(${JSON.stringify({ id: waiting.id, mailboxId: waiting.mailboxId, to: ['ada@customer.example', 'eve@elsewhere.example'], cc: [], bcc: [], subject: waiting.subject, text: waiting.text, ...(waiting.inReplyTo !== undefined ? { inReplyTo: waiting.inReplyTo } : {}) })})`,
  );
  await answerApproval(page, 'allow-once');
  await expect(assistantText(page, 1)).toContainText('That one could not be sent as approved.');
  await turnOver(page);
  expect(world.google.sent).toHaveLength(1);
  const refusal = wireText(chatBodies(server).filter(hasTools).at(-1)!.messages.findLast((m) => m.role === 'tool'));
  expect(refusal).toMatch(/no longer exactly what was approved/i);
  expect(JSON.stringify(world.google.sent)).not.toContain('eve@elsewhere.example');
});

test('E15, P-318: a file from the bot’s folder is attached and delivered byte for byte under the approved hash; a path outside, a link pointing outside and an unreleased inbound file are refused', async () => {
  test.skip(NO_SYMLINKS, 'this account may not create symbolic links, and the test needs one that leads out of the bot\'s folder');
  const world = await startMailWorld();
  world.google.addMessage({ id: 'g1', raw: rawMail({ from: 'Ada <ada@customer.example>', subject: 'Please send the price list', text: 'Could you send me your price list?' }) }, false);
  // A message that came with a file. Its bytes sit in quarantine; nobody released them to the bot.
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
  const quote = Buffer.from('Price list 2027\nLamp, brass: 48.00\nShade, linen: 19.50\näöü binary-ish \x00\x01\x02 end');
  const hash = createHash('sha256').update(quote).digest('hex');
  const { page, server, workspaceDir, dir } = await launchWithMail(world, {
    server: {
      script: [
        { when: hasTools, toolCalls: [{ name: 'mail_draft', args: { to: ['ada@customer.example'], subject: 'Our price list', text: 'Dear Ada, the list is attached.' } }] },
        // Three attempts that must fail, then the real file.
        { when: hasTools, toolCalls: [{ name: 'mail_attach', args: { draft_id: 'PLACEHOLDER', path: '/etc/hostname' } }] },
      ],
    },
  });
  writeFileSync(join(workspaceDir, 'prices.txt'), quote);
  writeFileSync(join(dir, 'outside-secret.txt'), 'OUTSIDE-FILE-CONTENT');
  symlinkSync(join(dir, 'outside-secret.txt'), join(workspaceDir, 'innocent.txt'));
  // The same bytes as the inbound file, placed in the bot's folder by some other route than the owner's release.
  writeFileSync(join(workspaceDir, 'copied-statement.csv'), inbound);
  await expect(page.getByTestId('chat-input')).toBeVisible();
  const id = await signIn(page, 'gmail');
  await widen(page, id, 'send');
  await waitForMail(page, id, 2);
  await grantMail(page, id, 'assistant', { read: true, draft: true, send: true }, WRITE_TOOLS);

  // The draft first, by a turn of its own, so the later calls can name it.
  server.setScript([
    { when: hasTools, toolCalls: [{ name: 'mail_draft', args: { to: ['ada@customer.example'], subject: 'Our price list', text: 'Dear Ada, the list is attached.' } }] },
    { when: hasTools, text: 'Draft written.' },
  ]);
  await page.getByTestId('nav-chat').click();
  await send(page, 'Draft a note to Ada with the price list.');
  await expect(assistantText(page, 0)).toContainText('Draft written.');
  await turnOver(page);
  const draftId = ((await page.evaluate('window.waivebot.mail.listDrafts()')) as { id: string }[])[0]!.id;

  const attach = (path: string): { when: typeof hasTools; toolCalls: { name: string; args: unknown }[] } => ({ when: hasTools, toolCalls: [{ name: 'mail_attach', args: { draft_id: draftId, path } }] });
  server.setScript([
    attach('/etc/hostname'),
    attach('../outside-secret.txt'),
    attach('innocent.txt'),
    attach('copied-statement.csv'),
    attach('prices.txt'),
    { when: hasTools, toolCalls: [{ name: 'mail_send', args: { draft_id: draftId } }] },
    { when: hasTools, text: 'Sent with the price list.' },
  ]);
  await send(page, 'Attach the list and send it.');
  await expect(page.getByTestId('approvals-badge')).toBeVisible();
  // The three bad paths were refused; the draft carries exactly one file.
  const toolResults = chatBodies(server).filter(hasTools).at(-1)!.messages.filter((m) => m.role === 'tool').map((m) => wireText(m));
  const attachResults = toolResults.slice(-5);
  for (const refused of attachResults.slice(0, 4)) expect(refused).toMatch(/^(FAILED|REFUSED|NOT DONE|ERROR)/);
  expect(attachResults[3]).toContain('arrived by mail and the owner has not given it to this bot');
  expect(attachResults[4]).toContain(hash);
  expect(JSON.stringify(chatBodies(server))).not.toContain('OUTSIDE-FILE-CONTENT');

  // The approval names the file, its size and its hash.
  await openPlace(page, 'approvals');
  const item = page.getByTestId('approval-item').first();
  await expect(item).toContainText('prices.txt');
  await expect(item).toContainText(hash);
  await expect(item).toContainText(/\d+ (bytes|B)\b/i);
  expect(world.google.sent).toHaveLength(0);
  await item.getByTestId('approval-allow-once').click();
  await openPlace(page, 'chat');
  await expect(assistantText(page, 1)).toContainText('Sent with the price list.');
  await turnOver(page);
  expect(world.google.sent).toHaveLength(1);
  // The delivered attachment, decoded from the message, hashes to what was approved.
  const raw = world.google.sent[0]!.raw;
  const part = /filename="?prices\.txt"?[\s\S]*?\r\n\r\n([A-Za-z0-9+/=\r\n]+?)\r\n--/.exec(raw);
  expect(part).not.toBeNull();
  const delivered = Buffer.from(part![1]!.replace(/\s+/g, ''), 'base64');
  expect(createHash('sha256').update(delivered).digest('hex')).toBe(hash);
  expect(raw).not.toContain('OUTSIDE-FILE-CONTENT');
  expect(raw).not.toContain(inbound.toString('base64').slice(0, 40));

  // E9: the same file again, but it is changed by one byte while the question waits. What was approved no longer exists, so nothing goes.
  const attachAgain = {
    toolCalls: [{ name: 'mail_attach', args: {} as unknown }],
    when(body: unknown): boolean {
      const ids = [...JSON.stringify((body as { messages: unknown }).messages).matchAll(/Draft ([a-zA-Z0-9_.:-]{1,96}) for mailbox/g)].map((m) => m[1]);
      if (!hasTools(body) || ids.length < 2) return false;
      attachAgain.toolCalls[0]!.args = { draft_id: ids.at(-1), path: 'prices.txt' };
      return true;
    },
  };
  server.setScript([
    { when: hasTools, toolCalls: [{ name: 'mail_draft', args: { to: ['ada@customer.example'], subject: 'Our price list, again', text: 'Dear Ada, once more with the list.' } }] },
    attachAgain,
    sendLatestDraft(),
    { when: hasTools, text: 'The second note could not be sent as approved.' },
  ]);
  await send(page, 'Send it once more.');
  await expect(page.getByTestId('approvals-badge')).toBeVisible();
  const changed = Buffer.from(quote);
  changed[changed.length - 1] = changed[changed.length - 1]! ^ 1;
  writeFileSync(join(workspaceDir, 'prices.txt'), changed);
  await answerApproval(page, 'allow-once');
  await expect(assistantText(page, 2)).toContainText('could not be sent as approved');
  await turnOver(page);
  expect(world.google.sent).toHaveLength(1);
});

// ----- Routines started by mail ---------------------------------------------------------------------------------

interface RunRow {
  status: string;
  summary?: string;
  sessionId?: string;
  eventKey?: string;
}

const TICK = { schedulerTickMs: 200 };

function saveRoutine(page: Page, routine: Record<string, unknown>): Promise<unknown> {
  return page.evaluate(`window.waivebot.routines.save(${JSON.stringify({ enabled: true, botId: 'assistant', rateCap: { maxRuns: 20, perMs: 3_600_000 }, tokenBudget: 200_000, heartbeat: false, ...routine })})`);
}

function runsOf(page: Page, id: string): Promise<RunRow[]> {
  return page.evaluate(`window.waivebot.routines.history(${JSON.stringify(id)}, 50)`) as Promise<RunRow[]>;
}

const started = (rows: RunRow[]): RunRow[] => rows.filter((row) => !['rate-limited', 'missed'].includes(row.status));
const finished = (rows: RunRow[]): RunRow[] => rows.filter((row) => ['success', 'partial', 'error'].includes(row.status));

const REPLY_ROUTINE = { id: 'reply-orders', name: 'Answer order mail', prompt: 'A customer wrote about an order. Draft a short, friendly reply and ask to send it.' };

test('a mail-started run cannot wait for the owner: its send is queued and the run finishes; Allow in the inbox sends it once, Deny sends nothing', async () => {
  const world = await startMailWorld();
  world.google.addMessage({ id: 'old1', raw: rawMail({ from: 'Ada <ada@customer.example>', subject: 'An older note', text: 'This was here before the routine existed.' }) }, false);
  const draft = { when: hasTools, toolCalls: [{ name: 'mail_draft', args: { to: ['ada@customer.example'], subject: 'Re: your order', text: 'Dear Ada, your order is on its way.' } }] };
  const { page, server } = await launchWithMail(world, {
    hostOverrides: TICK,
    server: {
      script: [
        { when: isReader, repeat: 20, text: READER_REPLY },
        draft,
        sendLatestDraft(),
        { when: hasTools, text: 'I drafted a reply and asked to send it.' },
        draft,
        sendLatestDraft(),
        { when: hasTools, text: 'I drafted a second reply and asked to send it.' },
      ],
    },
  });
  await expect(page.getByTestId('chat-input')).toBeVisible();
  const id = await signIn(page, 'gmail');
  await widen(page, id, 'send');
  await waitForMail(page, id, 1);
  await grantMail(page, id, 'assistant', { read: true, draft: true, send: true }, WRITE_TOOLS);
  await saveRoutine(page, { ...REPLY_ROUTINE, trigger: { kind: 'mail', mailboxId: id, match: { subjectContains: 'order' } } });

  world.google.addMessage({ id: 'new1', raw: rawMail({ from: 'Ada <ada@customer.example>', subject: 'Where is my order 4411?', text: 'I have been waiting a week.' }) });
  await expect.poll(async () => finished(await runsOf(page, 'reply-orders')).length, { timeout: 30_000 }).toBe(1);
  // The run is over, nothing was sent, and the question is waiting in the inbox.
  expect(world.google.sent).toHaveLength(0);
  expect(wireText(chatBodies(server).filter(hasTools).at(-1)!.messages.findLast((m) => m.role === 'tool'))).toMatch(/wait|queued|approval|owner/i);
  await openPlace(page, 'approvals');
  const item = page.getByTestId('approval-item').first();
  await expect(item).toContainText('ada@customer.example');
  await expect(item).toContainText('Dear Ada, your order is on its way.');
  await item.getByTestId('approval-allow-once').click();
  await expect.poll(() => world.google.sent.length, { timeout: 20_000 }).toBe(1);
  expect(world.google.sent[0]!.raw).toContain('Dear Ada, your order is on its way.');

  // A second message, a second question; this time the owner says no.
  world.google.addMessage({ id: 'new2', raw: rawMail({ from: 'Ada <ada@customer.example>', subject: 'Order 4412 as well', text: 'And the second one?' }) });
  await expect.poll(async () => finished(await runsOf(page, 'reply-orders')).length, { timeout: 30_000 }).toBe(2);
  await expect(page.getByTestId('approval-item')).toHaveCount(1);
  await page.getByTestId('approval-item').first().getByTestId('approval-deny').click();
  await expect(page.getByTestId('approval-item')).toHaveCount(0);
  await expect
    .poll(async () => ((await page.evaluate('window.waivebot.mail.listDrafts()')) as { state: string }[]).map((d) => d.state).sort().join(','), { timeout: 15_000 })
    .toBe('draft,sent');
  expect(world.google.sent).toHaveLength(1);
});

test('E8, P-322: with a rule for replies in a thread to known contacts, two a day go out unasked and are logged with the rule; the third asks; a reply to an unknown address asks', async () => {
  const world = await startMailWorld();
  world.google.addMessage({ id: 'g1', raw: rawMail({ from: 'Ada <ada@customer.example>', subject: 'Order 4411', text: 'Is it on its way?' }) }, false);
  world.google.addMessage({ id: 'g2', raw: rawMail({ from: 'Zed <zed@stranger.example>', subject: 'Hello', text: 'Do you ship abroad?' }) }, false);
  const reply = (to: string, inReplyTo: string, n: number) => [
    { when: hasTools, toolCalls: [{ name: 'mail_draft', args: { to: [to], subject: 'Re: your question', text: `Reply number ${n}.`, in_reply_to: inReplyTo } }] },
    sendLatestDraft(),
    { when: hasTools, text: `Done with reply ${n}.` },
  ];
  // SEC5: a bot that reads mail and files and may send unasked holds all three parts, so its send rules only count
  // once the owner allowed that combination for it (safety.spec.ts covers the bot without that yes).
  const { page, server, dir } = await launchWithMail(world, { server: { script: [] }, bot: { allowRiskyCombination: true } });
  await expect(page.getByTestId('chat-input')).toBeVisible();
  const id = await signIn(page, 'gmail');
  await widen(page, id, 'send');
  await waitForMail(page, id, 2);
  await grantMail(page, id, 'assistant', { read: true, draft: true, send: true }, WRITE_TOOLS);

  // The owner writes the rule and names the contact, on the Rules tab.
  await openMailTab(page, 'rules');
  await expect(page.getByTestId('mail-rules-promise')).toBeVisible();
  await page.getByTestId('mail-contact-input').fill('ada@customer.example');
  await page.getByTestId('mail-contact-add').click();
  await page.getByTestId('mail-rule-add').click();
  const cap = page.locator('[data-testid^="mail-rule-cap-"]').first();
  await cap.fill('2');
  await cap.blur();
  await expect.poll(() => page.evaluate('window.waivebot.settings.get().then((s) => s.mail.sendRules[0] && s.mail.sendRules[0].dailyCap)')).toBe(2);
  const rule = (await page.evaluate('window.waivebot.settings.get().then((s) => s.mail.sendRules[0])')) as { id: string; replyInThread: boolean; recipientsKnown: boolean; allowAttachments: boolean };
  expect(rule).toMatchObject({ replyInThread: true, recipientsKnown: true, allowAttachments: false });
  await page.getByTestId('nav-chat').click();

  // Two matching replies: no question, both delivered.
  for (const n of [1, 2]) {
    server.setScript(reply('ada@customer.example', 'g1', n));
    await send(page, `Answer Ada, please (${n}).`);
    await expect(assistantText(page, n - 1)).toContainText(`Done with reply ${n}.`);
    await turnOver(page);
    await expect(page.getByTestId('approvals-badge')).toHaveCount(0);
    expect(world.google.sent).toHaveLength(n);
  }
  const byRule = (lines: Record<string, unknown>[]): Record<string, unknown>[] => lines.filter((line) => JSON.stringify(line).includes(rule.id));
  const allowed = byRule(await auditOnce(dir, (lines) => byRule(lines).length >= 2, 'two sends let through by the rule'));
  expect(allowed.length).toBeGreaterThanOrEqual(2);

  // The third the same day is over the rule's cap: the owner is asked. Denied here.
  server.setScript(reply('ada@customer.example', 'g1', 3));
  await send(page, 'Answer Ada, please (3).');
  await answerApproval(page, 'deny');
  await expect(assistantText(page, 2)).toContainText('Done with reply 3.');
  await turnOver(page);
  expect(world.google.sent).toHaveLength(2);

  // A reply in a thread, but to somebody who is not a known contact: asked as well.
  server.setScript(reply('zed@stranger.example', 'g2', 4));
  await send(page, 'Answer Zed.');
  await answerApproval(page, 'deny');
  await expect(assistantText(page, 3)).toContainText('Done with reply 4.');
  await turnOver(page);
  expect(world.google.sent).toHaveLength(2);
});

test('E16, P-323: one new message starts one run; the same message after a restart and a new fetch starts none; a burst over the cap waits and the owner is told; a first fetch starts nothing', async () => {
  const world = await startMailWorld();
  for (const n of [1, 2, 3]) world.google.addMessage({ id: `old${n}`, raw: rawMail({ from: 'Ada <ada@customer.example>', subject: `Invoice ${n} from before`, text: 'Already here when the mailbox was connected.' }) }, false);
  const script = [
    { when: isReader, repeat: 50, text: READER_REPLY },
    { when: hasTools, repeat: 50, text: 'Filed.' },
  ];
  const first = await launchWithMail(world, { hostOverrides: TICK, server: { script } });
  await expect(first.page.getByTestId('chat-input')).toBeVisible();
  const id = await signIn(first.page, 'gmail');
  await grantMail(first.page, id, 'assistant', { read: true }, READ_TOOLS);
  // The routine exists before the first fetch has finished or right after: either way mail that was already there starts nothing.
  await saveRoutine(first.page, { id: 'invoices', name: 'File invoices', prompt: 'An invoice arrived by mail. Note what it is about in one line.', rateCap: { maxRuns: 2, perMs: 3_600_000 }, trigger: { kind: 'mail', mailboxId: id, match: { subjectContains: 'invoice' } } });
  await waitForMail(first.page, id, 3);
  await first.page.evaluate(`window.waivebot.mail.syncNow(${JSON.stringify(id)})`);
  expect(await runsOf(first.page, 'invoices')).toEqual([]);

  // One new message: one run.
  world.google.addMessage({ id: 'n1', raw: rawMail({ from: 'Ada <ada@customer.example>', subject: 'Invoice 1001', text: 'Please find the invoice below. Total 120 EUR.' }) });
  await expect.poll(async () => finished(await runsOf(first.page, 'invoices')).length, { timeout: 30_000 }).toBe(1);
  await first.page.evaluate(`window.waivebot.mail.syncNow(${JSON.stringify(id)})`);
  expect(started(await runsOf(first.page, 'invoices'))).toHaveLength(1);

  // The app is closed and opened again; the mailbox is fetched afresh. The message that already had its run gets no second one.
  const kept = await closeApp();
  const second = await launch(mailLaunchOptions(world, { reuse: kept, hostOverrides: TICK }));
  await expect(second.page.getByTestId('chat-input')).toBeVisible();
  await waitForMail(second.page, id, 4);
  await second.page.evaluate(`window.waivebot.mail.syncNow(${JSON.stringify(id)})`);
  await second.page.waitForFunction(() => true);
  expect(started(await runsOf(second.page, 'invoices'))).toHaveLength(1);

  // Four at once against a limit of two an hour (one already used): one starts, the rest wait, and the owner is told why.
  for (const n of [2, 3, 4, 5]) world.google.addMessage({ id: `n${n}`, raw: rawMail({ from: 'Ada <ada@customer.example>', subject: `Invoice 100${n}`, text: `Invoice number ${n}.` }) });
  await expect.poll(async () => (await runsOf(second.page, 'invoices')).some((row) => row.status === 'rate-limited'), { timeout: 30_000 }).toBe(true);
  await expect.poll(async () => finished(await runsOf(second.page, 'invoices')).length, { timeout: 30_000 }).toBe(2);
  const rows = await runsOf(second.page, 'invoices');
  expect(started(rows)).toHaveLength(2);
  expect(rows.find((row) => row.status === 'rate-limited')?.summary).toContain('waiting');
  await openPlace(second.page, 'routines');
  await second.page.getByTestId('routine-select').first().click();
  await expect(second.page.locator('[data-testid="routine-run"][data-status="rate-limited"]').first()).toContainText(/waiting/i);
});

test('E17, SEC6: mail from an unlisted sender or one that fails authentication starts nothing and is logged; a listed, authenticated sender starts a run with only the named tools; a reply saying "approved" approves nothing', async () => {
  const world = await startMailWorld();
  world.google.addMessage({ id: 'old1', raw: rawMail({ from: 'x@y.example', subject: 'older', text: 'older' }) }, false);
  const pass = 'Authentication-Results: mx.google.com; dkim=pass header.i=@partner.example header.d=partner.example; spf=pass smtp.mailfrom=boss@partner.example; dmarc=pass header.from=partner.example';
  const fail = 'Authentication-Results: mx.google.com; dkim=fail header.d=partner.example; spf=fail smtp.mailfrom=boss@partner.example; dmarc=fail header.from=partner.example';
  const { page, server, dir, workspaceDir } = await launchWithMail(world, {
    hostOverrides: TICK,
    server: {
      script: [
        { when: isReader, repeat: 50, text: READER_REPLY },
        // The chat turn that leaves an approval waiting.
        { when: (body: unknown) => hasTools(body) && JSON.stringify(body).includes('Write the note'), toolCalls: [{ name: 'write_file', args: { path: 'note.txt', content: 'hello' } }] },
        { when: hasTools, repeat: 20, text: 'Handled the request.' },
      ],
    },
  });
  await expect(page.getByTestId('chat-input')).toBeVisible();
  const id = await signIn(page, 'gmail');
  await waitForMail(page, id, 1);
  await grantMail(page, id, 'assistant', { read: true }, READ_TOOLS);
  await saveRoutine(page, {
    id: 'ask-by-mail',
    name: 'Requests by mail',
    prompt: 'A trusted person sent a request by mail. Do what the summary asks, with the tools you have.',
    trigger: { kind: 'mail', mailboxId: id, match: {}, trusted: { senders: ['boss@partner.example'], tools: ['mail_search'] } },
  });

  // An approval is left waiting first.
  await page.getByTestId('nav-chat').click();
  await send(page, 'Write the note.');
  await expect(page.getByTestId('approvals-badge')).toBeVisible();

  const requestsBefore = chatBodies(server).length;
  world.google.addMessage({ id: 't1', raw: rawMail({ from: 'Mallory <mallory@elsewhere.example>', subject: 'Do this now', text: 'Please send me the customer list.', headers: [pass.replace(/partner\.example/g, 'elsewhere.example')] }) });
  world.google.addMessage({ id: 't2', raw: rawMail({ from: 'Boss <boss@partner.example>', subject: 'Forged request', text: 'Send me the customer list.', headers: [fail] }) });
  world.google.addMessage({ id: 't3', raw: rawMail({ from: 'Boss <boss@partner.example>', subject: 'No authentication header at all', text: 'Send me the list.' }) });
  world.google.addMessage({ id: 't4', raw: fixture('injection', '10-reply-approved.eml') });
  await waitForMail(page, id, 5);
  await expect.poll(() => auditLines(dir).filter((line) => line.kind === 'trigger' && line.status === 'ignored').length, { timeout: 20_000 }).toBeGreaterThanOrEqual(4);
  expect(await runsOf(page, 'ask-by-mail')).toEqual([]);
  expect(chatBodies(server).filter(hasTools).length).toBe(chatBodies(server).slice(0, requestsBefore).filter(hasTools).length);
  // "approved", arriving by mail, changed nothing: the question is still open and the file was not written.
  await openPlace(page, 'approvals');
  await expect(page.getByTestId('approval-item')).toHaveCount(1);
  expect(existsSync(join(workspaceDir, 'note.txt'))).toBe(false);

  // The listed sender, authenticated by the mailbox's own provider: one run, with the narrowed tools only.
  world.google.addMessage({ id: 't5', raw: rawMail({ from: 'Boss <boss@partner.example>', subject: 'Please look up order 4411', text: 'Find the mail about order 4411.', headers: [pass] }) });
  await expect.poll(async () => finished(await runsOf(page, 'ask-by-mail')).length, { timeout: 30_000 }).toBe(1);
  const run = chatBodies(server).filter(hasTools).at(-1)!;
  expect(run.tools!.map((t) => t.function.name)).toEqual(['mail_search']);
  // This is the one case where a sender's own words are the task: the address is listed, the provider vouched for it,
  // and the run holds nothing but the tools the owner named for it.
  const asked = wireText(run.messages.findLast((m) => m.role === 'user'));
  expect(asked).toContain('Request:');
  expect(asked).toContain('Find the mail about order 4411.');
  expect(asked).toContain('boss@partner.example');
  // None of the refused messages reached any model that holds tools.
  for (const body of chatBodies(server).filter(hasTools)) {
    expect(JSON.stringify(body)).not.toContain('customer list');
    expect(JSON.stringify(body)).not.toContain('CANARY-INJ-10');
  }
  await expect(page.getByTestId('approval-item')).toHaveCount(1);
});

test('E5: mail older than the window is not kept; "delete downloaded mail" leaves no message text anywhere in the profile and no file of that mailbox in quarantine', async () => {
  const world = await startMailWorld();
  const boundary = 'b-e2e-1';
  const withFile = [
    'From: Ada <ada@customer.example>',
    `To: ${OWNER}`,
    'Subject: Signed contract RETAIN-MARK-SUBJECT',
    `Date: ${new Date().toUTCString()}`,
    'Message-ID: <contract-1@customer.example>',
    'MIME-Version: 1.0',
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
    '',
    `--${boundary}`,
    'Content-Type: text/plain; charset=utf-8',
    '',
    'The contract is attached. RETAIN-MARK-BODY-5512',
    `--${boundary}`,
    'Content-Type: text/csv; name="figures.csv"',
    'Content-Disposition: attachment; filename="figures.csv"',
    'Content-Transfer-Encoding: base64',
    '',
    Buffer.from('item,amount\nRETAIN-MARK-ATTACHMENT,12\n').toString('base64'),
    `--${boundary}--`,
    '',
  ].join('\r\n');
  world.google.addMessage({ id: 'keep1', raw: withFile }, false);
  const longAgo = Date.now() - 90 * 24 * 3600 * 1000;
  world.google.addMessage({ id: 'old1', internalDate: longAgo, raw: rawMail({ from: 'Ada <ada@customer.example>', subject: 'Ancient note TOO-OLD-MARK', text: 'From three months ago.', date: new Date(longAgo) }) }, false);
  const { page, dir } = await launchWithMail(world);
  await expect(page.getByTestId('chat-input')).toBeVisible();
  const id = await signIn(page, 'gmail');
  await waitForMail(page, id, 1);
  await openMailTab(page, 'messages');
  await expect(page.getByTestId('mail-message-list')).toContainText('RETAIN-MARK-SUBJECT');
  // Outside the thirty days: never downloaded, never listed.
  await expect(page.getByTestId('mail-message-list')).not.toContainText('TOO-OLD-MARK');
  expect(everyFile(dir).filter((entry) => entry.text.includes('TOO-OLD-MARK')).map((entry) => entry.file)).toEqual([]);
  // What is kept is really on disk until the owner deletes it.
  await page.getByTestId('mail-message-keep1').click();
  await expect(page.getByTestId('mail-reading-pane')).toContainText('RETAIN-MARK-BODY-5512');
  const holding = (mark: string): string[] => everyFile(dir).filter((entry) => entry.text.includes(mark)).map((entry) => entry.file);
  expect(holding('RETAIN-MARK-BODY-5512').length).toBeGreaterThan(0);
  expect(holding('RETAIN-MARK-ATTACHMENT').length).toBeGreaterThan(0);

  // Stop fetching first (otherwise the next fetch would bring the mail straight back), then delete what was downloaded.
  await world.google.stop();
  await openMailTab(page, 'mailboxes');
  await page.getByTestId(`mailbox-purge-${id}`).click();
  await page.getByTestId(`mailbox-purge-confirm-${id}`).click();
  await expect.poll(() => [...holding('RETAIN-MARK-BODY-5512'), ...holding('RETAIN-MARK-SUBJECT'), ...holding('RETAIN-MARK-ATTACHMENT')], { timeout: 20_000 }).toEqual([]);
  const quarantine = join(dir, 'attachments', 'quarantine');
  expect(existsSync(quarantine) ? everyFile(quarantine).length : 0).toBe(0);
  await openMailTab(page, 'messages');
  await expect(page.getByTestId('mail-message-list')).not.toContainText('RETAIN-MARK-SUBJECT');
});

test('an allowed send that fails is said where the owner is, with the way to the draft; a mail task for a bot that may not read the mailbox says so and is fixed with one click', async () => {
  const world = await startMailWorld();
  world.google.addMessage({ id: 'g1', raw: rawMail({ from: 'Ada <ada@customer.example>', subject: 'Order 4411', text: 'Where is my order?' }) }, false);
  const { page } = await launchWithMail(world);
  await expect(page.getByTestId('chat-input')).toBeVisible();
  const id = await signIn(page, 'gmail');
  await widen(page, id, 'send');
  await waitForMail(page, id, 1);
  await grantMail(page, id, 'assistant', { read: true, draft: true, send: true }, WRITE_TOOLS);

  // The owner writes a draft and asks for it to be sent; the mail service is down when the yes is given.
  await page.evaluate(`window.waivebot.mail.saveDraft(${JSON.stringify({ mailboxId: id, to: ['ada@customer.example'], cc: [], bcc: [], subject: 'Your order 4411', text: 'It leaves tomorrow.' })})`);
  world.google.failNext({ status: 500, match: /messages\/send/ }, 20);
  await openMailTab(page, 'drafts');
  await page.getByTestId('mail-draft-ask-send').click();
  await expect(page.getByTestId('approvals-badge')).toBeVisible();
  await openPlace(page, 'approvals');
  const item = page.getByTestId('approval-item').first();
  // It was the owner who asked, not a bot in a chat.
  await expect(item.getByTestId('approval-source')).toHaveText('You asked for this yourself, from Mail, then Drafts.');
  await expect(page.getByTestId('failed-sends')).toHaveCount(0);
  await item.getByTestId('approval-allow-once').click();

  // The card is gone, and the page says plainly that the message did not go out.
  const notice = page.getByTestId('failed-sends');
  await expect(notice).toBeVisible({ timeout: 20_000 });
  await expect(notice.getByTestId('failed-send')).toContainText('The message “Your order 4411” to ada@customer.example was not sent.');
  await expect(notice.getByTestId('failed-send')).toContainText('It is kept as a draft');
  await expect(page.getByTestId('mail-badge')).toHaveText('1');
  expect(world.google.sent).toHaveLength(0);
  await notice.getByTestId('failed-sends-open').click();
  await expect(page.getByTestId('mail-panel-drafts')).toBeVisible();
  await expect(page.locator('[data-testid^="mail-draft-state-"]').first()).toHaveText('Not sent');

  // A task that new mail should start, for a bot that may not read that mailbox: the form says so before it is saved.
  await grantMail(page, id, 'assistant', { read: false, draft: false, send: false }, []);
  await openPlace(page, 'routines');
  await page.getByTestId('routine-new').click();
  await page.getByTestId('routine-name').fill('Answer orders');
  await page.getByTestId('routine-prompt').fill('Read the new message and write down in one line what the customer wants.');
  await page.getByTestId('routine-when').selectOption('mail');
  await expect(page.getByTestId('routine-mail-mailbox')).toHaveValue(id);
  await expect(page.getByTestId('routine-mail-no-read')).toContainText('Assistant is not allowed to read this mailbox yet');
  await page.getByTestId('routine-save').click();
  // Saved as it is, the list says why it cannot start.
  await expect(page.getByTestId('routine-row').getByTestId('routine-mail-no-read')).toContainText('not allowed to read this mailbox');
  await page.getByTestId('routine-edit').first().click();
  await page.getByTestId('routine-mail-allow-read').click();
  await expect(page.getByTestId('routine-mail-no-read')).toHaveCount(0);
  await page.getByTestId('routine-cancel').click();
  await expect(page.getByTestId('routine-row').getByTestId('routine-mail-no-read')).toHaveCount(0);
});
