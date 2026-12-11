import { beforeEach, describe, expect, it } from 'vitest';
import {
  createGatewayClient,
  GATEWAY_INTENTS,
} from '../../src/agent-host/gateway/discord/gatewayClient';
import type {
  GatewayClient,
  GatewayStatus,
} from '../../src/agent-host/gateway/discord/gatewayClient';
import { ManualClock } from '../fixtures/mockDiscord';

const TOKEN = 'unit-test-token.aaaaaaaaaaaa.bbbbbbbbbbbbbbbbbbbbbbbb';
const BASE_URL = 'wss://gateway.discord.gg';
const RESUME_URL = 'wss://gateway-us-east1-b.discord.gg';

interface Payload {
  op: number;
  d?: unknown;
}

/** A scripted socket: the test plays Discord's side by hand. */
class FakeSocket {
  static all: FakeSocket[] = [];
  readonly url: string;
  readonly sent: Payload[] = [];
  closedWith: number | undefined;
  private listeners = new Map<string, ((event: unknown) => void)[]>();

  constructor(url: string) {
    this.url = url;
    FakeSocket.all.push(this);
  }

  addEventListener(type: string, fn: (event: unknown) => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
  }

  send(data: string): void {
    this.sent.push(JSON.parse(data) as Payload);
  }

  close(code?: number): void {
    this.closedWith = code;
  }

  fromServer(payload: unknown): void {
    for (const fn of this.listeners.get('message') ?? []) fn({ data: JSON.stringify(payload) });
  }

  serverClose(code: number): void {
    for (const fn of this.listeners.get('close') ?? []) fn({ code });
  }

  ops(op: number): Payload[] {
    return this.sent.filter((p) => p.op === op);
  }
}

function latest(): FakeSocket {
  const s = FakeSocket.all.at(-1);
  if (s === undefined) throw new Error('no socket was opened');
  return s;
}

interface Harness {
  client: GatewayClient;
  clock: ManualClock;
  statuses: GatewayStatus[];
  dispatches: { type: string; data: unknown }[];
  logs: string[];
}

function harness(): Harness {
  const clock = new ManualClock();
  const statuses: GatewayStatus[] = [];
  const dispatches: { type: string; data: unknown }[] = [];
  const logs: string[] = [];
  const client = createGatewayClient({
    url: BASE_URL,
    token: TOKEN,
    clock,
    WebSocketImpl: FakeSocket as unknown as typeof WebSocket,
    onStatus: (s) => statuses.push(s),
    onDispatch: (type, data) => dispatches.push({ type, data }),
    isAllowedUrl: (url) => new URL(url).hostname.endsWith('.discord.gg'),
    log: (message, err) => logs.push(`${message} ${err instanceof Error ? err.message : ''}`),
  });
  return { client, clock, statuses, dispatches, logs };
}

/** Connects and completes the handshake up to Ready. */
function ready(h: Harness): FakeSocket {
  h.client.start();
  const socket = latest();
  socket.fromServer({ op: 10, d: { heartbeat_interval: 45_000 } });
  socket.fromServer({
    op: 0,
    t: 'READY',
    s: 1,
    d: { session_id: 'sess-1', resume_gateway_url: RESUME_URL },
  });
  return socket;
}

beforeEach(() => {
  FakeSocket.all = [];
});

