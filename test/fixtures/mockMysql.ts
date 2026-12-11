/**
 * A scripted server that speaks enough of the MySQL wire protocol (handshake
 * version 10, protocol 4.1) to test a client without a database: every
 * sign-in path, errors, slow statements, large results, encryption, and
 * "stop that statement" from a second connection. It stores nothing and
 * understands no SQL: a test says what each statement is answered with.
 *
 *   const my = await startMockMysql({ auth: 'caching-full', password: 'pw' });
 *   my.on(/FROM customers/, { columns: ['id', 'name'], rows: [['1', 'Ada']] });
 *   my.received            every statement text, exactly as it arrived
 *   my.kills               the connection numbers KILL QUERY was asked for
 *   my.sessions            one record per connection that sent a sign-in
 *   await my.close()
 *
 * START TRANSACTION, COMMIT, ROLLBACK, SET and KILL are answered without
 * being scripted, and the transaction state reported to the client follows
 * them. The password arithmetic is written out here separately from the
 * client's, so the two check each other.
 */
import { constants, createHash, generateKeyPairSync, privateDecrypt, randomBytes } from 'node:crypto';
import net from 'node:net';
import { Duplex } from 'node:stream';
import tls from 'node:tls';

export type MockMysqlAuth =
  /** mysql_native_password, named in the greeting. */
  | 'native'
  /** caching_sha2_password where the server already knows the password: the quick path. */
  | 'caching-fast'
  /** caching_sha2_password where the server asks for the password itself. */
  | 'caching-full'
  /** The greeting names caching_sha2_password, the account uses mysql_native_password: the server asks to switch. */
  | 'switch-native'
  | 'sha256'
  /** The server asks for the password as it is (mysql_clear_password). */
  | 'clear'
  /** The server asks for a method the client does not have. */
  | 'ed25519'
  /** The pre-4.1 "old password" request. */
  | 'old';

export interface MockMysqlColumn {
  name: string;
  /** Column type number. 253 (text) when left out. */
  type?: number;
  /** 63 marks raw bytes. utf8mb4 when left out. */
  charset?: number;
}

export interface MockMysqlReply {
  columns?: (string | MockMysqlColumn)[];
  rows?: (string | Buffer | null)[][];
  /** Generates this many rows `[n, 'row n']` instead of `rows`, a few at a time. */
  generate?: number;
  /** Keep sending past the session's sql_select_limit, as a statement with its own larger LIMIT does. */
  ignoreSelectLimit?: boolean;
  affected?: number;
  error?: { code: number; message: string };
  delayMs?: number;
  hang?: boolean;
  /** Report the transaction as ended after this statement, as if it had held a COMMIT. */
  endsTransaction?: boolean;
  /** Ask the client to send a file from its own disk, as LOAD DATA LOCAL does. */
  localInfile?: string;
}

export interface MockMysqlSession {
  threadId: number;
  user: string;
  database: string;
  /** The sign-in method the client named in its first answer. */
  plugin: string;
  clientFlags: number;
  charset: number;
  encrypted: boolean;
  /** The password, if the client sent it as it is. */
  cleartextPassword?: string;
  /** The client asked for the server's public key and sent the password locked to it. */
  usedPublicKey: boolean;
  signedIn: boolean;
  /** The client said goodbye (COM_QUIT) instead of just dropping the line. */
  quit: boolean;
  closed: boolean;
  rowsSent: number;
  selectLimit: number | null;
}

export interface MockMysql {
  host: string;
  port: number;
  received: string[];
  kills: number[];
  sessions: MockMysqlSession[];
  connections: number;
  on(match: RegExp | string, reply: MockMysqlReply | ((sql: string) => MockMysqlReply)): void;
  openSessions(): number;
  close(): Promise<void>;
}

