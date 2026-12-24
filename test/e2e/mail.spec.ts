import { expect, test } from '@playwright/test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { closeCurrent } from './harness';
import { assistantText, chatBodies, readSettings, send, turnOver, wireText } from './helpers';
import { launch, onClose } from './harness';
import { startMockMail } from '../fixtures/mockImapSmtp';
import { makeTestCertificate } from '../fixtures/mockWeb';
import { IMAP_PASSWORD, IMAP_USER, OWNER, connectImap as connectImapMailbox, filesContaining, grantMail, launchWithMail, mailStatus, openMailTab, rawMail, signIn, startImapWorld, startMailWorld, waitForMail } from './mailWorld';

test.afterEach(closeCurrent);

function vaultKeys(dir: string): string[] {
  const file = join(dir, 'vault.json');
  return existsSync(file) ? Object.keys(JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>) : [];
}

test('E1, X-33: Gmail sign-in uses PKCE, a state and a loopback redirect; mail syncs; no token reaches settings, the page or the logs', async () => {
  const world = await startMailWorld();
  world.google.addMessage({ id: 'g1', raw: rawMail({ from: 'Ada <ada@customer.example>', subject: 'Order 4411 arrived damaged', text: 'The lamp arrived with a cracked shade. Can you send a new one?' }) }, false);
  world.google.addMessage({ id: 'g2', raw: rawMail({ from: 'supplier@parts.example', subject: 'Price list for spring', text: 'Our new price list is attached to this note.' }) }, false);
  const { page, dir } = await launchWithMail(world);
  await expect(page.getByTestId('chat-input')).toBeVisible();

  // A denied consent, a state the app never issued and a cancelled sign-in each leave nothing behind.
  await openMailTab(page, 'mailboxes');
  await page.getByTestId('mailbox-add').click();
  await page.getByTestId('mailbox-provider-gmail').click();
  for (const [mode, code] of [['deny', 'denied'], ['wrong-state', 'state-mismatch']] as const) {
    world.oauth.mode = mode;
    await page.getByTestId('mailbox-oauth-start').click();
    await expect(page.getByTestId('mailbox-oauth-result')).toHaveAttribute('data-code', code);
    await expect(page.locator('[data-testid^="mailbox-row-"]')).toHaveCount(0);
    expect(vaultKeys(dir).filter((key) => key.startsWith('mailbox:'))).toEqual([]);
  }
  world.oauth.mode = 'never-answer';
  await page.getByTestId('mailbox-oauth-start').click();
  await page.getByTestId('mailbox-oauth-cancel').click();
  await expect(page.getByTestId('mailbox-oauth-result')).toHaveAttribute('data-code', 'cancelled');
  expect(vaultKeys(dir).filter((key) => key.startsWith('mailbox:'))).toEqual([]);
  expect((readSettings(dir).mail as { mailboxes: unknown[] } | undefined)?.mailboxes ?? []).toEqual([]);
  // No token was ever asked for in those three attempts.
  expect(world.oauth.requestsTo('/token')).toHaveLength(0);

  // Now the owner agrees.
  world.oauth.mode = 'approve';
  const before = world.oauth.requestsTo('/authorize').length;
  await page.getByTestId('mailbox-oauth-start').click();
  await expect.poll(() => page.evaluate('window.waivebot.settings.get().then((s) => s.mail.mailboxes.length)')).toBe(1);
  await openMailTab(page, 'mailboxes');
  const authorize = world.oauth.requestsTo('/authorize')[before]!;
  expect(authorize.query.code_challenge_method).toBe('S256');
  expect(authorize.query.code_challenge).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(authorize.query.state).toMatch(/^[A-Za-z0-9_-]{20,}$/);
  expect(authorize.query.redirect_uri).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/oauth\/callback$/);
  expect(authorize.query.response_type).toBe('code');
  // The verifier travels only to the token address, and matches nothing the browser saw.
  const exchange = world.oauth.requestsTo('/token').at(-1)!;
  expect(exchange.form.code_verifier).toBeTruthy();
  expect(JSON.stringify(authorize)).not.toContain(exchange.form.code_verifier!);

  // The mailbox is there under its address, and its messages arrive.
  const row = page.locator('[data-testid^="mailbox-row-"]');
  await expect(row).toHaveCount(1);
  await expect(row).toContainText(OWNER);
  const id = ((await row.getAttribute('data-testid')) ?? '').replace('mailbox-row-', '');
  await waitForMail(page, id, 2);
  await openMailTab(page, 'messages');
  await expect(page.getByTestId('mail-message-list')).toContainText('Order 4411 arrived damaged');
  await expect(page.getByTestId('mail-message-list')).toContainText('Price list for spring');

  // The tokens: in the vault file only (the test vault is not encrypted), never in settings, the page or any other file.
  const tokens = [...world.oauth.liveRefreshTokens(), ...world.oauth.requestsTo('/token').map((r) => r.form.code_verifier ?? '').filter((v) => v !== '')];
  const access = world.google.requests.map((r) => (r.headers.authorization ?? '').replace(/^Bearer /i, '')).filter((t) => t !== '');
  expect(access.length).toBeGreaterThan(0);
  expect(world.oauth.liveRefreshTokens().length).toBeGreaterThan(0);
  const html = await page.content();
  const bridge = JSON.stringify(await page.evaluate('(async () => [await window.waivebot.settings.get(), await window.waivebot.mail.status(), await window.waivebot.audit.list({})])()').catch(() => null));
  for (const token of new Set([...tokens, ...access])) {
    expect(readFileSync(join(dir, 'settings.json'), 'utf8')).not.toContain(token);
    expect(html).not.toContain(token);
    expect(bridge).not.toContain(token);
    expect(filesContaining(dir, token)).toEqual([]);
  }
  expect(vaultKeys(dir).filter((key) => key.startsWith('mailbox:'))).toEqual([`mailbox:${id}`]);
});

