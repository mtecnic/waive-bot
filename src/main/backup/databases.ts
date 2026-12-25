import { rmSync, statSync } from 'node:fs';
import { z } from 'zod';
import { openOutboxStore, OUTBOX_MIGRATIONS } from '../../agent-host/mail/outbox';
import { nextRun, parseCron } from '../../agent-host/scheduler/cron';
import { MIGRATIONS as SCHEDULER_STEPS, openSchedulerStore } from '../../agent-host/scheduler/store';
import { openSqlite } from '../../agent-host/storage/sqlite';
import type { SqliteDb } from '../../agent-host/storage/sqlite';
import { Sha256Hex } from '../../shared/attachments';
import type { BackupContents, DoAgain, TaskLine } from '../../shared/backup';
import { BotId, ID_PATTERN, OpaqueId, SessionId } from '../../shared/ids';
import type { MailDraftState } from '../../shared/mail';
import { isEventTrigger, MAX_REMINDER_CHARS, Routine, RoutineRunStatus } from '../../shared/routines';
import type { RoutineTrigger } from '../../shared/routines';
import { BackupError } from './format';
import { withRoom } from './reach';
import { isFull, madeAnew, MAX_DATABASE_BYTES, MAX_ROWS } from './rows';
import type { Cell, Layout, Taken } from './rows';
import { shownName } from './shown';

/**
 * The app's two databases that are worth keeping: scheduled tasks and drafts.
 * The agent host has them open and writes to them while a backup is made, so
 * they are never copied as files (a newer part may stand in the file beside
 * them): SQLite makes the copy itself, from another connection, which it is
 * made for.
 */

interface SqliteModule {
  DatabaseSync: new (file: string, options?: { readOnly?: boolean }) => { exec(sql: string): void; prepare(sql: string): { run(...params: string[]): unknown; all(): Record<string, unknown>[] }; close(): void };
  backup?(source: unknown, path: string): Promise<number>;
}

function sqliteModule(): SqliteModule {
  // Asked for at run time, as in agent-host/storage/sqlite.ts, and for the same reason.
  return (process as unknown as { getBuiltinModule(id: string): unknown }).getBuiltinModule('node:sqlite') as SqliteModule;
}

/** A consistent copy of a database another process may be writing to. `to` must not exist. */
export async function copyDatabase(from: string, to: string, module: SqliteModule = sqliteModule()): Promise<void> {
  const source = new module.DatabaseSync(from);
  try {
    source.exec('PRAGMA busy_timeout = 10000');
    if (typeof module.backup === 'function') await module.backup(source, to);
    // A runtime without that function: the same through a statement, which also reads one consistent state.
    else source.prepare('VACUUM INTO ?').run(to);
  } finally {
    source.close();
  }
  // One file, with nothing standing beside it: the copy is stored as it is.
  const copy = new module.DatabaseSync(to);
  let rows = 0;
  try {
    copy.exec('PRAGMA journal_mode = DELETE');
    for (const { name } of copy.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all()) rows += Number(copy.prepare(`SELECT count(*) AS n FROM "${String(name).replaceAll('"', '""')}"`).all()[0]?.['n']);
  } finally {
    copy.close();
  }
  // More than a restore reads (rows.ts): said now, and not when the backup is needed.
  if (rows > MAX_ROWS || statSync(to).size > MAX_DATABASE_BYTES) throw new BackupError('too-large');
}

/** Text a table of the app holds as JSON, as the app reads it. Undefined when it is not that. */
function read<T>(schema: z.ZodType<T>, cell: Cell | undefined): T | undefined {
  if (typeof cell !== 'string') return undefined;
  try {
    return schema.safeParse(JSON.parse(cell)).data;
  } catch {
    return undefined;
  }
}

