/**
 * Sending a message with large files through Microsoft Graph: the text as a
 * draft, each file added to it (a large one through an upload session,
 * piece by piece), then the draft sent.
 *
 * Against the stand-in server only. It enforces what Microsoft documents (a
 * request under 4 MB, a file in one request under 3 MB, pieces in order)
 * and can lose a piece or its answer; it is not Microsoft.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createGraphConnector,
  GRAPH_INLINE_ATTACHMENT_MAX_BYTES,
  GRAPH_MAX_MESSAGE_ATTACHMENT_BYTES,
  GRAPH_SIMPLE_SEND_MAX_BYTES,
  GRAPH_UPLOAD_CHUNK_BYTES,
  GRAPH_UPLOAD_MAX_RETRIES,
} from '../../../src/agent-host/mail/connectors/graph';
import { mimeCodec } from '../../../src/agent-host/mail/mime/index';
import { MailConnectorError } from '../../../src/agent-host/mail/types';
import type { MailboxConnector, OutgoingMime } from '../../../src/agent-host/mail/types';
import { MAX_MESSAGE_ATTACHMENT_BYTES } from '../../../src/agent-host/mail/outgoingAttachments';
import { filler } from '../../fixtures/docs/make';
import { startMockGraph } from '../../fixtures/mockGraph';
import type { MockGraph } from '../../fixtures/mockGraph';
import { connectorDeps, mailbox, never, TOKEN } from './helpers';
import type { DepsRig } from './helpers';

let graph: MockGraph;
let rig: DepsRig;
let outlook: MailboxConnector;

const MB = 1024 * 1024;
const ENVELOPE = { from: 'owner@shop.example', to: ['ada@customer.example', 'quiet@else.example'] };

function message(files: { name: string; size: number; seed?: number }[]): OutgoingMime {
  return {
    from: { address: 'owner@shop.example' },
    to: [{ address: 'ada@customer.example' }],
    cc: [],
    bcc: [{ address: 'quiet@else.example' }],
    subject: 'The drawings you asked for',
    text: 'Dear Ada,\n\nthe drawings are attached.\n',
    inReplyTo: 'question-1@customer.example',
    references: ['question-1@customer.example'],
    attachments: files.map((file) => ({ filename: file.name, mime: 'application/pdf', content: filler(file.size, file.seed ?? 3) })),
    messageId: 'reply-1@shop.example',
    date: '2026-03-10T12:00:00.000Z',
  };
}

const send = (source: OutgoingMime): Promise<{ id?: string }> => outlook.send(mimeCodec.compose(source), ENVELOPE, { source }, never);

const failureOf = async (run: Promise<unknown>): Promise<MailConnectorError> =>
  run.then(
    () => {
      throw new Error('expected a failure');
    },
    (err: unknown) => {
      if (err instanceof MailConnectorError) return err;
      throw err;
    },
  );

beforeEach(async () => {
  graph = await startMockGraph({ tokens: [TOKEN] });
  rig = connectorDeps(graph.base);
  // The real codec: this path takes the message apart and composes the text on its own.
  outlook = createGraphConnector(mailbox('microsoft', { send: true }), { ...rig.deps, mime: mimeCodec, uploadRetryBaseMs: 1 });
});
afterEach(async () => {
  await outlook.close();
  await graph.stop();
});

describe('Microsoft Graph: a message with large files (stand-in server)', () => {
  it('a small message still goes in one request, as before', async () => {
    const source = message([{ name: 'note.pdf', size: 200 * 1024 }]);
    expect(await send(source)).toEqual({});
    expect(graph.requestsTo(/sendMail$/)).toHaveLength(1);
    expect(graph.requestsTo(/createUploadSession$/)).toHaveLength(0);
    expect(graph.sent).toHaveLength(1);
  });

  it('a message over the one-request limit is sent as a draft with its files added: the small one in one request, the large one in pieces', async () => {
    const source = message([
      { name: 'small.pdf', size: 1 * MB, seed: 5 },
      { name: 'drawings.pdf', size: 8 * MB + 12_345, seed: 9 },
    ]);
    expect(mimeCodec.compose(source).byteLength).toBeGreaterThan(GRAPH_SIMPLE_SEND_MAX_BYTES);
    expect(await send(source)).toEqual({});

    // Nothing went through the one-request route, which the server would have refused at this size.
    expect(graph.requestsTo(/sendMail$/)).toHaveLength(0);
    expect(graph.sent).toHaveLength(1);
    const sent = graph.sent[0];
    // The text travelled as the message itself: headers that keep a reply in its conversation, the blind copy, no file.
    expect(sent?.raw).toContain('Bcc: quiet@else.example');
    expect(sent?.raw).toContain('In-Reply-To: <question-1@customer.example>');
    expect(sent?.raw).toContain('Subject: The drawings you asked for');
    expect(sent?.raw).toContain('the drawings are attached.');
    expect(sent?.raw).not.toContain('multipart/mixed');
    // Both files arrived byte for byte, each by the route for its size.
    expect(sent?.attachments?.map((file) => [file.name, file.contentType, file.via, file.bytes.length])).toEqual([
      ['small.pdf', 'application/pdf', 'inline', 1 * MB],
      ['drawings.pdf', 'application/pdf', 'session', 8 * MB + 12_345],
    ]);
    expect(sent?.attachments?.[0]?.bytes.equals(Buffer.from(filler(1 * MB, 5)))).toBe(true);
    expect(sent?.attachments?.[1]?.bytes.equals(Buffer.from(filler(8 * MB + 12_345, 9)))).toBe(true);

    // The pieces: in order, each at most the chunk size, and none of them carried the sign-in token.
    const pieces = graph.uploadRequests.filter((request) => request.method === 'PUT');
    expect(pieces.map((piece) => piece.range)).toEqual([
      `bytes 0-${GRAPH_UPLOAD_CHUNK_BYTES - 1}/${8 * MB + 12_345}`,
      `bytes ${GRAPH_UPLOAD_CHUNK_BYTES}-${2 * GRAPH_UPLOAD_CHUNK_BYTES - 1}/${8 * MB + 12_345}`,
      `bytes ${2 * GRAPH_UPLOAD_CHUNK_BYTES}-${8 * MB + 12_344}/${8 * MB + 12_345}`,
    ]);
    expect(GRAPH_UPLOAD_CHUNK_BYTES % (320 * 1024)).toBe(0);
    expect(GRAPH_UPLOAD_CHUNK_BYTES).toBeLessThan(4 * MB);
    expect(graph.uploadRequests.some((request) => request.authorised)).toBe(false);
    // Every request to the API itself did carry it, and the "send" credential was what was asked for.
    expect(graph.requests.filter((request) => request.path.startsWith('/v1.0/')).every((request) => request.headers.authorization === `Bearer ${TOKEN}`)).toBe(true);
    expect(new Set(rig.asked)).toEqual(new Set(['send']));
    // The draft was sent, not left behind.
    expect([...graph.messages.values()].filter((entry) => entry.isDraft)).toEqual([]);
  });

  it('a file of exactly the one-request limit goes through a session; one byte less goes in one request', async () => {
    await send(message([{ name: 'edge.pdf', size: GRAPH_INLINE_ATTACHMENT_MAX_BYTES }, { name: 'under.pdf', size: GRAPH_INLINE_ATTACHMENT_MAX_BYTES - 1 }]));
    expect(graph.sent[0]?.attachments?.map((file) => file.via)).toEqual(['session', 'inline']);
  });

  it('picks an upload up where the session says it got to: a lost piece is sent again, a piece whose answer was lost is not', async () => {
    const size = 3 * GRAPH_UPLOAD_CHUNK_BYTES + 777;
    graph.uploadFaults.push('lost-request');
    const source = message([{ name: 'big.pdf', size, seed: 11 }]);
    // First piece fails before it is kept: the same piece goes again.
    await send(source);
    expect(graph.sent[0]?.attachments?.[0]?.bytes.equals(Buffer.from(filler(size, 11)))).toBe(true);
    const first = graph.uploadRequests.map((request) => `${request.method} ${request.range ?? ''} ${request.status}`);
    expect(first.slice(0, 3)).toEqual([`PUT bytes 0-${GRAPH_UPLOAD_CHUNK_BYTES - 1}/${size} -1`, 'GET  200', `PUT bytes 0-${GRAPH_UPLOAD_CHUNK_BYTES - 1}/${size} 200`]);

    // A piece that was kept although its answer was lost is not sent twice: the session is asked and names the next one.
    graph.uploadRequests.length = 0;
    graph.uploadFaults.push('lost-answer', 503);
    await send(message([{ name: 'big.pdf', size, seed: 12 }]));
    expect(graph.sent[1]?.attachments?.[0]?.bytes.equals(Buffer.from(filler(size, 12)))).toBe(true);
    const second = graph.uploadRequests.map((request) => `${request.method} ${request.range ?? ''} ${request.status}`);
    expect(second).toEqual([
      `PUT bytes 0-${GRAPH_UPLOAD_CHUNK_BYTES - 1}/${size} -2`,
      'GET  200',
      `PUT bytes ${GRAPH_UPLOAD_CHUNK_BYTES}-${2 * GRAPH_UPLOAD_CHUNK_BYTES - 1}/${size} 503`,
      'GET  200',
      `PUT bytes ${GRAPH_UPLOAD_CHUNK_BYTES}-${2 * GRAPH_UPLOAD_CHUNK_BYTES - 1}/${size} 200`,
      `PUT bytes ${2 * GRAPH_UPLOAD_CHUNK_BYTES}-${3 * GRAPH_UPLOAD_CHUNK_BYTES - 1}/${size} 200`,
      `PUT bytes ${3 * GRAPH_UPLOAD_CHUNK_BYTES}-${size - 1}/${size} 201`,
    ]);
  });

  it('a file whose very last answer was lost is found on the draft, so it is not uploaded twice and the message goes out', async () => {
    const size = GRAPH_UPLOAD_CHUNK_BYTES - 5;
    graph.uploadFaults.push('lost-answer');
    // The session closes when the last piece arrives, so asking it "how far did you get" finds it gone. The draft
    // is asked instead whether the file is on it.
    await send(message([{ name: 'once.pdf', size, seed: 21 }]));
    expect(graph.uploadRequests.map((request) => `${request.method} ${request.status}`)).toEqual(['PUT -2', 'GET 404']);
    expect(graph.requestsTo(/\/attachments$/, 'GET')).toHaveLength(1);
    expect(graph.sent).toHaveLength(1);
    expect(graph.sent[0]?.attachments).toHaveLength(1);
    expect(graph.sent[0]?.attachments?.[0]?.bytes.equals(Buffer.from(filler(size, 21)))).toBe(true);
  });

  it('gives up after a bounded number of tries, sends nothing, and takes the half-made message out of the Drafts folder', async () => {
    for (let i = 0; i < 20; i += 1) graph.uploadFaults.push(503);
    const err = await failureOf(send(message([{ name: 'never.pdf', size: 4 * MB }])));
    expect(err.kind).toBe('unavailable');
    expect(err.message).toBe('A large file could not be handed to Microsoft: the upload kept breaking off. Nothing was sent; it can be tried again.');
    expect(graph.uploadRequests.filter((request) => request.method === 'PUT')).toHaveLength(GRAPH_UPLOAD_MAX_RETRIES + 1);
    expect(graph.sent).toEqual([]);
    expect(graph.requestsTo(/\/send$/)).toHaveLength(0);
    expect([...graph.messages.values()].filter((entry) => entry.isDraft)).toEqual([]);
    expect(graph.requestsTo(/^\/v1\.0\/me\/messages\/draft-\d+$/, 'DELETE')).toHaveLength(1);
  });

  it('a session that Microsoft ended is reported as that, with nothing sent', async () => {
    graph.uploadFaults.push('expire');
    const err = await failureOf(send(message([{ name: 'gone.pdf', size: 4 * MB }])));
    expect(err.kind).toBe('unavailable');
    expect(err.message).toContain('ended the upload');
    expect(graph.sent).toEqual([]);
  });

  it('refuses files over the limit before anything is created, and the limit is the app\'s own for every mailbox', async () => {
    expect(GRAPH_MAX_MESSAGE_ATTACHMENT_BYTES).toBe(MAX_MESSAGE_ATTACHMENT_BYTES);
    const tooMuch = message([{ name: 'a.pdf', size: 13 * MB }, { name: 'b.pdf', size: 13 * MB }]);
    const err = await failureOf(send(tooMuch));
    expect(err.kind).toBe('protocol');
    expect(err.message).toContain('25 MB for all files of one message together');
    expect(graph.requests.filter((request) => request.method !== 'GET')).toEqual([]);
  });

  it('never follows an upload address that is not the service\'s own, and sends no token and no bytes there', async () => {
    graph.uploadBase = 'http://127.0.0.1:9';
    const err = await failureOf(send(message([{ name: 'big.pdf', size: 4 * MB }])));
    expect(err.kind).toBe('protocol');
    expect(err.message).toBe('Microsoft pointed the app at another address for a large file. It was not followed.');
    expect(graph.uploadRequests).toEqual([]);
    expect(graph.sent).toEqual([]);
    // Outside a test build only Microsoft's own hosts over https are accepted.
    const real = createGraphConnector(mailbox('microsoft', { send: true }), { ...rig.deps, mime: mimeCodec, apiBase: undefined as never });
    const address = (real as unknown as { uploadAddress(raw: string): URL }).uploadAddress.bind(real);
    expect(address("https://outlook.office.com/api/gv1.0/users('1')/messages('2')/AttachmentSessions('3')?authtoken=x").hostname).toBe('outlook.office.com');
    for (const bad of ['http://outlook.office.com/x', 'https://outlook.office.com.example.test/x', 'https://example.test/x', 'https://user:pw@outlook.office.com/x', 'https://notoffice.com/x', 'not an address']) {
      expect(() => address(bad), bad).toThrow('another address');
    }
  });

  it('without the parts of the message a large one is refused in plain words rather than sent broken', async () => {
    const source = message([{ name: 'big.pdf', size: 4 * MB }]);
    const err = await failureOf(outlook.send(mimeCodec.compose(source), ENVELOPE, {}, never));
    expect(err.kind).toBe('protocol');
    expect(err.message).toContain('could not be taken apart');
    expect(graph.requests).toEqual([]);
  });
});

describe('Microsoft Graph: a draft with large files (stand-in server)', () => {
  const save = (source: OutgoingMime, existing?: string): Promise<{ draftId: string }> => outlook.saveDraft(mimeCodec.compose(source), existing, never, source);

  it('a draft over the one-request limit is kept as a draft with its files added, and the older copy is removed after', async () => {
    const small = await save(message([]));
    expect(graph.drafts().map((draft) => draft.id)).toEqual([small.draftId]);

    const source = message([
      { name: 'small.pdf', size: 1 * MB, seed: 5 },
      { name: 'drawings.pdf', size: 8 * MB + 12_345, seed: 9 },
    ]);
    expect(mimeCodec.compose(source).byteLength).toBeGreaterThan(GRAPH_SIMPLE_SEND_MAX_BYTES);
    const saved = await save(source, small.draftId);

    // One draft, the new one; it was never sent.
    expect(graph.drafts().map((draft) => draft.id)).toEqual([saved.draftId]);
    expect(graph.sent).toEqual([]);
    expect(graph.requestsTo(/\/send$/)).toHaveLength(0);
    expect(graph.requestsTo(/sendMail$/)).toHaveLength(0);
    // The text is the message itself, composed as a small draft's is, without a file.
    const draft = graph.drafts()[0];
    expect(draft?.raw).toBe(Buffer.from(mimeCodec.compose({ ...source, attachments: [] })).toString('utf8'));
    expect(draft?.raw).toContain('Subject: The drawings you asked for');
    expect(draft?.raw).not.toContain('multipart/mixed');
    // Both files are on it byte for byte, each by the route for its size, and no piece carried the sign-in token.
    const files = graph.draftAttachments.get(saved.draftId) ?? [];
    expect(files.map((file) => [file.name, file.via, file.bytes.length])).toEqual([
      ['small.pdf', 'inline', 1 * MB],
      ['drawings.pdf', 'session', 8 * MB + 12_345],
    ]);
    expect(files[1]?.bytes.equals(Buffer.from(filler(8 * MB + 12_345, 9)))).toBe(true);
    expect(graph.uploadRequests.some((request) => request.authorised)).toBe(false);
    // Asked for with the credential for drafts, never the one for sending.
    expect(new Set(rig.asked)).toEqual(new Set(['draft']));
  });

  it('when a file cannot be added the half-made draft is taken out again and the older copy stays', async () => {
    const small = await save(message([]));
    for (let i = 0; i < 20; i += 1) graph.uploadFaults.push(503);
    const err = await failureOf(save(message([{ name: 'never.pdf', size: 4 * MB }]), small.draftId));
    expect(err.kind).toBe('unavailable');
    expect(graph.drafts().map((draft) => draft.id)).toEqual([small.draftId]);
    expect(graph.sent).toEqual([]);
  });

  it('refuses files over the limit, and a large draft without its parts, before anything is created', async () => {
    const tooMuch = await failureOf(save(message([{ name: 'a.pdf', size: 13 * MB }, { name: 'b.pdf', size: 13 * MB }])));
    expect(tooMuch.kind).toBe('protocol');
    expect(tooMuch.message).toContain('25 MB for all files of one message together');
    const whole = await failureOf(outlook.saveDraft(mimeCodec.compose(message([{ name: 'big.pdf', size: 4 * MB }])), undefined, never));
    expect(whole.kind).toBe('protocol');
    expect(whole.message).toContain('could not be taken apart');
    expect(graph.requests.filter((request) => request.method !== 'GET')).toEqual([]);
  });
});
