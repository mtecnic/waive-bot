import type { AuditEntry } from '../../shared/audit';
import type { BackgroundPage, NotificationKind } from '../../shared/background';
import type { RoutineRunStatus } from '../../shared/routines';

/**
 * The system's own notifications: a request is waiting, a task ended, a bot
 * was stopped by a safety rule.
 *
 * What they may say is the strictest rule in this file. A notification is
 * shown outside the app, on a lock screen, over whatever the owner is
 * presenting, and is kept by the system in a list the app cannot clear. So
 * it carries fixed words and counts and nothing else: never a message, a
 * file name, an address, a command, a secret, and not even the name of a
 * task or a bot (a task's name can have been written by a bot from something
 * it read). Everything it is built from is a count of events whose kind the
 * activity log already records; the details stay inside the window, one
 * click away.
 */
export interface OsNotice {
  kind: NotificationKind | 'info';
  title: string;
  body: string;
  /** The page a click opens. */
  page: BackgroundPage | null;
}

export type TaskOutcome = 'finished' | 'failed' | 'missed';
export type TaskSource = 'scheduled' | 'background';

export interface TaskCounts {
  finished: number;
  failed: number;
  missed: number;
  scheduled: number;
  background: number;
}

const plural = (count: number, one: string, many: string): string => (count === 1 ? `1 ${one}` : `${count} ${many}`);

export function approvalNotice(pending: number): OsNotice | null {
  if (pending <= 0) return null;
  return {
    kind: 'approvals',
    title: 'waivebot needs your answer',
    body: `${plural(pending, 'request is', 'requests are')} waiting on the Approvals page. Nothing is done until you answer.`,
    page: 'approvals',
  };
}

export function taskNotice(counts: TaskCounts): OsNotice | null {
  const total = counts.finished + counts.failed + counts.missed;
  if (total <= 0) return null;
  const parts: string[] = [];
  if (counts.finished > 0) parts.push(`${plural(counts.finished, 'task', 'tasks')} finished.`);
  if (counts.failed > 0) parts.push(`${plural(counts.failed, 'task', 'tasks')} did not finish.`);
  if (counts.missed > 0) parts.push(`${plural(counts.missed, 'scheduled time was', 'scheduled times were')} missed.`);
  const title = counts.failed > 0 ? 'waivebot: a task did not finish' : counts.finished > 0 ? 'waivebot: a task finished' : 'waivebot: a scheduled time was missed';
  // Only work handed over in the background and nothing scheduled: the Team page has it. Otherwise the tasks page.
  const page: BackgroundPage = counts.scheduled === 0 && counts.background > 0 ? 'fleet' : 'routines';
  return { kind: 'tasks', title: total === 1 ? title : 'waivebot: tasks have ended', body: `${parts.join(' ')} Open waivebot to see what happened.`, page };
}

/** Fixed words, never the reminder's own: a notification is shown on a screen that may be locked or shared. */
export function reminderNotice(due: number): OsNotice | null {
  if (due <= 0) return null;
  return {
    kind: 'reminders',
    title: due === 1 ? 'waivebot: a reminder is due' : 'waivebot: reminders are due',
    body: `Open waivebot to read ${due === 1 ? 'it' : `all ${due}`}.`,
    page: 'routines',
  };
}

export function safetyNotice(stops: number): OsNotice | null {
  if (stops <= 0) return null;
  return {
    kind: 'safety',
    title: 'waivebot stopped a bot',
    body: `${stops === 1 ? 'A safety rule stopped a bot' : `Safety rules stopped bots ${stops} times`} (a spending limit, or the rule against repeating one step). The Activity page says which.`,
    page: 'activity',
  };
}

/** How a scheduled run that ended is counted, or null for one the owner is not told about this way. */
export function taskOutcomeOfRun(status: RoutineRunStatus): TaskOutcome | null {
  switch (status) {
    case 'success':
      return 'finished';
    case 'partial':
    case 'error':
    case 'over-budget':
    case 'stale':
      return 'failed';
    case 'missed':
      return 'missed';
    // A run cut short by the app closing, one a cap held back, and one still running are not news of this kind.
    default:
      return null;
  }
}

/**
 * What an activity-log line means for notifications, or null when it means
 * nothing. The line's own free text is never looked at beyond its fixed
 * fields: kind, action and status.
 */
export function noticeOfAudit(entry: Pick<AuditEntry, 'kind' | 'action' | 'status'>): { kind: 'safety' } | { kind: 'tasks'; source: 'background'; outcome: TaskOutcome } | null {
  // A spending or token limit ended a task. The owner's own "Pause all bots" is written with another status.
  if (entry.kind === 'budget' && entry.status === 'stopped') return { kind: 'safety' };
  // The rule against repeating one step ended a task.
  if (entry.kind === 'guard' && entry.status === 'halt') return { kind: 'safety' };
  // A background task, or a goal a lead bot worked on (stage 7; both are on the Team page). A goal's own tasks are
  // not announced one by one: the goal's end says it. One that was stopped, cut short by the app closing or put on
  // hold by "Pause all bots" is the owner's own doing or is said in the window, and is not news of this kind.
  // A turn the app started by itself when such a task came back ends like one: nobody was there to see it.
  if (entry.kind === 'fleet' && (entry.action === 'task.end' || entry.action === 'goal.end' || entry.action === 'carry-on.end')) {
    if (entry.status === 'done') return { kind: 'tasks', source: 'background', outcome: 'finished' };
    if (entry.status === 'failed') return { kind: 'tasks', source: 'background', outcome: 'failed' };
  }
  return null;
}

