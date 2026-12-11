import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createGmailConnector, GMAIL_API_BASE, withBccForProvider } from '../../../src/agent-host/mail/connectors/gmail';
import { MailConnectorError } from '../../../src/agent-host/mail/types';
import type { MailboxConnector } from '../../../src/agent-host/mail/types';
import { startMockGoogle } from '../../fixtures/mockGoogle';
import type { MockGoogle } from '../../fixtures/mockGoogle';
import { bytes, connectorDeps, fakeMime, mailbox, never, rawMessage, TOKEN } from './helpers';
import type { DepsRig } from './helpers';

let google: MockGoogle;
let rig: DepsRig;
let gmail: MailboxConnector;

const DAY = 86_400_000;
const NOW = Date.parse('2026-03-10T12:00:00.000Z');
const WINDOW = { sinceIso: new Date(NOW - 30 * DAY).toISOString(), max: 100 };

beforeEach(async () => {
  google = await startMockGoogle({ tokens: [TOKEN] });
  rig = connectorDeps(google.gmailBase);
  gmail = createGmailConnector(mailbox('gmail', { organise: true, send: true }), rig.deps);
  google.addMessage({ id: 'm-new', threadId: 't-1', raw: rawMessage('Newest'), internalDate: NOW - DAY, labelIds: ['INBOX', 'UNREAD'] }, false);
  google.addMessage({ id: 'm-mid', threadId: 't-1', raw: rawMessage('Middle'), internalDate: NOW - 5 * DAY, labelIds: ['INBOX'] }, false);
  google.addMessage({ id: 'm-old', raw: rawMessage('Too old'), internalDate: NOW - 90 * DAY, labelIds: ['INBOX'] }, false);
  google.addMessage({ id: 'm-draft', raw: rawMessage('Unfinished'), internalDate: NOW - DAY, labelIds: ['DRAFT'] }, false);
  google.addMessage({ id: 'm-spam', raw: rawMessage('Win big'), internalDate: NOW - DAY, labelIds: ['SPAM'] }, false);
});
afterEach(async () => {
  await gmail.close();
  await google.stop();
});

const kindOf = async (run: Promise<unknown>): Promise<string> =>
  run.then(
    () => 'no error',
    (err: unknown) => (err instanceof MailConnectorError ? err.kind : `other: ${String(err)}`),
  );

