import { constants, createHash, createPublicKey, publicEncrypt } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns/promises';
import type { Duplex } from 'node:stream';
import type { ConnectorCredential, DatabaseConnector, DbSchema } from '../../../shared/connectors';
import { defaultDbPort } from '../../../shared/connectors';
import { classifyStatement } from './classify';
import { assembleSchema, DbError, MAX_SCHEMA_COLUMNS, MAX_SCHEMA_TABLES, plainValue } from './driver';
import type { DatabaseDriver, DbSession, QueryLimits, QueryResult } from './driver';
import { ByteReader, dial, MAX_MESSAGE_BYTES, privateAddressOf, secure } from './wire';
import type { HostLookup } from './wire';

/**
 * A small MySQL and MariaDB client: enough of the wire protocol (handshake
 * version 10, protocol 4.1) to sign in, run one statement at a time with
 * text values, and stop.
 *
 * Statements go as COM_QUERY, and the client never announces that it can
 * send several statements in one text (CLIENT_MULTI_STATEMENTS), so the
 * server itself refuses a text like "COMMIT; DELETE ..." as a syntax error.
 * It also never announces LOAD DATA LOCAL, and a server that asks for a
 * local file anyway is not given one.
 *
 * Reading is held by the server in two ways: the session is set to
 * read-only transactions, and the statement runs inside one that is rolled
 * back. The row limit is given to the server (sql_select_limit), and a
 * result that still runs past it is cut from this side.
 *
 * Signing in: caching_sha2_password (MySQL 8's default), with its full
 * exchange over an encrypted connection, or, only where the owner chose "no
 * encryption", with the server's public key; mysql_native_password
 * (MariaDB's default); sha256_password the same two ways. NOT BUILT:
 * MariaDB's ed25519 and PAM sign-ins, Kerberos and LDAP plugins.
 *
 * Tested against a scripted server and against real MySQL 8.4 and MariaDB
 * 11.4 servers. NOT VERIFIED against hosted MySQL services.
 */

const CAP = {
  LONG_PASSWORD: 1,
  LONG_FLAG: 4,
  CONNECT_WITH_DB: 8,
  PROTOCOL_41: 512,
  SSL: 2048,
  TRANSACTIONS: 8192,
  SECURE_CONNECTION: 32768,
  PLUGIN_AUTH: 1 << 19,
  PLUGIN_AUTH_LENENC: 1 << 21,
} as const;

const STATUS_IN_TRANS = 0x0001;
/** utf8mb4_general_ci: the one four-byte UTF-8 collation every MySQL and MariaDB version knows by this number. */
const CHARSET_UTF8MB4 = 45;
const CHARSET_BINARY = 63;
const MAX_PACKET = 0xffffff;
/** After the server's own time limit, how long before the connection is cut from this side. */
const CLIENT_TIMEOUT_GRACE_MS = 250;
const NOT_MYSQL = 'The server did not answer like a MySQL or MariaDB database.';
const UNSUPPORTED_AUTH = 'The database uses a way of signing in that this app does not support.';

export interface MysqlDriverOptions {
  /** Extra certificate authorities to trust, beyond the system's own. Used by tests. */
  ca?: string | string[];
  connectTimeoutMs?: number;
  /** Resolves a host name. Tests replace it. */
  lookup?: HostLookup;
  /**
   * Sends each statement as it is, with no transaction of the app's around it. Only the tests' own set-up
   * uses this; the app never sets it.
   */
  unwrapped?: boolean;
}

const sha1 = (...parts: Buffer[]): Buffer => {
  const hash = createHash('sha1');
  for (const part of parts) hash.update(part);
  return hash.digest();
};
const sha256 = (...parts: Buffer[]): Buffer => {
  const hash = createHash('sha256');
  for (const part of parts) hash.update(part);
  return hash.digest();
};
const xor = (a: Buffer, b: Buffer): Buffer => {
  const out = Buffer.alloc(a.length);
  for (let i = 0; i < a.length; i += 1) out[i] = (a[i] as number) ^ (b[i % b.length] as number);
  return out;
};

/** mysql_native_password: SHA1(password) XOR SHA1(nonce + SHA1(SHA1(password))). An empty password is an empty answer. */
export function nativePasswordScramble(password: string, nonce: Buffer): Buffer {
  if (password === '') return Buffer.alloc(0);
  const first = sha1(Buffer.from(password, 'utf8'));
  return xor(first, sha1(nonce, sha1(first)));
}

