import { closeSync, constants, copyFileSync, openSync, readSync, rmSync, statSync } from 'node:fs';
import { openSqlite } from '../../agent-host/storage/sqlite';
import type { SqliteDb } from '../../agent-host/storage/sqlite';
import { BackupError } from './format';

/**
 * A database out of a backup is never used. Whoever knows the password can
 * make one by hand, and a table can have rules of its own that no look at its
 * rows shows: one that makes every later write do nothing, without an error,
 * is enough. So the file is opened for reading only, its rows are read one by
 * one, and those that are what the app writes are put into a new database
 * whose tables the app's own store makes. The old file is deleted.
 *
 * While it is read, nothing in the file is run: it may hold ordinary tables
 * and nothing else, no index of it is used, and a cell is looked at only when
 * it is of the right kind and not too long. How large the file is, how many
 * rows are read, how many tables it names and how much text comes out of it is limited, so that a
 * file made by hand can neither hold up nor fill the main process.
 */

/** What one of these files may be at most. The app's own stay far below. */
export const MAX_DATABASE_BYTES = 1024 ** 3;
/** Rows read from one file, of all its tables together, and characters in one cell. */
export const MAX_ROWS = 500_000;
export const MAX_CELL = 2 * 1024 * 1024;
/** Tables and indexes one file may name, and the characters that say what they are. The app's own have about twenty. */
export const MAX_NAMED = 500;
const MAX_NAMED_BYTES = 1024 * 1024;

export type Cell = string | number | null;
export type Row = Readonly<Record<string, Cell>>;

export interface Layout {
  /** The store's own steps from each layout to the next. Entry n takes a file from layout n to n + 1. */
  steps: readonly string[];
  /** Every table of the newest layout, and what becomes of a row of it. A table that is not in here is not read. */
  tables: Readonly<Record<string, TableRule>>;
}

/**
 * 'left out': the rows stay behind and are counted. Otherwise `take` makes the row that is written from the one
 * that was read, which has a cell of the right kind in every column. Null: it is not one the app writes.
 */
export type TableRule = 'left out' | { take(row: Row): Row | null; max?: number };

export interface Taken {
  /** How many rows are not in the new database because they could not be read. */
  lost: number;
  /** How many rows each table that is left out had. */
  leftOut: Readonly<Record<string, number>>;
}

interface Reader {
  exec(sql: string): void;
  prepare(sql: string): { get(): Record<string, unknown> | undefined; all(): Record<string, unknown>[]; iterate(): Iterable<Record<string, unknown>> };
  close(): void;
}

function openForReading(file: string): Reader {
  const { DatabaseSync } = (process as unknown as { getBuiltinModule(id: string): { DatabaseSync: new (file: string, options: { readOnly: true; allowExtension: false }) => Reader } }).getBuiltinModule('node:sqlite');
  return new DatabaseSync(file, { readOnly: true, allowExtension: false });
}

const quoted = (name: string): string => `"${name.replaceAll('"', '""')}"`;
const refuse = (): never => {
  throw new BackupError('contents');
};

/**
 * SQLite reads the whole list of tables before it answers the first question, and with a million of them that takes
 * many minutes in which the app stands still. So the length of that list is looked up in the file itself first
 * (https://www.sqlite.org/fileformat2.html): it is the tree that begins on the first page. An index page (5) names
 * other pages, a leaf (13) has the entries, each with its size in front.
 */