test('E2: Microsoft sign-in; an access token that expires mid-session is refreshed unnoticed; a revoked sign-in shows the mailbox as needing sign-in with a next step', async () => {
  const world = await startMailWorld();
  world.graph.addMessage({ id: 'm1', raw: rawMail({ from: 'ben@customer.example', subject: 'Invoice 220 question', text: 'Is invoice 220 still open?' }) });
  const { page } = await launchWithMail(world);
  await expect(page.getByTestId('chat-input')).toBeVisible();
  const id = await signIn(page, 'microsoft');
  await waitForMail(page, id, 1);
  await openMailTab(page, 'messages');
  await expect(page.getByTestId('mail-message-list')).toContainText('Invoice 220 question');

  // Every access token dies; a new message arrives. The next fetch refreshes and carries on.
  const refreshesBefore = world.oauth.requestsTo('/token').filter((r) => r.form.grant_type === 'refresh_token').length;
  world.oauth.expireAccessTokens();
  world.graph.addMessage({ id: 'm2', raw: rawMail({ from: 'ben@customer.example', subject: 'Second note after expiry', text: 'One more thing about invoice 220.' }) });
  await waitForMail(page, id, 2);
  expect(world.oauth.requestsTo('/token').filter((r) => r.form.grant_type === 'refresh_token').length).toBeGreaterThan(refreshesBefore);
  await expect(page.getByTestId('mail-message-list')).toContainText('Second note after expiry');
  expect((await mailStatus(page)).find((s) => s.mailboxId === id)?.state).toBe('ok');

  // The owner revokes the app at Microsoft: the mailbox says so, with what to do, and nothing is lost.
  world.oauth.revokeEverything();
  await expect.poll(async () => (await mailStatus(page)).find((s) => s.mailboxId === id)?.state, { timeout: 20_000 }).toBe('needs-sign-in');
  await openMailTab(page, 'mailboxes');
  await expect(page.getByTestId(`mailbox-status-${id}`)).toContainText(/sign in/i);
  await expect(page.getByTestId(`mailbox-signin-${id}`)).toBeVisible();
  await openMailTab(page, 'messages');
  await expect(page.getByTestId('mail-message-list')).toContainText('Invoice 220 question');
});

