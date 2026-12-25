import { existsSync, rmSync } from 'node:fs';
import { nextRun, parseCron } from '../../agent-host/scheduler/cron';
import { openSchedulerStore } from '../../agent-host/scheduler/store';
import { openOutboxStore } from '../../agent-host/mail/outbox';
import { openSqlite } from '../../agent-host/storage/sqlite';
import type { SqliteDb } from '../../agent-host/storage/sqlite';
import type { DoAgain } from '../../shared/backup';
import { BackupError } from './format';

/**
 * The app's two databases that are worth keeping: scheduled tasks and drafts.
 * The agent host has them open and writes to them while a backup is made, so
 * they are never copied as files (a newer part may stand in the file beside
 * them): SQLite makes the copy itself, from another connection, which it is
 * made for.
 */

interface SqliteModule {
  DatabaseSync: new (file: string, options?: { readOnly?: boolean }) => { exec(sql: string): void; prepare(sql: string): { run(...params: string[]): unknown }; close(): void };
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
  try {
    copy.exec('PRAGMA journal_mode = DELETE');
  } finally {
    copy.close();
  }
}

/** Opens a database that came out of a backup, refusing what the app never makes: a damaged one, and one with statements of its own. */
function openRestored(file: string): SqliteDb {
  let db: SqliteDb;
  try {
    db = openSqlite(file);
  } catch {
    // Not a database at all.
    throw new BackupError('contents');
  }
  try {
    db.exec('PRAGMA trusted_schema = OFF');
    const own = db.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE type IN ('trigger', 'view')").get();
    const check = db.prepare('PRAGMA quick_check(1)').get();
    if (Number(own?.['n']) !== 0 || Object.values(check ?? {})[0] !== 'ok') throw new BackupError('contents');
    return db;
  } catch (err) {
    db.close();
    throw err instanceof BackupError ? err : new BackupError('contents');
  }
}

/** Runs `work` on a restored database and leaves one file behind. A layout this app does not know, or none at all, is refused. */
function withRestored<T>(file: string, work: (db: SqliteDb) => T): T {
  const db = openRestored(file);
  let done: T;
  try {
    done = work(db);
    db.exec('PRAGMA journal_mode = DELETE');
  } catch (err) {
    if (err instanceof Error && /SchemaError$/.test(err.name)) throw new BackupError('newer-app');
    throw err instanceof BackupError ? err : new BackupError('contents');
  } finally {
    db.close();
  }
  for (const beside of [`${file}-wal`, `${file}-shm`]) if (existsSync(beside)) rmSync(beside, { force: true });
  return done;
}

const MISSED = 'This time came between the backup and the restore. It was not made up, because the other PC may have done it.';

/**
 * The scheduled tasks of the other PC, so that none of them runs for a time
 * that PC has already dealt with. A time that passed since the backup counts
 * as missed and the task goes on with its next one; a task for one time only
 * is switched off and listed. Reminders are left alone: told twice is better
 * than not at all. Mail and calls that waited for a free place are dropped,
 * because the other PC has them too.
 */
export function settleScheduler(file: string, now: Date): DoAgain[] {
  return withRestored(file, (db) => {
    const store = openSchedulerStore(db);
    store.markStaleOnStart(now.toISOString());
    const missed: string[] = [];
    const waiting = Number(db.prepare('DELETE FROM event_queue').run().changes);
    for (const { routine, nextRunAt } of store.list()) {
      if (!routine.enabled || routine.remind !== undefined) continue;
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
    return [...(missed.length > 0 ? [{ what: 'missed' as const, names: missed.slice(0, 200), count: missed.length }] : []), ...(waiting > 0 ? [{ what: 'events' as const, count: waiting }] : [])];
  });
}

/** Mail that waited for a yes on the other PC is a plain draft here: the yes may have been given there since. */
export function settleOutbox(file: string, now: Date, note: string): DoAgain[] {
  return withRestored(file, (db) => {
    openOutboxStore(db);
    const waiting = db.prepare("SELECT subject FROM drafts WHERE state = 'awaiting-approval'").all();
    db.prepare("UPDATE drafts SET state = 'draft', asked_hash = NULL, note = ?, updated_at = ? WHERE state = 'awaiting-approval'").run(note, now.toISOString());
    return waiting.length > 0 ? [{ what: 'drafts' as const, count: waiting.length }] : [];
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
