import { randomUUID } from 'node:crypto';
import { isEventTrigger, Routine, RoutineEvent, RoutineRunStatus } from '../../shared/routines';
import type { RoutineRun } from '../../shared/routines';
import { LATE_MS } from './catchUp';
import { closeIfRefused } from '../storage/sqlite';
import type { SqliteDb, SqliteValue } from '../storage/sqlite';

export interface StoredRoutine {
  routine: Routine;
  /** ISO 8601; null when nothing is scheduled (disabled, or a one-shot that has run). */
  nextRunAt: string | null;
}

export interface ClaimedRun {
  routine: Routine;
  /** A new row with status 'running'. */
  run: RoutineRun;
}

export { LATE_MS };

/** The version this build reads and writes. */
export const SCHEDULER_SCHEMA_VERSION = 3;

/** Events waiting for one routine. A flood beyond this is turned away, and the owner is told, rather than kept without end. */
export const EVENT_QUEUE_MAX = 200;
/** Claims older than this are forgotten. Longer than the longest mail retention window, so a re-sync can never bring back a message whose claim is gone. */
export const EVENT_CLAIM_KEEP_MS = 400 * 24 * 3_600_000;

const SUMMARY_CHARS = 5000;
/** 1 for a reminder, 0 for a task, also for a row that cannot be read: `claimDue` then releases it as before. */
const IS_REMINDER = `(CASE WHEN json_valid(definition) THEN json_extract(definition, '$.remind') IS NOT NULL ELSE 0 END)`;

export interface RunSlot {
  key: string;
  max: number;
  perMs: number;
}

export type RunSlotResult = { ok: true } | { ok: false; key: string; retryAt: string };

export interface FinishOutcome {
  status: Exclude<RoutineRunStatus, 'running'>;
  finishedAt: string;
  summary?: string;
  sessionId?: string;
  /**
   * When given, the routine's next time is set in the same transaction as
   * the run's end (null: nothing further is scheduled). Left out, the
   * routine's schedule is not touched, as after a run started by hand.
   */
  nextRunAt?: string | null;
  /** Switch the routine off: a one-shot has had its turn, however it ended. */
  disable?: boolean;
}

/**
 * Routines and their run history in scheduler.sqlite. Synchronous, as
 * node:sqlite is. The schema carries a version and migrates from every
 * earlier one on open.
 */
