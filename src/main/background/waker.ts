import type { RunSummary } from '../../shared/runs';
import { someTaskWorking } from './sleepGuard';
import type { SleepBlockerSeam } from './sleepGuard';

/** One alarm that is set in the system for one moment. */
export interface WakeAlarm {
  stop(): void;
}

export interface WakeAlarmEvents {
  /** The moment has come, whether the computer slept until then or not. */
  due(): void;
  /** The alarm is gone without that: it could not be set, or it ended. */
  lost(): void;
}

export interface WakerOptions {
  /** Sets an alarm that can end the computer's sleep. */
  start(at: number, on: WakeAlarmEvents): WakeAlarm;
  /** Keeps the computer awake (Electron's `powerSaveBlocker`). */
  blocker: SleepBlockerSeam;
  now(): number;
  timers: { setTimeout(fn: () => void, ms: number): unknown; clearTimeout(handle: unknown): void };
  /** The computer is awake for a task: the scheduler is to look now, and not at its next tick. */
  woken(): void;
  log(message: string, err?: unknown): void;
}

export interface Waker {
  /** When the next task is due that the computer is to be woken for (epoch milliseconds), or null when there is none. */
  next(at: number | null): void;
  /** Whether the moment that was last named is over: the scheduler has another by now, or none. */
  passed(): boolean;
  /** The list of work in flight changed. */
  onRuns(runs: readonly Pick<RunSummary, 'state'>[]): void;
  /** The moment an alarm is set for, for the page of a test and nothing else. */
  setFor(): number | null;
  /** Whether the computer is kept awake for a task it was woken for. */
  holding(): boolean;
  dispose(): void;
}

/** The computer is woken this long before the task is due: the network needs a moment to come back. */
export const WAKE_LEAD_MS = 60_000;
/** It is kept awake until this long after the task was due, so that the task has begun by then. */
export const WAKE_HOLD_MS = 2 * 60_000;
/** After an alarm that was lost, the next is set after this long. */
export const WAKE_RETRY_MS = 5 * 60_000;

/**
 * Wakes a sleeping computer for the scheduled tasks the owner ticked, and
 * keeps it awake while they run.
 *
 * One alarm at most is set, for the earliest of them. The scheduler says when that is each time something about
 * its tasks changes; this never decides what runs. When the moment comes the computer is kept awake: until two
 * minutes after the task was due, and beyond that only while a bot is really working. A task that waits for the
 * owner's answer does not count as working, so an unanswered question cannot keep the computer on all night.
 *
 * The app has to be running for this. An alarm does not outlive it.
 */
export function createWaker(options: WakerOptions): Waker {
  /** The task's own time, not the alarm's. */
  let wanted: number | null = null;
  let alarm: WakeAlarm | null = null;
  let retry: unknown = null;
  let held: number | null = null;
  /** Epoch milliseconds until which it is held whatever runs. */
  let holdUntil = 0;
  let holdTimer: unknown = null;
  let working = false;
  let disposed = false;

  const stopAlarm = (): void => {
    const now = alarm;
    alarm = null;
    now?.stop();
    if (retry !== null) options.timers.clearTimeout(retry);
    retry = null;
  };

  const release = (): void => {
    if (held === null) return;
    const id = held;
    held = null;
    try {
      options.blocker.stop(id);
    } catch (err) {
      options.log('the computer could not be allowed to sleep again', err);
    }
  };

  const settle = (): void => {
    if (holdTimer !== null) options.timers.clearTimeout(holdTimer);
    holdTimer = null;
    const left = holdUntil - options.now();
    if (left > 0) holdTimer = options.timers.setTimeout(settle, left);
    else if (!working) release();
  };

  /** Awake for the task due at `at`. */
  const hold = (at: number): void => {
    holdUntil = Math.max(holdUntil, at + WAKE_HOLD_MS);
    if (holdUntil <= options.now()) return;
    if (held === null) {
      try {
        held = options.blocker.start();
      } catch (err) {
        options.log('the computer could not be kept awake', err);
      }
    }
    settle();
  };

  const set = (): void => {
    stopAlarm();
    if (disposed || wanted === null) return;
    const at = wanted;
    if (at - WAKE_LEAD_MS <= options.now()) {
      // Due within the minute, or just now: the computer is awake, and is not to fall asleep over it.
      hold(at);
      return;
    }
    let mine: WakeAlarm | null = null;
    const current = (): boolean => mine !== null && alarm === mine;
    const on: WakeAlarmEvents = {
      due: () => {
        if (!current()) return;
        hold(at);
        stopAlarm();
        options.woken();
      },
      lost: () => {
        if (!current()) return;
        alarm = null;
        retry = options.timers.setTimeout(() => {
          retry = null;
          set();
        }, WAKE_RETRY_MS);
      },
    };
    try {
      mine = options.start(at - WAKE_LEAD_MS, on);
      alarm = mine;
    } catch (err) {
      options.log('no alarm could be set to wake the computer', err);
    }
  };

  return {
    next(at) {
      if (disposed || at === wanted) return;
      wanted = at;
      set();
    },
    passed: () => wanted !== null && wanted <= options.now(),
    onRuns(runs) {
      working = someTaskWorking(runs);
      if (held !== null) settle();
    },
    setFor: () => (alarm === null ? null : wanted),
    holding: () => held !== null,
    dispose() {
      disposed = true;
      stopAlarm();
      if (holdTimer !== null) options.timers.clearTimeout(holdTimer);
      holdTimer = null;
      release();
    },
  };
}
