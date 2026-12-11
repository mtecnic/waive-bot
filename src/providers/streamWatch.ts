import type { ModelStreamEvent } from '../shared/events';
import type { ProviderConfig } from '../shared/settings';
import { classifyThrown } from './errors';
import { REAL_TIMERS } from './types';
import type { Timers } from './types';

/**
 * Two separate bounds on one model stream. They are different numbers on
 * purpose: a server may take long to start, and a local server sends a large
 * tool argument as one chunk after minutes of silence.
 */
export interface StreamTimeouts {
  /** No event at all within this long ends the call as a timeout. */
  firstOutputMs: number;
  /** Silence this long after output started ends the call as a timeout. */
  stallMs: number;
}

export const FIRST_OUTPUT_MS = 120_000;
export const STALL_LOCAL_MS = 600_000;
export const STALL_HOSTED_MS = 120_000;

/** The provider's own values, else the defaults for a local or hosted server; `override` (tests) wins. */
export function timeoutsFor(
  config: Pick<ProviderConfig, 'local' | 'timeouts'>,
  override?: Partial<StreamTimeouts>,
): StreamTimeouts {
  return {
    firstOutputMs: override?.firstOutputMs ?? config.timeouts?.firstOutputMs ?? FIRST_OUTPUT_MS,
    stallMs: override?.stallMs ?? config.timeouts?.stallMs ?? (config.local ? STALL_LOCAL_MS : STALL_HOSTED_MS),
  };
}

function seconds(ms: number): string {
  const s = Math.round(ms / 1000);
  return s === 1 ? '1 second' : `${String(Math.max(s, 0))} seconds`;
}

export interface WatchOptions {
  signal: AbortSignal;
  timers?: Timers;
  /**
   * Called once when the watch gives up on the source (a bound was passed or
   * `signal` fired). An async generator cannot be stopped while it waits, so
   * this is how the caller aborts the request underneath it.
   */
  cancel?: () => void;
  /** Upper bound for the whole stream, whatever it is doing. Unset means none. */
  wallClockMs?: number;
}

/**
 * Passes `source` through, ending it with one `error` (kind 'timeout') and
 * `finish` (reason 'error') when a bound is passed, and with `finish`
 * (reason 'aborted') when `signal` fires. The source's iterator is always
 * returned, so the HTTP connection closes at once.
 *
 * Every wait for the next event is raced against the timer and the signal,
 * so Stop and the watchdogs work while a server is still reading the prompt
 * and has sent nothing at all.
 */
export async function* watchStream(
  source: AsyncIterable<ModelStreamEvent>,
  timeouts: StreamTimeouts,
  options: WatchOptions,
): AsyncGenerator<ModelStreamEvent, void, undefined> {
  const timers = options.timers ?? REAL_TIMERS;
  const { signal } = options;
  const iterator = source[Symbol.asyncIterator]();
  const started = timers.now();
  let sawOutput = false;
  let finished = false;

  type Outcome = { kind: 'event'; result: IteratorResult<ModelStreamEvent> } | { kind: 'threw'; error: unknown } | { kind: 'timeout'; wall: boolean } | { kind: 'aborted' };

  let onAbort: (() => void) | undefined;
  const aborted = new Promise<Outcome>((resolve) => {
    if (signal.aborted) {
      resolve({ kind: 'aborted' });
      return;
    }
    onAbort = () => resolve({ kind: 'aborted' });
    signal.addEventListener('abort', onAbort, { once: true });
  });

  const giveUp = (): void => {
    options.cancel?.();
    // Not awaited: a generator blocked on a socket only returns once that read settles.
    void Promise.resolve(iterator.return?.()).catch(() => undefined);
  };

  try {
    for (;;) {
      const limit = sawOutput ? timeouts.stallMs : timeouts.firstOutputMs;
      const wallLeft = options.wallClockMs === undefined ? undefined : options.wallClockMs - (timers.now() - started);
      const wait = wallLeft === undefined ? limit : Math.min(limit, Math.max(0, wallLeft));
      const wall = wallLeft !== undefined && wallLeft <= limit;
      let handle: unknown;
      const timedOut = new Promise<Outcome>((resolve) => {
        handle = timers.setTimeout(() => resolve({ kind: 'timeout', wall }), wait);
      });
      const next = iterator.next().then(
        (result): Outcome => ({ kind: 'event', result }),
        (error: unknown): Outcome => ({ kind: 'threw', error }),
      );
      const outcome = await Promise.race([next, timedOut, aborted]);
      timers.clearTimeout(handle);

      if (outcome.kind === 'aborted') {
        finished = true;
        giveUp();
        yield { type: 'finish', reason: 'aborted' };
        return;
      }
      if (outcome.kind === 'timeout') {
        finished = true;
        giveUp();
        const message = outcome.wall
          ? `The reply took longer than ${seconds(options.wallClockMs ?? 0)} in all.`
          : sawOutput
            ? `The model server went quiet for ${seconds(timeouts.stallMs)} in the middle of a reply.`
            : `The model server did not start answering within ${seconds(timeouts.firstOutputMs)}.`;
        yield { type: 'error', error: { kind: 'timeout', message } };
        yield { type: 'finish', reason: 'error' };
        return;
      }
      if (outcome.kind === 'threw') {
        // Adapters promise not to throw; one that does still ends as a classified error.
        finished = true;
        yield { type: 'error', error: classifyThrown(outcome.error) };
        yield { type: 'finish', reason: 'error' };
        return;
      }
      if (outcome.result.done === true) {
        finished = true;
        // A source that ends without `finish` broke its contract; the caller still gets exactly one.
        yield { type: 'error', error: { kind: 'network', message: 'The stream ended before the response was complete.' } };
        yield { type: 'finish', reason: 'error' };
        return;
      }
      const event = outcome.result.value;
      sawOutput = true;
      if (event.type === 'finish') {
        finished = true;
        yield event;
        return;
      }
      yield event;
    }
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
    // The consumer stopped early: release the request too.
    if (!finished) giveUp();
  }
}

/**
 * `watchStream` over a source that is built here with its own abort signal,
 * so that passing a bound, a Stop, or the consumer walking away all close the
 * HTTP connection at once.
 */
export function watchedStream(
  make: (signal: AbortSignal) => AsyncIterable<ModelStreamEvent>,
  timeouts: StreamTimeouts,
  options: Omit<WatchOptions, 'cancel'>,
): AsyncGenerator<ModelStreamEvent, void, undefined> {
  const inner = new AbortController();
  return watchStream(make(inner.signal), timeouts, { ...options, cancel: () => inner.abort() });
}
