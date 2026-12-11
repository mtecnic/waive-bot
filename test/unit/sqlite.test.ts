import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { OutboxSchemaError, OUTBOX_SCHEMA_VERSION, openOutboxStore } from '../../src/agent-host/mail/outbox';
import { MAIL_SCHEMA_VERSION, MailSchemaError, openMailStore } from '../../src/agent-host/mail/store';
import { openSchedulerStore, SCHEDULER_SCHEMA_VERSION, SchedulerSchemaError } from '../../src/agent-host/scheduler/store';
import { closeIfRefused, hasFts5, openSqlite, setSqliteDisabled, SqliteUnavailableError } from '../../src/agent-host/storage/sqlite';
import type { SqliteDb } from '../../src/agent-host/storage/sqlite';
import { removeTempDirAsync } from '../fixtures/platform';

describe('openSqlite', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'waivebot-sqlite-'));
  });
  afterEach(async () => {
    setSqliteDisabled(false);
    await removeTempDirAsync(dir);
  });

  it('opens a database with the Node that runs the tests, creating its folder owner-only', async () => {
    const file = join(dir, 'nested', 'store.sqlite');
    const db = openSqlite(file);
    db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT NOT NULL)');
    expect(db.prepare('INSERT INTO t (name) VALUES (?)').run('one').changes).toBe(1);
    expect(db.prepare('SELECT name FROM t WHERE id = ?').get(1)).toEqual({ name: 'one' });
    expect(db.prepare('SELECT count(*) AS n FROM t').all()).toEqual([{ n: 1 }]);
    db.close();
    if (process.platform !== 'win32') {
      expect((await stat(file)).mode & 0o777).toBe(0o600);
      expect((await stat(join(dir, 'nested'))).mode & 0o777).toBe(0o700);
    }
  });

  it('keeps data across a close and reopen', () => {
    const file = join(dir, 'store.sqlite');
    const first = openSqlite(file);
    first.exec("CREATE TABLE t (v TEXT); INSERT INTO t VALUES ('kept')");
    first.close();
    const second = openSqlite(file);
    expect(second.prepare('SELECT v FROM t').get()).toEqual({ v: 'kept' });
    second.close();
  });

  it('has full-text search, which the memory index relies on', () => {
    const db = openSqlite(':memory:');
    expect(hasFts5(db)).toBe(true);
    db.exec('CREATE VIRTUAL TABLE notes USING fts5(body)');
    db.prepare('INSERT INTO notes (body) VALUES (?)').run('the invoice for March is overdue');
    db.prepare('INSERT INTO notes (body) VALUES (?)').run('lunch on Friday');
    expect(db.prepare('SELECT body FROM notes WHERE notes MATCH ?').all('invoice')).toEqual([
      { body: 'the invoice for March is overdue' },
    ]);
    db.close();
  });

  it('commits a transaction as a whole and rolls it back as a whole', () => {
    const db = openSqlite(':memory:');
    db.exec('CREATE TABLE t (v INTEGER)');
    const insert = db.prepare('INSERT INTO t VALUES (?)');
    db.transaction(() => {
      insert.run(1);
      // A nested call joins the one already open.
      db.transaction(() => insert.run(2));
    });
    expect(() =>
      db.transaction(() => {
        insert.run(3);
        throw new Error('stop');
      }),
    ).toThrow('stop');
    expect(db.prepare('SELECT v FROM t ORDER BY v').all()).toEqual([{ v: 1 }, { v: 2 }]);
    db.close();
  });

  it('reports itself unavailable when switched off for a test, and when the file cannot be opened', () => {
    setSqliteDisabled(true);
    expect(() => openSqlite(join(dir, 'x.sqlite'))).toThrow(SqliteUnavailableError);
    setSqliteDisabled(false);
    // A folder where the database file should be.
    expect(() => openSqlite(dir)).toThrow(SqliteUnavailableError);
  });

  // An open database keeps its file from being deleted or replaced on Windows, so every way of ending up
  // without a store has to let go of the file. These count the closes, which holds on every system.
  const counting = (file: string): { db: SqliteDb; closes: () => number } => {
    const real = openSqlite(file);
    let closes = 0;
    return {
      db: {
        exec: (sql) => real.exec(sql),
        prepare: (sql) => real.prepare(sql),
        transaction: (fn) => real.transaction(fn),
        close: () => {
          closes += 1;
          real.close();
        },
      },
      closes: () => closes,
    };
  };

  it('closing twice is harmless, and a closed database refuses work', () => {
    const db = openSqlite(join(dir, 'twice.sqlite'));
    db.close();
    expect(() => db.close()).not.toThrow();
    expect(() => db.exec('SELECT 1')).toThrow();
  });

  it('a store that refuses a file from a newer build closes it before saying so: schedule, mail cache and drafts', async () => {
    const newer = (name: string, version: number): string => {
      const file = join(dir, name);
      const db = openSqlite(file);
      db.exec('CREATE TABLE schema_version (version INTEGER NOT NULL)');
      db.exec(`INSERT INTO schema_version (version) VALUES (${String(version)})`);
      db.close();
      return file;
    };
    const cases: [string, number, (db: SqliteDb) => unknown, new (...args: never[]) => Error][] = [
      ['scheduler.sqlite', SCHEDULER_SCHEMA_VERSION + 1, openSchedulerStore, SchedulerSchemaError],
      ['cache.sqlite', MAIL_SCHEMA_VERSION + 1, (db) => openMailStore(db), MailSchemaError],
      ['outbox.sqlite', OUTBOX_SCHEMA_VERSION + 1, openOutboxStore, OutboxSchemaError],
    ];
    for (const [name, version, open, refusal] of cases) {
      const file = newer(name, version);
      const handle = counting(file);
      expect(() => open(handle.db), name).toThrow(refusal);
      expect(handle.closes(), name).toBe(1);
      // Let go of: the file can be removed at once, with no handle of this test's left on it.
      await rm(file);
    }
  });

  it('a store that opens keeps the database until it is closed, and closing the schedule twice is harmless', () => {
    const handle = counting(join(dir, 'scheduler.sqlite'));
    const store = openSchedulerStore(handle.db);
    expect(handle.closes()).toBe(0);
    expect(store.schemaVersion()).toBe(SCHEDULER_SCHEMA_VERSION);
    store.close();
    store.close();
    expect(handle.closes()).toBe(2);
  });

  it('closeIfRefused hands on the result, or closes and hands on the error', () => {
    const fine = counting(':memory:');
    expect(closeIfRefused(fine.db, () => 7)).toBe(7);
    expect(fine.closes()).toBe(0);
    fine.db.close();
    const bad = counting(':memory:');
    expect(() => closeIfRefused(bad.db, () => { throw new Error('newer'); })).toThrow('newer');
    expect(bad.closes()).toBe(1);
  });
});
