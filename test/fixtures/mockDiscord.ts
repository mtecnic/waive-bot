import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import { WAIT_MS } from './waits';

/**
 * In-process stand-in for Discord: the REST routes the bot uses and a gateway
 * websocket. Uses only node built-ins so it can be imported from vitest and
 * from a Playwright test alike. The websocket side implements just enough of
 * RFC 6455 for one JSON text protocol: text frames, client masking,
 * ping/pong and close.
 */

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MESSAGE_CONTENT_INTENT = 1 << 15;

// ---- websocket frames (exported for their own tests) ----------------------------

export interface WsFrame {
  fin: boolean;
  opcode: number;
  payload: Buffer;
}

/** Builds one frame. Servers send unmasked frames; `mask` exists so tests can play the client. */
export function encodeWsFrame(opcode: number, payload: Buffer, mask?: Buffer): Buffer {
  const len = payload.length;
  const maskBit = mask !== undefined ? 0x80 : 0;
  let header: Buffer;
  if (len < 126) {
    header = Buffer.from([0x80 | opcode, maskBit | len]);
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = maskBit | 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = maskBit | 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  if (mask === undefined) return Buffer.concat([header, payload]);
  const masked = Buffer.alloc(len);
  for (let i = 0; i < len; i += 1) masked[i] = (payload[i] ?? 0) ^ (mask[i % 4] ?? 0);
  return Buffer.concat([header, mask, masked]);
}

/** Takes complete frames off the front of `buffer`; `rest` is the unfinished tail. */
export function decodeWsFrames(buffer: Buffer): { frames: WsFrame[]; rest: Buffer } {
  const frames: WsFrame[] = [];
  let offset = 0;
  for (;;) {
    if (buffer.length - offset < 2) break;
    const b0 = buffer[offset] ?? 0;
    const b1 = buffer[offset + 1] ?? 0;
    const masked = (b1 & 0x80) !== 0;
    let len = b1 & 0x7f;
    let pos = offset + 2;
    if (len === 126) {
      if (buffer.length - pos < 2) break;
      len = buffer.readUInt16BE(pos);
      pos += 2;
    } else if (len === 127) {
      if (buffer.length - pos < 8) break;
      len = Number(buffer.readBigUInt64BE(pos));
      pos += 8;
    }
    const maskLen = masked ? 4 : 0;
    if (buffer.length - pos < maskLen + len) break;
    const mask = masked ? buffer.subarray(pos, pos + 4) : undefined;
    pos += maskLen;
    const payload = Buffer.from(buffer.subarray(pos, pos + len));
    if (mask !== undefined)
      for (let i = 0; i < len; i += 1) payload[i] = (payload[i] ?? 0) ^ (mask[i % 4] ?? 0);
    frames.push({ fin: (b0 & 0x80) !== 0, opcode: b0 & 0x0f, payload });
    offset = pos + len;
  }
  return { frames, rest: buffer.subarray(offset) };
}

export function wsAcceptKey(clientKey: string): string {
  return createHash('sha1')
    .update(clientKey + WS_GUID)
    .digest('base64');
}

// ---- the mock ----------------------------------------------------------------

export interface MockUser {
  id: string;
  username: string;
  global_name?: string;
  bot?: boolean;
}

export interface MockGuild {
  id: string;
  name: string;
  /** `type` defaults to 0 (text). */
  channels: { id: string; name: string; type?: number }[];
  /** Threads, each inside one of the channels. `type` defaults to 11 (public thread). */
  threads?: { id: string; name: string; parentId: string; type?: number }[];
}

export interface MockDiscordOptions {
  /** The only token the server accepts. */
  token?: string;
  botUser?: MockUser;
  applicationId?: string;
  guilds?: MockGuild[];
  heartbeatIntervalMs?: number;
}

export interface RecordedDiscordRequest {
  method: string;
  path: string;
  authorization: string | undefined;
  body: unknown;
  status: number;
}

/** A message the bot posted, with every later edit. */
export interface BotMessage {
  id: string;
  /** A channel id, or `interaction:<token>` for answers to a command. */
  channelId: string;
  content: string;
  /** Content after each edit, oldest first. */
  edits: string[];
  replyTo?: string;
  allowedMentions: unknown;
  /** Server-side arrival time (Date.now) of the post and of each edit. */
  times: number[];
  /** The buttons under the message as they are now, in order. Empty when it has none (or lost them in an edit). */
  buttons: MockButton[];
  /** The buttons the message was posted with, whatever an edit did to them since. Absent for a message that never had any. */
  sentButtons?: MockButton[];
  /** True for a follow-up only the person who pressed can see. */
  ephemeral?: boolean;
  /** The message flags it was posted with (resources/message.mdx, Message Flags); 4 asks for no link previews. Absent when none were given. */
  flags?: number;
}

/** SUPPRESS_EMBEDS, SUPPRESS_NOTIFICATIONS, IS_VOICE_MESSAGE and IS_COMPONENTS_V2: the only flags the real service takes when a message is made. */
const FLAGS_WHEN_MADE = (1 << 2) | (1 << 12) | (1 << 13) | (1 << 15);

/** The links in a text the real service would fetch to draw a preview: those not between angle brackets. */
function previewed(content: string): string[] {
  return [...content.matchAll(/(<)?(https?:\/\/[^\s<>]+)(>)?/gi)].flatMap((found) => (found[1] !== undefined && found[3] !== undefined ? [] : [found[2] as string]));
}

/** One button of a message (components/reference.mdx, Button). */
export interface MockButton {
  label: string;
  customId: string;
  /** 1 primary, 2 secondary, 3 success, 4 danger. */
  style: number;
}

/**
 * Reads the `components` of a request body as the real service would accept them: action rows (type 1) of at
 * most five buttons (type 2) with a label of at most 80 characters and a `custom_id` of at most 100, each id
 * used once in the message. Null for anything else, which the real service answers with 400.
 */
function readButtons(components: unknown): MockButton[] | null {
  if (components === undefined) return [];
  if (!Array.isArray(components) || components.length > 5) return null;
  const buttons: MockButton[] = [];
  for (const row of components as { type?: unknown; components?: unknown }[]) {
    if (typeof row !== 'object' || row === null || row.type !== 1 || !Array.isArray(row.components) || row.components.length === 0 || row.components.length > 5) return null;
    for (const b of row.components as { type?: unknown; style?: unknown; label?: unknown; custom_id?: unknown }[]) {
      if (typeof b !== 'object' || b === null || b.type !== 2) return null;
      if (typeof b.label !== 'string' || b.label === '' || b.label.length > 80) return null;
      if (typeof b.custom_id !== 'string' || b.custom_id === '' || b.custom_id.length > 100) return null;
      if (typeof b.style !== 'number' || b.style < 1 || b.style > 4) return null;
      buttons.push({ label: b.label, customId: b.custom_id, style: b.style });
    }
  }
  return new Set(buttons.map((b) => b.customId)).size === buttons.length ? buttons : null;
}

export interface InteractionCallback {
  interactionId: string;
  token: string;
  /** 4 is an immediate message, 5 is "thinking" (deferred), 6 is a deferred update of the message a button sits under. */
  type: number;
  content?: string;
  ephemeral: boolean;
}

export interface EmitMessageOptions {
  channelId: string;
  /** Leave out for a direct message. */
  guildId?: string;
  author: MockUser;
  content: string;
  mentionBot?: boolean;
  /** Role ids mentioned. Like the real service, a role mention alone does not make the content visible. */
  mentionRoles?: string[];
  type?: number;
}

export interface EmitInteractionOptions {
  channelId: string;
  guildId?: string;
  user: MockUser;
  question: string;
  commandName?: string;
}

export interface EmitButtonOptions {
  /** The channel the press is reported from. */
  channelId: string;
  /** Leave out for a press in a direct message. */
  guildId?: string;
  user: MockUser;
  /** The message the button sits under. */
  messageId: string;
  customId: string;
  /** The type of the channel as the service reports it; 1 (a direct message) without a guild, 0 with one, unless given. */
  channelType?: number;
}

interface GatewayConnection {
  socket: Duplex;
  buffer: Buffer;
  fragments: Buffer[];
  identified: boolean;
  intents: number;
  open: boolean;
}

/** The application the stand-in says its bot is. Settings that have people in them before the bot connects need it: without it, they belong to nobody's bot. */
export const MOCK_DISCORD_APPLICATION_ID = '100000000000000002';
export const MOCK_DISCORD_TOKEN = 'mock-bot-token.abcDEF123456.zyxwvu-987654321_ABC';

export class MockDiscord {
  /** The only token accepted. Assign a new one to play "Reset Token" in the portal. */
  token: string;
  botUser: MockUser;
  readonly applicationId: string;
  guilds: MockGuild[];

  /** Every REST request, oldest first. */
  readonly requests: RecordedDiscordRequest[] = [];
  readonly messages: BotMessage[] = [];
  /** Addresses the service fetched by itself to draw a preview, as the real one does for a link in a message that does not ask it not to. */
  readonly fetchedForPreview: string[] = [];
  readonly typing: string[] = [];
  readonly interactionCallbacks: InteractionCallback[] = [];
  readonly registeredCommands: unknown[] = [];
  /** Identify payloads (`d`), oldest first. */
  readonly identifies: Record<string, unknown>[] = [];
  readonly resumes: Record<string, unknown>[] = [];
  /** Sequence numbers the bot sent in heartbeats. */
  readonly heartbeats: (number | null)[] = [];
  /** Close codes received from the bot. */
  readonly clientCloses: number[] = [];
  connectionCount = 0;

  /** When false, heartbeats are swallowed, as on a dead connection. */
  ackHeartbeats = true;
  /** When set, Identify is answered by closing with this code (4014 = disallowed intents). */
  closeOnIdentify: number | null = null;
  /** When true, a Resume is answered with Invalid Session (not resumable). */
  rejectResume = false;

  private readonly server: Server;
  private readonly heartbeatIntervalMs: number;
  private connections = new Set<GatewayConnection>();
  private seq = 0;
  private nextId = 900_000_000_000_000_000n;
  private sessionId = 'mock-session-1';
  private sessionCount = 1;
  private rateLimits: { match: string; retryAfter: number; remaining: number; global: boolean }[] =
    [];
  private failures: { match: string; status: number; remaining: number }[] = [];
  private port = 0;

  constructor(opts: MockDiscordOptions = {}) {
    this.token = opts.token ?? MOCK_DISCORD_TOKEN;
    this.botUser = opts.botUser ?? {
      id: '100000000000000001',
      username: 'waivebot-test',
      bot: true,
    };
    this.applicationId = opts.applicationId ?? MOCK_DISCORD_APPLICATION_ID;
    this.guilds = opts.guilds ?? [];
    this.heartbeatIntervalMs = opts.heartbeatIntervalMs ?? 45_000;
    this.server = createServer((req, res) => void this.handleHttp(req, res));
    this.server.on('upgrade', (req: IncomingMessage, socket: Duplex) =>
      this.handleUpgrade(req, socket),
    );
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

  /** What to pass as `apiBase` (or WAIVEBOT_TEST_DISCORD_API). */
  get apiBase(): string {
    return `http://127.0.0.1:${this.port}/api/v10`;
  }

  get gatewayUrl(): string {
    return `ws://127.0.0.1:${this.port}/gateway`;
  }

  get connected(): boolean {
    return [...this.connections].some((c) => c.identified && c.open);
  }

  // ---- helpers for tests ----

  newId(): string {
    this.nextId += 1n;
    return this.nextId.toString();
  }

  /**
   * Polls until `check` returns something truthy; rejects when it has not by the limit. The limit is for a
   * failure and never a delay, so it is at least the one every test waits by (WAIT_MS, longer on a slow machine)
   * however short a time the caller named.
   */
  async waitFor<T>(
    check: () => T | undefined | null | false,
    timeoutMs = 4000,
    what = 'condition',
  ): Promise<T> {
    const deadline = Date.now() + Math.max(timeoutMs, WAIT_MS);
    for (;;) {
      const value = check();
      if (value !== undefined && value !== null && value !== false) return value;
      if (Date.now() > deadline) throw new Error(`mock discord: timed out waiting for ${what}`);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }

  waitForConnected(timeoutMs?: number): Promise<boolean> {
    return this.waitFor(() => this.connected, timeoutMs, 'the bot to identify');
  }

  messagesIn(channelId: string): BotMessage[] {
    return this.messages.filter((m) => m.channelId === channelId);
  }

  /** Sends MESSAGE_CREATE. Content is blanked exactly when the real service would blank it. */
  emitMessage(opts: EmitMessageOptions): string {
    const id = this.newId();
    for (const c of this.connections) {
      if (!c.identified) continue;
      const isDm = opts.guildId === undefined;
      const visible =
        isDm || opts.mentionBot === true || (c.intents & MESSAGE_CONTENT_INTENT) !== 0;
      this.dispatchTo(c, 'MESSAGE_CREATE', {
        id,
        type: opts.type ?? 0,
        channel_id: opts.channelId,
        ...(opts.guildId !== undefined ? { guild_id: opts.guildId } : {}),
        author: opts.author,
        content: visible ? opts.content : '',
        mentions: opts.mentionBot === true ? [this.botUser] : [],
        mention_roles: opts.mentionRoles ?? [],
        mention_everyone: false,
        timestamp: new Date().toISOString(),
      });
    }
    return id;
  }

  emitDm(author: MockUser, content: string, channelId = `5${author.id.slice(1)}`): string {
    return this.emitMessage({ channelId, author, content });
  }

  /** Sends INTERACTION_CREATE for a slash command and returns its id and token. */
  emitInteraction(opts: EmitInteractionOptions): { id: string; token: string } {
    const id = this.newId();
    const token = `itoken-${id}`;
    const inGuild = opts.guildId !== undefined;
    this.dispatch('INTERACTION_CREATE', {
      id,
      application_id: this.applicationId,
      type: 2,
      token,
      version: 1,
      channel_id: opts.channelId,
      ...(inGuild ? { guild_id: opts.guildId, member: { user: opts.user } } : { user: opts.user }),
      data: {
        id: this.newId(),
        name: opts.commandName ?? 'ask',
        type: 1,
        options: [{ name: 'question', type: 3, value: opts.question }],
      },
    });
    return { id, token };
  }

  /**
   * Sends INTERACTION_CREATE for a pressed button (interaction type 3, component type 2) and returns its id and
   * token. The press is reported as given: the mock does not check that the button exists, so a test can play
   * a press the real service would never deliver.
   */
  emitButton(opts: EmitButtonOptions): { id: string; token: string } {
    const id = this.newId();
    const token = `itoken-${id}`;
    const inGuild = opts.guildId !== undefined;
    this.dispatch('INTERACTION_CREATE', {
      id,
      application_id: this.applicationId,
      type: 3,
      token,
      version: 1,
      channel_id: opts.channelId,
      channel: { id: opts.channelId, type: opts.channelType ?? (inGuild ? 0 : 1) },
      ...(inGuild ? { guild_id: opts.guildId, member: { user: opts.user } } : { user: opts.user }),
      message: { id: opts.messageId, channel_id: opts.channelId, author: this.botUser },
      data: { custom_id: opts.customId, component_type: 2 },
    });
    return { id, token };
  }

  /** Presses the button with this label under one of the bot's messages, as the person the message was sent to would. */
  pressButton(message: BotMessage, label: string, user: MockUser): { id: string; token: string } {
    const button = message.buttons.find((b) => b.label === label);
    if (button === undefined) throw new Error(`mock discord: the message has no button "${label}"`);
    return this.emitButton({ channelId: message.channelId, user, messageId: message.id, customId: button.customId });
  }

  /** Sends any dispatch to every identified connection. */
  dispatch(type: string, data: unknown): void {
    for (const c of this.connections) if (c.identified) this.dispatchTo(c, type, data);
  }

  /** Opcode 7: the bot should reconnect and resume. */
  requestReconnect(): void {
    for (const c of this.connections) this.sendJson(c, { op: 7, d: null });
  }

  /** Opcode 9. With `resumable` false the session is thrown away. */
  invalidateSession(resumable: boolean): void {
    if (!resumable) this.newSession();
    for (const c of this.connections) this.sendJson(c, { op: 9, d: resumable });
  }

  /** Closes every gateway connection with a websocket close code. */
  closeGateway(code: number): void {
    for (const c of this.connections) this.closeConnection(c, code);
  }

  /** Cuts the TCP connection without a close frame. */
  dropGateway(): void {
    for (const c of this.connections) c.socket.destroy();
  }

  /** The next `times` requests whose "METHOD /path" contains `match` get a 429. */
  rateLimitNext(match: string, retryAfterSeconds: number, times = 1, global = false): void {
    this.rateLimits.push({ match, retryAfter: retryAfterSeconds, remaining: times, global });
  }

  /**
   * The next `times` requests whose "METHOD /path" contains `match` get this status. A `match` that ends in `$`
   * must be the whole of it: 'GET /users/@me$' fails the bot's "who am I" and leaves 'GET /users/@me/guilds'
   * alone. Without that, a list of servers still on its way from an earlier connection could use up a failure
   * meant for the next start.
   */
  failNext(match: string, status: number, times = 1): void {
    this.failures.push({ match, status, remaining: times });
  }

  // ---- gateway ----

  private newSession(): void {
    this.sessionCount += 1;
    this.sessionId = `mock-session-${this.sessionCount}`;
    this.seq = 0;
  }

  private sendFrame(c: GatewayConnection, opcode: number, payload: Buffer): void {
    if (!c.open || c.socket.destroyed) return;
    c.socket.write(encodeWsFrame(opcode, payload));
  }

  private sendJson(c: GatewayConnection, payload: unknown): void {
    this.sendFrame(c, 0x1, Buffer.from(JSON.stringify(payload), 'utf8'));
  }

  private dispatchTo(c: GatewayConnection, type: string, data: unknown): void {
    this.seq += 1;
    this.sendJson(c, { op: 0, t: type, s: this.seq, d: data });
  }

  private closeConnection(c: GatewayConnection, code: number): void {
    if (!c.open) return;
    const payload = Buffer.alloc(2);
    payload.writeUInt16BE(code, 0);
    this.sendFrame(c, 0x8, payload);
    c.open = false;
    c.socket.end();
  }

  private handleUpgrade(req: IncomingMessage, socket: Duplex): void {
    const key = req.headers['sec-websocket-key'];
    if (typeof key !== 'string' || !(req.url ?? '').startsWith('/gateway')) {
      socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
      return;
    }
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${wsAcceptKey(key)}\r\n\r\n`,
    );
    const c: GatewayConnection = {
      socket,
      buffer: Buffer.alloc(0),
      fragments: [],
      identified: false,
      intents: 0,
      open: true,
    };
    this.connections.add(c);
    this.connectionCount += 1;
    socket.on('data', (chunk: Buffer) => this.onSocketData(c, chunk));
    socket.on('error', () => undefined);
    socket.on('close', () => {
      c.open = false;
      this.connections.delete(c);
    });
    this.sendJson(c, { op: 10, d: { heartbeat_interval: this.heartbeatIntervalMs } });
  }

  private onSocketData(c: GatewayConnection, chunk: Buffer): void {
    const { frames, rest } = decodeWsFrames(Buffer.concat([c.buffer, chunk]));
    c.buffer = rest;
    for (const frame of frames) {
      switch (frame.opcode) {
        case 0x0:
        case 0x1: {
          c.fragments.push(frame.payload);
          if (!frame.fin) break;
          const text = Buffer.concat(c.fragments).toString('utf8');
          c.fragments = [];
          this.onGatewayPayload(c, text);
          break;
        }
        case 0x8: {
          this.clientCloses.push(frame.payload.length >= 2 ? frame.payload.readUInt16BE(0) : 1005);
          // Echo the close frame, as the protocol requires, then hang up.
          this.sendFrame(c, 0x8, frame.payload.subarray(0, 2));
          c.open = false;
          c.socket.end();
          break;
        }
        case 0x9:
          this.sendFrame(c, 0xa, frame.payload);
          break;
        default:
          break;
      }
    }
  }

  private onGatewayPayload(c: GatewayConnection, text: string): void {
    let payload: { op?: unknown; d?: unknown };
    try {
      payload = JSON.parse(text) as typeof payload;
    } catch {
      this.closeConnection(c, 4002);
      return;
    }
    const d = (typeof payload.d === 'object' && payload.d !== null ? payload.d : {}) as Record<
      string,
      unknown
    >;
    switch (payload.op) {
      case 1:
        this.heartbeats.push(typeof payload.d === 'number' ? payload.d : null);
        if (this.ackHeartbeats) this.sendJson(c, { op: 11 });
        return;
      case 2: {
        this.identifies.push(d);
        if (d.token !== this.token) return this.closeConnection(c, 4004);
        if (this.closeOnIdentify !== null) return this.closeConnection(c, this.closeOnIdentify);
        if (c.identified) return this.closeConnection(c, 4005);
        c.identified = true;
        c.intents = typeof d.intents === 'number' ? d.intents : 0;
        this.dispatchTo(c, 'READY', {
          v: 10,
          user: this.botUser,
          guilds: this.guilds.map((g) => ({ id: g.id, unavailable: true })),
          session_id: this.sessionId,
          resume_gateway_url: this.gatewayUrl,
          application: { id: this.applicationId, flags: 0 },
        });
        return;
      }
      case 6: {
        this.resumes.push(d);
        if (d.token !== this.token) return this.closeConnection(c, 4004);
        if (this.rejectResume || d.session_id !== this.sessionId) {
          this.newSession();
          this.sendJson(c, { op: 9, d: false });
          return;
        }
        c.identified = true;
        // The real service remembers a session's intents; the mock only ever serves one bot.
        c.intents =
          typeof this.identifies.at(-1)?.intents === 'number'
            ? (this.identifies.at(-1)?.intents as number)
            : 0;
        this.dispatchTo(c, 'RESUMED', {});
        return;
      }
      default:
        if (!c.identified) this.closeConnection(c, 4003);
    }
  }

  // ---- REST ----

  private async handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const raw = Buffer.concat(chunks).toString('utf8');
    let body: unknown;
    try {
      body = raw === '' ? undefined : JSON.parse(raw);
    } catch {
      body = raw;
    }
    const method = req.method ?? 'GET';
    const url = new URL(req.url ?? '/', 'http://localhost');
    const path = url.pathname.replace(/^\/api\/v10/, '');
    const record: RecordedDiscordRequest = {
      method,
      path,
      authorization: req.headers.authorization,
      body,
      status: 0,
    };
    this.requests.push(record);

    const reply = (status: number, json?: unknown, headers: Record<string, string> = {}): void => {
      record.status = status;
      res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
      res.end(json === undefined ? '' : JSON.stringify(json));
    };

    const signature = `${method} ${path}`;
    const limit = this.rateLimits.find((r) => r.remaining > 0 && signature.includes(r.match));
    if (limit !== undefined) {
      limit.remaining -= 1;
      return reply(
        429,
        {
          message: 'You are being rate limited.',
          retry_after: limit.retryAfter,
          global: limit.global,
        },
        {
          'Retry-After': String(Math.ceil(limit.retryAfter)),
          'X-RateLimit-Remaining': '0',
          'X-RateLimit-Reset-After': String(limit.retryAfter),
          'X-RateLimit-Bucket': 'mockbucket',
          ...(limit.global ? { 'X-RateLimit-Global': 'true' } : {}),
        },
      );
    }
    const failure = this.failures.find((f) => f.remaining > 0 && (f.match.endsWith('$') ? signature === f.match.slice(0, -1) : signature.includes(f.match)));
    if (failure !== undefined) {
      failure.remaining -= 1;
      return reply(failure.status, { message: 'mock failure', code: 0 });
    }

    const parts = path.split('/').filter((p) => p !== '');
    const [p0, p1, p2, p3, p4] = parts;
    const needsAuth = p0 !== 'interactions' && p0 !== 'webhooks';
    if (needsAuth && req.headers.authorization !== `Bot ${this.token}`) {
      return reply(401, { message: '401: Unauthorized', code: 0 });
    }
    const content = (): string =>
      String((body as { content?: unknown } | undefined)?.content ?? '');
    // Too long, empty, or with half of a character in it that has two halves (an emoji cut in the middle), which is not UTF-8 any more.
    const unfit = (text = content()): boolean => text.length > 2000 || text.length === 0 || /\p{Cs}/u.test(text);
    const invalidForm = { message: 'Invalid Form Body', code: 50035 };

    if (method === 'GET' && path === '/users/@me') return reply(200, this.botUser);
    if (method === 'GET' && path === '/applications/@me')
      return reply(200, { id: this.applicationId, name: 'mock' });
    if (method === 'GET' && path === '/gateway/bot') {
      return reply(200, {
        url: this.gatewayUrl,
        shards: 1,
        session_start_limit: { total: 1000, remaining: 999, reset_after: 0, max_concurrency: 1 },
      });
    }
    if (method === 'GET' && path === '/users/@me/guilds') {
      return reply(
        200,
        this.guilds.map((g) => ({ id: g.id, name: g.name })),
      );
    }
    if (method === 'POST' && path === '/users/@me/channels') {
      const recipient = String(
        (body as { recipient_id?: unknown } | undefined)?.recipient_id ?? '',
      );
      return reply(200, { id: `5${recipient.slice(1)}`, type: 1 });
    }
    if (method === 'GET' && p0 === 'guilds' && p2 === 'channels' && parts.length === 3) {
      const guild = this.guilds.find((g) => g.id === p1);
      if (guild === undefined) return reply(404, { message: 'Unknown Guild', code: 10004 });
      return reply(
        200,
        guild.channels.map((c, position) => ({
          id: c.id,
          name: c.name,
          type: c.type ?? 0,
          position,
          guild_id: guild.id,
        })),
      );
    }
    if (method === 'GET' && p0 === 'channels' && parts.length === 2) {
      for (const guild of this.guilds) {
        const channel = guild.channels.find((c) => c.id === p1);
        if (channel !== undefined) {
          return reply(200, { id: channel.id, name: channel.name, type: channel.type ?? 0, guild_id: guild.id });
        }
        const thread = guild.threads?.find((t) => t.id === p1);
        if (thread !== undefined) {
          return reply(200, {
            id: thread.id,
            name: thread.name,
            type: thread.type ?? 11,
            guild_id: guild.id,
            parent_id: thread.parentId,
          });
        }
      }
      return reply(404, { message: 'Unknown Channel', code: 10003 });
    }
    if (method === 'POST' && p0 === 'channels' && p2 === 'typing' && p1 !== undefined) {
      this.typing.push(p1);
      return reply(204);
    }
    if (
      method === 'POST' &&
      p0 === 'channels' &&
      p2 === 'messages' &&
      parts.length === 3 &&
      p1 !== undefined
    ) {
      if (unfit()) return reply(400, invalidForm);
      const b = body as { message_reference?: { message_id?: string }; allowed_mentions?: unknown; components?: unknown; flags?: unknown };
      const buttons = readButtons(b.components);
      if (buttons === null) return reply(400, invalidForm);
      if (b.flags !== undefined && (typeof b.flags !== 'number' || (b.flags & ~FLAGS_WHEN_MADE) !== 0)) return reply(400, invalidForm);
      if (((b.flags ?? 0) & 4) === 0) this.fetchedForPreview.push(...previewed(content()));
      const message: BotMessage = {
        id: this.newId(),
        channelId: p1,
        content: content(),
        edits: [],
        buttons,
        ...(buttons.length > 0 ? { sentButtons: [...buttons] } : {}),
        allowedMentions: b.allowed_mentions,
        times: [Date.now()],
        ...(b.message_reference?.message_id !== undefined
          ? { replyTo: b.message_reference.message_id }
          : {}),
        ...(b.flags !== undefined ? { flags: b.flags } : {}),
      };
      this.messages.push(message);
      return reply(
        200,
        { id: message.id, channel_id: p1, content: message.content },
        {
          'X-RateLimit-Limit': '5',
          'X-RateLimit-Remaining': '4',
          'X-RateLimit-Reset-After': '1',
          'X-RateLimit-Bucket': 'mockmessages',
        },
      );
    }
    if (method === 'PATCH' && p0 === 'channels' && p2 === 'messages' && parts.length === 4) {
      const message = this.messages.find((m) => m.id === p3 && m.channelId === p1);
      if (message === undefined) return reply(404, { message: 'Unknown Message', code: 10008 });
      // A field left out of an edit stays as it is (resources/message.mdx, Edit Message).
      const edit = (body ?? {}) as { content?: unknown; components?: unknown };
      if (edit.content !== undefined && unfit()) return reply(400, invalidForm);
      if (edit.content === undefined && edit.components === undefined) return reply(400, invalidForm);
      if (edit.components !== undefined) {
        const buttons = readButtons(edit.components);
        if (buttons === null) return reply(400, invalidForm);
        message.buttons = buttons;
      }
      if (edit.content !== undefined) message.content = content();
      message.edits.push(message.content);
      message.times.push(Date.now());
      return reply(200, { id: message.id, channel_id: p1, content: message.content });
    }
    if (method === 'POST' && p0 === 'applications' && p2 === 'commands' && parts.length === 3) {
      this.registeredCommands.push(body);
      return reply(201, { id: this.newId(), ...(body as Record<string, unknown>) });
    }
    if (
      method === 'POST' &&
      p0 === 'interactions' &&
      p3 === 'callback' &&
      p1 !== undefined &&
      p2 !== undefined
    ) {
      const b = body as { type?: number; data?: { content?: string; flags?: number } };
      if (b.data?.content !== undefined && unfit(b.data.content)) return reply(400, invalidForm);
      this.interactionCallbacks.push({
        interactionId: p1,
        token: p2,
        type: b.type ?? 0,
        ephemeral: ((b.data?.flags ?? 0) & 64) !== 0,
        ...(b.data?.content !== undefined ? { content: b.data.content } : {}),
      });
      return reply(204);
    }
    if (p0 === 'webhooks' && p1 === this.applicationId && p2 !== undefined) {
      const channelId = `interaction:${p2}`;
      const deferred = this.interactionCallbacks.some((cb) => cb.token === p2);
      if (!deferred) return reply(404, { message: 'Unknown Webhook', code: 10015 });
      const b = body as { allowed_mentions?: unknown; flags?: number };
      if (method === 'PATCH' && p3 === 'messages' && p4 !== undefined) {
        if (unfit()) return reply(400, invalidForm);
        let message = this.messages.find((m) => m.channelId === channelId && m.id === p4);
        if (message === undefined && p4 === '@original') {
          // The first edit of a deferred answer is what makes it appear.
          message = {
            id: '@original',
            channelId,
            content: content(),
            edits: [],
            buttons: [],
            allowedMentions: b.allowed_mentions,
            times: [Date.now()],
          };
          this.messages.push(message);
          return reply(200, { id: this.newId(), content: message.content });
        }
        if (message === undefined) return reply(404, { message: 'Unknown Message', code: 10008 });
        message.content = content();
        message.edits.push(message.content);
        message.times.push(Date.now());
        return reply(200, { id: message.id, content: message.content });
      }
      if (method === 'POST' && parts.length === 3) {
        if (unfit()) return reply(400, invalidForm);
        const message: BotMessage = {
          id: this.newId(),
          channelId,
          content: content(),
          edits: [],
          buttons: [],
          allowedMentions: b.allowed_mentions,
          times: [Date.now()],
          ...(((b.flags ?? 0) & 64) !== 0 ? { ephemeral: true } : {}),
        };
        this.messages.push(message);
        return reply(200, { id: message.id, content: message.content });
      }
    }
    return reply(404, { message: '404: Not Found', code: 0 });
  }
}

/** Starts a mock Discord on a free loopback port. Call `stop()` when done. */
export async function startMockDiscord(opts: MockDiscordOptions = {}): Promise<MockDiscord> {
  const mock = new MockDiscord(opts);
  await mock.start();
  return mock;
}

/** A clock that only moves when a test says so; matches the bot's injectable timers. */
export class ManualClock {
  private time: number;
  private nextHandle = 1;
  private timers = new Map<number, { at: number; fn: () => void }>();
  /** Returned by `random()`; 0.5 unless a test changes it. */
  randomValue = 0.5;

  constructor(start = 1_700_000_000_000) {
    this.time = start;
  }

  now = (): number => this.time;
  random = (): number => this.randomValue;

  setTimeout = (fn: () => void, ms: number): unknown => {
    const handle = this.nextHandle;
    this.nextHandle += 1;
    this.timers.set(handle, { at: this.time + Math.max(0, ms), fn });
    return handle;
  };

  clearTimeout = (handle: unknown): void => {
    if (typeof handle === 'number') this.timers.delete(handle);
  };

  get pending(): number {
    return this.timers.size;
  }

  /**
   * Whether a timer is waiting that `advance(ms)` would run. A test that advances the clock right after the
   * other side received something must wait for this first: the code under test sets its timer only once the
   * answer has come back to it, and an advance made before that moves time past a timer that is not there yet.
   */
  dueWithin(ms: number): boolean {
    for (const timer of this.timers.values()) if (timer.at <= this.time + ms) return true;
    return false;
  }

  /** Moves time forward, running due timers in order (including ones they schedule). */
  advance(ms: number): void {
    const target = this.time + ms;
    for (;;) {
      let next: { handle: number; at: number; fn: () => void } | null = null;
      for (const [handle, t] of this.timers) {
        if (t.at <= target && (next === null || t.at < next.at)) next = { handle, ...t };
      }
      if (next === null) break;
      this.timers.delete(next.handle);
      this.time = Math.max(this.time, next.at);
      next.fn();
    }
    this.time = target;
  }
}
