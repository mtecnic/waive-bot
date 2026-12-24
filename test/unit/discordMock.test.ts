import { randomBytes } from 'node:crypto';
import { connect } from 'node:net';
import type { Socket } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  decodeWsFrames,
  encodeWsFrame,
  ManualClock,
  MOCK_DISCORD_TOKEN,
  startMockDiscord,
  wsAcceptKey,
} from '../fixtures/mockDiscord';
import type { MockDiscord, WsFrame } from '../fixtures/mockDiscord';

describe('websocket frames', () => {
  it('computes the accept key from RFC 6455 section 1.3', () => {
    expect(wsAcceptKey('dGhlIHNhbXBsZSBub25jZQ==')).toBe('s3pPLMBiTxaQ9kYGzzhZRbK+xOo=');
  });

  it.each([0, 5, 125, 126, 65_535, 65_536, 200_000])(
    'round-trips a %i byte payload, masked and unmasked',
    (size) => {
      const payload = randomBytes(size);
      for (const mask of [undefined, Buffer.from([1, 2, 3, 4])]) {
        const { frames, rest } = decodeWsFrames(encodeWsFrame(0x1, payload, mask));
        expect(rest).toHaveLength(0);
        expect(frames).toHaveLength(1);
        expect(frames[0]?.opcode).toBe(1);
        expect(frames[0]?.fin).toBe(true);
        expect(frames[0]?.payload.equals(payload)).toBe(true);
      }
    },
  );

  it('matches the masked "Hello" example from RFC 6455 section 5.7', () => {
    const wire = Buffer.from([0x81, 0x85, 0x37, 0xfa, 0x21, 0x3d, 0x7f, 0x9f, 0x4d, 0x51, 0x58]);
    expect(
      encodeWsFrame(0x1, Buffer.from('Hello'), Buffer.from([0x37, 0xfa, 0x21, 0x3d])).equals(wire),
    ).toBe(true);
    expect(decodeWsFrames(wire).frames[0]?.payload.toString()).toBe('Hello');
  });

  it('waits for the rest of a frame that arrives in pieces', () => {
    const wire = Buffer.concat([
      encodeWsFrame(0x1, Buffer.from('first')),
      encodeWsFrame(0x1, Buffer.alloc(300, 0x61)),
    ]);
    for (let cut = 1; cut < wire.length; cut += 7) {
      const head = decodeWsFrames(wire.subarray(0, cut));
      const tail = decodeWsFrames(Buffer.concat([head.rest, wire.subarray(cut)]));
      const all = [...head.frames, ...tail.frames];
      expect(all.map((f) => f.payload.length)).toEqual([5, 300]);
      expect(tail.rest).toHaveLength(0);
    }
  });
});

describe('ManualClock', () => {
  it('runs timers in time order, including ones scheduled while advancing', () => {
    const clock = new ManualClock(0);
    const seen: string[] = [];
    clock.setTimeout(() => seen.push(`b@${clock.now()}`), 20);
    clock.setTimeout(() => {
      seen.push(`a@${clock.now()}`);
      clock.setTimeout(() => seen.push(`c@${clock.now()}`), 5);
    }, 10);
    const cancelled = clock.setTimeout(() => seen.push('never'), 15);
    clock.clearTimeout(cancelled);
    clock.advance(19);
    expect(seen).toEqual(['a@10', 'c@15']);
    clock.advance(1);
    expect(seen).toEqual(['a@10', 'c@15', 'b@20']);
    expect(clock.now()).toBe(20);
    expect(clock.pending).toBe(0);
  });
});

