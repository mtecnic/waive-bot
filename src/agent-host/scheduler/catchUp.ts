import { lastRunAtOrBefore, nextRun, occurrencesBetween } from './cron';
import type { CronSpec } from './cron';

/** At most this many missed occurrences are written per routine in one catch-up; older ones are counted, not listed. */
export const MISSED_ROWS_CAP = 20;

/** A run that starts this long after it was due is "late": its row says by how much, and the run itself is told. */
export const LATE_MS = 10 * 60_000;

export interface CatchUpPolicy {
  /** Run once, late, for the newest time that passed. Off: every time that passed is only recorded. */
  enabled: boolean;
  /** Later than this the newest time is not made up either. */
  maxLateMs: number;
}

export interface CatchUpInput {
  spec: CronSpec;
  timezone: string;
  /** The time the routine is stored as next due at. */
  due: Date;
  now: Date;
  policy: CatchUpPolicy;
  /**
   * The newest scheduled time this routine already has a row for (run or
   * missed), asked for only when the clock seems to have gone backwards. A
   * time that was already handled is never handled a second time.
   */
  lastHandledFor?(): Date | null;
}

export interface CatchUpPlan {
  /** Times to record as missed, oldest first, at most MISSED_ROWS_CAP of them (the newest). */
  missed: Date[];
  /** True when more times were missed than are listed. */
  moreMissed: boolean;
  /**
   * The one time that is run now although it has passed, or null when none
   * is. Never more than one: three days away do not mean three runs.
   */
  runLate: Date | null;
  /** How late `runLate` is. Under LATE_MS it is an ordinary start, not a catch-up. */
  lateByMs: number;
  /** Why the newest time that passed is not run. */
  skipped?: 'catch-up-off' | 'too-late';
  /** Where the routine's next time goes. Null: the schedule has no further time. */
  next: Date | null;
  /** The computer's clock went backwards and the stored time was moved to follow it. */
  clockWentBack?: boolean;
}

/** Whether a time that passed `lateByMs` ago is still started, by the task's own rule. */
export function shouldRunLate(lateByMs: number, policy: CatchUpPolicy): { run: true } | { run: false; why: 'catch-up-off' | 'too-late' } {
  // Under the threshold nothing was missed: the scheduler looks every half minute and a start can wait its turn.
  if (lateByMs < LATE_MS) return { run: true };
  if (!policy.enabled) return { run: false, why: 'catch-up-off' };
  if (lateByMs > policy.maxLateMs) return { run: false, why: 'too-late' };
  return { run: true };
}

/** The times in [due, newest), capped to the newest MISSED_ROWS_CAP without walking through every one of a long absence. */
function missedBefore(spec: CronSpec, timezone: string, due: Date, newest: Date): { missed: Date[]; more: boolean } {
  if (newest.getTime() <= due.getTime()) return { missed: [], more: false };
  const end = new Date(newest.getTime() - 1);
  const oldest = occurrencesBetween(spec, due, end, timezone, MISSED_ROWS_CAP * 4);
  let missed = [due, ...oldest];
  let more = false;
  if (oldest.length >= MISSED_ROWS_CAP * 4) {
    // A long absence of a frequent task. The rows written are the newest ones, found by looking back from the
    // end over growing spans rather than by walking forward through every occurrence since.
    more = true;
    missed = missed.slice(-MISSED_ROWS_CAP);
    for (const span of [3_600_000, 86_400_000, 32 * 86_400_000]) {
      const from = Math.max(due.getTime() - 1, newest.getTime() - span);
      // The cap is above what the span can hold (one a minute), so the list always reaches the end of the span.
      const recent = occurrencesBetween(spec, new Date(from), end, timezone, 50_000);
      if (recent.length >= MISSED_ROWS_CAP || from === due.getTime() - 1) {
        missed = recent.slice(-MISSED_ROWS_CAP);
        break;
      }
    }
  } else if (missed.length > MISSED_ROWS_CAP) {
    more = true;
    missed = missed.slice(-MISSED_ROWS_CAP);
  }
  return { missed, more };
}

/**
 * What to do about a repeating task whose stored time and the clock do not
 * agree, or null when there is nothing to do. Pure: the same answer for the
 * same clock, whatever the computer did in between (off, asleep, its clock
 * set forwards or backwards, a change to or from summer time).
 *
 * - Times that passed while nothing was looking are recorded as missed, and
 *   only the newest of them may still run, once, if the task's own rule
 *   allows it and it is not too late.
 * - A clock that went forwards looks exactly like time that passed, and is
 *   treated as that.
 * - A clock that went backwards leaves the stored time further away than the
 *   schedule's real next time. The stored time is moved back to follow the
 *   clock, but never onto a time this task already has a row for.
 *
 * Throws what the cron functions throw (an unknown time zone).
 */
export function planCatchUp(input: CatchUpInput): CatchUpPlan | null {
  const { spec, timezone, due, now, policy } = input;
  if (due.getTime() > now.getTime()) {
    const byClock = nextRun(spec, now, timezone);
    if (byClock === null || byClock.getTime() >= due.getTime()) return null;
    const handled = input.lastHandledFor?.() ?? null;
    const from = handled !== null && handled.getTime() > now.getTime() ? handled : now;
    const next = from === now ? byClock : nextRun(spec, from, timezone);
    if (next === null || next.getTime() >= due.getTime()) return null;
    return { missed: [], moreMissed: false, runLate: null, lateByMs: 0, next, clockWentBack: true };
  }

  const found = lastRunAtOrBefore(spec, now, timezone);
  const newest = found !== null && found.getTime() > due.getTime() ? found : due;
  const lateByMs = now.getTime() - newest.getTime();
  const { missed, more } = missedBefore(spec, timezone, due, newest);
  const verdict = shouldRunLate(lateByMs, policy);
  if (verdict.run) {
    // The stored time is already the one to run: nothing to write.
    if (missed.length === 0) return null;
    return { missed, moreMissed: more, runLate: newest, lateByMs, next: newest };
  }
  const all = [...missed, newest];
  return {
    missed: all.slice(-MISSED_ROWS_CAP),
    moreMissed: more || all.length > MISSED_ROWS_CAP,
    runLate: null,
    lateByMs,
    skipped: verdict.why,
    next: nextRun(spec, now, timezone),
  };
}