/** A moment as the app writes it down. Compared as text in some places, so it has to be written the same way. */
const isTime = (cell: Cell | undefined): boolean => typeof cell === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(cell) && Number.isFinite(Date.parse(cell));
const noneOr = (cell: Cell | undefined, is: (cell: Cell | undefined) => boolean): boolean => cell === null || is(cell);
const fits = (schema: z.ZodType) => (cell: Cell | undefined): boolean => schema.safeParse(cell).success;
// Asked of every row of the long tables, so without a schema.
const isName = (cell: Cell | undefined): boolean => typeof cell === 'string' && cell.length > 0 && cell.length <= 1000;
const isCount = (cell: Cell | undefined): boolean => typeof cell === 'number' && cell >= 0;
const isOneOf = (values: readonly string[]) => (cell: Cell | undefined): boolean => typeof cell === 'string' && values.includes(cell);
const isBot = fits(BotId);
const isSession = fits(SessionId);
const isStatus = isOneOf(RoutineRunStatus.options);

/** Every table of the schedule, and which of its rows a restore takes (rows.ts). A new table fails a test until somebody decides about it here. */
export const SCHEDULE: Layout = {
  steps: SCHEDULER_STEPS,
  tables: {
    routines: {
      // Each is read whole, and none of them is small.
      max: 20_000,
      take(row) {
        const routine = read(Routine, row['definition']);
        if (routine === undefined || routine.id !== row['id'] || !isTime(row['updated_at'])) return null;
        // What the scheduler goes by stands beside the task a second time, and has to say the same.
        const byTheClock = routine.enabled && !isEventTrigger(routine.trigger);
        return { ...row, bot_id: routine.botId, definition: JSON.stringify(routine), enabled: routine.enabled ? 1 : 0, next_run_at: byTheClock && isTime(row['next_run_at']) ? (row['next_run_at'] ?? null) : null };
      },
    },
    runs: {
      // Numbered anew, in the order they were read, which is that of the old numbers. After the highest number there is
      // none for the next run, and then no task would run any more.
      take: (row) =>
        isName(row['id']) && isName(row['routine_id']) && isStatus(row['status']) && isTime(row['scheduled_for']) && noneOr(row['started_at'], isTime) && noneOr(row['finished_at'], isTime) && noneOr(row['late_by_ms'], isCount) && noneOr(row['session_id'], isSession)
          ? { ...row, seq: null, notified: row['notified'] === 0 ? 0 : 1 }
          : null,
    },
    rate_windows: { take: (row) => (isName(row['key']) && isTime(row['window_start']) && isCount(row['count']) ? row : null) },
    event_claims: { take: (row) => (isName(row['routine_id']) && isName(row['event_key']) && isTime(row['claimed_at']) ? row : null) },
    event_queue: 'left out',
  },
};

const People = z.object({ to: z.array(z.string().max(1000)).max(1000), cc: z.array(z.string().max(1000)).max(1000), bcc: z.array(z.string().max(1000)).max(1000) });
const Files = z.array(z.object({ name: z.string().max(1000), path: z.string().max(4096), sizeBytes: z.number().min(0), sha256: Sha256Hex })).max(1000);
const isMailId = (cell: Cell | undefined): boolean => typeof cell === 'string' && ID_PATTERN.test(cell);
const isDraft = fits(OpaqueId);
const DRAFT_STATES: Readonly<Record<MailDraftState, true>> = { draft: true, 'awaiting-approval': true, sent: true, failed: true, discarded: true };
const isState = isOneOf(Object.keys(DRAFT_STATES));

