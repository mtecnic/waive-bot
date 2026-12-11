import type { Timers } from '../../../src/providers/types';

export interface FakeTimers extends Timers {
  /** Moves the clock on and runs every timer that came due, in order. */
  advance(ms: number): void;
  pending(): number;
}

/** A clock a test moves by hand, so spacing and expiry are checked without waiting. */
export function fakeTimers(start = 1_000_000): FakeTimers {
  let t = start;
  let seq = 0;
  let timers: { id: number; at: number; fn: () => void }[] = [];
  return {
    now: () => t,
    setTimeout(fn, ms) {
      seq += 1;
      timers.push({ id: seq, at: t + ms, fn });
      return seq;
    },
    clearTimeout(handle) {
      timers = timers.filter((timer) => timer.id !== handle);
    },
    advance(ms) {
      const end = t + ms;
      for (;;) {
        const due = timers.filter((timer) => timer.at <= end).sort((a, b) => a.at - b.at || a.id - b.id)[0];
        if (due === undefined) break;
        timers = timers.filter((timer) => timer !== due);
        t = Math.max(t, due.at);
        due.fn();
      }
      t = end;
    },
    pending: () => timers.length,
  };
}

/** Lets promise callbacks that are already due run. */
export const settle = async (): Promise<void> => {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
};
