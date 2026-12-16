/**
 * Sending (SMTP), and changing things in the mailbox (flags, labels, moves,
 * drafts, the sent copy), against the mock servers. E3 throughout; P-321 for
 * the sending side: "try later" is never reported as sent, nor as refused for good.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createImapSmtpConnector, parseImapCursor } from '../../../src/agent-host/mail/connectors/imapSmtp';
import { mimeCodec } from '../../../src/agent-host/mail/mime/index';
import { SmtpClient } from '../../../src/agent-host/mail/smtp/client';
import { smtpDataEncode, stripBccHeader } from '../../../src/agent-host/mail/smtp/data';
import type { MailboxConnector, OutgoingMime, RawMailRef } from '../../../src/agent-host/mail/types';
import { startMockMail } from '../../fixtures/mockImapSmtp';
import type { MockMail, MockMailOptions } from '../../fixtures/mockImapSmtp';
import type { TestCertificate } from '../../fixtures/mockWeb';
import { depsFor, failure, kindOf, mailboxFor, never, PASSWORD, plainMessage, SMTP_HOST, testCertificate, USER } from './helpers';
import type { TestDeps } from './helpers';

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

function connect(m: MockMail): { connector: MailboxConnector; deps: TestDeps } {
  const deps = depsFor(m, cert.caFile);
  const connector = createImapSmtpConnector(mailboxFor(), deps);
  open.push(connector);
  return { connector, deps };
}

const SINCE = { sinceIso: '2026-11-01T00:00:00Z', max: 100 };
const lines = (m: MockMail, protocol: 'imap' | 'smtp'): string[] => m.commands.filter((c) => c.protocol === protocol).map((c) => c.line.replace(/^W\d+ /, ''));
const smtpTarget = { host: SMTP_HOST, port: 465, security: 'tls' as const };

const OUT: OutgoingMime = {
  from: { name: 'The Shop', address: USER },
  to: [{ name: 'Doe, John', address: 'John.Doe@Example.test' }],
  cc: [{ address: 'copy@example.test' }],
  bcc: [{ address: 'hidden@example.test' }],
  subject: 'Your order',
  text: 'Thank you.\n.\n..two dots\n. one dot and a space\nlast line',
  attachments: [],
  messageId: 'out-1@example.test',
  date: '2026-12-04T10:00:00Z',
};
const ENVELOPE = { from: USER, to: ['John.Doe@Example.test', 'copy@example.test', 'hidden@example.test'] };

describe('E3 SMTP: the bytes after DATA', () => {
  it('dot-stuffing: a line that starts with a dot gets a second one, and the message ends with a line holding one dot', () => {
    expect(smtpDataEncode(Buffer.from('a\r\n.\r\n..b\r\n.c\r\n')).toString()).toBe('a\r\n..\r\n...b\r\n..c\r\n.\r\n');
    expect(smtpDataEncode(Buffer.from('.first')).toString()).toBe('..first\r\n.\r\n');
    expect(smtpDataEncode(Buffer.from('')).toString()).toBe('.\r\n');
    expect(smtpDataEncode(Buffer.from('mid.dle\r\nx . y')).toString()).toBe('mid.dle\r\nx . y\r\n.\r\n');
  });

  it('line endings are made CR LF whatever came in: bare LF, bare CR, or a mix', () => {
    expect(smtpDataEncode(Buffer.from('a\nb\rc\r\nd\n\n.e')).toString()).toBe('a\r\nb\r\nc\r\nd\r\n\r\n..e\r\n.\r\n');
    // A bare line feed followed by ".\n" must not be able to end the message early (SMTP smuggling).
    const smuggled = smtpDataEncode(Buffer.from('body\n.\nMAIL FROM:<evil@example.test>\n'));
    expect(smuggled.toString()).toBe('body\r\n..\r\nMAIL FROM:<evil@example.test>\r\n.\r\n');
    expect(smuggled.toString().indexOf('\r\n.\r\n')).toBe(smuggled.length - 5);
  });

  it('bytes above ASCII and long inputs pass through unchanged', () => {
    const body = Buffer.concat([Buffer.from([0xff, 0x00, 0x80, 0x0a]), Buffer.alloc(100_000, 0x0a)]);
    const out = smtpDataEncode(body);
    expect(out.subarray(0, 5)).toEqual(Buffer.from([0xff, 0x00, 0x80, 0x0d, 0x0a]));
    expect(out.length).toBe(3 + 2 + 100_000 * 2 + 3);
  });

  it('a Bcc header is taken out of the header block only; every other byte stays', () => {
    const raw = Buffer.from('From: a@example.test\r\nBcc: hidden@example.test,\r\n\tsecond@example.test\r\nbCC: third@example.test\r\nSubject: x\r\n\r\nBcc: this line is body text\r\n');
    expect(Buffer.from(stripBccHeader(raw)).toString()).toBe('From: a@example.test\r\nSubject: x\r\n\r\nBcc: this line is body text\r\n');
    const clean = Buffer.from('From: a@example.test\r\nSubject: Bcc: not a header\r\n\r\nbody');
    expect(stripBccHeader(clean)).toBe(clean);
  });
});

describe('E3 SMTP: handing over a message', () => {
  it('signs in, names every recipient of the envelope (To, Cc and Bcc), and the server receives the message byte for byte', async () => {
    const m = await start();
    const { connector, deps } = connect(m);
    const raw = mimeCodec.compose(OUT);
    await connector.send(raw, ENVELOPE, {}, never);
    expect(lines(m, 'smtp')).toEqual([
      'EHLO [127.0.0.1]',
      expect.stringMatching(/^AUTH PLAIN /),
      `MAIL FROM:<${USER}>`,
      'RCPT TO:<John.Doe@Example.test>',
      'RCPT TO:<copy@example.test>',
      'RCPT TO:<hidden@example.test>',
      'DATA',
      'QUIT',
    ]);
    expect(m.delivered).toHaveLength(1);
    const delivered = m.delivered[0];
    expect(delivered?.from).toBe(USER);
    // X-05: the envelope carries each address exactly as given, capitals included.
    expect(delivered?.to).toEqual(ENVELOPE.to);
    // What arrived, with the dot-stuffing undone by the receiving side, is what was composed.
    expect(delivered?.raw.equals(Buffer.from(raw))).toBe(true);
    const back = mimeCodec.parse(delivered?.raw ?? new Uint8Array());
    expect(back.text).toBe(OUT.text + '\n');
    expect(back.bcc).toEqual([]);
    expect(delivered?.raw.toString('latin1')).not.toMatch(/hidden@example\.test|^bcc:/im);
    expect(deps.asked).toEqual(['send', 'send']);
    expect(m.credentials.filter((c) => c.protocol === 'smtp')).toEqual([{ protocol: 'smtp', mechanism: 'PLAIN', username: USER, secret: 'app-password', secure: true, ok: true }]);
  });

  it('the Bcc header is never written, even when the caller hands over a message that has one', async () => {
    const m = await start();
    const { connector } = connect(m);
    const raw = Buffer.from(`From: ${USER}\r\nTo: a@example.test\r\nBcc: hidden@example.test\r\nSubject: x\r\nMessage-ID: <b-1@example.test>\r\n\r\nbody\r\n`);
    await connector.send(raw, { from: USER, to: ['a@example.test', 'hidden@example.test'] }, {}, never);
    expect(m.delivered[0]?.to).toEqual(['a@example.test', 'hidden@example.test']);
    expect(m.delivered[0]?.raw.toString()).toBe(`From: ${USER}\r\nTo: a@example.test\r\nSubject: x\r\nMessage-ID: <b-1@example.test>\r\n\r\nbody\r\n`);
    // The copy kept in Sent does not show the hidden recipient either.
    expect(m.appended[0]?.raw.toString()).not.toContain('hidden@example.test');
  });

  it('a refused recipient delivers nothing: the transaction is reset before any message data, and no sent copy is filed', async () => {
    const m = await start({ smtp: { rejectRecipients: ['copy@example.test'] } });
    const { connector } = connect(m);
    const err = await failure(connector.send(mimeCodec.compose(OUT), ENVELOPE, {}, never));
    expect(kindOf(err)).toBe('protocol');
    expect((err as Error).message).toContain('copy@example.test');
    expect((err as Error).message).toMatch(/not sent to anyone/);
    expect(m.delivered).toEqual([]);
    const said = lines(m, 'smtp');
    expect(said).not.toContain('DATA');
    expect(said.slice(said.indexOf('RCPT TO:<copy@example.test>') + 1)).toEqual(['RSET']);
    expect(said).not.toContain('RCPT TO:<hidden@example.test>');
    expect(m.appended).toEqual([]);
    expect(m.connections.imap).toBe(0);
  });

  it('uses AUTH LOGIN when PLAIN is not offered', async () => {
    const m = await start({ smtp: { auth: ['LOGIN'] } });
    const client = await SmtpClient.open(smtpTarget, PASSWORD, USER, depsFor(m, cert.caFile), never);
    await client.quit();
    expect(m.credentials).toEqual([{ protocol: 'smtp', mechanism: 'LOGIN', username: USER, secret: 'app-password', secure: true, ok: true }]);
  });

  it('a server offering no sign-in this app knows, or refusing the password, is "auth" and receives no message', async () => {
    const none = await startMockMail({ certificate: cert, smtp: { auth: [] } });
    try {
      expect(kindOf(await failure(SmtpClient.open(smtpTarget, PASSWORD, USER, depsFor(none, cert.caFile), never)))).toBe('auth');
      expect(none.credentials).toEqual([]);
    } finally {
      await none.close();
    }
    const m = await start();
    const err = await failure(SmtpClient.open(smtpTarget, { kind: 'password', username: USER, password: 'wrong-one' }, USER, depsFor(m, cert.caFile), never));
    expect(kindOf(err)).toBe('auth');
    expect((err as Error).message).not.toMatch(/wrong-one|Sign-in failed/);
  });

  it('an address that could change the command (angle bracket, space, line break) is refused before anything is said', async () => {
    const m = await start();
    const client = await SmtpClient.open(smtpTarget, PASSWORD, USER, depsFor(m, cert.caFile), never);
    const before = lines(m, 'smtp').length;
    for (const bad of ['a@example.test> SIZE=1', 'a@example.test\r\nRCPT TO:<evil@example.test>', 'a b@example.test', 'no-at-sign', '<a@example.test>']) {
      expect(kindOf(await failure(client.sendMail(USER, ['ok@example.test', bad], Buffer.from('x'))))).toBe('protocol');
      expect(kindOf(await failure(client.sendMail(bad, ['ok@example.test'], Buffer.from('x'))))).toBe('protocol');
    }
    expect(kindOf(await failure(client.sendMail(USER, [], Buffer.from('x'))))).toBe('protocol');
    expect(lines(m, 'smtp').length).toBe(before);
    expect(m.delivered).toEqual([]);
    await client.quit();
  });

  it('a message larger than the server says it takes is refused here, with nothing sent', async () => {
    const m = await start({ smtp: { sizeLimit: 500 } });
    const client = await SmtpClient.open(smtpTarget, PASSWORD, USER, depsFor(m, cert.caFile), never);
    expect(kindOf(await failure(client.sendMail(USER, ['a@example.test'], Buffer.alloc(501, 0x61))))).toBe('protocol');
    expect(lines(m, 'smtp').some((line) => line.startsWith('MAIL FROM'))).toBe(false);
    await client.sendMail(USER, ['a@example.test'], Buffer.from('Subject: small\r\n\r\nok\r\n'));
    expect(lines(m, 'smtp')).toContain(`MAIL FROM:<${USER}> SIZE=22`);
    await client.quit();
  });

  it('P-321: a server that says "try later" is "rate-limit", one that drops the connection is "unavailable"; neither counts as sent', async () => {
    const m = await start();
    const { connector } = connect(m);
    m.fault.smtp = 'throttle';
    const throttled = await failure(connector.send(mimeCodec.compose(OUT), ENVELOPE, {}, never));
    expect(kindOf(throttled)).toBe('rate-limit');
    expect((throttled as Error).message).not.toContain('Too many messages');
    m.fault.smtp = 'drop-at-data';
    expect(kindOf(await failure(connector.send(mimeCodec.compose(OUT), ENVELOPE, {}, never)))).toBe('unavailable');
    expect(m.delivered).toEqual([]);
    expect(m.appended).toEqual([]);
  });
});

describe('E3: the sent copy', () => {
  it('after SMTP accepts the message, a copy is appended to the Sent folder, marked read', async () => {
    const m = await start();
    const { connector } = connect(m);
    const raw = mimeCodec.compose(OUT);
    const result = await connector.send(raw, ENVELOPE, {}, never);
    expect(m.appended).toHaveLength(1);
    expect(m.appended[0]?.folder).toBe('Sent');
    expect(m.appended[0]?.flags).toEqual(['\\Seen']);
    expect(m.appended[0]?.raw.equals(Buffer.from(raw))).toBe(true);
    expect(result.id).toMatch(/^\d+:1$/);
    // N6: with the place, the folder it is in: together they are what later tells this copy from any other message.
    expect(result.folder).toBe('Sent');
    expect(connector.capabilities()).toMatchObject({ savesSentCopy: true, serverDrafts: true, folders: true, threads: false });
  });

  it('finds the Sent folder by name on a server without SPECIAL-USE', async () => {
    const m = await start({ imap: { specialUse: false, folders: [{ name: 'INBOX' }, { name: 'Sent Items' }, { name: 'Drafts' }] } });
    const { connector } = connect(m);
    await connector.send(mimeCodec.compose(OUT), ENVELOPE, {}, never);
    expect(m.appended.map((a) => a.folder)).toEqual(['Sent Items']);
  });

  it('a server with no Sent folder, or one that fails while filing the copy, still reports the message as sent (it was)', async () => {
    const none = await startMockMail({ certificate: cert, imap: { folders: [{ name: 'INBOX' }] } });
    try {
      const connector = createImapSmtpConnector(mailboxFor(), depsFor(none, cert.caFile));
      await expect(connector.send(mimeCodec.compose(OUT), ENVELOPE, {}, never)).resolves.toEqual({});
      expect(none.delivered).toHaveLength(1);
      expect(none.appended).toEqual([]);
      await connector.close();
    } finally {
      await none.close();
    }
    const m = await start();
    const { connector, deps } = connect(m);
    m.fault = { imap: 'unavailable', imapCommand: 'APPEND' };
    await expect(connector.send(mimeCodec.compose(OUT), ENVELOPE, {}, never)).resolves.toEqual({});
    expect(m.delivered).toHaveLength(1);
    expect(deps.logged.join('\n')).toContain('could not be saved');
    expect(deps.logged.join('\n')).not.toMatch(/app-password|Thank you/);
  });
});

describe('E3 IMAP: flags, labels, moves and drafts', () => {
  async function seeded(options: Partial<MockMailOptions> = {}): Promise<{ m: MockMail; connector: MailboxConnector; refs: RawMailRef[]; validity: number }> {
    const m = await start(options);
    for (let n = 1; n <= 3; n += 1) m.addMessage('INBOX', plainMessage(n), { date: new Date(`2026-12-0${n}T10:00:00Z`) });
    const { connector } = connect(m);
    const synced = await connector.sync(null, SINCE, never);
    return { m, connector, refs: [...synced.added].reverse(), validity: parseImapCursor(synced.cursor)?.uidValidity ?? 0 };
  }

  it('marks read and unread with UID STORE of \\Seen, touching only that message', async () => {
    const { m, connector, refs } = await seeded();
    await connector.modify(refs[1] as RawMailRef, { markRead: true }, never);
    expect(m.messages('INBOX').map((message) => message.flags.has('\\Seen'))).toEqual([false, true, false]);
    expect(lines(m, 'imap')).toContain('UID STORE 2 +FLAGS.SILENT (\\Seen)');
    expect((await connector.fetchRaw(refs[1] as RawMailRef, never)).unread).toBe(false);
    await connector.modify(refs[1] as RawMailRef, { markRead: false }, never);
    expect(m.messages('INBOX')[1]?.flags.has('\\Seen')).toBe(false);
  });

  it('labels are keywords when PERMANENTFLAGS allows new ones', async () => {
    const { m, connector, refs } = await seeded();
    expect(connector.capabilities().labels).toBe(true);
    await connector.modify(refs[0] as RawMailRef, { addLabels: ['Invoices', 'to-do'] }, never);
    expect([...(m.messages('INBOX')[0]?.flags ?? [])]).toEqual(['Invoices', 'to-do']);
    expect((await connector.fetchRaw(refs[0] as RawMailRef, never)).labels).toEqual(['Invoices', 'to-do']);
    await connector.modify(refs[0] as RawMailRef, { removeLabels: ['Invoices'] }, never);
    expect([...(m.messages('INBOX')[0]?.flags ?? [])]).toEqual(['to-do']);
  });

  it('labels are refused, with nothing changed, when the server cannot store keywords or the label could alter the command', async () => {
    const { m, connector, refs } = await seeded({ imap: { keywords: false } });
    expect(connector.capabilities().labels).toBe(false);
    expect(kindOf(await failure(connector.modify(refs[0] as RawMailRef, { addLabels: ['Invoices'], markRead: true }, never)))).toBe('protocol');
    expect(m.messages('INBOX')[0]?.flags.size).toBe(0);
    expect(lines(m, 'imap').some((line) => line.includes('STORE'))).toBe(false);

    const second = await seeded();
    for (const label of ['two words', '\\Deleted', 'x) W9 LOGOUT', 'a\r\nb', '']) {
      expect(kindOf(await failure(second.connector.modify(second.refs[0] as RawMailRef, { addLabels: [label] }, never)))).toBe('protocol');
    }
    expect(lines(second.m, 'imap').some((line) => line.includes('STORE'))).toBe(false);
  });

  it('moves with UID MOVE to the folder the server marks as Archive, Trash or Junk', async () => {
    const { m, connector, refs } = await seeded();
    await connector.modify(refs[0] as RawMailRef, { moveTo: 'archive' }, never);
    await connector.modify(refs[1] as RawMailRef, { moveTo: 'trash' }, never);
    await connector.modify(refs[2] as RawMailRef, { moveTo: 'junk' }, never);
    expect(m.messages('INBOX')).toHaveLength(0);
    expect([m.messages('Archive').length, m.messages('Trash').length, m.messages('Junk').length]).toEqual([1, 1, 1]);
    expect(lines(m, 'imap').filter((line) => line.startsWith('UID MOVE'))).toEqual(['UID MOVE 1 Archive', 'UID MOVE 2 Trash', 'UID MOVE 3 Junk']);
    expect(lines(m, 'imap').some((line) => /EXPUNGE|COPY/.test(line))).toBe(false);
  });

  it('MOVE fallback: without MOVE it copies, marks \\Deleted and removes exactly that message with UID EXPUNGE', async () => {
    const { m, connector, refs } = await seeded({ imap: { move: false } });
    // Someone else has a message marked for deletion in the same folder; it must survive.
    m.messages('INBOX')[2]?.flags.add('\\Deleted');
    await connector.modify(refs[0] as RawMailRef, { moveTo: 'archive' }, never);
    const said = lines(m, 'imap');
    expect(said.slice(said.indexOf('UID COPY 1 Archive'))).toEqual(['UID COPY 1 Archive', 'UID STORE 1 +FLAGS.SILENT (\\Deleted)', 'UID EXPUNGE 1']);
    expect(said.some((line) => line.startsWith('UID MOVE'))).toBe(false);
    expect(m.messages('INBOX').map((message) => message.uid)).toEqual([2, 3]);
    expect(m.messages('Archive')).toHaveLength(1);
    expect(m.messages('Archive')[0]?.raw.toString()).toBe(plainMessage(1));
  });

  it('MOVE fallback without UIDPLUS: the message is copied and left marked as deleted; a plain EXPUNGE is never sent', async () => {
    const { m, connector, refs } = await seeded({ imap: { move: false, uidplus: false } });
    await connector.modify(refs[0] as RawMailRef, { moveTo: 'trash' }, never);
    expect(lines(m, 'imap').some((line) => line.includes('EXPUNGE'))).toBe(false);
    expect(m.messages('Trash')).toHaveLength(1);
    expect(m.messages('INBOX')[0]?.flags.has('\\Deleted')).toBe(true);
  });

  it('moving to a named folder needs that folder to exist; a missing one is "not-found" and nothing moves', async () => {
    const { m, connector, refs } = await seeded({ imap: { folders: [{ name: 'INBOX' }, { name: 'Clients/Acme Ltd' }] } });
    expect(kindOf(await failure(connector.modify(refs[0] as RawMailRef, { moveTo: 'archive' }, never)))).toBe('not-found');
    expect(kindOf(await failure(connector.modify(refs[0] as RawMailRef, { moveTo: 'Nowhere' }, never)))).toBe('not-found');
    expect(m.messages('INBOX')).toHaveLength(3);
    await connector.modify(refs[0] as RawMailRef, { moveTo: 'clients/acme ltd' }, never);
    expect(m.messages('Clients/Acme Ltd')).toHaveLength(1);
    expect(lines(m, 'imap')).toContain('UID MOVE 1 "Clients/Acme Ltd"');
    await connector.modify(refs[1] as RawMailRef, { moveTo: 'inbox' }, never);
    expect(m.messages('INBOX')).toHaveLength(2);
  });

  it('saves a draft with APPEND to Drafts flagged \\Draft, byte for byte, and replaces the earlier version', async () => {
    const m = await start();
    const { connector } = connect(m);
    const v1 = mimeCodec.compose({ ...OUT, messageId: 'draft-1@example.test' });
    const first = await connector.saveDraft(v1, undefined, never);
    expect(m.appended).toHaveLength(1);
    expect(m.appended[0]?.folder).toBe('Drafts');
    expect(m.appended[0]?.flags).toContain('\\Draft');
    expect(m.appended[0]?.raw.equals(Buffer.from(v1))).toBe(true);
    expect(first.draftId).toMatch(/^\d+:1$/);

    const v2 = mimeCodec.compose({ ...OUT, subject: 'Your order (corrected)', messageId: 'draft-2@example.test' });
    const second = await connector.saveDraft(v2, first.draftId, never);
    expect(second.draftId).toMatch(/^\d+:2$/);
    expect(m.messages('Drafts').map((message) => mimeCodec.parse(message.raw).subject)).toEqual(['Your order (corrected)']);

    await connector.deleteDraft(second.draftId, never);
    expect(m.messages('Drafts')).toEqual([]);
    // Deleting what is not there is not an error.
    await connector.deleteDraft(second.draftId, never);
    await connector.deleteDraft('nonsense', never);
    expect(m.delivered).toEqual([]);
  });

  it('on a server without UIDPLUS the saved draft is found again by its Message-ID', async () => {
    const m = await start({ imap: { uidplus: false } });
    const { connector } = connect(m);
    m.addMessage('Drafts', plainMessage(50));
    const saved = await connector.saveDraft(mimeCodec.compose({ ...OUT, messageId: 'draft-9@example.test' }), undefined, never);
    expect(saved.draftId).toMatch(/^\d+:2$/);
    expect(lines(m, 'imap')).toContain('UID SEARCH HEADER Message-ID <draft-9@example.test>');
  });

  it('a mailbox without a Drafts folder says so instead of putting the draft somewhere else', async () => {
    const m = await start({ imap: { folders: [{ name: 'INBOX' }] } });
    const { connector } = connect(m);
    expect(kindOf(await failure(connector.saveDraft(Buffer.from(plainMessage(1)), undefined, never)))).toBe('not-found');
    expect(m.appended).toEqual([]);
  });
});
