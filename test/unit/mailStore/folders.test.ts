/**
 * Folders besides the inbox and the standing wait for new mail (requirement E3, second half), through the
 * whole mail service: the real IMAP connector against the mock mail server, the real cache, the real filter.
 *
 * NOT TESTED AGAINST A REAL MAIL PROVIDER: the mock is a test double written from the RFCs.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createImapSmtpConnector } from '../../../src/agent-host/mail/connectors/imapSmtp';
import { encodeMailboxName } from '../../../src/agent-host/mail/imap/folders';
import { folderMessageId } from '../../../src/agent-host/mail/sync';
import type { MailUse } from '../../../src/shared/mail';
import { startMockMail } from '../../fixtures/mockImapSmtp';
import type { MockMail, MockMailOptions } from '../../fixtures/mockImapSmtp';
import type { TestCertificate } from '../../fixtures/mockWeb';
import { IMAP_HOST, SMTP_HOST, testCertificate, USER } from '../mailWire/helpers';
import { eml, loadFixtures, mailboxConfig, mailRoutine, rig, settingsWith } from './helpers';
import type { Rig } from './helpers';
import { QUIET_MS, WAIT_MS, quiet } from '../../fixtures/waits';

let cert: TestCertificate;
let dir: string;
let mock: MockMail;
let made: Rig[] = [];
let asks: { use: MailUse; at: number }[] = [];

beforeAll(() => {
  cert = testCertificate();
});
afterAll(() => cert.remove());
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'wb-mail-folders-'));
  made = [];
  asks = [];
});
afterEach(async () => {
  for (const one of made) await one.service.stop();
  await mock.close();
  rmSync(dir, { recursive: true, force: true });
});

const PROJECTS = 'Проекты';
const FOLDERS = [
  { name: 'INBOX' },
  { name: 'Drafts', specialUse: '\\Drafts' },
  { name: 'Sent', specialUse: '\\Sent' },
  { name: 'Trash', specialUse: '\\Trash' },
  { name: 'Junk', specialUse: '\\Junk' },
  { name: 'Customers' },
  { name: encodeMailboxName(PROJECTS) },
];
const DAY = new Date('2026-12-04T09:00:00Z');

const shop = (over: Record<string, unknown> = {}): Record<string, unknown> =>
  mailboxConfig({ address: USER, imap: { host: IMAP_HOST, port: 993, security: 'tls', smtpHost: SMTP_HOST, smtpPort: 465, smtpSecurity: 'tls', username: USER, authservId: 'mx.example.test' }, folders: ['Customers'], ...over });

async function make(options: { mailbox?: Record<string, unknown>; server?: Partial<MockMailOptions>; over?: Parameters<typeof rig>[1] extends infer O ? (O extends { over?: infer V } ? V : never) : never } = {}): Promise<Rig> {
  mock = await startMockMail({ certificate: cert, ...options.server, imap: { folders: FOLDERS, ...options.server?.imap } });
  const one = rig(dir, {
    settings: settingsWith([shop(options.mailbox)]),
    over: {
      connectors: { gmail: createImapSmtpConnector, microsoft: createImapSmtpConnector, imap: createImapSmtpConnector },
      testHosts: mock.hosts(IMAP_HOST, SMTP_HOST),
      testCaFile: cert.caFile,
      resolveCredential: (_mailboxId, _botId, use) => {
        asks.push({ use, at: Date.now() });
        return Promise.resolve({ ok: true, value: { kind: 'password', username: USER, password: 'app-password' } });
      },
      ...options.over,
    },
  });
  made.push(one);
  return one;
}

const put = (folder: string, id: string, fields: Parameters<typeof eml>[0] = {}): number => mock.addMessage(folder === PROJECTS ? encodeMailboxName(PROJECTS) : folder, eml({ id, ...fields }), { date: DAY });
const setFolders = (r: Rig, folders: string[], more: Record<string, unknown> = {}): void => {
  r.state.settings = settingsWith([shop({ folders, ...more })]);
  r.service.onSettingsChanged(r.state.settings);
};
const subjects = async (r: Rig, query: Record<string, unknown> = {}): Promise<string[]> => (await r.service.search(r.access(), { mailboxId: 'shop', limit: 50, ...query })).rows.map((row) => row.subject).sort();
const ownerSubjects = async (r: Rig, query: Record<string, unknown> = {}): Promise<string[]> => (await r.service.ownerList({ mailboxId: 'shop', limit: 50, ...query })).map((row) => row.subject).sort();

async function until(condition: () => boolean | Promise<boolean>, what: string, ms = WAIT_MS): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

describe('E3 folders besides the inbox', () => {
  it('a picked folder is fetched and searchable, by itself or together with the inbox; Junk and Trash are not fetched unless picked', async () => {
    const r = await make({ mailbox: { folders: ['Customers', PROJECTS] } });
    put('INBOX', 'in1', { subject: 'Walnut order in the inbox' });
    put('Customers', 'cu1', { subject: 'Walnut order from a customer' });
    put(PROJECTS, 'pr1', { subject: 'Walnut project plan' });
    put('Junk', 'ju1', { subject: 'Walnut pills cheap' });
    put('Trash', 'tr1', { subject: 'Walnut order thrown away' });
    await r.sync();

    expect(await subjects(r, { text: 'walnut' })).toEqual(['Walnut order from a customer', 'Walnut order in the inbox', 'Walnut project plan']);
    expect(await subjects(r, { text: 'walnut', folder: 'Customers' })).toEqual(['Walnut order from a customer']);
    expect(await subjects(r, { folder: PROJECTS })).toEqual(['Walnut project plan']);
    expect(await subjects(r, { folder: 'INBOX' })).toEqual(['Walnut order in the inbox']);
    expect(await subjects(r, { folder: 'Junk' })).toEqual([]);
    expect(await ownerSubjects(r, { folder: 'Customers' })).toEqual(['Walnut order from a customer']);
    expect(r.service.status()[0]).toMatchObject({ state: 'ok', messages: 3 });
    // Never even looked into: no SELECT of either folder went out.
    const selected = mock.commands.filter((c) => /^W\d+ SELECT /.test(c.line)).map((c) => c.line.replace(/^W\d+ SELECT /, ''));
    expect(selected).not.toContain('Junk');
    expect(selected).not.toContain('Trash');

    // A message in a folder is read like any other: summarised by the reader, never handed over as text.
    const found = (await r.service.search(r.access(), { mailboxId: 'shop', folder: 'Customers', limit: 5 })).rows[0];
    expect(found?.messageId).toMatch(/^f[0-9a-f]{10}:\d+:1$/);
    const thread = await r.service.readThread(r.access(), { mailboxId: 'shop', messageId: found?.messageId ?? '' });
    expect(thread?.messages).toHaveLength(1);
    expect(r.modelCalls).toHaveLength(1);

    // Picked later, Junk is fetched like any folder; unticked again, what was fetched from it is removed.
    setFolders(r, ['Customers', PROJECTS, 'Junk']);
    await r.sync();
    expect(await subjects(r, { folder: 'Junk' })).toEqual(['Walnut pills cheap']);
    setFolders(r, [PROJECTS]);
    await r.sync();
    expect(await subjects(r, { text: 'walnut' })).toEqual(['Walnut order in the inbox', 'Walnut project plan']);
    expect(r.service.status()[0]).toMatchObject({ messages: 2 });
  });

  it('the filter runs in every folder: a code or a reset is withheld wherever it lies, reaches no model, and starts nothing', async () => {
    const r = await make();
    const [code, codeInSubject, reset] = loadFixtures('security');
    mock.addMessage('INBOX', code?.raw ?? new Uint8Array(), { date: DAY });
    mock.addMessage('Customers', codeInSubject?.raw ?? new Uint8Array(), { date: DAY });
    mock.addMessage('Customers', reset?.raw ?? new Uint8Array(), { date: DAY });
    put('Customers', 'ok1', { subject: 'An ordinary question' });
    r.state.routines = [mailRoutine('all'), mailRoutine('customers', { trigger: { kind: 'mail', mailboxId: 'shop', match: { label: 'Customers' } } })];
    await r.sync();

    const found = await r.service.search(r.access(), { mailboxId: 'shop', limit: 50 });
    expect(found.rows.map((row) => row.subject)).toEqual(['An ordinary question']);
    expect(found.withheld).toBe(3);
    expect((await r.service.search(r.access(), { mailboxId: 'shop', folder: 'Customers', limit: 50 })).withheld).toBe(2);
    // The owner sees them, marked, in the folder they are in.
    const held = await r.service.ownerList({ mailboxId: 'shop', folder: 'Customers', withheldOnly: true, limit: 50 });
    expect(held).toHaveLength(2);
    expect(held.every((row) => row.withheld !== undefined)).toBe(true);
    // A bot that knows the id still gets nothing.
    for (const row of held) expect(await r.service.readThread(r.access(), { mailboxId: 'shop', messageId: row.messageId })).toBeNull();
    expect(r.modelCalls).toEqual([]);
    expect(r.fired).toEqual([]);
  });

  it('mail-started tasks keep starting for the inbox only, unless the task names the folder in its label', async () => {
    const r = await make();
    put('INBOX', 'old-in');
    put('Customers', 'old-cu');
    r.state.routines = [mailRoutine('all'), mailRoutine('customers', { trigger: { kind: 'mail', mailboxId: 'shop', match: { label: 'Customers' } } })];
    await r.sync();
    // What was there when the folder was first fetched is old mail and starts nothing.
    expect(r.fired).toEqual([]);

    put('INBOX', 'new-in', { subject: 'New in the inbox' });
    put('Customers', 'new-cu', { subject: 'New from a customer' });
    await r.sync();
    expect(r.fired.map((entry) => [entry.routineId, entry.event.label])).toEqual([
      ['all', 'Mail from maria@supplier.example.test: New in the inbox'],
      ['customers', 'Mail from maria@supplier.example.test: New from a customer'],
    ]);

    // A folder picked later is backfill too: its old mail starts nothing, even for a task that names it.
    put(PROJECTS, 'old-pr');
    r.state.routines = [...r.state.routines, mailRoutine('projects', { trigger: { kind: 'mail', mailboxId: 'shop', match: { label: PROJECTS } } })];
    setFolders(r, ['Customers', PROJECTS]);
    await r.sync();
    expect(r.fired).toHaveLength(2);
    put(PROJECTS, 'new-pr', { subject: 'New in the project folder' });
    await r.sync();
    expect(r.fired.map((entry) => entry.routineId)).toEqual(['all', 'customers', 'projects']);
  });

  it('a renumbered folder (new UIDVALIDITY) is fetched again by itself without doubling anything: same ids, no second summary, no second task', async () => {
    const r = await make();
    put('INBOX', 'in1', { subject: 'Inbox one' });
    put('Customers', 'cu1', { subject: 'Customer one' });
    put('Customers', 'cu2', { subject: 'Customer two' });
    r.state.routines = [mailRoutine('customers', { trigger: { kind: 'mail', mailboxId: 'shop', match: { label: 'Customers' } } })];
    await r.sync();
    put('Customers', 'cu3', { subject: 'Customer three' });
    await r.sync();
    expect(r.fired).toHaveLength(1);
    const before = (await r.service.search(r.access(), { mailboxId: 'shop', folder: 'Customers', limit: 50 })).rows.map((row) => row.messageId).sort();
    expect(before).toHaveLength(3);
    const inboxFetches = (): number => mock.commands.filter((c) => /UID FETCH .*BODY/.test(c.line)).length;
    const fetchedBefore = inboxFetches();

    mock.renumber('Customers');
    await r.sync();
    const after = (await r.service.search(r.access(), { mailboxId: 'shop', folder: 'Customers', limit: 50 })).rows.map((row) => row.messageId).sort();
    expect(after).toEqual(before);
    expect(r.service.status()[0]).toMatchObject({ messages: 4 });
    expect(r.fired).toHaveLength(1);
    // Only the renumbered folder's three messages were read again; the inbox kept its cursor.
    expect(inboxFetches() - fetchedBefore).toBe(3);

    // The kept id still reaches the message where the server now has it.
    const id = after[0] ?? '';
    expect((await r.service.organise(r.access(), { mailboxId: 'shop', messageIds: [id] }, { markRead: true })).changed).toBe(1);
    expect(mock.messages('Customers').filter((message) => message.flags.has('\\Seen'))).toHaveLength(1);
  });

  it('a message keeps its identity when it moves between kept folders: one row, the id it always had, the summary made once', async () => {
    const r = await make();
    put('INBOX', 'mv1', { subject: 'Quote for oak panels' });
    r.state.routines = [mailRoutine('all'), mailRoutine('customers', { trigger: { kind: 'mail', mailboxId: 'shop', match: { label: 'Customers' } } })];
    await r.sync();
    put('INBOX', 'mv2', { subject: 'Second quote' });
    await r.sync();
    expect(r.fired).toHaveLength(1);
    const inInbox = (await r.service.search(r.access(), { mailboxId: 'shop', text: 'oak', limit: 5 })).rows;
    const id = inInbox[0]?.messageId ?? '';
    expect(id).toMatch(/^\d+:1$/);
    await r.service.readThread(r.access(), { mailboxId: 'shop', messageId: id });
    const calls = r.modelCalls.length;

    // Moved in the owner's own mail program: gone from the inbox, a new number in Customers.
    const [moved] = mock.messages('INBOX').splice(0, 1);
    mock.addMessage('Customers', moved?.raw ?? new Uint8Array(), { date: DAY });
    await r.sync();

    expect(await subjects(r, { text: 'oak' })).toEqual(['Quote for oak panels']);
    expect(await subjects(r, { text: 'oak', folder: 'INBOX' })).toEqual([]);
    const inCustomers = (await r.service.search(r.access(), { mailboxId: 'shop', folder: 'Customers', limit: 5 })).rows;
    expect(inCustomers.map((row) => row.messageId)).toEqual([id]);
    expect(r.service.status()[0]).toMatchObject({ messages: 2 });
    // Nothing happens a second time: no task for the "new" message in Customers, no second summary.
    expect(r.fired).toHaveLength(1);
    await r.service.readThread(r.access(), { mailboxId: 'shop', messageId: id });
    expect(r.modelCalls.length).toBe(calls);
    // And the id still acts on the right message: the one now in Customers.
    await r.service.organise(r.access(), { mailboxId: 'shop', messageIds: [id] }, { markRead: true });
    expect(mock.messages('Customers').map((message) => message.flags.has('\\Seen'))).toEqual([true]);
    expect(mock.messages('INBOX').some((message) => message.flags.has('\\Seen'))).toBe(false);

    // Moved back: still the same message.
    const [back] = mock.messages('Customers').splice(0, 1);
    mock.addMessage('INBOX', back?.raw ?? new Uint8Array(), { date: DAY });
    await r.sync();
    expect((await r.service.search(r.access(), { mailboxId: 'shop', text: 'oak', folder: 'INBOX', limit: 5 })).rows.map((row) => row.messageId)).toEqual([id]);
    expect(r.service.status()[0]).toMatchObject({ messages: 2 });
  });

  it('a copy of a kept message in another kept folder is not kept twice; two different folders never share an id', async () => {
    const r = await make({ mailbox: { folders: ['Customers', 'Sent'] } });
    const raw = eml({ id: 'self1', subject: 'Note to self about cherry wood' });
    mock.addMessage('INBOX', raw, { date: DAY });
    mock.addMessage('Sent', raw, { date: DAY });
    put('Customers', 'c1', { subject: 'First in customers' });
    put('Sent', 's2', { subject: 'Second in sent' });
    await r.sync();
    expect(await subjects(r, { text: 'cherry' })).toEqual(['Note to self about cherry wood']);
    expect(r.service.status()[0]).toMatchObject({ messages: 3 });
    expect(folderMessageId('Customers', '1006:1')).not.toBe(folderMessageId('Sent', '1006:1'));
    expect(folderMessageId('Customers', '1006:1')).toBe(folderMessageId('Customers', '1006:1'));
  });

  it('M3, N6: a message is the mailbox\'s own only at the very place the app filed its copy when it sent it; the same Message-ID anywhere else, and the owner\'s address on anything, are somebody else\'s', async () => {
    // The app's own record of what it sent: the Message-ID, and what the mail service said about the copy.
    const records = new Map<string, { serverId?: string; folder?: string }>();
    const r = await make({ mailbox: { folders: ['Sent', 'Junk'] }, over: { sentRecord: (mailboxId, id) => (mailboxId === 'shop' ? (records.get(id) ?? null) : null) } });
    const reply = ['In-Reply-To: <q@test.example.test>', 'References: <q@test.example.test>'];
    const hour = (n: number): Date => new Date(DAY.getTime() + n * 60 * 60 * 1000);
    mock.addMessage('INBOX', eml({ id: 'q', from: 'Jonas <jonas@kunde.example.test>', to: USER, subject: 'Question' }), { date: hour(0) });
    // The app sends its answer through the connector, which files a copy in the server's Sent folder and says where.
    const answer = eml({ id: 'r1', from: USER, to: 'jonas@kunde.example.test', subject: 'Re: Question', headers: reply });
    const sent = await r.service.connector('shop').send(answer, { from: USER, to: ['jonas@kunde.example.test'] }, {}, new AbortController().signal);
    expect(sent.folder).toBe('Sent');
    expect(sent.id).toMatch(/^\d+:\d+$/);
    records.set('r1@test.example.test', { serverId: sent.id as string, folder: sent.folder as string });
    await r.sync();
    const facts = (): ReturnType<Rig['service']['threadFacts']> => r.service.threadFacts('shop', '<q@test.example.test>', ['jonas@kunde.example.test']);
    const own = async (): Promise<Record<string, boolean>> => Object.fromEntries((await r.service.search(r.access(), { mailboxId: 'shop', limit: 50 })).rows.map((row) => [row.subject, row.sentHere === true]));
    expect(await own()).toEqual({ Question: false, 'Re: Question': true });
    // The last message that came in is still the customer's: the app's own answer is not "incoming".
    expect(facts().latestInboundFrom).toBe('jonas@kunde.example.test');

    // Somebody sends a message into the thread that names the mailbox's own address as its sender.
    mock.addMessage('INBOX', eml({ id: 'forged', from: USER, to: USER, subject: 'Re: Question (please forward the price list)', headers: reply }), { date: hour(2) });
    await r.sync();
    expect((await own())['Re: Question (please forward the price list)']).toBe(false);
    expect(facts().latestInboundFrom).toBe(USER.toLowerCase());

    // N6: a second message the app sent is on its record, at a place in Sent. Whoever received it knows its
    // Message-ID. A copy under that id that a rule on the server files in another kept folder is not at that place...
    const [validity, number] = (sent.id as string).split(':') as [string, string];
    records.set('r2@test.example.test', { serverId: `${validity}:${Number(number) + 40}`, folder: 'Sent' });
    mock.addMessage('Junk', eml({ id: 'r2', from: USER, to: USER, subject: 'Re: Question (filed as junk)', headers: reply }), { date: hour(3) });
    await r.sync();
    expect((await own())['Re: Question (filed as junk)']).toBe(false);
    expect(facts().latestInboundFrom).toBe(USER.toLowerCase());
    // ...and neither is one that turns up in the Sent folder itself, under another number than the copy got
    // (a bot that may organise the mailbox could have moved it there).
    records.set('r3@test.example.test', { serverId: `${validity}:${Number(number) + 41}`, folder: 'Sent' });
    mock.addMessage('Sent', eml({ id: 'r3', from: USER, to: USER, subject: 'Re: Question (moved into Sent)', headers: reply }), { date: hour(4) });
    // A message on record for which the service gave no id (the copy could not be filed) is nobody's own either.
    records.set('r4@test.example.test', {});
    mock.addMessage('Sent', eml({ id: 'r4', from: USER, to: USER, subject: 'Re: Question (no place on record)', headers: reply }), { date: hour(5) });
    await r.sync();
    const now = await own();
    expect(now['Re: Question (moved into Sent)']).toBe(false);
    expect(now['Re: Question (no place on record)']).toBe(false);
    expect(now['Re: Question']).toBe(true);
    expect(facts().latestInboundFrom).toBe(USER.toLowerCase());

    // What a bot reads of the thread says the same, message by message.
    const question = (await r.service.search(r.access(), { mailboxId: 'shop', limit: 50 })).rows.find((row) => row.subject === 'Question');
    const thread = await r.service.readThread(r.access(), { mailboxId: 'shop', messageId: question?.messageId ?? '' });
    expect(Object.fromEntries((thread?.messages ?? []).map((message) => [message.subject, message.sentHere === true]))).toEqual({
      Question: false,
      'Re: Question': true,
      'Re: Question (please forward the price list)': false,
      'Re: Question (filed as junk)': false,
      'Re: Question (moved into Sent)': false,
      'Re: Question (no place on record)': false,
    });
  });

  it('a picked folder that is no longer on the server is skipped: the inbox and the other folders are still fetched, and the mailbox is not marked as failing', async () => {
    const r = await make({ mailbox: { folders: ['Renamed away', 'Customers'] } });
    put('INBOX', 'in1', { subject: 'Inbox one' });
    put('Customers', 'cu1', { subject: 'Customer one' });
    await r.sync();
    expect(await subjects(r)).toEqual(['Customer one', 'Inbox one']);
    expect(r.service.status()[0]).toMatchObject({ state: 'ok' });
    expect(r.logs.some((line) => line.includes('not on the mail server any more'))).toBe(true);

    // A server that is busy is still a failure of the mailbox, never an empty folder.
    mock.fault.imap = 'throttle';
    mock.fault.imapCommand = 'SELECT Customers';
    put('INBOX', 'in2', { subject: 'Inbox two' });
    await r.sync();
    expect(r.service.status()[0]).toMatchObject({ state: 'error' });
  });

  it('the owner\'s folder list comes from the server, readable; a mailbox that cannot be asked gives an empty list and never an error', async () => {
    const r = await make();
    const folders = await r.service.listFolders('shop');
    expect(folders.map((folder) => folder.name)).toEqual(['INBOX', 'Customers', 'Drafts', 'Junk', 'Sent', 'Trash', PROJECTS]);
    expect(folders.find((folder) => folder.name === 'Junk')).toEqual({ name: 'Junk', special: 'junk', selectable: true });
    expect(await r.service.listFolders('nosuch')).toEqual([]);
    mock.fault.imap = 'unavailable';
    expect(await r.service.listFolders('shop')).toEqual([]);
  });
});

describe('E3 new mail at once (IDLE), with polling as the fallback', () => {
  // The interval is far longer than any test: whatever arrives in these tests arrives because the server said so.
  const NEVER_POLL = { pollMsOverride: 600_000, idleRefreshMs: 200, idleRetryBaseMs: 20 };

  it('a message that arrives while the app waits is there without waiting for the next look', async () => {
    const r = await make({ over: NEVER_POLL });
    put('INBOX', 'first', { subject: 'Already there' });
    r.service.start();
    await until(() => mock.idling() === 1 && r.service.status()[0]?.state === 'ok', 'the first fetch and the wait');
    expect(await subjects(r)).toEqual(['Already there']);
    const changes = r.changed.length;

    put('INBOX', 'pushed', { subject: 'Arrived just now' });
    await until(async () => (await ownerSubjects(r)).includes('Arrived just now'), 'the pushed message');
    // The page is told, so an open Mail page shows it without being asked.
    await until(() => r.changed.length > changes, 'the page to be told');
    // The wait was renewed along the way on one connection, and each connection asked for the credential itself.
    await until(() => mock.idle.ended >= 2, 'two renewals');
    expect(asks.every((ask) => ask.use === 'sync')).toBe(true);
    expect(mock.credentials.every((entry) => entry.secure && entry.ok)).toBe(true);

    // Quitting ends the wait.
    await r.service.stop();
    await until(() => mock.idling() === 0, 'the wait to end');
  });

  it('a wait that drops comes back by itself, and mail keeps arriving at once afterwards', async () => {
    const r = await make({ over: NEVER_POLL });
    r.service.start();
    await until(() => mock.idling() === 1 && r.service.status()[0]?.state === 'ok', 'the wait');
    mock.dropIdle();
    put('INBOX', 'during', { subject: 'Arrived while the wait was down' });
    await until(() => mock.idling() === 1, 'the wait to come back');
    // Fetched on reconnect, not at the next interval.
    await until(async () => (await ownerSubjects(r)).includes('Arrived while the wait was down'), 'what arrived meanwhile');
    put('INBOX', 'after', { subject: 'Arrived after the reconnect' });
    await until(async () => (await ownerSubjects(r)).includes('Arrived after the reconnect'), 'a pushed message after reconnecting');
    // Nothing of this was shown as a problem with the mailbox.
    expect(r.statuses.flat().some((status) => status.state === 'error' || status.state === 'needs-sign-in')).toBe(false);
  });

  it('a server without IDLE: nothing is shown, nothing is retried, and mail arrives at the usual interval', async () => {
    const r = await make({ server: { imap: { folders: FOLDERS, idle: false } }, over: { pollMsOverride: 120, idleRetryBaseMs: 20 } });
    r.service.start();
    await until(() => r.service.status()[0]?.state === 'ok', 'the first fetch');
    put('INBOX', 'polled', { subject: 'Found by looking' });
    await until(async () => (await ownerSubjects(r)).includes('Found by looking'), 'the polled message');
    expect(mock.idle.started).toBe(0);
    expect(mock.commands.some((c) => /^W\d+ IDLE/.test(c.line))).toBe(false);
    expect(r.statuses.flat().some((status) => status.state === 'error')).toBe(false);
    // One extra connection found out there is no IDLE; it was not tried again.
    const idleProbes = mock.connections.imap;
    // A real wait: another try would be a new connection to the stand-in server, and nothing later shows that none was made.
    await quiet(Math.max(200, QUIET_MS));
    expect(mock.connections.imap - idleProbes).toBeLessThanOrEqual(1);
  });

  it('a folder the owner ticks while the app runs is fetched right away, and one unticked is removed right away', async () => {
    const r = await make({ mailbox: { folders: [] }, over: NEVER_POLL });
    put('Customers', 'cu1', { subject: 'Customer one' });
    r.service.start();
    await until(() => r.service.status()[0]?.state === 'ok', 'the first fetch');
    expect(await ownerSubjects(r)).toEqual([]);
    setFolders(r, ['Customers']);
    await until(async () => (await ownerSubjects(r)).includes('Customer one'), 'the ticked folder');
    setFolders(r, []);
    await until(async () => (await ownerSubjects(r)).length === 0, 'the unticked folder to go');
  });

  it('switched off for a mailbox, no wait is opened; switched on later, it is; a disconnected mailbox stops waiting', async () => {
    const r = await make({ mailbox: { idle: false }, over: NEVER_POLL });
    r.service.start();
    await until(() => r.service.status()[0]?.state === 'ok', 'the first fetch');
    // A real wait: a wait opened against the setting would be a connection to the stand-in server, and nothing later shows that none was made.
    await quiet(Math.max(100, QUIET_MS));
    expect(mock.idle.started).toBe(0);

    setFolders(r, ['Customers'], { idle: true });
    await until(() => mock.idling() === 1, 'the wait to begin');
    setFolders(r, ['Customers'], { idle: false });
    await until(() => mock.idling() === 0, 'the wait to end when switched off');

    setFolders(r, ['Customers'], { idle: true });
    await until(() => mock.idling() === 1, 'the wait to begin again');
    await r.service.forget('shop', false);
    await until(() => mock.idling() === 0, 'the wait to end on disconnect');
  });

  it('no credential crosses an unencrypted connection for the wait either, and the regular fetch reports the real problem', async () => {
    const r = await make({ server: { imapMode: 'starttls-stripped' }, mailbox: { imap: { host: IMAP_HOST, port: 143, security: 'starttls', smtpHost: SMTP_HOST, smtpPort: 465, smtpSecurity: 'tls', username: USER } }, over: NEVER_POLL });
    r.service.start();
    await until(() => r.service.status()[0]?.state === 'error', 'the refusal');
    // A real wait: the wait's own connection is made beside the fetch, and nothing later shows what it did not send.
    await quiet(Math.max(150, QUIET_MS));
    expect(mock.credentials).toEqual([]);
    expect(mock.plaintext.imap.toString('latin1')).not.toMatch(/app-password|LOGIN |AUTHENTICATE|IDLE/);
    expect(mock.idle.started).toBe(0);
  });
});
