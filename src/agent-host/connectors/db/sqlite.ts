import { existsSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import type { DbSchema } from '../../../shared/connectors';
import { DbError, MAX_SCHEMA_COLUMNS, MAX_SCHEMA_TABLES } from './driver';
import type { DatabaseDriver, DbSession, QueryLimits, QueryResult } from './driver';
import type { SqliteWorkerData, SqliteWorkerReply, SqliteWorkerRequest } from './sqliteWorker';

/**
 * SQLite, the engine this app can verify end to end. Every session is a
 * worker thread of its own: SQLite runs a statement synchronously, so the
 * only way to answer at the time limit, and to keep the agent host
 * answering meanwhile, is to run it elsewhere and end that thread.
 *
 * KNOWN LIMIT. Ending a thread takes effect when SQLite next hands control
 * back, which for a statement that returns rows is at the next row. A
 * statement that spends all its time inside one step (counting a huge join,
 * sorting millions of rows) cannot be interrupted: Node's SQLite has no
 * interrupt call. The caller is still answered at the limit and the host
 * stays responsive, but that thread keeps one processor core busy, and
 * keeps its read lock on the file, until SQLite finishes or waivebot is
 * closed. While one is winding down, no new statement is started on the
 * same file, so they cannot pile up.
 */

/** How long opening the file may take before the attempt is given up. */
const OPEN_TIMEOUT_MS = 10_000;
const SCHEMA_TIMEOUT_MS = 15_000;

/**
 * Where the worker's code is. Built, it sits beside the host's bundle (or one
 * folder up when this code landed in a shared chunk). Run from source, it is
 * the TypeScript file itself, which Node starts directly.
 */
export function sqliteWorkerFile(from: string = __dirname, exists: (path: string) => boolean = existsSync): string {
  const candidates = [join(from, 'sqliteWorker.js'), join(from, '..', 'sqliteWorker.js'), join(from, 'sqliteWorker.ts')];
  return candidates.find((candidate) => exists(candidate)) ?? (candidates[0] as string);
}

export interface SqliteDriverOptions {
  workerFile?: string;
}

export interface SqliteDriver extends DatabaseDriver {
  /** Threads that were told to stop and have not ended yet. */
  windingDown(): number;
}

/** How many stopped-but-still-running threads there may be in all before new SQLite work is refused. */
const MAX_WINDING_DOWN = 2;
/** How long closing waits for the thread to end before leaving it to end by itself. */
const CLOSE_WAIT_MS = 250;

export function createSqliteDriver(options: SqliteDriverOptions = {}): SqliteDriver {
  /** File of each thread that was ended and is still running. */
  const stopping = new Map<Worker, string>();
  const stillBusy = (): DbError => new DbError('unavailable', 'An earlier question to this database ran past its time limit and is still being stopped. Try again in a little while.');

  return {
    windingDown: () => stopping.size,
    async connect(connector, _credential, opts): Promise<DbSession> {
      const file = connector.file;
      if (file === undefined || file === '') throw new DbError('config', 'No database file has been chosen for this connection.');
      // Checked first: opening a missing file for writing would quietly create an empty database.
      const info = await stat(file).catch(() => null);
      if (info === null) throw new DbError('missing-file', 'The database file was not found. It may have been moved, renamed or deleted.');
      if (!info.isFile()) throw new DbError('missing-file', 'The chosen path is a folder, not a database file.');
      if (opts.signal.aborted) throw new DbError('cancelled', 'Stopped before the database was opened.');
      if (stopping.size >= MAX_WINDING_DOWN || [...stopping.values()].includes(file)) throw stillBusy();

      const data: SqliteWorkerData = { file, readOnly: opts.readOnly };
      let worker: Worker;
      try {
        worker = new Worker(options.workerFile ?? sqliteWorkerFile(), { workerData: data, stdout: true, stderr: true });
        // Nothing the thread prints is of use to anyone, and it must not be able to fill the host's log.
        worker.stdout.resume();
        worker.stderr.resume();
      } catch (err) {
        throw new DbError('unavailable', `SQLite could not be started in this build${err instanceof Error ? `: ${err.message}` : '.'}`);
      }

      let ended: DbError | null = null;
      let nextId = 1;
      const waiting = new Map<number, { resolve(reply: SqliteWorkerReply): void; reject(err: Error): void }>();
      const failAll = (err: DbError): void => {
        if (ended === null) ended = err;
        for (const entry of waiting.values()) entry.reject(err);
        waiting.clear();
      };
      let exited = false;
      const end = (): void => {
        if (exited) return;
        stopping.set(worker, file);
        void worker.terminate();
      };
      const kill = (err: DbError): void => {
        failAll(err);
        end();
      };
      const onAbort = (): void => kill(new DbError('cancelled', 'Stopped.'));
      opts.signal.addEventListener('abort', onAbort, { once: true });

      const ready = new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new DbError('timeout', 'Opening the database file took too long.')), OPEN_TIMEOUT_MS);
        worker.on('message', (reply: SqliteWorkerReply) => {
          if (reply.type === 'ready') {
            clearTimeout(timer);
            resolve();
          } else if (reply.type === 'fatal') {
            clearTimeout(timer);
            reject(new DbError('missing-file', 'The file could not be opened as a SQLite database.', reply.message));
          } else {
            const entry = waiting.get(reply.id);
            waiting.delete(reply.id);
            entry?.resolve(reply);
          }
        });
        worker.on('error', (err) => {
          clearTimeout(timer);
          const failure = new DbError('unavailable', 'The part of the app that reads SQLite files stopped unexpectedly.', err.message);
          reject(failure);
          failAll(failure);
        });
        worker.on('exit', () => {
          exited = true;
          stopping.delete(worker);
          clearTimeout(timer);
          const failure = ended ?? new DbError('unavailable', 'The part of the app that reads SQLite files stopped unexpectedly.');
          reject(failure);
          failAll(failure);
        });
      });
      try {
        await ready;
      } catch (err) {
        opts.signal.removeEventListener('abort', onAbort);
        end();
        throw err;
      }

      const ask = (request: SqliteWorkerRequest, timeoutMs: number): Promise<SqliteWorkerReply> =>
        new Promise<SqliteWorkerReply>((resolve, reject) => {
          if (ended !== null) {
            reject(ended);
            return;
          }
          const timer = setTimeout(() => {
            // The thread is in the middle of a synchronous call and cannot be asked to stop: it is ended.
            kill(new DbError('timeout', `The statement was stopped: it ran longer than the limit of ${Math.round(timeoutMs / 1000)} seconds.`));
          }, timeoutMs);
          waiting.set(request.id, {
            resolve: (reply) => {
              clearTimeout(timer);
              resolve(reply);
            },
            reject: (err) => {
              clearTimeout(timer);
              reject(err);
            },
          });
          worker.postMessage(request);
        });

      return {
        async query(sql: string, limits: QueryLimits): Promise<QueryResult> {
          const reply = await ask({ id: nextId++, op: 'query', sql, maxRows: limits.maxRows }, limits.timeoutMs);
          if (reply.type !== 'result') throw new DbError('protocol', 'The database gave an answer the app did not expect.');
          if (!reply.ok) throw sqliteFailure(reply.message);
          return { columns: reply.columns, rows: reply.rows, truncated: reply.truncated, ...(reply.rowsAffected !== undefined ? { rowsAffected: reply.rowsAffected } : {}) };
        },
        async schema(): Promise<DbSchema> {
          const reply = await ask({ id: nextId++, op: 'schema', maxTables: MAX_SCHEMA_TABLES, maxColumns: MAX_SCHEMA_COLUMNS }, SCHEMA_TIMEOUT_MS);
          if (reply.type === 'result' && !reply.ok) throw sqliteFailure(reply.message);
          if (reply.type !== 'schema') throw new DbError('protocol', 'The database gave an answer the app did not expect.');
          return { tables: reply.tables, truncated: reply.truncated };
        },
        async close(): Promise<void> {
          opts.signal.removeEventListener('abort', onAbort);
          failAll(new DbError('cancelled', 'The connection was closed.'));
          if (exited) return;
          // Not awaited without a bound: a thread stuck inside SQLite ends when SQLite lets it, not when asked.
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, CLOSE_WAIT_MS);
            worker.once('exit', () => {
              clearTimeout(timer);
              resolve();
            });
            end();
          });
        },
      };
    },
  };
}

/** SQLite's own words for a failed statement, sorted into what they mean for the caller. */
function sqliteFailure(message: string): DbError {
  if (/readonly database|read-only|query_only/i.test(message)) return new DbError('read-only', 'The database refused the statement: this connection can only read.', message);
  if (/not a database|file is encrypted|malformed/i.test(message)) return new DbError('missing-file', 'The file is not a SQLite database, or it is damaged.', message);
  if (/database is locked|busy/i.test(message)) return new DbError('unavailable', 'The database file is in use by another program right now.', message);
  return new DbError('statement', 'The database could not run the statement.', message);
}
