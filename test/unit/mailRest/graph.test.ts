import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createGraphConnector, GRAPH_API_BASE } from '../../../src/agent-host/mail/connectors/graph';
import { MailConnectorError } from '../../../src/agent-host/mail/types';
import type { MailboxConnector } from '../../../src/agent-host/mail/types';
import { startMockGraph } from '../../fixtures/mockGraph';
import type { MockGraph } from '../../fixtures/mockGraph';
import { bytes, connectorDeps, mailbox, never, rawMessage, TOKEN } from './helpers';
import type { DepsRig } from './helpers';

let graph: MockGraph;
let rig: DepsRig;
let outlook: MailboxConnector;

const DAY = 86_400_000;
const NOW = Date.parse('2026-03-10T12:00:00.000Z');
const WINDOW = { sinceIso: new Date(NOW - 30 * DAY).toISOString(), max: 100 };

beforeEach(async () => {
  graph = await startMockGraph({ tokens: [TOKEN] });
  rig = connectorDeps(graph.base);
  outlook = createGraphConnector(mailbox('microsoft', { organise: true, send: true }), rig.deps);
  graph.addMessage({ id: 'AAA=', conversationId: 'c-1', raw: rawMessage('Newest'), receivedDateTime: new Date(NOW - DAY).toISOString() });
  graph.addMessage({ id: 'BBB=', conversationId: 'c-1', raw: rawMessage('Middle'), receivedDateTime: new Date(NOW - 5 * DAY).toISOString(), isRead: true, categories: ['Blue'] });
  graph.addMessage({ id: 'OLD=', raw: rawMessage('Too old'), receivedDateTime: new Date(NOW - 90 * DAY).toISOString() });
});
afterEach(async () => {
  await outlook.close();
  await graph.stop();
});

const kindOf = async (run: Promise<unknown>): Promise<string> =>
  run.then(
    () => 'no error',
    (err: unknown) => (err instanceof MailConnectorError ? err.kind : `other: ${String(err)}`),
  );

