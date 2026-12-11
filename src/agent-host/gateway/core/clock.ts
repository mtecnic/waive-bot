import type { Timers } from '../../../providers/types';

/** Time, timers and randomness as the gateway uses them; every one replaceable in tests. */
export interface GatewayClock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  /** Between 0 and 1; spreads retries so many bots do not knock at the same moment. */
  random(): number;
}

export function clockFrom(timers: Timers, now: () => number, random: () => number = Math.random): GatewayClock {
  return { now, setTimeout: (fn, ms) => timers.setTimeout(fn, ms), clearTimeout: (handle) => timers.clearTimeout(handle), random };
}

/** Resolves after `ms`, or at once when the signal fires. Never rejects: the caller checks the signal. */
export function sleep(clock: GatewayClock, ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted === true) return resolve();
    const done = (): void => {
      clock.clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = clock.setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
  });
}
