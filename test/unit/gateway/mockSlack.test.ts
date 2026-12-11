import { afterEach, describe, expect, it } from 'vitest';
import { MOCK_SLACK_APP_TOKEN, MOCK_SLACK_BOT_TOKEN, startMockSlack } from '../../fixtures/mockSlack';
import type { MockSlack } from '../../fixtures/mockSlack';

/** The stand-in itself: what it records and how it answers, so adapter tests can rely on it. */

let mock: MockSlack;
const sockets: WebSocket[] = [];
afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.close();
  await mock.stop();
});

async function call(method: string, token: string, body: unknown = {}): Promise<{ status: number; retryAfter: string | null; json: Record<string, unknown> }> {
  const res = await fetch(`${mock.apiBase}/${method}`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return { status: res.status, retryAfter: res.headers.get('retry-after'), json: (await res.json()) as Record<string, unknown> };
}

async function openSocket(): Promise<{ socket: WebSocket; frames: Record<string, unknown>[] }> {
  const opened = await call('apps.connections.open', MOCK_SLACK_APP_TOKEN);
  const socket = new WebSocket(opened.json.url as string);
  sockets.push(socket);
  const frames: Record<string, unknown>[] = [];
  socket.addEventListener('message', (event) => frames.push(JSON.parse(String(event.data)) as Record<string, unknown>));
  await mock.waitFor(() => frames.length > 0, 4000, 'hello');
  return { socket, frames };
}

describe('mock Slack', () => {
  it('answers each method only for the token it belongs to, with HTTP 200 and ok false otherwise', async () => {
    mock = await startMockSlack();
    expect((await call('auth.test', MOCK_SLACK_BOT_TOKEN)).json).toMatchObject({ ok: true, user_id: mock.bot.user_id, team: 'Corner Shop' });
    expect(await call('auth.test', 'xoxb-nope')).toMatchObject({ status: 200, json: { ok: false, error: 'invalid_auth' } });
    expect((await call('auth.test', MOCK_SLACK_APP_TOKEN)).json).toEqual({ ok: false, error: 'not_allowed_token_type' });
    expect((await call('apps.connections.open', MOCK_SLACK_BOT_TOKEN)).json).toEqual({ ok: false, error: 'not_allowed_token_type' });
    expect((await call('no.such.method', MOCK_SLACK_BOT_TOKEN)).json).toEqual({ ok: false, error: 'unknown_method' });
    expect(mock.requests.map((r) => [r.method, r.ok])).toEqual([['auth.test', true], ['auth.test', false], ['auth.test', false], ['apps.connections.open', false], ['no.such.method', false]]);
  });

  it('hands out a single-use socket address, says hello, delivers envelopes and records acknowledgements', async () => {
    mock = await startMockSlack();
    const opened = await call('apps.connections.open', MOCK_SLACK_APP_TOKEN);
    expect(opened.json.url).toMatch(/^ws:\/\/127\.0\.0\.1:\d+\/link\?ticket=/);
    const { socket, frames } = await openSocket();
    expect(frames[0]).toMatchObject({ type: 'hello' });
    expect(mock.connected).toBe(true);

    const dm = mock.emitDm('U0PERSON01', 'hi');
    const mention = mock.emitMention('U0PERSON01', 'C0PLACE001', 'hello');
    await mock.waitFor(() => frames.length === 3, 4000, 'both envelopes');
    expect(frames[1]).toMatchObject({ envelope_id: dm, type: 'events_api', payload: { event: { type: 'message', channel_type: 'im', user: 'U0PERSON01', text: 'hi' } } });
    expect(frames[2]).toMatchObject({ envelope_id: mention, payload: { event: { type: 'app_mention', text: `<@${mock.bot.user_id}> hello`, channel: 'C0PLACE001' } } });
    socket.send(JSON.stringify({ envelope_id: dm }));
    await mock.waitFor(() => mock.acks.length === 1, 4000, 'the acknowledgement');
    expect(mock.acks).toEqual([dm]);

    mock.sendDisconnect('refresh_requested');
    await mock.waitFor(() => frames.length === 4, 4000, 'the disconnect notice');
    expect(frames[3]).toMatchObject({ type: 'disconnect', reason: 'refresh_requested' });

    // An address works once.
    const tryOpen = (url: string): Promise<boolean> =>
      new Promise((resolve) => {
        const attempt = new WebSocket(url);
        sockets.push(attempt);
        attempt.addEventListener('open', () => resolve(true));
        attempt.addEventListener('error', () => resolve(false));
      });
    expect(await tryOpen(opened.json.url as string)).toBe(true);
    expect(await tryOpen(opened.json.url as string)).toBe(false);
  });

  it('cuts sockets without a close frame on drop()', async () => {
    mock = await startMockSlack();
    const { socket } = await openSocket();
    const closed = new Promise<void>((resolve) => socket.addEventListener('close', () => resolve()));
    mock.drop();
    await closed;
    expect(mock.connected).toBe(false);
    expect(mock.connectionCount).toBe(1);
  });

  it('stores posted messages, threads and updates, and answers 429 with Retry-After on demand', async () => {
    mock = await startMockSlack();
    mock.rateLimitNext('chat.postMessage', 2, 1);
    expect(await call('chat.postMessage', MOCK_SLACK_BOT_TOKEN, { channel: 'C1', text: 'a' })).toMatchObject({ status: 429, retryAfter: '2' });
    const posted = await call('chat.postMessage', MOCK_SLACK_BOT_TOKEN, { channel: 'C1', text: 'a', thread_ts: '1.2' });
    expect(posted.json).toMatchObject({ ok: true, channel: 'C1' });
    expect((await call('chat.update', MOCK_SLACK_BOT_TOKEN, { channel: 'C1', ts: posted.json.ts, text: 'b' })).json.ok).toBe(true);
    expect(mock.messagesIn('C1')).toEqual([{ ts: posted.json.ts, channel: 'C1', text: 'b', edits: ['b'], threadTs: '1.2' }]);
    expect((await call('chat.update', MOCK_SLACK_BOT_TOKEN, { channel: 'C1', ts: '9.9', text: 'b' })).json).toEqual({ ok: false, error: 'message_not_found' });
    mock.users = { U1: 'Ana' };
    expect((await call('users.info', MOCK_SLACK_BOT_TOKEN, { user: 'U1' })).json).toMatchObject({ ok: true, user: { real_name: 'Ana' } });
    expect((await call('users.info', MOCK_SLACK_BOT_TOKEN, { user: 'U2' })).json).toEqual({ ok: false, error: 'user_not_found' });
  });
});
