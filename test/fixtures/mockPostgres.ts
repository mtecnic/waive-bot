/**
 * A scripted server that speaks enough of the PostgreSQL wire protocol
 * (version 3) to test a client without a database: every sign-in path,
 * errors, slow statements, large results, encryption, and cancel requests.
 * It stores nothing and understands no SQL: a test says what each statement
 * is answered with.
 *
 *   const pg = await startMockPostgres({ auth: 'scram', password: 'pw' });
 *   pg.on(/FROM customers/, { columns: ['id', 'name'], rows: [['1', 'Ada']] });
 *   pg.received            every statement text, exactly as it arrived
 *   pg.cancels             how many cancel requests arrived
 *   pg.sessions            one record per connection that got as far as a start-up message
 *   await pg.close()
 *
 * BEGIN, COMMIT, ROLLBACK and SET are answered without being scripted, and
 * the transaction state reported to the client follows them.
 */
import { createHash, createHmac, pbkdf2Sync, randomBytes } from 'node:crypto';
import net from 'node:net';
import type { Duplex } from 'node:stream';
import tls from 'node:tls';

export type MockAuth = 'trust' | 'cleartext' | 'md5' | 'scram' | 'scram-bad-proof-of-server' | 'scram-skip-final' | 'kerberos';

export interface MockColumn {
  name: string;
  /** Type number as PostgreSQL reports it. 25 (text) when left out. */
  oid?: number;
}

export interface MockReply {
  columns?: (string | MockColumn)[];
  rows?: (string | null)[][];
  /** Generates this many rows `[n, 'row n']` instead of `rows`, a few at a time. */
  generate?: number;
  tag?: string;
  error?: { code: string; message: string };
  /** Wait this long before answering. */
  delayMs?: number;
  /** Never answer. */
  hang?: boolean;
  /** Report the transaction as ended after this statement, as if it had held a COMMIT. */
  endsTransaction?: boolean;
}

export interface MockPgSession {
  params: Record<string, string>;
  encrypted: boolean;
  /** The password, if the client sent it in the clear. */
  cleartextPassword?: string;
  signedIn: boolean;
  /** The client said goodbye (Terminate) instead of just dropping the line. */
  terminated: boolean;
  closed: boolean;
  /** Rows written for the last generated result. */
  rowsSent: number;
}

export interface MockPostgres {
  host: string;
  port: number;
  received: string[];
  cancels: number;
  sessions: MockPgSession[];
  /** Connections of any kind, including cancel requests and ones that never started. */
  connections: number;
  on(match: RegExp | string, reply: MockReply | ((sql: string) => MockReply)): void;
  openSessions(): number;
  close(): Promise<void>;
}

export interface MockPostgresOptions {
  auth?: MockAuth;
  user?: string;
  password?: string;
  database?: string;
  /** Offer encryption with this key and certificate. Without it the server answers "no" to the request. */
  tls?: { key: string; cert: string };
  /** Send these bytes together with the answer to the encryption request (a server, or someone in between, talking too early). */
  earlyBytes?: Buffer;
  /** Accept the connection and then say nothing at all. */
  silent?: boolean;
}

const u32 = (value: number): Buffer => {
  const out = Buffer.alloc(4);
  out.writeUInt32BE(value >>> 0, 0);
  return out;
};
const i32 = (value: number): Buffer => {
  const out = Buffer.alloc(4);
  out.writeInt32BE(value, 0);
  return out;
};
const u16 = (value: number): Buffer => {
  const out = Buffer.alloc(2);
  out.writeUInt16BE(value, 0);
  return out;
};
const cstr = (text: string): Buffer => Buffer.concat([Buffer.from(text, 'utf8'), Buffer.from([0])]);
const msg = (type: string, body: Buffer): Buffer => Buffer.concat([Buffer.from(type, 'latin1'), u32(body.length + 4), body]);

const authMsg = (code: number, extra: Buffer = Buffer.alloc(0)): Buffer => msg('R', Buffer.concat([u32(code), extra]));
const errorMsg = (code: string, message: string): Buffer =>
  msg('E', Buffer.concat([Buffer.from('S'), cstr('ERROR'), Buffer.from('V'), cstr('ERROR'), Buffer.from('C'), cstr(code), Buffer.from('M'), cstr(message), Buffer.from([0])]));
