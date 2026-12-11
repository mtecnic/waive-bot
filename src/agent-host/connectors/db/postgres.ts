import { createHash, createHmac, pbkdf2, randomBytes, timingSafeEqual } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns/promises';
import { connect as netConnect } from 'node:net';
import type { Duplex } from 'node:stream';
import type { DbSchema } from '../../../shared/connectors';
import { defaultDbPort } from '../../../shared/connectors';
import { assembleSchema, DbError, MAX_SCHEMA_COLUMNS, MAX_SCHEMA_TABLES, plainValue } from './driver';
import type { DatabaseDriver, DbSession, QueryLimits, QueryResult } from './driver';
import { ByteReader, dial, MAX_MESSAGE_BYTES, privateAddressOf, secure } from './wire';
import type { HostLookup } from './wire';

/**
 * A small PostgreSQL client: enough of the wire protocol (version 3) to
 * sign in, run one statement at a time with text values, and stop.
 *
 * The statement a caller hands over is sent with the extended protocol
 * (Parse, Bind, Execute), not as a simple query. That is a safety choice:
 * the server itself refuses a Parse that holds more than one statement, so
 * a text like "COMMIT; DELETE ..." can never step out of the read-only
 * transaction it is run in (with the simple protocol a real server did
 * exactly that in testing), and Execute takes a row count, so the server
 * stops at the row limit instead of pouring out a whole table. Only the
 * app's own fixed statements (BEGIN, SET LOCAL, ROLLBACK, the catalogue
 * queries) use the simple protocol.
 *
 * Written here rather than taken from a library because it has to run over
 * a stream that is not a socket (the far end of an SSH tunnel), stop
 * reading at a row limit, and never do anything the app did not ask for.
 *
 * Encryption and its certificate check are shared with the MySQL and SQL
 * Server clients (./wire): the usual check, or, where the owner chose to
 * trust one certificate for this connection, exactly that certificate.
 *
 * NOT VERIFIED against hosted PostgreSQL services. It is tested against a
 * scripted server and, where the machine has one, a real PostgreSQL 16.
 */

const PROTOCOL_VERSION = 196608; // 3.0
const SSL_REQUEST_CODE = 80877103;
const CANCEL_REQUEST_CODE = 80877102;
/** A server may ask for any number of key-stretching rounds; past this it is only burning our processor. */
const MAX_SCRAM_ITERATIONS = 2_000_000;
/** After the server's own time limit, how long before the connection is cut from this side. */
const CLIENT_TIMEOUT_GRACE_MS = 250;

export interface PostgresDriverOptions {
  /** Extra certificate authorities to trust, beyond the system's own. Used by tests. */
  ca?: string | string[];
  connectTimeoutMs?: number;
  /** Resolves a host name. Tests replace it. */
  lookup?: HostLookup;
}

const u16 = (value: number): Buffer => {
  const out = Buffer.alloc(2);
  out.writeUInt16BE(value & 0xffff, 0);
  return out;
};
const u32 = (value: number): Buffer => {
  const out = Buffer.alloc(4);
  out.writeUInt32BE(value >>> 0, 0);
  return out;
};
const cstr = (text: string): Buffer => Buffer.concat([Buffer.from(text, 'utf8'), Buffer.from([0])]);

function message(type: string, body: Buffer): Buffer {
  return Buffer.concat([Buffer.from(type, 'latin1'), u32(body.length + 4), body]);
}

/** Whole protocol messages, read from the shared byte reader. */
class Wire extends ByteReader {
  async readMessage(): Promise<{ type: string; body: Buffer }> {
    const head = await this.peek(5);
    const type = String.fromCharCode(head[0] as number);
    const length = head.readUInt32BE(1);
    if (length < 4 || length > MAX_MESSAGE_BYTES) {
      const err = new DbError('protocol', 'The server did not answer like a PostgreSQL database.');
      this.fail(err);
      throw err;
    }
    const whole = await this.take(1 + length);
    return { type, body: whole.subarray(5) };
  }
}

function parseFields(body: Buffer): Map<string, string> {
  const fields = new Map<string, string>();
  let at = 0;
  while (at < body.length && body[at] !== 0) {
    const key = String.fromCharCode(body[at] as number);
    const end = body.indexOf(0, at + 1);
    if (end === -1) break;
    fields.set(key, body.toString('utf8', at + 1, end));
    at = end + 1;
  }
  return fields;
}

