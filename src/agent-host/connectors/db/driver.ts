import type { Duplex } from 'node:stream';
import type { ConnectorCredential, DatabaseConnector, DbCertificate, DbSchema } from '../../../shared/connectors';

/**
 * The one shape every database engine is used through. A session is opened
 * for one call and closed in `finally` by whoever opened it; nothing is
 * pooled or left open between calls.
 */

export interface QueryLimits {
  maxRows: number;
  timeoutMs: number;
}

export interface QueryResult {
  columns: string[];
  rows: unknown[][];
  /** The database had more rows than the limit; `rows` holds the first `maxRows`. */
  truncated: boolean;
  /** For a statement that changes data, where the engine says how many rows it touched. */
  rowsAffected?: number;
}

export interface DbSession {
  /** Runs `sql` exactly as given. At most `maxRows + 1` rows are ever read. */
  query(sql: string, limits: QueryLimits): Promise<QueryResult>;
  schema(): Promise<DbSchema>;
  close(): Promise<void>;
}

export interface ConnectOptions {
  /** Open the file read-only, or run inside a read-only transaction. */
  readOnly: boolean;
  /** An already-open stream to the server (the far end of a tunnel) to use in place of a new connection. */
  stream?: Duplex;
  signal: AbortSignal;
}

export interface DatabaseDriver {
  connect(connector: DatabaseConnector, credential: ConnectorCredential, opts: ConnectOptions): Promise<DbSession>;
}

/**
 * Why a database call failed. The kinds that mean "the database could not
 * be asked" are kept apart from "the database answered" so that a bot is
 * never left to conclude that a table is empty when the server was down.
 */
export type DbErrorKind =
  | 'unreachable'
  | 'timeout'
  | 'auth'
  | 'tls'
  | 'missing-file'
  /** The file lies in a place nothing is opened in: the app's own data, keys, a browser's profile. */
  | 'protected'
  | 'unavailable'
  | 'config'
  | 'protocol'
  | 'cancelled'
  /** The database answered: it refused or could not run the statement. */
  | 'permission'
  | 'read-only'
  | 'statement';

const OUTAGE_KINDS: ReadonlySet<DbErrorKind> = new Set(['unreachable', 'timeout', 'auth', 'tls', 'missing-file', 'protected', 'unavailable', 'config', 'protocol', 'cancelled']);

export class DbError extends Error {
  readonly kind: DbErrorKind;
  /** What the database itself said, cut short. It is the server's text, so it is shown as data. */
  readonly serverText?: string;
  /** For a certificate that was refused: the one the server showed, so the owner can be asked about it. */
  certificate?: DbCertificate;
  /** The certificate shown is not the one the owner trusted for this connection. */
  pinChanged?: boolean;

  constructor(kind: DbErrorKind, message: string, serverText?: string) {
    super(message);
    this.name = 'DbError';
    this.kind = kind;
    if (serverText !== undefined) this.serverText = serverText.slice(0, 500);
  }

  /** True when the statement never got an answer from the database at all. */
  get outage(): boolean {
    return OUTAGE_KINDS.has(this.kind);
  }
}

export const MAX_SCHEMA_TABLES = 200;
export const MAX_SCHEMA_COLUMNS = 200;
/** A single value longer than this is cut, so one huge text cell cannot crowd out the rest of a result. */
export const MAX_CELL_CHARS = 2000;

/** Turns whatever an engine hands back into something that can be shown and sent between threads. */
export function plainValue(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === 'bigint') return value >= BigInt(Number.MIN_SAFE_INTEGER) && value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : value.toString();
  if (typeof value === 'string') return value.length > MAX_CELL_CHARS ? `${value.slice(0, MAX_CELL_CHARS)}… [${value.length - MAX_CELL_CHARS} more characters]` : value;
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (value instanceof Uint8Array) return `[binary data, ${value.byteLength} bytes]`;
  return String(value);
}

const text = (value: unknown): string => (typeof value === 'string' ? value : value === null || value === undefined ? '' : String(value));

/**
 * Puts the three catalogue answers of a server together: tables
 * `[schema, name]`, their columns `[schema, table, column, type, nullable]`
 * and which columns are keys `[schema, table, column, 'p' | 'f', target
 * schema, target table, target column]`. `defaultSchema` is the one a query
 * reaches without naming it, so it is left out of what is shown.
 */
export function assembleSchema(tableRows: unknown[][], columnRows: unknown[][], keyRows: unknown[][], defaultSchema = 'public'): DbSchema {
  let truncated = tableRows.length > MAX_SCHEMA_TABLES;
  const primary = new Set<string>();
  const foreign = new Map<string, string>();
  for (const row of keyRows) {
    const where = `${text(row[0])}.${text(row[1])}.${text(row[2])}`;
    if (text(row[3]) === 'p') primary.add(where);
    else if (text(row[3]) === 'f' && text(row[5]) !== '') {
      const targetSchema = text(row[4]);
      foreign.set(where, `${targetSchema === defaultSchema || targetSchema === '' ? '' : `${targetSchema}.`}${text(row[5])}${text(row[6]) === '' ? '' : `.${text(row[6])}`}`);
    }
  }
  const byTable = new Map<string, DbSchema['tables'][number]['columns']>();
  for (const row of columnRows) {
    const key = `${text(row[0])}.${text(row[1])}`;
    const list = byTable.get(key) ?? [];
    byTable.set(key, list);
    if (list.length >= MAX_SCHEMA_COLUMNS) {
      truncated = true;
      continue;
    }
    const where = `${key}.${text(row[2])}`;
    const target = foreign.get(where);
    list.push({
      name: text(row[2]),
      type: text(row[3]),
      nullable: text(row[4]).toUpperCase() !== 'NO' && !primary.has(where),
      primaryKey: primary.has(where),
      ...(target !== undefined ? { references: target } : {}),
    });
  }
  const tables = tableRows.slice(0, MAX_SCHEMA_TABLES).map((row) => {
    const schema = text(row[0]);
    const name = text(row[1]);
    return { ...(schema !== '' && schema !== defaultSchema ? { schema } : {}), name, columns: byTable.get(`${schema}.${name}`) ?? [] };
  });
  return { tables, truncated };
}
