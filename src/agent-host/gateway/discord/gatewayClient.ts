/**
 * One Discord gateway (websocket) connection and its whole life cycle.
 *
 * Verified against Discord's documentation (github.com/discord/discord-api-docs,
 * folder `developers/`), mainly events/gateway.mdx:
 * - "Connecting": open the URL from Get Gateway Bot with `?v=10&encoding=json`.
 * - "Hello event" / "Sending heartbeats": wait `heartbeat_interval * jitter`
 *   (jitter between 0 and 1) before the first heartbeat, then one every
 *   interval. A heartbeat that was not acknowledged before the next one is due
 *   means a dead connection: close with a code other than 1000/1001, reconnect
 *   and resume. The server may also ask for a heartbeat at once (opcode 1).
 * - "Identifying": opcode 2 with token, intents and properties; answered by
 *   the Ready dispatch, which carries `session_id` and `resume_gateway_url`.
 * - "Resuming": reconnect to `resume_gateway_url` (same version and encoding)
 *   and send opcode 6 with token, session id and the last sequence number.
 *   Opcode 7 (Reconnect) means reconnect and resume now. Opcode 9 (Invalid
 *   Session) with `d: true` may be resumed; with `d: false` a new session is
 *   needed on the original URL.
 * - topics/opcodes-and-status-codes.mdx, "Gateway Close Event Codes": codes
 *   4004, 4010, 4011, 4012, 4013 and 4014 are marked "Reconnect: false".
 */

/** Guilds (1 << 0), guild messages (1 << 9) and direct messages (1 << 12). None of these is privileged. */
export const GATEWAY_INTENTS = (1 << 0) | (1 << 9) | (1 << 12);
/**
 * Message Content (1 << 15): privileged. Discord only grants it to a bot
 * whose owner switched it on in the developer portal, and closes the
 * connection with code 4014 when a bot asks for it without that. It is asked
 * for only when the owner chose "every message in the ticked channels".
 */
export const MESSAGE_CONTENT_INTENT = 1 << 15;

const OP_DISPATCH = 0;
const OP_HEARTBEAT = 1;
const OP_IDENTIFY = 2;
const OP_RESUME = 6;
const OP_RECONNECT = 7;
const OP_INVALID_SESSION = 9;
const OP_HELLO = 10;
const OP_HEARTBEAT_ACK = 11;

/** Close codes after which retrying cannot help; the reason is shown to the owner instead. */
const FATAL_CLOSE_CODES: Readonly<Record<number, GatewayFatalReason>> = {
  4004: 'bad-token',
  4010: 'other',
  4011: 'other',
  4012: 'other',
  4013: 'intents',
  4014: 'intents',
};
/** Close codes after which the old session is gone: 4007 invalid seq, 4009 session timed out. */
const NEW_SESSION_CLOSE_CODES = new Set([1000, 1001, 4007, 4009]);

const MAX_BACKOFF_MS = 60_000;
const HELLO_TIMEOUT_MS = 30_000;

export type GatewayFatalReason = 'bad-token' | 'intents' | 'other';

export type GatewayStatus =
  | { state: 'connecting' }
  | { state: 'ready'; sessionId: string }
  | { state: 'resumed' }
  | { state: 'reconnecting'; attempt: number; delayMs: number; resume: boolean }
  | { state: 'fatal'; code: number; reason: GatewayFatalReason }
  | { state: 'stopped' };

export interface GatewayClock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  /** Between 0 and 1; the heartbeat jitter and backoff spread. */
  random(): number;
}

export const systemClock: GatewayClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  random: () => Math.random(),
};

export interface GatewayClientOptions {
  /** From Get Gateway Bot, without query parameters. */
  url: string;
  token: string;
  intents?: number;
  WebSocketImpl?: typeof WebSocket;
  clock?: GatewayClock;
  /** Every dispatch (opcode 0), including READY and RESUMED. */
  onDispatch(type: string, data: unknown): void;
  onStatus(status: GatewayStatus): void;
  /**
   * Says whether an address Discord supplied may be connected to. The token
   * is sent to that address, so the caller pins it to Discord's own hosts.
   */
  isAllowedUrl?(url: string): boolean;
  log?: (message: string, err?: unknown) => void;
}