describe('mock gateway', () => {
  let mock: MockDiscord;
  let socket: Socket | null = null;

  beforeEach(async () => {
    mock = await startMockDiscord();
  });

  afterEach(async () => {
    socket?.destroy();
    socket = null;
    await mock.stop();
  });

  /** A hand-rolled client, so control frames and fragments can be sent that a WebSocket object never would. */
  async function rawClient(): Promise<{
    socket: Socket;
    next(): Promise<WsFrame>;
    send(op: number, data: Buffer, fin?: boolean): void;
  }> {
    const port = Number(new URL(mock.gatewayUrl).port);
    const s = connect(port, '127.0.0.1');
    socket = s;
    let buffer: Buffer = Buffer.alloc(0);
    let upgraded = false;
    const frames: WsFrame[] = [];
    s.on('data', (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (!upgraded) {
        const end = buffer.indexOf('\r\n\r\n');
        if (end === -1) return;
        expect(buffer.subarray(0, end).toString()).toContain('101 Switching Protocols');
        buffer = buffer.subarray(end + 4);
        upgraded = true;
      }
      const decoded = decodeWsFrames(buffer);
      buffer = decoded.rest;
      frames.push(...decoded.frames);
    });
    await new Promise<void>((resolve) => s.once('connect', () => resolve()));
    s.write(
      'GET /gateway?v=10&encoding=json HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
        'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n',
    );
    return {
      socket: s,
      next: () => mock.waitFor(() => frames.shift(), 4000, 'a frame'),
      send: (op, data, fin = true) => {
        const frame = encodeWsFrame(op, data, randomBytes(4));
        if (!fin) frame[0] = (frame[0] ?? 0) & 0x7f;
        s.write(frame);
      },
    };
  }

  it('says Hello, answers ping with pong, joins fragments and echoes close', async () => {
    const client = await rawClient();
    const hello = JSON.parse((await client.next()).payload.toString()) as {
      op: number;
      d: { heartbeat_interval: number };
    };
    expect(hello).toEqual({ op: 10, d: { heartbeat_interval: 45_000 } });

    client.send(0x9, Buffer.from('are you there'));
    const pong = await client.next();
    expect(pong.opcode).toBe(0xa);
    expect(pong.payload.toString()).toBe('are you there');

    // Identify sent as two fragments (text + continuation).
    const identify = JSON.stringify({
      op: 2,
      d: { token: MOCK_DISCORD_TOKEN, intents: 4609, properties: {} },
    });
    client.send(0x1, Buffer.from(identify.slice(0, 20)), false);
    client.send(0x0, Buffer.from(identify.slice(20)));
    const ready = JSON.parse((await client.next()).payload.toString()) as {
      t: string;
      s: number;
      d: { session_id: string };
    };
    expect(ready).toMatchObject({ t: 'READY', s: 1, d: { session_id: 'mock-session-1' } });
    expect(mock.connected).toBe(true);

    const code = Buffer.alloc(2);
    code.writeUInt16BE(1000, 0);
    client.send(0x8, code);
    const close = await client.next();
    expect(close.opcode).toBe(0x8);
    expect(close.payload.readUInt16BE(0)).toBe(1000);
    expect(mock.clientCloses).toEqual([1000]);
  });

  it('closes with 4004 for a wrong token and 4003 for speaking before identifying', async () => {
    const first = await rawClient();
    await first.next();
    first.send(0x1, Buffer.from(JSON.stringify({ op: 2, d: { token: 'wrong', intents: 1 } })));
    expect((await first.next()).payload.readUInt16BE(0)).toBe(4004);

    const second = await rawClient();
    await second.next();
    second.send(0x1, Buffer.from(JSON.stringify({ op: 3, d: {} })));
    expect((await second.next()).payload.readUInt16BE(0)).toBe(4003);
  });

  it('blanks server message content without a mention, as Discord does without the privileged intent', async () => {
    const ws = new WebSocket(mock.gatewayUrl);
    const received: { t?: string; d?: { content?: string } }[] = [];
    ws.addEventListener('message', (event: MessageEvent) => {
      received.push(JSON.parse(String(event.data)) as { t?: string });
    });
    await new Promise<void>((resolve) => ws.addEventListener('open', () => resolve()));
    ws.send(JSON.stringify({ op: 2, d: { token: MOCK_DISCORD_TOKEN, intents: 4609 } }));
    await mock.waitForConnected();
    const author = { id: '600000000000000001', username: 'someone' };
    mock.emitMessage({
      channelId: '200000000000000001',
      guildId: '300000000000000001',
      author,
      content: 'no mention',
    });
    mock.emitMessage({
      channelId: '200000000000000001',
      guildId: '300000000000000001',
      author,
      content: 'mention',
      mentionBot: true,
    });
    mock.emitDm(author, 'a direct message');
    const messages = await mock.waitFor(
      () =>
        received.filter((p) => p.t === 'MESSAGE_CREATE').length === 3
          ? received.filter((p) => p.t === 'MESSAGE_CREATE')
          : null,
      4000,
      'three messages',
    );
    expect(messages.map((m) => m.d?.content)).toEqual(['', 'mention', 'a direct message']);
    ws.close(1000);
    await mock.waitFor(() => mock.clientCloses.includes(1000), 4000, 'the close');
  });
});