/** caching_sha2_password: SHA256(password) XOR SHA256(SHA256(SHA256(password)) + nonce). */
export function cachingSha2Scramble(password: string, nonce: Buffer): Buffer {
  if (password === '') return Buffer.alloc(0);
  const first = sha256(Buffer.from(password, 'utf8'));
  return xor(first, sha256(sha256(first), nonce));
}

/** The password for the public-key exchange: masked with the nonce, then encrypted to the server's key (RSA, OAEP). */
export function rsaEncryptedPassword(password: string, nonce: Buffer, publicKeyPem: string): Buffer {
  let key;
  try {
    key = createPublicKey(publicKeyPem);
  } catch {
    throw new DbError('auth', 'The sign-in was stopped: the server did not send a usable key to protect the password with.');
  }
  if (key.asymmetricKeyType !== 'rsa') throw new DbError('auth', 'The sign-in was stopped: the server did not send a usable key to protect the password with.');
  const masked = xor(Buffer.concat([Buffer.from(password, 'utf8'), Buffer.from([0])]), nonce);
  try {
    return publicEncrypt({ key, padding: constants.RSA_PKCS1_OAEP_PADDING }, masked);
  } catch {
    throw new DbError('auth', 'The sign-in was stopped: the server did not send a usable key to protect the password with.');
  }
}

/** What the server's error number means for the person waiting, in plain words. The server's own sentence travels beside it. */
export function mysqlFailure(code: number, said: string): DbError {
  switch (code) {
    case 1045:
    case 1698:
      return new DbError('auth', 'The database did not accept the user name or password.', said);
    case 1251:
    case 1524:
    case 2059:
      return new DbError('auth', UNSUPPORTED_AUTH, said);
    case 1049:
      return new DbError('config', 'There is no database with that name on the server.', said);
    case 1044:
      return new DbError('config', 'This database login is not allowed to use a database with that name.', said);
    case 1142:
    case 1143:
    case 1227:
    case 1370:
    case 1410:
      return new DbError('permission', 'This database login is not allowed to do that.', said);
    case 1792:
    case 1290:
    case 1836:
    case 1223:
      return new DbError('read-only', 'The database refused the statement: this connection can only read.', said);
    case 3024:
    case 1969:
    case 1317:
    case 1205:
      return new DbError('timeout', 'The statement was stopped: it ran longer than the time limit.', said);
    case 1040:
    case 1053:
    case 1129:
    case 1130:
    case 1203:
    case 3032:
      return new DbError('unavailable', 'The database server is not taking connections right now.', said);
    case 1146:
    case 1051:
      return new DbError('statement', 'The statement names a table that does not exist.', said);
    case 1054:
      return new DbError('statement', 'The statement names a column that does not exist.', said);
    case 1064:
    case 1149:
      return new DbError('statement', 'The database could not understand the statement.', said);
    case 1048:
    case 1062:
    case 1216:
    case 1217:
    case 1451:
    case 1452:
    case 3819:
    case 4025:
      return new DbError('statement', 'The database refused the change: it would break one of its own rules (for example a duplicate or a missing link).', said);
    default:
      return new DbError('statement', 'The database could not run the statement.', said);
  }
}

/** Walks one packet. Every read checks its bounds, so a short or lying packet is a plain protocol error. */
class Cursor {
  at = 0;
  constructor(readonly bytes: Buffer) {}