export interface MockMysqlOptions {
  auth?: MockMysqlAuth;
  user?: string;
  password?: string;
  database?: string;
  /** Present itself as MariaDB. */
  mariadb?: boolean;
  /** Offer encryption with this key and certificate. Without it the greeting does not offer it. */
  tls?: { key: string; cert: string };
  /** Send these bytes right behind the greeting (a server, or someone in between, talking before encryption starts). */
  earlyBytes?: Buffer;
  /** Accept the connection and then say nothing at all. */
  silent?: boolean;
  /** Answer the connection with an error in place of a greeting. */
  refuse?: { code: number; message: string };
}

const CAP_SSL = 2048;
const CAPS = 1 | 4 | 8 | 512 | 8192 | 32768 | (1 << 19) | (1 << 21);
const UTF8MB4 = 45;

const sha1 = (...parts: Buffer[]): Buffer => parts.reduce((hash, part) => hash.update(part), createHash('sha1')).digest();
const sha256 = (...parts: Buffer[]): Buffer => parts.reduce((hash, part) => hash.update(part), createHash('sha256')).digest();
const xorWith = (a: Buffer, b: Buffer): Buffer => Buffer.from(a.map((byte, i) => byte ^ (b[i % b.length] as number)));

const lenenc = (value: number): Buffer => {
  if (value < 0xfb) return Buffer.from([value]);
  if (value < 0x10000) return Buffer.from([0xfc, value & 0xff, value >> 8]);
  const out = Buffer.alloc(4);
  out[0] = 0xfd;
  out.writeUIntLE(value, 1, 3);
  return out;
};
const lenencStr = (value: string | Buffer): Buffer => {
  const bytes = typeof value === 'string' ? Buffer.from(value, 'utf8') : value;
  return Buffer.concat([lenenc(bytes.length), bytes]);
};
const u16 = (value: number): Buffer => {
  const out = Buffer.alloc(2);
  out.writeUInt16LE(value & 0xffff, 0);
  return out;
};