describe('Microsoft Graph connector against the stand-in server (E3, E5, E7, E9)', () => {
  it('uses Graph\'s documented address unless a test names a stand-in', () => {
    expect(GRAPH_API_BASE).toBe('https://graph.microsoft.com/v1.0');
    expect(outlook.provider).toBe('microsoft');
  });

  it('/me: reports whose mailbox it is: mail, or the sign-in name when there is none', async () => {
    expect(await outlook.check(never)).toEqual({ address: 'owner@shop.example' });
    graph.mail = null;
    graph.userPrincipalName = 'Sign.In@Shop.Example';
    expect(await outlook.check(never)).toEqual({ address: 'sign.in@shop.example' });
    expect(rig.asked).toEqual(['sync', 'sync']);
  });

  it('first sync: the inbox change feed from the start of the retention window, with ids that survive a move', async () => {
    const result = await outlook.sync(null, WINDOW, never);
    expect(result.added).toEqual([
      { id: 'AAA=', folder: 'inbox', threadId: 'c-1' },
      { id: 'BBB=', folder: 'inbox', threadId: 'c-1' },
    ]);
    expect(result.removed).toEqual([]);
    expect(result.cursor).toContain('/me/mailFolders/inbox/messages/delta?$deltatoken=');
    const first = graph.requests[0];
    expect(first?.path).toBe('/v1.0/me/mailFolders/inbox/messages/delta');
    expect(first?.query.$filter).toBe(`receivedDateTime ge ${new Date(NOW - 30 * DAY).toISOString().replace('.000Z', 'Z')}`);
    expect(first?.headers.prefer).toBe('IdType="ImmutableId"');
  });

  it('first sync: follows next-page links and ends on the delta link', async () => {
    graph.pageSize = 1;
    const result = await outlook.sync(null, WINDOW, never);
    expect(result.added.map((ref) => ref.id)).toEqual(['AAA=', 'BBB=']);
    expect(graph.requestsTo(/delta$/)).toHaveLength(2);
    expect(graph.requestsTo(/delta$/)[1]?.query.$skiptoken).toBe('1');
  });

  it('later syncs: the delta link is the cursor: arrivals and changes come back as added, deletions as removed', async () => {
    const first = await outlook.sync(null, WINDOW, never);
    graph.addMessage({ id: 'CCC=', conversationId: 'c-2', raw: rawMessage('Just in') });
    await outlook.modify({ id: 'BBB=' }, { markRead: false }, never);
    graph.removeMessage('AAA=');

    const second = await outlook.sync(first.cursor, WINDOW, never);
    expect(second.added.map((ref) => ref.id).sort()).toEqual(['BBB=', 'CCC=']);
    expect(second.removed).toEqual(['AAA=']);
    expect(second.cursor).not.toBe(first.cursor);

    const third = await outlook.sync(second.cursor, WINDOW, never);
    expect(third).toEqual({ added: [], changed: [], removed: [], cursor: second.cursor });
  });

  it('later syncs: a forgotten position (410) means read the window again, not "empty" and not an error', async () => {
    const first = await outlook.sync(null, WINDOW, never);
    graph.oldestDeltaToken = 1000;
    const again = await outlook.sync(first.cursor, WINDOW, never);
    expect(again.added.map((ref) => ref.id)).toEqual(['AAA=', 'BBB=']);
    expect(rig.logs.join(' ')).toContain('no longer valid');
  });

  it('a saved cursor that points outside the API is refused before any token is sent', async () => {
    expect(await kindOf(outlook.sync('https://graph.evil.example/v1.0/me/mailFolders/inbox/messages/delta?$deltatoken=1', WINDOW, never))).toBe('protocol');
    expect(rig.asked).toEqual([]);
    expect(graph.requests).toEqual([]);
  });

  it('/messages/{id}/$value: the message as MIME, with read state, categories and the time it was received', async () => {
    const fetched = await outlook.fetchRaw({ id: 'BBB=' }, never);
    expect(Buffer.from(fetched.raw).toString('utf8')).toBe(rawMessage('Middle'));
    expect(fetched).toMatchObject({ labels: ['Blue'], unread: false, receivedAt: new Date(NOW - 5 * DAY).toISOString() });
    expect((await outlook.fetchRaw({ id: 'AAA=' }, never)).unread).toBe(true);
    expect(graph.requestsTo(/\$value$/)[0]?.path).toBe('/v1.0/me/messages/BBB=/$value');
    expect(await kindOf(outlook.fetchRaw({ id: 'gone' }, never))).toBe('not-found');
  });

  it('PATCH isRead and categories: categories are merged with what is there, by name whatever the case', async () => {
    await outlook.modify({ id: 'BBB=' }, { markRead: false, addLabels: ['Invoices', 'blue'], removeLabels: ['nothing'] }, never);
    expect(graph.messages.get('BBB=')).toMatchObject({ isRead: false, categories: ['Blue', 'Invoices'] });
    await outlook.modify({ id: 'BBB=' }, { removeLabels: ['BLUE'] }, never);
    expect(graph.messages.get('BBB=')?.categories).toEqual(['Invoices']);
    const patches = graph.requestsTo(/\/messages\/BBB=$/, 'PATCH');
    expect(JSON.parse(patches[0]?.body ?? '{}')).toEqual({ isRead: false, categories: ['Blue', 'Invoices'] });
    // Read state alone does not need the current categories.
    graph.requests.length = 0;
    await outlook.modify({ id: 'AAA=' }, { markRead: true }, never);
    expect(graph.requests.map((request) => request.method)).toEqual(['PATCH']);
  });

  it('/move: only to the folders every mailbox has; anything else is refused before anything changes', async () => {
    for (const [moveTo, destination] of [['archive', 'archive'], ['trash', 'deleteditems'], ['junk', 'junkemail'], ['inbox', 'inbox']] as const) {
      await outlook.modify({ id: 'AAA=' }, { moveTo }, never);
      expect(graph.messages.get('AAA=')?.folder, moveTo).toBe(destination);
    }
    expect(await kindOf(outlook.modify({ id: 'AAA=' }, { markRead: true, moveTo: 'Some folder' }, never))).toBe('not-found');
    expect(graph.messages.get('AAA=')?.isRead).toBe(false);
    // The bin, never a permanent delete.
    expect(graph.requests.some((request) => request.method === 'DELETE')).toBe(false);
  });

  it('drafts: a draft from base64 MIME; a newer version is written first and the older one removed after', async () => {
    const first = await outlook.saveDraft(bytes(rawMessage('Draft v1')), undefined, never);
    const create = graph.requestsTo(/\/me\/messages$/, 'POST')[0];
    expect(create?.headers['content-type']).toContain('text/plain');
    expect(Buffer.from(create?.body ?? '', 'base64').toString('utf8')).toBe(rawMessage('Draft v1'));

    const second = await outlook.saveDraft(bytes(rawMessage('Draft v2')), first.draftId, never);
    expect(second.draftId).not.toBe(first.draftId);
    expect(graph.drafts().map((draft) => draft.raw)).toEqual([rawMessage('Draft v2')]);

    await outlook.deleteDraft(second.draftId, never);
    expect(graph.drafts()).toEqual([]);
    await outlook.deleteDraft(second.draftId, never);
    expect(graph.sent).toEqual([]);
  });

  it('drafts: deleting a "draft" that is really a received message is refused', async () => {
    expect(await kindOf(outlook.deleteDraft('AAA=', never))).toBe('protocol');
    expect(graph.messages.has('AAA=')).toBe(true);
  });

  it('/me/sendMail: the bytes given as base64 MIME, with blind-copy recipients in a Bcc header, asking for the "send" credential', async () => {
    const raw = rawMessage('Offer');
    expect(await outlook.send(bytes(raw), { from: 'owner@shop.example', to: ['owner@shop.example', 'quiet@else.example'] }, { threadId: 'c-1' }, never)).toEqual({});
    expect(graph.sent).toEqual([{ raw: `Bcc: quiet@else.example\r\n${raw}` }]);
    const send = graph.requestsTo(/sendMail$/)[0];
    expect(send?.headers['content-type']).toContain('text/plain');
    expect(rig.asked).toEqual(['send']);
  });

  it('says honestly what it can do', () => {
    expect(outlook.capabilities()).toEqual({ labels: true, folders: true, threads: true, serverDrafts: true, savesSentCopy: true });
    expect(createGraphConnector(mailbox('microsoft'), rig.deps).capabilities().serverDrafts).toBe(false);
  });
});

