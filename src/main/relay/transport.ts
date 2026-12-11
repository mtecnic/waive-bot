import { isLoopbackHost } from '../../shared/url';

/**
 * How the relay client would reach a relay. In this version it reaches
 * nothing: there is no relay address, so the transport is `NullTransport`,
 * which opens no connection and sends nothing.
 *
 * The WebSocket transport exists so that the client can be exercised end to
 * end against a mock on this computer. It is used only when a test build
 * names a loopback address, and `relayAddress` refuses anything else: a
 * packaged app, an address that is not this computer, or a secure-socket
 * address (which would mean somewhere real).
 */
export type TransportState = 'idle' | 'connecting' | 'open' | 'closed';

export interface RelayTransport {
  /** False for the transport that goes nowhere. */
  readonly real: boolean;
  state(): TransportState;
  /** Starts connecting, and keeps trying until `close`. Does nothing when already started. */
  connect(): void;
  /** False when nothing was sent (not connected, or too large). */
  send(text: string): boolean;
  close(): Promise<void>;
  onMessage(listener: (text: string) => void): void;
  onState(listener: (state: TransportState) => void): void;
}

/** A frame larger than this is not sent and not read. */
export const TRANSPORT_MAX_FRAME_CHARS = 100_000;

export class NullTransport implements RelayTransport {
  readonly real = false;
  state(): TransportState {
    return 'idle';
  }
  connect(): void {
    // There is nowhere to connect to.
  }
  send(): boolean {
    return false;
  }
  close(): Promise<void> {
    return Promise.resolve();
  }
  onMessage(): void {
    // Nothing ever arrives.
  }
  onState(): void {
    // It never changes.
  }
}

/**
 * The address the client may use, or null for "there is no relay".
 *
 * `configured` is `RELAY_URL` (null) or a test override. Whatever it is,
 * only `ws://` on this computer is accepted, and never in a packaged app:
 * the day a real relay exists this function has to be changed on purpose,
 * with a review, and cannot be talked into it by a setting or a variable.
 */
export function relayAddress(configured: string | null, env: { packaged: boolean }): string | null {
  if (configured === null || typeof configured !== 'string' || env.packaged) return null;
  let url: URL;
  try {
    url = new URL(configured);
  } catch {
    return null;
  }
  if (url.protocol !== 'ws:' || url.username !== '' || url.password !== '' || !isLoopbackHost(url.hostname)) return null;
  return url.href;
}

/** The part of the standard WebSocket that is used, so a test can hand in its own. */
export interface SocketLike {
  readyState: number;
  send(data: string): void;
  close(code?: number): void;
  addEventListener(type: 'open' | 'close' | 'error', listener: () => void): void;
  addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void;
}
export type SocketFactory = (url: string) => SocketLike;

export interface WsTransportOptions {
  /** Already passed through `relayAddress`. */
  url: string;
  /** Defaults to the runtime's own WebSocket. */
  socket?: SocketFactory;
  /** Waits between tries, in milliseconds; the last one repeats. */
  retryDelaysMs?: readonly number[];
  log(message: string, err?: unknown): void;
}

const DEFAULT_RETRY_MS = [1000, 2000, 5000, 15_000, 30_000] as const;
const OPEN = 1;

export function createWsTransport(options: WsTransportOptions): RelayTransport {
  // Checked again here: this function must not be the way around `relayAddress`.
  if (relayAddress(options.url, { packaged: false }) === null) throw new Error('The relay address must be on this computer.');
  const factory: SocketFactory | null =
    options.socket ??
    (typeof globalThis.WebSocket === 'function'
      ? (url) => new globalThis.WebSocket(url) as unknown as SocketLike
      : null);
  const delays = options.retryDelaysMs ?? DEFAULT_RETRY_MS;
  const messageListeners: ((text: string) => void)[] = [];
  const stateListeners: ((state: TransportState) => void)[] = [];
  let state: TransportState = 'idle';
  let socket: SocketLike | null = null;
  let wanted = false;
  let tries = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const set = (next: TransportState): void => {
    if (state === next) return;
    state = next;
    for (const listener of stateListeners) {
      try {
        listener(next);
      } catch (err) {
        options.log('relay: a state listener failed', err);
      }
    }
  };

  const open = (): void => {
    if (!wanted || factory === null) {
      if (factory === null) options.log('relay: this runtime has no WebSocket');
      set('closed');
      return;
    }
    set('connecting');
    let current: SocketLike;
    try {
      current = factory(options.url);
    } catch (err) {
      options.log('relay: could not open a connection', err);
      retry();
      return;
    }
    socket = current;
    current.addEventListener('open', () => {
      if (socket !== current) return;
      tries = 0;
      set('open');
    });
    current.addEventListener('message', (event) => {
      if (socket !== current) return;
      // Text only, and bounded. Anything else from a relay is not ours to interpret.
      if (typeof event.data !== 'string' || event.data.length > TRANSPORT_MAX_FRAME_CHARS) return;
      for (const listener of messageListeners) {
        try {
          listener(event.data);
        } catch (err) {
          options.log('relay: a message listener failed', err);
        }
      }
    });
    const gone = (): void => {
      if (socket !== current) return;
      socket = null;
      retry();
    };
    current.addEventListener('close', gone);
    current.addEventListener('error', gone);
  };

  const retry = (): void => {
    if (!wanted) {
      set('closed');
      return;
    }
    set('connecting');
    const delay = delays[Math.min(tries, delays.length - 1)] ?? 30_000;
    tries += 1;
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      open();
    }, delay);
    // A pending retry must not keep the app from quitting.
    (timer as { unref?: () => void }).unref?.();
  };

  return {
    real: true,
    state: () => state,
    connect: () => {
      if (wanted) return;
      wanted = true;
      tries = 0;
      open();
    },
    send: (text) => {
      if (socket === null || state !== 'open' || socket.readyState !== OPEN || text.length > TRANSPORT_MAX_FRAME_CHARS) return false;
      try {
        socket.send(text);
        return true;
      } catch (err) {
        options.log('relay: sending failed', err);
        return false;
      }
    },
    close: () => {
      wanted = false;
      if (timer !== null) clearTimeout(timer);
      timer = null;
      const current = socket;
      socket = null;
      try {
        current?.close(1000);
      } catch {
        // Already gone.
      }
      set('closed');
      return Promise.resolve();
    },
    onMessage: (listener) => {
      messageListeners.push(listener);
    },
    onState: (listener) => {
      stateListeners.push(listener);
    },
  };
}
