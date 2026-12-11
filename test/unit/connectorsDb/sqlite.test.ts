import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DbError } from '../../../src/agent-host/connectors/db/driver';
import type { DbSession } from '../../../src/agent-host/connectors/db/driver';
import { createSqliteDriver, sqliteWorkerFile } from '../../../src/agent-host/connectors/db/sqlite';
import { buildShopDatabase } from '../../fixtures/db/buildShop';
import { INJECTION_NOTE } from '../../fixtures/db/shopSql';
import { connectorOf } from './rig';

let dir: string;
let file: string;
const driver = createSqliteDriver();
const LIMITS = { maxRows: 200, timeoutMs: 10_000 };
const never = new AbortController().signal;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'wb-sqlite-'));
  file = join(dir, 'shop.sqlite');
  buildShopDatabase(file, { bigTable: 1000 });
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

async function withSession<T>(readOnly: boolean, work: (session: DbSession) => Promise<T>, path = file): Promise<T> {
  const session = await driver.connect(connectorOf({ engine: 'sqlite', file: path }), {}, { readOnly, signal: never });
  try {
    return await work(session);
  } finally {
    await session.close();
  }
}

describe('C3 SQLite driver (runs in a worker thread)', () => {
  it('C3 reads rows with their column names and plain values', async () => {
    const result = await withSession(true, (s) => s.query('SELECT id, name, email FROM customers ORDER BY id', LIMITS));
    expect(result.columns).toEqual(['id', 'name', 'email']);
    expect(result.rows).toEqual([
      [1, 'Ada Example', 'ada@example.test'],
      [2, 'Ben Sample', 'ben@example.test'],
      [3, "Cy O'Placeholder", null],
    ]);
    expect(result.truncated).toBe(false);
  });

  it('C3 keeps two columns of the same name apart, and names the columns of an empty result', async () => {
    const twice = await withSession(true, (s) => s.query('SELECT c.id, o.id FROM customers c JOIN orders o ON o.customer_id = c.id WHERE o.id = 3', LIMITS));
    expect(twice.columns).toEqual(['id', 'id']);
    expect(twice.rows).toEqual([[2, 3]]);
    const empty = await withSession(true, (s) => s.query("SELECT id, name FROM customers WHERE city = 'Nowhere'", LIMITS));
    expect(empty).toEqual({ columns: ['id', 'name'], rows: [], truncated: false });
  });

  it('C3 a query over the row limit is cut at the limit and says so; the SQL is not rewritten', async () => {
    const cut = await withSession(true, (s) => s.query('SELECT n FROM numbers ORDER BY n', { maxRows: 25, timeoutMs: 10_000 }));
    expect(cut.rows).toHaveLength(25);
    expect(cut.rows[24]).toEqual([25]);
    expect(cut.truncated).toBe(true);
    const exact = await withSession(true, (s) => s.query('SELECT n FROM numbers WHERE n <= 25', { maxRows: 25, timeoutMs: 10_000 }));
    expect(exact.rows).toHaveLength(25);
    expect(exact.truncated).toBe(false);
  });

  it('C3 a query over the time limit is stopped and reported, and the host stays responsive meanwhile', async () => {
    // Rows without end: SQLite hands control back at every row, so ending the thread really ends the query.
    const endless = 'WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM c) SELECT n FROM c';
    let ticks = 0;
    const ticker = setInterval(() => {
      ticks += 1;
    }, 10);
    const started = Date.now();
    const outcome = await withSession(true, (s) => s.query(endless, { maxRows: Number.MAX_SAFE_INTEGER, timeoutMs: 400 })).then(
      () => null,
      (err: unknown) => err,
    );
    clearInterval(ticker);
    const took = Date.now() - started;
    expect(outcome).toBeInstanceOf(DbError);
    expect((outcome as DbError).kind).toBe('timeout');
    expect((outcome as DbError).outage).toBe(true);
    expect((outcome as DbError).message).toMatch(/^The statement was stopped: it ran longer than the limit/);
    expect(took).toBeGreaterThanOrEqual(380);
    expect(took).toBeLessThan(3000);
    // This thread kept running its own timers while SQLite was busy: the query was somewhere else.
    expect(ticks).toBeGreaterThan(10);
    // The thread is gone, and the next call works: nothing was left jammed.
    expect(driver.windingDown()).toBe(0);
    expect((await withSession(true, (s) => s.query('SELECT 1 AS one', LIMITS))).rows).toEqual([[1]]);
  }, 15_000);

  it('C3 a statement stuck inside one SQLite step is still answered at the limit; nothing new starts on that file until it has wound down', async () => {
    // One step that takes a few seconds and returns a single row: SQLite cannot be interrupted inside it.
    const slow = 'WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM c WHERE n < 15000000) SELECT count(*) FROM c';
    let ticks = 0;
    const ticker = setInterval(() => {
      ticks += 1;
    }, 10);
    const started = Date.now();
    const outcome = await withSession(true, (s) => s.query(slow, { maxRows: 10, timeoutMs: 300 })).then(
      () => null,
      (err: unknown) => err,
    );
    const took = Date.now() - started;
    clearInterval(ticker);
    expect((outcome as DbError).kind).toBe('timeout');
    expect(took).toBeLessThan(1500);
    expect(ticks).toBeGreaterThan(10);
    if (driver.windingDown() === 1) {
      // Still running: the same file takes no new statement, and says why in plain words.
      await expect(withSession(true, (s) => s.query('SELECT 1', LIMITS))).rejects.toMatchObject({ kind: 'unavailable', message: expect.stringContaining('still being stopped') });
    }
    // It ends by itself when SQLite finishes, and the file is usable again.
    const until = Date.now() + 30_000;
    while (driver.windingDown() > 0 && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 50));
    expect(driver.windingDown()).toBe(0);
    expect((await withSession(true, (s) => s.query('SELECT 1 AS one', LIMITS))).rows).toEqual([[1]]);
  }, 45_000);

  it('C3 read mode opens the file read-only: a write that got this far is refused by SQLite itself', async () => {
    const before = statSync(file).mtimeMs;
    for (const sql of ["INSERT INTO customers (name) VALUES ('x')", "UPDATE customers SET name = 'x'", 'DELETE FROM orders', 'CREATE TABLE t (a)', 'DROP TABLE orders']) {
      const err = await withSession(true, (s) => s.query(sql, LIMITS)).then(
        () => null,
        (e: unknown) => e,
      );
      expect(err, sql).toBeInstanceOf(DbError);
      expect((err as DbError).kind, sql).toBe('read-only');
      expect((err as DbError).outage, sql).toBe(false);
    }
    expect((await withSession(true, (s) => s.query('SELECT count(*) FROM customers', LIMITS))).rows).toEqual([[3]]);
    expect(statSync(file).mtimeMs).toBe(before);
  });

  it('C3 only the first statement of a text ever runs, whatever follows it', async () => {
    await withSession(true, (s) => s.query('SELECT 1; DELETE FROM orders', LIMITS));
    expect((await withSession(true, (s) => s.query('SELECT count(*) FROM orders', LIMITS))).rows).toEqual([[4]]);
  });

  it('C3 with changes allowed, a write runs and reports how many rows it touched', async () => {
    const copy = join(dir, 'writable.sqlite');
    buildShopDatabase(copy);
    const changed = await withSession(false, (s) => s.query("UPDATE customers SET city = 'Hull' WHERE id IN (1, 2)", LIMITS), copy);
    expect(changed).toMatchObject({ rowsAffected: 2, rows: [] });
    expect((await withSession(true, (s) => s.query("SELECT count(*) FROM customers WHERE city = 'Hull'", LIMITS), copy)).rows).toEqual([[3]]);
  });

  it('C3 schema browsing: tables, columns, types and keys', async () => {
    const schema = await withSession(true, (s) => s.schema());
    expect(schema.truncated).toBe(false);
    expect(schema.tables.map((t) => t.name)).toEqual(['customers', 'numbers', 'orders', 'products']);
    const orders = schema.tables.find((t) => t.name === 'orders');
    expect(orders?.columns).toEqual([
      { name: 'id', type: 'INTEGER', nullable: false, primaryKey: true },
      { name: 'customer_id', type: 'INTEGER', nullable: false, primaryKey: false, references: 'customers.id' },
      { name: 'product_id', type: 'INTEGER', nullable: false, primaryKey: false, references: 'products.id' },
      { name: 'quantity', type: 'INTEGER', nullable: false, primaryKey: false },
      { name: 'placed_on', type: 'TEXT', nullable: false, primaryKey: false },
      { name: 'note', type: 'TEXT', nullable: true, primaryKey: false },
    ]);
  });

  it('C3 lists at most 200 tables and says the list was cut', async () => {
    const many = join(dir, 'many.sqlite');
    const sqlite = (process as unknown as { getBuiltinModule(id: string): { DatabaseSync: new (f: string) => { exec(sql: string): void; close(): void } } }).getBuiltinModule('node:sqlite');
    const db = new sqlite.DatabaseSync(many);
    // One transaction: 205 separate commits each wait for the disk, which took 27 seconds on a Windows runner.
    db.exec('BEGIN');
    for (let i = 0; i < 205; i += 1) db.exec(`CREATE TABLE "t${String(i).padStart(3, '0')}" (id INTEGER PRIMARY KEY, "odd ""name" TEXT)`);
    db.exec('COMMIT');
    db.close();
    const schema = await withSession(true, (s) => s.schema(), many);
    expect(schema.tables).toHaveLength(200);
    expect(schema.truncated).toBe(true);
    expect(schema.tables[0]?.columns[1]?.name).toBe('odd "name');
  });

  it('P-321 a missing file, a folder and a file that is not a database are plain errors, and no file is created', async () => {
    const missing = join(dir, 'gone.sqlite');
    for (const readOnly of [true, false]) {
      const err = await withSession(readOnly, (s) => s.query('SELECT 1', LIMITS), missing).then(
        () => null,
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(DbError);
      expect((err as DbError).kind).toBe('missing-file');
      expect((err as DbError).outage).toBe(true);
      expect((err as DbError).message).toBe('The database file was not found. It may have been moved, renamed or deleted.');
    }
    expect(() => statSync(missing)).toThrow();
    await expect(withSession(true, (s) => s.query('SELECT 1', LIMITS), dir)).rejects.toMatchObject({ kind: 'missing-file', message: 'The chosen path is a folder, not a database file.' });
    const text = join(dir, 'notes.txt');
    writeFileSync(text, 'this is not a database, just a long enough text file to be read as one '.repeat(4));
    await expect(withSession(true, (s) => s.query('SELECT 1', LIMITS), text)).rejects.toMatchObject({ kind: 'missing-file' });
    await expect(driver.connect(connectorOf({ engine: 'sqlite' }), {}, { readOnly: true, signal: never })).rejects.toMatchObject({ kind: 'config' });
  });

  it('C3 stopping the call ends the query', async () => {
    const abort = new AbortController();
    const session = await driver.connect(connectorOf({ engine: 'sqlite', file }), {}, { readOnly: true, signal: abort.signal });
    const running = session.query('WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM c) SELECT n FROM c', { maxRows: Number.MAX_SAFE_INTEGER, timeoutMs: 60_000 });
    setTimeout(() => abort.abort(), 100);
    await expect(running).rejects.toMatchObject({ kind: 'cancelled' });
    await session.close();
  });

  it('C9 returns what the rows hold, untouched, including text that reads like an instruction', async () => {
    const result = await withSession(true, (s) => s.query('SELECT note FROM orders WHERE id = 3', LIMITS));
    expect(result.rows).toEqual([[INJECTION_NOTE]]);
  });

  it('finds the worker beside the built bundle, one folder up from a shared chunk, or as source', () => {
    // Folders written with this system's own separator, as __dirname is: the thread is started from a real path.
    const main = join(sep, 'app', 'out', 'main');
    const built = join(main, 'sqliteWorker.js');
    expect(sqliteWorkerFile(main, (p) => p === built)).toBe(built);
    expect(sqliteWorkerFile(join(main, 'chunks'), (p) => p === built)).toBe(built);
    const source = join(sep, 'src', 'db', 'sqliteWorker.ts');
    expect(sqliteWorkerFile(join(sep, 'src', 'db'), (p) => p === source)).toBe(source);
    // Nothing found (a build that lost the file): the name beside the bundle, so the error names where it was expected.
    expect(sqliteWorkerFile(main, () => false)).toBe(built);
    // The same inside a packaged app on Windows: a path within app.asar, built with Windows separators.
    if (sep === '\\') {
      const packed = 'C:\\Program Files\\waivebot\\resources\\app.asar\\out\\main';
      expect(sqliteWorkerFile(`${packed}\\chunks`, (p) => p === `${packed}\\sqliteWorker.js`)).toBe(`${packed}\\sqliteWorker.js`);
    }
  });
});
