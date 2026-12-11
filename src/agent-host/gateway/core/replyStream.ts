import type { GatewayClock } from './clock';
import { splitMessage } from './split';

/** Where one reply goes, as the adapter sends it. */
export interface ReplyTarget {
  typing(): Promise<void>;
  /** Posts a message and returns its id. `first` is the first message of this reply. */
  send(content: string, first: boolean): Promise<string>;
  edit(messageId: string, content: string): Promise<void>;
}

export interface ReplyStreamOptions {
  target: ReplyTarget;
  limits: { maxMessageChars: number; minEditIntervalMs: number; supportsEdit: boolean; typingRepeatMs: number };
  clock: GatewayClock;
  log(message: string, err?: unknown): void;
  /** Whether the platform's connection is up right now. */
  online(): boolean;
  /** Resolves true when the connection is up (at once if it is), false when `ms` pass first or the bot is stopped. */
  whenOnline(ms: number): Promise<boolean>;
  /** Whether a failed send means the connection was lost rather than the message refused. */
  lost(err: unknown): boolean;
  /** False once the bot was stopped: nothing more is sent. */
  alive(): boolean;
  /** Called when a finished reply could not be delivered inside the grace period. */
  onDropped?(): void;
}

export interface ReplyStream {
  update(text: string): void;
  finish(text: string): Promise<void>;
  cancel(): void;
}

/**
 * How long a finished reply waits for a lost connection to come back before
 * it is given up (P-375). The source's lesson: cancelling on disconnect
 * killed every reply whenever a phone switched apps, so the run belongs to
 * the host, the reply is parked, and whoever reconnects is brought up to
 * date with the whole text, not with the chunks they happened to miss.
 */
export const DELIVERY_GRACE_MS = 2 * 60_000;
const RESYNC_FIRST_MS = 2_000;
const RESYNC_MAX_MS = 30_000;

/**
 * Shows a reply while it is written: the first message is posted as soon as
 * there is text, then edited no faster than the platform's
 * `minEditIntervalMs`, with further messages added when the text passes the
 * length limit. Where the platform cannot edit, one final message is sent.
 *
 * "Is typing" is repeated for as long as nothing visible is happening
 * (P-376): before the first words, and again whenever the model has gone
 * quiet for a whole interval, for example while a tool runs. Without it a
 * long silent generation looks like a bot that has died.
 */
export function createReplyStream(options: ReplyStreamOptions): ReplyStream {
  const { target, limits, clock, log } = options;
  const sent: { id: string; content: string }[] = [];
  let latest = '';
  let shown = '';
  let flushing: Promise<void> | null = null;
  let timer: unknown = null;
  let typingTimer: unknown = null;
  let lastFlushAt = Number.NEGATIVE_INFINITY;
  /** What the text was at the last typing tick; unchanged a whole interval later means silence. */
  let textAtLastTick: string | null = null;
  let closed = false;

  const keepTyping = (): void => {
    if (closed) return;
    // The first tick always shows it; later ones only when a whole interval brought no new words.
    if (textAtLastTick === null || latest === textAtLastTick) target.typing().catch(() => undefined);
    textAtLastTick = latest;
    if (limits.typingRepeatMs > 0) typingTimer = clock.setTimeout(keepTyping, limits.typingRepeatMs);
  };
  keepTyping();

  async function sync(text: string): Promise<void> {
    const chunks = splitMessage(text, limits.maxMessageChars);
    for (let i = 0; i < chunks.length; i += 1) {
      const chunk = chunks[i];
      if (chunk === undefined) continue;
      const existing = sent[i];
      if (existing === undefined) {
        sent.push({ id: await target.send(chunk, i === 0), content: chunk });
      } else if (existing.content !== chunk) {
        await target.edit(existing.id, chunk);
        existing.content = chunk;
      }
    }
    shown = text;
  }

  function flush(): void {
    const text = latest;
    lastFlushAt = clock.now();
    flushing = sync(text)
      .catch((err: unknown) => log('could not update a reply', err))
      .finally(() => {
        flushing = null;
        if (!closed && latest !== shown) schedule();
      });
  }

  function schedule(): void {
    if (!limits.supportsEdit) return;
    if (closed || flushing !== null || timer !== null || latest.trim() === '') return;
    const wait = sent.length === 0 ? 0 : lastFlushAt + limits.minEditIntervalMs - clock.now();
    if (wait <= 0) {
      flush();
      return;
    }
    timer = clock.setTimeout(() => {
      timer = null;
      if (!closed) flush();
    }, wait);
  }

  function close(): void {
    closed = true;
    if (timer !== null) clock.clearTimeout(timer);
    if (typingTimer !== null) clock.clearTimeout(typingTimer);
    timer = null;
    typingTimer = null;
  }

  /**
   * The last write of a reply. When it fails because the connection is gone,
   * the reply is parked: it waits for the connection, then the whole text is
   * compared with what already arrived and only the difference is sent.
   */
  async function deliver(text: string): Promise<void> {
    const deadline = clock.now() + DELIVERY_GRACE_MS;
    let wait = RESYNC_FIRST_MS;
    for (;;) {
      try {
        await sync(text);
        return;
      } catch (err) {
        if (!options.alive()) return;
        const parked = !options.online() || options.lost(err);
        log(parked ? 'a reply is waiting for the connection to come back' : 'could not finish a reply', err);
        if (!parked) return;
      }
      const left = deadline - clock.now();
      if (left <= 0) break;
      if (options.online()) {
        // Up, yet the send failed: the outage is on the sending side. Wait a little longer each time.
        await new Promise<void>((resolve) => clock.setTimeout(resolve, Math.min(wait, left)));
        wait = Math.min(RESYNC_MAX_MS, wait * 2);
      } else if (!(await options.whenOnline(left))) break;
      if (!options.alive()) return;
    }
    log('a reply was not delivered: the connection did not come back in time');
    options.onDropped?.();
  }

  return {
    update(text: string): void {
      latest = text;
      schedule();
    },
    async finish(text: string): Promise<void> {
      close();
      if (flushing !== null) await flushing;
      await deliver(text);
    },
    cancel: close,
  };
}