test('E4, E6, P-325: a bot without a grant has no mail tools and a forged call is unknown; a granted bot searches and reads; removing the grant takes effect at once', async () => {
  const world = await startMailWorld();
  world.google.addMessage({ id: 'g1', raw: rawMail({ from: 'Ada <ada@customer.example>', subject: 'Order 4411 arrived damaged', text: 'The lamp arrived with a cracked shade. Can you send a new one?' }) }, false);
  const reader = (body: unknown): boolean => !Array.isArray((body as { tools?: unknown[] }).tools);
  const tooled = (body: unknown): boolean => !reader(body);
  const { page, server } = await launchWithMail(world, {
    server: {
      script: [
        // Not granted yet: the model calls a mail tool anyway.
        { when: tooled, toolCalls: [{ name: 'mail_search', args: { text: 'order' } }] },
        { when: tooled, text: 'I cannot look at mail.' },
        // Granted: search, then read. The reader model answers the summary request in between.
        { when: tooled, toolCalls: [{ name: 'mail_search', args: { text: 'lamp' } }] },
        { when: tooled, toolCalls: [{ name: 'mail_read', args: { mailbox: 'MAILBOX', message: 'g1' } }] },
        { when: reader, text: JSON.stringify({ category: 'needs-reply', summary: 'A customer says a lamp arrived damaged and asks for a replacement.', keyPoints: ['Order 4411'], questions: ['Can a new one be sent?'], requestedActions: [], amounts: [], dates: [], needsReply: true, suspicious: false, suspicionReasons: [], language: 'en' }) },
        { when: tooled, text: 'A customer wants a new lamp.' },
        // Grant removed again.
        { when: tooled, toolCalls: [{ name: 'mail_search', args: { text: 'lamp' } }] },
        { when: tooled, text: 'Mail is closed to me again.' },
      ],
    },
  });
  await expect(page.getByTestId('chat-input')).toBeVisible();
  const id = await signIn(page, 'gmail');
  await waitForMail(page, id, 1);
  await page.getByTestId('nav-chat').click();

  await send(page, 'Any mail about the order?');
  await expect(assistantText(page, 0)).toContainText('I cannot look at mail.');
  await turnOver(page);
  const first = chatBodies(server).filter(tooled);
  expect(first[0]!.tools!.map((t) => t.function.name).filter((name) => name.startsWith('mail_') || name.startsWith('calendar_'))).toEqual([]);
  expect(wireText(first[1]!.messages.at(-1))).toMatch(/unknown|no tool|not available/i);

  // The owner ticks "read" for this bot in the table; no restart.
  await openMailTab(page, 'access');
  await page.getByTestId(`mail-grant-assistant-${id}-read`).click();
  await expect.poll(() => page.evaluate(`window.waivebot.settings.get().then((s) => s.bots[0].tools.includes('mail_search'))`)).toBe(true);
  // The scripted read names the mailbox by id.
  server.setScript([
    { when: tooled, toolCalls: [{ name: 'mail_search', args: { text: 'lamp' } }] },
    { when: tooled, toolCalls: [{ name: 'mail_read', args: { mailbox_id: id, message_id: 'g1', mailboxId: id, messageId: 'g1' } }] },
    { when: reader, text: JSON.stringify({ category: 'needs-reply', summary: 'A customer says a lamp arrived damaged and asks for a replacement.', keyPoints: ['Order 4411'], questions: ['Can a new one be sent?'], requestedActions: [], amounts: [], dates: [], needsReply: true, suspicious: false, suspicionReasons: [], language: 'en' }) },
    { when: tooled, text: 'A customer wants a new lamp.' },
    { when: tooled, toolCalls: [{ name: 'mail_search', args: { text: 'lamp' } }] },
    { when: tooled, text: 'Mail is closed to me again.' },
  ]);
  await page.getByTestId('nav-chat').click();
  await send(page, 'Look again please.');
  await expect(assistantText(page, 1)).toContainText('A customer wants a new lamp.');
  await turnOver(page);
  const granted = chatBodies(server).filter(tooled).slice(2);
  expect(granted[0]!.tools!.map((t) => t.function.name)).toEqual(expect.arrayContaining(['mail_search', 'mail_read']));
  expect(wireText(granted[1]!.messages.at(-1))).toContain('Order 4411 arrived damaged');
  expect(wireText(granted[2]!.messages.at(-1))).toContain('A customer says a lamp arrived damaged');

  // Unticked: the very next turn has no mail tools and the call is unknown again.
  await openMailTab(page, 'access');
  await page.getByTestId(`mail-grant-assistant-${id}-read`).click();
  await expect.poll(() => page.evaluate(`window.waivebot.settings.get().then((s) => s.mail.mailboxes[0].grants.some((g) => g.read))`)).toBe(false);
  await page.getByTestId('nav-chat').click();
  await send(page, 'And once more.');
  await expect(assistantText(page, 2)).toContainText('Mail is closed to me again.');
  await turnOver(page);
  const after = chatBodies(server).filter(tooled).slice(-2);
  expect(after[0]!.tools!.map((t) => t.function.name).filter((name) => name.startsWith('mail_'))).toEqual([]);
  expect(wireText(after[1]!.messages.at(-1))).toMatch(/unknown|no tool|not available/i);
});

