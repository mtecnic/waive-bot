import { chmodSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export interface SqliteStatement {
  run(...params: SqliteValue[]): { changes: number | bigint; lastInsertRowid: number | bigint };
  get(...params: SqliteValue[]): Record<string, unknown> | undefined;
  all(...params: SqliteValue[]): Record<string, unknown>[];
}

export type SqliteValue = string | number | bigint | null | Uint8Array;

/** The small part of node:sqlite the host uses, so stores can be handed a fake. */
export interface SqliteDb {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
  /** Runs `fn` inside BEGIN IMMEDIATE … COMMIT, rolling back if it throws. */
  transaction<T>(fn: () => T): T;
  close(): void;
}

/** node:sqlite is missing or the database could not be opened. Callers fall back or report themselves unavailable. */
export class SqliteUnavailableError extends Error {
  constructor(reason: string, options?: ErrorOptions) {
    super(reason, options);
    this.name = 'SqliteUnavailableError';
  }
}

/** What an error of a database says about its file: there is no SQLite, the file cannot be used for the moment (another program holds it, the disk is full), it is damaged, or something else (no right, no such place). */
export type SqliteTrouble = 'missing' | 'held' | 'damaged' | 'other';

/** By SQLite's own number for the error (sqlite.org/rescode.html), never by its words. */
export function sqliteTrouble(err: unknown): SqliteTrouble {
  const from = err instanceof SqliteUnavailableError ? err.cause : err;
  if (from === undefined) return 'missing';
  const code = typeof from === 'object' && from !== null ? (from as { errcode?: unknown }).errcode : undefined;
  switch (typeof code === 'number' ? code & 0xff : undefined) {
    case 5: // SQLITE_BUSY
    case 6: // SQLITE_LOCKED
    case 10: // SQLITE_IOERR: with a full disk, what opening a file that is there ends in
    case 13: // SQLITE_FULL
      return 'held';
    case 1: // SQLITE_ERROR: the tables are not those the version of the layout promises
    case 11: // SQLITE_CORRUPT
    case 26: // SQLITE_NOTADB
      return 'damaged';
    default:
      return 'other';
  }
}

let disabled = false;

/** Test builds only: makes SQLite look missing so the fallbacks can be exercised. */
export function setSqliteDisabled(value: boolean): void {
  disabled = value;
}

interface DatabaseSyncLike {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
  close(): void;
}

function loadSqlite(): new (file: string) => DatabaseSyncLike {
  // Not a plain import: the module only exists in recent Node versions, and a
  // static import of it breaks the test runner's module transform outright.
  // Asking at run time lets its absence be an ordinary, handled error.
  const getBuiltin = (process as { getBuiltinModule?: (id: string) => unknown }).getBuiltinModule;
  if (typeof getBuiltin !== 'function') throw new SqliteUnavailableError('This version of Node has no built-in SQLite.');
  let loaded: unknown;
  try {
    loaded = getBuiltin.call(process, 'node:sqlite');
  } catch {
    loaded = undefined;
  }
  const ctor = (loaded as { DatabaseSync?: unknown } | undefined)?.DatabaseSync;
  if (typeof ctor !== 'function') throw new SqliteUnavailableError('This version of Node has no built-in SQLite.');
  return ctor as new (file: string) => DatabaseSyncLike;
}

/**
 * Opens (creating if needed) a database file, owner-only, in WAL mode.
 * `:memory:` is accepted for tests. Throws SqliteUnavailableError when SQLite
 * is missing, switched off for a test, or the file cannot be opened.
 */
export function openSqlite(file: string): SqliteDb {
  if (disabled) throw new SqliteUnavailableError('SQLite is switched off for this test run.');
  const DatabaseSync = loadSqlite();
  const inMemory = file === ':memory:';
  let db: DatabaseSyncLike | undefined;
  try {
    if (!inMemory) mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    db = new DatabaseSync(file);
    if (!inMemory) {
      chmodSync(file, 0o600);
      db.exec('PRAGMA journal_mode = WAL');
    }
    db.exec('PRAGMA foreign_keys = ON');
  } catch (err) {
    // Opened and then found unusable (not a database, no write access): let go of the file before saying so.
    try {
      db?.close();
    } catch {
      // Nothing was open.
    }
    throw new SqliteUnavailableError(err instanceof Error ? err.message : 'The database could not be opened.', { cause: err });
  }
  const opened = db;

  let depth = 0;
  let closed = false;
  return {
    exec: (sql) => opened.exec(sql),
    prepare: (sql) => opened.prepare(sql),
    transaction<T>(fn: () => T): T {
      // A nested call joins the transaction already open.
      if (depth > 0) return fn();
      opened.exec('BEGIN IMMEDIATE');
      depth += 1;
      try {
        const result = fn();
        opened.exec('COMMIT');
        return result;
      } catch (err) {
        try {
          opened.exec('ROLLBACK');
        } catch {
          // SQLite has rolled back by itself, as it does when the disk is full. What counts is why.
        }
        throw err;
      } finally {
        depth -= 1;
      }
    },
    // Closing twice is harmless: a store that refused the file has closed it already.
    close: () => {
      if (closed) return;
      closed = true;
      opened.close();
    },
  };
}

/**
 * Runs the part of opening a store that can refuse the file (a layout from a
 * newer build, a damaged file). When it refuses, the database is closed before
 * the error travels on: nobody else holds the handle, and on Windows an open
 * handle keeps the file from being moved, replaced or deleted.
 */
export function closeIfRefused<T>(db: SqliteDb, prepare: () => T): T {
  try {
    return prepare();
  } catch (err) {
    try {
      db.close();
    } catch {
      // Already closed.
    }
    throw err;
  }
}

/**
 * Empties the write-ahead file, which holds copies of pages as they were. Together with `secure_delete` this is
 * what takes a deleted line out of the files and not only out of the index. Another reader can keep it from
 * happening; the next time makes up for it.
 */
export function emptyWal(db: SqliteDb): void {
  try {
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  } catch {
    // The rows are gone from the index all the same.
  }
}

/** Whether this SQLite was built with FTS5. The memory index uses it when present and falls back otherwise. */
export function hasFts5(db: SqliteDb): boolean {
  try {
    db.exec('CREATE VIRTUAL TABLE temp.waivebot_fts_probe USING fts5(body)');
    db.exec('DROP TABLE temp.waivebot_fts_probe');
    return true;
  } catch {
    return false;
  }
}
