/**
 * Entry of the worker thread that runs SQLite statements, so that a slow
 * query blocks this thread and not the agent host. The host ends the thread
 * at the time limit; SQLite itself has no way to be interrupted from
 * outside a synchronous call.
 *
 * This file imports nothing but types from the rest of the app: it is a
 * build entry of its own, and when the app is run from source it is started
 * directly by Node.
 */
import { parentPort, workerData } from 'node:worker_threads';

interface StatementLike {
  iterate(): Iterable<unknown>;
  all(): unknown[];
  get(): unknown;
  columns?(): { name: string }[];
  setReadBigInts?(on: boolean): void;
  setReturnArrays?(on: boolean): void;
}
interface DatabaseLike {
  exec(sql: string): void;
  prepare(sql: string): StatementLike;
  close(): void;
}
type DatabaseCtor = new (file: string, options?: { readOnly?: boolean; allowExtension?: boolean }) => DatabaseLike;

export interface SqliteWorkerData {
  file: string;
  readOnly: boolean;
}
export type SqliteWorkerRequest =
  | { id: number; op: 'query'; sql: string; maxRows: number }
  | { id: number; op: 'schema'; maxTables: number; maxColumns: number };
export interface SqliteSchemaTable {
  name: string;
  columns: { name: string; type: string; nullable: boolean; primaryKey: boolean; references?: string }[];
}
export type SqliteWorkerReply =
  | { type: 'ready' }
  | { type: 'fatal'; message: string }
  | { type: 'result'; id: number; ok: true; columns: string[]; rows: unknown[][]; truncated: boolean; rowsAffected?: number }
  | { type: 'schema'; id: number; ok: true; tables: SqliteSchemaTable[]; truncated: boolean }
  | { type: 'result'; id: number; ok: false; message: string };

const MAX_CELL_CHARS = 2000;

function plain(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === 'bigint') return value >= BigInt(Number.MIN_SAFE_INTEGER) && value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : value.toString();
  if (typeof value === 'string') return value.length > MAX_CELL_CHARS ? `${value.slice(0, MAX_CELL_CHARS)}… [${value.length - MAX_CELL_CHARS} more characters]` : value;
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (value instanceof Uint8Array) return `[binary data, ${value.byteLength} bytes]`;
  return String(value);
}

const quoteName = (name: string): string => `"${name.replace(/"/g, '""')}"`;

function rowValues(row: unknown, columns: string[]): unknown[] {
  if (Array.isArray(row)) return row.map(plain);
  const record = (row ?? {}) as Record<string, unknown>;
  return columns.map((column) => plain(record[column]));
}

function runQuery(db: DatabaseLike, readOnly: boolean, sql: string, maxRows: number): SqliteWorkerReply & { type: 'result'; ok: true } {
  const statement = db.prepare(sql);
  statement.setReadBigInts?.(true);
  // Rows as arrays keep two columns of the same name apart.
  statement.setReturnArrays?.(true);
  let columns = statement.columns?.().map((column) => column.name) ?? [];
  const rows: unknown[][] = [];
  let truncated = false;
  // The loop stops one row past the limit, so the rest of a huge table is never read.
  for (const row of statement.iterate()) {
    if (rows.length >= maxRows) {
      truncated = true;
      break;
    }
    if (columns.length === 0 && !Array.isArray(row) && row !== null && typeof row === 'object') columns = Object.keys(row);
    rows.push(rowValues(row, columns));
  }
  if (readOnly) return { type: 'result', id: 0, ok: true, columns, rows, truncated };
  const changes = db.prepare('SELECT changes() AS c').get() as { c?: unknown } | unknown[] | undefined;
  const count = Array.isArray(changes) ? changes[0] : changes?.c;
  return { type: 'result', id: 0, ok: true, columns, rows, truncated, ...(columns.length === 0 && typeof count === 'number' ? { rowsAffected: count } : {}) };
}

function readSchema(db: DatabaseLike, maxTables: number, maxColumns: number): { tables: SqliteSchemaTable[]; truncated: boolean } {
  const list = db.prepare(`SELECT name FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%' ORDER BY name LIMIT ${maxTables + 1}`).all() as { name: string }[];
  let truncated = list.length > maxTables;
  const tables: SqliteSchemaTable[] = [];
  for (const { name } of list.slice(0, maxTables)) {
    const info = db.prepare(`PRAGMA table_info(${quoteName(name)})`).all() as { name: string; type: string; notnull: number | bigint; pk: number | bigint }[];
    const keys = db.prepare(`PRAGMA foreign_key_list(${quoteName(name)})`).all() as { table: string; from: string; to: string | null }[];
    const references = new Map<string, string>();
    for (const key of keys) references.set(key.from, key.to === null ? key.table : `${key.table}.${key.to}`);
    if (info.length > maxColumns) truncated = true;
    tables.push({
      name,
      columns: info.slice(0, maxColumns).map((column) => {
        const target = references.get(column.name);
        return {
          name: column.name,
          type: column.type === '' ? 'any' : column.type,
          nullable: Number(column.notnull) === 0 && Number(column.pk) === 0,
          primaryKey: Number(column.pk) > 0,
          ...(target !== undefined ? { references: target } : {}),
        };
      }),
    });
  }
  return { tables, truncated };
}

function main(): void {
  const port = parentPort;
  if (port === null) return;
  const send = (reply: SqliteWorkerReply): void => port.postMessage(reply);
  const data = workerData as SqliteWorkerData;
  let db: DatabaseLike;
  try {
    const loaded = (process as { getBuiltinModule?: (id: string) => unknown }).getBuiltinModule?.('node:sqlite') as { DatabaseSync?: DatabaseCtor } | undefined;
    if (loaded?.DatabaseSync === undefined) throw new Error('SQLite is not part of this build.');
    db = new loaded.DatabaseSync(data.file, { readOnly: data.readOnly, allowExtension: false });
    // Belt and braces: even a statement that slipped past everything else cannot write through this connection.
    if (data.readOnly) db.exec('PRAGMA query_only = ON');
    db.exec('PRAGMA trusted_schema = OFF');
  } catch (err) {
    send({ type: 'fatal', message: err instanceof Error ? err.message : 'The file could not be opened.' });
    return;
  }
  send({ type: 'ready' });
  port.on('message', (request: SqliteWorkerRequest) => {
    try {
      if (request.op === 'query') send({ ...runQuery(db, data.readOnly, request.sql, request.maxRows), id: request.id });
      else send({ type: 'schema', id: request.id, ok: true, ...readSchema(db, request.maxTables, request.maxColumns) });
    } catch (err) {
      send({ type: 'result', id: request.id, ok: false, message: err instanceof Error ? err.message : 'The statement failed.' });
    }
  });
}

main();