test('E3: a mail server of your own over TLS shows its mail; plaintext and stripped STARTTLS are refused and no password crosses the wire; an unknown certificate is refused until that exact fingerprint is accepted', async () => {
  const world = await startImapWorld();
  world.mail.addMessage('INBOX', rawMail({ from: 'carol@customer.example', to: IMAP_USER, subject: 'Opening hours over the holidays', text: 'Are you open on the 27th?' }));
  // A server with no encryption at all, one whose STARTTLS offer was removed on the way, and one with a certificate from nobody we know.
  const plain = await startMockMail({ certificate: world.certificate, imapMode: 'plaintext', smtpMode: 'plaintext' });
  const stripped = await startMockMail({ certificate: world.certificate, imapMode: 'starttls-stripped', smtpMode: 'starttls-stripped' });
  const stranger = makeTestCertificate(['other.example.test']);
  if (stranger === null) throw new Error('openssl is needed');
  const foreign = await startMockMail({ certificate: stranger });
  foreign.addMessage('INBOX', rawMail({ from: 'dave@customer.example', to: IMAP_USER, subject: 'From the other server', text: 'Hello from the server with its own certificate.' }));
  onClose(async () => {
    await plain.close();
    await stripped.close();
    await foreign.close();
    stranger.remove();
  });
  const { page, dir } = await launch({
    hostOverrides: {
      ...world.overrides,
      mailTestHosts: {
        ...world.overrides.mailTestHosts,
        'plain.example.test:993': `127.0.0.1:${plain.imapPort}`,
        'plain.example.test:465': `127.0.0.1:${plain.smtpPort}`,
        'plain.example.test:143': `127.0.0.1:${plain.imapPort}`,
        'plain.example.test:587': `127.0.0.1:${plain.smtpPort}`,
        'strip.example.test:143': `127.0.0.1:${stripped.imapPort}`,
        'strip.example.test:587': `127.0.0.1:${stripped.smtpPort}`,
        'other.example.test:993': `127.0.0.1:${foreign.imapPort}`,
        'other.example.test:465': `127.0.0.1:${foreign.smtpPort}`,
      },
    },
  });
  await expect(page.getByTestId('chat-input')).toBeVisible();
  await openMailTab(page, 'mailboxes');
  await page.getByTestId('mailbox-add').click();
  await page.getByTestId('mailbox-provider-imap').click();

  const fill = async (host: string, ports: [string, string], security: 'tls' | 'starttls', address = IMAP_USER): Promise<void> => {
    await page.getByTestId('mailbox-imap-address').fill(address);
    await page.getByTestId('mailbox-imap-host').fill(host);
    await page.getByTestId('mailbox-imap-port').fill(ports[0]);
    await page.getByTestId('mailbox-imap-security').selectOption(security);
    await page.getByTestId('mailbox-imap-smtp-host').fill(host);
    await page.getByTestId('mailbox-imap-smtp-port').fill(ports[1]);
    await page.getByTestId('mailbox-imap-smtp-security').selectOption(security);
    await page.getByTestId('mailbox-imap-username').fill(IMAP_USER);
    await page.getByTestId('mailbox-imap-password').fill(IMAP_PASSWORD);
    await page.getByTestId('mailbox-imap-submit').click();
  };
  const mailboxes = (): Promise<{ id: string; imap: { host: string; pinnedCertSha256?: string; smtpPinnedCertSha256?: string } }[]> =>
    page.evaluate('window.waivebot.settings.get().then((s) => s.mail.mailboxes)') as Promise<{ id: string; imap: { host: string; pinnedCertSha256?: string; smtpPinnedCertSha256?: string } }[]>;
  const reopenForm = async (): Promise<void> => {
    await openMailTab(page, 'mailboxes');
    if (!(await page.getByTestId('mailbox-imap-form').isVisible().catch(() => false))) {
      await page.getByTestId('mailbox-add').click();
      await page.getByTestId('mailbox-provider-imap').click();
    }
  };

  // The ordinary case: a certificate that checks out. The mailbox appears and its mail arrives.
  await fill('mail.example.test', ['993', '465'], 'tls');
  await expect.poll(async () => (await mailboxes()).length, { timeout: 30_000 }).toBe(1);
  const first = (await mailboxes())[0]!;
  expect(first.imap.pinnedCertSha256).toBeUndefined();
  await waitForMail(page, first.id, 1);
  await openMailTab(page, 'messages');
  await expect(page.getByTestId('mail-message-list')).toContainText('Opening hours over the holidays');
  expect(world.mail.credentials.length).toBeGreaterThan(0);
  expect(world.mail.credentials.every((entry) => entry.secure)).toBe(true);
  // The password is in the vault only.
  expect(readFileSync(join(dir, 'settings.json'), 'utf8')).not.toContain(IMAP_PASSWORD);
  expect(filesContaining(dir, IMAP_PASSWORD)).toEqual([]);

  // No encryption on offer, asked for either way: refused in plain words, and the password never left.
  await reopenForm();
  for (const [ports, security] of [[['993', '465'], 'tls'], [['143', '587'], 'starttls']] as const) {
    await fill('plain.example.test', [...ports], security, 'plain@example.test');
    await expect(page.getByTestId('mailbox-imap-error')).toHaveAttribute('data-code', 'plaintext-refused', { timeout: 30_000 });
    await expect(page.getByTestId('mailbox-imap-error')).toContainText(/encrypt|secure|protect/i);
  }
  expect(plain.credentials).toEqual([]);
  expect(plain.plaintext.imap.toString('latin1')).not.toContain(IMAP_PASSWORD);
  expect(plain.plaintext.smtp.toString('latin1')).not.toContain(Buffer.from(IMAP_PASSWORD).toString('base64'));

  // STARTTLS taken out of the server's offer by someone in between: the same refusal.
  await fill('strip.example.test', ['143', '587'], 'starttls', 'strip@example.test');
  await expect(page.getByTestId('mailbox-imap-error')).toHaveAttribute('data-code', 'plaintext-refused', { timeout: 30_000 });
  expect(stripped.credentials).toEqual([]);
  expect((await mailboxes()).length).toBe(1);

  // A certificate nobody vouches for: refused, shown with its fingerprint, and accepted only after the owner says they compared it.
  await fill('other.example.test', ['993', '465'], 'tls', 'other@example.test');
  await expect(page.getByTestId('mailbox-imap-error')).toHaveAttribute('data-code', 'certificate', { timeout: 30_000 });
  await expect(page.getByTestId('mailbox-cert')).toBeVisible();
  const shown = ((await page.getByTestId('mailbox-cert-fingerprint').textContent()) ?? '').replace(/[^0-9a-f]/gi, '').toLowerCase();
  expect(shown).toMatch(/^[0-9a-f]{64}$/);
  expect(foreign.credentials).toEqual([]);
  expect((await mailboxes()).length).toBe(1);
  await expect(page.getByTestId('mailbox-cert-accept')).toBeDisabled();
  // Accepting is a step of its own, per server: incoming first, then outgoing (the same stranger's certificate here).
  for (let round = 0; round < 3 && (await mailboxes()).length === 1; round++) {
    await page.getByTestId('mailbox-cert-compared').check();
    await page.getByTestId('mailbox-cert-accept').click();
    await expect
      .poll(async () => (await mailboxes()).length === 2 || ((await page.getByTestId('mailbox-cert-accept').isVisible().catch(() => false)) && !(await page.getByTestId('mailbox-cert-compared').isChecked().catch(() => true))), { timeout: 30_000 })
      .toBe(true);
  }
  const second = (await mailboxes()).find((entry) => entry.imap.host === 'other.example.test');
  expect(second?.imap.pinnedCertSha256).toBe(shown);
  // Only now was the password used, and only inside TLS.
  expect(foreign.credentials.length).toBeGreaterThan(0);
  expect(foreign.credentials.every((entry) => entry.secure && entry.ok)).toBe(true);
  await waitForMail(page, second!.id, 1);
  // The accepted fingerprint is for that server only: the first mailbox still has none.
  expect((await mailboxes())[0]!.imap.pinnedCertSha256).toBeUndefined();
});

