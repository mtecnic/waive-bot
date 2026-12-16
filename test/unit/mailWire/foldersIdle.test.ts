/**
 * Folders besides the inbox, and the standing wait for new mail (IMAP IDLE, RFC 2177), at the level of the
 * connector and the wire client, against the mock server. Requirement E3, second half.
 *
 * The mock is a test double written from the RFCs: passing here does not prove behaviour against any real
 * mail provider.
 */
import { createHash, X509Certificate } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createImapSmtpConnector, parseImapCursor } from '../../../src/agent-host/mail/connectors/imapSmtp';
import { idleRefreshMs, idleRetryDelayMs, IDLE_REFRESH_MAX_MS, keepIdle, MailIdleUnsupportedError } from '../../../src/agent-host/mail/idle';
import type { IdleState } from '../../../src/agent-host/mail/idle';
import { encodeMailboxName, folderInfos } from '../../../src/agent-host/mail/imap/folders';
import type { MailboxConnector, RawMailRef } from '../../../src/agent-host/mail/types';
import type { ImapSettings, MailboxCredential, MailUse } from '../../../src/shared/mail';
import { startMockMail } from '../../fixtures/mockImapSmtp';
import type { MockMail, MockMailOptions } from '../../fixtures/mockImapSmtp';
import type { TestCertificate } from '../../fixtures/mockWeb';
import { depsFor, failure, kindOf, mailboxFor, never, PASSWORD, plainMessage, testCertificate } from './helpers';
import type { TestDeps } from './helpers';
import { WAIT_MS } from '../../fixtures/waits';

let cert: TestCertificate;
let stranger: TestCertificate;
let mock: MockMail | undefined;
const open: MailboxConnector[] = [];
const stops: AbortController[] = [];

beforeAll(() => {
  cert = testCertificate();
  stranger = testCertificate();
});
afterAll(() => {
  cert.remove();
  stranger.remove();
});
afterEach(async () => {
  for (const stop of stops.splice(0)) stop.abort();
  for (const connector of open.splice(0)) await connector.close();
  await mock?.close();
  mock = undefined;
});

const PROJECTS = 'Проекты 2026';
const FOLDERS = [
  { name: 'INBOX' },
  { name: 'Drafts', specialUse: '\\Drafts' },
  { name: 'Sent', specialUse: '\\Sent' },
  { name: 'Trash', specialUse: '\\Trash' },
  { name: 'Junk', specialUse: '\\Junk' },
  { name: 'Archive', specialUse: '\\Archive' },
  { name: 'Customers' },
  { name: encodeMailboxName(PROJECTS) },
  { name: 'Lists', noSelect: true },
];

async function start(options: Partial<MockMailOptions> = {}): Promise<MockMail> {
  mock = await startMockMail({ certificate: cert, ...options, imap: { folders: FOLDERS, ...options.imap } });
  return mock;
}

function connect(m: MockMail, imap: Partial<ImapSettings> = {}, credential: MailboxCredential | ((use: MailUse) => Promise<MailboxCredential>) = PASSWORD): { connector: MailboxConnector; deps: TestDeps } {
  const deps = depsFor(m, cert.caFile, credential);
  const connector = createImapSmtpConnector(mailboxFor(imap), deps);
  open.push(connector);
  return { connector, deps };
}

const stopper = (): AbortController => {
  const stop = new AbortController();
  stops.push(stop);
  return stop;
};