  private room(count: number): void {
    if (count < 0 || this.at + count > this.bytes.length) throw new DbError('protocol', NOT_MYSQL);
  }
  get left(): number {
    return this.bytes.length - this.at;
  }
  u8(): number {
    this.room(1);
    return this.bytes[this.at++] as number;
  }
  u16(): number {
    this.room(2);
    const value = this.bytes.readUInt16LE(this.at);
    this.at += 2;
    return value;
  }
  u32(): number {
    this.room(4);
    const value = this.bytes.readUInt32LE(this.at);
    this.at += 4;
    return value;
  }
  skip(count: number): void {
    this.room(count);
    this.at += count;
  }
  take(count: number): Buffer {
    this.room(count);
    const out = this.bytes.subarray(this.at, this.at + count);
    this.at += count;
    return out;
  }
  /** A length-encoded whole number. Null is the 0xFB marker a row uses for "no value". */
  lenenc(): number | null {
    const first = this.u8();
    if (first < 0xfb) return first;
    if (first === 0xfb) return null;
    if (first === 0xfc) return this.u16();
    if (first === 0xfd) {
      this.room(3);
      const value = this.bytes.readUIntLE(this.at, 3);
      this.at += 3;
      return value;
    }
    if (first === 0xfe) {
      this.room(8);
      const value = this.bytes.readBigUInt64LE(this.at);
      this.at += 8;
      if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new DbError('protocol', NOT_MYSQL);
      return Number(value);
    }
    throw new DbError('protocol', NOT_MYSQL);
  }
  lenencBytes(): Buffer | null {
    const length = this.lenenc();
    return length === null ? null : this.take(length);
  }
  cstring(): string {
    const end = this.bytes.indexOf(0, this.at);
    if (end === -1) throw new DbError('protocol', NOT_MYSQL);
    const out = this.bytes.toString('utf8', this.at, end);
    this.at = end + 1;
    return out;
  }
  rest(): Buffer {
    const out = this.bytes.subarray(this.at);
    this.at = this.bytes.length;
    return out;
  }
}

function lenencInt(value: number): Buffer {
  if (value < 0xfb) return Buffer.from([value]);
  if (value < 0x10000) return Buffer.from([0xfc, value & 0xff, value >> 8]);
  const out = Buffer.alloc(4);
  out[0] = 0xfd;
  out.writeUIntLE(value, 1, 3);
  return out;
}

/** Whole packets, numbered as the protocol wants them, read from the shared byte reader. */
class MysqlWire extends ByteReader {
  private seq = 0;
  private first = true;

  /** A new command starts the packet numbering again. */
  reset(): void {
    this.seq = 0;
  }

  async readPacket(): Promise<Buffer> {
    const parts: Buffer[] = [];
    let total = 0;
    for (;;) {
      const head = await this.take(4);
      const length = head.readUIntLE(0, 3);
      // The very first packet of a connection is numbered 0. Anything else is not this protocol (a web server's "HTTP", say).
      if (this.first && (head[3] !== 0 || length < 5)) {
        const err = new DbError('protocol', NOT_MYSQL);
        this.fail(err);
        throw err;
      }
      this.first = false;
      this.seq = ((head[3] as number) + 1) & 0xff;
      total += length;
      if (total > MAX_MESSAGE_BYTES) {
        const err = new DbError('protocol', 'The database sent more in one piece than this app accepts.');
        this.fail(err);
        throw err;
      }
      parts.push(await this.take(length));
      if (length < MAX_PACKET) break;
    }
    return parts.length === 1 ? (parts[0] as Buffer) : Buffer.concat(parts);
  }

  send(payload: Buffer): void {
    let at = 0;
    for (;;) {
      const length = Math.min(MAX_PACKET, payload.length - at);
      const head = Buffer.alloc(4);
      head.writeUIntLE(length, 0, 3);
      head[3] = this.seq;
      this.seq = (this.seq + 1) & 0xff;
      this.write(Buffer.concat([head, payload.subarray(at, at + length)]));
      at += length;
      if (length < MAX_PACKET) break;
    }
  }
}

function parseError(packet: Buffer): DbError {
  const cursor = new Cursor(packet);
  cursor.u8();
  const code = cursor.u16();
  let rest = cursor.rest();
  // '#' and five characters of SQLSTATE, once the sign-in has got as far as agreeing the protocol.
  if (rest[0] === 0x23 && rest.length >= 6) rest = rest.subarray(6);
  return mysqlFailure(code, rest.toString('utf8'));
}

interface Column {
  name: string;
  type: number;
  charset: number;
}

const TYPE = { DECIMAL: 0, TINY: 1, SHORT: 2, LONG: 3, FLOAT: 4, DOUBLE: 5, NULL: 6, LONGLONG: 8, INT24: 9, YEAR: 13, BIT: 16, JSON: 245, NEWDECIMAL: 246 } as const;