function namesFew(file: string, size: number): void {
  if (size === 0) return;
  const fd = openSync(file, 'r');
  try {
    const head = Buffer.alloc(100);
    if (readSync(fd, head, 0, 100, 0) !== 100 || head.toString('latin1', 0, 16) !== 'SQLite format 3\0') refuse();
    const pageSize = head.readUInt16BE(16) === 1 ? 65_536 : head.readUInt16BE(16);
    if (pageSize < 512 || (pageSize & (pageSize - 1)) !== 0) refuse();
    const page = Buffer.alloc(pageSize);
    const open = [1];
    let [pages, names, bytes] = [0, 0, 0];
    for (let number = open.pop(); number !== undefined; number = open.pop()) {
      pages += 1;
      if (pages > MAX_NAMED || number === 0 || readSync(fd, page, 0, pageSize, (number - 1) * pageSize) !== pageSize) refuse();
      const at = number === 1 ? 100 : 0;
      const [kind, cells] = [page[at], page.readUInt16BE(at + 3)];
      if (kind !== 5 && kind !== 13) refuse();
      const list = at + (kind === 5 ? 12 : 8);
      if (list + cells * 2 > pageSize) refuse();
      if (kind === 5) open.push(page.readUInt32BE(at + 8));
      else names += cells;
      if (names > MAX_NAMED || cells > MAX_NAMED) refuse();
      for (let n = 0; n < cells; n += 1) {
        const cell = page.readUInt16BE(list + n * 2);
        if (cell + 4 > pageSize) refuse();
        if (kind === 5) open.push(page.readUInt32BE(cell));
        else {
          // Seven bits of the size in each byte, the highest first. The eighth says that there is one more.
          let length = 0;
          for (let i = cell; i < cell + 8; i += 1) {
            length = length * 128 + ((page[i] ?? 0) & 127);
            if ((page[i] ?? 0) < 128) break;
          }
          bytes += length;
        }
      }
      if (bytes > MAX_NAMED_BYTES) refuse();
    }
  } finally {
    closeSync(fd);
  }
}

interface Column {
  name: string;
  kind: 'text' | 'integer';
  required: boolean;
}

/** The columns of a table as the app itself has just made it. */
function columnsOf(own: SqliteDb, table: string): Column[] {
  return own.prepare(`PRAGMA table_xinfo(${quoted(table)})`).all().map((column) => ({
    name: String(column['name']),
    kind: String(column['type']).toUpperCase() === 'INTEGER' ? 'integer' : 'text',
    required: Number(column['notnull']) !== 0,
  }));
}

/** The tables of the file, each with its columns. Refuses a file that has anything but ordinary tables in it, and what finds rows in them faster. */
function tablesIn(old: Reader): Map<string, Set<string>> {
  for (const { type, sql } of old.prepare('SELECT type, substr(sql, 1, 40) AS sql FROM sqlite_schema').iterate()) {
    // What the row says it is, and what it makes, are two things.
    const made = sql === null ? 'index' : /^CREATE (TABLE|(?:UNIQUE )?INDEX) /.exec(String(sql))?.[1]?.replace('UNIQUE ', '').toLowerCase();
    if ((type !== 'table' && type !== 'index') || made !== type) refuse();
  }
  const tables = new Map<string, Set<string>>();
  for (const { schema, name, type } of old.prepare('PRAGMA table_list').all()) {
    if (schema !== 'main') continue;
    if (type !== 'table') refuse();
    const columns = old.prepare(`PRAGMA table_xinfo(${quoted(String(name))})`).all();
    // Worked out by a rule in the file, or not shown at all.
    if (columns.some((column) => Number(column['hidden']) !== 0)) refuse();
    tables.set(String(name), new Set(columns.map((column) => String(column['name']))));
  }
  return tables;
}

/** Which layout the file has. 0 for one no store has written to yet. */
function layoutOf(old: Reader, tables: ReadonlyMap<string, unknown>, newest: number): number {
  const row = tables.has('schema_version') ? old.prepare("SELECT CASE WHEN typeof(version) = 'integer' AND version BETWEEN 0 AND 1000000 THEN version END AS version FROM schema_version NOT INDEXED LIMIT 1").get() : { version: 0 };
  const version = row === undefined ? 0 : row['version'];
  if (typeof version !== 'number') return refuse();
  if (version > newest) throw new BackupError('newer-app');
  return version;
}

/** A cell as it is, or a few bytes in its place where it is not of the kind or the length it may have. How long it is, is known without reading it. */
const wanted = ({ name, kind }: Column): string => {
  const cell = quoted(name);
  const right = kind === 'integer' ? `typeof(${cell}) = 'integer' AND ${cell} BETWEEN ${-Number.MAX_SAFE_INTEGER} AND ${Number.MAX_SAFE_INTEGER}` : `typeof(${cell}) = 'text' AND octet_length(${cell}) <= ${MAX_CELL}`;
  return `CASE WHEN ${right} THEN ${cell} WHEN ${cell} IS NOT NULL THEN x'00' END AS ${cell}`;
};

/**
 * Puts a new database in the place of `file`: laid out by the steps of the app's own store up to the layout the old
 * one had, so that a file from an older version is brought up to date by the store as always, with the rows `layout`
 * takes. Throws a BackupError when the file is not one the app makes, or a newer one.
 */