/** The same for drafts and what was sent. `note`: what a draft says that waited for a yes on the other PC. */
export const outbox = (now: Date, note: string, waited: () => void): Layout => ({
  steps: OUTBOX_MIGRATIONS,
  tables: {
    drafts: {
      take(row) {
        const people = read(People, row['recipients']);
        const files = read(Files, row['attachments']);
        const { state } = row;
        if (people === undefined || files === undefined || !isDraft(row['id']) || !isMailId(row['mailbox_id']) || !noneOr(row['bot_id'], isBot) || !isState(state) || !isTime(row['created_at']) || !isTime(row['updated_at'])) return null;
        const same = { ...row, recipients: JSON.stringify(people), attachments: JSON.stringify(files) };
        if (state !== 'awaiting-approval') return same;
        waited();
        return { ...same, state: 'draft', asked_hash: null, note, updated_at: now.toISOString() };
      },
    },
    // "The owner gave this attachment to this bot": a yes, so it is given again.
    releases: 'left out',
    send_log: {
      // The number the mail service gave a message shows the app that a mail it finds later is the owner's own and not
      // somebody else's words. That is not for a file to say, so such a mail counts as one that came in.
      take: (row) => (isName(row['draft_id']) && isMailId(row['mailbox_id']) && noneOr(row['bot_id'], isBot) && isTime(row['sent_at']) ? { ...row, seq: null, server_id: null, server_folder: null } : null),
    },
    send_counts: { take: (row) => (isMailId(row['mailbox_id']) && isName(row['window_day']) && isTime(row['window_opened_at']) && isCount(row['count']) ? row : null) },
  },
});

/** Puts a new database in the place of one from a backup, and runs `work` on the new one. Leaves one file behind. */
function withNew<T>(file: string, layout: Layout, work: (db: SqliteDb, taken: Taken) => T): T {
  const taken = madeAnew(file, layout);
  const db = openSqlite(file);
  let done: T;
  try {
    // In one go: a schedule can hold thousands of tasks, and each written by itself waits for the disk.
    done = db.transaction(() => work(db, taken));
    db.exec('PRAGMA journal_mode = DELETE');
  } catch (err) {
    throw err instanceof BackupError ? err : new BackupError(isFull(err) ? 'no-space' : 'contents');
  } finally {
    db.close();
  }
  for (const beside of [`${file}-wal`, `${file}-shm`]) rmSync(beside, { force: true });
  return done;
}

const STARTS: Readonly<Record<RoutineTrigger['kind'], TaskLine['starts']>> = { cron: 'time', once: 'time', mail: 'mail', folder: 'file', webhook: 'web' };

/** Only shows the owner a few words at a time of the clock, and no bot is asked. Anything else that calls itself a reminder is a task. */
const isReminder = (routine: Routine): boolean => routine.remind !== undefined && !isEventTrigger(routine.trigger) && routine.prompt.length <= MAX_REMINDER_CHARS;

const MISSED = 'This time came between the backup and the restore. It was not made up, because the other PC may have done it.';

/**
 * The scheduled tasks of the other PC, so that none of them runs for a time
 * that PC has already dealt with. A time that passed since the backup counts
 * as missed and the task goes on with its next one; a task for one time only
 * is switched off and listed. Reminders are left alone: told twice is better
 * than not at all. Mail and calls that waited for a free place are dropped,
 * because the other PC has them too.
 *
 * A task goes on by itself after Resume, so the owner is shown each one that
 * is on, and what starts it. One that has no room there is switched off. The
 * senders whose mail may start a task with more tools than usual are taken
 * out of every task: that is a yes, and it is given again. Such a task is
 * switched off too, because without them any mail would start it. Rows this app
 * cannot read are left out and counted, so that none of them turns into a task
 * later that nobody was shown.
 */