/** Text values by type, for the handful of types where text would mislead (numbers, binary data). */
function decodeValue(raw: Buffer | null, column: Column): unknown {
  if (raw === null) return null;
  switch (column.type) {
    case TYPE.TINY:
    case TYPE.SHORT:
    case TYPE.LONG:
    case TYPE.INT24:
    case TYPE.YEAR:
      return Number(raw.toString('latin1'));
    case TYPE.LONGLONG: {
      const text = raw.toString('latin1');
      const big = Number(text);
      return Number.isSafeInteger(big) ? big : text;
    }
    case TYPE.FLOAT:
    case TYPE.DOUBLE: {
      const text = raw.toString('latin1');
      const value = Number(text);
      return Number.isNaN(value) ? text : value;
    }
    case TYPE.BIT: {
      if (raw.length > 6) return `[binary data, ${raw.length} bytes]`;
      let value = 0;
      for (const byte of raw) value = value * 256 + byte;
      return value;
    }
    case TYPE.JSON:
    case TYPE.DECIMAL:
    case TYPE.NEWDECIMAL:
      return plainValue(raw.toString('utf8'));
    default:
      // Dates and times arrive as text. Everything else is text unless the server marked it as raw bytes.
      if (column.charset === CHARSET_BINARY && column.type >= 249) return `[binary data, ${raw.length} bytes]`;
      return plainValue(raw.toString('utf8'));
  }
}

interface RunOutcome {
  columns: string[];
  rows: unknown[][];
  truncated: boolean;
  affected?: number;
  /** The server's status flags after the statement. */
  status: number;
}

interface Link {
  threadId: number;
  mariadb: boolean;
  closed(): boolean;
  /** Sends one statement and reads to the end of its answer. `overflow` says what to do with rows past the limit. */
  run(sql: string, maxRows: number, timeoutMs: number | null, overflow?: 'stop' | 'drain'): Promise<RunOutcome>;
  destroy(): void;
  close(): Promise<void>;
}

interface LinkOptions {
  stream?: Duplex | undefined;
  signal: AbortSignal;
  /** Called when a running statement has to be stopped at the server. */
  cancel?: (threadId: number) => void;
}

const SYSTEM_SCHEMAS = `('mysql', 'information_schema', 'performance_schema', 'sys')`;