export interface GatewayClient {
  start(): void;
  /** Closes the connection for good. Safe to call more than once. */
  stop(): void;
}

function withQuery(url: string): string {
  const u = new URL(url);
  u.searchParams.set('v', '10');
  u.searchParams.set('encoding', 'json');
  return u.toString();
}

export function createGatewayClient(opts: GatewayClientOptions): GatewayClient {
  const clock = opts.clock ?? systemClock;
  const WS = opts.WebSocketImpl ?? WebSocket;
  const log = opts.log ?? (() => undefined);
  const intents = opts.intents ?? GATEWAY_INTENTS;

  let socket: WebSocket | null = null;
  let stopped = true;
  let sessionId: string | null = null;
  let resumeUrl: string | null = null;
  let seq: number | null = null;
  let acked = true;
  let attempt = 0;
  let heartbeatTimer: unknown = null;
  let reconnectTimer: unknown = null;
  let helloTimer: unknown = null;

  function clearTimers(): void {
    for (const t of [heartbeatTimer, reconnectTimer, helloTimer])
      if (t !== null) clock.clearTimeout(t);
    heartbeatTimer = null;
    reconnectTimer = null;
    helloTimer = null;
  }

  /** Lets go of the current socket so that its late events are ignored, then closes it. */
  function drop(code: number): void {
    const ws = socket;
    socket = null;
    if (heartbeatTimer !== null) clock.clearTimeout(heartbeatTimer);
    if (helloTimer !== null) clock.clearTimeout(helloTimer);
    heartbeatTimer = null;
    helloTimer = null;
    if (ws === null) return;
    try {
      ws.close(code);
    } catch {
      /* already closed */
    }
  }

  function send(ws: WebSocket, payload: unknown): void {
    try {
      ws.send(JSON.stringify(payload));
    } catch (err) {
      // The close event that follows drives the reconnect; the payload (which may hold the token) is never logged.
      log('discord gateway send failed', err instanceof Error ? new Error(err.name) : undefined);
    }
  }

  function canResume(): boolean {
    return sessionId !== null && seq !== null;
  }

  function forgetSession(): void {
    sessionId = null;
    resumeUrl = null;
    seq = null;
  }

  function scheduleReconnect(delayOverrideMs?: number): void {
    if (stopped) return;
    if (reconnectTimer !== null) clock.clearTimeout(reconnectTimer);
    // The first retry is immediate; after that the wait doubles, with a spread so many bots do not return together.
    const backoff =
      attempt === 0
        ? 0
        : Math.min(MAX_BACKOFF_MS, 1000 * 2 ** (attempt - 1)) * (0.5 + clock.random() / 2);
    const delayMs = Math.round(delayOverrideMs ?? backoff);
    attempt += 1;
    opts.onStatus({ state: 'reconnecting', attempt, delayMs, resume: canResume() });
    reconnectTimer = clock.setTimeout(() => {
      reconnectTimer = null;
      connect();
    }, delayMs);
  }

  function heartbeat(ws: WebSocket): void {
    if (socket !== ws) return;
    if (!acked) {
      log('discord gateway missed a heartbeat reply; reconnecting');
      drop(4000);
      scheduleReconnect();
      return;
    }
    acked = false;
    send(ws, { op: OP_HEARTBEAT, d: seq });
  }

  function startHeartbeat(ws: WebSocket, intervalMs: number): void {
    const tick = (): void => {
      if (socket !== ws) return;
      heartbeat(ws);
      if (socket === ws) heartbeatTimer = clock.setTimeout(tick, intervalMs);
    };
    heartbeatTimer = clock.setTimeout(tick, Math.floor(intervalMs * clock.random()));
  }

  function onPayload(ws: WebSocket, raw: unknown): void {
    if (typeof raw !== 'string') return;
    let payload: { op?: unknown; d?: unknown; s?: unknown; t?: unknown };
    try {
      payload = JSON.parse(raw) as typeof payload;
    } catch {
      return;
    }
    if (typeof payload.s === 'number') seq = payload.s;

    switch (payload.op) {
      case OP_HELLO: {
        const interval = (payload.d as { heartbeat_interval?: unknown } | null)?.heartbeat_interval;
        if (helloTimer !== null) clock.clearTimeout(helloTimer);
        helloTimer = null;
        acked = true;
        startHeartbeat(ws, typeof interval === 'number' && interval > 0 ? interval : 41_250);
        if (sessionId !== null && seq !== null) {
          send(ws, { op: OP_RESUME, d: { token: opts.token, session_id: sessionId, seq } });
        } else {
          send(ws, {
            op: OP_IDENTIFY,
            d: {
              token: opts.token,
              intents,
              properties: { os: process.platform, browser: 'waivebot', device: 'waivebot' },
            },
          });
        }
        return;
      }
      case OP_HEARTBEAT_ACK:
        acked = true;
        return;
      case OP_HEARTBEAT:
        send(ws, { op: OP_HEARTBEAT, d: seq });
        return;
      case OP_RECONNECT:
        drop(4000);
        attempt = 0;
        scheduleReconnect();
        return;
      case OP_INVALID_SESSION: {
        if (payload.d !== true) forgetSession();
        drop(4000);
        // A short random wait keeps a fresh Identify clear of the identify rate limit (one per 5 seconds).
        scheduleReconnect(1000 + Math.floor(clock.random() * 4000));
        return;
      }
      case OP_DISPATCH: {
        if (typeof payload.t !== 'string') return;
        if (payload.t === 'READY') {
          const d = payload.d as { session_id?: unknown; resume_gateway_url?: unknown } | null;
          if (typeof d?.session_id !== 'string') return;
          sessionId = d.session_id;
          const url = d.resume_gateway_url;
          resumeUrl = typeof url === 'string' && (opts.isAllowedUrl?.(url) ?? true) ? url : null;
          attempt = 0;
          opts.onStatus({ state: 'ready', sessionId });
        } else if (payload.t === 'RESUMED') {
          attempt = 0;
          opts.onStatus({ state: 'resumed' });
        }
        try {
          opts.onDispatch(payload.t, payload.d);
        } catch (err) {
          log('discord event handler failed', err);
        }
        return;
      }
      default:
        return;
    }
  }

  function onClose(ws: WebSocket, code: number): void {
    if (socket !== ws) return;
    socket = null;
    if (heartbeatTimer !== null) clock.clearTimeout(heartbeatTimer);
    if (helloTimer !== null) clock.clearTimeout(helloTimer);
    heartbeatTimer = null;
    helloTimer = null;
    if (stopped) return;
    const fatal = FATAL_CLOSE_CODES[code];
    if (fatal !== undefined) {
      stopped = true;
      clearTimers();
      forgetSession();
      opts.onStatus({ state: 'fatal', code, reason: fatal });
      return;
    }
    if (NEW_SESSION_CLOSE_CODES.has(code)) forgetSession();
    // "If the reconnect fails, open a new connection using the URL from the initial call" (events/gateway.mdx).
    if (attempt >= 3) resumeUrl = null;
    scheduleReconnect();
  }

  function connect(): void {
    if (stopped) return;
    const target = canResume() && resumeUrl !== null ? resumeUrl : opts.url;
    let ws: WebSocket;
    try {
      ws = new WS(withQuery(target));
    } catch (err) {
      log('discord gateway could not open a connection', err);
      scheduleReconnect();
      return;
    }
    socket = ws;
    ws.addEventListener('message', (event: MessageEvent) => {
      if (socket === ws) onPayload(ws, event.data);
    });
    ws.addEventListener('close', (event: Event) => {
      // Node's type definitions have no CloseEvent; the code is read structurally.
      const code = (event as Event & { code?: unknown }).code;
      onClose(ws, typeof code === 'number' ? code : 1006);
    });
    // An error is always followed by a close event, which is where reconnecting is decided.
    ws.addEventListener('error', () => undefined);
    helloTimer = clock.setTimeout(() => {
      helloTimer = null;
      if (socket !== ws) return;
      drop(4000);
      scheduleReconnect();
    }, HELLO_TIMEOUT_MS);
  }

  return {
    start(): void {
      if (!stopped) return;
      stopped = false;
      attempt = 0;
      opts.onStatus({ state: 'connecting' });
      connect();
    },
    stop(): void {
      if (stopped && socket === null) return;
      stopped = true;
      clearTimers();
      drop(1000);
      forgetSession();
      opts.onStatus({ state: 'stopped' });
    },
  };
}
