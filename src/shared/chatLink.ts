import type { ChatClientMessage, ChatHostMessage } from './ipc';

// Type-only import above: this file is bundled into the sandboxed preload,
// which cannot load project modules at runtime.

/**
 * The part of the DOM MessagePort used here. This file is typechecked with
 * the Node configuration, which has no DOM library to supply the full type.
 */
export interface ChatPort {
  postMessage(message: unknown): void;
  close(): void;
  onmessage: ((event: { data: unknown }) => void) | null;
  /** Fires when the other end goes away, e.g. the agent host process died. */
  onclose?: (() => void) | null;
}

export type ChatListener = (msg: ChatHostMessage) => void;

export interface ChatLinkOptions {
  /** Bounds memory if the agent host never comes up while the page keeps sending. */
  maxQueued?: number;
  /** How long a message may wait for a port before its turn is failed. */
  queueTimeoutMs?: number;
}

export interface ChatLink {
  /** A (new) port to the agent host arrived. Any previous port leads nowhere. */
  attach(port: ChatPort): void;
  /** The agent host is gone; a new port follows once it has been restarted. */
  hostDown(): void;
  post(message: ChatClientMessage): void;
  onEvent(cb: ChatListener): () => void;
}

export const DEFAULT_MAX_QUEUED = 64;
// The supervisor restarts a dead host within 10 s even at its longest backoff.
export const DEFAULT_QUEUE_TIMEOUT_MS = 30_000;

export const HOST_LOST_MESSAGE =
  'The background service that talks to the model restarted, so this reply was cut off. Send the message again.';
export const HOST_UNAVAILABLE_MESSAGE =
  'The background service that talks to the model is not responding, so the message was not sent. Try again in a moment.';

function isChatHostMessage(data: unknown): data is ChatHostMessage {
  if (typeof data !== 'object' || data === null) return false;
  const candidate = data as { turnId?: unknown; event?: unknown };
  return (
    typeof candidate.turnId === 'string' &&
    typeof candidate.event === 'object' &&
    candidate.event !== null
  );
}

/**
 * The page's end of the chat channel. Messages sent while there is no live
 * port are queued and flushed when one arrives. A turn whose port dies before
 * its `finish` is ended here with an error, because the host that owned it
 * can no longer say anything: without that the page would wait forever.
 */
export function createChatLink(options: ChatLinkOptions = {}): ChatLink {
  const maxQueued = options.maxQueued ?? DEFAULT_MAX_QUEUED;
  const queueTimeoutMs = options.queueTimeoutMs ?? DEFAULT_QUEUE_TIMEOUT_MS;

  let port: ChatPort | null = null;
  const queued: ChatClientMessage[] = [];
  let queueTimer: ReturnType<typeof setTimeout> | null = null;
  /** Turns started on the current port that have not finished yet. */
  const outstanding = new Set<string>();
  const listeners = new Set<ChatListener>();

  const dispatch = (msg: ChatHostMessage): void => {
    if (msg.event.type === 'finish') outstanding.delete(msg.turnId);
    for (const listener of [...listeners]) {
      try {
        listener(msg);
      } catch (error) {
        // One failing subscriber must not starve the others of the stream.
        console.error('chat listener failed', error);
      }
    }
  };

  const failTurn = (turnId: string, message: string): void => {
    dispatch({ turnId, event: { type: 'error', error: { kind: 'unknown', message } } });
    dispatch({ turnId, event: { type: 'finish', reason: 'error' } });
  };

  const stopQueueTimer = (): void => {
    if (queueTimer !== null) clearTimeout(queueTimer);
    queueTimer = null;
  };

  const expireQueue = (): void => {
    queueTimer = null;
    for (const message of queued.splice(0)) {
      if (message.type === 'chat.start') failTurn(message.turnId, HOST_UNAVAILABLE_MESSAGE);
    }
  };

  const enqueue = (message: ChatClientMessage): void => {
    if (message.type === 'chat.abort') {
      // Stopping a turn that has not left yet: withdraw it instead of sending both.
      const at = queued.findIndex((m) => m.type === 'chat.start' && m.turnId === message.turnId);
      if (at !== -1) {
        queued.splice(at, 1);
        if (queued.length === 0) stopQueueTimer();
      }
      // An abort for a turn on a dead port has nobody to reach.
      return;
    }
    // Guidance for a turn that has no live port has no turn to reach either.
    if (message.type === 'chat.steer') return;
    // That somebody is typing is true now or not at all: it is never kept for later.
    if (message.type === 'chat.typing') return;
    if (queued.length >= maxQueued) {
      const dropped = queued.shift();
      if (dropped?.type === 'chat.start') failTurn(dropped.turnId, HOST_UNAVAILABLE_MESSAGE);
    }
    queued.push(message);
    queueTimer ??= setTimeout(expireQueue, queueTimeoutMs);
  };

  const send = (target: ChatPort, message: ChatClientMessage): void => {
    if (message.type === 'chat.start') outstanding.add(message.turnId);
    target.postMessage(message);
  };

  const detach = (): void => {
    const old = port;
    if (old === null) return;
    port = null;
    old.onmessage = null;
    old.onclose = null;
    try {
      old.close();
    } catch {
      /* already closed */
    }
    const lost = [...outstanding];
    outstanding.clear();
    for (const turnId of lost) failTurn(turnId, HOST_LOST_MESSAGE);
  };

  return {
    attach(next) {
      detach();
      port = next;
      next.onmessage = (message) => {
        if (port !== next) return;
        if (isChatHostMessage(message.data)) dispatch(message.data);
      };
      next.onclose = () => {
        if (port === next) detach();
      };
      stopQueueTimer();
      for (const message of queued.splice(0)) send(next, message);
    },
    hostDown() {
      detach();
    },
    post(message) {
      if (port === null) enqueue(message);
      else send(port, message);
    },
    onEvent(cb) {
      listeners.add(cb);
      return () => {
        listeners.delete(cb);
      };
    },
  };
}