/** What the server's error means for the person waiting, in plain words. The server's own sentence travels beside it. */
export function postgresFailure(fields: Map<string, string>): DbError {
  const code = fields.get('C') ?? '';
  const said = fields.get('M') ?? '';
  if (code === '28P01' || code === '28000') return new DbError('auth', 'The database did not accept the user name or password.', said);
  if (code === '3D000') return new DbError('config', 'There is no database with that name on the server.', said);
  if (code === '42501') return new DbError('permission', 'This database login is not allowed to do that.', said);
  if (code === '25006') return new DbError('read-only', 'The database refused the statement: this connection can only read.', said);
  if (code === '57014') return new DbError('timeout', 'The statement was stopped: it ran longer than the time limit.', said);
  if (code === '53300' || code === '57P03' || code === '57P01' || code === '57P02') return new DbError('unavailable', 'The database server is not taking connections right now.', said);
  if (code === '42P01') return new DbError('statement', 'The statement names a table that does not exist.', said);
  if (code === '42703') return new DbError('statement', 'The statement names a column that does not exist.', said);
  if (code === '42601' && /multiple commands/i.test(said)) return new DbError('statement', 'The database refused the text: it holds more than one statement, and only one is run at a time.', said);
  if (code === '42601') return new DbError('statement', 'The database could not understand the statement.', said);
  if (code.startsWith('23')) return new DbError('statement', 'The database refused the change: it would break one of its own rules (for example a duplicate or a missing link).', said);
  return new DbError('statement', 'The database could not run the statement.', said);
}

const hmac = (key: Buffer, text: string): Buffer => createHmac('sha256', key).update(text, 'utf8').digest();

/** One SCRAM-SHA-256 exchange (RFC 5802, RFC 7677), without channel binding. */
export class ScramClient {
  private readonly nonce: string;
  private serverSignature: Buffer | null = null;
  private authMessage = '';

  constructor(
    private readonly password: string,
    nonce: string = randomBytes(18).toString('base64'),
  ) {
    this.nonce = nonce;
  }

  first(): string {
    // The user name is left empty: PostgreSQL takes it from the start-up message.
    return `n,,${this.firstBare()}`;
  }

  private firstBare(): string {
    return `n=,r=${this.nonce}`;
  }

  async final(serverFirst: string): Promise<string> {
    const parts = new Map(serverFirst.split(',').map((part) => [part.slice(0, 1), part.slice(2)] as const));
    const nonce = parts.get('r') ?? '';
    const salt = parts.get('s') ?? '';
    const rounds = Number(parts.get('i') ?? '');
    // The server's nonce must continue ours, or the answer belongs to another conversation.
    if (!nonce.startsWith(this.nonce) || nonce.length <= this.nonce.length || salt === '' || !Number.isInteger(rounds) || rounds < 1) {
      throw new DbError('auth', 'The sign-in was stopped: the server’s answer did not belong to this sign-in.');
    }
    if (rounds > MAX_SCRAM_ITERATIONS) throw new DbError('auth', 'The sign-in was stopped: the server asked for an unreasonable amount of work.');
    const salted = await new Promise<Buffer>((resolve, reject) => {
      pbkdf2(this.password.normalize('NFKC'), Buffer.from(salt, 'base64'), rounds, 32, 'sha256', (err, key) => (err === null ? resolve(key) : reject(err)));
    });
    const clientKey = hmac(salted, 'Client Key');
    const storedKey = createHash('sha256').update(clientKey).digest();
    const withoutProof = `c=biws,r=${nonce}`;
    this.authMessage = `${this.firstBare()},${serverFirst},${withoutProof}`;
    const signature = hmac(storedKey, this.authMessage);
    const proof = Buffer.alloc(clientKey.length);
    for (let i = 0; i < proof.length; i += 1) proof[i] = (clientKey[i] as number) ^ (signature[i] as number);
    this.serverSignature = hmac(hmac(salted, 'Server Key'), this.authMessage);
    return `${withoutProof},p=${proof.toString('base64')}`;
  }

  /** The server proves it knows the password too. Without this check anyone could pose as the database. */
  verify(serverFinal: string): boolean {
    const match = /(?:^|,)v=([A-Za-z0-9+/=]+)/.exec(serverFinal);
    if (match === null || this.serverSignature === null) return false;
    const given = Buffer.from(match[1] as string, 'base64');
    return given.length === this.serverSignature.length && timingSafeEqual(given, this.serverSignature);
  }
}