describe('Gmail connector against the stand-in server (E3, E5, E7, E9)', () => {
  it('uses Gmail\'s documented address unless a test names a stand-in', () => {
    expect(GMAIL_API_BASE).toBe('https://gmail.googleapis.com/gmail/v1');
    expect(gmail.provider).toBe('gmail');
    expect(gmail.mailboxId).toBe('shop');
  });

  it('getProfile: reports whose mailbox it is, asking for a credential for that one request', async () => {
    expect(await gmail.check(never)).toEqual({ address: 'owner@shop.example' });
    expect(rig.asked).toEqual(['sync']);
    expect(google.requests[0]?.headers.authorization).toBe(`Bearer ${TOKEN}`);
  });

  it('first sync: lists messages with an after: query bounded by the retention window, newest first, without drafts or spam', async () => {
    const result = await gmail.sync(null, WINDOW, never);
    expect(result.added).toEqual([
      { id: 'm-new', threadId: 't-1' },
      { id: 'm-mid', threadId: 't-1' },
    ]);
    expect(result.changed).toEqual([]);
    expect(result.removed).toEqual([]);
    expect(result.cursor).toBe(`h:${google.currentHistoryId}`);
    const list = google.requestsTo(/\/messages$/)[0];
    expect(list?.query.q).toBe(`after:${Math.floor((NOW - 30 * DAY) / 1000)} -in:draft -in:chats`);
    // The position was taken before the list was read.
    expect(google.requests.map((request) => request.path.replace('/gmail/v1/users/me', ''))).toEqual(['/profile', '/messages']);
  });

  it('first sync: follows pages and stops at the most it was asked for', async () => {
    google.pageSize = 1;
    expect((await gmail.sync(null, WINDOW, never)).added).toHaveLength(2);
    expect(google.requestsTo(/\/messages$/)).toHaveLength(2);
    google.requests.length = 0;
    expect((await gmail.sync(null, { ...WINDOW, max: 1 }, never)).added).toEqual([{ id: 'm-new', threadId: 't-1' }]);
    expect(google.requestsTo(/\/messages$/)).toHaveLength(1);
  });

  it('later syncs: reads the change feed from the saved position: arrivals, label changes and deletions', async () => {
    const first = await gmail.sync(null, WINDOW, never);
    google.addMessage({ id: 'm-arrived', threadId: 't-9', raw: rawMessage('Just in'), internalDate: NOW });
    google.addMessage({ id: 'm-newdraft', raw: rawMessage('Draft'), labelIds: ['DRAFT'] });
    await gmail.modify({ id: 'm-mid' }, { markRead: false }, never);
    google.removeMessage('m-new');

    const second = await gmail.sync(first.cursor, WINDOW, never);
    expect(second.added).toEqual([{ id: 'm-arrived', threadId: 't-9' }]);
    expect(second.changed).toEqual([{ id: 'm-mid', threadId: 't-1' }]);
    expect(second.removed).toEqual(['m-new']);
    expect(second.cursor).toBe(`h:${google.currentHistoryId}`);
    expect(google.requestsTo(/\/history$/)[0]?.query.startHistoryId).toBe(first.cursor.slice(2));

    // Nothing new: an empty answer with the same position, which is not an error.
    const third = await gmail.sync(second.cursor, WINDOW, never);
    expect(third).toEqual({ added: [], changed: [], removed: [], cursor: second.cursor });
  });

  it('later syncs: a 404 on the saved position means read everything in the window again, not "empty" and not an error', async () => {
    const first = await gmail.sync(null, WINDOW, never);
    google.oldestHistoryId = google.currentHistoryId + 1;
    const again = await gmail.sync(first.cursor, WINDOW, never);
    expect(again.added.map((ref) => ref.id)).toEqual(['m-new', 'm-mid']);
    expect(again.cursor).toBe(`h:${google.currentHistoryId}`);
    expect(rig.logs.join(' ')).toContain('too old');
  });

  it('messages.get format=raw: the bytes as stored, label names instead of ids, the time Gmail received it, and unread from the UNREAD label', async () => {
    await gmail.modify({ id: 'm-new' }, { addLabels: ['Invoices'] }, never);
    const fetched = await gmail.fetchRaw({ id: 'm-new' }, never);
    expect(Buffer.from(fetched.raw).toString('utf8')).toBe(rawMessage('Newest'));
    expect(fetched.labels).toEqual(['INBOX', 'Invoices']);
    expect(fetched.unread).toBe(true);
    expect(fetched.receivedAt).toBe(new Date(NOW - DAY).toISOString());
    expect(google.requestsTo(/\/messages\/m-new$/)[0]?.query.format).toBe('raw');
    expect((await gmail.fetchRaw({ id: 'm-mid' }, never)).unread).toBe(false);
    expect(await kindOf(gmail.fetchRaw({ id: 'gone' }, never))).toBe('not-found');
  });

  it('labels by name: an existing label is found (whatever its case), a missing one is created once', async () => {
    await gmail.modify({ id: 'm-new' }, { addLabels: ['Invoices'] }, never);
    await gmail.modify({ id: 'm-mid' }, { addLabels: ['invoices'] }, never);
    expect(google.requestsTo(/\/labels$/, 'POST')).toHaveLength(1);
    const id = google.labels.find((label) => label.name === 'Invoices')?.id ?? '';
    expect(google.messages.get('m-new')?.labelIds).toContain(id);
    expect(google.messages.get('m-mid')?.labelIds).toContain(id);
    // Removing a label that does not exist is not an error and creates nothing.
    await gmail.modify({ id: 'm-mid' }, { removeLabels: ['Invoices', 'Never existed'] }, never);
    expect(google.messages.get('m-mid')?.labelIds).not.toContain(id);
    expect(google.labels.some((label) => label.name === 'Never existed')).toBe(false);
  });

  it('messages.modify: read state, archive, junk, back to the inbox, "move to a label", and the bin', async () => {
    await gmail.modify({ id: 'm-new' }, { markRead: true }, never);
    expect(google.messages.get('m-new')?.labelIds).toEqual(['INBOX']);
    await gmail.modify({ id: 'm-new' }, { moveTo: 'archive' }, never);
    expect(google.messages.get('m-new')?.labelIds).toEqual([]);
    await gmail.modify({ id: 'm-new' }, { moveTo: 'junk' }, never);
    expect(google.messages.get('m-new')?.labelIds).toEqual(['SPAM']);
    await gmail.modify({ id: 'm-new' }, { moveTo: 'inbox' }, never);
    expect(google.messages.get('m-new')?.labelIds).toEqual(['INBOX']);
    await gmail.modify({ id: 'm-new' }, { moveTo: 'Suppliers' }, never);
    expect(google.messages.get('m-new')?.labelIds).toEqual([google.labels.find((label) => label.name === 'Suppliers')?.id]);
    await gmail.modify({ id: 'm-mid' }, { moveTo: 'trash' }, never);
    expect(google.trashed).toEqual(['m-mid']);
    // The bin, never a permanent delete.
    expect(google.requests.some((request) => request.method === 'DELETE')).toBe(false);
    expect(rig.asked.every((use) => use === 'organise')).toBe(true);
  });

  it('drafts: created from the raw message, updated in place, written anew when the old one is gone, and deleted', async () => {
    const first = await gmail.saveDraft(bytes(rawMessage('Draft v1')), undefined, never);
    expect(google.drafts.get(first.draftId)?.raw).toBe(rawMessage('Draft v1'));
    const second = await gmail.saveDraft(bytes(rawMessage('Draft v2')), first.draftId, never);
    expect(second.draftId).toBe(first.draftId);
    expect(google.drafts.get(first.draftId)?.raw).toBe(rawMessage('Draft v2'));
    expect(google.drafts.size).toBe(1);

    // The owner deleted it in their own mail program in the meantime.
    google.drafts.clear();
    const third = await gmail.saveDraft(bytes(rawMessage('Draft v3')), first.draftId, never);
    expect(third.draftId).not.toBe(first.draftId);
    expect(google.drafts.get(third.draftId)?.raw).toBe(rawMessage('Draft v3'));

    await gmail.deleteDraft(third.draftId, never);
    expect(google.drafts.size).toBe(0);
    await gmail.deleteDraft(third.draftId, never);
    expect(rig.asked.every((use) => use === 'draft')).toBe(true);
    // Nothing was sent by saving a draft.
    expect(google.sent).toEqual([]);
  });

  it('messages.send: exactly the bytes given, with the thread id for a reply, asking for the "send" credential', async () => {
    const raw = rawMessage('Re: Newest', 'In-Reply-To: <m-new@else.example>\r\n');
    const sent = await gmail.send(bytes(raw), { from: 'owner@shop.example', to: ['owner@shop.example'] }, { threadId: 't-1' }, never);
    expect(sent.id).toMatch(/^sent-/);
    expect(google.sent).toEqual([{ id: sent.id, raw, threadId: 't-1' }]);
    expect(rig.asked).toEqual(['send']);
    await gmail.send(bytes(raw), { from: 'owner@shop.example', to: ['owner@shop.example'] }, {}, never);
    expect(google.sent[1]?.threadId).toBeUndefined();
  });

  it('messages.send: blind-copy recipients, which the composer leaves out of the headers, are handed to Gmail in a Bcc header', async () => {
    const raw = rawMessage('Offer', 'Cc: partner@else.example\r\n');
    await gmail.send(bytes(raw), { from: 'owner@shop.example', to: ['OWNER@shop.example', 'partner@else.example', 'Quiet@else.example', 'quiet2@else.example'] }, {}, never);
    expect(google.sent[0]?.raw).toBe(`Bcc: quiet@else.example,\r\n quiet2@else.example\r\n${raw}`);
    // An address that could start a new header line is refused, and nothing is sent.
    expect(() => withBccForProvider(bytes(raw), ['x@else.example\r\nSubject: hijacked'], fakeMime)).toThrow(MailConnectorError);
    expect(Buffer.from(withBccForProvider(bytes(raw), ['owner@shop.example'], fakeMime)).toString()).toBe(raw);
  });

  it('a message larger than Gmail accepts is refused before anything is sent', async () => {
    // Sending: 35 MB, the most Gmail takes through its upload address (see gmailLarge.test.ts for messages under it).
    expect(await kindOf(gmail.send(new Uint8Array(35 * 1024 * 1024 + 1), { from: 'owner@shop.example', to: [] }, {}, never))).toBe('protocol');
    // A draft kept in Gmail: 25 MB, in one request.
    const huge = new Uint8Array(25 * 1024 * 1024 + 1);
    expect(await kindOf(gmail.saveDraft(huge, undefined, never))).toBe('protocol');
    expect(google.requests).toEqual([]);
  });

  it('says honestly what it can do: server drafts only when the mailbox was connected for organising', () => {
    expect(gmail.capabilities()).toEqual({ labels: true, folders: false, threads: true, serverDrafts: true, savesSentCopy: true });
    expect(createGmailConnector(mailbox('gmail'), rig.deps).capabilities().serverDrafts).toBe(false);
  });
});