export function createMysqlDriver(options: MysqlDriverOptions = {}): DatabaseDriver {
  const connectTimeoutMs = options.connectTimeoutMs ?? 15_000;
  const lookup = options.lookup ?? ((host: string) => dnsLookup(host, { all: true }));

  /** Opens one connection and signs in. Everything after that is `run`. */
  async function openLink(connector: DatabaseConnector, credential: ConnectorCredential, dialHost: string, link: LinkOptions): Promise<Link> {
    const host = connector.host as string;
    const user = connector.username as string;
    const database = connector.database as string;
    const port = connector.port ?? defaultDbPort('mysql');
    const raw: Duplex = link.stream ?? (await dial(dialHost, port, connectTimeoutMs));

    let live: Duplex = raw;
    const wire = new MysqlWire(raw);
    let closed = false;
    let busy = false;
    let threadId = 0;
    const destroy = (): void => {
      closed = true;
      live.destroy();
      if (live !== raw) raw.destroy();
    };
    const onAbort = (): void => {
      wire.fail(new DbError('cancelled', 'Stopped.'));
      if (busy && threadId !== 0) link.cancel?.(threadId);
      destroy();
    };
    link.signal.addEventListener('abort', onAbort, { once: true });
    // The whole sign-in shares one deadline, so a server that accepts the connection and then says nothing cannot hold a call open.
    const signInTimer = setTimeout(() => {
      wire.fail(new DbError('timeout', 'The database server did not finish signing in. It may be overloaded, or this may not be a MySQL or MariaDB server.'));
      destroy();
    }, connectTimeoutMs);

    let encrypted = false;
    let mariadb: boolean | undefined;
    try {
      const greeting = new Cursor(await wire.readPacket());
      const version = greeting.u8();
      if (version === 0xff) throw parseError(greeting.bytes);
      if (version !== 10) throw new DbError('protocol', NOT_MYSQL);
      mariadb = /mariadb/i.test(greeting.cstring());
      threadId = greeting.u32();
      const noncePart1 = greeting.take(8);
      greeting.skip(1);
      let serverCaps = greeting.u16();
      let serverPlugin = 'mysql_native_password';
      let nonce: Buffer = noncePart1;
      if (greeting.left > 0) {
        greeting.skip(3); // character set, status flags
        serverCaps |= greeting.u16() << 16;
        const authLength = greeting.u8();
        greeting.skip(10);
        if ((serverCaps & CAP.SECURE_CONNECTION) !== 0) {
          const part2 = greeting.take(Math.max(13, authLength - 8));
          // Twenty bytes in all; the thirteenth of the second part is a closing zero.
          nonce = Buffer.concat([noncePart1, part2.subarray(0, 12)]);
        }
        if ((serverCaps & CAP.PLUGIN_AUTH) !== 0 && greeting.left > 0) {
          const end = greeting.bytes.indexOf(0, greeting.at);
          serverPlugin = greeting.bytes.toString('utf8', greeting.at, end === -1 ? greeting.bytes.length : end);
        }
      }
      if ((serverCaps & CAP.PROTOCOL_41) === 0 || (serverCaps & CAP.SECURE_CONNECTION) === 0 || nonce.length !== 20) {
        throw new DbError('protocol', 'The database server is too old for this app: it does not speak the sign-in this app uses.');
      }

      let clientCaps = CAP.LONG_PASSWORD | CAP.LONG_FLAG | CAP.CONNECT_WITH_DB | CAP.PROTOCOL_41 | CAP.TRANSACTIONS | CAP.SECURE_CONNECTION | CAP.PLUGIN_AUTH | CAP.PLUGIN_AUTH_LENENC;
      const fixed = (): Buffer => {
        const out = Buffer.alloc(32);
        out.writeUInt32LE(clientCaps >>> 0, 0);
        out.writeUInt32LE(0x01000000, 4);
        out[8] = CHARSET_UTF8MB4;
        return out;
      };

      if (connector.tls === 'verify') {
        if ((serverCaps & CAP.SSL) === 0) {
          throw new DbError('tls', 'The database server does not offer an encrypted connection, so nothing was sent. Switch encryption on at the server, or reach it through a secure tunnel.');
        }
        clientCaps |= CAP.SSL;
        wire.send(fixed());
        // Anything that arrived after the greeting was sent before encryption began, and could have been put there by someone in between.
        if (wire.pending > 0) throw new DbError('tls', 'The connection was stopped: the server sent data before encryption started.');
        wire.detach();
        const encryptedStream = await secure(raw, { host, ca: options.ca, pin: connector.tlsPinnedCertSha256 });
        live = encryptedStream;
        wire.attach(encryptedStream);
        encrypted = true;
      }

      const password = credential.dbPassword ?? '';
      /** The first answer to a sign-in method, from the password and the server's nonce. */
      const answerFor = (plugin: string, data: Buffer): Buffer => {
        if (plugin === 'mysql_native_password') return nativePasswordScramble(password, data);
        if (plugin === 'caching_sha2_password') return cachingSha2Scramble(password, data);
        if (plugin === 'sha256_password') {
          if (password === '') return Buffer.from([0]);
          // Encrypted line: the password itself, as this method wants it. Otherwise: ask for the server's key first.
          return encrypted ? Buffer.concat([Buffer.from(password, 'utf8'), Buffer.from([0])]) : Buffer.from([1]);
        }
        if (plugin === 'mysql_clear_password') {
          if (!encrypted) throw new DbError('auth', 'The database asked for the password to be sent unprotected. The app did not send it. Use an encrypted connection, or a safer sign-in method on the server.');
          return Buffer.concat([Buffer.from(password, 'utf8'), Buffer.from([0])]);
        }
        throw new DbError('auth', UNSUPPORTED_AUTH);
      };

      // A default method this app does not speak is answered with the oldest common one; the server then names the account's own.
      let plugin = serverPlugin === 'caching_sha2_password' || serverPlugin === 'mysql_native_password' ? serverPlugin : 'mysql_native_password';
      const first = answerFor(plugin, nonce);
      wire.send(Buffer.concat([fixed(), Buffer.from(user, 'utf8'), Buffer.from([0]), lenencInt(first.length), first, Buffer.from(database, 'utf8'), Buffer.from([0]), Buffer.from(plugin, 'utf8'), Buffer.from([0])]));

      let awaitingKey = plugin === 'sha256_password' && !encrypted && password !== '';
      for (;;) {
        const packet = await wire.readPacket();
        const head = packet[0];
        if (head === 0xff) {
          const failure = parseError(packet);
          if (failure.kind === 'auth' && credential.dbPassword === undefined) throw new DbError('auth', 'The database asked for a password, and none has been saved for this connection.');
          throw failure;
        }
        if (head === 0x00 && packet.length >= 7) break;
        if (head === 0xfe) {
          // "Use this other method instead."
          if (packet.length === 1) throw new DbError('auth', UNSUPPORTED_AUTH);
          const cursor = new Cursor(packet);
          cursor.u8();
          plugin = cursor.cstring();
          let data = cursor.rest();
          if (data.length === 21 && data[20] === 0) data = data.subarray(0, 20);
          nonce = data;
          const answer = answerFor(plugin, nonce);
          awaitingKey = plugin === 'sha256_password' && !encrypted && password !== '';
          wire.send(answer);
          continue;
        }
        if (head === 0x01) {
          const data = packet.subarray(1);
          if (awaitingKey) {
            awaitingKey = false;
            if (data.length > 16_384) throw new DbError('protocol', NOT_MYSQL);
            wire.send(rsaEncryptedPassword(password, nonce, data.toString('latin1')));
            continue;
          }
          if (plugin === 'caching_sha2_password' && data.length === 1 && data[0] === 0x03) continue; // the quick path worked; "OK" follows
          if (plugin === 'caching_sha2_password' && data.length === 1 && data[0] === 0x04) {
            // The server wants the password itself this once. Over an encrypted line it is sent as it is.
            if (encrypted) {
              wire.send(Buffer.concat([Buffer.from(password, 'utf8'), Buffer.from([0])]));
              continue;
            }
            // Without encryption it is only ever sent locked to the server's public key, and only where the owner
            // chose "no encryption" for this connection (which the app allows on their own network or through a tunnel).
            if (connector.tls !== 'off') throw new DbError('auth', 'The database asked for the password to be sent unprotected. The app did not send it. Use an encrypted connection, or a safer sign-in method on the server.');
            awaitingKey = true;
            wire.send(Buffer.from([0x02]));
            continue;
          }
          throw new DbError('auth', UNSUPPORTED_AUTH);
        }
        throw new DbError('protocol', NOT_MYSQL);
      }
    } catch (err) {
      clearTimeout(signInTimer);
      link.signal.removeEventListener('abort', onAbort);
      destroy();
      throw err;
    }
    clearTimeout(signInTimer);

    const run = async (sql: string, maxRows: number, timeoutMs: number | null, overflow: 'stop' | 'drain' = 'stop'): Promise<RunOutcome> => {
      if (closed) throw new DbError('unreachable', 'The connection to the database is closed.');
      const outcome: RunOutcome = { columns: [], rows: [], truncated: false, status: 0 };
      const timer =
        timeoutMs === null
          ? null
          : setTimeout(() => {
              link.cancel?.(threadId);
              wire.fail(new DbError('timeout', `The statement was stopped: it ran longer than the limit of ${Math.round(timeoutMs / 1000)} seconds.`));
              destroy();
            }, timeoutMs);
      busy = true;
      try {
        wire.reset();
        wire.send(Buffer.concat([Buffer.from([0x03]), Buffer.from(sql, 'utf8')]));
        const first = await wire.readPacket();
        if (first[0] === 0xff) throw parseError(first);
        if (first[0] === 0xfb) {
          // "Send me this file from your computer." Never, whatever the statement was.
          destroy();
          throw new DbError('statement', 'Loading a file from this computer into the database is not something this connection does.');
        }
        if (first[0] === 0x00) {
          const ok = new Cursor(first);
          ok.u8();
          outcome.affected = ok.lenenc() ?? 0;
          ok.lenenc();
          outcome.status = ok.u16();
          return outcome;
        }
        const count = new Cursor(first).lenenc();
        if (count === null || count < 1 || count > 4096) throw new DbError('protocol', NOT_MYSQL);
        const columns: Column[] = [];
        for (let i = 0; i < count; i += 1) {
          const def = new Cursor(await wire.readPacket());
          for (let skip = 0; skip < 4; skip += 1) def.lenencBytes(); // catalogue, schema, table, original table
          const name = (def.lenencBytes() ?? Buffer.alloc(0)).toString('utf8');
          def.lenencBytes(); // original name
          def.lenenc(); // length of the fixed part
          const charset = def.u16();
          def.u32();
          columns.push({ name, type: def.u8(), charset });
        }
        outcome.columns = columns.map((column) => column.name);
        const marker = await wire.readPacket();
        if (marker[0] !== 0xfe || marker.length >= 9) throw new DbError('protocol', NOT_MYSQL);
        let extra = 0;
        for (;;) {
          const packet = await wire.readPacket();
          if (packet[0] === 0xff) throw parseError(packet);
          if (packet[0] === 0xfe && packet.length < 9) {
            outcome.status = packet.length >= 5 ? packet.readUInt16LE(3) : 0;
            break;
          }
          if (outcome.rows.length >= maxRows) {
            // One row past the limit is all it takes to know there is more.
            outcome.truncated = true;
            extra += 1;
            // The server was asked to stop one row past the limit. A statement with a larger LIMIT of its own
            // keeps going: the rest is never read, the statement is cancelled and the connection dropped.
            if (overflow === 'stop' && extra > 1) {
              link.cancel?.(threadId);
              destroy();
              return outcome;
            }
            continue;
          }
          const cursor = new Cursor(packet);
          const row: unknown[] = [];
          for (const column of columns) row.push(decodeValue(cursor.lenencBytes(), column));
          outcome.rows.push(row);
        }
        return outcome;
      } catch (err) {
        // A packet that could not be read leaves the conversation in an unknown place: the connection is not used again.
        if (err instanceof DbError && err.kind === 'protocol') destroy();
        throw err;
      } finally {
        busy = false;
        if (timer !== null) clearTimeout(timer);
      }
    };

    return {
      threadId,
      mariadb: mariadb === true,
      closed: () => closed,
      run,
      destroy,
      async close(): Promise<void> {
        link.signal.removeEventListener('abort', onAbort);
        if (closed) return;
        closed = true;
        await new Promise<void>((resolve) => {
          const finish = (): void => {
            live.destroy();
            if (live !== raw) raw.destroy();
            resolve();
          };
          // "Quit" tells the server this is a clean goodbye, so it does not log a broken connection.
          const timer = setTimeout(finish, 500);
          live.once('error', () => {
            clearTimeout(timer);
            finish();
          });
          live.end(Buffer.from([1, 0, 0, 0, 0x01]), () => {
            clearTimeout(timer);
            finish();
          });
        });
      },
    };
  }

  return {
    async connect(connector, credential, opts): Promise<DbSession> {
      if (connector.host === undefined || connector.username === undefined || connector.database === undefined) {
        throw new DbError('config', 'This connection is missing its server address, database name or user name.');
      }
      if (opts.signal.aborted) throw new DbError('cancelled', 'Stopped before connecting.');
      // Where the bytes really go. Through a tunnel the stream is already open and encrypted as far as the SSH server.
      let dialHost = connector.host;
      if (opts.stream === undefined && connector.tls === 'off') dialHost = await privateAddressOf(connector.host, lookup);

      /**
       * Asks the server to stop the running statement. The protocol has no way to say so on the busy
       * connection, so a second one signs in and says KILL QUERY. Not possible through a tunnel.
       */
      const cancel = (threadId: number): void => {
        if (opts.stream !== undefined || !Number.isInteger(threadId)) return;
        void (async () => {
          try {
            const killer = await openLink(connector, credential, dialHost, { signal: AbortSignal.timeout(5000) });
            try {
              await killer.run(`KILL QUERY ${threadId}`, 0, 3000);
            } finally {
              await killer.close();
            }
          } catch {
            /* the statement ends with its connection anyway */
          }
        })();
      };

      const link = await openLink(connector, credential, dialHost, { stream: opts.stream, signal: opts.signal, cancel });

      /** The app's own housekeeping statements. A failure here means the session is not in the state the app needs. */
      const control = async (sql: string): Promise<void> => {
        await link.run(sql, 0, connectTimeoutMs);
      };
      const serverTimeLimit = (timeoutMs: number): string =>
        link.mariadb ? `SESSION max_statement_time = ${(Math.max(1, Math.floor(timeoutMs)) / 1000).toFixed(3)}` : `SESSION max_execution_time = ${Math.max(1, Math.floor(timeoutMs))}`;

      const inReadOnly = async <T>(work: () => Promise<T>): Promise<T> => {
        // Every transaction of this session is read-only from here on, including one a statement might start by
        // itself. Said again before each statement, so that nothing an earlier one did to the session carries over.
        await control('SET SESSION TRANSACTION READ ONLY');
        await control('START TRANSACTION READ ONLY');
        try {
          return await work();
        } finally {
          // Nothing was changed, so there is nothing to keep. A connection that is already gone needs no ending.
          if (!link.closed()) await control('ROLLBACK').catch(() => undefined);
        }
      };

      const toResult = (outcome: RunOutcome, withCount: boolean): QueryResult => ({
        columns: outcome.columns,
        rows: outcome.rows,
        truncated: outcome.truncated,
        ...(withCount && outcome.columns.length === 0 && outcome.affected !== undefined ? { rowsAffected: outcome.affected } : {}),
      });

      return {
        async query(sql: string, limits: QueryLimits): Promise<QueryResult> {
          if (options.unwrapped === true) return toResult(await link.run(sql, limits.maxRows, limits.timeoutMs, 'drain'), true);
          if (!opts.readOnly) {
            await control(`SET SESSION sql_select_limit = DEFAULT, ${serverTimeLimit(limits.timeoutMs)}`);
            await control('START TRANSACTION');
            let outcome: RunOutcome;
            try {
              // Rows a change hands back past the limit are read and dropped: cutting the connection here would undo the change.
              outcome = await link.run(sql, limits.maxRows, limits.timeoutMs + CLIENT_TIMEOUT_GRACE_MS, 'drain');
            } catch (err) {
              if (!link.closed()) await control('ROLLBACK').catch(() => undefined);
              throw err;
            }
            if ((outcome.status & STATUS_IN_TRANS) !== 0) {
              await control('COMMIT');
              return toResult(outcome, true);
            }
            // The transaction is gone. This database keeps a change to a table's structure at once, by itself, and that is
            // what the owner approved. Anything else that ended the transaction was not a plain change.
            const kind = classifyStatement(sql, 'mysql').class;
            if (kind === 'ddl' || kind === 'admin') return toResult(outcome, true);
            link.destroy();
            throw new DbError('statement', 'The statement ended the app’s transaction itself instead of changing data, so the app cannot say what was kept. Check the data before trying again.');
          }
          await control(`SET SESSION sql_select_limit = ${limits.maxRows + 1}, ${serverTimeLimit(limits.timeoutMs)}`);
          return inReadOnly(async () => {
            const outcome = await link.run(sql, limits.maxRows, limits.timeoutMs + CLIENT_TIMEOUT_GRACE_MS);
            // The statement ran inside the app's read-only transaction. If that is no longer open, the text was
            // not the read it was taken for. (A connection cut at the row limit has no state left to check.)
            if (!link.closed() && (outcome.status & STATUS_IN_TRANS) === 0) {
              link.destroy();
              throw new DbError('statement', 'The statement was stopped: it tried to leave read-only mode.');
            }
            return toResult(outcome, false);
          });
        },
        async schema(): Promise<DbSchema> {
          await control('SET SESSION sql_select_limit = DEFAULT');
          return inReadOnly(async () => {
            const tables = await link.run(
              `SELECT TABLE_SCHEMA, TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA NOT IN ${SYSTEM_SCHEMAS} ORDER BY TABLE_SCHEMA, TABLE_NAME LIMIT ${MAX_SCHEMA_TABLES + 1}`,
              MAX_SCHEMA_TABLES + 1,
              connectTimeoutMs,
            );
            const columns = await link.run(
              `SELECT TABLE_SCHEMA, TABLE_NAME, COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE FROM information_schema.COLUMNS WHERE TABLE_SCHEMA NOT IN ${SYSTEM_SCHEMAS} ORDER BY TABLE_SCHEMA, TABLE_NAME, ORDINAL_POSITION LIMIT ${MAX_SCHEMA_TABLES * MAX_SCHEMA_COLUMNS}`,
              MAX_SCHEMA_TABLES * MAX_SCHEMA_COLUMNS,
              connectTimeoutMs,
            );
            const keys = link.closed()
              ? null
              : await link
                  .run(
                    `SELECT TABLE_SCHEMA, TABLE_NAME, COLUMN_NAME, CASE WHEN REFERENCED_TABLE_NAME IS NULL THEN 'p' ELSE 'f' END, REFERENCED_TABLE_SCHEMA, REFERENCED_TABLE_NAME, REFERENCED_COLUMN_NAME FROM information_schema.KEY_COLUMN_USAGE WHERE TABLE_SCHEMA NOT IN ${SYSTEM_SCHEMAS} AND (CONSTRAINT_NAME = 'PRIMARY' OR REFERENCED_TABLE_NAME IS NOT NULL) LIMIT 20000`,
                    20_000,
                    connectTimeoutMs,
                  )
                  .catch(() => null);
            // Tables of the database this connection names are reached without a prefix, so they are listed without one.
            return assembleSchema(tables.rows, columns.rows, keys?.rows ?? [], connector.database);
          });
        },
        close: () => link.close(),
      };
    },
  };
}