export interface NotifierTimers {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface NotifierOptions {
  now(): number;
  timers: NotifierTimers;
  show(notice: OsNotice): void;
  /** The owner's switch for this kind, read when a notification is about to be shown. */
  enabled(kind: NotificationKind): boolean;
  /** True while the owner is looking at the app's window: the window itself tells them, so nothing is shown. */
  watching(): boolean;
  /** Requests waiting right now. Asked when the notification is shown, so it never names a count that is already out of date. */
  pendingApprovals(): number;
  /** Events of one kind arriving within this long of each other become one notification. */
  groupMs?: number;
  /** At least this long between two notifications of the same kind. */
  gapMs?: number;
  /** At most `maxPerWindow` notifications of all kinds together in any `windowMs`. */
  windowMs?: number;
  maxPerWindow?: number;
}

export interface Notifier {
  approvalWaiting(): void;
  taskEnded(source: TaskSource, outcome: TaskOutcome): void;
  reminderDue(): void;
  safetyStop(): void;
  /** Forgets what is waiting to be shown and stops the timers. */
  dispose(): void;
}

export const NOTIFY_DEFAULTS = { groupMs: 4_000, gapMs: 60_000, windowMs: 10 * 60_000, maxPerWindow: 6 } as const;

const noTasks = (): TaskCounts => ({ finished: 0, failed: 0, missed: 0, scheduled: 0, background: 0 });

/**
 * Turns events into notifications without ever making a storm of them.
 * Events of one kind that come close together are shown as one, with a
 * count; a kind that has just been shown waits before it is shown again and
 * collects meanwhile; and all kinds together are capped per ten minutes, so
 * a bot that fails in a loop costs the owner a few notifications and not
 * hundreds. What is collected while nothing may be shown is not lost: it is
 * in the next one's count.
 */
export function createNotifier(options: NotifierOptions): Notifier {
  const groupMs = options.groupMs ?? NOTIFY_DEFAULTS.groupMs;
  const gapMs = options.gapMs ?? NOTIFY_DEFAULTS.gapMs;
  const windowMs = options.windowMs ?? NOTIFY_DEFAULTS.windowMs;
  const maxPerWindow = options.maxPerWindow ?? NOTIFY_DEFAULTS.maxPerWindow;

  const timers = new Map<NotificationKind, unknown>();
  const lastShown = new Map<NotificationKind, number>();
  /** When each of the recent notifications was shown, oldest first. */
  let recent: number[] = [];
  let approvals = 0;
  let tasks = noTasks();
  let stops = 0;
  let reminders = 0;
  let disposed = false;

  const reset = (kind: NotificationKind): void => {
    if (kind === 'approvals') approvals = 0;
    else if (kind === 'tasks') tasks = noTasks();
    else if (kind === 'reminders') reminders = 0;
    else stops = 0;
  };

  const build = (kind: NotificationKind): OsNotice | null => {
    if (kind === 'approvals') return approvals > 0 ? approvalNotice(options.pendingApprovals()) : null;
    if (kind === 'tasks') return taskNotice(tasks);
    if (kind === 'reminders') return reminderNotice(reminders);
    return safetyNotice(stops);
  };

  const arm = (kind: NotificationKind, delayMs: number): void => {
    if (disposed || timers.has(kind)) return;
    timers.set(
      kind,
      options.timers.setTimeout(() => {
        timers.delete(kind);
        flush(kind);
      }, Math.max(0, delayMs)),
    );
  };

  function flush(kind: NotificationKind): void {
    if (disposed) return;
    let allowed: boolean;
    try {
      allowed = options.enabled(kind) && !options.watching();
    } catch {
      allowed = false;
    }
    if (!allowed) {
      // Switched off, or the owner is looking at the window: what was collected is dropped, not saved up for later.
      reset(kind);
      return;
    }
    const now = options.now();
    recent = recent.filter((at) => now - at < windowMs);
    if (recent.length >= maxPerWindow) {
      // Too many lately. This one waits until the oldest of them is old enough, and goes on collecting.
      arm(kind, (recent[0] as number) + windowMs - now);
      return;
    }
    const notice = build(kind);
    reset(kind);
    if (notice === null) return;
    recent.push(now);
    lastShown.set(kind, now);
    try {
      options.show(notice);
    } catch {
      // A system that cannot show it has nothing to be told again.
    }
  }

  const schedule = (kind: NotificationKind): void => {
    const last = lastShown.get(kind);
    const wait = last === undefined ? 0 : last + gapMs - options.now();
    arm(kind, Math.max(groupMs, wait));
  };

  return {
    approvalWaiting() {
      approvals += 1;
      schedule('approvals');
    },
    taskEnded(source, outcome) {
      tasks[outcome] += 1;
      tasks[source] += 1;
      schedule('tasks');
    },
    reminderDue() {
      reminders += 1;
      schedule('reminders');
    },
    safetyStop() {
      stops += 1;
      schedule('safety');
    },
    dispose() {
      disposed = true;
      for (const handle of timers.values()) options.timers.clearTimeout(handle);
      timers.clear();
    },
  };
}
