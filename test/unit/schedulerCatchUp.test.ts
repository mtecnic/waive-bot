import { describe, expect, it } from 'vitest';
import { LATE_MS, MISSED_ROWS_CAP, planCatchUp, shouldRunLate } from '../../src/agent-host/scheduler/catchUp';
import type { CatchUpPolicy } from '../../src/agent-host/scheduler/catchUp';
import { parseCron } from '../../src/agent-host/scheduler/cron';
import { createScheduler, SCHEDULER_TEXTS } from '../../src/agent-host/scheduler/engine';
import type { RoutineOutcome, SchedulerNotice } from '../../src/agent-host/scheduler/engine';
import { openSchedulerStore } from '../../src/agent-host/scheduler/store';
import { openSqlite } from '../../src/agent-host/storage/sqlite';
import type { Timers } from '../../src/providers/types';
import type { AuditInput } from '../../src/shared/audit';
import { catchUpPolicy, DEFAULT_CATCH_UP_LATE_MINUTES, Routine } from '../../src/shared/routines';
import type { RoutineRun } from '../../src/shared/routines';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const at = (iso: string): Date => new Date(iso);
const isos = (dates: readonly Date[]): string[] => dates.map((d) => d.toISOString());
const DEFAULT: CatchUpPolicy = { enabled: true, maxLateMs: DAY };

const plan = (expression: string, timezone: string, due: string, now: string, policy: CatchUpPolicy = DEFAULT, lastHandledFor?: string) =>
  planCatchUp({ spec: parseCron(expression), timezone, due: at(due), now: at(now), policy, ...(lastHandledFor !== undefined ? { lastHandledFor: () => at(lastHandledFor) } : {}) });

describe('a task\'s own catch-up rule', () => {
  it('defaults to "run once, unless more than a day late", and an older task without the field gets exactly that', () => {
    const old = Routine.parse({ id: 'a', botId: 'assistant', name: 'Old task', enabled: true, trigger: { kind: 'cron', expression: '0 9 * * *', timezone: 'UTC' }, prompt: 'Look in the orders folder and add up the orders.' });
    expect(old.catchUp).toBeUndefined();
    expect(catchUpPolicy(old)).toEqual({ enabled: true, maxLateMs: DEFAULT_CATCH_UP_LATE_MINUTES * MIN });
    expect(DEFAULT_CATCH_UP_LATE_MINUTES).toBe(24 * 60);
    expect(catchUpPolicy({ catchUp: { enabled: false, maxLateMinutes: 90 } })).toEqual({ enabled: false, maxLateMs: 90 * MIN });
  });

  it('a start within ten minutes of its time is an ordinary start, whatever the rule says', () => {
    expect(shouldRunLate(0, { enabled: false, maxLateMs: 0 })).toEqual({ run: true });
    expect(shouldRunLate(LATE_MS - 1, { enabled: false, maxLateMs: 0 })).toEqual({ run: true });
    expect(shouldRunLate(LATE_MS, { enabled: false, maxLateMs: DAY })).toEqual({ run: false, why: 'catch-up-off' });
    expect(shouldRunLate(2 * HOUR, { enabled: true, maxLateMs: HOUR })).toEqual({ run: false, why: 'too-late' });
    expect(shouldRunLate(HOUR, { enabled: true, maxLateMs: HOUR })).toEqual({ run: true });
  });
});