export async function startMockMysql(options: MockMysqlOptions = {}): Promise<MockMysql> {
  const auth = options.auth ?? 'native';
  const user = options.user ?? 'reader';
  const password = options.password ?? 'mock-db-password';
  const database = options.database ?? 'shop';
  const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const publicPem = keys.publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const scripts: { match: RegExp | string; reply: MockMysqlReply | ((sql: string) => MockMysqlReply) }[] = [];
  const sockets = new Set<Duplex>();
  const timers = new Set<ReturnType<typeof setTimeout>>();
  let nextThread = 100;

  const api: MockMysql = {
    host: '127.0.0.1',
    port: 0,
    received: [],
    kills: [],
    sessions: [],
    connections: 0,
    on: (match, reply) => void scripts.unshift({ match, reply }),
    openSessions: () => api.sessions.filter((session) => !session.closed).length,
    close: () =>
      new Promise<void>((resolve) => {
        for (const timer of timers) clearTimeout(timer);
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  };

  const replyFor = (sql: string): MockMysqlReply => {
    for (const script of scripts) {
      const hit = typeof script.match === 'string' ? sql === script.match : script.match.test(sql);
      if (hit) return typeof script.reply === 'function' ? script.reply(sql) : script.reply;
    }
    if (/^(START TRANSACTION|COMMIT|ROLLBACK|SET|KILL)\b/i.test(sql)) return {};
    if (/^SELECT 1$/i.test(sql)) return { columns: [{ name: '1', type: 8, charset: 63 }], rows: [['1']] };
    return { error: { code: 1064, message: `You have an error in your SQL syntax near '${sql.slice(0, 20)}'` } };
  };

  const serve = (raw: net.Socket): void => {
    api.connections += 1;
    sockets.add(raw);
    raw.on('error', () => undefined);
    raw.on('close', () => sockets.delete(raw));
    if (options.silent === true) return;

    let stream: Duplex = raw;
    let buffer: Buffer = Buffer.alloc(0);
    let seq = 0;
    let stage: 'handshake' | 'auth' | 'ready' = 'handshake';
    let inTransaction = false;
    let session: MockMysqlSession | null = null;
    let nonce = randomBytes(20);
    let plugin = '';
    let awaiting: 'scramble' | 'password' | 'key-or-password' | 'locked' = 'scramble';
    const threadId = nextThread++;

    const send = (payload: Buffer): void => {
      if (stream.destroyed) return;
      const head = Buffer.alloc(4);
      head.writeUIntLE(payload.length, 0, 3);
      head[3] = seq;
      seq = (seq + 1) & 0xff;
      stream.write(Buffer.concat([head, payload]));
    };
    const status = (): number => (inTransaction ? 1 : 0) | 2;
    const ok = (affected = 0): Buffer => Buffer.concat([Buffer.from([0]), lenenc(affected), lenenc(0), u16(status()), u16(0)]);
    const eof = (): Buffer => Buffer.concat([Buffer.from([0xfe]), u16(0), u16(status())]);
    const err = (code: number, message: string, withState = true): Buffer =>
      Buffer.concat([Buffer.from([0xff]), u16(code), withState ? Buffer.from('#HY000', 'latin1') : Buffer.alloc(0), Buffer.from(message, 'utf8')]);

    if (options.refuse !== undefined) {
      send(err(options.refuse.code, options.refuse.message, false));
      raw.end();
      return;
    }

    const greetingPlugin = auth === 'native' ? 'mysql_native_password' : auth === 'sha256' ? 'sha256_password' : auth === 'clear' || auth === 'ed25519' || auth === 'old' ? 'mysql_native_password' : 'caching_sha2_password';
    const caps = CAPS | (options.tls !== undefined ? CAP_SSL : 0);
    const greeting = Buffer.concat([
      Buffer.from([10]),
      Buffer.from(options.mariadb === true ? '11.4.2-MariaDB-mock\0' : '8.4.0-mock\0', 'latin1'),
      (() => {
        const out = Buffer.alloc(4);
        out.writeUInt32LE(threadId, 0);
        return out;
      })(),
      nonce.subarray(0, 8),
      Buffer.from([0]),
      u16(caps & 0xffff),
      Buffer.from([UTF8MB4]),
      u16(2),
      u16(caps >>> 16),
      Buffer.from([21]),
      Buffer.alloc(10),
      nonce.subarray(8),
      Buffer.from([0]),
      Buffer.from(`${greetingPlugin}\0`, 'latin1'),
    ]);
    send(greeting);
    if (options.earlyBytes !== undefined) raw.write(options.earlyBytes);

    const welcome = (): void => {
      if (session !== null) session.signedIn = true;
      stage = 'ready';
      send(ok());
    };
    const denied = (): void => {
      send(err(1045, `Access denied for user '${session?.user ?? ''}'@'localhost' (using password: YES)`));
      stream.end();
    };
    const checkPassword = (given: string): void => {
      if (given === password && session?.user === user) welcome();
      else denied();
    };
    const switchTo = (name: string): void => {
      plugin = name;
      nonce = randomBytes(20);
      awaiting = name === 'mysql_clear_password' ? 'password' : name === 'sha256_password' ? 'key-or-password' : 'scramble';
      send(Buffer.concat([Buffer.from([0xfe]), Buffer.from(`${name}\0`, 'latin1'), nonce, Buffer.from([0])]));
    };

    const onAuthData = (data: Buffer): void => {
      if (session === null) return;
      if (awaiting === 'locked') {
        // The password, masked with the nonce and locked to this server's public key.
        let given: string;
        try {
          const plain = xorWith(privateDecrypt({ key: keys.privateKey, padding: constants.RSA_PKCS1_OAEP_PADDING }, data), nonce);
          given = plain.toString('utf8', 0, plain.length - 1);
        } catch {
          given = '';
        }
        session.usedPublicKey = true;
        checkPassword(given);
        return;
      }
      if (awaiting === 'password') {
        const given = data.toString('utf8', 0, Math.max(0, data.length - 1));
        session.cleartextPassword = given;
        checkPassword(given);
        return;
      }
      if (awaiting === 'key-or-password') {
        if (data.length === 1 && (data[0] === 1 || data[0] === 2)) {
          awaiting = 'locked';
          send(Buffer.concat([Buffer.from([1]), Buffer.from(publicPem, 'latin1')]));
          return;
        }
        awaiting = 'password';
        onAuthData(data);
        return;
      }
      // A scramble.
      if (plugin === 'mysql_native_password') {
        const first = sha1(Buffer.from(password, 'utf8'));
        const expected = xorWith(first, sha1(nonce, sha1(first)));
        if (data.equals(expected) && session.user === user) welcome();
        else denied();
        return;
      }
      if (plugin === 'caching_sha2_password') {
        const first = sha256(Buffer.from(password, 'utf8'));
        const expected = xorWith(first, sha256(sha256(first), nonce));
        if (auth === 'caching-fast') {
          if (data.equals(expected) && session.user === user) {
            send(Buffer.from([1, 3]));
            welcome();
          } else denied();
          return;
        }
        // "I do not have this password cached: send it."
        awaiting = 'key-or-password';
        send(Buffer.from([1, 4]));
        return;
      }
      denied();
    };

    const onHandshakeResponse = (packet: Buffer): void => {
      const flags = packet.readUInt32LE(0);
      if (packet.length === 32 && (flags & CAP_SSL) !== 0) {
        if (options.tls === undefined) {
          raw.destroy();
          return;
        }
        // The client starts encrypting straight behind its request, so the first bytes of that may already be
        // here. They are handed on together with everything that follows.
        raw.removeAllListeners('data');
        const early = buffer;
        buffer = Buffer.alloc(0);
        const pipe = new Duplex({
          read: () => undefined,
          write: (chunk: Buffer, _encoding, done) => void raw.write(chunk, done),
          final: (done) => {
            raw.end();
            done();
          },
        });
        if (early.length > 0) pipe.push(early);
        raw.on('data', (chunk: Buffer) => pipe.push(chunk));
        raw.on('close', () => pipe.destroy());
        pipe.on('error', () => undefined);
        const secure = new tls.TLSSocket(pipe, { isServer: true, secureContext: tls.createSecureContext({ key: options.tls.key, cert: options.tls.cert }) });
        secure.on('error', () => undefined);
        sockets.add(secure);
        stream = secure;
        secure.on('data', onData);
        return;
      }
      let at = 32;
      const cstr = (): string => {
        const end = packet.indexOf(0, at);
        const text = packet.toString('utf8', at, end);
        at = end + 1;
        return text;
      };
      const name = cstr();
      const length = packet[at] as number;
      const answer = packet.subarray(at + 1, at + 1 + length);
      at += 1 + length;
      const db = cstr();
      const clientPlugin = at < packet.length ? cstr() : '';
      session = { threadId, user: name, database: db, plugin: clientPlugin, clientFlags: flags, charset: packet[8] as number, encrypted: stream !== raw, usedPublicKey: false, signedIn: false, quit: false, closed: false, rowsSent: 0, selectLimit: null };
      api.sessions.push(session);
      const mine = session;
      stream.on('close', () => {
        mine.closed = true;
      });
      stage = 'auth';
      if (db !== database) {
        send(err(1049, `Unknown database '${db}'`));
        stream.end();
        return;
      }
      plugin = clientPlugin;
      if (auth === 'old') {
        send(Buffer.from([0xfe]));
        return;
      }
      if (auth === 'ed25519') return switchTo('client_ed25519');
      if (auth === 'clear') return switchTo('mysql_clear_password');
      if (auth === 'sha256') return switchTo('sha256_password');
      if (auth === 'switch-native' || (auth === 'native' && clientPlugin !== 'mysql_native_password')) return switchTo('mysql_native_password');
      if ((auth === 'caching-fast' || auth === 'caching-full') && clientPlugin !== 'caching_sha2_password') return switchTo('caching_sha2_password');
      onAuthData(answer);
    };

    const onQuery = (sql: string): void => {
      api.received.push(sql);
      const kill = /^KILL QUERY (\d+)$/i.exec(sql);
      if (kill !== null) api.kills.push(Number(kill[1]));
      const limit = /sql_select_limit = (\d+|DEFAULT)/i.exec(sql);
      if (limit !== null && session !== null) session.selectLimit = limit[1]?.toUpperCase() === 'DEFAULT' ? null : Number(limit[1]);
      const reply = replyFor(sql);
      if (reply.hang === true) return;
      const answer = (): void => {
        if (stream.destroyed) return;
        if (reply.error !== undefined) {
          send(err(reply.error.code, reply.error.message));
          return;
        }
        if (reply.localInfile !== undefined) {
          send(Buffer.concat([Buffer.from([0xfb]), Buffer.from(reply.localInfile, 'utf8')]));
          return;
        }
        if (/^START TRANSACTION\b/i.test(sql)) inTransaction = true;
        if (/^(COMMIT|ROLLBACK)\b/i.test(sql) || reply.endsTransaction === true) inTransaction = false;
        if (reply.columns === undefined) {
          send(ok(reply.affected ?? 0));
          return;
        }
        send(lenenc(reply.columns.length));
        for (const column of reply.columns) {
          const def = typeof column === 'string' ? { name: column } : column;
          send(
            Buffer.concat([lenencStr('def'), lenencStr(''), lenencStr(''), lenencStr(''), lenencStr(def.name), lenencStr(''), Buffer.from([0x0c]), u16(def.charset ?? UTF8MB4), Buffer.from([0xff, 0xff, 0, 0]), Buffer.from([def.type ?? 253]), u16(0), Buffer.from([0, 0, 0])]),
          );
        }
        send(eof());
        const row = (values: (string | Buffer | null)[]): Buffer => Buffer.concat(values.map((value) => (value === null ? Buffer.from([0xfb]) : lenencStr(value))));
        if (reply.generate !== undefined) {
          const cap = reply.ignoreSelectLimit === true || session === null || session.selectLimit === null ? Number.POSITIVE_INFINITY : session.selectLimit;
          const total = Math.min(reply.generate, cap);
          const mine = session;
          let n = 0;
          // A few rows per turn of the event loop, so a client that hangs up early is noticed before everything is written.
          const pump = (): void => {
            if (stream.destroyed) return;
            for (let i = 0; i < 50 && n < total; i += 1) {
              n += 1;
              send(row([String(n), `row ${n}`]));
              if (mine !== null) mine.rowsSent = n;
            }
            if (n < total) timers.add(setTimeout(pump, 1));
            else send(eof());
          };
          pump();
          return;
        }
        for (const values of reply.rows ?? []) send(row(values));
        send(eof());
      };
      if (reply.delayMs !== undefined) timers.add(setTimeout(answer, reply.delayMs));
      else answer();
    };

    const onPacket = (packet: Buffer): void => {
      if (stage === 'handshake') return onHandshakeResponse(packet);
      if (stage === 'auth') return onAuthData(packet);
      if (packet[0] === 0x03) return onQuery(packet.toString('utf8', 1));
      if (packet[0] === 0x01) {
        if (session !== null) session.quit = true;
        stream.end();
      }
    };

    const onData = (chunk: Buffer): void => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 4) {
        const length = buffer.readUIntLE(0, 3);
        if (buffer.length < 4 + length) return;
        seq = ((buffer[3] as number) + 1) & 0xff;
        const packet = buffer.subarray(4, 4 + length);
        buffer = buffer.subarray(4 + length);
        const before = stream;
        onPacket(packet);
        // After the request to encrypt, the plain socket is no longer read here.
        if (stream !== before) return;
      }
    };
    raw.on('data', onData);
  };

  const server = net.createServer(serve);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  api.port = (server.address() as net.AddressInfo).port;
  return api;
}
