import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import { decodeWsFrames, encodeWsFrame, wsAcceptKey } from './mockDiscord';
import { WAIT_MS } from './waits';

/**
 * A stand-in for Slack in Socket Mode, written from Slack's public
 * documentation (api.slack.com/apis/socket-mode and api.slack.com/web). It
 * answers `auth.test`, `apps.connections.open`, `chat.postMessage`,
 * `chat.update`, `users.info` and `conversations.info`, and serves the
 * WebSocket that `apps.connections.open` hands out: it says `hello`, sends
 * event envelopes, records the acknowledgements, and can ask the bot to
 * reconnect or drop the socket.
 *
 * It is not Slack: nothing here proves the bot works against the real
 * service.
 */

export const MOCK_SLACK_BOT_TOKEN = 'xoxb-000000000000-mock-bot-token-for-tests';
export const MOCK_SLACK_APP_TOKEN = 'xapp-1-A000000000-mock-app-token-for-tests';

export interface RecordedSlackRequest {
  /** The Web API method, e.g. `chat.postMessage`. */
  method: string;
  authorization: string | undefined;
  body: Record<string, unknown>;
  /** HTTP status; Slack's own refusals are 200 with `ok: false`. */
  status: number;
  ok: boolean;
}

export interface SlackBotMessage {
  ts: string;
  channel: string;
  text: string;
  edits: string[];
  threadTs?: string;
}

interface Connection {
  socket: Duplex;
  buffer: Buffer;
  open: boolean;
}

export class MockSlack {
  botToken = MOCK_SLACK_BOT_TOKEN;
  appToken = MOCK_SLACK_APP_TOKEN;
  bot = { user_id: 'U0BOT00001', user: 'shophelper', bot_id: 'B0BOT00001', team: 'Corner Shop', team_id: 'T000000001' };
  /** Display names `users.info` answers with. */
  users: Record<string, string> = {};
  /** Channel names `conversations.info` answers with. */
  channelNames: Record<string, string> = {};
  /** Replaces the address `apps.connections.open` hands out; for testing what the bot refuses. */
  socketUrlOverride: string | null = null;
  readonly requests: RecordedSlackRequest[] = [];
  readonly messages: SlackBotMessage[] = [];
  /** Every `envelope_id` the bot acknowledged, in order. */
  readonly acks: string[] = [];
  /** How many sockets were ever opened. */
  connectionCount = 0;
  private readonly server: Server;
  private port = 0;
  private readonly connections = new Set<Connection>();
  private nextTs = 1_700_000_000;
  private nextEnvelope = 1;
  private nextTicket = 1;
  private readonly tickets = new Set<string>();
  private failures: { method: string; status: number; retryAfter?: number; error?: string; remaining: number }[] = [];

  constructor() {
    this.server = createServer((req, res) => void this.handleHttp(req, res));
    this.server.on('upgrade', (req: IncomingMessage, socket: Duplex) => this.handleUpgrade(req, socket));
  }

  async start(): Promise<void> {
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    this.port = (this.server.address() as AddressInfo).port;
  }