export interface SchedulerStore {
  upsert(routine: Routine, nextRunAt: string | null): void;
  remove(id: string): void;
  list(): StoredRoutine[];
  /**
   * In one transaction: takes the enabled routines due at `nowIso` (at most
   * `limit`), records a 'running' run for each and clears their next-run
   * time, so a second tick cannot start the same run again.
   */
  claimDue(nowIso: string, limit: number, which?: 'tasks' | 'reminders'): ClaimedRun[];
  /** A run the user started by hand: claimed the same way, whatever its next time, and its schedule is left alone. */
  claimNow(routineId: string, nowIso: string): ClaimedRun | null;
  /** Ends a run that is still 'running'. A run that has already ended is left as it is and null is returned. */
  finishRun(runId: string, outcome: FinishOutcome): RoutineRun | null;
  /** A due time that passed with the app closed or asleep: recorded, never run late without the user knowing. */
  recordMissed(routineId: string, scheduledFor: string, lateByMs: number, summary?: string): RoutineRun;
  /** Newest first. */
  history(routineId: string, limit: number): RoutineRun[];
  /** Runs still 'running' from a host that died become 'stale'. Returns how many. */
  markStaleOnStart(nowIso: string): number;
  /** Runs that really started (not missed, not skipped by a cap) since a moment. */
  recentRunCount(routineId: string, sinceIso: string): number;
  /**
   * Counts one start against each limit, or against none: if any of them is
   * full nothing is counted and the full one is named. A window's start is
   * written when its first run arrives and never moved by later ones.
   */
  takeRunSlots(slots: RunSlot[], nowIso: string): RunSlotResult;
  markNotified(runId: string): void;
  /** Keeps only the newest `keep` runs of a routine. */
  pruneRuns(routineId: string, keep: number): void;
  /**
   * Starts a routine for one event, or says why not. In one transaction: the
   * claim row for (routine, event key) is written, the run slots are counted,
   * the routine is marked running, the 'running' run row is added and the
   * event leaves the queue. The claim row is what makes "at most once" hold:
   * its primary key refuses a second one for the same event whatever
   * happened in between (a restart, a re-sync, a second process).
   *
   * 'duplicate': this event already started a run. 'busy': the routine is
   * running. 'rate-limited': a cap is full, nothing was counted or claimed.
   * 'missing': the routine is gone, switched off or unreadable.
   */
  claimEvent(routineId: string, event: RoutineEvent, slots: RunSlot[], nowIso: string): EventClaimResult;
  /** True when this event has already started a run of this routine. */
  hasEventClaim(routineId: string, eventKey: string): boolean;
  /** Keeps an event for later. 'duplicate' when it is already waiting or was already claimed; 'full' beyond EVENT_QUEUE_MAX. */
  enqueueEvent(routineId: string, event: RoutineEvent, nowIso: string): 'queued' | 'duplicate' | 'full';
  /** The oldest waiting event of each routine that has any, oldest first. */
  queuedHeads(): { routineId: string; event: RoutineEvent }[];
  queuedCount(routineId: string): number;
  /** Forgets what is waiting for a routine (it was switched off or removed). Returns how many. */
  clearQueue(routineId: string): number;
  /** A start that a cap held back: one row so the owner is told. */
  recordRateLimited(routineId: string, nowIso: string, summary: string, event?: Pick<RoutineEvent, 'key' | 'label'>): RoutineRun;
  /** Drops claims older than EVENT_CLAIM_KEEP_MS. Returns how many. */
  pruneEventClaims(nowIso: string): number;
  schemaVersion(): number;
  /** Lets go of the database file. Nothing else may be called afterwards. Closing twice is harmless. */
  close(): void;
}

export type EventClaimResult =
  | { state: 'started'; claim: ClaimedRun }
  | { state: 'duplicate' }
  | { state: 'busy' }
  | { state: 'missing' }
  | { state: 'rate-limited'; key: string; retryAt: string };

/**
 * How the file is brought from each version to the next. Entry n takes a
 * database at version n to n + 1; a new database runs them all. A change of
 * layout is always a new entry here, never an edit of an old one: files that
 * users already have were made by the old ones.
 */
export const MIGRATIONS: readonly string[] = [
  // 0 -> 1: routines and their runs.
  `
  CREATE TABLE routines (
    id TEXT PRIMARY KEY,
    bot_id TEXT NOT NULL,
    definition TEXT NOT NULL,
    enabled INTEGER NOT NULL,
    next_run_at TEXT,
    running_run_id TEXT,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE runs (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT NOT NULL UNIQUE,
    routine_id TEXT NOT NULL,
    scheduled_for TEXT NOT NULL,
    started_at TEXT,
    finished_at TEXT,
    status TEXT NOT NULL,
    late_by_ms INTEGER,
    summary TEXT,
    session_id TEXT,
    notified INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX runs_by_routine ON runs (routine_id, seq DESC);
  CREATE INDEX routines_due ON routines (enabled, next_run_at);
  `,
  // 1 -> 2: run-rate windows with a fixed start (P-164), so a cap survives a restart and its window is never slid.
  `
  CREATE TABLE rate_windows (
    key TEXT PRIMARY KEY,
    window_start TEXT NOT NULL,
    count INTEGER NOT NULL
  );
  `,
  // 2 -> 3: runs started by an event (a message that arrived). The claim table's primary key is the whole
  // guarantee that one event starts one routine at most once (P-323); the queue holds what a cap held back.
  `
  ALTER TABLE runs ADD COLUMN event_key TEXT;
  ALTER TABLE runs ADD COLUMN event_label TEXT;
  CREATE TABLE event_claims (
    routine_id TEXT NOT NULL,
    event_key TEXT NOT NULL,
    run_id TEXT,
    claimed_at TEXT NOT NULL,
    PRIMARY KEY (routine_id, event_key)
  );
  CREATE TABLE event_queue (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    routine_id TEXT NOT NULL,
    event_key TEXT NOT NULL,
    event TEXT NOT NULL,
    queued_at TEXT NOT NULL,
    UNIQUE (routine_id, event_key)
  );
  `,
];