// ----- Carried forward in phase 3 (E3): folders beyond the inbox, and a server that announces new mail. Against the
// stand-in mail server only; no real mail provider was contacted.

test('E3: a second folder ticked on the mailbox card is fetched and can be searched by a bot that may read; mail announced by the server arrives without waiting for the next look; a one-time code in that folder is still kept back', async () => {
  const world = await startImapWorld();
  world.mail.addMessage('INBOX', rawMail({ from: 'carol@customer.example', to: IMAP_USER, subject: 'Opening hours over the holidays', text: 'Are you open on the 27th?' }));
  world.mail.addMessage('Archive', rawMail({ from: 'dave@customer.example', to: IMAP_USER, subject: 'Old order 2201', text: 'The brass lamp from last spring.' }));
  world.mail.addMessage('Archive', readFileSync(join(__dirname, '..', 'fixtures', 'mail', 'security', '01-en-verification-code.eml'), 'utf8').replace(/\r?\n/g, '\r\n'));
  const reader = (body: unknown): boolean => !Array.isArray((body as { tools?: unknown[] }).tools);
  const { page, server } = await launch({
    // Mail is otherwise looked at every ten minutes here: what arrives sooner was announced by the server.
    hostOverrides: { ...world.overrides, mailPollMs: 600_000 },
    server: {
      script: [
        { when: (body) => !reader(body), toolCalls: [{ name: 'mail_search', args: { folder: 'Archive' } }] },
        { when: (body) => !reader(body), text: 'One old order in the archive.' },
        { when: reader, repeat: 20, text: JSON.stringify({ summary: 'A customer writes about an order.', suspicious: false, suspicionReasons: [], needsReply: false, category: 'other' }) },
      ],
    },
  });
  await expect(page.getByTestId('chat-input')).toBeVisible();
  const id = await connectImapMailbox(page);
  const status = async (): Promise<{ messages: number; withheld: number; push?: boolean } | undefined> => (await mailStatus(page)).find((entry) => entry.mailboxId === id) as { messages: number; withheld: number; push?: boolean } | undefined;
  await waitForMail(page, id, 1);
  expect((await status())?.messages).toBe(1);

  // The owner opens the folder list on the mailbox's card (the server is asked only now) and ticks one.
  await openMailTab(page, 'mailboxes');
  const row = page.locator(`[data-testid="mailbox-folders"][data-mailbox="${id}"]`);
  await row.locator('summary').click();
  const archive = row.locator('input[data-folder="Archive"]');
  await expect(archive).toBeVisible({ timeout: 15_000 });
  await expect(archive).not.toBeChecked();
  await archive.click();
  await expect(archive).toBeChecked();
  // Fetched at once, not at the next ten-minute look. The one-time code is counted as kept back, not as mail.
  await expect.poll(async () => (await status())?.messages ?? 0, { timeout: 20_000 }).toBeGreaterThanOrEqual(2);
  await expect.poll(async () => (await status())?.withheld ?? 0, { timeout: 20_000 }).toBe(1);

  // A bot that may read finds the archived message by its folder; the code reaches no model.
  await grantMail(page, id, 'assistant', { read: true }, ['mail_search', 'mail_read']);
  await page.getByTestId('nav-chat').click();
  await send(page, 'What is in my mail archive?');
  await expect(assistantText(page, 0)).toContainText('One old order in the archive.', { timeout: 30_000 });
  await turnOver(page);
  const found = wireText(chatBodies(server).filter((body) => !reader(body)).at(-1)?.messages.findLast((message) => message.role === 'tool'));
  expect(found).toContain('Old order 2201');
  expect(found).not.toContain('Opening hours over the holidays');
  expect(found).toMatch(/kept|withheld/i);
  for (const body of chatBodies(server)) expect(JSON.stringify(body)).not.toContain('Your verification code');

  // The server announces new mail: it is there within seconds, and the card says how mail arrives.
  await openMailTab(page, 'mailboxes');
  const push = page.locator(`[data-testid="mailbox-push-status"][data-mailbox="${id}"]`);
  await expect(push).toHaveAttribute('data-push', 'true', { timeout: 15_000 });
  await expect(push).toContainText('announces new mail');
  expect(world.mail.idling()).toBeGreaterThan(0);
  const before = (await status())?.messages ?? 0;
  world.mail.addMessage('INBOX', rawMail({ from: 'erin@customer.example', to: IMAP_USER, subject: 'Fresh this minute', text: 'Do you still have the green vase?' }));
  await expect.poll(async () => (await status())?.messages ?? 0, { timeout: 15_000 }).toBe(before + 1);

  // The same mailbox connected again (a new password, say): the folder stays ticked and what the bot may do stays.
  expect(await connectImapMailbox(page)).toBe(id);
  const saved = (await page.evaluate('window.waivebot.settings.get().then((s) => s.mail.mailboxes)')) as { id: string; folders: string[]; grants: { botId: string; read: boolean }[] }[];
  expect(saved.map((entry) => ({ id: entry.id, folders: entry.folders, bots: entry.grants.filter((grant) => grant.read).map((grant) => grant.botId) }))).toEqual([{ id, folders: ['Archive'], bots: ['assistant'] }]);
});

test('E3: against a mail server that cannot announce new mail the card says mail is checked every N minutes, and mail still arrives that way', async () => {
  const world = await startImapWorld({ imap: { idle: false } });
  world.mail.addMessage('INBOX', rawMail({ from: 'carol@customer.example', to: IMAP_USER, subject: 'Opening hours', text: 'Are you open on the 27th?' }));
  const { page } = await launch({ hostOverrides: world.overrides });
  await expect(page.getByTestId('chat-input')).toBeVisible();
  const id = await connectImapMailbox(page);
  await waitForMail(page, id, 1);
  await openMailTab(page, 'mailboxes');
  const push = page.locator(`[data-testid="mailbox-push-status"][data-mailbox="${id}"]`);
  await expect(push).toHaveAttribute('data-push', 'false', { timeout: 15_000 });
  await expect(push).toContainText(/cannot announce new mail by itself, so mail is checked every \d+ minutes/);
  expect(world.mail.idle.started).toBe(0);
  // The regular look still brings mail in.
  world.mail.addMessage('INBOX', rawMail({ from: 'erin@customer.example', to: IMAP_USER, subject: 'A second message', text: 'Hello.' }));
  await waitForMail(page, id, 2);
});