export function md5Password(user: string, password: string, salt: Buffer): string {
  const inner = createHash('md5').update(password, 'utf8').update(user, 'utf8').digest('hex');
  return `md5${createHash('md5').update(inner, 'utf8').update(salt).digest('hex')}`;
}

/** Text values by type, for the handful of types where text would mislead (numbers, true and false). */
function decodeValue(raw: Buffer | null, typeOid: number): unknown {
  if (raw === null) return null;
  const text = raw.toString('utf8');
  switch (typeOid) {
    case 16:
      return text === 't';
    case 21:
    case 23:
    case 26:
      return Number(text);
    case 20: {
      const big = Number(text);
      return Number.isSafeInteger(big) ? big : text;
    }
    case 700:
    case 701: {
      const value = Number(text);
      return Number.isNaN(value) ? text : value;
    }
    case 17:
      return `[binary data, ${Math.max(0, (text.length - 2) / 2)} bytes]`;
    default:
      return plainValue(text);
  }
}

interface RunOutcome {
  columns: string[];
  rows: unknown[][];
  truncated: boolean;
  /** How many statements the server completed in this one message. */
  completed: number;
  tag: string;
  /** 'I' idle, 'T' in a transaction, 'E' in a failed transaction. */
  status: string;
}

const SYSTEM_SCHEMAS = `('pg_catalog', 'information_schema', 'pg_toast')`;