const ready = (status: string): Buffer => msg('Z', Buffer.from(status, 'latin1'));

function rowDescription(columns: (string | MockColumn)[]): Buffer {
  const parts: Buffer[] = [u16(columns.length)];
  for (const column of columns) {
    const name = typeof column === 'string' ? column : column.name;
    const oid = typeof column === 'string' ? 25 : (column.oid ?? 25);
    parts.push(cstr(name), u32(0), u16(0), u32(oid), u16(0xffff), i32(-1), u16(0));
  }
  return msg('T', Buffer.concat(parts));
}

function dataRow(values: (string | null)[]): Buffer {
  const parts: Buffer[] = [u16(values.length)];
  for (const value of values) {
    if (value === null) parts.push(i32(-1));
    else {
      const bytes = Buffer.from(value, 'utf8');
      parts.push(i32(bytes.length), bytes);
    }
  }
  return msg('D', Buffer.concat(parts));
}

const hmac = (key: Buffer, text: string): Buffer => createHmac('sha256', key).update(text, 'utf8').digest();

export async function startMockPostgres(options: MockPostgresOptions = {}): Promise<MockPostgres> {
  const auth = options.auth ?? 'trust';
  const user = options.user ?? 'reader';
  const password = options.password ?? 'mock-db-password';
  const database = options.database ?? 'shop';
  const scripts: { match: RegExp | string; reply: MockReply | ((sql: string) => MockReply) }[] = [];
  const sockets = new Set<Duplex>();
  const timers = new Set<ReturnType<typeof setTimeout>>();

  const api: MockPostgres = {
    host: '127.0.0.1',
    port: 0,
    received: [],
    cancels: 0,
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

  const replyFor = (sql: string): MockReply => {
    for (const script of scripts) {
      const hit = typeof script.match === 'string' ? sql === script.match : script.match.test(sql);
      if (hit) return typeof script.reply === 'function' ? script.reply(sql) : script.reply;
    }
    if (/^BEGIN\b/i.test(sql)) return { tag: 'BEGIN' };
    if (/^COMMIT\b/i.test(sql)) return { tag: 'COMMIT' };
    if (/^ROLLBACK\b/i.test(sql)) return { tag: 'ROLLBACK' };
    if (/^SET\b/i.test(sql)) return { tag: 'SET' };
    if (/^SELECT 1$/i.test(sql)) return { columns: [{ name: '?column?', oid: 23 }], rows: [['1']] };
    return { error: { code: '42601', message: `syntax error at or near "${sql.slice(0, 20)}"` } };
  };

  const serve = (raw: net.Socket): void => {
    api.connections += 1;
    sockets.add(raw);
    raw.on('error', () => undefined);
    raw.on('close', () => sockets.delete(raw));
    if (options.silent === true) return;

    let stream: Duplex = raw;
    let buffer: Buffer = Buffer.alloc(0);
    let started = false;
    let status = 'I';
    let session: MockPgSession | null = null;
    let scram: { clientFirstBare: string; serverFirst: string; nonce: string; salt: Buffer } | null = null;
    let md5Salt: Buffer | null = null;
    let parsed = '';
    const send = (bytes: Buffer): void => {
      if (!stream.destroyed) stream.write(bytes);
    };

    const welcome = (): void => {
      if (session !== null) session.signedIn = true;
      send(Buffer.concat([authMsg(0), msg('S', Buffer.concat([cstr('server_version'), cstr('16.0 (mock)')])), msg('K', Buffer.concat([u32(4242), u32(987654)])), ready('I')]));
    };
    const badPassword = (): void => {
      send(errorMsg('28P01', `password authentication failed for user "${user}"`));
      stream.end();
    };

    const onStartup = (body: Buffer): void => {
      const code = body.readUInt32BE(0);
      if (code === 80877103) {
        if (options.tls === undefined) {
          send(Buffer.from('N'));
          return;
        }
        raw.removeAllListeners('data');
        raw.write(Buffer.concat([Buffer.from('S'), options.earlyBytes ?? Buffer.alloc(0)]));
        const secure = new tls.TLSSocket(raw, { isServer: true, secureContext: tls.createSecureContext({ key: options.tls.key, cert: options.tls.cert }) });
        secure.on('error', () => undefined);
        sockets.add(secure);
        stream = secure;
        secure.on('data', onData);
        return;
      }
      if (code === 80877102) {
        api.cancels += 1;
        raw.end();
        return;
      }
      started = true;
      const params: Record<string, string> = {};
      const words = body.subarray(4).toString('utf8').split('\u0000');
      for (let i = 0; i + 1 < words.length; i += 2) if (words[i] !== '') params[words[i] as string] = words[i + 1] as string;
      session = { params, encrypted: stream !== raw, signedIn: false, terminated: false, closed: false, rowsSent: 0 };
      api.sessions.push(session);
      const mine = session;
      stream.on('close', () => {
        mine.closed = true;
      });
      if (params.database !== database) {
        send(errorMsg('3D000', `database "${params.database ?? ''}" does not exist`));
        stream.end();
        return;
      }
      if (auth === 'trust') welcome();
      else if (auth === 'cleartext') send(authMsg(3));
      else if (auth === 'md5') {
        md5Salt = randomBytes(4);
        send(authMsg(5, md5Salt));
      } else if (auth === 'kerberos') send(authMsg(2));
      else send(authMsg(10, Buffer.concat([cstr('SCRAM-SHA-256'), Buffer.from([0])])));
    };

    const onPassword = (body: Buffer): void => {
      if (session === null) return;
      if (auth === 'cleartext') {
        const given = body.toString('utf8', 0, body.length - 1);
        session.cleartextPassword = given;
        if (given === password && session.params.user === user) welcome();
        else badPassword();
        return;
      }
      if (auth === 'md5') {
        const inner = createHash('md5').update(password + user).digest('hex');
        const expected = `md5${createHash('md5').update(inner).update(md5Salt ?? Buffer.alloc(4)).digest('hex')}`;
        if (body.toString('utf8', 0, body.length - 1) === expected && session.params.user === user) welcome();
        else badPassword();
        return;
      }
      if (scram === null) {
        // SASLInitialResponse: mechanism, length, client-first-message.
        const end = body.indexOf(0);
        const clientFirst = body.subarray(end + 5).toString('utf8');
        const clientFirstBare = clientFirst.replace(/^n,,/, '');
        const clientNonce = /r=([^,]+)/.exec(clientFirstBare)?.[1] ?? '';
        const salt = randomBytes(16);
        const nonce = clientNonce + randomBytes(12).toString('base64');
        const serverFirst = `r=${nonce},s=${salt.toString('base64')},i=4096`;
        scram = { clientFirstBare, serverFirst, nonce, salt };
        send(authMsg(11, Buffer.from(serverFirst, 'utf8')));
        return;
      }
      const clientFinal = body.toString('utf8');
      const proof = Buffer.from(/p=([A-Za-z0-9+/=]+)/.exec(clientFinal)?.[1] ?? '', 'base64');
      const withoutProof = clientFinal.replace(/,p=.*$/, '');
      const authMessage = `${scram.clientFirstBare},${scram.serverFirst},${withoutProof}`;
      const salted = pbkdf2Sync(password, scram.salt, 4096, 32, 'sha256');
      const storedKey = createHash('sha256').update(hmac(salted, 'Client Key')).digest();
      const signature = hmac(storedKey, authMessage);
      const clientKey = Buffer.alloc(signature.length);
      for (let i = 0; i < clientKey.length; i += 1) clientKey[i] = (proof[i] ?? 0) ^ (signature[i] as number);
      if (!createHash('sha256').update(clientKey).digest().equals(storedKey) || !withoutProof.includes(`r=${scram.nonce}`) || session.params.user !== user) {
        badPassword();
        return;
      }
      if (auth === 'scram-skip-final') {
        welcome();
        return;
      }
      const serverSignature = auth === 'scram-bad-proof-of-server' ? randomBytes(32) : hmac(hmac(salted, 'Server Key'), authMessage);
      send(authMsg(12, Buffer.from(`v=${serverSignature.toString('base64')}`, 'utf8')));
      welcome();
    };

    /**
     * `rowCount` is set for a statement sent with Parse/Bind/Execute: the
     * answer then starts with "parsed" and "bound", and stops (suspended)
     * after that many rows. Null is a simple query, which runs to the end.
     */
    const onQuery = (sql: string, rowCount: number | null = null): void => {
      api.received.push(sql);
      const reply = replyFor(sql);
      if (reply.hang === true) return;
      const extendedForm = rowCount !== null;
      const answer = (): void => {
        if (stream.destroyed) return;
        if (reply.error !== undefined) {
          if (status === 'T') status = 'E';
          send(Buffer.concat([errorMsg(reply.error.code, reply.error.message), ready(status)]));
          return;
        }
        if (/^BEGIN\b/i.test(sql)) status = 'T';
        if (/^(COMMIT|ROLLBACK)\b/i.test(sql) || reply.endsTransaction === true) status = 'I';
        const finish = (count: number, suspended: boolean): void => {
          const tag = reply.tag ?? (reply.columns !== undefined ? `SELECT ${count}` : 'OK');
          send(Buffer.concat([suspended ? msg('s', Buffer.alloc(0)) : msg('C', cstr(tag)), ready(status)]));
        };
        if (extendedForm) send(Buffer.concat([msg('1', Buffer.alloc(0)), msg('2', Buffer.alloc(0))]));
        if (reply.columns !== undefined) send(rowDescription(reply.columns));
        else if (extendedForm) send(msg('n', Buffer.alloc(0)));
        const cap = rowCount !== null && rowCount > 0 ? rowCount : Number.POSITIVE_INFINITY;
        if (reply.generate !== undefined) {
          // A few rows per turn of the event loop, so a client that hangs up early is noticed before everything is written.
          const total = Math.min(reply.generate, cap);
          const suspended = reply.generate > cap;
          const mine = session;
          let n = 0;
          const pump = (): void => {
            if (stream.destroyed) return;
            for (let i = 0; i < 50 && n < total; i += 1) {
              n += 1;
              send(dataRow([String(n), `row ${n}`]));
              if (mine !== null) mine.rowsSent = n;
            }
            if (n < total) timers.add(setTimeout(pump, 1));
            else finish(total, suspended);
          };
          pump();
          return;
        }
        const rows = reply.rows ?? [];
        for (const row of rows.slice(0, cap)) send(dataRow(row));
        finish(Math.min(rows.length, cap), rows.length > cap);
      };
      if (reply.delayMs !== undefined) timers.add(setTimeout(answer, reply.delayMs));
      else answer();
    };

    const onData = (chunk: Buffer): void => {
      buffer = Buffer.concat([buffer, chunk]);
      for (;;) {
        if (!started) {
          if (buffer.length < 4) return;
          const length = buffer.readUInt32BE(0);
          if (buffer.length < length) return;
          const body = buffer.subarray(4, length);
          buffer = buffer.subarray(length);
          onStartup(body);
          // After "yes" to encryption the plain socket is no longer read here.
          if (stream !== raw && !started) return;
          continue;
        }
        if (buffer.length < 5) return;
        const type = String.fromCharCode(buffer[0] as number);
        const length = buffer.readUInt32BE(1);
        if (buffer.length < 1 + length) return;
        const body = buffer.subarray(5, 1 + length);
        buffer = buffer.subarray(1 + length);
        if (type === 'p') onPassword(body);
        else if (type === 'Q') onQuery(body.toString('utf8', 0, body.length - 1));
        else if (type === 'P') {
          // Parse: statement name, then the SQL. The client always sends Bind, Describe, Execute and Sync right behind.
          const nameEnd = body.indexOf(0);
          parsed = body.toString('utf8', nameEnd + 1, body.indexOf(0, nameEnd + 1));
        } else if (type === 'E') {
          // Execute: portal name, then how many rows to return at most (0 means all).
          onQuery(parsed, body.readUInt32BE(body.indexOf(0) + 1));
        }
        else if (type === 'X') {
          if (session !== null) session.terminated = true;
          stream.end();
        }
      }
    };
    raw.on('data', onData);
  };

  const server = net.createServer(serve);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  api.port = (server.address() as net.AddressInfo).port;
  return api;
}