  async stop(): Promise<void> {
    for (const c of this.connections) c.socket.destroy();
    this.connections.clear();
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  /** What to pass as `apiBase` (or WAIVEBOT_TEST_HOST's `slackApiBase`). */
  get apiBase(): string {
    return `http://127.0.0.1:${this.port}/api`;
  }

  get connected(): boolean {
    return [...this.connections].some((c) => c.open);
  }

  /** Polls until `check` returns something truthy; rejects when it has not by the limit, which is at least WAIT_MS (a limit for a failure, not a delay). */
  async waitFor<T>(check: () => T | undefined | null | false, timeoutMs = 4000, what = 'condition'): Promise<T> {
    const deadline = Date.now() + Math.max(timeoutMs, WAIT_MS);
    for (;;) {
      const value = check();
      if (value !== undefined && value !== null && value !== false) return value;
      if (Date.now() > deadline) throw new Error(`mock slack: timed out waiting for ${what}`);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }

  messagesIn(channel: string): SlackBotMessage[] {
    return this.messages.filter((m) => m.channel === channel);
  }

  calls(method: string): RecordedSlackRequest[] {
    return this.requests.filter((r) => r.method === method);
  }

  private ts(): string {
    this.nextTs += 1;
    return `${this.nextTs}.000100`;
  }

  /** Sends one Events API envelope to every open socket. Returns its `envelope_id`. */
  emitEvent(event: Record<string, unknown>): string {
    const envelopeId = `env-${this.nextEnvelope}`;
    this.nextEnvelope += 1;
    this.sendJson({ envelope_id: envelopeId, type: 'events_api', accepts_response_payload: false, payload: { type: 'event_callback', event_id: `Ev${this.nextEnvelope}`, event } });
    return envelopeId;
  }

  /** A direct message to the bot (`message.im`). */
  emitDm(user: string, text: string, channel = `D${user.slice(1)}`, extra: Record<string, unknown> = {}): string {
    return this.emitEvent({ type: 'message', channel_type: 'im', user, text, ts: this.ts(), channel, ...extra });
  }

  /** `app_mention`: the text carries the mention as Slack writes it. */
  emitMention(user: string, channel: string, text: string, extra: Record<string, unknown> = {}): string {
    return this.emitEvent({ type: 'app_mention', user, text: `<@${this.bot.user_id}> ${text}`, ts: this.ts(), channel, ...extra });
  }

  /** Any other envelope type (a slash command, an interactive payload); the bot must still acknowledge it. */
  emitOther(type: string, payload: Record<string, unknown> = {}): string {
    const envelopeId = `env-${this.nextEnvelope}`;
    this.nextEnvelope += 1;
    this.sendJson({ envelope_id: envelopeId, type, payload });
    return envelopeId;
  }

  /** Slack's own "this socket is about to go away" message. */
  sendDisconnect(reason: 'warning' | 'refresh_requested' | 'link_disabled'): void {
    this.sendJson({ type: 'disconnect', reason, debug_info: { host: 'mock' } });
  }

  /** Cuts every socket with no close frame, as a lost network does. */
  drop(): void {
    for (const c of this.connections) {
      c.open = false;
      c.socket.destroy();
    }
    this.connections.clear();
  }

  rateLimitNext(method: string, retryAfterSeconds: number, times = 1): void {
    this.failures.push({ method, status: 429, retryAfter: retryAfterSeconds, remaining: times });
  }

  /** The next `times` calls of `method` fail: with an HTTP status, or (status 200) with Slack's `ok: false` and `error`. */
  failNext(method: string, status: number, times = 1, error = 'internal_error'): void {
    this.failures.push({ method, status, error, remaining: times });
  }

  private sendJson(payload: unknown): void {
    const frame = encodeWsFrame(0x1, Buffer.from(JSON.stringify(payload), 'utf8'));
    for (const c of this.connections) if (c.open && !c.socket.destroyed) c.socket.write(frame);
  }

  private handleUpgrade(req: IncomingMessage, socket: Duplex): void {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const key = req.headers['sec-websocket-key'];
    const ticket = url.searchParams.get('ticket') ?? '';
    // The address is single-use, as the real one is.
    if (url.pathname !== '/link' || typeof key !== 'string' || !this.tickets.delete(ticket)) {
      socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
      return;
    }
    socket.write(['HTTP/1.1 101 Switching Protocols', 'Upgrade: websocket', 'Connection: Upgrade', `Sec-WebSocket-Accept: ${wsAcceptKey(key)}`, '', ''].join('\r\n'));
    const c: Connection = { socket, buffer: Buffer.alloc(0), open: true };
    this.connections.add(c);
    this.connectionCount += 1;
    socket.on('data', (chunk: Buffer) => {
      const { frames, rest } = decodeWsFrames(Buffer.concat([c.buffer, chunk]));
      c.buffer = rest;
      for (const frame of frames) {
        if (frame.opcode === 0x8) {
          if (c.open) socket.write(encodeWsFrame(0x8, frame.payload.subarray(0, 2)));
          c.open = false;
          socket.end();
        } else if (frame.opcode === 0x9) socket.write(encodeWsFrame(0xa, frame.payload));
        else if (frame.opcode === 0x1) {
          try {
            const parsed = JSON.parse(frame.payload.toString('utf8')) as { envelope_id?: unknown };
            if (typeof parsed.envelope_id === 'string') this.acks.push(parsed.envelope_id);
          } catch {
            // Not JSON: ignored, as Slack would.
          }
        }
      }
    });
    const gone = (): void => {
      c.open = false;
      this.connections.delete(c);
    };
    socket.on('close', gone);
    socket.on('error', gone);
    this.sendJson({ type: 'hello', num_connections: this.connections.size, connection_info: { app_id: 'A000000000' } });
  }

  private async handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    let body: Record<string, unknown> = {};
    try {
      const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      if (typeof parsed === 'object' && parsed !== null) body = parsed as Record<string, unknown>;
    } catch {
      body = {};
    }
    const method = new URL(req.url ?? '/', 'http://localhost').pathname.replace(/^\/api\//, '');
    const record: RecordedSlackRequest = { method, authorization: req.headers.authorization, body, status: 0, ok: false };
    this.requests.push(record);
    const reply = (status: number, json: Record<string, unknown>, headers: Record<string, string> = {}): void => {
      record.status = status;
      record.ok = json.ok === true;
      res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
      res.end(JSON.stringify(json));
    };
    const refuse = (error: string): void => reply(200, { ok: false, error });

    const failure = this.failures.find((f) => f.method === method && f.remaining > 0);
    if (failure !== undefined) {
      failure.remaining -= 1;
      if (failure.status === 429) return reply(429, { ok: false, error: 'ratelimited' }, { 'Retry-After': String(failure.retryAfter ?? 1) });
      return reply(failure.status, { ok: false, error: failure.error ?? 'internal_error' });
    }

    const bearer = (record.authorization ?? '').replace(/^Bearer /, '');
    if (method === 'apps.connections.open') {
      if (bearer !== this.appToken) return refuse(bearer === this.botToken ? 'not_allowed_token_type' : 'invalid_auth');
      const ticket = `ticket-${this.nextTicket}`;
      this.nextTicket += 1;
      this.tickets.add(ticket);
      return reply(200, { ok: true, url: this.socketUrlOverride ?? `ws://127.0.0.1:${this.port}/link?ticket=${ticket}` });
    }
    if (bearer !== this.botToken) return refuse(bearer === this.appToken ? 'not_allowed_token_type' : 'invalid_auth');

    switch (method) {
      case 'auth.test':
        return reply(200, { ok: true, url: 'https://cornershop.slack.com/', ...this.bot });
      case 'users.info': {
        const id = typeof body.user === 'string' ? body.user : '';
        const name = this.users[id];
        if (name === undefined) return refuse('user_not_found');
        return reply(200, { ok: true, user: { id, name: name.toLowerCase(), real_name: name, profile: { display_name: name } } });
      }
      case 'conversations.info': {
        const id = typeof body.channel === 'string' ? body.channel : '';
        const name = this.channelNames[id];
        if (name === undefined) return refuse('channel_not_found');
        return reply(200, { ok: true, channel: { id, name } });
      }
      case 'chat.postMessage': {
        if (typeof body.channel !== 'string' || typeof body.text !== 'string' || body.text === '') return refuse('no_text');
        const message: SlackBotMessage = { ts: this.ts(), channel: body.channel, text: body.text, edits: [], ...(typeof body.thread_ts === 'string' ? { threadTs: body.thread_ts } : {}) };
        this.messages.push(message);
        return reply(200, { ok: true, channel: body.channel, ts: message.ts });
      }
      case 'chat.update': {
        const message = this.messages.find((m) => m.ts === body.ts && m.channel === body.channel);
        if (message === undefined || typeof body.text !== 'string') return refuse('message_not_found');
        message.text = body.text;
        message.edits.push(body.text);
        return reply(200, { ok: true, channel: message.channel, ts: message.ts });
      }
      default:
        return refuse('unknown_method');
    }
  }
}

export async function startMockSlack(): Promise<MockSlack> {
  const mock = new MockSlack();
  await mock.start();
  return mock;
}