/** The file was written by a newer build. It is not opened, because writing to a layout this build does not know could damage it. */
export class SchedulerSchemaError extends Error {
  constructor(found: number) {
    super(`The schedule file was made by a newer version of the app (layout ${found}; this version knows up to ${SCHEDULER_SCHEMA_VERSION}).`);
    this.name = 'SchedulerSchemaError';
  }
}

function migrate(db: SqliteDb): number {
  db.exec('CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL)');
  const row = db.prepare('SELECT version FROM schema_version LIMIT 1').get();
  let version = typeof row?.['version'] === 'number' ? row['version'] : 0;
  if (version > MIGRATIONS.length) throw new SchedulerSchemaError(version);
  while (version < MIGRATIONS.length) {
    const step = MIGRATIONS[version] as string;
    const next = version + 1;
    // One step, one transaction: a step that fails half way leaves the file at the version it had.
    db.transaction(() => {
      db.exec(step);
      db.exec('DELETE FROM schema_version');
      db.prepare('INSERT INTO schema_version (version) VALUES (?)').run(next);
    });
    version = next;
  }
  return version;
}

type Row = Record<string, unknown>;

const text = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined);

/** A label is shown in a list: one line, and no longer than the run row allows. */
const oneLine = (value: string): string => value.replace(/\s+/g, ' ').trim().slice(0, 200);

function toRun(row: Row): RoutineRun {
  const status = RoutineRunStatus.safeParse(row['status']);
  const startedAt = text(row['started_at']);
  const finishedAt = text(row['finished_at']);
  const summary = text(row['summary']);
  const sessionId = text(row['session_id']);
  const eventKey = text(row['event_key']);
  const eventLabel = text(row['event_label']);
  const late = row['late_by_ms'];
  return {
    id: String(row['id']),
    routineId: String(row['routine_id']),
    scheduledFor: String(row['scheduled_for']),
    ...(startedAt !== undefined ? { startedAt } : {}),
    ...(finishedAt !== undefined ? { finishedAt } : {}),
    // A status this build does not know (written by a newer one) is shown as an error rather than hidden.
    status: status.success ? status.data : 'error',
    ...(typeof late === 'number' || typeof late === 'bigint' ? { lateByMs: Number(late) } : {}),
    ...(summary !== undefined ? { summary } : {}),
    ...(sessionId !== undefined ? { sessionId } : {}),
    notified: row['notified'] === 1 || row['notified'] === 1n,
    ...(eventKey !== undefined ? { eventKey } : {}),
    ...(eventLabel !== undefined ? { eventLabel } : {}),
  };
}

