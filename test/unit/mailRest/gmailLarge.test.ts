/**
 * Sending a large message through Gmail: the message itself goes to the
 * upload address in pieces (a "resumable upload").
 *
 * Against the stand-in server only. It enforces what Google documents (a
 * small limit for a request that is not an upload, pieces in multiples of
 * 256 KiB, in order, 35 MB at most) and can lose a piece or its answer; it
 * is not Google.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createGmailConnector, GMAIL_SIMPLE_SEND_MAX_BYTES, GMAIL_UPLOAD_CHUNK_BYTES, GMAIL_UPLOAD_MAX_BYTES, GMAIL_UPLOAD_MAX_RETRIES } from '../../../src/agent-host/mail/connectors/gmail';
import { mimeCodec } from '../../../src/agent-host/mail/mime/index';
import { MAX_MESSAGE_ATTACHMENT_BYTES } from '../../../src/agent-host/mail/outgoingAttachments';
import { MailConnectorError } from '../../../src/agent-host/mail/types';
import type { MailboxConnector, OutgoingMime } from '../../../src/agent-host/mail/types';
import { filler } from '../../fixtures/docs/make';
import { startMockGoogle } from '../../fixtures/mockGoogle';
import type { MockGoogle } from '../../fixtures/mockGoogle';
import { connectorDeps, mailbox, never, TOKEN } from './helpers';
import type { DepsRig } from './helpers';

let google: MockGoogle;
let rig: DepsRig;
let gmail: MailboxConnector;

const MB = 1024 * 1024;
const ENVELOPE = { from: 'owner@shop.example', to: ['ada@customer.example', 'quiet@else.example'] };

function compose(size: number, seed = 3): Uint8Array {
  const source: OutgoingMime = {
    from: { address: 'owner@shop.example' },
    to: [{ address: 'ada@customer.example' }],
    cc: [],
    bcc: [{ address: 'quiet@else.example' }],
    subject: 'The drawings you asked for',
    text: 'Dear Ada,\n\nthe drawings are attached.\n',
    attachments: size > 0 ? [{ filename: 'drawings.pdf', mime: 'application/pdf', content: filler(size, seed) }] : [],
    messageId: 'reply-1@shop.example',
    date: '2026-03-10T12:00:00.000Z',
  };
  return mimeCodec.compose(source);
}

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
  google = await startMockGoogle({ tokens: [TOKEN] });
  rig = connectorDeps(google.gmailBase);
  gmail = createGmailConnector(mailbox('gmail', { send: true }), { ...rig.deps, mime: mimeCodec, uploadRetryBaseMs: 1 });
});
afterEach(async () => {
  await gmail.close();
  await google.stop();
});

describe('Gmail: a large message (stand-in server)', () => {
  it('a small message still goes in one request, as before', async () => {
    const sent = await gmail.send(compose(100 * 1024), ENVELOPE, { threadId: 't-1' }, never);
    expect(sent.id).toMatch(/^sent-/);
    expect(google.uploadLog).toEqual([]);
    expect(google.sent).toHaveLength(1);
  });

  it('a message over the one-request limit goes to the upload address in pieces and arrives byte for byte, in its thread', async () => {
    const raw = compose(14 * MB, 7);
    expect(raw.byteLength).toBeGreaterThan(GMAIL_SIMPLE_SEND_MAX_BYTES);
    const sent = await gmail.send(raw, ENVELOPE, { threadId: 't-1' }, never);
    expect(sent.id).toMatch(/^sent-/);
    expect(google.sent).toHaveLength(1);
    // What Gmail received is what was composed, with the blind-copy header in front, and nothing was re-encoded.
    const expected = Buffer.concat([Buffer.from('Bcc: quiet@else.example\r\n'), Buffer.from(raw)]);
    expect(Buffer.from(google.sent[0]?.raw ?? '', 'utf8').equals(expected)).toBe(true);
    expect(google.sent[0]?.threadId).toBe('t-1');
    // One request to open the session, then pieces of the stated size, the last one answered with the sent message.
    const size = expected.length;
    const pieces = Math.ceil(size / GMAIL_UPLOAD_CHUNK_BYTES);
    expect(google.uploadLog[0]).toBe('POST 200');
    expect(google.uploadLog).toHaveLength(1 + pieces);
    expect(google.uploadLog[1]).toBe(`PUT bytes 0-${GMAIL_UPLOAD_CHUNK_BYTES - 1}/${size} 308`);
    expect(google.uploadLog.at(-1)).toBe(`PUT bytes ${(pieces - 1) * GMAIL_UPLOAD_CHUNK_BYTES}-${size - 1}/${size} 200`);
    expect(GMAIL_UPLOAD_CHUNK_BYTES % (256 * 1024)).toBe(0);
    // The session was opened with the size and the kind of content, and every request carried the "send" credential.
    const open = google.requests.find((request) => request.path.startsWith('/upload/') && request.method === 'POST');
    expect(open?.query).toEqual({ uploadType: 'resumable' });
    expect(open?.headers['x-upload-content-type']).toBe('message/rfc822');
    expect(open?.headers['x-upload-content-length']).toBe(String(size));
    expect(google.requests.filter((request) => request.path.startsWith('/upload/')).every((request) => request.headers.authorization === `Bearer ${TOKEN}`)).toBe(true);
    expect(new Set(rig.asked)).toEqual(new Set(['send']));
    // The one-request route was not used: the server would have refused a request of this size there.
    expect(google.requests.filter((request) => request.path.endsWith('/gmail/v1/users/me/messages/send') && !request.path.startsWith('/upload/'))).toEqual([]);
  });

  it('carries the largest message the app allows: 25 MB of files, which is under Gmail\'s 35 MB once encoded', async () => {
    const raw = compose(MAX_MESSAGE_ATTACHMENT_BYTES, 9);
    expect(raw.byteLength).toBeLessThan(GMAIL_UPLOAD_MAX_BYTES);
    const sent = await gmail.send(raw, ENVELOPE, {}, never);
    expect(sent.id).toMatch(/^sent-/);
    expect(Buffer.byteLength(google.sent[0]?.raw ?? '')).toBe(raw.byteLength + 'Bcc: quiet@else.example\r\n'.length);
  }, 60_000);

  it('picks the upload up where the session says it got to: a lost piece goes again, a piece whose answer was lost does not', async () => {
    // About 19 MB once encoded: three pieces.
    const raw = compose(14 * MB, 11);
    const size = raw.byteLength + 'Bcc: quiet@else.example\r\n'.length;
    google.uploadFaults.push('lost-request', 'lost-answer', 503);
    const sent = await gmail.send(raw, ENVELOPE, {}, never);
    expect(sent.id).toMatch(/^sent-/);
    expect(google.sent).toHaveLength(1);
    expect(Buffer.byteLength(google.sent[0]?.raw ?? '')).toBe(size);
    const C = GMAIL_UPLOAD_CHUNK_BYTES;
    expect(google.uploadLog).toEqual([
      'POST 200',
      // The first piece never arrived; the session says it has nothing; the piece goes again.
      `PUT bytes 0-${C - 1}/${size} lost`,
      `PUT bytes */${size} 308`,
      `PUT bytes 0-${C - 1}/${size} answer lost`,
      // It did arrive this time, only the answer was lost: the session says so, and the second piece is next.
      `PUT bytes */${size} 308`,
      `PUT bytes ${C}-${2 * C - 1}/${size} 503`,
      `PUT bytes */${size} 308`,
      `PUT bytes ${C}-${2 * C - 1}/${size} 308`,
      `PUT bytes ${2 * C}-${size - 1}/${size} 200`,
    ]);
  }, 60_000);

  it('a message whose very last answer was lost is not sent twice: the session answers with the message it sent', async () => {
    const raw = compose(5 * MB, 13);
    google.uploadFaults.push('lost-answer');
    const sent = await gmail.send(raw, ENVELOPE, {}, never);
    expect(sent.id).toBe(google.sent[0]?.id);
    expect(google.sent).toHaveLength(1);
    expect(google.uploadLog.filter((line) => line.startsWith('PUT bytes 0-'))).toHaveLength(1);
  });

  it('gives up after a bounded number of tries and says the message was not sent', async () => {
    for (let i = 0; i < 20; i += 1) google.uploadFaults.push(503);
    const err = await failureOf(gmail.send(compose(5 * MB), ENVELOPE, {}, never));
    expect(err.kind).toBe('unavailable');
    expect(err.message).toBe('A large message could not be handed to Gmail: the upload kept breaking off. It was not sent; it can be tried again.');
    expect(google.uploadLog.filter((line) => /^PUT bytes \d/.test(line))).toHaveLength(GMAIL_UPLOAD_MAX_RETRIES + 1);
    expect(google.sent).toEqual([]);
  });

  it('a session Gmail ended, a refused sign-in and a message over 35 MB are each reported as what they are', async () => {
    google.uploadFaults.push('expire');
    const ended = await failureOf(gmail.send(compose(5 * MB), ENVELOPE, {}, never));
    expect(ended.kind).toBe('unavailable');
    expect(ended.message).toContain('ended the upload');

    rig.tokens.length = 0;
    rig.tokens.push('a-token-gmail-does-not-know');
    expect((await failureOf(gmail.send(compose(5 * MB), ENVELOPE, {}, never))).kind).toBe('needs-sign-in');
    rig.tokens.length = 0;
    rig.tokens.push(TOKEN);

    const before = google.requests.length;
    const tooLarge = await failureOf(gmail.send(new Uint8Array(GMAIL_UPLOAD_MAX_BYTES + 1), { from: 'owner@shop.example', to: [] }, {}, never));
    expect(tooLarge.kind).toBe('protocol');
    expect(tooLarge.message).toContain('35 MB');
    expect(google.requests.length).toBe(before);
    expect(google.sent).toEqual([]);
  });

  it('never follows a session address outside Gmail\'s upload address: no token and no bytes go there', async () => {
    google.uploadBase = 'http://127.0.0.1:9';
    const err = await failureOf(gmail.send(compose(5 * MB), ENVELOPE, {}, never));
    expect(err.kind).toBe('protocol');
    expect(err.message).toContain('another address');
    expect(google.uploadLog).toEqual(['POST 200']);
    expect(google.sent).toEqual([]);
  });
});
