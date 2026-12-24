import { describe, expect, it } from 'vitest';
import { approvalNotice, createNotifier, noticeOfAudit, NOTIFY_DEFAULTS, reminderNotice, safetyNotice, taskNotice, taskOutcomeOfRun } from '../../../src/main/background/notifications';
import type { OsNotice } from '../../../src/main/background/notifications';
import type { NotificationKind } from '../../../src/shared/background';
import { RoutineRunStatus } from '../../../src/shared/routines';

/** A notifier on a clock the test moves; timers fire when the clock passes them. */
function rig(over: Partial<{ groupMs: number; gapMs: number; windowMs: number; maxPerWindow: number }> = {}) {
  const clock = { t: 1_000_000 };
  const timers: { id: number; at: number; fn: () => void }[] = [];
  let ids = 0;
  const shown: OsNotice[] = [];
  const state = { enabled: { approvals: true, reminders: true, tasks: true, safety: true } as Record<NotificationKind, boolean>, watching: false, pending: 0 };
  const notifier = createNotifier({
    now: () => clock.t,
    timers: {
      setTimeout: (fn, ms) => {
        ids += 1;
        timers.push({ id: ids, at: clock.t + ms, fn });
        return ids;
      },
      clearTimeout: (handle) => {
        const index = timers.findIndex((timer) => timer.id === handle);
        if (index >= 0) timers.splice(index, 1);
      },
    },
    show: (notice) => void shown.push(notice),
    enabled: (kind) => state.enabled[kind],
    watching: () => state.watching,
    pendingApprovals: () => state.pending,
    ...over,
  });
  /** Moves the clock on, firing whatever comes due on the way, in order. */
  const advance = (ms: number): void => {
    const end = clock.t + ms;
    for (;;) {
      timers.sort((a, b) => a.at - b.at);
      const next = timers[0];
      if (next === undefined || next.at > end) break;
      timers.shift();
      clock.t = next.at;
      next.fn();
    }
    clock.t = end;
  };
  return { clock, timers, shown, state, notifier, advance };
}

const { groupMs, gapMs, windowMs, maxPerWindow } = NOTIFY_DEFAULTS;

describe('what a notification says', () => {
  it('a request waiting: a count and where to answer, nothing about the request', () => {
    expect(approvalNotice(1)).toEqual({ kind: 'approvals', title: 'waivebot needs your answer', body: '1 request is waiting on the Approvals page. Nothing is done until you answer.', page: 'approvals' });
    expect(approvalNotice(4)?.body).toBe('4 requests are waiting on the Approvals page. Nothing is done until you answer.');
    expect(approvalNotice(0)).toBeNull();
  });

  it('a reminder that is due: that there is one, and never its words', () => {
    expect(reminderNotice(1)).toEqual({ kind: 'reminders', title: 'waivebot: a reminder is due', body: 'Open waivebot to read it.', page: 'routines' });
    expect(reminderNotice(3)).toMatchObject({ title: 'waivebot: reminders are due', body: 'Open waivebot to read all 3.' });
    expect(reminderNotice(0)).toBeNull();
    const r = rig();
    r.notifier.reminderDue();
    r.notifier.reminderDue();
    r.advance(groupMs);
    expect(r.shown).toEqual([reminderNotice(2)]);
    r.state.enabled.reminders = false;
    r.notifier.reminderDue();
    r.advance(gapMs + groupMs);
    expect(r.shown).toHaveLength(1);
  });

  it('tasks that ended: counts by how they ended, and the page that has them', () => {
    expect(taskNotice({ finished: 1, failed: 0, missed: 0, scheduled: 1, background: 0 })).toEqual({ kind: 'tasks', title: 'waivebot: a task finished', body: '1 task finished. Open waivebot to see what happened.', page: 'routines' });
    expect(taskNotice({ finished: 0, failed: 1, missed: 0, scheduled: 0, background: 1 })).toMatchObject({ title: 'waivebot: a task did not finish', body: '1 task did not finish. Open waivebot to see what happened.', page: 'fleet' });
    expect(taskNotice({ finished: 0, failed: 0, missed: 1, scheduled: 1, background: 0 })).toMatchObject({ title: 'waivebot: a scheduled time was missed', body: '1 scheduled time was missed. Open waivebot to see what happened.' });
    expect(taskNotice({ finished: 2, failed: 1, missed: 3, scheduled: 5, background: 1 })).toEqual({
      kind: 'tasks',
      title: 'waivebot: tasks have ended',
      body: '2 tasks finished. 1 task did not finish. 3 scheduled times were missed. Open waivebot to see what happened.',
      page: 'routines',
    });
    expect(taskNotice({ finished: 0, failed: 0, missed: 0, scheduled: 0, background: 0 })).toBeNull();
  });

  it('a safety stop: that it happened, how often, and where the reason is', () => {
    expect(safetyNotice(1)).toEqual({ kind: 'safety', title: 'waivebot stopped a bot', body: 'A safety rule stopped a bot (a spending limit, or the rule against repeating one step). The Activity page says which.', page: 'activity' });
    expect(safetyNotice(5)?.body).toContain('Safety rules stopped bots 5 times');
    expect(safetyNotice(0)).toBeNull();
  });

  it('is built from counts alone: nothing a bot, a message or a task could have written can reach it', () => {
    // Every builder takes numbers only, so this is a statement about their signatures, checked by their output.
    for (const notice of [approvalNotice(3), taskNotice({ finished: 3, failed: 2, missed: 1, scheduled: 4, background: 2 }), safetyNotice(2)]) {
      expect(`${notice!.title} ${notice!.body}`).toMatch(/^[A-Za-z0-9 .:,()]+$/);
    }
  });
});