describe('planning what to do about times that passed', () => {
  it('nothing to do while the time has not come, or has only just come', () => {
    expect(plan('0 9 * * *', 'UTC', '2026-10-06T09:00:00.000Z', '2026-10-05T12:00:00.000Z')).toBeNull();
    expect(plan('0 9 * * *', 'UTC', '2026-10-05T09:00:00.000Z', '2026-10-05T09:00:20.000Z')).toBeNull();
    // Later than ten minutes but the only time that passed: it is already the stored time, and it runs.
    expect(plan('0 9 * * *', 'UTC', '2026-10-05T09:00:00.000Z', '2026-10-05T11:00:00.000Z')).toBeNull();
  });

  it('three days away mean one run, not three: the older times are recorded and only the newest runs', () => {
    const found = plan('0 9 * * *', 'UTC', '2026-10-05T09:00:00.000Z', '2026-10-07T11:00:00.000Z')!;
    expect(isos(found.missed)).toEqual(['2026-10-05T09:00:00.000Z', '2026-10-06T09:00:00.000Z']);
    expect(found.runLate?.toISOString()).toBe('2026-10-07T09:00:00.000Z');
    expect(found.next?.toISOString()).toBe('2026-10-07T09:00:00.000Z');
    expect(found.lateByMs).toBe(2 * HOUR);
    expect(found.skipped).toBeUndefined();
    expect(found.moreMissed).toBe(false);
  });

  it('a task set not to run late runs none of them and waits for its next time', () => {
    const found = plan('0 9 * * *', 'UTC', '2026-10-05T09:00:00.000Z', '2026-10-07T11:00:00.000Z', { enabled: false, maxLateMs: DAY })!;
    expect(isos(found.missed)).toEqual(['2026-10-05T09:00:00.000Z', '2026-10-06T09:00:00.000Z', '2026-10-07T09:00:00.000Z']);
    expect(found.runLate).toBeNull();
    expect(found.skipped).toBe('catch-up-off');
    expect(found.next?.toISOString()).toBe('2026-10-08T09:00:00.000Z');
  });

  it('later than the task\'s own limit is too late: recorded, not run', () => {
    // A weekly task found two days after its time, with the default limit of a day.
    const found = plan('0 9 * * 1', 'UTC', '2026-10-05T09:00:00.000Z', '2026-10-07T09:30:00.000Z')!;
    expect(isos(found.missed)).toEqual(['2026-10-05T09:00:00.000Z']);
    expect(found.runLate).toBeNull();
    expect(found.skipped).toBe('too-late');
    expect(found.next?.toISOString()).toBe('2026-10-12T09:00:00.000Z');
    // With a longer limit of its own the same task is made up.
    expect(plan('0 9 * * 1', 'UTC', '2026-10-05T09:00:00.000Z', '2026-10-07T09:30:00.000Z', { enabled: true, maxLateMs: 3 * DAY })).toBeNull();
  });

  it('a frequent task after a long absence lists only its newest missed times and still runs once', () => {
    const found = plan('* * * * *', 'UTC', '2026-10-01T00:00:00.000Z', '2026-10-05T12:00:30.000Z')!;
    expect(found.missed).toHaveLength(MISSED_ROWS_CAP);
    expect(found.moreMissed).toBe(true);
    expect(found.runLate?.toISOString()).toBe('2026-10-05T12:00:00.000Z');
    expect(found.missed[found.missed.length - 1]!.toISOString()).toBe('2026-10-05T11:59:00.000Z');
  });
});

describe('planning across a change to or from summer time', () => {
  // Europe/Berlin: clocks go forward on 29 March 2026 (02:00 becomes 03:00) and back on 25 October 2026 (03:00 becomes 02:00).
  it('a daily task keeps its wall-clock time across the spring change; times before and after it are each counted once', () => {
    const found = plan('0 9 * * *', 'Europe/Berlin', '2026-03-27T08:00:00.000Z', '2026-03-30T08:30:00.000Z')!;
    // 09:00 is 08:00 UTC in winter and 07:00 UTC in summer.
    expect(isos(found.missed)).toEqual(['2026-03-27T08:00:00.000Z', '2026-03-28T08:00:00.000Z', '2026-03-29T07:00:00.000Z']);
    expect(found.runLate?.toISOString()).toBe('2026-03-30T07:00:00.000Z');
    expect(found.lateByMs).toBe(90 * MIN);
  });

  it('a time inside the hour that does not exist is one missed time, not none and not two', () => {
    // 02:30 on 29 March does not exist in Berlin.
    const found = plan('30 2 * * *', 'Europe/Berlin', '2026-03-28T01:30:00.000Z', '2026-03-30T02:00:00.000Z')!;
    const all = [...found.missed, ...(found.runLate !== null ? [found.runLate] : [])];
    expect(all).toHaveLength(3);
    expect(new Set(isos(all)).size).toBe(3);
    // One per calendar day in Berlin: the 28th, the 29th (moved to the end of the gap) and the 30th.
    expect(isos(all)).toEqual(['2026-03-28T01:30:00.000Z', '2026-03-29T01:00:00.000Z', '2026-03-30T00:30:00.000Z']);
    expect(found.runLate?.toISOString()).toBe('2026-03-30T00:30:00.000Z');
  });

  it('a time inside the hour that happens twice runs once', () => {
    // 02:30 on 25 October happens twice in Berlin: at 00:30 UTC and again at 01:30 UTC.
    const afterBoth = plan('30 2 * * *', 'Europe/Berlin', '2026-10-25T00:30:00.000Z', '2026-10-25T04:00:00.000Z');
    // The stored time is the first of the two and it is the newest that passed: one run, nothing else to record.
    expect(afterBoth).toBeNull();
    const overTwoDays = plan('30 2 * * *', 'Europe/Berlin', '2026-10-24T00:30:00.000Z', '2026-10-25T04:00:00.000Z')!;
    expect(isos(overTwoDays.missed)).toEqual(['2026-10-24T00:30:00.000Z']);
    expect(overTwoDays.runLate?.toISOString()).toBe('2026-10-25T00:30:00.000Z');
  });

  it('lateness is measured in real time, so the clock change itself makes nothing late', () => {
    // Due at 09:00 summer time (07:00 UTC) on the day of the change, looked at five minutes later.
    expect(plan('0 9 * * *', 'Europe/Berlin', '2026-03-29T07:00:00.000Z', '2026-03-29T07:05:00.000Z', { enabled: false, maxLateMs: 0 })).toBeNull();
  });
});