describe('gateway client', () => {
  it('connects with v10 JSON, identifies after Hello and reports Ready', () => {
    const h = harness();
    h.client.start();
    const socket = latest();
    expect(socket.url).toBe(`${BASE_URL}/?v=10&encoding=json`);
    expect(socket.sent).toEqual([]);

    socket.fromServer({ op: 10, d: { heartbeat_interval: 45_000 } });
    expect(socket.ops(2)).toHaveLength(1);
    const identify = socket.ops(2)[0]?.d as {
      token: string;
      intents: number;
      properties: Record<string, string>;
    };
    expect(identify.token).toBe(TOKEN);
    expect(identify.intents).toBe(GATEWAY_INTENTS);
    // Guilds, guild messages and direct messages only: nothing privileged.
    expect(GATEWAY_INTENTS).toBe(1 + 512 + 4096);
    expect(identify.intents & (1 << 15)).toBe(0);
    expect(identify.properties.browser).toBe('waivebot');

    socket.fromServer({
      op: 0,
      t: 'READY',
      s: 1,
      d: { session_id: 'sess-1', resume_gateway_url: RESUME_URL },
    });
    expect(h.statuses).toEqual([{ state: 'connecting' }, { state: 'ready', sessionId: 'sess-1' }]);
    expect(h.dispatches.map((d) => d.type)).toEqual(['READY']);
  });

  it('sends the first heartbeat after interval x jitter, then one per interval with the last sequence', () => {
    const h = harness();
    h.clock.randomValue = 0.2;
    const socket = ready(h);
    h.clock.advance(8_999);
    expect(socket.ops(1)).toHaveLength(0);
    h.clock.advance(1);
    expect(socket.ops(1)).toEqual([{ op: 1, d: 1 }]);
    socket.fromServer({ op: 11 });

    socket.fromServer({ op: 0, t: 'MESSAGE_CREATE', s: 7, d: {} });
    h.clock.advance(44_999);
    expect(socket.ops(1)).toHaveLength(1);
    h.clock.advance(1);
    expect(socket.ops(1)[1]).toEqual({ op: 1, d: 7 });
  });

  it('answers a heartbeat request from the server at once', () => {
    const h = harness();
    const socket = ready(h);
    socket.fromServer({ op: 1 });
    expect(socket.ops(1)).toEqual([{ op: 1, d: 1 }]);
  });

  it('treats a missed heartbeat ACK as a dead connection and resumes on the resume URL', () => {
    const h = harness();
    const socket = ready(h);
    h.clock.advance(22_500);
    expect(socket.ops(1)).toHaveLength(1);
    // No ACK arrives. At the next beat the client gives up on this socket.
    h.clock.advance(45_000);
    expect(socket.ops(1)).toHaveLength(1);
    expect(socket.closedWith).toBe(4000);
    expect(h.statuses.at(-1)).toMatchObject({ state: 'reconnecting', resume: true });

    h.clock.advance(0);
    const next = latest();
    expect(next).not.toBe(socket);
    expect(next.url).toBe(`${RESUME_URL}/?v=10&encoding=json`);
    next.fromServer({ op: 10, d: { heartbeat_interval: 45_000 } });
    expect(next.ops(2)).toHaveLength(0);
    expect(next.ops(6)).toEqual([{ op: 6, d: { token: TOKEN, session_id: 'sess-1', seq: 1 } }]);
    next.fromServer({ op: 0, t: 'RESUMED', s: 2, d: {} });
    expect(h.statuses.at(-1)).toEqual({ state: 'resumed' });

    // Late events from the abandoned socket change nothing.
    socket.serverClose(1006);
    expect(FakeSocket.all).toHaveLength(2);
  });

  it('reconnects and resumes when asked to (opcode 7)', () => {
    const h = harness();
    const socket = ready(h);
    socket.fromServer({ op: 7, d: null });
    expect(socket.closedWith).toBe(4000);
    h.clock.advance(0);
    const next = latest();
    expect(next.url.startsWith(RESUME_URL)).toBe(true);
    next.fromServer({ op: 10, d: { heartbeat_interval: 45_000 } });
    expect(next.ops(6)).toHaveLength(1);
  });

  it('starts a new session after a non-resumable invalid session, after a short wait', () => {
    const h = harness();
    const socket = ready(h);
    socket.fromServer({ op: 9, d: false });
    expect(socket.closedWith).toBe(4000);
    // random 0.5 -> 1000 + 2000 ms
    h.clock.advance(2_999);
    expect(FakeSocket.all).toHaveLength(1);
    h.clock.advance(1);
    const next = latest();
    expect(next.url).toBe(`${BASE_URL}/?v=10&encoding=json`);
    next.fromServer({ op: 10, d: { heartbeat_interval: 45_000 } });
    expect(next.ops(2)).toHaveLength(1);
    expect(next.ops(6)).toHaveLength(0);
  });

  it('resumes after a resumable invalid session', () => {
    const h = harness();
    const socket = ready(h);
    socket.fromServer({ op: 9, d: true });
    h.clock.advance(5_000);
    const next = latest();
    expect(next).not.toBe(socket);
    next.fromServer({ op: 10, d: { heartbeat_interval: 45_000 } });
    expect(next.ops(6)).toHaveLength(1);
  });

  it.each([
    [4004, 'bad-token'],
    [4014, 'intents'],
    [4013, 'intents'],
    [4011, 'other'],
  ])('stops for good on close code %i', (code, reason) => {
    const h = harness();
    const socket = ready(h);
    socket.serverClose(code);
    expect(h.statuses.at(-1)).toEqual({ state: 'fatal', code, reason });
    h.clock.advance(10 * 60_000);
    expect(FakeSocket.all).toHaveLength(1);
  });

  it('backs off exponentially while the connection keeps failing, and resets after Ready', () => {
    const h = harness();
    h.client.start();
    const delays: number[] = [];
    for (let i = 0; i < 9; i += 1) {
      latest().serverClose(1006);
      const status = h.statuses.at(-1);
      if (status?.state !== 'reconnecting') throw new Error('expected a reconnect');
      delays.push(status.delayMs);
      h.clock.advance(status.delayMs);
    }
    // random 0.5 -> 75% of 1 s, 2 s, 4 s ... capped at 60 s.
    expect(delays).toEqual([0, 750, 1500, 3000, 6000, 12_000, 24_000, 45_000, 45_000]);
    expect(FakeSocket.all).toHaveLength(10);

    const socket = latest();
    socket.fromServer({ op: 10, d: { heartbeat_interval: 45_000 } });
    socket.fromServer({
      op: 0,
      t: 'READY',
      s: 1,
      d: { session_id: 's', resume_gateway_url: RESUME_URL },
    });
    socket.serverClose(1006);
    expect(h.statuses.at(-1)).toMatchObject({ state: 'reconnecting', delayMs: 0, resume: true });
  });

  it('starts a new session after close codes that end the old one', () => {
    const h = harness();
    const socket = ready(h);
    socket.serverClose(4009);
    expect(h.statuses.at(-1)).toMatchObject({ state: 'reconnecting', resume: false });
    h.clock.advance(0);
    expect(latest().url.startsWith(BASE_URL)).toBe(true);
  });

  it('ignores a resume address outside the allowed hosts', () => {
    const h = harness();
    h.client.start();
    const socket = latest();
    socket.fromServer({ op: 10, d: { heartbeat_interval: 45_000 } });
    socket.fromServer({
      op: 0,
      t: 'READY',
      s: 1,
      d: { session_id: 's', resume_gateway_url: 'wss://evil.example' },
    });
    socket.serverClose(1006);
    h.clock.advance(0);
    expect(latest().url.startsWith(BASE_URL)).toBe(true);
  });

  it('gives up on a connection that never says Hello', () => {
    const h = harness();
    h.client.start();
    const socket = latest();
    h.clock.advance(30_000);
    expect(socket.closedWith).toBe(4000);
    h.clock.advance(0);
    expect(FakeSocket.all).toHaveLength(2);
  });

  it('stops cleanly and does not reconnect', () => {
    const h = harness();
    const socket = ready(h);
    h.client.stop();
    expect(socket.closedWith).toBe(1000);
    expect(h.statuses.at(-1)).toEqual({ state: 'stopped' });
    socket.serverClose(1000);
    h.clock.advance(10 * 60_000);
    expect(FakeSocket.all).toHaveLength(1);
    expect(h.clock.pending).toBe(0);
    h.client.stop();
    expect(h.statuses.filter((s) => s.state === 'stopped')).toHaveLength(1);
  });

  it('never puts the token in a status or a log line', () => {
    const h = harness();
    const socket = ready(h);
    h.clock.advance(22_500);
    h.clock.advance(45_000);
    h.clock.advance(0);
    latest().serverClose(4004);
    void socket;
    expect(JSON.stringify(h.statuses)).not.toContain(TOKEN);
    expect(h.logs.join('\n')).not.toContain(TOKEN);
    expect(h.logs.length).toBeGreaterThan(0);
  });
});