describe('Microsoft Graph connector: faults (P-321)', () => {
  it('P-321: throttling is "rate-limit" with the wait Graph asked for, never an empty result', async () => {
    graph.failNext({ status: 429, retryAfter: '12' });
    const err = await outlook.sync(null, WINDOW, never).catch((e: unknown) => e);
    expect(err).toMatchObject({ kind: 'rate-limit', retryAfterMs: 12_000 });
  });

  it('P-321: a server fault is "unavailable" for every operation; nothing is sent', async () => {
    const raw = bytes(rawMessage('x'));
    const operations: (() => Promise<unknown>)[] = [
      () => outlook.check(never),
      () => outlook.sync(null, WINDOW, never),
      () => outlook.fetchRaw({ id: 'AAA=' }, never),
      () => outlook.modify({ id: 'AAA=' }, { markRead: true }, never),
      () => outlook.modify({ id: 'AAA=' }, { moveTo: 'archive' }, never),
      () => outlook.saveDraft(raw, undefined, never),
      () => outlook.send(raw, { from: 'owner@shop.example', to: ['owner@shop.example'] }, {}, never),
    ];
    for (const [index, operation] of operations.entries()) {
      graph.failNext({ status: 503 });
      expect(await kindOf(operation()), `operation ${index}`).toBe('unavailable');
    }
    expect(graph.sent).toEqual([]);
  });

  it('P-321: a fault on the second page of a sync fails the sync; the first page is not passed off as everything', async () => {
    graph.pageSize = 1;
    let calls = 0;
    const flaky = createGraphConnector(mailbox('microsoft'), {
      ...rig.deps,
      fetch: ((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        calls += 1;
        if (calls === 2) graph.failNext({ status: 500 });
        return fetch(input, init);
      }) as typeof fetch,
    });
    expect(await kindOf(flaky.sync(null, WINDOW, never))).toBe('unavailable');
  });

  it('a 401 is retried once with a newly released credential; twice means "needs-sign-in"', async () => {
    rig.tokens = ['expired-token', TOKEN];
    expect(await outlook.check(never)).toEqual({ address: 'owner@shop.example' });
    graph.failNext({ status: 401 }, 2);
    expect(await kindOf(outlook.check(never))).toBe('needs-sign-in');
  });
});