describe('which events are news', () => {
  it('a scheduled run that ended is counted by how it ended; one cut short by closing, held by a cap or still running is not news', () => {
    const expected: Record<string, string | null> = { success: 'finished', partial: 'failed', error: 'failed', 'over-budget': 'failed', stale: 'failed', missed: 'missed', interrupted: null, 'rate-limited': null, running: null };
    for (const status of RoutineRunStatus.options) expect(taskOutcomeOfRun(status), status).toBe(expected[status]);
  });

  it('reads only the fixed fields of an activity-log line', () => {
    expect(noticeOfAudit({ kind: 'budget', action: 'stop', status: 'stopped' })).toEqual({ kind: 'safety' });
    expect(noticeOfAudit({ kind: 'guard', action: 'check', status: 'halt' })).toEqual({ kind: 'safety' });
    expect(noticeOfAudit({ kind: 'fleet', action: 'task.end', status: 'done' })).toEqual({ kind: 'tasks', source: 'background', outcome: 'finished' });
    expect(noticeOfAudit({ kind: 'fleet', action: 'task.end', status: 'failed' })).toEqual({ kind: 'tasks', source: 'background', outcome: 'failed' });
  });

  it('a turn the app started by itself is announced like a background task, in the same fixed words, and one that made way for the owner is not', () => {
    expect(noticeOfAudit({ kind: 'fleet', action: 'carry-on.end', status: 'done' })).toEqual({ kind: 'tasks', source: 'background', outcome: 'finished' });
    expect(noticeOfAudit({ kind: 'fleet', action: 'carry-on.end', status: 'failed' })).toEqual({ kind: 'tasks', source: 'background', outcome: 'failed' });
    for (const entry of [
      { kind: 'fleet', action: 'carry-on.end', status: 'stopped' },
      { kind: 'fleet', action: 'carry-on.start', status: 'started' },
      { kind: 'fleet', action: 'carry-on.wait', status: 'waiting' },
    ] as const) {
      expect(noticeOfAudit(entry), JSON.stringify(entry)).toBeNull();
    }
  });

  it('the owner\'s own pause, a task the owner stopped, one step paused for a moment and everything else are not', () => {
    for (const entry of [
      { kind: 'budget', action: 'stop', status: 'paused-by-owner' },
      { kind: 'fleet', action: 'task.end', status: 'stopped' },
      { kind: 'fleet', action: 'task.start', status: 'done' },
      { kind: 'guard', action: 'check', status: 'paused' },
      { kind: 'guard', action: 'check', status: 'blocked' },
      { kind: 'tool', action: 'run', status: 'ok' },
      { kind: 'approval', action: 'ask', status: 'asked' },
      { kind: 'schedule', action: 'catch-up', status: 'ran-late' },
    ] as const) {
      expect(noticeOfAudit(entry), JSON.stringify(entry)).toBeNull();
    }
  });
});