async function until(condition: () => boolean, what: string, ms = WAIT_MS): Promise<void> {
  const deadline = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const SINCE = { sinceIso: '2026-11-01T00:00:00Z', max: 100 };
const DAY = new Date('2026-12-03T10:00:00Z');
const fingerprint = (pem: string): string => createHash('sha256').update(new X509Certificate(pem).raw).digest('hex');
const imapLines = (m: MockMail): string[] => m.commands.filter((c) => c.protocol === 'imap').map((c) => c.line.replace(/^W\d+ /, ''));

describe('E3 IMAP folders: what the owner can choose from', () => {
  it('lists the folders as people read them (modified UTF-7 decoded), with what each is for, and marks one that only holds other folders', async () => {
    const m = await start();
    const { connector, deps } = connect(m);
    const folders = await connector.listFolders(never);
    expect(folders).toEqual([
      { name: 'INBOX', special: 'inbox', selectable: true },
      { name: 'Archive', special: 'archive', selectable: true },
      { name: 'Customers', selectable: true },
      { name: 'Drafts', special: 'drafts', selectable: true },
      { name: 'Junk', special: 'junk', selectable: true },
      { name: 'Lists', selectable: false },
      { name: 'Sent', special: 'sent', selectable: true },
      { name: 'Trash', special: 'trash', selectable: true },
      { name: PROJECTS, selectable: true },
    ]);
    // The name on the wire was the encoded one; nothing but ASCII crossed it.
    expect(encodeMailboxName(PROJECTS)).toMatch(/^[\x20-\x7e]+$/);
    expect(deps.asked).toEqual(['sync']);
  });

  it('without the server marking them, Junk and Trash are still recognised by name; a server that cannot be asked is an error, never an empty list', async () => {
    const m = await start({ imap: { folders: FOLDERS, specialUse: false } });
    const { connector } = connect(m);
    expect((await connector.listFolders(never)).filter((folder) => folder.special === 'junk' || folder.special === 'trash').map((folder) => folder.name)).toEqual(['Junk', 'Trash']);
    m.fault.imap = 'unavailable';
    m.fault.imapCommand = 'LIST';
    expect(kindOf(await failure(connector.listFolders(never)))).toBe('unavailable');
    expect(folderInfos([{ name: 'inbox', display: 'inbox', delimiter: '/', attributes: [] }, { name: '[Gmail]/All Mail', display: '[Gmail]/All Mail', delimiter: '/', attributes: ['\\all'] }])).toEqual([
      { name: 'INBOX', special: 'inbox', selectable: true },
      { name: '[Gmail]/All Mail', special: 'all', selectable: true },
    ]);
  });
});

describe('E3 IMAP folders: syncing a folder besides the inbox', () => {
  it('each folder has its own numbering and its own cursor; a folder is named as people read it and selected as the server writes it', async () => {
    const m = await start();
    m.addMessage('INBOX', plainMessage(1), { date: DAY });
    m.addMessage('Customers', plainMessage(2), { date: DAY });
    m.addMessage('Customers', plainMessage(3), { date: DAY });
    m.addMessage(encodeMailboxName(PROJECTS), plainMessage(4), { date: DAY });
    const { connector } = connect(m);

    const inbox = await connector.sync(null, SINCE, never);
    const customers = await connector.sync(null, { ...SINCE, folder: 'Customers' }, never);
    const projects = await connector.sync(null, { ...SINCE, folder: PROJECTS }, never);
    const validity = (cursor: string): number => parseImapCursor(cursor)?.uidValidity ?? 0;
    expect(new Set([validity(inbox.cursor), validity(customers.cursor), validity(projects.cursor)]).size).toBe(3);
    expect(inbox.added).toEqual([{ id: `${validity(inbox.cursor)}:1`, folder: 'INBOX' }]);
    expect(customers.added).toEqual([
      { id: `${validity(customers.cursor)}:2`, folder: 'Customers' },
      { id: `${validity(customers.cursor)}:1`, folder: 'Customers' },
    ]);
    expect(projects.added).toEqual([{ id: `${validity(projects.cursor)}:1`, folder: PROJECTS }]);
    expect(imapLines(m)).toContain(`SELECT "${encodeMailboxName(PROJECTS)}"`);

    // The message is read from the folder its reference names: number 1 means something else in each.
    const read = async (ref: RawMailRef | undefined): Promise<string> => Buffer.from((await connector.fetchRaw(ref as RawMailRef, never)).raw).toString('utf8');
    expect(await read(inbox.added[0])).toContain('Subject: Order 1');
    expect(await read(customers.added[1])).toContain('Subject: Order 2');
    expect(await read(projects.added[0])).toContain('Subject: Order 4');

    // New mail in one folder moves that folder's cursor only.
    m.addMessage('Customers', plainMessage(5), { date: DAY });
    expect((await connector.sync(customers.cursor, { ...SINCE, folder: 'Customers' }, never)).added).toEqual([{ id: `${validity(customers.cursor)}:3`, folder: 'Customers' }]);
    expect((await connector.sync(inbox.cursor, SINCE, never)).added).toEqual([]);
    expect((await connector.sync(projects.cursor, { ...SINCE, folder: PROJECTS }, never)).added).toEqual([]);
  });

  it('a renumbered folder starts over by itself: the other folders keep their cursors, and its old references name nothing', async () => {
    const m = await start();
    m.addMessage('INBOX', plainMessage(1), { date: DAY });
    m.addMessage('Customers', plainMessage(2), { date: DAY });
    const { connector } = connect(m);
    const inbox = await connector.sync(null, SINCE, never);
    const customers = await connector.sync(null, { ...SINCE, folder: 'Customers' }, never);
    const oldRef = customers.added[0] as RawMailRef;

    m.renumber('Customers');
    const again = await connector.sync(customers.cursor, { ...SINCE, folder: 'Customers' }, never);
    expect(parseImapCursor(again.cursor)?.uidValidity).not.toBe(parseImapCursor(customers.cursor)?.uidValidity);
    expect(again.added).toEqual([{ id: `${parseImapCursor(again.cursor)?.uidValidity}:1`, folder: 'Customers' }]);
    expect(kindOf(await failure(connector.fetchRaw(oldRef, never)))).toBe('not-found');
    // The inbox was not renumbered and is not fetched again.
    const inboxAgain = await connector.sync(inbox.cursor, SINCE, never);
    expect(inboxAgain.added).toEqual([]);
    expect(inboxAgain.cursor).toBe(inbox.cursor);
  });

  it('a folder the server does not have, or one that only holds folders, is "not found"; a busy server is never "empty"', async () => {
    const m = await start();
    const { connector } = connect(m);
    expect(kindOf(await failure(connector.sync(null, { ...SINCE, folder: 'No such folder' }, never)))).toBe('not-found');
    expect(kindOf(await failure(connector.sync(null, { ...SINCE, folder: 'Lists' }, never)))).toBe('not-found');
    m.fault.imap = 'throttle';
    m.fault.imapCommand = 'SELECT';
    expect(kindOf(await failure(connector.sync(null, { ...SINCE, folder: 'Customers' }, never)))).toBe('rate-limit');
  });
});

describe('E3 IMAP IDLE: hearing about new mail at once', () => {
  it('a second connection waits on the inbox; a message that arrives is announced without any polling; stopping ends the wait', async () => {
    const m = await start();
    const { connector, deps } = connect(m);
    await connector.sync(null, SINCE, never);
    const connectionsBefore = m.connections.imap;
    let news = 0;
    const stop = stopper();
    const waiting = connector.idle?.('INBOX', { refreshMs: 60_000, onChange: () => void (news += 1) }, stop.signal);
    await until(() => m.idling() === 1, 'the wait to begin');
    // Its own connection, signed in on its own, with a credential asked for it alone.
    expect(m.connections.imap).toBe(connectionsBefore + 1);
    expect(deps.asked).toEqual(['sync', 'sync']);
    expect(news).toBe(0);

    m.addMessage('INBOX', plainMessage(1), { date: DAY });
    await until(() => news === 1, 'the notice');
    m.addMessage('INBOX', plainMessage(2), { date: DAY });
    await until(() => news === 2, 'the second notice');
    // The connection used for fetching still works while the other one waits.
    expect((await connector.sync(null, SINCE, never)).added).toHaveLength(2);

    stop.abort();
    await expect(waiting).resolves.toBeUndefined();
    await until(() => m.idling() === 0, 'the wait to end');
  });

  it('the wait is renewed before the server would drop it: DONE, then IDLE again, on the same connection, and nothing is missed in between', async () => {
    const m = await start();
    const { connector } = connect(m);
    let news = 0;
    const stop = stopper();
    const waiting = connector.idle?.('INBOX', { refreshMs: 60, onChange: () => void (news += 1) }, stop.signal);
    await until(() => m.idle.ended >= 3, 'three renewals');
    // Waited for, not read at once: the DONE that ended the third wait can be counted a moment before the IDLE that follows it arrives.
    await until(() => m.idle.started >= 4, 'the fourth wait');
    expect(m.idle.started).toBeGreaterThanOrEqual(4);
    // One connection for the whole wait: renewing is not reconnecting.
    expect(m.connections.imap).toBe(1);
    m.addMessage('INBOX', plainMessage(1), { date: DAY });
    await until(() => news === 1, 'a notice after renewals');
    stop.abort();
    await waiting;
    expect(idleRefreshMs(undefined)).toBeLessThan(IDLE_REFRESH_MAX_MS);
    expect(idleRefreshMs(3 * 60 * 60_000)).toBe(29 * 60_000);
    expect(idleRefreshMs(100)).toBe(100);
  });

  it('a server without IDLE says so as its own error, and the command is never sent', async () => {
    const m = await start({ imap: { folders: FOLDERS, idle: false } });
    const { connector } = connect(m);
    const err = await failure(connector.idle?.('INBOX', { refreshMs: 1000, onChange: () => undefined }, never) ?? Promise.resolve());
    expect(err).toBeInstanceOf(MailIdleUnsupportedError);
    expect(imapLines(m).some((line) => line.startsWith('IDLE'))).toBe(false);
  });

  it('a dropped wait is a failure of the wait (not of the mailbox), and disconnecting the mailbox ends a wait too', async () => {
    const m = await start();
    const { connector } = connect(m);
    const waiting = connector.idle?.('INBOX', { refreshMs: 60_000, onChange: () => undefined }, never);
    await until(() => m.idling() === 1, 'the wait to begin');
    m.dropIdle();
    expect(kindOf(await failure(waiting ?? Promise.resolve()))).toBe('unavailable');
    // Fetching goes on over its own connection.
    await expect(connector.sync(null, SINCE, never)).resolves.toMatchObject({ added: [] });

    const second = connector.idle?.('INBOX', { refreshMs: 60_000, onChange: () => undefined }, never);
    await until(() => m.idling() === 1, 'the second wait to begin');
    await connector.close();
    await expect(second).resolves.toBeUndefined();
  });

  it('the same rules as every connection: no credential over plaintext, a stripped STARTTLS is refused, and an unknown certificate is refused unless pinned', async () => {
    for (const imapMode of ['plaintext', 'starttls-stripped', 'starttls-refused'] as const) {
      const m = await startMockMail({ certificate: cert, imapMode });
      try {
        const deps = depsFor(m, cert.caFile);
        const connector = createImapSmtpConnector(mailboxFor({ port: 143, security: 'starttls' }), deps);
        const err = await failure(connector.idle?.('INBOX', { refreshMs: 1000, onChange: () => undefined }, never) ?? Promise.resolve());
        expect(kindOf(err), imapMode).toBe('plaintext-refused');
        // Nothing that could carry a password was ever written, and no sign-in was attempted.
        expect(m.credentials, imapMode).toEqual([]);
        expect(m.plaintext.imap.toString('latin1'), imapMode).not.toMatch(/app-password|LOGIN|AUTHENTICATE|IDLE/);
        await connector.close();
      } finally {
        await m.close();
      }
    }

    const m = await start({ certificate: stranger });
    const unknown = connect(m);
    expect(kindOf(await failure(unknown.connector.idle?.('INBOX', { refreshMs: 1000, onChange: () => undefined }, never) ?? Promise.resolve()))).toBe('tls');
    expect(m.credentials).toEqual([]);
    const pinned = connect(m, { pinnedCertSha256: fingerprint(stranger.cert) });
    const stop = stopper();
    const waiting = pinned.connector.idle?.('INBOX', { refreshMs: 60_000, onChange: () => undefined }, stop.signal);
    await until(() => m.idling() === 1, 'the pinned wait to begin');
    stop.abort();
    await waiting;
  });

  it('a wrong password ends the wait as "auth" without retrying inside the connector', async () => {
    const m = await start();
    const { connector, deps } = connect(m, {}, { kind: 'password', username: 'shop@example.test', password: 'wrong-one' });
    expect(kindOf(await failure(connector.idle?.('INBOX', { refreshMs: 1000, onChange: () => undefined }, never) ?? Promise.resolve()))).toBe('auth');
    expect(deps.asked).toEqual(['sync']);
    expect(m.credentials).toHaveLength(1);
  });
});

describe('E3 IMAP IDLE: keeping the wait going', () => {
  it('reconnects after a drop with a pause, asks for the credential again for the new connection, and fetches what may have been missed', async () => {
    const m = await start();
    const { connector, deps } = connect(m);
    const states: IdleState[] = [];
    let news = 0;
    const stop = stopper();
    const kept = keepIdle({ connector, folder: 'INBOX', refreshMs: 60_000, retryBaseMs: 20, onChange: () => void (news += 1), onState: (state) => void states.push(state), signal: stop.signal, log: () => undefined });
    await until(() => m.idling() === 1, 'the wait to begin');
    expect(deps.asked).toEqual(['sync']);

    m.dropIdle();
    await until(() => m.idling() === 1 && m.connections.imap === 2, 'the wait to come back');
    // Once for what may have arrived while nobody was listening.
    expect(news).toBe(1);
    expect(deps.asked).toEqual(['sync', 'sync']);
    expect(states.slice(0, 3)).toEqual(['waiting', 'retrying', 'waiting']);

    m.addMessage('INBOX', plainMessage(1), { date: DAY });
    await until(() => news === 2, 'a notice on the new connection');
    stop.abort();
    await kept;
    expect(states.at(-1)).toBe('stopped');
    await until(() => m.idling() === 0, 'the server to see the wait end');
  });

  it('gives up quietly when the server has no IDLE: one try, no retry, nothing thrown', async () => {
    const m = await start({ imap: { folders: FOLDERS, idle: false } });
    const { connector } = connect(m);
    const states: IdleState[] = [];
    const logs: string[] = [];
    await keepIdle({ connector, folder: 'INBOX', retryBaseMs: 10, onChange: () => undefined, onState: (state) => void states.push(state), signal: never, log: (line) => void logs.push(line) });
    expect(states).toEqual(['waiting', 'unsupported']);
    expect(m.connections.imap).toBe(1);
    expect(logs).toEqual([]);
  });

  it('a server that keeps failing is tried again with growing pauses, never in a tight loop, and stops the moment it is told to', async () => {
    const m = await start();
    m.fault.imap = 'unavailable';
    m.fault.imapCommand = 'SELECT';
    const { connector } = connect(m);
    const stop = stopper();
    const logs: string[] = [];
    // Not "how many tries fit in 400 ms", which depends on how long a connection takes on this machine. The
    // pauses themselves are read off the system's timer as they are asked for (nothing is changed about it):
    // no other timer in this test is 25, 50 or 100 ms long.
    const timer = vi.spyOn(globalThis, 'setTimeout');
    const asked = (): number[] => timer.mock.calls.map((call) => Number(call[1])).filter((ms) => ms === 25 || ms === 50 || ms === 100);
    let pauses: number[];
    try {
      const kept = keepIdle({ connector, folder: 'INBOX', retryBaseMs: 25, retryCapMs: 100, onChange: () => undefined, signal: stop.signal, log: (line) => void logs.push(line) });
      await until(() => asked().length >= 4, 'the pause after the fourth try');
      stop.abort();
      await kept;
      pauses = asked();
    } finally {
      timer.mockRestore();
    }
    // 25, 50, 100, 100... : growing, then capped.
    expect(pauses.slice(0, 4)).toEqual([25, 50, 100, 100]);
    // A handful of tries, not hundreds, and never a tight loop: every try after the first followed one of those pauses.
    expect(m.connections.imap).toBeGreaterThanOrEqual(3);
    expect(m.connections.imap).toBeLessThanOrEqual(8);
    expect(m.connections.imap).toBeLessThanOrEqual(pauses.length + 1);
    expect(logs.length).toBeGreaterThan(0);
    expect(logs.join('\n')).not.toMatch(/app-password/);
    expect([1, 2, 3, 4, 20].map((n) => idleRetryDelayMs(n, 5000, 900_000))).toEqual([5000, 10_000, 20_000, 40_000, 900_000]);
  });
});