export function createPostgresDriver(options: PostgresDriverOptions = {}): DatabaseDriver {
  const connectTimeoutMs = options.connectTimeoutMs ?? 15_000;
  const lookup = options.lookup ?? ((host: string) => dnsLookup(host, { all: true }));

  return {
    async connect(connector, credential, opts): Promise<DbSession> {
      const host = connector.host;
      const user = connector.username;
      const database = connector.database;
      if (host === undefined || user === undefined || database === undefined) {
        throw new DbError('config', 'This connection is missing its server address, database name or user name.');
      }
      const port = connector.port ?? defaultDbPort('postgresql');
      if (opts.signal.aborted) throw new DbError('cancelled', 'Stopped before connecting.');

      // Where the bytes really go. Through a tunnel the stream is already open and encrypted as far as the SSH server.
      let dialHost = host;
      if (opts.stream === undefined && connector.tls === 'off') dialHost = await privateAddressOf(host, lookup);

      const raw: Duplex = opts.stream ?? (await dial(dialHost, port, connectTimeoutMs));

      let live: Duplex = raw;
      const wire = new Wire(raw);
      let closed = false;
      const destroy = (): void => {
        closed = true;
        live.destroy();
        if (live !== raw) raw.destroy();
      };
      const onAbort = (): void => {
        wire.fail(new DbError('cancelled', 'Stopped.'));
        destroy();
      };
      opts.signal.addEventListener('abort', onAbort, { once: true });
      // The whole sign-in shares one deadline, so a server that accepts the connection and then says nothing cannot hold a call open.
      const signInTimer = setTimeout(() => {
        wire.fail(new DbError('timeout', 'The database server did not finish signing in. It may be overloaded, or this may not be a PostgreSQL server.'));
        destroy();
      }, connectTimeoutMs);

      let encrypted = false;
      let backend: { pid: number; key: number } | null = null;
      try {
        if (connector.tls === 'verify') {
          wire.write(Buffer.concat([u32(8), u32(SSL_REQUEST_CODE)]));
          const answer = await wire.readByte();
          if (answer !== 0x53 /* S */) {
            throw new DbError('tls', 'The database server does not offer an encrypted connection, so nothing was sent. Switch encryption on at the server, or reach it through a secure tunnel.');
          }
          // Anything that arrived with the answer was sent before encryption began, and could have been put there by someone in between.
          if (wire.pending > 0) throw new DbError('tls', 'The connection was stopped: the server sent data before encryption started.');
          // The handshake is read by the encryption layer alone; this reader takes over again once it is done.
          wire.detach();
          const encryptedStream = await secure(raw, { host, ca: options.ca, pin: connector.tlsPinnedCertSha256 });
          live = encryptedStream;
          wire.attach(encryptedStream);
          encrypted = true;
        }

        const params = Buffer.concat([cstr('user'), cstr(user), cstr('database'), cstr(database), cstr('application_name'), cstr('waivebot'), cstr('client_encoding'), cstr('UTF8'), Buffer.from([0])]);
        wire.write(Buffer.concat([u32(params.length + 8), u32(PROTOCOL_VERSION), params]));

        const password = credential.dbPassword;
        const needPassword = (): string => {
          if (password === undefined || password === '') throw new DbError('auth', 'The database asked for a password, and none has been saved for this connection.');
          return password;
        };
        let scram: ScramClient | null = null;
        let scramDone = false;
        let signedIn = false;
        for (;;) {
          const { type, body } = await wire.readMessage();
          if (type === 'E') throw postgresFailure(parseFields(body));
          if (type === 'R') {
            const code = body.readUInt32BE(0);
            if (code === 0) {
              // A server that started a password exchange has to finish it: "OK" before its proof is not accepted.
              if (scram !== null && !scramDone) throw new DbError('auth', 'The sign-in was stopped: the server did not prove that it knows the password.');
              signedIn = true;
            } else if (code === 3) {
              if (!encrypted) throw new DbError('auth', 'The database asked for the password to be sent unprotected. The app did not send it. Use an encrypted connection, or a safer sign-in method on the server.');
              wire.write(message('p', cstr(needPassword())));
            } else if (code === 5) {
              wire.write(message('p', cstr(md5Password(user, needPassword(), body.subarray(4, 8)))));
            } else if (code === 10) {
              const offered = body.subarray(4).toString('utf8').split('\u0000').filter((name) => name !== '');
              if (!offered.includes('SCRAM-SHA-256')) throw new DbError('auth', 'The database uses a way of signing in that this app does not support.');
              scram = new ScramClient(needPassword());
              const first = Buffer.from(scram.first(), 'utf8');
              wire.write(message('p', Buffer.concat([cstr('SCRAM-SHA-256'), u32(first.length), first])));
            } else if (code === 11) {
              if (scram === null) throw new DbError('protocol', 'The server did not answer like a PostgreSQL database.');
              wire.write(message('p', Buffer.from(await scram.final(body.subarray(4).toString('utf8')), 'utf8')));
            } else if (code === 12) {
              if (scram === null || !scram.verify(body.subarray(4).toString('utf8'))) {
                throw new DbError('auth', 'The sign-in was stopped: the server did not prove that it knows the password.');
              }
              scramDone = true;
            } else {
              throw new DbError('auth', 'The database uses a way of signing in that this app does not support.');
            }
          } else if (type === 'K') {
            backend = { pid: body.readUInt32BE(0), key: body.readUInt32BE(4) };
          } else if (type === 'Z') {
            if (!signedIn) throw new DbError('protocol', 'The server did not answer like a PostgreSQL database.');
            break;
          }
          // 'S' (settings) and 'N' (notices) need no answer.
        }
      } catch (err) {
        clearTimeout(signInTimer);
        opts.signal.removeEventListener('abort', onAbort);
        destroy();
        throw err;
      }
      clearTimeout(signInTimer);

      /** Asks the server to stop the running statement. A new connection is the only way the protocol offers, so it is not possible through a tunnel. */
      const cancelRunning = (): void => {
        if (backend === null || opts.stream !== undefined) return;
        const { pid, key } = backend;
        const socket = netConnect({ host: dialHost, port });
        const done = (): void => void socket.destroy();
        socket.setTimeout(2000, done);
        socket.once('error', done);
        socket.once('connect', () => socket.end(Buffer.concat([u32(16), u32(CANCEL_REQUEST_CODE), u32(pid), u32(key)]), done));
      };

      /** The caller's statement, as one Parse/Bind/Describe/Execute/Sync. The server stops after `rowCount` rows. */
      const extended = (sql: string, rowCount: number): Buffer =>
        Buffer.concat([
          message('P', Buffer.concat([cstr(''), cstr(sql), u16(0)])),
          message('B', Buffer.concat([cstr(''), cstr(''), u16(0), u16(0), u16(0)])),
          message('D', Buffer.concat([Buffer.from('P'), cstr('')])),
          message('E', Buffer.concat([cstr(''), u32(rowCount)])),
          message('S', Buffer.alloc(0)),
        ]);

      /** Sends one statement and reads to the end of its answer. Never keeps more than `maxRows` rows or reads more than one past them. */
      const run = async (sql: string, maxRows: number, timeoutMs: number | null, mode: 'simple' | 'extended' = 'simple'): Promise<RunOutcome> => {
        if (closed) throw new DbError('unreachable', 'The connection to the database is closed.');
        const outcome: RunOutcome = { columns: [], rows: [], truncated: false, completed: 0, tag: '', status: 'I' };
        let types: number[] = [];
        let failure: DbError | null = null;
        const timer =
          timeoutMs === null
            ? null
            : setTimeout(() => {
                cancelRunning();
                wire.fail(new DbError('timeout', `The statement was stopped: it ran longer than the limit of ${Math.round(timeoutMs / 1000)} seconds.`));
                destroy();
              }, timeoutMs);
        try {
          wire.write(mode === 'simple' ? message('Q', cstr(sql)) : extended(sql, maxRows + 1));
          for (;;) {
            const { type, body } = await wire.readMessage();
            if (type === 'T') {
              const count = body.readUInt16BE(0);
              const names: string[] = [];
              types = [];
              let at = 2;
              for (let i = 0; i < count; i += 1) {
                const end = body.indexOf(0, at);
                names.push(body.toString('utf8', at, end));
                types.push(body.readUInt32BE(end + 1 + 6));
                at = end + 1 + 18;
              }
              outcome.columns = names;
            } else if (type === 'D') {
              if (outcome.rows.length >= maxRows) {
                // One row past the limit is all it takes to know there is more.
                outcome.truncated = true;
                // The server was asked for no more than that one extra row, so the answer ends by itself.
                if (mode === 'extended') continue;
                // A simple query cannot be told where to stop: the rest is never read, the statement is
                // cancelled and the connection dropped.
                cancelRunning();
                destroy();
                return outcome;
              }
              const count = body.readUInt16BE(0);
              const row: unknown[] = [];
              let at = 2;
              for (let i = 0; i < count; i += 1) {
                const length = body.readInt32BE(at);
                at += 4;
                if (length < 0) row.push(null);
                else {
                  row.push(decodeValue(body.subarray(at, at + length), types[i] ?? 0));
                  at += length;
                }
              }
              outcome.rows.push(row);
            } else if (type === 's') {
              // "Portal suspended": the row count was reached and there was more.
              outcome.truncated = true;
              outcome.completed += 1;
            } else if (type === 'C') {
              outcome.completed += 1;
              outcome.tag = body.toString('utf8', 0, Math.max(0, body.length - 1));
            } else if (type === 'E') {
              failure = postgresFailure(parseFields(body));
            } else if (type === 'G' || type === 'H' || type === 'W') {
              // COPY would have the server wait for, or pour out, a file's worth of data.
              destroy();
              throw new DbError('statement', 'Copying data in or out in bulk is not something this connection does.');
            } else if (type === 'Z') {
              outcome.status = String.fromCharCode(body[0] ?? 0x49);
              break;
            }
          }
        } finally {
          if (timer !== null) clearTimeout(timer);
        }
        if (failure !== null) throw failure;
        return outcome;
      };

      /** The app's own housekeeping statements. A failure here means the session is not in the state the app needs. */
      const control = async (sql: string): Promise<void> => {
        await run(sql, 0, connectTimeoutMs);
      };

      const affected = (tag: string): number | undefined => {
        const match = /^(?:INSERT \d+|UPDATE|DELETE|MERGE|COPY|SELECT) (\d+)$/.exec(tag);
        return match === null ? undefined : Number(match[1]);
      };

      const inReadOnly = async <T>(timeoutMs: number, work: () => Promise<T>): Promise<T> => {
        await control('BEGIN READ ONLY');
        await control(`SET LOCAL statement_timeout = ${Math.max(1, Math.floor(timeoutMs))}`);
        try {
          return await work();
        } finally {
          // Nothing was changed, so there is nothing to keep. A connection that is already gone needs no ending.
          if (!closed) await control('ROLLBACK').catch(() => undefined);
        }
      };

      const toResult = (outcome: RunOutcome, withCount: boolean): QueryResult => {
        const count = withCount && outcome.columns.length === 0 ? affected(outcome.tag) : undefined;
        return { columns: outcome.columns, rows: outcome.rows, truncated: outcome.truncated, ...(count !== undefined ? { rowsAffected: count } : {}) };
      };

      return {
        async query(sql: string, limits: QueryLimits): Promise<QueryResult> {
          if (!opts.readOnly) {
            // The one approved statement runs inside a transaction of the app's own, and is kept only if it was
            // exactly one statement that left that transaction open. Anything else is dropped with the connection,
            // which makes the server undo it.
            await control('BEGIN');
            await control(`SET LOCAL statement_timeout = ${Math.max(1, Math.floor(limits.timeoutMs))}`);
            let outcome: RunOutcome;
            try {
              outcome = await run(sql, limits.maxRows, limits.timeoutMs + CLIENT_TIMEOUT_GRACE_MS, 'extended');
            } catch (err) {
              if (!closed) await control('ROLLBACK').catch(() => undefined);
              throw err;
            }
            if (outcome.completed !== 1 || outcome.status !== 'T') {
              destroy();
              throw new DbError('statement', 'The change was not kept: the statement ended the transaction itself instead of changing data.');
            }
            await control('COMMIT');
            return toResult(outcome, true);
          }
          return inReadOnly(limits.timeoutMs, async () => {
            const outcome = await run(sql, limits.maxRows, limits.timeoutMs + CLIENT_TIMEOUT_GRACE_MS, 'extended');
            // The statement ran inside the app's read-only transaction. If that is no longer open, the text was
            // not the read it was taken for.
            if (outcome.completed > 1 || outcome.status !== 'T') {
              destroy();
              throw new DbError('statement', 'The statement was stopped: it tried to leave read-only mode.');
            }
            return toResult(outcome, false);
          });
        },
        async schema(): Promise<DbSchema> {
          return inReadOnly(connectTimeoutMs, async () => {
            const tables = await run(
              `SELECT table_schema, table_name FROM information_schema.tables WHERE table_schema NOT IN ${SYSTEM_SCHEMAS} ORDER BY table_schema, table_name LIMIT ${MAX_SCHEMA_TABLES + 1}`,
              MAX_SCHEMA_TABLES + 1,
              connectTimeoutMs,
            );
            const columns = await run(
              `SELECT table_schema, table_name, column_name, data_type, is_nullable FROM information_schema.columns WHERE table_schema NOT IN ${SYSTEM_SCHEMAS} ORDER BY table_schema, table_name, ordinal_position LIMIT ${MAX_SCHEMA_TABLES * MAX_SCHEMA_COLUMNS}`,
              MAX_SCHEMA_TABLES * MAX_SCHEMA_COLUMNS,
              connectTimeoutMs,
            );
            // Keys come from the system catalogue: the standard views hide them from a login that may only read.
            const keys = closed
              ? null
              : await run(
                  `SELECT n.nspname, c.relname, a.attname, con.contype, fn.nspname, fc.relname, fa.attname FROM pg_catalog.pg_constraint con JOIN pg_catalog.pg_class c ON c.oid = con.conrelid JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace CROSS JOIN LATERAL unnest(con.conkey) WITH ORDINALITY AS k(attnum, ord) JOIN pg_catalog.pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.attnum LEFT JOIN pg_catalog.pg_class fc ON fc.oid = con.confrelid LEFT JOIN pg_catalog.pg_namespace fn ON fn.oid = fc.relnamespace LEFT JOIN pg_catalog.pg_attribute fa ON fa.attrelid = con.confrelid AND fa.attnum = con.confkey[k.ord] WHERE con.contype IN ('p', 'f') AND n.nspname NOT IN ${SYSTEM_SCHEMAS} LIMIT 20000`,
                  20_000,
                  connectTimeoutMs,
                ).catch(() => null);
            return assembleSchema(tables.rows, columns.rows, keys?.rows ?? []);
          });
        },
        async close(): Promise<void> {
          opts.signal.removeEventListener('abort', onAbort);
          if (closed) return;
          closed = true;
          await new Promise<void>((resolve) => {
            const finish = (): void => {
              live.destroy();
              if (live !== raw) raw.destroy();
              resolve();
            };
            // "Terminate" tells the server this is a clean goodbye, so it does not log a broken connection.
            const timer = setTimeout(finish, 500);
            live.end(message('X', Buffer.alloc(0)), () => {
              clearTimeout(timer);
              finish();
            });
            live.once('error', () => {
              clearTimeout(timer);
              finish();
            });
          });
        },
      };
    },
  };
}

export { assembleSchema };