describe('planning when the computer\'s clock jumps', () => {
  it('a clock set forwards looks like time that passed: one run for the newest time, the rest recorded', () => {
    // The clock was set from 5 October to 8 October by mistake.
    const found = plan('0 9 * * *', 'UTC', '2026-10-05T09:00:00.000Z', '2026-10-08T09:02:00.000Z')!;
    expect(found.missed).toHaveLength(3);
    expect(found.runLate?.toISOString()).toBe('2026-10-08T09:00:00.000Z');
  });

  it('a clock set forwards by years runs once at most, and not at all by the default rule', () => {
    const found = plan('0 9 * * *', 'UTC', '2026-10-05T09:00:00.000Z', '2031-01-01T12:00:00.000Z')!;
    expect(found.missed).toHaveLength(MISSED_ROWS_CAP);
    expect(found.moreMissed).toBe(true);
    expect(found.runLate?.toISOString()).toBe('2031-01-01T09:00:00.000Z');
    const weekly = plan('0 9 * * 1', 'UTC', '2026-10-05T09:00:00.000Z', '2031-01-01T12:00:00.000Z')!;
    expect(weekly.runLate).toBeNull();
    expect(weekly.skipped).toBe('too-late');
  });

  it('a clock set back moves the stored time back with it, so the task does not skip days', () => {
    // The stored next time was worked out while the clock was three days fast.
    const found = plan('0 9 * * *', 'UTC', '2026-10-08T09:00:00.000Z', '2026-10-05T12:00:00.000Z')!;
    expect(found).toMatchObject({ clockWentBack: true, runLate: null, missed: [] });
    expect(found.next?.toISOString()).toBe('2026-10-06T09:00:00.000Z');
  });

  it('but never back onto a time the task already has a row for: an hour the clock repeats does not run twice', () => {
    // It ran for 09:00 today, then the clock was set back to 08:30.
    expect(plan('0 9 * * *', 'UTC', '2026-10-06T09:00:00.000Z', '2026-10-05T08:30:00.000Z', DEFAULT, '2026-10-05T09:00:00.000Z')).toBeNull();
    // Set back further than its last run: the times after that run are the task's again.
    const found = plan('0 9 * * *', 'UTC', '2026-10-09T09:00:00.000Z', '2026-10-05T08:30:00.000Z', DEFAULT, '2026-10-06T09:00:00.000Z')!;
    expect(found.next?.toISOString()).toBe('2026-10-07T09:00:00.000Z');
  });

  it('a small step back (a clock being corrected) changes nothing', () => {
    expect(plan('0 9 * * *', 'UTC', '2026-10-06T09:00:00.000Z', '2026-10-05T09:00:01.000Z', DEFAULT, '2026-10-05T09:00:00.000Z')).toBeNull();
    expect(plan('0 9 * * *', 'UTC', '2026-10-06T09:00:00.000Z', '2026-10-05T08:59:58.000Z', DEFAULT, '2026-10-05T09:00:00.000Z')).toBeNull();
  });
});

// ----- The scheduler itself, on a store in memory and a clock the test moves. -----

const T0 = Date.parse('2026-10-05T08:00:00.000Z');
const PROMPT = 'Look in the orders folder, add up today’s orders and write the total to totals.md.';

function routine(id: string, over: Record<string, unknown> = {}): Routine {
  return Routine.parse({ id, botId: 'assistant', name: `Task ${id}`, enabled: true, trigger: { kind: 'cron', expression: '0 9 * * *', timezone: 'UTC' }, prompt: PROMPT, ...over });
}