export function madeAnew(file: string, layout: Layout): Taken {
  const size = statSync(file).size;
  if (size > MAX_DATABASE_BYTES) throw new BackupError('too-large');
  namesFew(file, size);
  const fresh = `${file}.made`;
  let old: Reader | null = null;
  let own: SqliteDb | null = null;
  let taken: Taken;
  try {
    old = openForReading(file);
    old.exec('PRAGMA trusted_schema = OFF');
    own = openSqlite(fresh);
    taken = own.transaction(() => fill(old as Reader, own as SqliteDb, layout, size));
    own.exec('PRAGMA journal_mode = DELETE');
  } catch (err) {
    if (err instanceof BackupError) throw err;
    throw new BackupError(isFull(err) ? 'no-space' : 'contents');
  } finally {
    old?.close();
    own?.close();
  }
  const beside = (path: string): string[] => [`${path}-wal`, `${path}-shm`, `${path}-journal`];
  for (const gone of [file, ...beside(file), ...beside(fresh)]) rmSync(gone, { force: true });
  try {
    copyFileSync(fresh, file, constants.COPYFILE_EXCL);
  } catch (err) {
    throw (err as NodeJS.ErrnoException).code === 'ENOSPC' ? new BackupError('no-space') : err;
  }
  rmSync(fresh, { force: true });
  return taken;
}

/** The number SQLite gives an error, without what it says more exactly. */
const sqliteCode = (err: unknown): number => Number((err as { errcode?: unknown } | null)?.errcode ?? 0) & 0xff;
export const isFull = (err: unknown): boolean => sqliteCode(err) === 13;
const breaksRule = (err: unknown): boolean => sqliteCode(err) === 19;

function fill(old: Reader, own: SqliteDb, layout: Layout, size: number): Taken {
  const tables = tablesIn(old);
  const version = layoutOf(old, tables, layout.steps.length);
  own.exec('CREATE TABLE schema_version (version INTEGER NOT NULL)');
  for (const step of layout.steps.slice(0, version)) own.exec(step);
  own.prepare('INSERT INTO schema_version (version) VALUES (?)').run(version);

  let lost = 0;
  const leftOut: Record<string, number> = {};
  let rows = 0;
  let text = 0;
  const known = new Set(own.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all().map((row) => String(row['name'])));
  for (const [table, rule] of Object.entries(layout.tables)) {
    // A table of a later layout than the file says it has, or one of its own layout that is not there.
    if (known.has(table) !== tables.has(table)) refuse();
    if (!known.has(table)) continue;
    const from = `${quoted(table)} NOT INDEXED`;
    if (rule === 'left out') {
      leftOut[table] = Number(old.prepare(`SELECT count(*) AS n FROM (SELECT 1 FROM ${from} LIMIT ${MAX_ROWS})`).get()?.['n']);
      continue;
    }
    const columns = columnsOf(own, table);
    // By name: one the app does not know is not looked at.
    if (columns.some(({ name }) => tables.get(table)?.has(name) !== true)) refuse();
    const put = own.prepare(`INSERT INTO ${quoted(table)} (${columns.map(({ name }) => quoted(name)).join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`);
    const max = rule.max ?? MAX_ROWS;
    let here = 0;
    for (const read of old.prepare(`SELECT ${columns.map(wanted).join(', ')} FROM ${from}`).iterate()) {
      here += 1;
      rows += 1;
      if (here > max || rows > MAX_ROWS) throw new BackupError('too-large');
      let whole = true;
      for (const { name, required } of columns) {
        const cell = read[name];
        if (typeof cell === 'string') text += cell.length;
        else if (typeof cell !== 'number' && (cell !== null || required)) whole = false;
      }
      // All the text of a file the app wrote is in the file once. More comes out only where parts of it are read again and again.
      if (text > size) refuse();
      const kept = whole ? rule.take(read as Row) : null;
      if (kept === null) {
        lost += 1;
        continue;
      }
      try {
        put.run(...columns.map(({ name }) => kept[name] ?? null));
      } catch (err) {
        // A second row where the app's own table allows one.
        if (!breaksRule(err)) throw err;
        lost += 1;
      }
    }
  }
  return { lost, leftOut };
}