describe('mock buttons', () => {
  let mock: MockDiscord;
  const CHANNEL = '500000000000000001';
  beforeEach(async () => {
    mock = await startMockDiscord();
  });
  afterEach(async () => {
    await mock.stop();
  });

  const call = (method: string, path: string, body: unknown): Promise<Response> =>
    fetch(`${mock.apiBase}${path}`, { method, headers: { Authorization: `Bot ${MOCK_DISCORD_TOKEN}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const row = (buttons: unknown[]): unknown[] => [{ type: 1, components: buttons }];
  const button = (customId: string, label = 'Approve'): unknown => ({ type: 2, style: 3, label, custom_id: customId });

  it('refuses what the real service refuses: a long id or label, six buttons in a row, the same id twice', async () => {
    for (const components of [row([button('x'.repeat(101))]), row([button('a', 'L'.repeat(81))]), row(['a', 'b', 'c', 'd', 'e', 'f'].map((id) => button(id))), row([button('same'), button('same')]), row([]), [{ type: 2 }]]) {
      expect((await call('POST', `/channels/${CHANNEL}/messages`, { content: 'hello', components })).status).toBe(400);
    }
    expect(mock.messages).toEqual([]);
    expect((await call('POST', `/channels/${CHANNEL}/messages`, { content: 'hello', components: row([button('a'), button('b', 'Decline')]) })).status).toBe(200);
    expect(mock.messages[0]?.buttons).toEqual([
      { label: 'Approve', customId: 'a', style: 3 },
      { label: 'Decline', customId: 'b', style: 3 },
    ]);
  });

  it('an edit changes only what it names, and keeps what the message was posted with for a test to read', async () => {
    const posted = (await (await call('POST', `/channels/${CHANNEL}/messages`, { content: 'hello', components: row([button('a')]) })).json()) as { id: string };
    expect((await call('PATCH', `/channels/${CHANNEL}/messages/${posted.id}`, { components: [] })).status).toBe(200);
    expect(mock.messages[0]).toMatchObject({ content: 'hello', buttons: [], sentButtons: [{ customId: 'a' }] });
    expect((await call('PATCH', `/channels/${CHANNEL}/messages/${posted.id}`, { content: 'bye' })).status).toBe(200);
    expect(mock.messages[0]).toMatchObject({ content: 'bye', edits: ['hello', 'bye'], buttons: [] });
    expect((await call('PATCH', `/channels/${CHANNEL}/messages/${posted.id}`, {})).status).toBe(400);
  });
});

describe('half of a character', () => {
  it('is refused like any other form the real service cannot read: it is not UTF-8', async () => {
    const mock = await startMockDiscord();
    try {
      const call = async (method: string, path: string, body: unknown): Promise<number> =>
        (await fetch(`${mock.apiBase}${path}`, { method, headers: { Authorization: `Bot ${MOCK_DISCORD_TOKEN}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) })).status;
      const messages = '/channels/500000000000000001/messages';
      for (const content of ['a tree \ud83c', '\udf84 a tree']) {
        expect(await call('POST', messages, { content })).toBe(400);
        expect(await call('POST', '/interactions/1/token/callback', { type: 4, data: { content } })).toBe(400);
      }
      expect(mock.messages).toEqual([]);
      expect(await call('POST', messages, { content: 'a tree \u{1f384}' })).toBe(200);
      expect(await call('PATCH', `${messages}/${mock.messages[0]?.id ?? ''}`, { content: 'cut \ud83c' })).toBe(400);
      expect(mock.messages[0]?.edits ?? []).not.toContain('cut \ud83c');
    } finally {
      await mock.stop();
    }
  });
});

describe('mock message flags', () => {
  it('keeps the flags, refuses one that cannot be set when a message is made, and fetches a link for its preview unless told not to', async () => {
    const mock = await startMockDiscord();
    try {
      const post = (body: unknown): Promise<Response> =>
        fetch(`${mock.apiBase}/channels/500000000000000001/messages`, { method: 'POST', headers: { Authorization: `Bot ${MOCK_DISCORD_TOKEN}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      expect((await post({ content: 'see https://a.test/one' })).status).toBe(200);
      expect((await post({ content: 'see <https://a.test/two>' })).status).toBe(200);
      expect((await post({ content: 'see https://a.test/three', flags: 4 })).status).toBe(200);
      // 64 (ephemeral) belongs to answers to a press, not to an ordinary message.
      expect((await post({ content: 'no', flags: 64 })).status).toBe(400);
      expect(mock.messages.map((message) => message.flags)).toEqual([undefined, undefined, 4]);
      expect(mock.fetchedForPreview).toEqual(['https://a.test/one']);
    } finally {
      await mock.stop();
    }
  });
});