function harness() {
  const clock = { t: T0 };
  const timers: Timers = { setTimeout: () => 0, clearTimeout: () => undefined, now: () => clock.t };
  const store = openSchedulerStore(openSqlite(':memory:'));
  const notices: SchedulerNotice[] = [];
  const audit: AuditInput[] = [];
  const started: { routine: Routine; run: RoutineRun }[] = [];
  const scheduler = createScheduler({
    store,
    now: () => new Date(clock.t),
    timers,
    tickMs: 30_000,
    runRoutine: (r, run) => {
      started.push({ routine: r, run });
      return Promise.resolve<RoutineOutcome>({ status: 'success', summary: 'All done.' });
    },
    notify: (notice) => notices.push(notice),
    enabled: () => true,
    audit: (entry) => audit.push(entry),
  });
  const tick = async (): Promise<void> => {
    await scheduler.tick();
    for (let i = 0; i < 20; i += 1) await Promise.resolve();
  };
  return { clock, store, notices, audit, started, scheduler, tick };
}

describe('scheduler: making up for times that passed', () => {
  it('runs once for the newest time, tells the run when it was due, and writes "ran late" to the activity log', async () => {
    const h = harness();
    await h.scheduler.save(routine('daily'));
    h.scheduler.start();
    h.clock.t = T0 + 2 * DAY + 3 * HOUR; // 7 October, 11:00: the 5th, 6th and 7th at 09:00 have passed.
    await h.tick();
    expect(h.started).toHaveLength(1);
    expect(h.started[0]!.run.scheduledFor).toBe('2026-10-07T09:00:00.000Z');
    expect(h.started[0]!.run.lateByMs).toBe(2 * HOUR);
    expect(h.started[0]!.routine.prompt).toContain('This run was due at 7 Oct 2026, 09:00 (UTC) and is starting about 2 hours late');
    expect(h.store.history('daily', 10).map((r) => r.status)).toEqual(['success', 'missed', 'missed']);
    expect(h.audit).toEqual([
      { kind: 'schedule', botId: 'assistant', action: 'catch-up', status: 'missed', detail: 'routine daily; missed 2; newest 2026-10-06T09:00:00.000Z' },
      { kind: 'schedule', botId: 'assistant', runId: h.started[0]!.run.id, action: 'catch-up', status: 'ran-late', detail: 'routine daily; due 2026-10-07T09:00:00.000Z; late 120 min' },
    ]);
    // Looking again starts nothing more for those times.
    await h.tick();
    await h.tick();
    expect(h.started).toHaveLength(1);
    expect(h.store.list()[0]!.nextRunAt).toBe('2026-10-08T09:00:00.000Z');
  });

  it('a task set not to run late is recorded as missed, with the reason, and waits for its next time', async () => {
    const h = harness();
    await h.scheduler.save(routine('strict', { catchUp: { enabled: false } }));
    h.scheduler.start();
    h.clock.t = T0 + 3 * HOUR;
    await h.tick();
    expect(h.started).toEqual([]);
    const rows = h.store.history('strict', 10);
    expect(rows.map((r) => r.status)).toEqual(['missed']);
    expect(rows[0]!.summary).toBe(SCHEDULER_TEXTS.missedNoCatchUp);
    expect(h.store.list()[0]!.nextRunAt).toBe('2026-10-06T09:00:00.000Z');
    expect(h.audit.map((e) => e.detail)).toEqual(['routine strict; missed 1; newest 2026-10-05T09:00:00.000Z; catch-up-off']);
    // Told once, like any missed time.
    expect(h.notices.filter((n) => n.type === 'run-finished')).toHaveLength(1);
  });

  it('a task found later than its own limit is not run; one within it is', async () => {
    const h = harness();
    await h.scheduler.save(routine('short', { catchUp: { maxLateMinutes: 60 } }));
    await h.scheduler.save(routine('long', { catchUp: { maxLateMinutes: 600 } }));
    h.scheduler.start();
    h.clock.t = T0 + 4 * HOUR; // Three hours late.
    await h.tick();
    expect(h.started.map((s) => s.routine.id)).toEqual(['long']);
    expect(h.store.history('short', 10).map((r) => [r.status, r.summary])).toEqual([['missed', SCHEDULER_TEXTS.missedTooLate]]);
  });

  it('a one-off task that is too late, or may not run late, is recorded and switched off, never run', async () => {
    const h = harness();
    await h.scheduler.save(routine('once-late', { trigger: { kind: 'once', at: new Date(T0 + HOUR).toISOString() } }));
    await h.scheduler.save(routine('once-strict', { trigger: { kind: 'once', at: new Date(T0 + HOUR).toISOString() }, catchUp: { enabled: false } }));
    await h.scheduler.save(routine('once-ok', { trigger: { kind: 'once', at: new Date(T0 + 2 * DAY).toISOString() } }));
    h.scheduler.start();
    h.clock.t = T0 + 2 * DAY + 2 * HOUR; // The first two are two days late, the third two hours.
    await h.tick();
    await h.tick();
    expect(h.started.map((s) => s.routine.id)).toEqual(['once-ok']);
    expect(h.store.history('once-late', 10).map((r) => r.summary)).toEqual([SCHEDULER_TEXTS.missedTooLate]);
    expect(h.store.history('once-strict', 10).map((r) => r.summary)).toEqual([SCHEDULER_TEXTS.missedNoCatchUp]);
    const stored = new Map(h.store.list().map((s) => [s.routine.id, s]));
    expect(stored.get('once-late')).toMatchObject({ nextRunAt: null, routine: { enabled: false } });
    expect(stored.get('once-strict')).toMatchObject({ nextRunAt: null, routine: { enabled: false } });
  });

  it('runs that are being made up start one per look, not together; runs that are on time are not held back', async () => {
    const h = harness();
    for (const id of ['a', 'b', 'c']) await h.scheduler.save(routine(id));
    h.scheduler.start();
    h.clock.t = T0 + 3 * HOUR; // All three are two hours late.
    await h.tick();
    expect(h.started).toHaveLength(1);
    await h.tick();
    expect(h.started).toHaveLength(2);
    await h.tick();
    expect(h.started).toHaveLength(3);
    // The next day, on time: all three in one look.
    h.clock.t = T0 + DAY + HOUR + 1000;
    await h.tick();
    expect(h.started).toHaveLength(6);
  });

  it('waking from sleep looks at once, and still starts late runs one at a time', async () => {
    const h = harness();
    for (const id of ['a', 'b']) await h.scheduler.save(routine(id));
    h.scheduler.start();
    await h.tick();
    h.clock.t = T0 + 5 * HOUR; // Asleep over 09:00.
    await h.scheduler.wake();
    for (let i = 0; i < 20; i += 1) await Promise.resolve();
    expect(h.started).toHaveLength(1);
    expect(h.started[0]!.run.lateByMs).toBe(4 * HOUR);
    await h.scheduler.wake();
    for (let i = 0; i < 20; i += 1) await Promise.resolve();
    expect(h.started).toHaveLength(2);
  });

  it('a clock set back does not make a task skip days, and does not run a time twice', async () => {
    const h = harness();
    await h.scheduler.save(routine('daily'));
    h.scheduler.start();
    h.clock.t = T0 + HOUR + 1000; // 09:00:01 on the 5th.
    await h.tick();
    expect(h.started).toHaveLength(1);
    expect(h.store.list()[0]!.nextRunAt).toBe('2026-10-06T09:00:00.000Z');
    // Set back to 08:30 the same day: 09:00 today already ran and is not run again.
    h.clock.t = T0 + 30 * MIN;
    await h.tick();
    h.clock.t = T0 + HOUR + 2000;
    await h.tick();
    expect(h.started).toHaveLength(1);
    // Set back three days, to before the run it already made.
    h.clock.t = T0 - 3 * DAY;
    await h.tick();
    // Its newest row is for the 5th, so it stays put: a time it has a row for is never handled again.
    expect(h.store.list()[0]!.nextRunAt).toBe('2026-10-06T09:00:00.000Z');
  });

  it('"Pause all bots" is said as the reason, and times that pass meanwhile follow the same rule on resume', async () => {
    let paused = true;
    const clock = { t: T0 };
    const store = openSchedulerStore(openSqlite(':memory:'));
    const started: RoutineRun[] = [];
    const scheduler = createScheduler({
      store,
      now: () => new Date(clock.t),
      timers: { setTimeout: () => 0, clearTimeout: () => undefined, now: () => clock.t },
      tickMs: 30_000,
      runRoutine: (_r, run) => {
        started.push(run);
        return Promise.resolve<RoutineOutcome>({ status: 'success' });
      },
      notify: () => undefined,
      enabled: () => !paused,
      offReason: () => (paused ? 'All bots are paused.' : undefined),
    });
    paused = false;
    await scheduler.save(routine('daily'));
    paused = true;
    scheduler.start();
    expect(scheduler.status()).toEqual({ available: false, reason: 'All bots are paused.', onlyWhileOpen: true });
    clock.t = T0 + DAY + 2 * HOUR;
    await scheduler.tick();
    expect(started).toEqual([]);
    paused = false;
    await scheduler.tick();
    for (let i = 0; i < 20; i += 1) await Promise.resolve();
    expect(started).toHaveLength(1);
    expect(started[0]!.scheduledFor).toBe('2026-10-06T09:00:00.000Z');
    expect(store.history('daily', 10).map((r) => r.status)).toEqual(['success', 'missed']);
  });
});