function toRoutine(row: Row): Routine | null {
  try {
    const parsed = Routine.safeParse(JSON.parse(String(row['definition'])));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/**
 * A routine that an event starts is never due by the clock. A file may hold a
 * time for one all the same (it was a timed task before its trigger was
 * changed by an earlier build, or the file was edited): the time is removed
 * when the store opens, so such a routine cannot start by itself. Rows this
 * build cannot read are left exactly as they are.
 */
function clearEventTimes(db: SqliteDb): void {
  for (const row of db.prepare('SELECT id, definition FROM routines WHERE next_run_at IS NOT NULL').all()) {
    const routine = toRoutine(row);
    if (routine !== null && isEventTrigger(routine.trigger)) db.prepare('UPDATE routines SET next_run_at = NULL WHERE id = ?').run(routine.id);
  }
}

/** Opens the store on a database, bringing its layout up to date first. Throws SchedulerSchemaError for a newer file. */
export function openSchedulerStore(db: SqliteDb): SchedulerStore {
  let version = closeIfRefused(db, () => {
    const found = migrate(db);
    clearEventTimes(db);
    return found;
  });

  const insertRun = (run: RoutineRun): void => {
    const values: SqliteValue[] = [
      run.id,
      run.routineId,
      run.scheduledFor,
      run.startedAt ?? null,
      run.finishedAt ?? null,
      run.status,
      run.lateByMs ?? null,
      run.summary ?? null,
      run.sessionId ?? null,
      run.notified ? 1 : 0,
      run.eventKey ?? null,
      run.eventLabel ?? null,
    ];
    db.prepare(
      'INSERT INTO runs (id, routine_id, scheduled_for, started_at, finished_at, status, late_by_ms, summary, session_id, notified, event_key, event_label) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(...values);
  };

  const startRun = (routine: Routine, scheduledFor: string, nowIso: string, id: string, event?: Pick<RoutineEvent, 'key' | 'label'>): RoutineRun => {
    const lateByMs = Date.parse(nowIso) - Date.parse(scheduledFor);
    const run: RoutineRun = {
      id,
      routineId: routine.id,
      scheduledFor,
      startedAt: nowIso,
      status: 'running',
      ...(Number.isFinite(lateByMs) && lateByMs >= LATE_MS ? { lateByMs } : {}),
      notified: false,
      ...(event !== undefined ? { eventKey: event.key.slice(0, 200), eventLabel: oneLine(event.label) } : {}),
    };
    insertRun(run);
    return run;
  };

  const readEvent = (raw: unknown): RoutineEvent | null => {
    try {
      const parsed = RoutineEvent.safeParse(JSON.parse(String(raw)));
      return parsed.success ? parsed.data : null;
    } catch {
      return null;
    }
  };

  const getRun = (runId: string): RoutineRun | null => {
    const row = db.prepare('SELECT * FROM runs WHERE id = ?').get(runId);
    return row === undefined ? null : toRun(row);
  };

  const api: SchedulerStore = {
    upsert(routine, nextRunAt) {
      db.prepare(
        `INSERT INTO routines (id, bot_id, definition, enabled, next_run_at, running_run_id, updated_at)
         VALUES (?, ?, ?, ?, ?, NULL, ?)
         ON CONFLICT (id) DO UPDATE SET bot_id = excluded.bot_id, definition = excluded.definition, enabled = excluded.enabled,
           next_run_at = excluded.next_run_at, updated_at = excluded.updated_at`,
        // A routine that something happening starts (mail, a webhook, a new file) has no clock time, whatever the caller passed.
      ).run(routine.id, routine.botId, JSON.stringify(routine), routine.enabled ? 1 : 0, routine.enabled && !isEventTrigger(routine.trigger) ? nextRunAt : null, new Date().toISOString());
    },

    remove(id) {
      db.transaction(() => {
        db.prepare('DELETE FROM runs WHERE routine_id = ?').run(id);
        db.prepare('DELETE FROM rate_windows WHERE key = ?').run(`routine:${id}`);
        db.prepare('DELETE FROM event_claims WHERE routine_id = ?').run(id);
        db.prepare('DELETE FROM event_queue WHERE routine_id = ?').run(id);
        db.prepare('DELETE FROM routines WHERE id = ?').run(id);
      });
    },

    list() {
      const out: StoredRoutine[] = [];
      for (const row of db.prepare('SELECT * FROM routines ORDER BY rowid').all()) {
        const routine = toRoutine(row);
        // A definition this build cannot read is left in the file untouched and not offered for running.
        if (routine !== null) out.push({ routine, nextRunAt: text(row['next_run_at']) ?? null });
      }
      return out;
    },

    claimDue(nowIso, limit, which) {
      if (!(limit > 0)) return [];
      return db.transaction(() => {
        const due = db
          .prepare(
            `SELECT id, next_run_at FROM routines
             WHERE enabled = 1 AND running_run_id IS NULL AND next_run_at IS NOT NULL AND next_run_at <= ?${which === undefined ? '' : ` AND ${IS_REMINDER} = ${which === 'reminders' ? 1 : 0}`}
             ORDER BY next_run_at, rowid LIMIT ?`,
          )
          .all(nowIso, Math.floor(limit));
        const claimed: ClaimedRun[] = [];
        for (const candidate of due) {
          const scheduledFor = String(candidate['next_run_at']);
          const runId = randomUUID();
          // The claim itself: one statement that only succeeds while the routine is still unclaimed and still due.
          // Whoever gets the row back owns the run; a second tick, or a second process on the same file, gets nothing.
          const row = db
            .prepare(
              `UPDATE routines SET running_run_id = ?, next_run_at = NULL, updated_at = ?
               WHERE id = ? AND enabled = 1 AND running_run_id IS NULL AND next_run_at IS NOT NULL AND next_run_at <= ?
               RETURNING *`,
            )
            .get(runId, nowIso, String(candidate['id']), nowIso);
          if (row === undefined) continue;
          const routine = toRoutine(row);
          if (routine === null) {
            // Unreadable definition: released at once, with nothing scheduled, so it is not claimed on every tick.
            db.prepare('UPDATE routines SET running_run_id = NULL WHERE id = ?').run(String(candidate['id']));
            continue;
          }
          claimed.push({ routine, run: startRun(routine, scheduledFor, nowIso, runId) });
        }
        return claimed;
      });
    },

    claimNow(routineId, nowIso) {
      return db.transaction(() => {
        const runId = randomUUID();
        const row = db
          .prepare('UPDATE routines SET running_run_id = ?, updated_at = ? WHERE id = ? AND running_run_id IS NULL RETURNING *')
          .get(runId, nowIso, routineId);
        if (row === undefined) return null;
        const routine = toRoutine(row);
        if (routine === null) {
          db.prepare('UPDATE routines SET running_run_id = NULL WHERE id = ?').run(routineId);
          return null;
        }
        return { routine, run: startRun(routine, nowIso, nowIso, runId) };
      });
    },

    finishRun(runId, outcome) {
      return db.transaction(() => {
        const summary = outcome.summary === undefined ? null : outcome.summary.slice(0, SUMMARY_CHARS);
        const changed = db
          .prepare(
            `UPDATE runs SET status = ?, finished_at = ?, summary = COALESCE(?, summary), session_id = COALESCE(?, session_id)
             WHERE id = ? AND status = 'running' RETURNING routine_id`,
          )
          .get(outcome.status, outcome.finishedAt, summary, outcome.sessionId ?? null, runId);
        // Already ended (recorded as interrupted at shutdown, or as stale): the first record stands.
        if (changed === undefined) return null;
        const routineId = String(changed['routine_id']);
        db.prepare('UPDATE routines SET running_run_id = NULL, updated_at = ? WHERE id = ? AND running_run_id = ?').run(outcome.finishedAt, routineId, runId);
        if (outcome.nextRunAt !== undefined) {
          db.prepare('UPDATE routines SET next_run_at = CASE WHEN enabled = 1 THEN ? ELSE NULL END WHERE id = ?').run(outcome.nextRunAt, routineId);
        }
        if (outcome.disable === true) {
          const row = db.prepare('SELECT definition FROM routines WHERE id = ?').get(routineId);
          const routine = row === undefined ? null : toRoutine(row);
          if (routine !== null) {
            db.prepare('UPDATE routines SET enabled = 0, next_run_at = NULL, definition = ? WHERE id = ?').run(JSON.stringify({ ...routine, enabled: false }), routineId);
          }
        }
        return getRun(runId);
      });
    },

    recordMissed(routineId, scheduledFor, lateByMs, summary) {
      const run: RoutineRun = {
        id: randomUUID(),
        routineId,
        scheduledFor,
        status: 'missed',
        lateByMs: Math.max(0, Math.floor(lateByMs)),
        ...(summary !== undefined ? { summary: summary.slice(0, SUMMARY_CHARS) } : {}),
        notified: false,
      };
      insertRun(run);
      return run;
    },

    history(routineId, limit) {
      const count = Math.max(1, Math.min(Math.floor(limit) || 1, 500));
      return db.prepare('SELECT * FROM runs WHERE routine_id = ? ORDER BY seq DESC LIMIT ?').all(routineId, count).map(toRun);
    },

    markStaleOnStart(nowIso) {
      return db.transaction(() => {
        const result = db.prepare(`UPDATE runs SET status = 'stale', finished_at = ? WHERE status = 'running'`).run(nowIso);
        db.prepare('UPDATE routines SET running_run_id = NULL WHERE running_run_id IS NOT NULL').run();
        return Number(result.changes);
      });
    },

    recentRunCount(routineId, sinceIso) {
      const row = db
        .prepare(`SELECT COUNT(*) AS n FROM runs WHERE routine_id = ? AND started_at IS NOT NULL AND started_at >= ? AND status NOT IN ('missed', 'rate-limited')`)
        .get(routineId, sinceIso);
      return Number(row?.['n'] ?? 0);
    },

    takeRunSlots(slots, nowIso) {
      const now = Date.parse(nowIso);
      return db.transaction((): RunSlotResult => {
        const plan: { key: string; reset: boolean }[] = [];
        for (const slot of slots) {
          const max = Math.floor(slot.max);
          if (!(max > 0) || !(slot.perMs > 0)) return { ok: false, key: slot.key, retryAt: new Date(now + 60_000).toISOString() };
          const row = db.prepare('SELECT window_start, count FROM rate_windows WHERE key = ?').get(slot.key);
          const start = row === undefined ? Number.NaN : Date.parse(String(row['window_start']));
          const open = Number.isFinite(start) && now < start + slot.perMs && now >= start;
          if (!open) {
            plan.push({ key: slot.key, reset: true });
            continue;
          }
          if (Number(row?.['count'] ?? 0) >= max) return { ok: false, key: slot.key, retryAt: new Date(start + slot.perMs).toISOString() };
          plan.push({ key: slot.key, reset: false });
        }
        for (const step of plan) {
          if (step.reset) {
            // The only place a window's start is written: when it opens.
            db.prepare('INSERT INTO rate_windows (key, window_start, count) VALUES (?, ?, 1) ON CONFLICT (key) DO UPDATE SET window_start = excluded.window_start, count = 1').run(step.key, nowIso);
          } else {
            db.prepare('UPDATE rate_windows SET count = count + 1 WHERE key = ?').run(step.key);
          }
        }
        return { ok: true };
      });
    },

    markNotified(runId) {
      db.prepare('UPDATE runs SET notified = 1 WHERE id = ?').run(runId);
    },

    pruneRuns(routineId, keep) {
      db.prepare('DELETE FROM runs WHERE routine_id = ? AND seq <= (SELECT seq FROM runs WHERE routine_id = ? ORDER BY seq DESC LIMIT 1 OFFSET ?)').run(routineId, routineId, Math.max(1, Math.floor(keep)));
    },

    claimEvent(routineId, event, slots, nowIso) {
      try {
        return db.transaction((): EventClaimResult => {
          const row = db.prepare('SELECT * FROM routines WHERE id = ?').get(routineId);
          const routine = row === undefined ? null : toRoutine(row);
          if (row === undefined || routine === null || !routine.enabled) return { state: 'missing' };
          if (db.prepare('SELECT 1 AS x FROM event_claims WHERE routine_id = ? AND event_key = ?').get(routineId, event.key) !== undefined) {
            // Already started once. Whatever is still waiting under the same key goes too.
            db.prepare('DELETE FROM event_queue WHERE routine_id = ? AND event_key = ?').run(routineId, event.key);
            return { state: 'duplicate' };
          }
          if (row['running_run_id'] !== null && row['running_run_id'] !== undefined) return { state: 'busy' };
          const taken = api.takeRunSlots(slots, nowIso);
          if (!taken.ok) return { state: 'rate-limited', key: taken.key, retryAt: taken.retryAt };
          const runId = randomUUID();
          // The claim. A second insert for the same pair fails on the primary key and rolls everything
          // above back, the counted slot included.
          db.prepare('INSERT INTO event_claims (routine_id, event_key, run_id, claimed_at) VALUES (?, ?, ?, ?)').run(routineId, event.key, runId, nowIso);
          db.prepare('UPDATE routines SET running_run_id = ?, updated_at = ? WHERE id = ?').run(runId, nowIso, routineId);
          db.prepare('DELETE FROM event_queue WHERE routine_id = ? AND event_key = ?').run(routineId, event.key);
          return { state: 'started', claim: { routine, run: startRun(routine, nowIso, nowIso, runId, event) } };
        });
      } catch (err) {
        // Another process on the same file got there first.
        if (err instanceof Error && /UNIQUE|PRIMARY KEY|constraint/i.test(err.message)) return { state: 'duplicate' };
        throw err;
      }
    },

    hasEventClaim(routineId, eventKey) {
      return db.prepare('SELECT 1 AS x FROM event_claims WHERE routine_id = ? AND event_key = ?').get(routineId, eventKey) !== undefined;
    },

    enqueueEvent(routineId, event, nowIso) {
      return db.transaction(() => {
        if (api.hasEventClaim(routineId, event.key)) return 'duplicate';
        if (db.prepare('SELECT 1 AS x FROM event_queue WHERE routine_id = ? AND event_key = ?').get(routineId, event.key) !== undefined) return 'duplicate';
        if (api.queuedCount(routineId) >= EVENT_QUEUE_MAX) return 'full';
        db.prepare('INSERT INTO event_queue (routine_id, event_key, event, queued_at) VALUES (?, ?, ?, ?)').run(routineId, event.key, JSON.stringify(event), nowIso);
        return 'queued';
      });
    },

    queuedHeads() {
      const out: { routineId: string; event: RoutineEvent }[] = [];
      const rows = db.prepare('SELECT q.seq, q.routine_id, q.event FROM event_queue q WHERE q.seq = (SELECT MIN(seq) FROM event_queue WHERE routine_id = q.routine_id) ORDER BY q.seq').all();
      for (const row of rows) {
        const event = readEvent(row['event']);
        // A row this build cannot read would otherwise block everything behind it for ever.
        if (event === null) db.prepare('DELETE FROM event_queue WHERE seq = ?').run(Number(row['seq']));
        else out.push({ routineId: String(row['routine_id']), event });
      }
      return out;
    },

    queuedCount(routineId) {
      return Number(db.prepare('SELECT COUNT(*) AS n FROM event_queue WHERE routine_id = ?').get(routineId)?.['n'] ?? 0);
    },

    clearQueue(routineId) {
      return Number(db.prepare('DELETE FROM event_queue WHERE routine_id = ?').run(routineId).changes);
    },

    recordRateLimited(routineId, nowIso, summary, event) {
      const run: RoutineRun = {
        id: randomUUID(),
        routineId,
        scheduledFor: nowIso,
        finishedAt: nowIso,
        status: 'rate-limited',
        summary: summary.slice(0, SUMMARY_CHARS),
        notified: false,
        ...(event !== undefined ? { eventKey: event.key.slice(0, 200), eventLabel: oneLine(event.label) } : {}),
      };
      insertRun(run);
      return run;
    },

    pruneEventClaims(nowIso) {
      const before = new Date(Date.parse(nowIso) - EVENT_CLAIM_KEEP_MS).toISOString();
      return Number(db.prepare('DELETE FROM event_claims WHERE claimed_at < ?').run(before).changes);
    },

    schemaVersion() {
      const row = db.prepare('SELECT version FROM schema_version LIMIT 1').get();
      version = typeof row?.['version'] === 'number' ? row['version'] : version;
      return version;
    },

    close() {
      try {
        db.close();
      } catch {
        // Already closed.
      }
    },
  };
  return api;
}