describe('notifications never come as a storm', () => {
  it('events of one kind that arrive together are one notification with a count', () => {
    const r = rig();
    for (let i = 0; i < 5; i += 1) r.notifier.taskEnded('scheduled', 'finished');
    r.notifier.taskEnded('scheduled', 'failed');
    expect(r.shown).toEqual([]);
    r.advance(groupMs);
    expect(r.shown).toHaveLength(1);
    expect(r.shown[0]!.body).toBe('5 tasks finished. 1 task did not finish. Open waivebot to see what happened.');
  });

  it('a kind that has just been shown waits a minute before it is shown again, and collects meanwhile', () => {
    const r = rig();
    r.notifier.safetyStop();
    r.advance(groupMs);
    expect(r.shown).toHaveLength(1);
    // A bot failing in a loop: forty more stops in the next half minute.
    for (let i = 0; i < 40; i += 1) {
      r.notifier.safetyStop();
      r.advance(750);
    }
    expect(r.shown).toHaveLength(1);
    r.advance(gapMs);
    expect(r.shown).toHaveLength(2);
    expect(r.shown[1]!.body).toContain('Safety rules stopped bots 40 times');
  });

  it('all kinds together are capped per ten minutes; what did not fit is in the next one\'s count, not lost', () => {
    const r = rig({ gapMs: 0, groupMs: 100 });
    // Far more separate bursts than the cap, alternating kinds.
    for (let i = 0; i < 20; i += 1) {
      if (i % 2 === 0) r.notifier.safetyStop();
      else r.notifier.taskEnded('scheduled', 'failed');
      r.advance(1000);
    }
    expect(r.shown).toHaveLength(maxPerWindow);
    // Once the window has moved on, each kind shows what it collected, once.
    r.advance(windowMs);
    expect(r.shown).toHaveLength(maxPerWindow + 2);
    const late = r.shown.slice(maxPerWindow);
    expect(late.map((n) => n.kind).sort()).toEqual(['safety', 'tasks']);
    const stops = r.shown.filter((n) => n.kind === 'safety').length - 1 + Number(/(\d+) times/.exec(late.find((n) => n.kind === 'safety')!.body)?.[1] ?? 1);
    expect(stops).toBe(10);
  });

  it('never more than the cap in any ten minutes, however long the flood lasts', () => {
    const r = rig();
    const times: number[] = [];
    for (let i = 0; i < 3000; i += 1) {
      r.notifier.safetyStop();
      r.notifier.taskEnded('background', 'failed');
      r.state.pending = i + 1;
      r.notifier.approvalWaiting();
      const before = r.shown.length;
      r.advance(1000);
      for (let n = before; n < r.shown.length; n += 1) times.push(r.clock.t);
    }
    expect(times.length).toBeGreaterThan(maxPerWindow);
    for (let i = 0; i + maxPerWindow < times.length; i += 1) expect(times[i + maxPerWindow]! - times[i]!).toBeGreaterThanOrEqual(windowMs - 1000);
  });
});

describe('when nothing is shown', () => {
  it('while the owner is looking at the window, and what was collected then is dropped, not saved up', () => {
    const r = rig();
    r.state.watching = true;
    r.state.pending = 2;
    r.notifier.approvalWaiting();
    r.notifier.taskEnded('scheduled', 'finished');
    r.advance(groupMs);
    expect(r.shown).toEqual([]);
    r.state.watching = false;
    r.advance(windowMs);
    expect(r.shown).toEqual([]);
    // The next event after they looked away is told on its own.
    r.notifier.taskEnded('scheduled', 'failed');
    r.advance(groupMs);
    expect(r.shown.map((n) => n.body)).toEqual(['1 task did not finish. Open waivebot to see what happened.']);
  });

  it('for a kind the owner switched off, while the other kinds go on', () => {
    const r = rig();
    r.state.enabled.tasks = false;
    r.notifier.taskEnded('scheduled', 'finished');
    r.notifier.safetyStop();
    r.advance(groupMs);
    expect(r.shown.map((n) => n.kind)).toEqual(['safety']);
  });

  it('for a request that was already answered by the time it would be shown; otherwise the count is the one true at that moment', () => {
    const r = rig();
    r.state.pending = 1;
    r.notifier.approvalWaiting();
    r.state.pending = 0;
    r.advance(groupMs);
    expect(r.shown).toEqual([]);
    r.state.pending = 1;
    r.notifier.approvalWaiting();
    r.state.pending = 3;
    r.advance(groupMs);
    expect(r.shown.map((n) => n.body)).toEqual(['3 requests are waiting on the Approvals page. Nothing is done until you answer.']);
  });

  it('after the app has started to quit: timers are cleared and late events do nothing', () => {
    const r = rig();
    r.notifier.safetyStop();
    r.notifier.dispose();
    expect(r.timers).toEqual([]);
    r.notifier.safetyStop();
    r.advance(windowMs);
    expect(r.shown).toEqual([]);
  });

  it('a system that fails to show one does not break the next', () => {
    const clock = { t: 0 };
    let calls = 0;
    const pending: (() => void)[] = [];
    const notifier = createNotifier({
      now: () => clock.t,
      timers: { setTimeout: (fn) => pending.push(fn), clearTimeout: () => undefined },
      show: () => {
        calls += 1;
        if (calls === 1) throw new Error('no notification service');
      },
      enabled: () => true,
      watching: () => false,
      pendingApprovals: () => 0,
      gapMs: 0,
    });
    notifier.safetyStop();
    pending.shift()!();
    notifier.safetyStop();
    pending.shift()!();
    expect(calls).toBe(2);
  });
});
