/**
 * The IMAP side of the generic mailbox connector (E3), against the mock
 * server. P-321 runs through it: a server that is busy, throttling or gone
 * is an error of its own kind, never "no messages".
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createImapSmtpConnector, createTunedImapSmtpConnector, IMAP_MAX_MESSAGE_BYTES, parseImapCursor, parseImapRefId } from '../../../src/agent-host/mail/connectors/imapSmtp';
import type { ImapFetchedMail } from '../../../src/agent-host/mail/connectors/imapSmtp';
import { ImapClient, imapString } from '../../../src/agent-host/mail/imap/client';
import { decodeMailboxName, encodeMailboxName, findSpecialFolders } from '../../../src/agent-host/mail/imap/folders';
import type { ImapFolder } from '../../../src/agent-host/mail/imap/folders';
import { imapSearchDate, parseImapNodes, parseImapResponse, parseInternalDate, sequenceSet } from '../../../src/agent-host/mail/imap/parser';
import { mimeCodec } from '../../../src/agent-host/mail/mime/index';
import type { MailboxConnector, RawMailRef } from '../../../src/agent-host/mail/types';
import { startMockMail } from '../../fixtures/mockImapSmtp';
import type { MockImapFault, MockMail, MockMailOptions } from '../../fixtures/mockImapSmtp';
import type { TestCertificate } from '../../fixtures/mockWeb';
import { depsFor, failure, IMAP_HOST, kindOf, mailboxFor, never, PASSWORD, plainMessage, testCertificate, USER } from './helpers';

let cert: TestCertificate;
let mock: MockMail | undefined;
const open: MailboxConnector[] = [];

beforeAll(() => {
  cert = testCertificate();
});
afterAll(() => cert.remove());
afterEach(async () => {
  for (const connector of open.splice(0)) await connector.close();
  await mock?.close();
  mock = undefined;
});

async function start(options: Partial<MockMailOptions> = {}): Promise<MockMail> {
  mock = await startMockMail({ certificate: cert, ...options });
  return mock;
}

function connect(m: MockMail, credential = PASSWORD): MailboxConnector {
  const connector = createImapSmtpConnector(mailboxFor(), depsFor(m, cert.caFile, credential));
  open.push(connector);
  return connector;
}

const SINCE = { sinceIso: '2026-11-01T00:00:00Z', max: 100 };
const imapLines = (m: MockMail): string[] => m.commands.filter((c) => c.protocol === 'imap').map((c) => c.line.replace(/^W\d+ /, ''));

describe('E3 IMAP: reading what a server says', () => {
  it('parses atoms, quoted strings, literals, nested lists and NIL', () => {
    const nodes = parseImapNodes([{ text: '12 FETCH (UID 7 FLAGS (\\Seen $Label) ENVELOPE ("a \\"q\\" b" NIL ((NIL nil "x" "y"))) BODY[HEADER.FIELDS (FROM TO)] ' }, { literal: Buffer.from('raw\r\n) bytes') }, { text: ' X "")' }]);
    expect(nodes).toEqual([
      { kind: 'atom', value: '12' },
      { kind: 'atom', value: 'FETCH' },
      {
        kind: 'list',
        items: [
          { kind: 'atom', value: 'UID' },
          { kind: 'atom', value: '7' },
          { kind: 'atom', value: 'FLAGS' },
          { kind: 'list', items: [{ kind: 'atom', value: '\\Seen' }, { kind: 'atom', value: '$Label' }] },
          { kind: 'atom', value: 'ENVELOPE' },
          {
            kind: 'list',
            items: [{ kind: 'quoted', value: 'a "q" b' }, { kind: 'nil' }, { kind: 'list', items: [{ kind: 'list', items: [{ kind: 'nil' }, { kind: 'nil' }, { kind: 'quoted', value: 'x' }, { kind: 'quoted', value: 'y' }] }] }],
          },
          { kind: 'atom', value: 'BODY[HEADER.FIELDS (FROM TO)]' },
          { kind: 'literal', value: Buffer.from('raw\r\n) bytes') },
          { kind: 'atom', value: 'X' },
          { kind: 'quoted', value: '' },
        ],
      },
    ]);
  });

  it('reads status lines with their response code and never takes "{5}" in free text for a literal', () => {
    expect(parseImapResponse([{ text: 'W3 NO [THROTTLED] slow down {5}' }])).toEqual({ tag: 'W3', status: 'NO', code: 'THROTTLED', codeArgs: '', text: 'slow down {5}', nodes: [] });
    expect(parseImapResponse([{ text: '* OK [UIDVALIDITY 1042] UIDs valid' }])).toMatchObject({ tag: '*', status: 'OK', code: 'UIDVALIDITY', codeArgs: '1042' });
    expect(parseImapResponse([{ text: '* ok [permanentflags (\\Seen \\*)] fine' }])).toMatchObject({ status: 'OK', code: 'PERMANENTFLAGS', codeArgs: '(\\Seen \\*)' });
    expect(parseImapResponse([{ text: '+ go on' }])).toEqual({ tag: '+', text: 'go on', nodes: [] });
    expect(parseImapResponse([{ text: '* SEARCH 2 84 882' }]).nodes.map((n) => (n.kind === 'atom' ? n.value : ''))).toEqual(['SEARCH', '2', '84', '882']);
  });

  it('refuses malformed replies instead of guessing: unbalanced lists, an open quote, nesting without end', () => {
    for (const text of ['FETCH (UID 1', 'FETCH UID 1)', 'LIST () "/" "unclosed', `X ${'('.repeat(40)}${')'.repeat(40)}`]) {
      expect(() => parseImapNodes([{ text }])).toThrow(/could not read/);
    }
    expect(() => parseImapResponse([])).toThrow();
  });

  it('writes a string argument as a literal when it holds quotes, backslashes or anything outside ASCII', () => {
    expect(imapString('INBOX')).toBe('INBOX');
    expect(imapString('Sent Items')).toBe('"Sent Items"');
    expect(imapString('simple', true)).toBe('"simple"');
    expect(imapString('')).toBe('""');
    expect(imapString('NIL')).toBe('"NIL"');
    expect(imapString('pa"ss')).toEqual({ literal: Buffer.from('pa"ss') });
    expect(imapString('pa\\ss', true)).toEqual({ literal: Buffer.from('pa\\ss') });
    expect(imapString('pässword', true)).toEqual({ literal: Buffer.from('pässword', 'utf8') });
    expect(imapString('line\r\nW9 LOGOUT')).toEqual({ literal: Buffer.from('line\r\nW9 LOGOUT') });
  });

  it('reads and writes dates, sequence sets and folder names outside ASCII', () => {
    expect(parseInternalDate('17-Jul-2026 02:44:25 -0700')).toBe('2026-07-17T09:44:25.000Z');
    expect(parseInternalDate(' 4-Dec-2026 09:00:00 +0000')).toBe('2026-12-04T09:00:00.000Z');
    expect(parseInternalDate('yesterday')).toBeNull();
    expect(imapSearchDate(new Date('2026-12-04T23:59:00Z'))).toBe('4-Dec-2026');
    expect(sequenceSet([7, 1, 2, 3, 3, 10, 11])).toBe('1:3,7,10:11');
    expect(sequenceSet([])).toBe('');
    expect(decodeMailboxName('Entw&APw-rfe')).toBe('Entwürfe');
    expect(decodeMailboxName('Tom &- Jerry')).toBe('Tom & Jerry');
    expect(encodeMailboxName('Entwürfe')).toBe('Entw&APw-rfe');
    expect(decodeMailboxName(encodeMailboxName('日本語 & more'))).toBe('日本語 & more');
  });

  it('finds Drafts, Sent, Trash, Junk and Archive by the server marking, else by name', () => {
    const folder = (name: string, attributes: string[] = []): ImapFolder => ({ name, display: decodeMailboxName(name), delimiter: '/', attributes });
    const marked = findSpecialFolders([folder('INBOX'), folder('Sent'), folder('Outbox/Really Sent', ['\\sent']), folder('Entw&APw-rfe', ['\\drafts']), folder('Trash', ['\\noselect']), folder('Bin')]);
    expect(marked.sent?.name).toBe('Outbox/Really Sent');
    expect(marked.drafts?.name).toBe('Entw&APw-rfe');
    expect(marked.trash?.name).toBe('Bin');
    const named = findSpecialFolders([folder('INBOX'), folder('INBOX/Sent Items'), folder('INBOX/Drafts'), folder('Deleted Items'), folder('Spam'), folder('Archive')]);
    expect([named.sent?.name, named.drafts?.name, named.trash?.name, named.junk?.name, named.archive?.name]).toEqual(['INBOX/Sent Items', 'INBOX/Drafts', 'Deleted Items', 'Spam', 'Archive']);
    expect(findSpecialFolders([folder('INBOX'), folder('Projects')])).toEqual({});
  });
});

describe('E3 IMAP: signing in', () => {
  it('uses AUTHENTICATE PLAIN when offered, and asks the capabilities once the server knows who is asking', async () => {
    const m = await start();
    const client = await ImapClient.open({ host: IMAP_HOST, port: 993, security: 'tls' }, PASSWORD, USER, depsFor(m, cert.caFile), never);
    expect(m.credentials).toEqual([{ protocol: 'imap', mechanism: 'PLAIN', username: USER, secret: 'app-password', secure: true, ok: true }]);
    expect(client.has('uidplus')).toBe(true);
    await client.logout();
    expect(imapLines(m).at(-1)).toBe('LOGOUT');
    expect(client.closed).toBe(true);
  });

  it('LOGIN is used when PLAIN is not offered; a password with quotes, backslashes and letters outside ASCII goes as counted bytes (literals)', async () => {
    const password = 'p"a\\ss wörd {3}';
    const m = await start({ users: { [USER]: password }, imap: { authPlain: false } });
    const client = await ImapClient.open({ host: IMAP_HOST, port: 993, security: 'tls' }, { kind: 'password', username: USER, password }, USER, depsFor(m, cert.caFile), never);
    expect(m.credentials).toEqual([{ protocol: 'imap', mechanism: 'LOGIN', username: USER, secret: password, secure: true, ok: true }]);
    // The mock shows literal text in braces for sign-in commands: the password travelled as a literal, not inside quotes.
    expect(imapLines(m).find((line) => line.startsWith('LOGIN'))).toBe(`LOGIN "${USER}" {${password}}`);
    await client.logout();
  });

  it('literals without waiting are used only when the server offers LITERAL+', async () => {
    const password = 'quo"te';
    const m = await start({ users: { [USER]: password }, imap: { authPlain: false, literalPlus: true } });
    const client = await ImapClient.open({ host: IMAP_HOST, port: 993, security: 'tls' }, { kind: 'password', username: USER, password }, USER, depsFor(m, cert.caFile), never);
    expect(m.credentials[0]).toMatchObject({ mechanism: 'LOGIN', secret: password, ok: true });
    await client.logout();
  });

  it('LOGIN is refused without sending anything when the server says LOGINDISABLED', async () => {
    const m = await start({ imap: { authPlain: false, loginDisabled: true } });
    const err = await failure(ImapClient.open({ host: IMAP_HOST, port: 993, security: 'tls' }, PASSWORD, USER, depsFor(m, cert.caFile), never));
    expect(kindOf(err)).toBe('auth');
    expect(m.credentials).toEqual([]);
    expect(imapLines(m).some((line) => line.startsWith('LOGIN'))).toBe(false);
  });

  it('a wrong password is "auth", in plain words that repeat neither the password nor the server text', async () => {
    const m = await start();
    const err = await failure(connect(m, { kind: 'password', username: USER, password: 'wrong-one' }).check(never));
    expect(kindOf(err)).toBe('auth');
    expect((err as Error).message).not.toMatch(/wrong-one|Invalid credentials/);
  });

  it('signs in with XOAUTH2 when the credential is a token; a refused token means signing in again', async () => {
    const m = await start({ oauthTokens: { [USER]: 'token-123' } });
    const good = connect(m, { kind: 'oauth', accessToken: 'token-123', expiresAt: '2026-12-04T13:00:00Z' });
    await expect(good.check(never)).resolves.toEqual({ address: USER });
    expect(m.credentials.map((c) => [c.protocol, c.mechanism, c.username, c.ok])).toEqual([
      ['imap', 'XOAUTH2', USER, true],
      ['smtp', 'XOAUTH2', USER, true],
    ]);
    const stale = connect(m, { kind: 'oauth', accessToken: 'expired', expiresAt: '2026-12-04T11:00:00Z' });
    expect(kindOf(await failure(stale.check(never)))).toBe('needs-sign-in');

    const m2 = await startMockMail({ certificate: cert, imap: { xoauth2: false } });
    try {
      const connector = createImapSmtpConnector(mailboxFor(), depsFor(m2, cert.caFile, { kind: 'oauth', accessToken: 'token-123', expiresAt: '2026-12-04T13:00:00Z' }));
      expect(kindOf(await failure(connector.check(never)))).toBe('auth');
      expect(m2.credentials).toEqual([]);
    } finally {
      await m2.close();
    }
  });
});

describe('E3 IMAP: syncing the inbox', () => {
  it('selects INBOX, searches by date and returns references of the form "<uidvalidity>:<uid>" with a JSON cursor', async () => {
    const m = await start();
    m.addMessage('INBOX', plainMessage(1), { date: new Date('2026-10-01T10:00:00Z') });
    m.addMessage('INBOX', plainMessage(2), { date: new Date('2026-11-01T00:00:01Z') });
    m.addMessage('INBOX', plainMessage(3), { date: new Date('2026-10-31T23:59:00Z') });
    m.addMessage('INBOX', plainMessage(4), { date: new Date('2026-12-03T10:00:00Z') });
    m.addMessage('Archive', plainMessage(5), { date: new Date('2026-12-03T10:00:00Z') });
    const connector = connect(m);
    const result = await connector.sync(null, SINCE, never);
    const validity = parseImapCursor(result.cursor)?.uidValidity ?? 0;
    // Newest first; the one from October is outside the kept period, including the one SEARCH's whole-day rounding let through.
    expect(result.added).toEqual([
      { id: `${validity}:4`, folder: 'INBOX' },
      { id: `${validity}:2`, folder: 'INBOX' },
    ]);
    expect(result.changed).toEqual([]);
    expect(result.removed).toEqual([]);
    expect(JSON.parse(result.cursor)).toEqual({ v: 1, uidValidity: validity, lastUid: 4 });
    expect(imapLines(m)).toContain('SELECT INBOX');
    expect(imapLines(m)).toContain('UID SEARCH SINCE 1-Nov-2026');
    // Only the inbox is read in this version.
    expect(imapLines(m).filter((line) => line.startsWith('SELECT'))).toEqual(['SELECT INBOX']);
    expect(imapLines(m).some((line) => line.startsWith('IDLE'))).toBe(false);

    // Nothing new: nothing is reported and the server is not searched again.
    const before = imapLines(m).length;
    const again = await connector.sync(result.cursor, SINCE, never);
    expect(again.added).toEqual([]);
    expect(again.cursor).toBe(result.cursor);
    expect(imapLines(m).slice(before).some((line) => line.includes('SEARCH'))).toBe(false);

    // One arrives.
    m.addMessage('INBOX', plainMessage(6), { date: new Date('2026-12-04T11:00:00Z') });
    const third = await connector.sync(again.cursor, SINCE, never);
    expect(third.added).toEqual([{ id: `${validity}:5`, folder: 'INBOX' }]);
    expect(parseImapCursor(third.cursor)?.lastUid).toBe(5);
  });

  it('fetches a message without marking it read: bytes exactly as stored, flags, labels and arrival time', async () => {
    const m = await start();
    const raw = plainMessage(1, 'Körper mit Umlaut\r\n.\r\n{12}\r\n');
    m.addMessage('INBOX', raw, { date: new Date('2026-12-03T10:20:30Z'), flags: ['\\Flagged', 'Invoices', '$Forwarded'] });
    const connector = connect(m);
    const { added } = await connector.sync(null, SINCE, never);
    const ref = added[0] as RawMailRef;
    const fetched = await connector.fetchRaw(ref, never);
    expect(Buffer.from(fetched.raw).equals(Buffer.from(raw, 'utf8'))).toBe(true);
    expect(fetched.labels).toEqual(['Invoices']);
    expect(fetched.unread).toBe(true);
    expect(fetched.receivedAt).toBe('2026-12-03T10:20:30.000Z');
    expect(imapLines(m).some((line) => line.includes('BODY.PEEK[]'))).toBe(true);
    expect(m.messages('INBOX')[0]?.flags.has('\\Seen')).toBe(false);
    expect(mimeCodec.parse(fetched.raw).from).toEqual({ name: 'Customer 1', address: 'customer1@example.test' });
  });

  it('a message over 30 MB is fetched as headers only and marked too large', async () => {
    const m = await start();
    m.addMessage('INBOX', plainMessage(1), { date: new Date('2026-12-03T10:00:00Z'), claimedSize: IMAP_MAX_MESSAGE_BYTES + 1 });
    m.addMessage('INBOX', plainMessage(2), { date: new Date('2026-12-03T11:00:00Z'), claimedSize: IMAP_MAX_MESSAGE_BYTES });
    const connector = connect(m);
    const { added } = await connector.sync(null, SINCE, never);
    const [small, big] = added as [RawMailRef, RawMailRef];
    const fetched: ImapFetchedMail = await connector.fetchRaw(big, never);
    expect(fetched.tooLarge).toEqual({ sizeBytes: IMAP_MAX_MESSAGE_BYTES + 1 });
    expect(Buffer.from(fetched.raw).toString()).toBe(plainMessage(1).split('\r\n\r\n')[0] + '\r\n\r\n');
    expect(mimeCodec.parse(fetched.raw).subject).toBe('Order 1');
    expect(imapLines(m).filter((line) => line.includes('BODY'))).toEqual(['UID FETCH 1 (UID FLAGS INTERNALDATE RFC822.SIZE BODY.PEEK[HEADER])']);
    expect(((await connector.fetchRaw(small, never)) as ImapFetchedMail).tooLarge).toBeUndefined();

    // The size is looked up when it is not remembered from a sync (a fresh connector).
    const fresh = connect(m);
    expect(((await fresh.fetchRaw(big, never)) as ImapFetchedMail).tooLarge).toEqual({ sizeBytes: IMAP_MAX_MESSAGE_BYTES + 1 });
  });

  it('a 2,000-message mailbox is synced in pages: every message once, newest first, none missed when mail arrives in between', async () => {
    const m = await start();
    const base = Date.parse('2026-11-10T00:00:00Z');
    for (let n = 1; n <= 2000; n += 1) m.addMessage('INBOX', plainMessage(n), { date: new Date(base + n * 60_000) });
    const connector = connect(m);
    const seen: string[] = [];
    let cursor: string | null = null;
    let calls = 0;
    for (;;) {
      const page: Awaited<ReturnType<MailboxConnector['sync']>> = await connector.sync(cursor, { sinceIso: SINCE.sinceIso, max: 300 }, never);
      calls += 1;
      expect(page.added.length).toBeLessThanOrEqual(300);
      seen.push(...page.added.map((ref) => ref.id));
      cursor = page.cursor;
      if (calls === 2) for (let n = 2001; n <= 2005; n += 1) m.addMessage('INBOX', plainMessage(n), { date: new Date(base + n * 60_000) });
      if (page.added.length === 0) break;
      expect(calls).toBeLessThan(20);
    }
    const uids = seen.map((id) => parseImapRefId(id)?.uid ?? 0);
    expect(new Set(uids).size).toBe(2005);
    expect(uids.length).toBe(2005);
    expect(Math.min(...uids)).toBe(1);
    expect(uids.slice(0, 3)).toEqual([2000, 1999, 1998]);
    expect(calls).toBe(8);
    expect(JSON.parse(cursor ?? '{}')).toEqual({ v: 1, uidValidity: parseImapCursor(cursor)?.uidValidity, lastUid: 2005 });
    // One request for details per page that had messages, all on the one signed-in connection.
    expect(imapLines(m).filter((line) => line.startsWith('UID FETCH'))).toHaveLength(7);
    expect(m.connections.imap).toBe(1);
  }, 30_000);

  it('more new mail than fits one call is taken oldest first, so the next call continues where this one stopped', async () => {
    const m = await start();
    m.addMessage('INBOX', plainMessage(0), { date: new Date('2026-12-01T00:00:00Z') });
    const connector = connect(m);
    const first = await connector.sync(null, { ...SINCE, max: 3 }, never);
    for (let n = 1; n <= 7; n += 1) m.addMessage('INBOX', plainMessage(n), { date: new Date('2026-12-02T00:00:00Z') });
    const second = await connector.sync(first.cursor, { ...SINCE, max: 3 }, never);
    expect(second.added.map((ref) => parseImapRefId(ref.id)?.uid)).toEqual([4, 3, 2]);
    const third = await connector.sync(second.cursor, { ...SINCE, max: 3 }, never);
    expect(third.added.map((ref) => parseImapRefId(ref.id)?.uid)).toEqual([7, 6, 5]);
    const fourth = await connector.sync(third.cursor, { ...SINCE, max: 3 }, never);
    expect(fourth.added.map((ref) => parseImapRefId(ref.id)?.uid)).toEqual([8]);
  });

  it('a changed UIDVALIDITY means a fresh sync inside the kept period, and old references no longer name a message', async () => {
    const m = await start();
    m.addMessage('INBOX', plainMessage(1), { date: new Date('2026-09-01T10:00:00Z') });
    m.addMessage('INBOX', plainMessage(2), { date: new Date('2026-12-02T10:00:00Z') });
    m.addMessage('INBOX', plainMessage(3), { date: new Date('2026-12-03T10:00:00Z') });
    const connector = connect(m);
    const first = await connector.sync(null, SINCE, never);
    const oldRef = first.added[0] as RawMailRef;
    const oldValidity = parseImapCursor(first.cursor)?.uidValidity;

    m.renumber('INBOX');
    const second = await connector.sync(first.cursor, SINCE, never);
    const newValidity = parseImapCursor(second.cursor)?.uidValidity;
    expect(newValidity).not.toBe(oldValidity);
    // Everything inside the kept period comes again under its new name; the September message stays out.
    expect(second.added).toEqual([
      { id: `${newValidity}:3`, folder: 'INBOX' },
      { id: `${newValidity}:2`, folder: 'INBOX' },
    ]);
    // The old number may now be a different message: it is "gone", not silently the wrong one.
    expect(kindOf(await failure(connector.fetchRaw(oldRef, never)))).toBe('not-found');
    expect(kindOf(await failure(connector.modify(oldRef, { markRead: true }, never)))).toBe('not-found');
    expect(m.messages('INBOX').some((message) => message.flags.has('\\Seen'))).toBe(false);
  });

  it('a damaged or foreign cursor is treated as no cursor', async () => {
    expect(parseImapCursor('not json')).toBeNull();
    expect(parseImapCursor('{"v":2,"uidValidity":1,"lastUid":1}')).toBeNull();
    expect(parseImapCursor('{"v":1,"uidValidity":"1","lastUid":1}')).toBeNull();
    expect(parseImapRefId('12:x')).toBeNull();
    const m = await start();
    m.addMessage('INBOX', plainMessage(1), { date: new Date('2026-12-02T10:00:00Z') });
    expect((await connect(m).sync('garbage', SINCE, never)).added).toHaveLength(1);
  });
});

describe('P-321 over IMAP: an outage is never "no messages"', () => {
  const cases: [MockImapFault, string][] = [
    ['throttle', 'rate-limit'],
    ['unavailable', 'unavailable'],
    ['inuse', 'unavailable'],
    ['bye', 'unavailable'],
  ];

  it.each(cases)('P-321: a server answering with fault "%s" makes sync fail as "%s" instead of returning an empty list', async (fault, kind) => {
    const m = await start();
    m.addMessage('INBOX', plainMessage(1), { date: new Date('2026-12-02T10:00:00Z') });
    const connector = connect(m);
    m.fault.imap = fault;
    const err = await failure(connector.sync(null, SINCE, never));
    expect(kindOf(err)).toBe(kind);
    expect((err as Error).message).not.toMatch(/Too many requests|Temporary failure|locked by/);

    // The same when only the search is refused, with the folder already open: the dangerous spot, since an empty SEARCH looks just like it.
    m.fault = {};
    const healthy = await connector.sync(null, SINCE, never);
    expect(healthy.added).toHaveLength(1);
    m.addMessage('INBOX', plainMessage(2), { date: new Date('2026-12-03T10:00:00Z') });
    m.fault = { imap: fault, imapCommand: 'SEARCH' };
    expect(kindOf(await failure(connector.sync(healthy.cursor, SINCE, never)))).toBe(kind);

    // And once the server is well again, the message that arrived meanwhile is still found.
    m.fault = {};
    expect((await connector.sync(healthy.cursor, SINCE, never)).added).toHaveLength(1);
  });

  it('P-321: a connection dropped in the middle of a message is "unavailable", and the next call starts on a new connection', async () => {
    const m = await start();
    m.addMessage('INBOX', plainMessage(1, 'x'.repeat(4000)), { date: new Date('2026-12-02T10:00:00Z') });
    const connector = connect(m);
    const { added } = await connector.sync(null, SINCE, never);
    const ref = added[0] as RawMailRef;
    m.fault.imap = 'drop-mid-fetch';
    expect(kindOf(await failure(connector.fetchRaw(ref, never)))).toBe('unavailable');
    m.fault = {};
    const fetched = await connector.fetchRaw(ref, never);
    expect(fetched.raw.length).toBe(Buffer.byteLength(plainMessage(1, 'x'.repeat(4000))));
    expect(m.connections.imap).toBe(2);
  });

  it('P-321: a message that has really gone is "not-found", which is a different answer again', async () => {
    const m = await start();
    m.addMessage('INBOX', plainMessage(1), { date: new Date('2026-12-02T10:00:00Z') });
    const connector = connect(m);
    const { added, cursor } = await connector.sync(null, SINCE, never);
    const validity = parseImapCursor(cursor)?.uidValidity ?? 0;
    expect(kindOf(await failure(connector.fetchRaw({ id: `${validity}:99`, folder: 'INBOX' }, never)))).toBe('not-found');
    expect(kindOf(await failure(connector.fetchRaw({ id: 'nonsense' }, never)))).toBe('not-found');
    expect(kindOf(await failure(connector.fetchRaw({ id: `${validity}:1`, folder: 'No Such Folder' }, never)))).toBe('not-found');
    // The connection survived all three refusals.
    await connector.fetchRaw(added[0] as RawMailRef, never);
    expect(m.connections.imap).toBe(1);
  });
});

describe('E3 IMAP: connection keeping', () => {
  it('asks for the credential on every operation, with the use it is for, while reusing one signed-in connection', async () => {
    const m = await start();
    m.addMessage('INBOX', plainMessage(1), { date: new Date('2026-12-02T10:00:00Z') });
    const deps = depsFor(m, cert.caFile);
    const connector = createImapSmtpConnector(mailboxFor(), deps);
    open.push(connector);
    const { added } = await connector.sync(null, SINCE, never);
    const ref = added[0] as RawMailRef;
    await connector.fetchRaw(ref, never);
    await connector.modify(ref, { markRead: true }, never);
    await connector.saveDraft(Buffer.from(plainMessage(9)), undefined, never);
    expect(deps.asked).toEqual(['sync', 'sync', 'organise', 'draft']);
    expect(m.connections.imap).toBe(1);
    expect(m.credentials).toHaveLength(1);
  });

  it('a refused credential stops the operation before any connection is made', async () => {
    const m = await start();
    const refusal = new Error('not granted');
    const connector = createImapSmtpConnector(mailboxFor(), depsFor(m, cert.caFile, () => Promise.reject(refusal)));
    expect(await failure(connector.sync(null, SINCE, never))).toBe(refusal);
    expect(await failure(connector.send(Buffer.from(plainMessage(1)), { from: USER, to: ['a@example.test'] }, {}, never))).toBe(refusal);
    expect(m.connections).toEqual({ imap: 0, smtp: 0 });
  });

  it('closes an unused connection with LOGOUT after a while, and close() says goodbye too', async () => {
    const m = await start();
    const connector = createTunedImapSmtpConnector(mailboxFor(), depsFor(m, cert.caFile), { idleCloseMs: 60 });
    await connector.sync(null, SINCE, never);
    // The goodbye comes when the idle timer fires and the line has crossed to the server: wait for it, not for a fixed time.
    await vi.waitFor(() => expect(imapLines(m).at(-1)).toBe('LOGOUT'), { timeout: 5_000, interval: 20 });
    await connector.sync(null, SINCE, never);
    expect(m.connections.imap).toBe(2);
    await connector.close();
    expect(imapLines(m).filter((line) => line === 'LOGOUT')).toHaveLength(2);
    expect(kindOf(await failure(connector.sync(null, SINCE, never)))).toBe('unavailable');
  });

  it('closes an unused connection also when the clock says that less time has passed than the timer waited', async () => {
    const m = await start();
    const connector = createTunedImapSmtpConnector(mailboxFor(), depsFor(m, cert.caFile), { idleCloseMs: 60 });
    // Timers and the clock are two different counts: a timer often fires a millisecond early by the clock, and the clock can be set back.
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
    try {
      await connector.sync(null, SINCE, never);
      await vi.waitFor(() => expect(imapLines(m).at(-1)).toBe('LOGOUT'), { timeout: 4_000, interval: 20 });
    } finally {
      clock.mockRestore();
      await connector.close();
    }
  });

  it('a mailbox without server details answers "unavailable" and asks for no credential', async () => {
    const m = await start();
    const deps = depsFor(m, cert.caFile);
    const { imap: _imap, ...noServer } = mailboxFor();
    const connector = createImapSmtpConnector(noServer, deps);
    expect(kindOf(await failure(connector.check(never)))).toBe('unavailable');
    expect(kindOf(await failure(connector.sync(null, SINCE, never)))).toBe('unavailable');
    expect(kindOf(await failure(connector.send(new Uint8Array([1]), { from: USER, to: ['a@example.test'] }, {}, never)))).toBe('unavailable');
    expect(deps.asked).toEqual([]);
    await connector.close();
  });
});