export function settleScheduler(file: string, now: Date): { again: DoAgain[]; tasks: BackupContents['tasks']; names: ReadonlyMap<string, string> } {
  return withNew(file, SCHEDULE, (db, { lost, leftOut }) => {
    const store = openSchedulerStore(db);
    // What belongs to a task that could not be read.
    for (const table of ['runs', 'event_claims']) db.exec(`DELETE FROM ${table} WHERE routine_id NOT IN (SELECT id FROM routines)`);
    const trusting: string[] = [];
    for (const { routine } of store.list()) {
      const { trigger } = routine;
      if (trigger.kind !== 'mail') continue;
      const { trusted, ...plain } = trigger;
      if (trusted === undefined) continue;
      trusting.push(routine.name);
      store.upsert({ ...routine, trigger: plain, enabled: false }, null);
    }
    store.markStaleOnStart(now.toISOString());
    // The app says how a run went that nobody was told about, as soon as it starts. These are words out of the file, and
    // nothing of the file is said before the owner presses Resume. Only a reminder is told then, once more.
    for (const { routine } of store.list()) {
      const latest = isReminder(routine) ? store.history(routine.id, 1)[0] : undefined;
      if (latest?.status === 'success' && !latest.notified) store.upsert({ ...routine, enabled: true }, latest.scheduledFor);
    }
    db.exec('UPDATE runs SET notified = 1');
    const missed: string[] = [];
    const waiting = leftOut['event_queue'] ?? 0;
    for (const { routine, nextRunAt } of store.list()) {
      if (!routine.enabled || isReminder(routine)) continue;
      const due = nextRunAt === null ? Number.NaN : Date.parse(nextRunAt);
      if (routine.trigger.kind === 'once') {
        if (nextRunAt !== null && due > now.getTime()) continue;
        store.upsert({ ...routine, enabled: false }, null);
      } else if (routine.trigger.kind === 'cron') {
        if (due > now.getTime()) continue;
        let next: string | null = null;
        try {
          next = nextRun(parseCron(routine.trigger.expression), now, routine.trigger.timezone)?.toISOString() ?? null;
        } catch {
          // A schedule this app cannot read has no next time, here as anywhere.
        }
        store.upsert(routine, next);
      } else continue;
      // Without a time it was running when the backup was made: its row says so, and it is not listed as missed.
      if (!Number.isFinite(due)) continue;
      store.recordMissed(routine.id, new Date(due).toISOString(), now.getTime() - due, MISSED);
      missed.push(routine.name);
    }
    const all = store.list();
    const reminders = all.filter(({ routine }) => isReminder(routine));
    // What somebody else can start comes first.
    const on = all.filter(({ routine }) => routine.enabled && !isReminder(routine)).sort((a, b) => Number(isEventTrigger(b.routine.trigger)) - Number(isEventTrigger(a.routine.trigger)));
    const { rows, cut } = withRoom(on, ({ routine }): TaskLine[] => [{ name: shownName(routine.name), starts: STARTS[routine.trigger.kind] }]);
    for (const { routine } of cut) store.upsert({ ...routine, enabled: false }, null);
    return {
      again: [
        ...(trusting.length > 0 ? [{ what: 'task-senders' as const, names: trusting, count: trusting.length }] : []),
        ...(cut.size > 0 ? [{ what: 'tasks-off' as const, count: cut.size }] : []),
        ...(missed.length > 0 ? [{ what: 'missed' as const, names: missed.slice(0, 200), count: missed.length }] : []),
        ...(waiting > 0 ? [{ what: 'events' as const, count: waiting }] : []),
        ...(lost > 0 ? [{ what: 'tasks-lost' as const, count: lost }] : []),
      ],
      tasks: { total: all.length - reminders.length, reminders: reminders.filter(({ routine }) => routine.enabled).length, on: rows },
      names: new Map(all.map(({ routine }) => [routine.id, routine.name])),
    };
  });
}

/** Mail that waited for a yes on the other PC is a plain draft here: the yes may have been given there since. */
export function settleOutbox(file: string, now: Date, note: string): DoAgain[] {
  let waiting = 0;
  return withNew(file, outbox(now, note, () => (waiting += 1)), (db, { lost, leftOut }) => {
    openOutboxStore(db);
    const released = leftOut['releases'] ?? 0;
    return [
      ...(waiting > 0 ? [{ what: 'drafts' as const, count: waiting }] : []),
      ...(released > 0 ? [{ what: 'mail-files' as const, count: released }] : []),
      ...(lost > 0 ? [{ what: 'drafts-lost' as const, count: lost }] : []),
    ];
  });
}

/** The attachments drafts still name, as text to look for their files in. */
export function draftAttachments(file: string): string {
  const db = openSqlite(file);
  try {
    const text = db
      .prepare("SELECT attachments FROM drafts WHERE state != 'discarded'")
      .all()
      .map((row) => String(row['attachments']))
      .join('\n');
    db.exec('PRAGMA journal_mode = DELETE');
    return text;
  } catch {
    return '';
  } finally {
    db.close();
  }
}