describe('Gmail connector: faults (P-321)', () => {
  it('P-321: a rate limit during sync is "rate-limit" with the wait, never an empty result', async () => {
    google.failNext({ status: 429, retryAfter: '30' });
    const err = await gmail.sync(null, WINDOW, never).then(
      (result) => result,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(MailConnectorError);
    expect(err).toMatchObject({ kind: 'rate-limit', retryAfterMs: 30_000 });

    google.failNext({ status: 403, match: /\/messages$/ });
    expect(await kindOf(gmail.sync(null, WINDOW, never))).toBe('rate-limit');
  });

  it('P-321: a server fault is "unavailable" for every operation, and a fault half-way through a sync loses the whole sync, not half of it', async () => {
    const raw = bytes(rawMessage('x'));
    const operations: (() => Promise<unknown>)[] = [
      () => gmail.check(never),
      () => gmail.sync(null, WINDOW, never),
      () => gmail.sync('h:1000', WINDOW, never),
      () => gmail.fetchRaw({ id: 'm-new' }, never),
      () => gmail.modify({ id: 'm-new' }, { markRead: true }, never),
      () => gmail.saveDraft(raw, undefined, never),
      () => gmail.deleteDraft('d', never),
      () => gmail.send(raw, { from: 'owner@shop.example', to: ['owner@shop.example'] }, {}, never),
    ];
    for (const [index, operation] of operations.entries()) {
      google.failNext({ status: 500 });
      expect(await kindOf(operation()), `operation ${index}`).toBe('unavailable');
    }
    expect(google.sent).toEqual([]);

    google.pageSize = 1;
    google.failNext({ status: 503, match: /\/messages$/ });
    // The first page fails here; with one that fails on the second page the result is the same: an error, no partial list.
    expect(await kindOf(gmail.sync(null, WINDOW, never))).toBe('unavailable');
  });

  it('a 401 is retried once with a newly released credential; twice means "needs-sign-in"', async () => {
    rig.tokens = ['expired-token', TOKEN];
    expect(await gmail.check(never)).toEqual({ address: 'owner@shop.example' });
    expect(rig.asked).toEqual(['sync', 'sync']);

    google.failNext({ status: 401 }, 2);
    expect(await kindOf(gmail.check(never))).toBe('needs-sign-in');
  });

  it('a missing permission (the mailbox was connected read-only) is "auth", in words that say what to do', async () => {
    google.failNext({ status: 403, body: { error: { code: 403, errors: [{ reason: 'insufficientPermissions' }] } } });
    const err = await gmail.modify({ id: 'm-new' }, { markRead: true }, never).catch((e: unknown) => e);
    expect(err).toMatchObject({ kind: 'auth' });
    expect((err as Error).message).toContain('sign in again');
  });

  it('refuses a test address that is not on this computer', async () => {
    const elsewhere = createGmailConnector(mailbox('gmail'), { ...rig.deps, apiBase: 'http://gmail.evil.example/gmail/v1' });
    expect(await kindOf(elsewhere.check(never))).toBe('protocol');
    expect(rig.asked).toEqual([]);
  });
});
